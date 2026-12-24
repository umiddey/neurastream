// Sweep allow-list for helper panes a `--no-wait` spawn left open: the only place that says
// "this pane is ours to close". Runner list rows carry no metadata, so the intent must outlive
// the spawning process in queue_state; only a recorded pane whose listed name still matches may
// close, because `agent list` shows every pane on the server (Main's own, other projects too).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { reviewSpawnEnd } from "./guards/review.ts";
import type { AgentLifecycleState, RunnerAgentInfo } from "./runner.ts";
import { endRunRow } from "./oc-run.ts";
import { withFileLock, writeAtomicSync } from "./file-lock.ts";
import { strftime } from "./clock.ts";
import { helperPlan, readStaffingEntries } from "./guards/state.ts";
import { progressBody, withProgress } from "./queue/lib.ts";

/** One recorded pane: the helper name it was launched with, when pick-up was confirmed, and when a sweep first saw its turn ended. `run` is the spawn's oc-runs row start (the sweep ends that row when the pane goes). */
export interface SweepPaneEntry {
	name: string;
	ts: number;
	ended?: number;
	run?: number;
}

/**
 * How long a pane must stay `done`/`idle` before the sweep closes it. Some harnesses read `done`
 * between their own turns while a helper is still mid-task (du1fiximpl6, 2026-12-07: closed
 * mid-phase), so one ended reading is not proof the helper finished; two sweeps this far apart are.
 */
export const SWEEP_ENDED_GRACE_MS = 10 * 60_000;

export function sweepPanesFile(cfg: Config): string {
	return join(cfg.paths.queue_state, "spawn-sweep-panes.json");
}

/** The allow-list as of now. A missing or corrupt file reads as empty, the readMrCache pattern. */
export function readSweepPanes(cfg: Config): Record<string, SweepPaneEntry> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(sweepPanesFile(cfg), "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, SweepPaneEntry> = {};
		for (const [paneId, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (!value || typeof value !== "object" || Array.isArray(value)) continue;
			const entry = value as { name?: unknown; ts?: unknown; ended?: unknown; run?: unknown };
			if (typeof entry.name !== "string" || typeof entry.ts !== "number") continue;
			const read: SweepPaneEntry = { name: entry.name, ts: entry.ts };
			if (typeof entry.ended === "number") read.ended = entry.ended;
			if (typeof entry.run === "number") read.run = entry.run;
			out[paneId] = read;
		}
		return out;
	} catch {
		return {};
	}
}

/**
 * Upserts one entry under the queue_state lock — spawns, the tick child and other Mains all
 * read-modify-write this file. The upsert also drops any stale entry for a reused paneId in the
 * same locked write (revautoc3 12:19), with no second write path.
 */
export function recordSweepPane(cfg: Config, paneId: string, name: string, now: number, run?: number): void {
	const file = sweepPanesFile(cfg);
	withFileLock(`${file}.lock`, () => {
		const panes = readSweepPanes(cfg);
		const entry: SweepPaneEntry = { name, ts: now };
		if (run !== undefined) entry.run = run;
		panes[paneId] = entry;
		writeAtomicSync(file, `${JSON.stringify(panes, null, 2)}\n`);
	});
}

/**
 * Deletes one entry under the same queue_state lock: a `--no-wait` pane whose pick-up was never
 * confirmed is never the sweep's to close, so the spawner takes its own record back out. An
 * absent paneId is a no-op.
 */
export function removeSweepPane(cfg: Config, paneId: string): void {
	const file = sweepPanesFile(cfg);
	withFileLock(`${file}.lock`, () => {
		const panes = readSweepPanes(cfg);
		if (!(paneId in panes)) return;
		delete panes[paneId];
		writeAtomicSync(file, `${JSON.stringify(panes, null, 2)}\n`);
	});
}

/** Predicate returning true when a pane whose turn ended is still running its own background work. */
export type HelperBusyCheck = (row: Pick<RunnerAgentInfo, "kind" | "paneId">) => Promise<boolean>;

/**
 * Resolves a listed pane's effective lifecycle state, treating an ended turn (`idle`/`done`)
 * with running background work (`busy(row) === true`) as `"working"`.
 *
 * Args:
 *     row (RunnerAgentInfo): Listed runner row for the pane
 *     busy (HelperBusyCheck): Optional background-work predicate
 *
 * Returns:
 *     Promise<AgentLifecycleState>: Effective lifecycle state
 */
async function endedTurn(row: RunnerAgentInfo, busy?: HelperBusyCheck): Promise<AgentLifecycleState> {
	if ((row.state === "idle" || row.state === "done") && (await busy?.(row))) return "working";
	return row.state;
}

/** Runner seams for `sweepDoneSpawns`, so tests never touch a live daemon. */
export interface SweepSeams {
	list: () => Promise<RunnerAgentInfo[]>;
	stop: (paneId: string) => Promise<void>;
	busy?: HelperBusyCheck;
}

/** Per-entry sweep verdict, decided in parallel (panes are independent) then folded below; `entry` is a changed entry to write back. */
type SweepVerdict = { paneId: string; verdict: "prune" | "keep" | "closed"; entry?: SweepPaneEntry; note?: string | null };

/**
 * Closes every allow-listed helper pane whose turn has stayed ended (`done`/`idle` — a recorded
 * `idle` is an ended turn because recording happens only after a confirmed pick-up) for at least
 * SWEEP_ENDED_GRACE_MS, and whose listed name still equals the stored name (a reused paneId drops
 * the stale entry and keeps the pane). The first ended reading only stamps `ended`; any other state
 * clears it. An ended turn whose optional `busy` check returns true counts as `working` (so its
 * `ended` stamp clears and it is kept). `working`/`blocked`/`unknown` and unlisted panes are never touched.
 * An empty list is no panes: every recorded pane is pruned, since a runner's `list()` throws rather than
 * returns `[]` for a reply without `.result.agents`. A failed stop keeps that
 * pane and its entry; the rest continue. One locked write, only when something changed. Every
 * dropped entry that carries a `run` ends its spawn's oc-runs row. When a turn reads ended, it
 * also calls `reviewSpawnEnd` so a review spawn with no edit hook records its verdict.
 * A closed or gone pane whose helper left no Progress entry since its spawn gets one line on each staffed
 * plan (`traceHelperEnd`); its record drops only once that line reads back, else the next sweep retries.
 */
export async function sweepDoneSpawns(cfg: Config, seams: SweepSeams, now = Date.now()): Promise<{ closed: string[]; kept: string[] }> {
	const closed: string[] = [];
	const kept: string[] = [];
	const agents = await seams.list();
	const panes = readSweepPanes(cfg);
	const verdicts = await Promise.all(
		Object.entries(panes).map(async ([paneId, entry]): Promise<SweepVerdict> => {
			const listed = agents.find((a) => a.paneId === paneId);
			if (!listed || listed.name !== entry.name) {
				let note: string | null = null;
				try {
					note = reviewSpawnEnd(entry.name, cfg);
				} catch {
					// no ledger write may fail a sweep
				}
				return { paneId, verdict: "prune", note }; // hand-closed, or a reused paneId
			}
			const effectiveState = await endedTurn(listed, seams.busy);
			if (effectiveState !== "done" && effectiveState !== "idle") {
				const working: SweepPaneEntry = { name: entry.name, ts: entry.ts };
				if (entry.run !== undefined) working.run = entry.run;
				return entry.ended === undefined ? { paneId, verdict: "keep" } : { paneId, verdict: "keep", entry: working };
			}
			try {
				reviewSpawnEnd(entry.name, cfg);
			} catch {
				// no ledger write may fail a sweep
			}
			if (entry.ended === undefined) return { paneId, verdict: "keep", entry: { ...entry, ended: now } };
			if (now - entry.ended < SWEEP_ENDED_GRACE_MS) return { paneId, verdict: "keep" };
			try {
				await seams.stop(paneId);
				return { paneId, verdict: "closed" };
			} catch {
				return { paneId, verdict: "keep" }; // failed stop keeps the pane and its entry
			}
		}),
	);
	for (const { paneId, verdict } of verdicts) {
		if (verdict === "closed") closed.push(paneId);
		else if (verdict === "keep") kept.push(paneId);
	}
	// A closed or gone pane whose helper left no Progress entry since its spawn gets one line on each
	// staffed plan; its record stays for the next sweep unless that line reads back.
	const untraced = new Set<string>();
	for (const { paneId, verdict, note } of verdicts) {
		if (verdict !== "closed" && verdict !== "prune") continue;
		const entry = panes[paneId]!;
		let held = false;
		try {
			held = traceHelperEnd(cfg, entry.name, paneId, verdict === "closed" ? "closed" : "gone", entry.ts, now, note);
		} catch {
			// no ledger write may fail a sweep
		}
		if (!held) untraced.add(paneId);
	}
	if (verdicts.some((v) => v.verdict !== "keep" || v.entry)) {
		const file = sweepPanesFile(cfg);
		// Re-read under the lock: a spawn may have recorded a pane while the stops ran.
		withFileLock(`${file}.lock`, () => {
			const next = readSweepPanes(cfg);
			for (const { paneId, verdict, entry } of verdicts) {
				if (next[paneId]?.name !== panes[paneId]!.name || next[paneId]?.ts !== panes[paneId]!.ts) continue; // re-recorded meanwhile
				if (verdict !== "keep" && !untraced.has(paneId)) delete next[paneId];
				else if (entry) next[paneId] = entry;
			}
			writeAtomicSync(file, `${JSON.stringify(next, null, 2)}\n`);
		});
	}
	// Each pane the sweep dropped ends its spawn's oc-runs row: a pane seen ended (closed, or
	// `ended` stamped) finished; one gone or hand-closed without ever being seen done did not.
	// Entries recorded before the run ledger existed carry no `run` and end nothing, and no
	// ledger write may fail a sweep.
	for (const { paneId, verdict } of verdicts) {
		if ((verdict !== "closed" && verdict !== "prune") || untraced.has(paneId)) continue;
		const entry = panes[paneId]!;
		if (entry.run === undefined) continue;
		const seenEnded = verdict === "closed" || entry.ended !== undefined;
		try {
			endRunRow(cfg, entry.name, entry.run, seenEnded ? { exit: 0, final: true } : { exit: 1, final: false });
		} catch {
			// no ledger write may fail a sweep
		}
	}
	return { closed, kept };
}

/** True when a `## Progress` entry stamped at or after `since` (local `YYYY-MM-DD HH:MM`) names `name` as one word. */
export function namesSince(progress: string, name: string, since: string): boolean {
	return progress.split(/^- /m).some((entry) => {
		const stamp = /^(\d{4}-\d{2}-\d{2}) ~?(\d{2}:\d{2})/.exec(entry);
		return stamp !== null && `${stamp[1]} ${stamp[2]}` >= since && entry.split(/[^\w-]+/).includes(name);
	});
}

/**
 * Writes `- <now> neurastream: helper <name> (pane <id>) <how> with no Progress entry since <spawn minute>. Findings: none`
 * as the last Progress line of each plan the helper is staffed on, unless a Progress entry since its spawn already names it.
 * True only when every such line reads back; a plan missing on disk has nothing to trace, and an audit's report is never touched.
 */
function traceHelperEnd(cfg: Config, name: string, paneId: string, how: "closed" | "gone", spawnedAt: number, now: number, note?: string | null): boolean {
	const bound = helperPlan(name, readStaffingEntries(cfg.paths));
	if (!bound || bound.role === "audit") return true;
	const since = strftime(Math.floor(spawnedAt / 60000) * 60, "%Y-%m-%d %H:%M");
	const base = `- ${strftime(Math.floor(now / 1000), "%Y-%m-%d %H:%M")} neurastream: helper ${name} (pane ${paneId}) ${how} with no Progress entry since ${since}`;
	const line = note ? `${base} (${note}). Findings: none` : `${base}. Findings: none`;
	const recorded = (progress: string): boolean => (note ? progress.includes("wrote no verdict") && namesSince(progress, name, since) : namesSince(progress, name, since));
	let held = true;
	for (const file of bound.plans) {
		const ok = withFileLock(`${file}.lock`, () => {
			if (!existsSync(file)) return true;
			const text = readFileSync(file, "utf8");
			if (!recorded(progressBody(text))) writeAtomicSync(file, withProgress(text, line));
			return recorded(progressBody(readFileSync(file, "utf8")));
		});
		held = held && ok;
	}
	return held;
}

/** Observed pane state for wake dedupe: any lifecycle state, or "gone" (row vanished, or a reused paneId whose name no longer matches). */
export type PaneWakeState = AgentLifecycleState | "gone";

/** The states that wake Main: a question (`blocked`), an ended turn (`idle`/`done`), or a vanished pane (`gone`). */
export type WakeWorthyState = Extract<PaneWakeState, "blocked" | "idle" | "done" | "gone">;

/** One wake: names the helper and the pane, and points Main at the spawn read command. */
export interface HelperWake {
	paneId: string;
	name: string;
	state: WakeWorthyState;
	text: string;
	/** Bounded-recovery verdict when the caller supplied evidence; appended to `text` only when eligible. */
	recovery?: RecoveryDecision;
}

/**
 * The pure core wake rule: computes Main's wakes for recorded helper panes from one runner
 * `list()`, beside `sweepDoneSpawns` (the only core module holding recorded-pane state; a second
 * module would duplicate the paneId/name matching). No fs, no cfg — the adapter owns the tick
 * wiring and the per-session in-memory dedupe map. Rules: `list()` is called once and a throw
 * propagates (the caller catches); an EMPTY list is a no-op returning `prev` untouched (the
 * no-prune rule — a runner's `list()` also returns `[]` when `.result.agents` is missing); a row
 * missing or carrying a different name reads "gone" (the paneId-reuse rule); an ended turn whose
 * optional `busy` check returns true reads `"working"` (no wake); a wake fires when the
 * current state is wake-worthy AND differs from `prev[paneId]`, so the first observation wakes and
 * an unchanged state never re-nags, while blocked -> working -> blocked re-fires. `next` records
 * every observed pane's state and drops keys no longer recorded.
 */
export async function stuckHelperWakes(
	panes: Record<string, SweepPaneEntry>,
	prev: Record<string, PaneWakeState>,
	list: () => Promise<RunnerAgentInfo[]>,
	busy?: HelperBusyCheck,
	recovery?: (wake: { paneId: string; name: string; state: WakeWorthyState }) => RecoveryDecision,
): Promise<{ wakes: HelperWake[]; next: Record<string, PaneWakeState> }> {
	const agents = await list();
	if (agents.length === 0) return { wakes: [], next: prev };
	const resolved = await Promise.all(
		Object.entries(panes).map(async ([paneId, entry]) => {
			const row = agents.find((a) => a.paneId === paneId);
			const current: PaneWakeState = !row || row.name !== entry.name ? "gone" : await endedTurn(row, busy);
			return { paneId, entry, current };
		}),
	);
	const next: Record<string, PaneWakeState> = {};
	const wakes: HelperWake[] = [];
	for (const { paneId, entry, current } of resolved) {
		next[paneId] = current;
		if (
			(current === "blocked" || current === "idle" || current === "done" || current === "gone") &&
			current !== prev[paneId]
		) {
			const verdict = recovery?.({ paneId, name: entry.name, state: current });
			const base = `main-guard: helper ${entry.name} (pane ${paneId}) is ${current} — read it: neurastream spawn read ${entry.name}`;
			wakes.push({
				paneId,
				name: entry.name,
				state: current,
				text: verdict?.eligible ? `${base}; bounded recovery eligible: ${verdict.nextAction} (${verdict.reason})` : base,
				...(verdict ? { recovery: verdict } : {}),
			});
		}
	}
	return { wakes, next };
}

/** Evidence for one interrupted assignment, gathered by the caller (P3); null/unknown never proves failure. */
export interface RecoveryEvidence {
	state: PaneWakeState;
	/** True only on terminal failure evidence (e.g. an ended run row with a failure exit); false = completed/no failure; null = unknown. */
	terminalFailure: boolean | null;
	backgroundBusy?: boolean;
	assignmentOpen: boolean | null;
	assignmentUnchanged: boolean | null;
	ownership: "confirmed" | "other" | "unknown";
	briefIntact: boolean | null;
	worktreeClean: boolean | null;
	expectedRevision?: string | null;
	actualRevision?: string | null;
	newProgress?: boolean;
	ownerInput?: boolean;
	claimStale?: boolean;
	liveReplacement?: boolean;
	rateLimited?: boolean;
	resourcePressure?: boolean;
}

export interface RecoveryDecision {
	eligible: boolean;
	disposition: "eligible" | "suppress" | "defer";
	reason: string;
	nextAction: string;
}

const suppress = (reason: string): RecoveryDecision => ({ eligible: false, disposition: "suppress", reason, nextAction: "do not retry; read the helper and act by hand if needed" });
const defer = (reason: string, nextAction: string): RecoveryDecision => ({ eligible: false, disposition: "defer", reason, nextAction });

/**
 * Pure bounded-recovery decision: eligible only on terminal failure evidence for an open,
 * unchanged assignment the caller owns, with the original brief intact and a clean worktree
 * at the expected revision. Idle/missing alone never proves failure. Rate limits and resource
 * pressure defer to their existing handling; everything ambiguous suppresses with a reason.
 */
export function recoveryDecision(ev: RecoveryEvidence): RecoveryDecision {
	if (ev.rateLimited) return defer("rate-limited", "defer to existing rate-limit reset handling; do not spend recovery budget");
	if (ev.resourcePressure) return defer("resource pressure", "defer to existing resource gates; do not spend recovery budget");
	if (ev.state === "working" || ev.state === "unknown") return suppress(`pane state ${ev.state} is not terminal`);
	if (ev.state === "blocked") return suppress("pane is blocked awaiting input, not a terminal failure");
	if (ev.backgroundBusy) return suppress("background work still running");
	if (ev.newProgress) return suppress("new progress since the failure");
	if (ev.ownerInput) return suppress("owner input pending");
	if (ev.liveReplacement) return suppress("a live replacement already exists");
	if (ev.terminalFailure !== true) return suppress(ev.terminalFailure === false ? "no terminal failure (completed)" : "terminal failure unknown; idle or missing alone is not evidence");
	if (ev.assignmentOpen !== true) return suppress("assignment is not open");
	if (ev.assignmentUnchanged !== true) return suppress("assignment changed since the failure");
	if (ev.ownership !== "confirmed") return suppress(ev.ownership === "other" ? "assignment owned by another Main" : "ownership unconfirmed");
	if (ev.claimStale) return suppress("claim stale or lost");
	if (ev.briefIntact !== true) return suppress("original brief not intact");
	if (ev.worktreeClean !== true) return suppress(ev.worktreeClean === false ? "worktree dirty" : "worktree cleanliness unknown");
	if (!ev.expectedRevision || !ev.actualRevision || ev.expectedRevision !== ev.actualRevision) return suppress("worktree revision differs from expected (or unknown)");
	return { eligible: true, disposition: "eligible", reason: "confirmed terminal failure of an unchanged assignment on a clean tree at the expected revision", nextAction: "Main may retry this assignment once via the guarded spawn path (bounded recovery)" };
}
