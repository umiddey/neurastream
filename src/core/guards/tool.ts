// Pre-tool guard checks: protected files, subagent rules/blockers/budgets, Main edit window, and Main call budget.

import path from "node:path";
import type { Decision, RunSource, ToolEvent } from "../adapter.ts";
import { currentPlanner, currentTier, takeGo } from "../autonomy.ts";
import { commandOf, executed, remoteEffect } from "../blockers.ts";
import { nowSec } from "../clock.ts";
import type { Config } from "../config.ts";
import { removalFlags, stagedDiff, type RemovalFlag } from "../diff-check.ts";
import { notifySecretReadHit } from "../notify.ts";
import { providerOfModel } from "../provider-state.ts";
import * as q from "../queue/lib.ts";
import { readSweepPanes, recordSweepPane } from "../spawn-panes.ts";
import { isRolloverNote, protectedHit, protectedText, rawProtectedHit, runBlockers } from "./changes.ts";
import { auditRoleReport } from "./planner.ts";
import { reviewLockProblem } from "./review.ts";
import { bypassLaunch, taskLaunch } from "./spawn.ts";
import {
	ALLOW,
	bypassRegExp,
	deny,
	editWindowEndMs,
	helperPlan,
	type HelperPlan,
	log,
	MAIN_CALLS_RESET_SEC,
	MAIN_PLAN_FILE,
	mainCallsCapOn,
	mainCallsExpired,
	mainEditLimit,
	readStaffingEntries,
	readWindow,
	recordMainReads,
	subCallCap,
	tuned,
	unlockUntilMs,
	updateWindow,
} from "./state.ts";


// Words a shell line may put before the tool: launchers, shells with -c, VAR=value, and a script path ending in main.ts.
const LAUNCHERS: Record<string, true> = { bun: true, run: true, neurastream: true, node: true, npx: true, bunx: true, env: true, sudo: true, nohup: true, exec: true, bash: true, sh: true, zsh: true, "-c": true };

// True when a command segment runs queue-close or queue-cancel: the tool is the segment's first word after launchers.
// Segments also split at $( and backticks, so substitutions and `sh -c "..."` bodies are checked too.
function runsCloser(input: Record<string, unknown>): boolean {
	const text = Object.values(input).filter((v): v is string => typeof v === "string").join("\n");
	return text.split(q.SHELL_SEGMENT).some(seg => {
		const words = q.shellWords(seg);
		let i = 0;
		while (i < words.length && (LAUNCHERS[words[i] ?? ""] === true || /^\w+=/.test(words[i] ?? "") || /(^|\/)main\.ts$/.test(words[i] ?? ""))) i++;
		const cmd = (words[i] ?? "").split("/").pop() ?? "";
		return /^queue-(close|cancel)$/.test(cmd);
	});
}

/**
 * Detects whether a tool input invokes `neurastream spawn` (launch or `stop`) in any shell
 * segment, while allowing read-only `neurastream spawn list` and `neurastream spawn read`.
 *
 * Args:
 *     input (Record<string, unknown>): Tool input object to inspect
 *
 * Returns:
 *     boolean: True when any command segment invokes a mutating `neurastream spawn` command
 */
function runsSpawner(input: Record<string, unknown>): boolean {
	const text = Object.values(input).filter((v): v is string => typeof v === "string").join("\n");
	return text.split(q.SHELL_SEGMENT).some(seg => {
		const words = q.shellWords(seg);
		let i = 0;
		while (i < words.length && (LAUNCHERS[words[i] ?? ""] === true || /^\w+=/.test(words[i] ?? "") || /(^|\/)main\.ts$/.test(words[i] ?? ""))) {
			if (bin(words[i]) === "neurastream") break;
			i++;
		}
		const seq = words.slice(i).map(bin);
		if (seq[0] === "neurastream") seq.shift();
		return seq[0] === "spawn" && seq[1] !== "list" && seq[1] !== "read";
	});
}

const bin = (w: string | undefined) => (w ?? "").replace(/^["']+|["']+$/g, "").split("/").pop() ?? "";

// P5g (plan 20261027_0915): the shell text a call would really run — bash's command line, eval's
// !cmd shell-escape lines and the Bun.$/spawn arguments inside its code. Everything else in an
// input is prose or string data (a task brief, plan text, an eval cell that only names the page's
// words), and prose runs nothing.
function shellText(input: Record<string, unknown>): string {
	if (typeof input.command === "string") return input.command;
	const code = input.code;
	if (typeof code !== "string") return "";
	const out: string[] = [];
	for (const m of code.matchAll(/^[ \t]*!(.+)$/gm)) out.push(m[1] ?? "");
	for (const m of code.matchAll(/(?<!\w)(?:Bun\.)?\$[ \t]*`((?:[^`\\]|\\.)*)`/g)) out.push(m[1] ?? "");
	for (const m of code.matchAll(/\b(?:Bun\.)?spawn(?:Sync)?[ \t]*\(([^)]*)/g))
		out.push(
			[...(m[1] ?? "").matchAll(/[`"']([^`"']*)[`"']/g)]
				.map(s => s[1] ?? "")
				.join(" "),
		);
	return out.join("\n");
}

// True when a command segment starts the owner page (plan 20261024_2230 P3c): `neurastream
// workspace` serves it and `systemctl --user start/restart/enable` of neurastream-workspace
// relaunches it — the owner's systemd moves, never an agent's, unlocked or not. P5g: the text is
// shellText's — only real shell commands, never prose. Segment splitting and launcher skipping
// match runsCloser, so `sh -c "neurastream workspace"` and `sudo systemctl --user ...` are seen.
// (The command and unit were `ui` before the workspace rename; that name is gone, no alias.)
function startsOwnerUi(input: Record<string, unknown>): boolean {
	const text = shellText(input);
	return text.split(q.SHELL_SEGMENT).some(seg => {
		const words = q.shellWords(seg);
		let i = 0;
		while (i < words.length && (LAUNCHERS[words[i] ?? ""] === true || /^\w+=/.test(words[i] ?? "") || /(^|\/)main\.ts$/.test(words[i] ?? ""))) i++;
		const cmd = bin(words[i]);
		if ((cmd === "workspace" && bin(words[i - 1]) === "neurastream") || (cmd === "neurastream" && bin(words[i + 1]) === "workspace")) return true;
		return (
			cmd === "systemctl" &&
			words.some(w => w === "--user") &&
			words.some(w => w === "start" || w === "restart" || w === "enable") &&
			words.some(w => bin(w) === "neurastream-workspace" || w.startsWith("neurastream-workspace."))
		);
	});
}

// True when a command segment runs `claim release <plan> --force` (plan 20261027_1300 P4): it
// frees another Main's claim, the owner's terminal move, refused for every agent. Segment
// splitting and launcher skipping match startsOwnerUi, so `sh -c "neurastream claim release x
// --force"` and `sudo neurastream claim release x --force` are seen too.
function forceClaimRelease(input: Record<string, unknown>): boolean {
	const text = Object.values(input).filter((v): v is string => typeof v === "string").join("\n");
	return text.split(q.SHELL_SEGMENT).some(seg => {
		const words = q.shellWords(seg);
		let i = 0;
		while (i < words.length && (LAUNCHERS[words[i] ?? ""] === true || /^\w+=/.test(words[i] ?? "") || /(^|\/)main\.ts$/.test(words[i] ?? ""))) i++;
		const seq = words.slice(i).map(bin);
		if (seq[0] === "neurastream") seq.shift();
		return seq[0] === "claim" && seq.includes("release") && seq.includes("--force");
	});
}

// True when a call changes a remote (plan 20261213_0203): a push, a merge, a publish or a release in
// a shell segment it runs. The text walk below stays: it alone sees `bash <<EOF` bodies and
// `ssh h "cd x && git push"`.
function landingCommand(input: Record<string, unknown>): boolean {
	if (executed(shellText(input)).some(remoteEffect)) return true;
	const text = Object.values(input).filter((v): v is string => typeof v === "string").join("\n");
	return text.split(q.SHELL_SEGMENT).some(seg => {
		const words = q.shellWords(seg);
		let i = 0;
		while (i < words.length && (LAUNCHERS[words[i] ?? ""] === true || /^\w+=/.test(words[i] ?? "") || /(^|\/)main\.ts$/.test(words[i] ?? ""))) i++;
		const cmd = (words[i] ?? "").split("/").pop() ?? "";
		if (cmd === "git" && words[i + 1] === "push") return true;
		if (cmd === "glab" && words[i + 1] === "mr" && words[i + 2] === "merge") return true;
		if (cmd === "gh" && words[i + 1] === "pr" && words[i + 2] === "merge") return true;
		return false;
	});
}

// P5/P5c (plan 20261031_1207): the shell text a read-only fast path may never carry — a landing
// command (push / MR merge), git add or commit, npm publish, a bypass_spawn launch, or a MUTATING
// write. Landing and commit commands produce no write targets, so this text filter — not
// shellWriteTargets — is what keeps them out of the review lock's shell allow and the blocker skip.
// One predicate for both callers; reviewLockProblem denies it, subRules keeps the blockers on it.
// The removal check uses the commit alternative only: `git add` stages; the check judges at commit.
const GIT_ADD_OR_COMMIT = /\bgit\s+(add|commit)\b/;
function writesShellText(input: Record<string, unknown>, cfg: Config): boolean {
	if (landingCommand(input)) return true;
	const text = q.withoutQuotedRedirects(Object.values(input).filter((v): v is string => typeof v === "string").join("\n"));
	if (GIT_ADD_OR_COMMIT.test(text) || /\bnpm\s+publish\b/.test(text)) return true;
	if (cfg.guards.bypass_spawn.some(entry => bypassRegExp(entry).test(text))) return true;
	return q.MUTATING.test(text);
}

// P5g: tools whose string fields are content — a task brief, the text a write or edit adds — are
// prose, never reads; the notify-secret check scans only their path argument.
const PROSE_TOOLS: Record<string, true> = { task: true, write: true, edit: true, ast_edit: true };

/**
 * Evaluates subagent-specific tool rules (commit diff-check, closer/spawner CLI blocks, shell write
 * shape, call budget, and phase-0 blockers). Write and edit changes are judged after the call (changes.ts).
 *
 * Args:
 *     e (ToolEvent): Incoming pre-tool event for a subagent
 *     input (Record<string, unknown>): Normalized tool input arguments
 *     paths (string[]): Resolved paths referenced by the call
 *     writes (string[]): Resolved paths mutated by the call
 *     dynamic (string[]): Write targets the shell cannot spell out (a $, glob or substitution)
 *     cfg (Config): Loaded configuration
 *     cap (number): Effective hard call cap for this subagent
 *     bound (HelperPlan | null): the sub's staffing binding, read once by checkToolRules
 *
 * Returns:
 *     string | null: Refusal reason when blocked, or null when allowed
 */
function subRules(e: ToolEvent, input: Record<string, unknown>, paths: string[], writes: string[], dynamic: string[], cfg: Config, cap: number, bound: HelperPlan | null): string | null {
	// P6 (plan 20261024_1915): a sub's `git commit` is scanned first — its staged diff must not add
	// the removal comments diff-check flags. Detected through GIT_ADD_OR_COMMIT (the predicate
	// writesShellText carries); the refusal goes back through checkTool's deny(). Git that cannot
	// be read fails open (write-check.ts: a broken scan never blocks). Main is not gated: only
	// subRules sees this. A staged diff has no subject yet, so the subject rule is the CLI's <rev>.
	if (cfg.guards.shell_tools.includes(e.tool)) {
		const git = GIT_ADD_OR_COMMIT.exec(q.withoutQuotedRedirects(Object.values(input).filter((v): v is string => typeof v === "string").join("\n")));
		if (git?.[1] === "commit") {
			let flags: RemovalFlag[] = [];
			try {
				flags = removalFlags(stagedDiff(e.cwd), "", cfg);
			} catch { /* no readable repo in this cwd: nothing to flag */ }
			if (flags.length)
				return (
					"git commit refused: the staged diff adds removal comments (reword or drop them, then re-stage):\n" +
					flags.map(f => `${f.file}:${f.line}: ${f.text}`).join("\n")
				);
		}
	}
	// A sub's shell writes go only to paths spelled out in full: a $, glob or substitution in a
	// write target, or an eval / bash -c body or xargs command that hides one, is refused.
	if (cfg.guards.shell_tools.includes(e.tool) && typeof input.command === "string" && subShellHides(input.command, dynamic))
		return "a sub writes only to paths spelled out in full: no $, backtick, <(, glob or other dynamic word in a write target, eval or bash -c body; xargs runs only read-only commands.";
	// Closing and cancelling are Main's decisions: a shell that runs the tool is refused; one that only names its path is not.
	if (cfg.guards.shell_tools.includes(e.tool) && runsCloser(input))
		return 'queue-close and queue-cancel are Main\'s; report in your plan\'s "## Progress" instead.';
	// Spawning or stopping subagents is Main's responsibility only: subs cannot run `neurastream spawn` (except read-only list/read).
	if (cfg.guards.shell_tools.includes(e.tool) && runsSpawner(input))
		return 'only Main may spawn or stop subagents; report what is needed in your plan\'s "## Progress" instead.';
	// Planner mode P2: a bound name's writes (delegated scope, placeholder, at-cap, review spawn)
	// are judged on the real changed paths after the call (changes.ts), so a write or edit passes here.
	const yours = bound && bound.role !== "ambiguous" ? bound.plans.map(p => path.resolve(p)) : [];
	const plans = q.activePlans(cfg.paths);
	if (e.calls >= cap && !cfg.guards.write_tools.includes(e.tool)) {
		const planRead = cfg.guards.read_tools.includes(e.tool) && paths.length > 0 && paths.every(p => q.planAt(p, plans));
		if (!planRead)
			return `call budget spent (${e.calls}/${cap}). Only reading and editing your plan's "## Progress" is allowed now: write what you did, what is verified, what is next, then end your run.`;
	}
	if (!plans.length || !paths.length) return null;
	for (const p of writes) {
		if (!q.isOrchestrationPath(p, plans, cfg.paths.queue_index)) continue;
		if (!q.planAt(p, plans)) {
			// planner mode P2: a plan this name is bound to routes into checkPlanEdit (Planner
			// header, Main-only lines), it is not Main's — but only that path, and only while delegated.
			if (currentPlanner(cfg) === "delegated" && yours.includes(path.resolve(e.cwd, p))) continue;
			return `${p} belongs to Main (main index / blocker script); read it, never change it. Report instead.`;
		}
		if (e.tool !== "write" && e.tool !== "edit")
			return `${p} is a plan file: change its "## Progress" section only with the edit or write tool.`;
	}
	for (const plan of plans) {
		const hit = paths.filter(p => !q.isOrchestrationPath(p, plans, cfg.paths.queue_index) && q.planCovers(plan, p, plans));
		if (!hit.length) continue;
		// An invalid plan stops code writes, not reads and not the repair of plan files: refusing those
		// too left a planner unable to fix the very errors the guard named (writes are checked before
		// the file is valid, so no valid text could ever land).
		const readOnly = cfg.guards.read_tools.includes(e.tool) || (cfg.guards.shell_tools.includes(e.tool) && !writes.length && !writesShellText(input, cfg));
		const planRepair = writes.length > 0 && writes.every(w => q.planAt(w, plans));
		if (plan.errors.length && !readOnly && !planRepair) return `plan ${plan.file} is invalid (${plan.errors.join("; ")}). Stop and report to Main.`;
		// P5c (plan 20261031_1207): reads and read-only shell calls skip the phase-0 blockers — a
		// failing blocker used to deny every read of a covered path and send the worker back blind.
		// The shell filter is the review lock's (writesShellText), so landing text keeps its blocker.
		if (!readOnly && !planRepair) {
			const why = runBlockers(plan, hit, { ...e, writes }, cfg, bound);
			if (why) return why;
		}
	}
	return null;
}

// Read-only commands: they write no file and run no other program. A plan named in a shell
// command that is not made only of these is refused (shellPlanProblem). Main alone adds the
// plan CLIs, `neurastream spawn` (its own spawn checks gate it) and the git reads below.
const READ_CMDS: Record<string, true> = { cat: true, head: true, tail: true, wc: true, rg: true, grep: true, ls: true, stat: true, diff: true, cmp: true, cut: true, nl: true, jq: true, echo: true, printf: true, test: true, true: true, cd: true, "brief-lint": true, "queue-check": true };
const MAIN_PLAN_CMDS: Record<string, true> = { "queue-close": true, "queue-cancel": true, "queue-trim": true, "agent-score": true };
const GIT_READS: Record<string, true> = { add: true, log: true, show: true, status: true, blame: true, diff: true };

/** One shell segment's words: read-only, or (Main only) a plan CLI or a git read that writes no --output file. */
function plainSegment(words: string[], main: boolean): boolean {
	const [cmd = "", sub = "", op = ""] = words;
	if (cmd === "rg" && words.some(w => w === "--pre" || w.startsWith("--pre="))) return false;
	if (cmd === "neurastream") {
		if (sub === "brief-lint" || sub === "queue-check" || sub === "claim") return true;
		return main && (MAIN_PLAN_CMDS[sub] === true || sub === "spawn" || (sub === "team" && (op === "share" || op === "unshare")) || (sub === "reuse" && op === "map") || (sub === "queue" && (op === "add" || op === "move")));
	}
	if (READ_CMDS[cmd] === true) return true;
	if (!main) return false;
	if (MAIN_PLAN_CMDS[cmd] === true) return true;
	return cmd === "git" && GIT_READS[sub] === true && !words.some(w => w.startsWith("--output"));
}

/** Refuses a shell call that writes a plan, or names one while not made only of plainSegment words or bypass launches (the spawn checks gate those), or has a non-literal write target beside one. */
function shellPlanProblem(e: ToolEvent, input: Record<string, unknown>, paths: string[], writes: string[], dynamic: string[], cfg: Config): string | null {
	if (e.tool === "write" || e.tool === "edit" || e.tool === "ast_edit") return null;
	const written = writes.find(p => MAIN_PLAN_FILE.test(p));
	if (written) return `plan-guard: ${written} is a plan file: change it with the edit or write tool (close or cancel it with queue-close / queue-cancel).`;
	const named = paths.find(p => MAIN_PLAN_FILE.test(p));
	const command = input.command;
	if (!named || !cfg.guards.shell_tools.includes(e.tool) || typeof command !== "string") return null;
	const main = e.agent === "main";
	const readOnly = command.split(q.SHELL_SEGMENT).every(seg => {
		const words = q.shellWords(seg);
		return words.length === 0 || plainSegment(words, main) || cfg.guards.bypass_spawn.some(entry => bypassRegExp(entry).test(seg));
	});
	if (readOnly && dynamic.length === 0) return null;
	return `plan-guard: ${named} is a plan file: read it with the read tool, change it with edit or write (only Main runs queue-close, queue-cancel, queue-trim, agent-score, queue add, queue move, team share and reuse map).`;
}

/** The shell-plan refusal for one call, logged, or null. Runs after the Main and sub rules, so their own refusals keep their messages. */
function shellPlanRefusal(e: ToolEvent, input: Record<string, unknown>, paths: string[], writes: string[], dynamic: string[], cfg: Config): Decision | null {
	const why = shellPlanProblem(e, input, paths, writes, dynamic, cfg);
	if (!why) return null;
	log(cfg.paths.plan_guard_log, `BLOCK ${e.agent}:${e.agentId} tool=${e.tool} ${why} rule=tool.shell-plan`);
	return deny(why, "tool.shell-plan");
}

/** True when a sub's shell command hides a write target: a dynamic target, an eval or bash -c body with a dynamic word, or xargs running a command that is not read-only. */
function subShellHides(command: string, dynamic: string[]): boolean {
	if (dynamic.length > 0) return true;
	return command.split(q.SHELL_SEGMENT).some(seg => {
		const words = q.shellWords(seg);
		const [cmd = ""] = words;
		if (cmd === "eval" || ((cmd === "bash" || cmd === "sh" || cmd === "zsh") && words[1] === "-c")) return words.slice(1).some(w => q.dynamicWord(w));
		if (cmd === "xargs") return READ_CMDS[words.slice(1).find(w => !w.startsWith("-")) ?? ""] !== true;
		return false;
	});
}

function mainTool(e: ToolEvent, input: Record<string, unknown>, cfg: Config, runs?: RunSource): Decision {
	if (e.tool === "task") {
		// An audit's lock is the hook inside the helper; only a caller that vouches for it may start one here.
		const tasks: unknown[] = Array.isArray(input.tasks) ? input.tasks : [];
		if (!e.helperHook && [input, ...tasks].some(o => Object.values(o ?? {}).some(v => typeof v === "string" && auditRoleReport(v) !== null)))
			return deny("main-guard: an audit cannot start through this task tool: its helpers run without the report lock. Start it with `neurastream spawn --agent <profile> --name <name> --brief-file <brief>`.", "main.task-launch");
		const advice: string[] = [];
		const why = taskLaunch(input, cfg, e.runningJobs, "main", runs, advice);
		return why ? deny(`main-guard: ${why}`, "main.task-launch") : advice.length ? { ...ALLOW, inject: advice.join("\n") } : ALLOW;
	}
	if (cfg.guards.shell_tools.includes(e.tool)) {
		const command = String(input?.command ?? input?.code ?? "");
		const why = bypassLaunch(command, cfg, "main", runs);
		if (why) return deny(`main-guard: ${why}`, "main.bypass-launch");
	}
	const stale = freshResumeRefusal(e, input, cfg, runs);
	if (stale) {
		log(cfg.paths.guard_log, `BLOCK stale-resume tool=${e.tool} rule=tool.stale-resume`);
		return deny(stale, "tool.stale-resume");
	}
	return ALLOW;
}

// --- stale-helper resume refusal (plan 20261208_1550, I-20261208-7): after spawn.cache_window_min
// of helper idle, every Main resume path — an agent://<id> write, a pane send, a session-resume
// launch — is refused once with the fresh-spawn path: a resumed helper's prompt cache is cold and
// a resume re-bills its whole context as a cold prefill. Fresh spawns, Main's own pane and any
// target with no measurable anchor (no sub run, no recorded pane entry) stay allowed — fail-open,
// never guess. Only Main is gated: a subagent's own shell keeps today's behaviour, and the owner
// resumes helpers in a terminal whenever he wants.

const AGENT_PATH_RE = /^agent:\/\//;

const FRESH_TAIL =
	"Spawn a fresh helper: `neurastream spawn --agent <profile> --brief-file <handoff.md>` with a short handoff (done / found / next).";

/** The words after the first `resume_commands`/`pane_send_commands` entry matched in a command segment, or null. Entry words must sit contiguously after the runsSpawner launcher walk, so a quoted entry line under `bash -c` is seen and a fresh-spawn launch is not. bypassRegExp cannot stand in: its `\btail\b` never matches a tail that starts with a flag, and the shipped resume defaults all end in one ("-r"). */
function commandHit(text: string, entries: string[]): { rest: string[] } | null {
	for (const seg of text.split(q.SHELL_SEGMENT)) {
		const raw = q.shellWords(seg);
		let i = 0;
		while (i < raw.length && (LAUNCHERS[raw[i] ?? ""] === true || /^\w+=/.test(raw[i] ?? "") || /(^|\/)main\.ts$/.test(raw[i] ?? ""))) {
			if (bin(raw[i]) === "neurastream") break;
			i++;
		}
		const words = raw.slice(i);
		for (const entry of entries) {
			const entryWords = entry.trim().split(/\s+/).filter(Boolean);
			for (let at = 0; at + entryWords.length <= words.length; at++) {
				if (!entryWords.every((w, k) => words[at + k] === w)) continue;
				return { rest: words.slice(at + entryWords.length) };
			}
		}
	}
	return null;
}

/** The cache window for a run's provider: the per-provider override when its model pin names one, else spawn.cache_window_min. */
function cacheWindow(cfg: Config, model: string): number {
	return cfg.spawn.cache_window_by_provider[providerOfModel(model) ?? ""] ?? cfg.spawn.cache_window_min;
}

function idleRefusal(target: string, idleMin: number, window: number): string {
	return `main-guard: ${target} has been idle ${idleMin} min (> spawn.cache_window_min ${window}): its prompt cache is cold and a resume re-bills the whole context. ${FRESH_TAIL}`;
}

/** The verdict for one named target: the sub run whose id is the spawn name anchors on its session mtime, else the recorded pane entry on its record time; no anchor stays allowed. A fresh entry-anchored send re-stamps that entry (recordSweepPane's ts=now upsert also drops a stale `ended`), so chained contacts stay allowed — the bump is this conditional call, no second writer. */
function targetVerdict(target: string, cfg: Config, runs: RunSource | undefined, now: number, bump: boolean): string | null {
	const run = runs?.listRuns(0).find(r => r.id === target && r.kind === "sub");
	if (run) {
		const window = cacheWindow(cfg, run.model);
		const idleSec = now - run.lastWriteAt;
		return idleSec > window * 60 ? idleRefusal(target, Math.floor(idleSec / 60), window) : null;
	}
	const panes = readSweepPanes(cfg);
	const paneId = Object.keys(panes).find(id => id === target) ?? Object.keys(panes).find(id => panes[id]?.name === target);
	if (paneId === undefined) return null;
	const entry = panes[paneId]!;
	const idleSec = now - entry.ts / 1000;
	if (idleSec > cfg.spawn.cache_window_min * 60) return idleRefusal(target, Math.floor(idleSec / 60), cfg.spawn.cache_window_min);
	if (bump) recordSweepPane(cfg, paneId, entry.name, now * 1000, entry.run);
	return null;
}

/**
 * Main's stale-resume refusal, or null. A shell tool is judged on its command text: a
 * `resume_commands` hit refuses outright (a resumed session's cache state is unknowable), a
 * `pane_send_commands` hit resolves the send target — the first word after the entry that is not
 * a flag — and judges its idle. A write to `agent://<id>` judges the id's run: shellWriteTargets drops
 * every `://` path, so no other rule ever saw this write. `now` is unix seconds (NEURASTREAM_NOW
 * pins it in tests); run anchors use Run.lastWriteAt seconds, pane anchors the entry's ms `ts`.
 */
export function freshResumeRefusal(e: ToolEvent, input: Record<string, unknown>, cfg: Config, runs?: RunSource, now: number = nowSec()): string | null {
	if (e.tool === "write") {
		const p = typeof input.path === "string" ? input.path : "";
		if (!AGENT_PATH_RE.test(p)) return null;
		const id = p.slice("agent://".length);
		if (id === "" || id === "all" || id === "peers") return null;
		const run = runs?.listRuns(0).find(r => r.id === id && r.kind === "sub");
		if (!run) return null;
		const window = cacheWindow(cfg, run.model);
		const idleSec = now - run.lastWriteAt;
		return idleSec > window * 60 ? idleRefusal(id, Math.floor(idleSec / 60), window) : null;
	}
	if (!cfg.guards.shell_tools.includes(e.tool)) return null;
	const text = shellText(input);
	if (text === "") return null;
	const resume = commandHit(text, cfg.spawn.resume_commands);
	if (resume) return `main-guard: spawn.resume_commands refused a session resume: the cache is cold either way. ${FRESH_TAIL}`;
	const send = commandHit(text, cfg.spawn.pane_send_commands);
	if (!send) return null;
	const target = send.rest.find(w => !w.startsWith("-")) ?? "";
	if (target === "") return null;
	return targetVerdict(target, cfg, runs, now, true);
}

// Main's per-turn call cap (plan 20261028_1545 P2): the sub call-cap shape — warn at
// main_warn_calls, hard stop at main_max_calls — over calls counted in the window state file
// since the last real owner prompt or Main's terminal hand-back. The file, not the adapter's
// session memory, is the counter: one-shot CLI calls and a reloaded plugin must see the same
// count, and the reset points (checkInject here, the adapter's terminal agent_end) already write
// this file. Off in tier full (same gate as the Main edit window in changes.ts) and at main_max_calls 0.

/** The per-turn call cap applies to this call: on, not tier full, and the tool is not exempt. */
function mainCallApplies(e: ToolEvent, cfg: Config): boolean {
	return mainCallsCapOn(cfg, currentTier(cfg)) && !cfg.guards.main_call_exempt_tools.includes(e.tool);
}

/** Refusal once this turn has spent main_max_calls, or null. */
function mainCallStop(e: ToolEvent, cfg: Config): string | null {
	if (!mainCallApplies(e, cfg)) return null;
	const w = readWindow(cfg.paths);
	if (w.mainCalls >= cfg.guards.main_max_calls && !mainCallsExpired(w))
		return `main-guard: call ${w.mainCalls}/${cfg.guards.main_max_calls} since the owner's last message or your last hand-back (guards.main_max_calls); the count starts over ${Math.ceil((MAIN_CALLS_RESET_SEC - (nowSec() - (w.mainCallsStart ?? 0))) / 60)} min from now. End your turn with the answer, or spawn an implementer.`;
	return null;
}

/** Count one allowed, non-exempt call; returns the warn-band inject at main_warn_calls, "" below it. */
function mainCallWarn(e: ToolEvent, cfg: Config): string {
	if (!mainCallApplies(e, cfg)) return "";
	return updateWindow(cfg.paths, (w) => {
		if (w.mainCalls === 0 || mainCallsExpired(w)) {
			w.mainCalls = 0;
			w.mainCallsStart = nowSec();
		}
		w.mainCalls += 1;
		const warn =
			w.mainCalls >= cfg.guards.main_warn_calls
				? `main-guard: call ${w.mainCalls}/${cfg.guards.main_max_calls} this turn (guards.main_warn_calls). End your turn with the answer, or spawn an implementer.`
				: "";
		return { write: true, result: warn };
	});
}

/** True when one more file change by Main would be refused; countEdit says so only after the call ran. */
function windowFull(cfg: Config): boolean {
	const w = readWindow(cfg.paths);
	const used = Date.now() < editWindowEndMs(w, cfg) ? w.used.length : 0;
	return used >= mainEditLimit(cfg, currentTier(cfg)) && !tuned(deny("", "main.edit-window"), cfg).allow;
}

/** What a call does beside its one external command, or null when that command is alone. Anything not known to be a read counts. */
function besideRemote(e: ToolEvent, input: Record<string, unknown>, cfg: Config): string | null {
	if (typeof input.command !== "string") return `an unknown effect (${e.tool} code)`;
	const segs = executed(input.command);
	const remote = segs.filter(remoteEffect);
	if (remote.length > 1) return "a second external effect";
	const dynamic: string[] = [];
	const writes = q.shellWriteTargets(e.tool, input, e.cwd, cfg.paths, dynamic);
	// The splitter's targets too: shellWriteTargets misses `&>`, `1>`, `>|` and a target that is only a substitution ("").
	const target = dynamic[0] ?? writes[0] ?? segs.flatMap(seg => seg.writes).find(w => !/^\/dev\/(null|stdout|stderr|tty)$/.test(w));
	if (target === "" || (target && q.dynamicWord(target))) return `an unknown effect (a redirect to ${target || "a substitution"})`;
	if (target) return `a local edit (${target})`;
	for (const seg of segs) {
		const words = seg.words.map(w => w.text);
		// A wrapper or keyword before the external command (xargs, a loop) can run it more than once.
		if (seg === remote[0] ? commandOf(seg)?.headIndex !== 0 : !plainSegment(words, false)) return `an unknown effect (${words.join(" ").slice(0, 60)})`;
	}
	return null;
}

/**
 * The external-effect gate (plan 20261213_0203 P2), for Main and helpers. A file change can be put
 * back after a call; a push, merge, publish or release cannot. So in tier strict, or once Main's edit
 * window is full, it must be alone in its call, and in strict it also spends the owner's approval.
 * Runs last, on the tuned decision: a call another rule refused spends no approval.
 */
function remoteGate(e: ToolEvent, d: Decision, cfg: Config): Decision {
	const input = e.input ?? {};
	if (!d.allow || !cfg.guards.shell_tools.includes(e.tool) || !landingCommand(input)) return d;
	const tier = currentTier(cfg);
	if (tier !== "strict" && !(e.agent === "main" && windowFull(cfg))) return d;
	const beside = besideRemote(e, input, cfg);
	if (!beside && (tier !== "strict" || takeGo(cfg))) return d;
	log(cfg.paths.guard_log, `BLOCK landing: tier ${tier}, ${beside ? "mixed call" : "no approve phrase"} rule=main.push-merge`);
	return deny(
		beside
			? `main-guard: tier ${tier} — this call mixes an external command with ${beside}. A push, merge, publish or release cannot be put back: run it in its own call. No approval was spent`
			: `main-guard: tier strict — type "${cfg.autonomy.go_phrase}" to approve one push/merge`,
		"main.push-merge",
	);
}

/**
 * pre-tool: plan-guard checkCall for subs (protected files, budget, plan-edit rules, blockers)
 * plus, for Main, the spawn gates and the project-file edit window; the external-effect gate last.
 */
export function checkTool(e: ToolEvent, cfg: Config, runs?: RunSource): Decision {
	return remoteGate(e, tuned(checkToolRules(e, cfg, runs), cfg), cfg);
}

/**
 * Evaluates pre-tool guard rules for both Main and subagent callers.
 *
 * Args:
 *     e (ToolEvent): Incoming pre-tool event
 *     cfg (Config): Loaded configuration
 *     runs (RunSource | undefined): Optional run source for team-cap accounting
 *
 * Returns:
 *     Decision: Guard allow/deny decision with optional context injection
 */
function checkToolRules(e: ToolEvent, cfg: Config, runs?: RunSource): Decision {
	let bound: HelperPlan | null = null;
	if (e.agent === "sub") {
		try {
			bound = helperPlan(e.agentId ?? "", readStaffingEntries(cfg.paths, true));
		} catch (err) {
			const reason = `staffing.json is unreadable (${err instanceof Error ? err.message : String(err)}); a sub's tool calls are refused until it parses.`;
			log(cfg.paths.plan_guard_log, `BLOCK sub:${e.agentId} tool=${e.tool} ${reason} rule=sub.rule`);
			return deny(`plan-guard: ${reason}`, "sub.rule");
		}
	}
	const lock = e.agent === "sub" ? reviewLockProblem(e, cfg, bound) : null;
	if (lock) {
		log(cfg.paths.plan_guard_log, `BLOCK ${e.agent}:${e.agentId} tool=${e.tool} ${lock} rule=tool.review-lock`);
		return deny(`plan-guard: ${lock}`, "tool.review-lock");
	}
	if (cfg.guards.skip_tools.includes(e.tool)) return ALLOW;
	const input = e.input ?? {};
	// Starting the owner page (plan 20261024_2230 P3c) is the owner's systemd move, never an
	// agent's, unlocked or not: refused plan-guard style like a protected-file write.
	if (cfg.guards.shell_tools.includes(e.tool) && startsOwnerUi(input)) {
		log(cfg.paths.plan_guard_log, `BLOCK ${e.agent}:${e.agentId} tool=${e.tool} ui-start: ${String(input.command ?? "")} rule=tool.ui-start`);
		return deny(
			"plan-guard: starting the owner page (neurastream workspace, or systemctl --user start/restart/enable of neurastream-workspace) is the owner's move, not an agent's.",
			"tool.ui-start",
		);
	}
	// claim release --force frees another Main's claim (plan 20261027_1300 P4): the owner's
	// terminal move, refused for every agent like the ui-start, plan-guard style.
	if (cfg.guards.shell_tools.includes(e.tool) && forceClaimRelease(input)) {
		log(cfg.paths.plan_guard_log, `BLOCK ${e.agent}:${e.agentId} tool=${e.tool} claim-force: ${String(input.command ?? "")} rule=tool.claim-force`);
		return deny("plan-guard: claim release --force frees another Main's claim; that is the owner's move, in a terminal.", "tool.claim-force");
	}
	// The caller may know paths the text search cannot see (structured edits); union, never shrink.
	const paths: string[] = [];
	for (const p of [...(e.paths ?? []), ...q.touchedPaths(e.tool, input, e.cwd)]) if (!paths.includes(p)) paths.push(p);
	const writes: string[] = [];
	const dynamic: string[] = [];
	const own = cfg.guards.write_tools.includes(e.tool) ? q.touchedPaths(e.tool, q.pathArgs(input), e.cwd) : q.shellWriteTargets(e.tool, input, e.cwd, cfg.paths, dynamic);
	for (const p of own) if (!writes.includes(p)) writes.push(p);
	// Notify secrets: no agent, main or sub, reads a webhook URL — with or without the unlock.
	// A call that changes a secret is not a read: its target goes through the protected-write
	// rule above, so the owner's unlock covers it like any guard file. P5g: the scan reads real
	// read targets only — naming a secret-shaped glob in a task brief or in plan text is prose,
	// not a read — so prose tools (task, write/edit) scan just their path argument, while every
	// other tool keeps the whole-input scan (glob/grep patterns arrive through it).
	const secretPaths: string[] = [];
	for (const p of [...(e.paths ?? []), ...q.touchedPaths(e.tool, PROSE_TOOLS[e.tool] === true ? q.pathArgs(input) : input, e.cwd)])
		if (!secretPaths.includes(p)) secretPaths.push(p);
	const secretHit = notifySecretReadHit(secretPaths.filter(p => !writes.includes(p)), cfg);
	if (secretHit) {
		log(cfg.paths.plan_guard_log, `BLOCK ${e.agent}:${e.agentId} tool=${e.tool} notify secret: ${secretHit} rule=tool.notify-secret`);
		return deny(`plan-guard: ${secretHit} is a notify secret path. Only the owner touches the webhook files, in a terminal.`, "tool.notify-secret");
	}
	// Main writes its own rollover note unattended (the note turn has nobody to ask). Only a Write
	// of a .md directly in <state>/rollover/ is exempt; shell writes, subagents and relaunch.json stay refused.
	const rollover = e.agent === "main" && e.tool === "write" && writes.length > 0 && writes.every(p => isRolloverNote(p, cfg));
	const openWrites = e.agent === "main" && e.tool === "write" ? writes.filter(p => !isRolloverNote(p, cfg)) : writes;
	// Raw input that names a guard file is refused too (a shell command spells its target), except for
	// reads, prose/write tools (whose path args are already in openWrites), eval (whose write targets
	// are in openWrites via shellWriteTargets), and Main's rollover note.
	const skipRaw = cfg.guards.read_tools.includes(e.tool) || PROSE_TOOLS[e.tool] === true || cfg.guards.write_tools.includes(e.tool) || e.tool === "eval" || rollover;
	const named = skipRaw ? null : rawProtectedHit(e.tool, input, cfg);
	const hit = protectedHit(openWrites, cfg) ?? named;
	if (hit && unlockUntilMs(cfg) === null) {
		log(cfg.paths.plan_guard_log, `BLOCK ${e.agent}:${e.agentId} tool=${e.tool} protected: ${hit} rule=tool.protected`);
		return deny(protectedText(hit, cfg), "tool.protected");
	}
	if (e.agent === "main") {
		const stop = mainCallStop(e, cfg);
		if (stop) {
			log(cfg.paths.guard_log, `BLOCK tool=${e.tool} after ${readWindow(cfg.paths).mainCalls} calls this turn rule=main.call-budget`);
			return deny(stop, "main.call-budget");
		}
		const d = mainTool(e, input, cfg, runs);
		if (!d.allow) return d;
		const planRefusal = shellPlanRefusal(e, input, paths, writes, dynamic, cfg);
		if (planRefusal) return planRefusal;
		const warn = mainCallWarn(e, cfg);
		// A task brief names paths it does not read; only the other tools' paths count as reads.
		if (e.tool !== "task") recordMainReads(paths.filter(p => !writes.includes(p)), cfg.paths);
		return warn ? { ...d, inject: d.inject ? `${d.inject}\n${warn}` : warn } : d;
	}
	const cap = subCallCap(e.agentId, cfg);
	const why = subRules(e, input, paths, writes, dynamic, cfg, cap, bound);
	if (why) {
		log(cfg.paths.plan_guard_log, `BLOCK sub:${e.agentId} tool=${e.tool} ${why} rule=sub.rule`);
		return deny(`plan-guard: ${why}`, "sub.rule");
	}
	// Subagents may never spawn nested subagents via `task` or `bypass_spawn` shell commands.
	if (e.tool === "task") {
		log(cfg.paths.plan_guard_log, `BLOCK ${e.agent}:${e.agentId} tool=${e.tool} sub-spawn refused rule=sub.launch`);
		return deny('plan-guard: only Main may spawn subagents; report what is needed in your plan\'s "## Progress" instead.', "sub.launch");
	}
	if (cfg.guards.shell_tools.includes(e.tool)) {
		const cmd = String(input?.command ?? input?.code ?? "");
		if (cfg.guards.bypass_spawn.some(entry => bypassRegExp(entry).test(cmd))) {
			log(cfg.paths.plan_guard_log, `BLOCK ${e.agent}:${e.agentId} tool=${e.tool} bypass-spawn refused rule=sub.launch`);
			return deny('plan-guard: only Main may spawn subagents; report what is needed in your plan\'s "## Progress" instead.', "sub.launch");
		}
	}
	const planRefusal = shellPlanRefusal(e, input, paths, writes, dynamic, cfg);
	if (planRefusal) return planRefusal;
	const n = e.calls + 1;
	// The warn band has the global width (sub_max_calls - sub_warn_calls) ending at the cap;
	// unbudgeted subs keep sub_warn_calls exactly.
	const warn = cap === cfg.guards.sub_max_calls ? cfg.guards.sub_warn_calls : Math.max(1, cap - (cfg.guards.sub_max_calls - cfg.guards.sub_warn_calls));
	if (n >= warn && n < cap)
		return {
			allow: true,
			reason: "",
			inject: `plan-guard: call ${n}/${cap}. Update your plan's "## Progress" now (done, verified, next); at ${cap} only that edit is allowed.`,
		};
	return ALLOW;
}
