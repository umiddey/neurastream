// `neurastream spawn`: harness-agnostic subagent launcher gated by core spawn rules.
// Imports adapters only through ../adapters/index.ts and runners only through ../runners/index.ts.

import { readFileSync } from "node:fs";
import path from "node:path";
import { allAdapters, getAdapter, helperBusy, reviewHookProblemForAgent, type HarnessAdapter } from "../adapters/index.ts";
import { MultiRunSource } from "../core/adapter.ts";
import { nowSec } from "../core/clock.ts";
import { checkPair, decidePair, judgePair, type ArmLaunch, type ArmRow } from "../core/compare.ts";
import { canonicalPlan } from "../core/episodes.ts";
import { ConfigError, loadConfig, type Config } from "../core/config.ts";
import { appendRunRow, endRunRow, isTaskCategory, TASK_CATEGORIES } from "../core/oc-run.ts";
import { briefHashOf, escalateRecovery, gatherRecoveryEvidence, gitRevisionClean, markRecoveryDispatched, recoveryKey, reserveRecovery } from "../core/recovery.ts";
import { atRunningCap, auditRoleReport, briefBudget, briefDifficulty, checkSpawn, recordBudgets, reviewSpawnEnd, subCallCap } from "../core/guards.ts";
import { defaultRunner } from "../core/mr-sweep.ts";
import { agentProvider, agentRole, agentsForWork, isKeySpentText, recordOut, resetEpochFromText, SPENT_UNTIL } from "../core/provider-state.ts";
import { readIndex } from "../core/queue/lib.ts";
import { rateLimited } from "../core/rate-limit.ts";
import { recoveryDecision, recordSweepPane, removeSweepPane, sweepDoneSpawns } from "../core/spawn-panes.ts";
import { buildSubagentEnv, resolveSpawnProfile, type AgentLifecycleState, type AgentRunner, type SpawnHandle, type SpawnProfile, type SpawnReadOptions, type SpawnSendResult } from "../core/runner.ts";
import { getRunner, knownRunners } from "../runners/index.ts";

export const SPAWN_USAGE = [
	"usage: neurastream spawn --agent <profile> [--name <id>] [--plan <path>] [--phase <phase>] [--cwd <dir>] (--brief <text> | --brief-file <path>) [--recover-root RUNSTART] [--no-wait] [--json]",
	"       neurastream spawn list [--runner <name>] [--json]",
	"       neurastream spawn read <target> [--source <visible|recent|recent-unwrapped|detection>] [--lines <N>] [--runner <name>] [--json]",
	"       neurastream spawn stop <pane_id> [--runner <name>] [--json]",
	"       neurastream spawn sweep [--runner <name>] [--json]",
	"       neurastream spawn compare start --id <id> --agents <a>,<b> --plans <p1>,<p2> --phase <phase> --brief-file <path> --calls <N> --trust <path>,... [--dry-run]",
	"       neurastream spawn compare judge --id <id>",
	"       neurastream spawn compare verdict --id <id> (--packet <sha256> --pick <A|B|tie> | --pick void --note <why>)",
].join("\n");

/** How long a `--no-wait` spawn waits for the helper to visibly pick its brief up: herdr reports `idle` both before pick-up and for a paste that never submitted (the unsent-brief bug), so the wait alone cannot tell the two apart — the flow presses one Enter and waits again (see `confirmPickUp`). */
const SUBMIT_WAIT_MS = 10_000;

/** How long a turn's end must hold before a waiting spawn believes it (see `settledEnd`). */
const SETTLE_WAIT_MS = 2_000;

/** Injectable seams for `runSpawn` unit tests. */
export interface SpawnDeps {
	loadConfig?: () => Config;
	getAdapter?: (cfg?: Pick<Config, "harness">) => HarnessAdapter;
	allAdapters?: () => HarnessAdapter[];
	getRunner?: (name: string) => AgentRunner;
	knownRunners?: () => string[];
	cwd?: () => string;
	env?: NodeJS.ProcessEnv;
	out?: (line: string) => void;
	err?: (line: string) => void;
}

interface ParsedLaunchArgs {
	agent: string;
	recoverRoot?: number;
	name?: string;
	plan?: string;
	phase?: string;
	cwd?: string;
	category?: string;
	brief?: string;
	briefFile?: string;
	noWait: boolean;
	json: boolean;
}

const READ_SOURCES = new Set<NonNullable<SpawnReadOptions["source"]>>([
	"visible",
	"recent",
	"recent-unwrapped",
	"detection",
]);

/**
 * Normalizes an agent instance name into a valid runner handle matching `[a-z][a-z0-9_-]{0,31}`.
 *
 * Args:
 *     raw (string): Explicit `--name` or fallback profile name
 *
 * Returns:
 *     string: Sanitized handle identifier
 */
export function sanitizeAgentName(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	const prefixed = cleaned === "" ? "sub" : /^[a-z]/.test(cleaned) ? cleaned : `a-${cleaned}`;
	return prefixed.slice(0, 32);
}

/**
 * Reads a `--flag <value>` or `--flag=<value>` argument at index `i`.
 *
 * Args:
 *     args (string[]): CLI argument list
 *     i (number): Current index
 *     flag (string): Flag name without `=`
 *
 * Returns:
 *     { value: string; nextIndex: number } | { error: string }: Parsed value and consumed index, or error
 */
function takeFlagValue(args: string[], i: number, flag: string): { value: string; nextIndex: number } | { error: string } {
	const arg = args[i] ?? "";
	if (arg.startsWith(`${flag}=`)) {
		const value = arg.slice(flag.length + 1);
		return value !== "" ? { value, nextIndex: i } : { error: `${flag} requires a value` };
	}
	const next = args[i + 1];
	if (next === undefined) return { error: `${flag} requires a value` };
	return { value: next, nextIndex: i + 1 };
}

function parseLaunchArgs(args: string[]): ParsedLaunchArgs | { error: string } {
	let agent = "";
	let name: string | undefined;
	let plan: string | undefined;
	let phase: string | undefined;
	let cwd: string | undefined;
	let category: string | undefined;
	let brief: string | undefined;
	let briefFile: string | undefined;
	let noWait = false;
	let recoverRoot: number | undefined;
	let json = false;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--no-wait") {
			noWait = true;
			continue;
		}
		if (arg === "--json") {
			json = true;
			continue;
		}
		const matched = ["--agent", "--name", "--plan", "--phase", "--cwd", "--category", "--brief", "--brief-file", "--recover-root"].find(
			(f) => arg === f || arg.startsWith(`${f}=`),
		);
		if (!matched) return { error: `unknown argument: ${arg}` };
		const taken = takeFlagValue(args, i, matched);
		if ("error" in taken) return taken;
		i = taken.nextIndex;
		switch (matched) {
			case "--agent":
				agent = taken.value;
				break;
			case "--name":
				name = taken.value;
				break;
			case "--plan":
				plan = taken.value;
				break;
			case "--phase":
				phase = taken.value;
				break;
			case "--cwd":
				cwd = taken.value;
				break;
			case "--category":
				category = taken.value;
				break;
			case "--brief":
				brief = taken.value;
				break;
			case "--brief-file":
				briefFile = taken.value;
				break;
			case "--recover-root": {
				const n = Number(taken.value);
				if (!Number.isInteger(n)) return { error: "--recover-root must be a non-negative integer run start" };
				if (Math.sign(n) === -1) return { error: "--recover-root must be a non-negative integer run start" };
				recoverRoot = n;
				break;
			}
		}
	}

	if (!agent.trim()) return { error: "--agent <profile> is required" };
	if (brief !== undefined && briefFile !== undefined) return { error: "pass either --brief or --brief-file, not both" };
	if (brief === undefined && briefFile === undefined) return { error: "--brief <text> or --brief-file <path> is required" };
	if (category !== undefined && !isTaskCategory(category)) {
		return { error: `invalid --category: allowed values are ${TASK_CATEGORIES.join(", ")}` };
	}
	return { agent: agent.trim(), name, plan, phase, cwd, category, brief, briefFile, noWait, json, ...(recoverRoot !== undefined ? { recoverRoot } : {}) };
}

function resolveRunnerName(args: string[], cfg: Config): { runnerName: string; rest: string[]; json: boolean } | { error: string } {
	let runnerName = cfg.spawn.default_runner;
	let json = false;
	const rest: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--json") {
			json = true;
			continue;
		}
		if (arg === "--runner" || arg.startsWith("--runner=")) {
			const taken = takeFlagValue(args, i, "--runner");
			if ("error" in taken) return taken;
			runnerName = taken.value;
			i = taken.nextIndex;
			continue;
		}
		rest.push(arg);
	}
	return { runnerName, rest, json };
}

async function runList(args: string[], cfg: Config, deps: Required<SpawnDeps>): Promise<number> {
	const parsed = resolveRunnerName(args, cfg);
	if ("error" in parsed) {
		deps.err(parsed.error);
		return 2;
	}
	if (parsed.rest.length > 0) {
		deps.err(`unknown argument for spawn list: ${parsed.rest[0]}`);
		return 2;
	}
	try {
		const runner = deps.getRunner(parsed.runnerName);
		const agents = await runner.list();
		if (parsed.json) {
			deps.out(JSON.stringify(agents, null, 2));
		} else if (agents.length === 0) {
			deps.out("no live agents");
		} else {
			for (const a of agents) {
				deps.out(`${a.name}\t${a.kind}\t${a.state}\t${a.paneId}${a.cwd ? `\t${a.cwd}` : ""}`);
			}
		}
		return 0;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (parsed.json) deps.out(JSON.stringify({ ok: false, error: msg }));
		else deps.err(msg);
		return 1;
	}
}

async function runRead(args: string[], cfg: Config, deps: Required<SpawnDeps>): Promise<number> {
	const base = resolveRunnerName(args, cfg);
	if ("error" in base) {
		deps.err(base.error);
		return 2;
	}
	let source: SpawnReadOptions["source"];
	let lines: number | undefined;
	const positional: string[] = [];
	for (let i = 0; i < base.rest.length; i++) {
		const arg = base.rest[i] ?? "";
		if (arg === "--source" || arg.startsWith("--source=")) {
			const taken = takeFlagValue(base.rest, i, "--source");
			if ("error" in taken) {
				deps.err(taken.error);
				return 2;
			}
			if (!READ_SOURCES.has(taken.value as NonNullable<SpawnReadOptions["source"]>)) {
				deps.err(`invalid --source "${taken.value}"`);
				return 2;
			}
			source = taken.value as SpawnReadOptions["source"];
			i = taken.nextIndex;
			continue;
		}
		if (arg === "--lines" || arg.startsWith("--lines=")) {
			const taken = takeFlagValue(base.rest, i, "--lines");
			if ("error" in taken) {
				deps.err(taken.error);
				return 2;
			}
			const n = Number(taken.value);
			if (!Number.isInteger(n) || n < 1) {
				deps.err("--lines must be an integer >= 1");
				return 2;
			}
			lines = n;
			i = taken.nextIndex;
			continue;
		}
		if (arg.startsWith("-")) {
			deps.err(`unknown argument for spawn read: ${arg}`);
			return 2;
		}
		positional.push(arg);
	}
	if (positional.length !== 1) {
		deps.err("usage: neurastream spawn read <target> [--source <source>] [--lines <N>] [--json]");
		return 2;
	}
	const target = positional[0]!;
	try {
		const runner = deps.getRunner(base.runnerName);
		const output = await runner.read(target, { ...(source ? { source } : {}), ...(lines ? { lines } : {}) });
		if (base.json) deps.out(JSON.stringify({ ok: true, target, output }));
		else deps.out(output.replace(/\n$/, ""));
		return 0;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (base.json) deps.out(JSON.stringify({ ok: false, error: msg }));
		else deps.err(msg);
		return 1;
	}
}

async function runStop(args: string[], cfg: Config, deps: Required<SpawnDeps>): Promise<number> {
	const base = resolveRunnerName(args, cfg);
	if ("error" in base) {
		deps.err(base.error);
		return 2;
	}
	const badFlag = base.rest.find((a) => a.startsWith("-"));
	if (badFlag) {
		deps.err(`unknown argument for spawn stop: ${badFlag}`);
		return 2;
	}
	if (base.rest.length !== 1) {
		deps.err("usage: neurastream spawn stop <pane_id> [--json]");
		return 2;
	}
	const paneId = base.rest[0]!;
	try {
		const runner = deps.getRunner(base.runnerName);
		await runner.stop(paneId);
		if (base.json) deps.out(JSON.stringify({ ok: true, stopped: paneId }));
		else deps.out(`stopped ${paneId}`);
		return 0;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (base.json) deps.out(JSON.stringify({ ok: false, error: msg }));
		else deps.err(msg);
		return 1;
	}
}

/**
 * Runs `neurastream spawn sweep`: closes the allow-listed helper panes whose turn has ended.
 * Same shape as `runStop` — resolveRunnerName, getRunner, stdout/JSON — and the sweep itself is
 * `list` + `stop` composed (sweepDoneSpawns), so no new runner call exists.
 */
async function runSweep(args: string[], cfg: Config, deps: Required<SpawnDeps>): Promise<number> {
	const base = resolveRunnerName(args, cfg);
	if ("error" in base) {
		deps.err(base.error);
		return 2;
	}
	const badFlag = base.rest.find((a) => a.startsWith("-"));
	if (badFlag) {
		deps.err(`unknown argument for spawn sweep: ${badFlag}`);
		return 2;
	}
	try {
		const runner = deps.getRunner(base.runnerName);
		const { closed, kept } = await sweepDoneSpawns(cfg, {
			list: () => runner.list(),
			stop: (paneId) => runner.stop(paneId),
			busy: helperBusy(runner),
		});
		if (base.json) deps.out(JSON.stringify({ ok: true, closed, kept }));
		else {
			deps.out(closed.length > 0 ? `closed ${closed.length}: ${closed.join(", ")}` : "no done panes");
			if (kept.length > 0) deps.out(`kept ${kept.length}: ${kept.join(", ")}`);
		}
		return 0;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (base.json) deps.out(JSON.stringify({ ok: false, error: msg }));
		else deps.err(msg);
		return 1;
	}
}

/** Flags each `spawn compare` action takes; every one but `--dry-run` has a value. `--dry-run`, `--packet` and `--note` are optional. */
const COMPARE_FLAGS: Record<string, string[]> = {
	start: ["--id", "--agents", "--plans", "--phase", "--brief-file", "--calls", "--trust", "--dry-run"],
	judge: ["--id"],
	verdict: ["--id", "--pick", "--packet", "--note"],
};

/** One line on a recorded arm: ended, or running/lost by whether its pane still exists. */
async function armState(row: ArmRow, cfg: Config, deps: Required<SpawnDeps>): Promise<string> {
	if (row.end !== undefined) return `${row.agent}: finished (exit ${row.exit})`;
	try {
		const panes = await deps.getRunner(cfg.spawn.profiles[row.profile]?.runner ?? cfg.spawn.default_runner).list();
		return `${row.agent}: ${panes.some((p) => p.name === row.agent) ? "running" : "lost (no pane)"}; never started again`;
	} catch (err) {
		return `${row.agent}: not ended, panes unreadable (${err instanceof Error ? err.message : String(err)})`;
	}
}

/** Runs `neurastream spawn compare`: exit 0 done, 1 launch failed, 2 refused with every problem listed. */
async function runCompare(args: string[], cfg: Config, deps: Required<SpawnDeps>): Promise<number> {
	const [action = "", ...rest] = args;
	const known = COMPARE_FLAGS[action] ?? [];
	const flags: Record<string, string> = {};
	const refuse = (text: string): number => {
		deps.err(`spawn compare: ${text}`);
		return 2;
	};
	for (let i = 0; i < rest.length; i++) {
		const flag = known.find((f) => rest[i] === f || rest[i]!.startsWith(`${f}=`));
		if (!flag) return refuse(`unknown argument: ${rest[i]}`);
		const taken = flag === "--dry-run" ? { value: "yes", nextIndex: i } : takeFlagValue(rest, i, flag);
		if ("error" in taken) return refuse(taken.error);
		flags[flag] = taken.value;
		i = taken.nextIndex;
	}
	const absent = known.filter((f) => !/^--(dry-run|packet|note)$/.test(f) && !flags[f]);
	if (!known.length || absent.length) return refuse(`${absent.length ? `missing ${absent.join(", ")}` : `unknown action "${action}"`}\n${SPAWN_USAGE}`);

	let brief: string;
	try {
		if (action !== "start") {
			deps.out((action === "judge" ? judgePair(cfg, flags["--id"]!) : decidePair(cfg, flags["--id"]!, flags["--pick"]!, flags["--packet"], flags["--note"])).join("\n"));
			return 0;
		}
		brief = readFileSync(path.resolve(flags["--brief-file"]!), "utf8");
	} catch (err) {
		return refuse(String(err));
	}
	const list = (flag: string): string[] => flags[flag]!.split(",").map((v) => v.trim()).filter(Boolean);
	const { spent, problems, launch } = checkPair(cfg, {
		id: flags["--id"]!,
		agents: list("--agents"),
		plans: list("--plans").map((p) => path.resolve(p)),
		phase: flags["--phase"]!,
		brief,
		calls: Number(flags["--calls"]),
		trusted: list("--trust"),
	});
	for (const state of await Promise.all(spent.map((r) => armState(r, cfg, deps)))) deps.out(state);
	if (problems.length) return refuse(`refused:\n${problems.map((p) => `- ${p}`).join("\n")}`);
	const first = launch[0];
	if (!first) return 0;
	deps.out(`base ${first.compare.base}\ncheck ${first.compare.check}\ntrusted ${first.compare.trusted.join(", ")}\ncalls per arm ${first.calls}`);
	if (flags["--dry-run"]) {
		deps.out(`would start ${launch.map((l) => l.name).join(", ")}; the spawn gates run only at launch`);
		return 0;
	}
	// One after the other: a refused first arm must not leave a paid second one without a partner.
	const launchAll = async ([l, ...later]: ArmLaunch[]): Promise<number> => {
		if (!l) return 0;
		const code = await runSpawn(["--agent", l.agent, "--name", l.name, "--plan", l.plan, "--phase", flags["--phase"]!, "--cwd", l.cwd, "--category", "implement", "--brief", brief, "--no-wait"], deps, l);
		if (code === 0) return launchAll(later);
		deps.err(`spawn compare: ${l.name} did not start or never took its brief; no further arm was started`);
		return 1;
	};
	return launchAll(launch);
}

/**
 * Confirms a `--no-wait` helper picked its brief up: herdr reports `idle` both before pick-up and
 * for a long paste that never submitted (the unsent-brief bug — the paste sits in the input as an
 * attachment), so a non-pickup gets exactly one Enter and one more wait. Each wait sits in its own
 * try/catch because herdr's timeout semantics are unverified: a throw reads as not picked up and
 * must not fail the spawn. Returns whether a pick-up state was ever seen; a pane that never
 * picked up has its sweep record removed again, so the sweep can never close it.
 */
async function confirmPickUp(runner: AgentRunner, handle: SpawnHandle): Promise<boolean> {
	const pickUpStates: AgentLifecycleState[] = ["working", "done", "blocked"];
	try {
		const seen = await runner.wait(handle, { until: pickUpStates, timeoutMs: SUBMIT_WAIT_MS });
		if (pickUpStates.includes(seen.state)) return true;
	} catch {
		// a thrown wait reads as not picked up
	}
	if (runner.sendKeys) {
		try {
			await runner.sendKeys(handle, "Enter");
		} catch {
			// best-effort wake; the second wait still decides
		}
	}
	try {
		const seen = await runner.wait(handle, { until: pickUpStates, timeoutMs: SUBMIT_WAIT_MS });
		return pickUpStates.includes(seen.state);
	} catch {
		return false; // still not picked up: the pane stays open for a hand fix
	}
}

/**
 * Returns the end of the helper's turn once it holds. herdr's OpenCode screen plugin reports `idle`
 * when the session appears and `working` some 300 ms later, so the first end can be a false one, and
 * closing the pane on it kills the helper at its first step.
 */
async function settledEnd(runner: AgentRunner, handle: SpawnHandle, ended: SpawnSendResult, timeoutMs: number | undefined): Promise<SpawnSendResult> {
	if (ended.state === "blocked") return ended;
	try {
		const next = await runner.wait(handle, { until: ["working"], timeoutMs: SETTLE_WAIT_MS });
		if (next.state !== "working") return ended;
	} catch {
		return ended; // no work seen in time: the end is real
	}
	return settledEnd(runner, handle, await runner.wait(handle, timeoutMs === undefined ? {} : { timeoutMs }), timeoutMs);
}

/**
 * Sends the brief and waits for the helper's turn to end. herdr's `agent prompt --wait` returns
 * agent_prompt_stalled when it sees no working state within its fixed 5000 ms, but the brief was
 * accepted: a harness still loading a large repo picks it up later (four false stalls in one
 * worktree on 2026-12-15, each closing a healthy pane). On that error the pick-up is confirmed the
 * `--no-wait` way and the turn's end is waited for; a helper that never picks up keeps the error.
 */
async function sendAndWait(runner: AgentRunner, handle: SpawnHandle, brief: string, timeoutMs: number | undefined): Promise<SpawnSendResult> {
	let ended: SpawnSendResult;
	try {
		ended = await runner.send(handle, brief, { wait: true, timeoutMs });
	} catch (err) {
		if (!(err instanceof Error && err.message.includes("agent_prompt_stalled"))) throw err;
		if (!(await confirmPickUp(runner, handle))) throw err;
		ended = await runner.wait(handle, timeoutMs === undefined ? {} : { timeoutMs });
	}
	return settledEnd(runner, handle, ended, timeoutMs);
}

/**
 * Finishes a `--no-wait` spawn: confirms pick-up (one Enter on the unsent-brief path), takes the
 * sweep record back out when the helper never picked up, and prints the result. `runSpawn` returns this promise
 * straight out of its launch loop — no new `await` may sit in that loop body (lint). All failures
 * here are caught: the spawn must not fail because a wait, a wake or a record did.
 */
async function finishNoWait(opts: {
	runner: AgentRunner;
	handle: SpawnHandle;
	cfg: Config;
	json: boolean;
	out: (line: string) => void;
	profile: { agent: string; runner: string };
	harness: string;
	fallbackFrom?: string;
	failoverFrom?: string;
	run?: number;
	/** A comparison arm: a helper that never took its brief is a failed launch, so its twin is not paid for. */
	arm: boolean;
}): Promise<number> {
	const pickedUp = await confirmPickUp(opts.runner, opts.handle);
	if (!pickedUp) {
		// the record was made at pane creation: a never-picking-up pane is not the sweep's to
		// close, so take the entry back out
		try {
			removeSweepPane(opts.cfg, opts.handle.paneId);
		} catch {
			// a failed removal leaves a stale entry the sweep prunes when the pane goes; never fail the spawn
		}
		if (opts.run !== undefined) {
			// no sweep entry will ever close this pane, so end the open row now
			try {
				endRunRow(opts.cfg, opts.handle.name, opts.run, { exit: 1, final: false });
			} catch {
				// a failed ledger write must never fail the spawn
			}
		}
	}
	if (opts.json) {
		opts.out(
			JSON.stringify({
				ok: true,
				agent: opts.profile.agent,
				name: opts.handle.name,
				harness: opts.harness,
				...(opts.fallbackFrom ? { fallbackFrom: opts.fallbackFrom } : {}),
				...(opts.failoverFrom ? { failoverFrom: opts.failoverFrom } : {}),
				runner: opts.profile.runner,
				paneId: opts.handle.paneId,
			}),
		);
	} else {
		const via = opts.fallbackFrom
			? `${opts.harness} fallback from ${opts.fallbackFrom} via ${opts.profile.runner}`
			: `${opts.harness} via ${opts.profile.runner}`;
		const failoverNote = opts.failoverFrom ? `, failover from ${opts.failoverFrom}` : "";
		opts.out(`spawned ${opts.handle.name} in pane ${opts.handle.paneId} (${via}${failoverNote})`);
	}
	return opts.arm && !pickedUp ? 1 : 0;
}

function loadBrief(parsed: ParsedLaunchArgs): string {
	const raw = parsed.brief !== undefined ? parsed.brief : readFileSync(path.resolve(parsed.briefFile!), "utf8");
	if (!raw.trim()) throw new Error("brief text must be non-empty");
	if (!parsed.plan) return raw;
	const planPath = path.resolve(parsed.plan);
	return raw.includes(planPath) ? raw : `Plan: ${planPath}\n\n${raw}`;
}

function inferPlanPath(parsed: ParsedLaunchArgs, brief: string, cfg: Config): string | undefined {
	const report = auditRoleReport(brief);
	if (report) return report;
	if (parsed.plan) return path.resolve(parsed.plan);
	try {
		return readIndex(cfg.paths.queue_index).find((file) => brief.includes(file));
	} catch {
		return undefined;
	}
}

/**
 * Records a provider lockout to `provider-out.jsonl` when a helper output or error
 * matches `cfg.guards.rate_limit` and the agent's provider is known.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     agent (string): Agent/profile name being spawned
 *     text (string): Helper output or error text to inspect
 *     now (number): Current unix epoch seconds
 *
 * Returns:
 *     boolean: True when a rate limit was detected in `text`
 */
function maybeRecordSpawnRateLimit(cfg: Config, agent: string, text: string, now: number = nowSec()): boolean {
	const spent = isKeySpentText(text);
	if (!spent && !rateLimited("error", text, cfg.guards.rate_limit)) return false;
	const provider = agentProvider(cfg, agent);
	if (provider) {
		if (spent) {
			recordOut(cfg, provider, SPENT_UNTIL, "spawn-key-spent", Math.floor(now), true);
			return true;
		}
		const parsedEpoch = resetEpochFromText(
			text,
			{
				pattern: cfg.quota.reset_pattern,
				zone: cfg.quota.reset_tz,
			},
			now,
		);
		const fallbackDuration = Math.min(1800, cfg.guards.rate_limit.probe_interval_s * cfg.guards.rate_limit.max_probes);
		const fallbackEpoch = Math.floor(now) + fallbackDuration;
		recordOut(cfg, provider, parsedEpoch ?? fallbackEpoch, "spawn-rate-limit", Math.floor(now));
	}
	return true;
}

/**
 * Finds the next reachable agent with the same functional role as `failedAgent`, in the order the
 * spawn gate uses for the same brief.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     failedAgent (string): Agent name that hit a rate limit
 *     now (number): Current unix epoch seconds
 *     brief (string): Task brief text
 *     runningJobs (string[] | undefined): Running labels; quota routing leaves capped agents out
 *
 * Returns:
 *     string | null: Next reachable same-role agent name, or null when none are available or the brief is an audit (its hooks were checked for the first agent only)
 */
function nextSameRoleAgent(cfg: Config, failedAgent: string, now: number, brief: string, runningJobs: string[] | undefined): string | null {
	if (auditRoleReport(brief)) return null;
	const { difficulty } = briefDifficulty(brief, cfg);
	const order = agentsForWork(cfg, agentRole(cfg, failedAgent), difficulty, now, (agent) => !atRunningCap(agent, runningJobs, cfg));
	return order.find((agent) => agent !== failedAgent) ?? null;
}

/**
 * Executes `neurastream spawn` and its management subcommands (`list`, `read`, `stop`, `sweep`).
 * Refuses mutating launch and `stop` calls when `NEURASTREAM_ROLE === "sub"`, enforces core
 * `checkSpawn` gates for Main before resolving the spawn profile, adapter launch spec, subagent
 * environment, and configured `AgentRunner`, and automatically fails over once to the next
 * reachable same-role agent when a helper hits a rate limit.
 *
 * Args:
 *     args (string[]): CLI arguments after `spawn`
 *     injectedDeps (SpawnDeps): Optional dependency overrides for tests
 *     arm (ArmLaunch): Comparison arm, passed only by `spawn compare`; it never falls back to another harness or agent
 *
 * Returns:
 *     Promise<number>: Process exit code (0 success, 1 runtime/blocked/rate-limited error, 2 gate refusal or usage error)
 */
export async function runSpawn(args: string[], injectedDeps: SpawnDeps = {}, arm?: ArmLaunch): Promise<number> {
	const deps: Required<SpawnDeps> = {
		loadConfig: injectedDeps.loadConfig ?? (() => loadConfig()),
		getAdapter: injectedDeps.getAdapter ?? getAdapter,
		allAdapters: injectedDeps.allAdapters ?? allAdapters,
		getRunner: injectedDeps.getRunner ?? getRunner,
		knownRunners: injectedDeps.knownRunners ?? knownRunners,
		cwd: injectedDeps.cwd ?? (() => process.cwd()),
		env: injectedDeps.env ?? process.env,
		out: injectedDeps.out ?? ((line) => console.log(line)),
		err: injectedDeps.err ?? ((line) => console.error(line)),
	};

	if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
		deps.out(SPAWN_USAGE);
		return args.length === 0 ? 2 : 0;
	}

	const sub = args[0];
	if (sub !== "list" && sub !== "read" && deps.env.NEURASTREAM_ROLE === "sub") {
		const reason = "neurastream spawn: only Main may spawn or stop subagents (NEURASTREAM_ROLE=sub)";
		if (args.includes("--json")) deps.out(JSON.stringify({ ok: false, allow: false, reason }));
		else deps.err(reason);
		return 2;
	}

	let cfg: Config;
	try {
		cfg = deps.loadConfig();
	} catch (err) {
		deps.err(err instanceof ConfigError ? err.message : String(err));
		return 1;
	}

	if (sub === "list") return runList(args.slice(1), cfg, deps);
	if (sub === "read") return runRead(args.slice(1), cfg, deps);
	if (sub === "stop") return runStop(args.slice(1), cfg, deps);
	if (sub === "sweep") return runSweep(args.slice(1), cfg, deps);
	if (sub === "compare") return runCompare(args.slice(1), cfg, deps);

	const parsed = parseLaunchArgs(args);
	if ("error" in parsed) {
		deps.err(`${parsed.error}\n${SPAWN_USAGE}`);
		return 2;
	}

	let brief: string;
	try {
		brief = loadBrief(parsed);
	} catch (err) {
		deps.err(err instanceof Error ? err.message : String(err));
		return 2;
	}

	const initialAgentId = sanitizeAgentName(parsed.name ?? parsed.agent);
	const cwd = parsed.cwd ? path.resolve(parsed.cwd) : deps.cwd();
	const primary = deps.getAdapter(cfg);
	const others = deps.allAdapters().filter((a) => a.name !== primary.name);
	const runSource = new MultiRunSource([primary, ...others].map((a) => a.runSource(cfg)));
	// The live-name gate needs the running helpers when an explicit --name is given (planner and reviewer
	// names always are): a finished planner's name may be spawned again. A runner that cannot list leaves
	// runningJobs undefined, so that gate fails closed.
	let runningJobs: string[] | undefined;
	if (parsed.name) {
		try {
			const runnerName = cfg.spawn.profiles[parsed.agent]?.runner ?? cfg.spawn.default_runner;
			runningJobs = (await deps.getRunner(runnerName).list()).map((a) => a.name);
		} catch {
			runningJobs = undefined;
		}
	}
	const reviewHookProblem = reviewHookProblemForAgent(parsed.agent, cfg, {
		getAdapter: deps.getAdapter,
		allAdapters: deps.allAdapters,
		knownRunners: deps.knownRunners,
		audit: auditRoleReport(brief) !== null,
	});
	const decision = checkSpawn(
		{
			agent: parsed.agent,
			invocationKind: "task",
			brief,
			name: initialAgentId,
			runningJobs,
			...(reviewHookProblem === undefined ? {} : { reviewHookProblem }),
		},
		cfg,
		defaultRunner,
		runSource,
	);
	if (!decision.allow) {
		if (parsed.json) deps.out(JSON.stringify({ ok: false, allow: false, reason: decision.reason }));
		else deps.err(decision.reason);
		return 2;
	}

	if (decision.inject) deps.err(decision.inject);

	const planPath = inferPlanPath(parsed, brief, cfg);
	let recoveryKeyValue: string | undefined;
	let recoveryAttempt = 1;
	if (parsed.recoverRoot !== undefined) {
		const rootStart = parsed.recoverRoot;
		const gathered = gatherRecoveryEvidence(cfg, initialAgentId, rootStart, { briefHash: briefHashOf(brief), plan: planPath, phase: parsed.phase, cwd });
		const verdict = recoveryDecision(gathered.evidence);
		const key = recoveryKey(initialAgentId, rootStart);
		const tailText = typeof gathered.rootRow?.["tail"] === "string" ? gathered.rootRow["tail"] : "";
		if (!verdict.eligible) {
			if (gathered.evidence.ownership !== "confirmed") escalateRecovery(cfg, "ambiguous", key, verdict.reason);
			if (/\bci\b|pipeline/i.test(tailText)) escalateRecovery(cfg, "ci", key, verdict.reason);
			const reason = "bounded recovery refused: " + verdict.reason;
			if (parsed.json) deps.out(JSON.stringify({ ok: false, allow: false, reason }));
			else deps.err(reason);
			return 2;
		}
		const rowCallBudget = gathered.rootRow?.["callBudget"];
		const carriedCalls = typeof rowCallBudget === "number" ? rowCallBudget : briefBudget(brief);
		const rowTimeoutMs = gathered.rootRow?.["timeoutMs"];
		const carriedMs = typeof rowTimeoutMs === "number" ? rowTimeoutMs : cfg.spawn.timeout_ms;
		const reserved = reserveRecovery(cfg, { agent: initialAgentId, rootRun: rootStart, plan: gathered.plan, phase: gathered.phase, claimMain: gathered.claimMain, revision: gathered.evidence.expectedRevision ?? "", remainingCalls: carriedCalls, remainingMs: carriedMs });
		if (!reserved.ok) {
			escalateRecovery(cfg, "exhausted", key, reserved.reason);
			if (/\bci\b|pipeline/i.test(tailText)) escalateRecovery(cfg, "ci", key, reserved.reason);
			const reason = "bounded recovery refused: " + reserved.reason;
			if (parsed.json) deps.out(JSON.stringify({ ok: false, allow: false, reason }));
			else deps.err(reason);
			return 2;
		}
		recoveryKeyValue = reserved.reservation.key;
		recoveryAttempt = reserved.reservation.attempts;
	}
	let currentAgent = parsed.agent;
	let failoverFrom: string | undefined;

	for (let attempt = 0; attempt < 2; attempt++) {
		if (!Object.hasOwn(cfg.spawn.profiles, currentAgent)) {
			const reason = `spawn: no spawn profile "${currentAgent}" in spawn.profiles (config.yml): add one with its model, or pick a profiled agent`;
			if (parsed.json) deps.out(JSON.stringify({ ok: false, allow: false, reason }));
			else deps.err(reason);
			return 2;
		}
		const agentId = sanitizeAgentName(parsed.name ?? currentAgent);
		let handle: SpawnHandle | null = null;
		let profile: SpawnProfile | null = null;
		let runner: AgentRunner | null = null;
		let keepPane = false;
		let waitingOnHelper = false;
		let run: number | undefined;
		let launchStart: number;
		// failedOver: this attempt hit a rate limit and its name moved to the next agent; it did no work.
		let outcome: { exit: number; final: boolean; failedOver?: boolean } = { exit: 1, final: false };
		let sweepOwnsPane = false;
		const handoffPaneToSweep = (detail: string): void => {
			if (!handle) return;
			keepPane = true;
			try {
				recordSweepPane(cfg, handle.paneId, handle.name, Date.now(), run);
			} catch {
				// a failed record just leaves the pane hand-stoppable
			}
			sweepOwnsPane = true;
			deps.err(`spawn: ${handle.name} ${detail}`);
		};

		try {
			profile = resolveSpawnProfile(currentAgent, cfg, {
				knownRunners: deps.knownRunners(),
				knownHarnesses: deps.allAdapters().map((a) => a.name),
				defaultHarness: process.env.NEURASTREAM_HARNESS,
			});
			const resolvedProfile = profile;
			runner = deps.getRunner(resolvedProfile.runner);
			const activeRunner = runner;
			const writeRow = (harnessName: string): number => appendRunRow(cfg, {
				agent: agentId,
				model: resolvedProfile.model ?? `${harnessName}:${resolvedProfile.agent}`,
				plan: planPath ? canonicalPlan(planPath) : "",
				phase: parsed.phase,
				role: resolvedProfile.role,
				category: parsed.category,
				start: launchStart!,
				cwd,
				profile: resolvedProfile.agent,
				briefHash: briefHashOf(brief),
				revision: gitRevisionClean(cwd).revision ?? undefined,
				callBudget: arm?.calls ?? briefBudget(brief) ?? undefined,
				timeoutMs: resolvedProfile.timeoutMs,
				compare: arm?.compare,
				...(parsed.recoverRoot !== undefined ? { recoveryRoot: parsed.recoverRoot, attempt: recoveryAttempt } : {}),
			});

			const startWithHarness = async (harnessName: string): Promise<SpawnHandle> => {
				const targetAdapter = deps.getAdapter({ harness: harnessName });
				const effectiveProfile =
					harnessName === resolvedProfile.harness ? resolvedProfile : { ...resolvedProfile, harness: harnessName };
				const spec = targetAdapter.subagentLaunchSpec?.(effectiveProfile, cfg) ?? {
					kind: harnessName,
					args: resolvedProfile.args,
					env: resolvedProfile.env,
				};
				launchStart = nowSec();
				const env = buildSubagentEnv({
					agentId,
					launchStart,
					plan: planPath,
					phase: parsed.phase,
					role: resolvedProfile.role,
					extra: { ...resolvedProfile.env, ...spec.env },
				});
				targetAdapter.prepareSubagentCwd?.(cwd, cfg);
				if (arm) {
					// The row comes first: a crash from here on costs a void trial, never a second paid run.
					// Only the start that owns the row may write the cap.
					run = writeRow(harnessName);
					recordBudgets({ [agentId]: arm.calls }, cfg.paths);
					if (subCallCap(agentId, cfg) !== arm.calls) throw new Error(`spawn: could not record the call budget of ${agentId}; no pane opened`);
				}
				return activeRunner.start({
					name: agentId,
					kind: spec.kind,
					cwd,
					env,
					args: spec.args,
					direction: resolvedProfile.direction,
					startTimeoutMs: resolvedProfile.startTimeoutMs,
				});
			};

			let activeHarness = resolvedProfile.harness;
			let fallbackFrom: string | undefined;
			try {
				handle = await startWithHarness(resolvedProfile.harness);
			} catch (primaryErr) {
				if (arm || !resolvedProfile.fallbackHarness) throw primaryErr;
				const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
				if (!parsed.json) {
					deps.err(`spawn: ${resolvedProfile.harness} failed to start (${primaryMsg}); falling back to ${resolvedProfile.fallbackHarness}`);
				}
				activeHarness = resolvedProfile.fallbackHarness;
				fallbackFrom = resolvedProfile.harness;
				handle = await startWithHarness(resolvedProfile.fallbackHarness);
			}

			// The pane exists: give the run its oc-runs row (an arm has one already). A failed write leaves
			// `run` undefined and every later end call skips — a ledger write must never fail the spawn.
			try {
				run ??= writeRow(activeHarness);
			} catch {
				// a failed ledger write must never fail the spawn
			}

			if (run !== undefined) {
				if (recoveryKeyValue !== undefined) {
					try {
						markRecoveryDispatched(cfg, recoveryKeyValue, run, agentId);
					} catch {
						// a failed ledger write must never fail the spawn
					}
				}
			}
			if (parsed.noWait) {
				// The pane exists (start succeeded, run row appended): record it for the sweep
				// before the brief goes out, so a spawner killed during pick-up confirm still
				// leaves a record the sweep can close.
				try {
					recordSweepPane(cfg, handle.paneId, handle.name, Date.now(), run);
				} catch {
					// a failed record just leaves the pane hand-stoppable; never fail the spawn
				}
				await activeRunner.send(handle, brief, { wait: false });
				keepPane = true;
				// The pane stays open (the finally above skips stop); finishNoWait carries the
				// pick-up wait, the one Enter on the unsent-brief path, and the no-pickup removal.
				sweepOwnsPane = true;
				return finishNoWait({
					runner: activeRunner,
					handle,
					cfg,
					json: parsed.json,
					out: deps.out,
					profile: { agent: resolvedProfile.agent, runner: resolvedProfile.runner },
					harness: activeHarness,
					...(fallbackFrom ? { fallbackFrom } : {}),
					...(failoverFrom ? { failoverFrom } : {}),
					run,
					arm: arm !== undefined,
				});
			}

			waitingOnHelper = true;
			const sent = await sendAndWait(activeRunner, handle, brief, resolvedProfile.timeoutMs);
			waitingOnHelper = false;
			const output = await activeRunner.read(handle, { source: "recent-unwrapped" });
			const eventNow = nowSec();
			const rateLimitHit = maybeRecordSpawnRateLimit(cfg, resolvedProfile.agent, output, eventNow);
			if (rateLimitHit && attempt === 0) {
				const nextAgent = nextSameRoleAgent(cfg, resolvedProfile.agent, eventNow, brief, runningJobs);
				if (nextAgent) {
					keepPane = false;
					deps.err(`spawn: ${resolvedProfile.agent} hit rate limit; failing over to ${nextAgent}`);
					failoverFrom = resolvedProfile.agent;
					outcome = { exit: 1, final: false, failedOver: true };
					currentAgent = nextAgent;
					continue;
				}
			}

			const blocked = sent.state === "blocked";
			const rawStatus = sent.state ?? "done";
			const stillBusy = !rateLimitHit && (rawStatus === "idle" || rawStatus === "done") && (await helperBusy(activeRunner)(handle));
			const status = stillBusy ? "working" : rawStatus;
			const failed = blocked || rateLimitHit;
			outcome = { exit: failed ? 1 : 0, final: !failed && output.trim() !== "" };
			if (stillBusy) {
				handoffPaneToSweep(`still running a background task in pane ${handle.paneId}; pane kept, Main is woken when it is done`);
			} else if (blocked && !rateLimitHit) {
				keepPane = true;
			}
			const reviewNote = !failed && !stillBusy ? reviewSpawnEnd(agentId, cfg) : null;
			if (parsed.json) {
				deps.out(
					JSON.stringify({
						ok: !failed,
						...(blocked ? { blocked: true } : {}),
						...(rateLimitHit ? { rateLimited: true } : {}),
						...(reviewNote ? { reviewNote } : {}),
						agent: resolvedProfile.agent,
						name: handle.name,
						harness: activeHarness,
						...(fallbackFrom ? { fallbackFrom } : {}),
						...(failoverFrom ? { failoverFrom } : {}),
						runner: resolvedProfile.runner,
						paneId: handle.paneId,
						status,
						keptPane: keepPane,
						output,
					}),
				);
			} else {
				if (output.trim() !== "") deps.out(output.replace(/\n$/, ""));
				else deps.out(`${handle.name} finished (${status})`);
				if (reviewNote) deps.err(reviewNote);
				if (rateLimitHit) deps.err(`spawn: ${handle.name} hit rate limit`);
				else if (blocked) deps.err(`spawn: ${handle.name} is blocked and requires input`);
			}
			return failed ? 1 : 0;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			// A wait that times out says nothing about the helper: it is usually still working.
			// Closing its pane would kill the run, so keep it and hand it to the done-pane sweep.
			if (waitingOnHelper && handle && /failed \[timeout\]/.test(msg)) {
				handoffPaneToSweep(`still running in pane ${handle.paneId} after the wait timeout; pane kept, the sweep closes it when done`);
			}
			const eventNow = nowSec();
			const rateLimitHit = profile ? maybeRecordSpawnRateLimit(cfg, profile.agent, msg, eventNow) : false;
			if (rateLimitHit && profile && !arm && attempt === 0) {
				const nextAgent = nextSameRoleAgent(cfg, profile.agent, eventNow, brief, runningJobs);
				if (nextAgent) {
					keepPane = false;
					deps.err(`spawn: ${profile.agent} hit rate limit; failing over to ${nextAgent}`);
					failoverFrom = profile.agent;
					outcome = { exit: 1, final: false, failedOver: true };
					currentAgent = nextAgent;
					continue;
				}
			}
			if (parsed.json) {
				deps.out(
					JSON.stringify({
						ok: false,
						error: msg,
						...(failoverFrom ? { failoverFrom } : {}),
						...(handle ? { paneId: handle.paneId } : {}),
					}),
				);
			} else {
				deps.err(msg);
			}
			return 1;
		} finally {
			// One end per attempt, here, not at each return. The sweep owns the row when the pane
			// was handed off (timeout keep, or the --no-wait return, whose finally runs before
			// finishNoWait settles) — then the sweep ends the row instead.
			if (run !== undefined && !sweepOwnsPane) {
				try {
					endRunRow(cfg, agentId, run, outcome);
				} catch {
					// a failed ledger write must never fail the spawn
				}
			}
			if (!keepPane && handle && runner) {
				try {
					await runner.stop(handle);
				} catch {
					// best-effort pane cleanup on completion or failure
				}
			}
		}
	}
	return 1;
}
