// Sweep allow-list for helper panes a `--no-wait` spawn left open: the only place that says
// "this pane is ours to close". Runner list rows carry no metadata, so the intent must outlive
// the spawning process in queue_state; only a recorded pane whose listed name still matches may
// close, because `agent list` shows every pane on the server (Main's own, other projects too).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { RunnerAgentInfo } from "./runner.ts";
import { withFileLock, writeAtomicSync } from "./file-lock.ts";

/** One recorded pane: the helper name it was launched with, and when pick-up was confirmed. */
export interface SweepPaneEntry {
	name: string;
	ts: number;
}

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
			const entry = value as { name?: unknown; ts?: unknown };
			if (typeof entry.name === "string" && typeof entry.ts === "number") out[paneId] = { name: entry.name, ts: entry.ts };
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
export function recordSweepPane(cfg: Config, paneId: string, name: string, now: number): void {
	const file = sweepPanesFile(cfg);
	withFileLock(`${file}.lock`, () => {
		const panes = readSweepPanes(cfg);
		panes[paneId] = { name, ts: now };
		writeAtomicSync(file, `${JSON.stringify(panes, null, 2)}\n`);
	});
}

/** Runner seams for `sweepDoneSpawns`, so tests never touch a live daemon. */
export interface SweepSeams {
	list: () => Promise<RunnerAgentInfo[]>;
	stop: (paneId: string) => Promise<void>;
}

/** Per-entry sweep verdict, decided in parallel (panes are independent) then folded below. */
type SweepVerdict = "prune" | "keep" | "closed";

/**
 * Closes every allow-listed helper pane whose turn has ended (`done`/`idle` — a recorded `idle`
 * is an ended turn because recording happens only after a confirmed pick-up) and whose listed
 * name still equals the stored name (a reused paneId drops the stale entry and keeps the pane).
 * `working`/`blocked`/`unknown` and unlisted panes are never touched. An empty list does nothing —
 * no stops, no write, entries kept — because a runner's `list()` also returns `[]` when `.result.agents`
 * is missing, and pruning then would wipe the allow-list. A failed stop keeps that pane and its
 * entry; the rest continue. One locked write, only when something changed.
 */
export async function sweepDoneSpawns(cfg: Config, seams: SweepSeams): Promise<{ closed: string[]; kept: string[] }> {
	const closed: string[] = [];
	const kept: string[] = [];
	const agents = await seams.list();
	if (agents.length === 0) return { closed, kept };
	const panes = readSweepPanes(cfg);
	const verdicts = await Promise.all(
		Object.entries(panes).map(async ([paneId, entry]): Promise<{ paneId: string; verdict: SweepVerdict }> => {
			const listed = agents.find((a) => a.paneId === paneId);
			if (!listed || listed.name !== entry.name) return { paneId, verdict: "prune" }; // hand-closed, or a reused paneId
			if (listed.state !== "done" && listed.state !== "idle") return { paneId, verdict: "keep" };
			try {
				await seams.stop(paneId);
				return { paneId, verdict: "closed" };
			} catch {
				return { paneId, verdict: "keep" }; // failed stop keeps the pane and its entry
			}
		}),
	);
	const next: Record<string, SweepPaneEntry> = { ...panes };
	for (const { paneId, verdict } of verdicts) {
		if (verdict === "closed") closed.push(paneId);
		else if (verdict === "keep") kept.push(paneId);
		if (verdict !== "keep") delete next[paneId];
	}
	const changed = verdicts.some((v) => v.verdict !== "keep");
	if (changed) {
		const file = sweepPanesFile(cfg);
		withFileLock(`${file}.lock`, () => {
			writeAtomicSync(file, `${JSON.stringify(next, null, 2)}\n`);
		});
	}
	return { closed, kept };
}
