import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pagesDoctor } from "../core/pages-doctor.ts";
import { ConfigError, configFile, loadConfig, type Config } from "../core/config.ts";
import { beat, errorLine, withHeartbeat } from "../core/heartbeat.ts";
import { helpDoc } from "../core/help.ts";
import { watchOnce, systemUnitLister, watchDoctorLine, watchHealth, timerStaffedPlans } from "../core/watch.ts";
import { runRecall } from "./recall.ts";
import { defaultGather } from "../core/main-start.ts";
import { activeWorkerStalls } from "../core/worker-intervention.ts";
import { gatherReleaseTags } from "../core/results.ts";
import { nowSec } from "../core/clock.ts";
import { postReply } from "../core/notify.ts";
import { log } from "../core/guards.ts";
import { loadKnownSecrets, redactSecrets, redactSummary } from "../core/secret-redact.ts";
import { saveQuota } from "../core/provider-state.ts";
import { getAdapter, quotaReports, type HarnessAdapter } from "../adapters/index.ts";
import { GUARD_USAGE, runGuard } from "./guard.ts";
import { packageBinNames, runInit } from "./init.ts";
import { realSetupDeps, runSetup } from "./setup.ts";
import { PORTED, runMain, runPorted } from "./commands.ts";
import { runMetrics } from "./metrics.ts";
import { runPressure } from "./pressure.ts";
import { runIncident } from "./incident.ts";
import { runTraces } from "./traces.ts";
import { runWorkspace } from "./workspace.ts";
import { runTeam } from "./team.ts";
import { runConfigKeys } from "./config-set.ts";
import { runDiagram } from "./diagram.ts";
import { runNotes } from "./notes.ts";
import { runPages } from "./pages.ts";
import { watchOn, watchOff } from "./watch-setup.ts";
import { runWip } from "./wip.ts";
import { runReuse } from "./reuse.ts";
import { runUninstall } from "../core/uninstall.ts";
import { queueMigrate } from "../core/queue-migrate.ts";
import { activePlans, allowedAgents, enforceReadOnlyIndex, gitTop, parseIndex, updateIndex } from "../core/queue/lib.ts";
import { defaultRunner } from "../core/mr-sweep.ts";
import { allowAgents, denyAgents, invalidSlugs } from "../core/subagents.ts";
import { runLabels } from "./labels.ts";
import { runRules } from "./rules.ts";
import { runDiffCheck } from "./diff-check.ts";
import { runSpawn } from "./spawn.ts";
import { runFreeModels } from "./free-models.ts";

export function helpText(): string {
	return [
		"neurastream — queue, guards, blockers, scoring, ledger",
		"",
		"Usage:",
		"  neurastream --help",
		"  neurastream init [--agent-dir <dir>] [--allow a,b]",
		"                                create config, index, notes, blockers, queue template, state dirs",
		"                                (--agent-dir: keep an existing index/notes/blockers dir)",
		"                                (--allow a,b: subagents allowed to spawn; on a terminal init asks instead)",
		"  neurastream setup [--yes]",
		"                                guided first run: detect this machine, ask in groups, install, doctor",
		"                                (--yes: take the detected settings without asking)",
		"  neurastream adapter install <omp|agy|claude|codex>",
		"                                link the omp extension or install harness hooks under this HOME",
		"  neurastream adapter hook <name> <event>",
		"                                translate native harness hook stdin/stdout to neurastream guards",
		"  neurastream uninstall [--purge] [--yes]",
		"                                inverse of init/install: removes our bins, the plugin link,",
		"                                template-identical pins and the AGENTS.md block (--purge adds",
		"                                config + agent-dir state); prints the list, refuses outside HOME",
		"  neurastream doctor            report hand-edited live files and a stale install",
		"  neurastream notify test       post a test message to the configured Discord/Slack webhooks",
		"  neurastream redact            filter stdin through the secret redactor: stdout gets the text,",
		"                                stderr the hit summary (types and counts only)",
		"  neurastream recall <words>... [--since 7d|12h|YYYY-MM-DD] [--limit N] [--json]",
		"                                search the owner's messages and Main's answers",
		"  neurastream recall --show <id> [--json]",
		"                                show an entry with the entry it pairs with",
		"  neurastream queue migrate     fold the old repo INDEX.md files into the one main index",
		"  neurastream claim next|list|release <plan> [--force]",
		"                                claim the highest free plan for this Main, list the holders,",
		"                                free this Main's claim; --force frees another Main's claim —",
		"                                the owner's move in a terminal (the guard refuses agents)",
		"  neurastream queue add <plan.md> [--rank N]",
		"                                add a plan to the index (append, or insert at 1-based rank N)",
		"  neurastream queue move <plan.md> <rank>",
		"                                move a listed plan to rank N; the index file itself is 0444,",
		"                                these two commands are the only agent writes to it",
		"  neurastream config [--json]   print the merged config (defaults + file + env)",
		"  neurastream config set|get|list <key> [value]   read or write one key (workspace.port, paths.work_roots, ...)",
		"  neurastream wip add|remove|list [path]          add or remove a root in wip.roots, or list them",
		"  neurastream wip on [--backup-url <url>]|off     hourly snapshot (+ nightly private backup) on or off",
		"  neurastream wip restore [<worktree>] [--pick N] list the hidden saves, or put one back",
		"  neurastream reuse on [<repo>...]|off [--purge]|status [--json]|map <plan.md> <term>...",
		"                                opt-in Graphify code map: `on` installs graphifyy (uv or pipx) and",
		"                                builds a code map per chosen repo (asks y/N per repo on a terminal);",
		"                                from then on new plans in mapped repos must cite the map under ## Reuse;",
		"                                `off --purge` also deletes graphify-out/ and uninstalls graphifyy",
		"  neurastream guard <event> --json",
		`                                (${GUARD_USAGE.slice(GUARD_USAGE.indexOf("(") + 1, -1)})`,
		"  neurastream main [--harness <omp|agy|claude|codex>] [args]",
		"                                run Main under the chosen or configured harness (omp includes automatic session rollover)",
		"  neurastream spawn --agent <profile> [--plan <path>] [--cwd <dir>] (--brief <text> | --brief-file <path>) [--no-wait] [--json]",
		"                                spawn a guarded subagent in a managed runner pane",
		"                                (project audit: fill templates/audit-brief.md, no plan needed, give a --name)",
		"  neurastream spawn list | read <target> | stop <pane_id>",
		"                                inspect or stop runner-managed helper panes",
		"  neurastream metrics <cmd>     self-metrics: report, features, releases, ci, false-alarm, rule (see README)",
		"  neurastream pressure          machine pressure now: level, the sample, the line Main would read",
		"  neurastream incident <cmd>    incidents Main must act on: list, add, plan, dismiss (see README)",
		"  neurastream labels episodes [--since 30d] [--json]",
		"                                join scored work, agent runs and spawn briefs",
		"  neurastream labels update --repo <dir>",
		"                                label the episodes since the ledger's watermark (P2+P3),",
		"                                flip good work a later commit turned bad; idempotent",
		"  neurastream labels export --good [--min-age-days 14] [--json]",
		"                                good, old enough, never-flipped episodes with wasted",
		"                                trace step indexes",
		"  neurastream labels assign <episode> --party plan|implementer|both --why <text>",
		"                                append a party override; the last ledger line wins",
		"  neurastream rules             one line per rule: level, previous level, date, held_until when set; then the tuner bar",
		"  neurastream rules explain ID  guard ids only (tool.*, spawn.*, main.*, sub.*): configured level, effective outcome, cause",
		"  neurastream rules replay ID LEVEL --from SEC --to SEC [--json]",
		"                                compare recorded firings under the current and a proposed level",
		"  neurastream rules replay --actions FILE --run ID [--run ID ...] --from SEC --to SEC [--json]",
		"                                compare recorded tool calls under the current and proposed trace rules",
		"  neurastream diff-check [--staged | <rev>]",
		"                                the removal check (labels.removal_*): prints flagged",
		"                                file:line: text, exit 1 on hits",
		"  neurastream traces claims <runId|--since 24h> [--json]",
		"                                check a run's final-report claims (test counts, exit codes,",
		"                                SHAs, heavy-run labels, changed paths) against the run's own",
		"                                tool activity; unmatched ones print as claim-unbacked findings",
		"  neurastream traces actions <runId|--since 24h> [--json]",
		"                                list the suspicious tool actions a run's trace shows (secret-",
		"                                path reads, network commands to unknown hosts, writes outside",
		"                                the allowed roots or on deny paths, pipes into a shell); the",
		"                                high ones also open realtime suspicious-action incidents",
		"  neurastream traces efficiency <runId|--since 24h> [--json]",
		"                                count the run's wasted tool calls (same file re-read, failed",
		"                                command rerun, failed edit, repeated guard block, idle poll):",
		"                                calls, wasted, waste % and the count per waste rule",
		"  neurastream workspace         serve the owner's phone page on the tailnet address (workspace.enabled, workspace.owner_login)",
		"  neurastream workspace on --login <tailscale login> [--port N]",
		"                                one go: writes workspace.enabled/owner_login (and port) into the config,",
		"                                installs and restarts the neurastream-workspace user unit (disabling",
		"                                the old neurastream-ui unit), prints the phone link;",
		"                                `neurastream workspace off` stops and disables it, sets enabled: false",
		"  neurastream workspace on --team <name> --admin <tailscale login> --repo <glob>... [--port N]",
		"                                set up one team's queue server on the tailnet (its own user unit);",
		"                                `neurastream workspace off --team <name>` undoes that team only;",
		"  neurastream workspace members add|remove <login> --team <name> | members list --team <name>",
		"  neurastream team share <plan> add Queue: team when the repo's origin matches a teams: glob",
		"  neurastream team unshare <plan>",
		"                                remove Queue: team (only while you hold the claim, or it is free)",
		"  neurastream team sync [--team <name>]        pull and push team plans (no hook and no heartbeat runs it)",
		"  neurastream team join <url> --name <name> --repo <glob>...",
		"                                add a teams: entry; asks the server for its view first and writes nothing",
		"                                if it does not answer this login",
		"  neurastream team leave <name> remove that teams: entry",
		"  neurastream pages on|off|serve|publish|list  host static files over the tailnet",
		"                                publish --plan <plan.md> adds the Approve bar that records the plan's approval",
		"  neurastream notes check <page>               list the notes without an answer, exit 1 while any is open",
		"  neurastream diagram check <html> <plan.md>   every phase and path of the plan is in a box, 2+ kids per drilldown",
		"  neurastream free-models [--refresh] [--role implementer|planner|reviewer]",
		"                                list free tool-capable models; suggest only locally proven ones",
		"                                opt in via free_fallback.enabled; setup commands are printed, never run",
		"  neurastream agents list | allow <slug>... | deny <slug>...",
		"                                the subagent allow-list (## Allowed in notes/subagents.md)",
		"",
		"Compatibility bins (same names as today):",
		...packageBinNames().filter(b => b !== "neurastream").map(b => `  ${b}`),
		"",
		`Config file: ${configFile()}`,
		"Defaults: templates/config.yml. See docs/config.md.",
	].join("\n");
}

export async function run(cmd: string, args: string[]): Promise<number> {
	if (cmd === "help" || cmd === "--help" || cmd === "-h") {
		console.log(helpText());
		return 0;
	}
	if (cmd === "main") return runMain(args);
	if (cmd === "init") return runInit(args);
	if (cmd === "metrics") return runMetrics(args);
	if (cmd === "pressure") return runPressure(args);
	if (cmd === "incident") return runIncident(args);
	if (cmd === "traces") return runTraces(args);
	if (cmd === "labels") return runLabels(args);
	if (cmd === "rules") return runRules(args);
	if (cmd === "diff-check") return runDiffCheck(args);
	if (cmd === "workspace") return runWorkspace(args);
	if (cmd === "team") return runTeam(args);
	if (cmd === "pages") return runPages(args);
	if (cmd === "notes") return runNotes(args);
	if (cmd === "diagram") return runDiagram(args);
	if (cmd === "adapter") {
		if (args[0] === "hook") {
			return runAdapterHook(args.slice(1));
		}
		if (args[0] === "install" && args.length === 2 && args[1]) {
			try {
				return getAdapter({ harness: args[1] }).install(args);
			} catch (err) {
				console.error(err instanceof Error ? err.message : String(err));
				return 2;
			}
		}
		return getAdapter().install(args);
	}
	if (cmd === "spawn") return runSpawn(args);
	if (cmd === "setup") return runSetup(args, realSetupDeps(async () => runNotify(["test"])));
	if (cmd === "config" && ["set", "get", "list"].includes(args[0] ?? "")) return runConfigKeys(args);
	if (cmd === "wip") return runWip(args);
	if (cmd === "reuse") return runReuse(args);
	if (cmd === "config") {
		try {
			const cfg = loadConfig();
			console.log(args.includes("--json") ? JSON.stringify(cfg, null, 2) : JSON.stringify(cfg));
			return 0;
		} catch (err) {
			console.error(err instanceof ConfigError ? err.message : String(err));
			return 1;
		}
	}
	if (cmd === "doctor") {
		for (const warning of pagesDoctor()) console.warn(`warning: ${warning}`);
		let cfg: Config | undefined;
		try {
			cfg = loadConfig();
			const was = enforceReadOnlyIndex(cfg.paths.queue_index);
			if (was) console.warn(`warning: ${cfg.paths.queue_index} — was ${was}, set 0444 (the plan index is read-only on disk)`);
			console.log(watchDoctorLine(watchHealth(cfg, Date.now())));
		} catch {} // a broken config is doctor's own report; the adapter doctor names it
		const rc = getAdapter(cfg).doctor();
		if (!cfg) return rc;
		const unprofiled = [...new Set([...cfg.review.agents, ...cfg.ledger.prefer])].filter(name => !cfg.spawn.profiles[name]);
		if (unprofiled.length > 0) {
			const example = unprofiled[0]!;
			console.log(
				`notice: spawn.profiles missing for ${unprofiled.join(", ")} (falls back to default runner/harness); add to ${configFile()}:\n` +
					`spawn:\n  profiles:\n    ${example}:\n      harness: <harness>\n      fallback_harness: <harness>\n      runner: <runner>\n      model: <model>\n      provider: <provider>\n      role: <implementer|planner|reviewer>`,
			);
		}
		// A harness without the PostToolUse hook still serves implementers and planners; only its
		// review spawns are refused (guards/spawn.ts), so the gap is a warning, never a doctor failure.
		const seen = new Set<string>([getAdapter(cfg).name]);
		for (const profile of Object.values(cfg.spawn.profiles)) {
			for (const harness of [profile.harness, profile.fallback_harness]) {
				if (!harness || seen.has(harness)) continue;
				seen.add(harness);
				try {
					const status = getAdapter({ harness }).reviewHookStatus?.(cfg);
					if (status && !status.ok) console.warn(`warning: ${status.reason} (review spawns on ${harness} are refused until then)`);
				} catch {}
			}
		}
		return rc;
	}
	if (cmd === "notify") return runNotify(args);
	if (cmd === "redact") return runRedact(args);
	if (cmd === "recall") return runRecall(args);
	// Hidden: not in helpText. Beats once — the live check (plan P8) and the owner's own cron jobs.
	if (cmd === "heartbeat") {
		const failIdx = args.indexOf("--fail");
		const fail = failIdx >= 0 ? args[failIdx + 1] : undefined;
		const name = args.find((a, i) => a !== "--fail" && i !== failIdx + 1 && !a.startsWith("--"));
		if (!name || (failIdx >= 0 && fail === undefined)) {
			console.error('usage: neurastream heartbeat <name> [--fail "<text>"]');
			return 2;
		}
		try {
			beat(loadConfig(), name, { ok: fail === undefined, detail: fail ?? "" });
		} catch (err) {
			console.error(err instanceof ConfigError ? err.message : String(err));
			return 1;
		}
		return 0;
	}
	// One watcher pass (plan 20261027_1430 P2); the P4 timer calls this every watch interval.
	// Beats its own "watch" heartbeat AFTER the pass: ok only when the watcher itself ran.
	if (cmd === "watch") {
		if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
			console.log(helpDoc("watch"));
			return 0;
		}
		if (args.length === 1 && args[0] === "on") return watchOn();
		if (args.length === 1 && args[0] === "off") return watchOff();
		if (args.length) {
			console.error("usage: neurastream watch [on|off]");
			return 2;
		}
		try {
			const cfg = loadConfig();
			// main.ts calls process.exit right after run() returns, so every post is awaited
			// before the exit; a failed provider lands in guard.log, never crashes the watcher.
			const sends = [] as unknown[];
			const code = withHeartbeat(cfg, "watch", () => {
				const report = watchOnce(cfg, {
					now: nowSec,
					listUnits: systemUnitLister,
					gather: defaultGather(cfg, getAdapter(cfg)),
					stalls: () => activeWorkerStalls(cfg, getAdapter(cfg).runSource(cfg), getAdapter(cfg).scoreTraces(cfg)),
					// P11: the self repo's tags and the session source feed the release verdict; no tags — no verdicts.
					source: getAdapter(cfg).runSource(cfg),
					tags: gatherReleaseTags(gitTop(import.meta.dir)?.repo ?? null).filter(t => t.ts > nowSec() - 7 * 86400),
					notify: text => {
						// The watch digest confirms delivery from these results (P3): a failed
						// provider still lands in guard.log, and the promise resolves with them.
						const sent = postReply(text, cfg).then(rs => {
							for (const r of rs) if (!r.posted) log(cfg.paths.guard_log, `watch notify failed [${r.provider}]: ${r.error}`);
							return rs;
						});
						sends.push(sent);
						return sent;
					},
					runner: defaultRunner,
					plans: () => activePlans(cfg.paths),
					// Plans whose newest spawn (staffing.json) is inside the watch.ci_red_hours window: a timer run has no live job list to ask.
					staffed: now => timerStaffedPlans(now, cfg.watch.ci_red_hours, cfg.paths),
				});
				console.log(`watch: ${report.opened.length} opened, ${report.deduped.length} deduped, ${report.closed.length} recovered, ${report.detectors.length} detector findings`);
				return 0;
			});
			await Promise.allSettled(sends);
			// The pass is already recorded and posted: a failed quota read must not fail it.
			if (cfg.quota.routing_enabled) {
				try {
					saveQuota(cfg, getAdapter(cfg).providers(cfg), await quotaReports(cfg));
				} catch (err) {
					log(cfg.paths.guard_log, `watch quota refresh failed: ${errorLine(err)}`);
				}
			}
			return code;
		} catch (err) {
			console.error(err instanceof ConfigError ? err.message : String(err));
			return 1;
		}
	}
	if (cmd === "uninstall") return runUninstall(args);
	if (cmd === "queue" && args[0] === "migrate") {
		try {
			return queueMigrate(args.slice(1), loadConfig());
		} catch (err) {
			console.error(err instanceof ConfigError ? err.message : String(err));
			return 1;
		}
	}
	if (cmd === "queue" && (args[0] === "add" || args[0] === "move")) {
		let cfg: Config;
		try {
			cfg = loadConfig();
		} catch (err) {
			console.error(err instanceof ConfigError ? err.message : String(err));
			return 1;
		}
		return args[0] === "add" ? runQueueAdd(args.slice(1), cfg) : runQueueMove(args.slice(1), cfg);
	}
	if (cmd === "guard") {
		return runGuard(args[0] ?? "");
	}
	if (cmd === "agents") return runAgents(args);
	if (cmd === "free-models") return await runFreeModels(args);
	if ((PORTED as readonly string[]).includes(cmd)) {
		try {
			loadConfig();
		} catch (err) {
			console.error(err instanceof ConfigError ? err.message : String(err));
			return 1;
		}
		return runPorted(cmd, args);
	}
	console.error(`unknown command ${cmd}\n${helpText()}`);
	return 2;
}

const QUEUE_EDIT_USAGE =
	"usage: neurastream queue add <plan.md> [--rank N]   add a plan to the index (append, or insert at 1-based rank N)\n" +
	"       neurastream queue move <plan.md> <rank>      move a listed plan to rank N";

// The index file is 0444 and guard-protected (plan 20261031_0911 P2), so these two commands are the
// only way an agent adds a plan or reorders it. Both write through writeIndex: the set of plans can
// only grow, and the file stays read-only on disk after every write.
function runQueueAdd(args: string[], cfg: Config): number {
	const ri = args.indexOf("--rank");
	const rest = args.filter((a, i) => a !== "--rank" && args[i - 1] !== "--rank");
	const rankArg = ri >= 0 ? args[ri + 1] : undefined;
	const n = Number(rankArg);
	const rank = rankArg !== undefined && rankArg !== "" && Number.isInteger(n) && n >= 1 ? n : null;
	if (rest.length !== 1 || (ri >= 0 && rank === null)) {
		console.error(QUEUE_EDIT_USAGE);
		return 2;
	}
	const abs = path.resolve(rest[0]!);
	if (!existsSync(abs)) {
		console.error(`queue add: ${abs} does not exist`);
		return 1;
	}
	const index = cfg.paths.queue_index;
	let existingRank = -1;
	let insertedAt = -1;
	let total = 0;
	const wrote = updateIndex(index, undefined, (currentText) => {
		const lines = parseIndex(currentText);
		const found = lines.indexOf(abs);
		if (found !== -1) {
			existingRank = found + 1;
			return null;
		}
		const at = rank === null ? lines.length : Math.min(rank - 1, lines.length);
		lines.splice(at, 0, abs);
		insertedAt = at + 1;
		total = lines.length;
		return lines;
	});
	if (!wrote) {
		console.error(`queue add: ${abs} is already listed at rank ${existingRank} (queue move reorders it)`);
		return 1;
	}
	console.log(`queue add: ${abs} at rank ${insertedAt} of ${total} in ${index}`);
	return 0;
}

function runQueueMove(args: string[], cfg: Config): number {
	const [fileArg, rankArg] = args;
	const n = Number(rankArg);
	const rank = rankArg !== undefined && rankArg !== "" && Number.isInteger(n) && n >= 1 ? n : null;
	if (args.length !== 2 || rank === null) {
		console.error(QUEUE_EDIT_USAGE);
		return 2;
	}
	const abs = path.resolve(fileArg!);
	const index = cfg.paths.queue_index;
	let fromRank = -1;
	let toRank = -1;
	let total = 0;
	const wrote = updateIndex(index, undefined, (currentText) => {
		const lines = parseIndex(currentText);
		const from = lines.indexOf(abs);
		if (from === -1) return null;
		lines.splice(from, 1);
		const to = Math.min(rank - 1, lines.length);
		lines.splice(to, 0, abs);
		fromRank = from + 1;
		toRank = to + 1;
		total = lines.length;
		return lines;
	});
	if (!wrote) {
		console.error(`queue move: ${abs} is not in ${index}`);
		return 1;
	}
	console.log(`queue move: ${abs} rank ${fromRank} → ${toRank} of ${total} in ${index}`);
	return 0;
}

const NOTIFY_USAGE = "usage: neurastream notify test";

/** `neurastream notify test`: post one line to every configured provider; exit 1 when any fails. */
function runNotify(args: string[]): number | Promise<number> {
	if (args[0] !== "test" || args.length !== 1) {
		console.error(NOTIFY_USAGE);
		return 2;
	}
	let cfg: Config;
	try {
		cfg = loadConfig();
	} catch (err) {
		console.error(err instanceof ConfigError ? err.message : String(err));
		return 1;
	}
	return postReply("neurastream notify test", cfg).then(results => {
		let failed = 0;
		for (const r of results) {
			if (r.posted) console.log(`notify ${r.provider}: posted (${r.chunks} chunk${r.chunks === 1 ? "" : "s"})`);
			else {
				failed++;
				console.error(`notify ${r.provider}: ${r.error}`);
			}
		}
		if (results.length === 0) console.log("notify: no provider configured (notify.discord_webhook_file / notify.slack_webhook_file)");
		return failed > 0 ? 1 : 0;
	});
}

const REDACT_USAGE = "usage: neurastream redact < text   (stdin to stdout; the hit summary goes to stderr)";

/** `neurastream redact`: the core the adapter and notify use, as a filter, so another harness hook
 *  can pipe a tool result through the same rules. The text is passed through untouched except for
 *  the markers; stderr gets the type names and counts, never a value. */
function runRedact(args: string[]): number {
	if (args.length > 0) {
		console.error(REDACT_USAGE);
		return 2;
	}
	let cfg: Config;
	try {
		cfg = loadConfig();
	} catch (err) {
		console.error(err instanceof ConfigError ? err.message : String(err));
		return 1;
	}
	const text = readFileSync(0, "utf8");
	const result = redactSecrets(text, loadKnownSecrets(cfg), cfg.secrets.extra_patterns);
	process.stdout.write(result.text);
	console.error(result.hits.length > 0 ? redactSummary(result.hits) : "secret-redact: nothing to hide");
	return 0;
}

const AGENTS_USAGE = "usage: neurastream agents list | allow <slug>... | deny <slug>...";

function runAgents(args: string[]): number {
	const [action, ...slugs] = args;
	if (action !== "list" && action !== "allow" && action !== "deny") {
		console.error(AGENTS_USAGE);
		return 2;
	}
	if (action !== "list" && slugs.length === 0) {
		console.error(AGENTS_USAGE);
		return 2;
	}
	const bad = invalidSlugs(slugs);
	if (bad.length) {
		console.error(`invalid slug: ${bad.join(", ")} (allowed: a-z, 0-9, -)`);
		return 2;
	}
	let cfg: Config;
	try {
		cfg = loadConfig();
	} catch (err) {
		console.error(err instanceof ConfigError ? err.message : String(err));
		return 1;
	}
	const file = cfg.paths.subagents;
	if (action === "list") {
		for (const slug of allowedAgents(file)) console.log(slug);
		console.log(`file: ${file}`);
		return 0;
	}
	if (action === "allow") {
		const { added, kept } = allowAgents(file, slugs);
		for (const slug of added) console.log(`allowed: ${slug}`);
		for (const slug of kept) console.log(`already allowed: ${slug}`);
	} else {
		const { removed, absent } = denyAgents(file, slugs);
		for (const slug of removed) console.log(`removed: ${slug}`);
		for (const slug of absent) console.log(`not listed: ${slug}`);
	}
	console.log(`file: ${file}`);
	return 0;
}

/**
 * Translates a native harness hook invocation (`neurastream adapter hook <name> <event>`)
 * using a fast-path no-op when neither `NEURASTREAM_ROLE=sub` nor `NEURASTREAM_MAIN_LAUNCHER=1` is active.
 *
 * Args:
 *     args (string[]): Command arguments (`[<name>, <event>]`)
 *
 * Returns:
 *     number: Process exit code returned by the adapter hook handler
 */
function runAdapterHook(args: string[]): number {
	const [name, event] = args;
	if (args.length !== 2 || !name || !event) {
		console.error("usage: neurastream adapter hook <name> <event>");
		return 2;
	}
	let adapter: HarnessAdapter;
	try {
		adapter = getAdapter({ harness: name });
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 2;
	}
	if (!adapter.handleHook) {
		console.error(`adapter "${name}" does not support hook handling`);
		return 2;
	}
	const active = process.env.NEURASTREAM_ROLE === "sub" || process.env.NEURASTREAM_MAIN_LAUNCHER === "1";
	const subUserPrompt = event === "user-prompt" && process.env.NEURASTREAM_ROLE === "sub";
	let res: { code: number; stdout: string };
	if (!active || subUserPrompt) {
		res = adapter.handleHook(event, "", undefined, process.env);
	} else {
		let stdinText = "";
		try {
			stdinText = readFileSync(0, "utf8");
		} catch {}
		let cfg: Config;
		try {
			cfg = loadConfig();
		} catch (err) {
			console.error(err instanceof ConfigError ? err.message : String(err));
			return 1;
		}
		res = adapter.handleHook(event, stdinText, cfg, process.env);
	}
	if (res.stdout) process.stdout.write(res.stdout.endsWith("\n") ? res.stdout : `${res.stdout}\n`);
	return res.code;
}
