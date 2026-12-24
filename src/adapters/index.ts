// The one door from src/cli to a harness (plan 20261026_0010 P2). Every adapter import in the
// CLI goes through this file, and tests/host-neutral.test.ts holds that line. Adding a harness
// is one folder under src/adapters plus one entry in ADAPTERS below — zero core changes
// (docs/adapter.md, "Adding a harness").

import type { CompleteRequest, CompleteResult, DumpRef, LaunchOptions, OwnerTurn, RelatedTrace, Run, RunSource, TaskResult, TraceRun, TraceSource } from "../core/adapter.ts";
import type { Config } from "../core/config.ts";
import type { AgentRunner, RunnerAgentInfo, SpawnProfile } from "../core/runner.ts";
import { resolveSpawnProfile } from "../core/runner.ts";
import type { ProviderStatus, QuotaReport } from "../core/provider-state.ts";
import type { Episode, EpisodeScoreEvent } from "../core/episodes.ts";
import type { DumpParts, DumpTokens } from "../core/trace-bloat.ts";
import type { SpawnBrief } from "../core/trace-briefs.ts";
import { agyAdapter } from "./agy/adapter.ts";
import { claudeAdapter } from "./claude/adapter.ts";
import { codexAdapter } from "./codex/adapter.ts";
import { ompAdapter } from "./omp/adapter.ts";
import { opencodeAdapter } from "./opencode/adapter.ts";

export interface HarnessAdapter {
	name: string;
	/** The command the harness runs; setup checks it is on PATH. */
	bin: string;
	/** Session reader: the runs and the main session (docs/adapter.md). */
	runSource(cfg: Config): RunSource;
	/** Owner prompts and Main replies in the session files at or after the epoch second `since` (the recall backfill, plan 20261109_2335 P3). */
	ownerTurns(cfg: Config, since: number): OwnerTurn[];
	/** Completed subagent task-results announced in the newest main session file. */
	completedResults(cfg: Config): TaskResult[];
	/** TraceSource for agent-score, over the config's sessions root. */
	scoreTraces(cfg: Config): TraceSource;
	/** Every run id with a trace under the root, each mapped to its newest file. */
	traceRuns(root: string): TraceRun[];
	traceSource(root: string): TraceSource;
	/** Episodes (P1) since the cutoff, for `labels` commands and the main-start daily labels update. */
	episodes(cfg: Config, cutoff: number): Episode[];
	/** Read only the session banner at the start of a trace; null means it is unreadable. */
	traceStart(file: string): number | null;
	/** Every failed-request dump under the harness log dir, oldest first. */
	dumps(home: string): DumpRef[];
	/** Model requested by a failed request dump, if the JSON contains one. */
	dumpModel(file: string): string | undefined;
	/** What a dumped request's prompt is made of (src/core/trace-bloat.ts). */
	dumpParts(file: string): DumpParts;
	/** The prompt tokens a dump states itself, when it does. */
	dumpPromptTokens(file: string): DumpTokens | null;
	/** The spawn briefs in one session file. */
	spawnBriefsIn(file: string, runId: string): SpawnBrief[];
	/** The subagent runs of one main run. */
	subagentTraces(root: string, mainRunId: string): RelatedTrace[];
	launchMain(args: string[], cfg: Config, opts?: LaunchOptions): Promise<number>;
	/** `neurastream adapter install <name>` — validates its own args. */
	install(args: string[]): number;
	/** `neurastream doctor`. */
	doctor(): number;
	/** Providers the harness knows and their state now; null = its store could not be read (doctor names why); [] = the harness has no such data. */
	providers(cfg: Config): ProviderStatus[] | null;
	/** Optional quota read from the harness's own login (bounded time, never throws); null = unknown. Windows the harness lists itself belong in `providers`. */
	quota?(cfg: Config): Promise<QuotaReport | null>;
	/** One stateless text completion through the harness's configured gateway. */
	complete(req: CompleteRequest): Promise<CompleteResult>;
	/** Optional subagent launch specification when spawning through an external runner. A throw refuses the start before a pane opens. */
	subagentLaunchSpec?(profile: SpawnProfile, cfg?: Config): { kind: string; args: string[]; env?: Record<string, string> };
	/** Optional workspace/CWD preparation before launching a subagent in `cwd` (e.g. folder trust). */
	prepareSubagentCwd?(cwd: string, cfg: Config): void;
	/** Optional native harness hook translator (`neurastream adapter hook <name> <event>`). */
	handleHook?(event: string, stdinText: string, cfg: Config | undefined, env?: NodeJS.ProcessEnv): { code: number; stdout: string };
	/** Returns true when visible pane text shows this harness's own background work still running. */
	paneBusy?(paneText: string): boolean;
	/** Whether this harness can deliver the post-tool edit hook needed to count review verdicts (P5). */
	reviewHookStatus?(cfg: Config): { ok: boolean; reason?: string };
	/** Whether this harness runs our before and after hooks on every tool call, so an audit's report lock holds; absent = it cannot. */
	auditHookStatus?(cfg: Config): { ok: boolean; reason?: string };
	/** Optional single-pass reader for `labels update`: reads runs, evidence, and briefs once at `minCutoff` and exposes `episodesFor(cutoff)` over those shared inputs; when absent, the CLI calls `episodes` and `runSource.listRuns` separately. */
	labelUpdateInputs?(cfg: Config, minCutoff: number, events: EpisodeScoreEvent[]): { runs: Run[]; episodesFor: (cutoff: number) => Episode[] };
}

let adaptersCache: Record<string, HarnessAdapter> | null = null;

/**
 * Lazily builds and caches the harness adapter map so circular module imports
 * between `hook-bridge.ts`, `shared.ts`, and adapter modules cannot hit top-level TDZ.
 *
 * Returns:
 *     Record<string, HarnessAdapter>: Map of harness names to adapter instances
 */
function adaptersMap(): Record<string, HarnessAdapter> {
	if (!adaptersCache) {
		adaptersCache = {
			[ompAdapter.name]: ompAdapter,
			[agyAdapter.name]: agyAdapter,
			[claudeAdapter.name]: claudeAdapter,
			[codexAdapter.name]: codexAdapter,
			[opencodeAdapter.name]: opencodeAdapter,
		};
	}
	return adaptersCache;
}

/** The adapter the config names (`harness:`; without a config, the shipped default). An unknown
 *  name throws, so a typo fails loudly instead of silently reading another harness's files. */
export function getAdapter(cfg?: Pick<Config, "harness">): HarnessAdapter {
	const name = cfg?.harness ?? "omp";
	const adapters = adaptersMap();
	const adapter = adapters[name];
	if (!adapter) throw new Error(`unknown harness "${name}"; known: ${Object.keys(adapters).join(", ")}`);
	return adapter;
}

/** Every registered harness with the command it runs (setup checks those are on PATH). */
export function harnessBins(): Pick<HarnessAdapter, "name" | "bin">[] {
	return Object.values(adaptersMap());
}

/**
 * Returns every registered harness adapter instance.
 *
 * Returns:
 *     HarnessAdapter[]: All registered harness adapters
 */
export function allAdapters(): HarnessAdapter[] {
	return Object.values(adaptersMap());
}

/**
 * Reads every adapter's quota at the same time, whichever harness Main runs in.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *
 * Returns:
 *     Promise<QuotaReport[]>: Reports of the adapters that gave one
 */
export async function quotaReports(cfg: Config): Promise<QuotaReport[]> {
	const reports = await Promise.all(allAdapters().map(a => a.quota?.(cfg) ?? null));
	return reports.filter(r => r !== null);
}

/**
 * Checks whether a listed runner pane is still running its harness's own background work.
 *
 * Args:
 *     runner (AgentRunner): Runner used to read visible pane text when the adapter supports it
 *
 * Returns:
 *     (row: Pick<RunnerAgentInfo, "kind" | "paneId">) => Promise<boolean>: Predicate returning true when busy or unreadable
 */
export function helperBusy(runner: AgentRunner): (row: Pick<RunnerAgentInfo, "kind" | "paneId">) => Promise<boolean> {
	return async (row) => {
		const adapter = allAdapters().find((a) => a.name === row.kind);
		if (!adapter?.paneBusy) return false;
		try {
			return adapter.paneBusy(await runner.read(row.paneId, { source: "visible" }));
		} catch {
			// Unsure is never "done": keep the pane and suppress wake on read failure.
			return true;
		}
	};
}

/**
 * Resolves `agent`'s launch harness and optional fallback harness from `cfg.spawn.profiles`
 * and returns the first missing-hook reason if either cannot deliver a counted review verdict (P5),
 * or, for an audit, cannot hold its report lock.
 *
 * Args:
 *     agent (string): Agent/profile name from the spawn request
 *     cfg (Config): Loaded configuration
 *     opts (object): Optional adapter/runner overrides for test dependency injection; `audit` asks for the audit check
 *
 * Returns:
 *     string | null | undefined: The missing-hook reason; null when an audit's harnesses were checked and are fine; undefined otherwise
 */
export function reviewHookProblemForAgent(
	agent: string,
	cfg: Config,
	opts: {
		getAdapter?: (cfg?: Pick<Config, "harness">) => HarnessAdapter;
		allAdapters?: () => HarnessAdapter[];
		knownRunners?: () => string[];
		defaultHarness?: string;
		audit?: boolean;
	} = {},
): string | null | undefined {
	if (!Object.hasOwn(cfg.spawn.profiles, agent)) return undefined;
	const adapters = opts.allAdapters ? opts.allAdapters() : allAdapters();
	const lookup = opts.getAdapter ?? getAdapter;
	let profile: SpawnProfile;
	try {
		profile = resolveSpawnProfile(agent, cfg, {
			knownRunners: opts.knownRunners ? opts.knownRunners() : [cfg.spawn.default_runner],
			knownHarnesses: adapters.map((a) => a.name),
			defaultHarness: opts.defaultHarness ?? process.env.NEURASTREAM_HARNESS,
		});
	} catch {
		return undefined;
	}
	for (const harness of [profile.harness, profile.fallbackHarness]) {
		if (!harness) continue;
		const adapter = lookup({ harness });
		if (opts.audit) {
			const held = adapter.auditHookStatus?.(cfg) ?? { ok: false };
			if (!held.ok) return held.reason ?? `${harness}: its hooks cannot hold the report lock; use a profile on another harness`;
			continue;
		}
		const status = adapter.reviewHookStatus?.(cfg);
		if (status && !status.ok) return status.reason ?? `${harness}: missing PostToolUse hook`;
	}
	return opts.audit ? null : undefined;
}
