// Harness- and multiplexer-agnostic agent runner contract and spawn helpers.
// No harness or multiplexer names anywhere in src/core.

import type { Config } from "./config.ts";

/** Normalized lifecycle state reported by an agent runner. */
export type AgentLifecycleState = "idle" | "working" | "blocked" | "done" | "unknown";

/** Where a helper opens: a pane split right/down of Main's pane, or its own new tab. */
export const SPAWN_DIRECTIONS = ["right", "down", "tab"] as const;
export type SpawnDirection = (typeof SPAWN_DIRECTIONS)[number];

/** Supported functional roles for spawn profiles used in cross-harness routing. */
export type SpawnRole = "implementer" | "planner" | "reviewer";

/** Valid spawn role values for profile validation and role-grouped routing. */
export const SPAWN_ROLES: readonly SpawnRole[] = ["implementer", "planner", "reviewer"];

/** Per-agent override entry configured under `spawn.profiles.<agent>` in config.yml. */
export interface SpawnProfileConfig {
	harness?: string;
	fallback_harness?: string;
	runner?: string;
	model?: string;
	provider?: string;
	role?: SpawnRole;
	direction?: SpawnDirection;
	start_timeout_ms?: number;
	timeout_ms?: number;
	args?: string[];
	env?: Record<string, string>;
	/** Easiest and hardest phase difficulty (1..8) this agent takes when quota routing is on. */
	min_difficulty?: number;
	max_difficulty?: number;
	/** Account label (`QuotaWindow.account`) this profile bills to, when the harness cannot prove it. */
	quota_account?: string;
}

/** Fully resolved spawn profile for one helper agent. */
export interface SpawnProfile {
	agent: string;
	harness: string;
	fallbackHarness?: string;
	runner: string;
	model?: string;
	provider?: string;
	role?: SpawnRole;
	direction: SpawnDirection;
	startTimeoutMs: number;
	timeoutMs: number;
	args: string[];
	env: Record<string, string>;
}

/** Launch specification passed from the CLI to an `AgentRunner`. */
export interface SpawnLaunchSpec {
	name: string;
	kind: string;
	cwd: string;
	env: Record<string, string>;
	args: string[];
	direction?: SpawnDirection;
	startTimeoutMs?: number;
	pane?: string;
}

/** Handle identifying a live helper started by an `AgentRunner`. */
export interface SpawnHandle {
	runner: string;
	target: string;
	name: string;
	paneId: string;
	kind: string;
	cwd: string;
}

/** Options for delivering a prompt/brief to a running helper. */
export interface SpawnSendOptions {
	wait?: boolean;
	until?: AgentLifecycleState[];
	timeoutMs?: number;
}

/** Result of sending a prompt/brief to a running helper. */
export interface SpawnSendResult {
	state?: AgentLifecycleState;
}

/** Options for waiting on a helper's lifecycle state transition. */
export interface SpawnWaitOptions {
	until?: AgentLifecycleState[];
	timeoutMs?: number;
}

/** Result of waiting on a helper's lifecycle state transition. */
export interface SpawnWaitResult {
	state: AgentLifecycleState;
}

/** Options for reading recent terminal output from a helper. */
export interface SpawnReadOptions {
	source?: "visible" | "recent" | "recent-unwrapped" | "detection";
	lines?: number;
}

/** Normalized live agent status entry returned by `AgentRunner.list()`. */
export interface RunnerAgentInfo {
	name: string;
	kind: string;
	paneId: string;
	state: AgentLifecycleState;
	cwd?: string;
	workspaceId?: string;
	tabId?: string;
}

/** Execution-plane interface for starting, prompting, waiting on, reading, listing, and stopping helpers. */
export interface AgentRunner {
	readonly name: string;
	start(spec: SpawnLaunchSpec): Promise<SpawnHandle>;
	send(handle: SpawnHandle | string, brief: string, opts?: SpawnSendOptions): Promise<SpawnSendResult>;
	wait(handle: SpawnHandle | string, opts?: SpawnWaitOptions): Promise<SpawnWaitResult>;
	read(handle: SpawnHandle | string, opts?: SpawnReadOptions): Promise<string>;
	list(): Promise<RunnerAgentInfo[]>;
	/** Optional: presses keys into the helper's pane (e.g. `"Enter"` to submit a pasted-but-unsubmitted brief). Runners that cannot type report no `sendKeys`. */
	sendKeys?(handle: SpawnHandle | string, keys: string): Promise<void>;
	stop(handle: SpawnHandle | string): Promise<void>;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** Options for validating resolved runner and harness names against live registries. */
export interface ResolveProfileOptions {
	knownRunners?: readonly string[];
	knownHarnesses?: readonly string[];
	/** Active Main harness (e.g. from `NEURASTREAM_HARNESS`) used as default when the profile has no explicit `harness`. */
	defaultHarness?: string;
}

/**
 * Resolves a helper's spawn profile from `cfg.spawn.profiles[agentName]`, falling back to
 * `opts.defaultHarness` (Main's active native harness), then `cfg.harness` and `cfg.spawn` defaults
 * when unconfigured, and validates runner and harness names.
 *
 * Args:
 *     agentName (string): Profile or agent name requested by the caller
 *     cfg (Config): Loaded configuration
 *     opts (ResolveProfileOptions): Optional known runner/harness lists and active default harness
 *
 * Returns:
 *     SpawnProfile: Resolved and validated spawn profile
 */
export function resolveSpawnProfile(agentName: string, cfg: Config, opts: ResolveProfileOptions = {}): SpawnProfile {
	const trimmed = agentName.trim();
	if (!trimmed) throw new Error("spawn profile: agent name must be non-empty");
	const entry = cfg.spawn.profiles[trimmed];
	const activeDefault = opts.defaultHarness?.trim();
	const harness = (entry?.harness ?? (activeDefault || cfg.harness)).trim();
	const rawFallback = (entry?.fallback_harness ?? cfg.spawn.fallback_harness ?? "").trim();
	const runner = (entry?.runner ?? cfg.spawn.default_runner).trim();
	const rawProvider = entry?.provider !== undefined ? entry.provider.trim() : undefined;
	const role = entry?.role;
	const direction = entry?.direction ?? cfg.spawn.direction;
	const startTimeoutMs = entry?.start_timeout_ms ?? cfg.spawn.start_timeout_ms;
	const timeoutMs = entry?.timeout_ms ?? cfg.spawn.timeout_ms;
	if (!SLUG_RE.test(harness)) throw new Error(`spawn profile "${trimmed}": invalid harness name "${harness}"`);
	if (rawFallback !== "" && !SLUG_RE.test(rawFallback)) {
		throw new Error(`spawn profile "${trimmed}": invalid fallback_harness name "${rawFallback}"`);
	}
	if (!SLUG_RE.test(runner)) throw new Error(`spawn profile "${trimmed}": invalid runner name "${runner}"`);
	if (rawProvider !== undefined && !SLUG_RE.test(rawProvider)) {
		throw new Error(`spawn profile "${trimmed}": invalid provider name "${entry?.provider}"`);
	}
	if (role !== undefined && !SPAWN_ROLES.includes(role)) {
		throw new Error(`spawn profile "${trimmed}": role must be "implementer", "planner", or "reviewer"`);
	}
	if (opts.knownHarnesses && !opts.knownHarnesses.includes(harness)) {
		throw new Error(`spawn profile "${trimmed}": unknown harness "${harness}"; known: ${opts.knownHarnesses.join(", ")}`);
	}
	if (rawFallback !== "" && opts.knownHarnesses && !opts.knownHarnesses.includes(rawFallback)) {
		throw new Error(`spawn profile "${trimmed}": unknown fallback_harness "${rawFallback}"; known: ${opts.knownHarnesses.join(", ")}`);
	}
	if (opts.knownRunners && !opts.knownRunners.includes(runner)) {
		throw new Error(`spawn profile "${trimmed}": unknown runner "${runner}"; known: ${opts.knownRunners.join(", ")}`);
	}
	if (!SPAWN_DIRECTIONS.includes(direction)) {
		throw new Error(`spawn profile "${trimmed}": direction must be "right", "down" or "tab"`);
	}
	if (!Number.isFinite(startTimeoutMs) || startTimeoutMs <= 0) {
		throw new Error(`spawn profile "${trimmed}": start_timeout_ms must be > 0`);
	}
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new Error(`spawn profile "${trimmed}": timeout_ms must be > 0`);
	}
	return {
		agent: trimmed,
		harness,
		...(rawFallback !== "" && rawFallback !== harness ? { fallbackHarness: rawFallback } : {}),
		runner,
		...(entry?.model !== undefined && entry.model !== "" ? { model: entry.model } : {}),
		...(rawProvider ? { provider: rawProvider } : {}),
		...(role !== undefined ? { role } : {}),
		direction,
		startTimeoutMs,
		timeoutMs,
		args: entry?.args ? [...entry.args] : [],
		env: entry?.env ? { ...entry.env } : {},
	};
}

/**
 * Builds deterministic subagent guard environment variables (`NEURASTREAM_ROLE=sub`,
 * `NEURASTREAM_AGENT_ID`, and optional launch/plan/phase/role evidence) over extra env pairs.
 *
 * Args:
 *     opts ({ agentId: string; plan?: string; extra?: Record<string, string> }): Subagent identity and optional plan/extra env
 *
 * Returns:
 *     Record<string, string>: Environment map ready for runner injection
 */
export function buildSubagentEnv(opts: { agentId: string; launchStart?: number; plan?: string; phase?: string; role?: string; extra?: Record<string, string> }): Record<string, string> {
	const agentId = opts.agentId.trim();
	if (!agentId) throw new Error("buildSubagentEnv: agentId must be non-empty");
	const env: Record<string, string> = { ...opts.extra };
	env.NEURASTREAM_ROLE = "sub";
	env.NEURASTREAM_AGENT_ID = agentId;
	if (opts.launchStart !== undefined) env.NEURASTREAM_LAUNCH_START = String(opts.launchStart);
	if (opts.phase) env.NEURASTREAM_PHASE = opts.phase;
	if (opts.role) env.NEURASTREAM_ATTEMPT_ROLE = opts.role;
	if (opts.plan && opts.plan.trim() !== "") {
		env.NEURASTREAM_PLAN = opts.plan.trim();
	}
	return env;
}
