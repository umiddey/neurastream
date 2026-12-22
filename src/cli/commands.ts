import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentLedger } from "../core/agent-ledger.ts";
import { agentScore } from "../core/agent-score.ts";
import { briefLint } from "../core/brief-lint.ts";
import { quotaReset } from "../core/quota-reset.ts";
import { heavyRun } from "../core/heavy-run.ts";
import { mainHealth } from "../core/main-health.ts";
import { mainStart } from "../core/main-start.ts";
import { machineGuard } from "../core/machine-guard.ts";
import { ocRun } from "../core/oc-run.ts";
import { priorityWatch } from "../core/priority-watch.ts";
import { queueCancel } from "../core/queue-cancel.ts";
import { queueCheck } from "../core/queue-check.ts";
import { queueTrim } from "../core/queue-trim.ts";
import { queueClose } from "../core/queue-close.ts";
import { queueFinished } from "../core/queue-finished.ts";
import { resourceAlerts } from "../core/resource-alerts.ts";
import { syncHarnessOut } from "../core/provider-state.ts";
import { tmpSnapshot } from "../core/tmp-snapshot.ts";
import { wipBackup } from "../core/wip-backup.ts";
import { wipCheck } from "../core/wip-check.ts";
import { wipSnapshot } from "../core/wip-snapshot.ts";
import { withHeartbeat } from "../core/heartbeat.ts";
import { runtime } from "./runtime.ts";
import { claimCli } from "./claim.ts";
import { allAdapters, getAdapter, quotaReports, type HarnessAdapter } from "../adapters/index.ts";
import { MultiRunSource, type RunSource } from "../core/adapter.ts";
import { ConfigError, loadConfig, type Config } from "../core/config.ts";

export const PORTED = [
	"agent-score",
	"agent-ledger",
	"brief-lint",
	"oc-run",
	"wip-check",
	"wip-backup",
	"wip-snapshot",
	"main-health",
	"queue-check",
	"queue-trim",
	"queue-close",
	"queue-finished",
	"queue-cancel",
	"claim",
	"main-start",
	"machine-guard",
	"quota-reset",
	"priority-watch",
	"resource-alerts",
	"tmp-snapshot",
	"heavy-run",
] as const;

const CLI_MAIN = join(dirname(fileURLToPath(import.meta.url)), "main.ts");

/**
 * Runs the CLI `doctor` command asynchronously and returns its combined stdout and stderr.
 *
 * Returns:
 *     Promise<string>: Output produced by `neurastream doctor`, including any spawn error message
 */
function runCliDoctor(): Promise<string> {
	const { promise, resolve } = Promise.withResolvers<string>();
	const child = spawn(CLI_MAIN, ["doctor"], { stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.on("error", err => {
		const text = `${stdout}${stderr}`;
		const body = text.endsWith("\n") || text === "" ? text : `${text}\n`;
		resolve(`${body}${err.message}\n`);
	});
	child.on("close", () => resolve(`${stdout}${stderr}`));
	return promise;
}

/**
 * Builds a combined `RunSource` with the primary configured adapter first followed by all other
 * registered adapters so ledger and score commands see runs across harnesses while preserving
 * primary `mainSession()` delegation.
 *
 * Args:
 *     cfg (Config): Loaded neurastream configuration
 *
 * Returns:
 *     RunSource: Merged RunSource across registered adapters
 */
function combinedRunSource(cfg: Config): RunSource {
	const primary = getAdapter(cfg);
	const others = allAdapters().filter((a) => a.name !== primary.name);
	return new MultiRunSource([primary, ...others].map((a) => a.runSource(cfg)));
}

/** Injectable seams for `runMain` tests. */
export interface MainDeps {
	loadConfig?: () => Config;
	getAdapter?: (cfg?: Pick<Config, "harness">) => HarnessAdapter;
	err?: (line: string) => void;
}

/**
 * Splits `--harness <name>` / `--harness=<name>` from `neurastream main` arguments, stopping
 * option scanning at `--` and forwarding all remaining arguments verbatim to `launchMain`.
 *
 * Args:
 *     args (string[]): Raw CLI arguments passed to `neurastream main`
 *
 * Returns:
 *     { harness?: string; rest: string[] } | { error: string }: Parsed harness override and forwarded args, or a syntax error
 */
export function parseMainArgs(args: string[]): { harness?: string; rest: string[] } | { error: string } {
	let harness: string | undefined;
	const rest: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--") {
			rest.push(...args.slice(i));
			break;
		}
		if (arg === "--harness") {
			const next = args[i + 1];
			if (next === undefined || !next.trim() || next.startsWith("-")) {
				return { error: "--harness requires a value" };
			}
			harness = next;
			i++;
			continue;
		}
		if (arg.startsWith("--harness=")) {
			const val = arg.slice("--harness=".length);
			if (!val.trim()) return { error: "--harness requires a value" };
			harness = val;
			continue;
		}
		rest.push(arg);
	}
	return harness !== undefined ? { harness, rest } : { rest };
}

/**
 * Launches Main in the harness selected by `--harness` (or `cfg.harness`), forwarding remaining flags verbatim.
 *
 * Args:
 *     args (string[]): CLI arguments passed after `neurastream main`
 *     deps (MainDeps): Optional injectable seams for testing
 *
 * Returns:
 *     Promise<number>: Process exit code (2 on missing `--harness` value or unknown harness)
 */
export async function runMain(args: string[], deps: MainDeps = {}): Promise<number> {
	const errLog = deps.err ?? ((line: string) => console.error(line));
	const parsed = parseMainArgs(args);
	if ("error" in parsed) {
		errLog(`neurastream main: ${parsed.error}`);
		return 2;
	}
	const resolveAdapter = deps.getAdapter ?? getAdapter;
	if (parsed.harness !== undefined) {
		try {
			resolveAdapter({ harness: parsed.harness });
		} catch (err) {
			errLog(err instanceof Error ? err.message : String(err));
			return 2;
		}
	}
	let cfg: Config;
	try {
		cfg = (deps.loadConfig ?? (() => loadConfig()))();
	} catch (err) {
		errLog(err instanceof ConfigError ? err.message : String(err));
		return 1;
	}
	let adapter: HarnessAdapter;
	try {
		adapter = resolveAdapter(parsed.harness ? { harness: parsed.harness } : cfg);
	} catch (err) {
		errLog(err instanceof Error ? err.message : String(err));
		return 2;
	}
	return adapter.launchMain(parsed.rest, { ...cfg, harness: adapter.name });
}

export async function runPorted(cmd: string, args: string[]): Promise<number> {
	const rt = runtime();
	switch (cmd) {
		case "agent-score":
			return agentScore(args, rt.cfg, combinedRunSource(rt.cfg), getAdapter(rt.cfg).scoreTraces(rt.cfg));
		case "agent-ledger":
			if (args.includes("--cap")) syncHarnessOut(rt.cfg, getAdapter(rt.cfg).providers(rt.cfg));
			return agentLedger(args, rt.cfg, combinedRunSource(rt.cfg));
		case "brief-lint":
			return briefLint(args, rt.cfg);
		case "oc-run":
			return ocRun(args, rt.cfg);
		case "wip-check":
			return wipCheck(args, rt.cfg);
		case "wip-backup":
			return withHeartbeat(rt.cfg, "wip-backup", () => wipBackup(args, rt.cfg));
		case "wip-snapshot":
			return withHeartbeat(rt.cfg, "wip-snapshot", () => wipSnapshot(args, rt.cfg));
		case "main-health":
			return mainHealth(args, rt.cfg, rt.source);
		case "queue-check":
			return queueCheck(args, rt.cfg, combinedRunSource(rt.cfg));
		case "queue-trim":
			return queueTrim(args, rt.cfg);
		case "queue-close":
			return queueClose(args, rt.cfg, combinedRunSource(rt.cfg));
		case "queue-finished":
			return queueFinished(args, rt.cfg);
		case "queue-cancel":
			return queueCancel(args, rt.cfg);
		case "claim":
			return claimCli(args, rt.cfg);
		case "main-start": {
			const a = getAdapter(rt.cfg);
			return mainStart(args, rt.cfg, { source: a.runSource(rt.cfg), results: a.completedResults(rt.cfg), providers: a.providers(rt.cfg), quota: () => quotaReports(rt.cfg), episodesFor: cutoff => a.episodes(rt.cfg, cutoff), doctor: runCliDoctor });
		}
		case "machine-guard":
			return machineGuard(args, rt.cfg, { heavyMain: CLI_MAIN, heavyStatus: process.execPath });
		case "quota-reset":
			return quotaReset(args, rt.cfg);
		case "priority-watch":
			return priorityWatch(args, rt.cfg);
		case "resource-alerts":
			return resourceAlerts(args, rt.cfg);
		case "tmp-snapshot":
			return tmpSnapshot(args, rt.cfg);
		case "heavy-run":
			return heavyRun(args, rt.cfg);
		default:
			return 2;
	}
}
