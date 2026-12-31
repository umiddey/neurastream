// Guard decisions and run data. No harness names. See docs/adapter.md.

import type { mainStartText } from "./main-start.ts";

export type RunStatus = "running" | "waiting" | "done" | "died";

export interface RunMessage {
	/** Source message identity, scoped to the retained file/attempt; never a provider response id. */
	messageKey?: string;
	role: string;
	/** The line's recorded cost total; null when the line carried no price — unpriced stays distinguishable from an explicit zero (plan 20261213_0302 P3). */
	cost: number | null;
	text: string;
	/** Unix seconds the line was written at; null when the line carried no readable timestamp. */
	ts: number | null;
}

/** Recorded launch evidence; transcript timestamps remain timing data, not launch keys. */
export interface AttemptEvidence {
	runId?: string;
	launchStart?: number;
	plan?: string;
	phase?: string;
	role?: string;
	reviewedCommit?: string;
	fixes?: string[];
}

export interface Run extends AttemptEvidence {
	id: string;
	kind: "main" | "sub";
	model: string;
	calls: number;
	tokens: number;
	cacheRead: number;
	cost: number;
	inputTokens: number;
	/** The run's prefill tokens: the sum of input + cacheRead + cacheWrite over its assistant
	 *  usage — the prompt side of `tokens`, and the ledger's tok/call numerator. */
	prefillTokens: number;
	status: RunStatus;
	statusDetail: string;
	startedAt: number | null;
	lastWriteAt: number;
	endedAt: number | null;
	messages: RunMessage[];
	scoreModel: string;
	scoreCost: number;
	scoreHours: number;
	scoreRunning: boolean;
	scoreSurvived: boolean;
	scoreEnd: string;
}

export interface MainSession {
	file: string;
	calls: { inputPlusCache: number }[];
	lastUser: { at: string; text: string } | null;
}

export interface RunSource {
	/** `opts.subOnly` skips harness-main transcripts: only sub-run models are needed (planner scoring).
	 *  `opts.text` cuts each message text as it is read: all retained texts together do not fit in memory. */
	listRuns(since: number, opts?: { subOnly?: boolean; text?: (role: string, text: string) => string }): Run[];
	/** Evidence-only runs last written before `since` (sub-kind candidates only): the attempt
	 *  fields a builder matches on (id/kind/launchStart/plan/phase/startedAt/lastWriteAt) with no
	 *  message, token or cost builds, so pre-window history keeps reused-name episode ids and
	 *  ambiguity rejection while full builds stay window-scoped (P2b). Optional: a source without
	 *  it is listed unwindowed by the episode builder. */
	listRunEvidence?(since: number, opts?: { subOnly?: boolean }): Run[];
	mainSession(file?: string): MainSession | null;
}

/**
 * Combines multiple RunSource implementations into a single merged view, sorting runs by
 * lastWriteAt descending, deduplicating known attempts, and delegating mainSession to the primary source.
 */
export class MultiRunSource implements RunSource {
	private readonly sources: readonly RunSource[];

	constructor(sources: readonly RunSource[]) {
		this.sources = sources;
	}

	/**
	 * Lists runs across all registered sources at or after `since`, sorted by `lastWriteAt`
	 * descending and deduplicated by ID and known start. Unknown starts remain separate.
	 *
	 * Args:
	 *     since (number): Minimum unix timestamp (seconds)
	 *
	 * Returns:
	 *     Run[]: Merged deduplicated runs sorted newest-first
	 */
	listRuns(since: number, opts?: { subOnly?: boolean }): Run[] {
		const combined: Run[] = [];
		for (const source of this.sources) {
			combined.push(...source.listRuns(since, opts));
		}
		combined.sort((a, b) => b.lastWriteAt - a.lastWriteAt);
		const seen = new Set<string>();
		const out: Run[] = [];
		for (const run of combined) {
			const start = run.launchStart ?? run.startedAt;
			const key = start === null ? null : JSON.stringify([run.id, run.launchStart === undefined ? "transcript" : "launch", start]);
			if (key !== null && seen.has(key)) continue;
			if (key !== null) seen.add(key);
			out.push(run);
		}
		return out;
	}

	/**
	 * Delegates main-session lookup to the primary RunSource, or returns null when empty.
	 *
	 * Args:
	 *     file (string | undefined): Optional explicit session file path
	 *
	 * Returns:
	 *     MainSession | null: Primary main session or null
	 */
	mainSession(file?: string): MainSession | null {
		return this.sources[0]?.mainSession(file) ?? null;
	}
}

/** One line of the recall backfill (plan 20261109_2335 P3): an owner prompt or a Main reply found in a session file. `at` is epoch seconds. */
export interface OwnerTurn {
	at: number;
	role: "owner" | "main";
	text: string;
}

// Trace events: the raw activity of one run, used for claimed-vs-done checks and cross-run
// questions. Harness-specific parsing lives in the adapters; core only defines the shape.

export interface TraceUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number | null;
}

export type TraceEventKind = "toolCall" | "toolResult" | "usage" | "modelChange" | "assistantText";

export interface TraceEvent {
	/** Same source identity as RunMessage; shared by all parts of one assistant message. */
	messageKey?: string;
	kind: TraceEventKind;
	/** Unix seconds; null when the source line carries no readable timestamp. */
	ts: number | null;
	runId: string;
	tool?: string;
	args?: Record<string, unknown>;
	/** Harness call id: the toolCall part id on a call, the toolCallId on its result; pairs them. */
	callId?: string;
	isError?: boolean;
	text?: string;
	model?: string;
	provider?: string;
	/** Adapter-provided API identifier for the message carrying this event. */
	api?: string;
	usage?: TraceUsage;
	/** Provider response id of the assistant message; absent when the line carries none. */
	responseId?: string;
	/** modelChange only: the run resolved the requested model to a fallback. */
	fallback?: boolean;
}

export interface TraceSource {
	events(runId: string): TraceEvent[];
}

export interface Decision {
	allow: boolean;
	reason: string;
	inject?: string;
	restore?: { path: string; text: string | null }; // null: the file did not exist before; delete it
	/** Next keep-working counters for the caller to feed back into later StopEvents. */
	state?: { callsSinceStop: number; idleStops: number };
	/** An idle-stop valve released Main; suppress automatic idle wakes until real activity. */
	valveOpened?: boolean;
}

export interface ToolEvent {
	tool: string;
	input: Record<string, unknown>;
	cwd: string;
	agent: "main" | "sub";
	agentId: string;
	calls: number;
	paths: string[];
	command: string;
	/** Labels of the harness's own running background jobs at call time; undefined when the caller has no job info (CLI without it). */
	runningJobs?: string[];
	/** Set only by a caller whose own hook also runs inside the helpers its task tool starts; an audit spawn through that tool needs it. */
	helperHook?: true;
}

export interface SpawnEvent {
	agent: string;
	invocationKind: string;
	brief: string;
	/** Labels of the harness's own running background jobs; undefined when the caller has no job info. */
	runningJobs?: string[];
	/** The spawn's name (its task name); keys the review lock of a named review spawn (P4f). */
	name?: string;
	/** Reason the resolved launch harness(es) cannot deliver a counted review verdict, if any (P5). For an audit brief: why the hooks cannot hold its report lock; null = they were checked and can, undefined = not checked. */
	reviewHookProblem?: string | null;
}

export interface InjectEvent {
	inject: string;
	agent: "main" | "sub";
}

export interface PlanEditEvent {
	path: string;
	before: string;
	after: string;
	agent: "main" | "sub";
	/** The sub's agent id; a review spawn's PLAN REVIEW line counts only from its own id (P4f). */
	agentId?: string;
	/** P1 (plan 20261214_1745): the caller's own tool input text. A new Progress entry is this
	 *  caller's edit only when its text appears here; an entry a concurrent writer added between
	 *  the snapshot and the judge is not, so it is neither blamed on the caller nor restored away. */
	own?: string;
}

export interface StopEvent {
	agent: "main" | "sub";
	callsSinceStop: number;
	idleStops: number;
	ledgerText: string;
	/** Structured names of live spawned subagents (intersected with staffing state). */
	liveAgents?: string[];
	/** Adapter-fetched names that must NOT count as live: a helper parked `blocked` on a question cannot wake Main, so it must not hold the stop open on a false wake promise (20261207_0543 P3). */
	notLive?: string[];
	/** The reply text Main is stopping with, when the harness has it (20261028_0900 P2: a reply that offers to plan instead of planning refuses the stop). */
	reply?: string;
}

export const GUARD_EVENTS = ["pre-tool", "post-tool", "prompt", "inject", "spawn", "plan-edit", "stop"] as const;
export type GuardEvent = (typeof GUARD_EVENTS)[number];

// Shapes the registry (src/adapters/index.ts) and the CLI share. No harness names — only
// src/adapters may name one.

/** Every run id with a trace under a sessions root, each mapped to its newest file. */
export interface TraceRun {
	runId: string;
	file: string;
	mtimeSec: number;
}

/** One failed-request dump file: its path plus the epoch-ms stamp in its name. */
export interface DumpRef {
	file: string;
	ms: number;
}

/** One subagent run's trace under one main run's session dir. */
export interface RelatedTrace {
	/** The subagent run's trace run id — the agent name. */
	name: string;
	mtimeSec: number;
	events: TraceEvent[];
}

/** One finished subagent task-result announced in the newest main session file. */
export interface TaskResult {
	agent: string;
	ts: number;
}

/** One completion request sent through the active harness adapter's completion gateway. */
export interface CompleteRequest {
	model: string;
	system: string;
	prompt: string;
	maxTokens: number;
	/** Reasoning effort for the model ("" or absent = none). */
	effort?: string;
}

/** Plain-text result and token usage returned by a harness adapter's completion call. */
export interface CompleteResult {
	text: string;
	usage: { prompt_tokens: number; completion_tokens: number };
}

/** Options for launching the harness binary; tests inject another path and a failing generator. */
export interface LaunchOptions {
	harness?: string;
	/** The main-start text generator for the handoff (default: src/core/main-start.ts). Tests inject a failing one. */
	mainStart?: typeof mainStartText;
}
