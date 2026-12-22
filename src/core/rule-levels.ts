// Rule levels (plan 20261110_1746 P1): one JSON file under the queue state dir, already
// protected, so agents cannot write it. `block` is today's behaviour, `tell` is a log line
// with no incident, `off` is dropped. A missing file is empty (every rule blocks). A file
// that cannot be parsed is corrupt in memory only: every level still reads as block, and
// nothing here logs — the daily step and the rules command each write that one line.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomicSync } from "./file-lock.ts";
import type { Config } from "./config.ts";
import { isObj } from "./pyjson.ts";

export type Level = "block" | "tell" | "off";

/** Why `level` is what it is, in precedence order: pinned beats corrupt beats the stored entry. */
export type LevelCause = "pinned" | "corrupt" | "configured" | "missing" | "invalid";

export interface LevelResolution {
	level: Level;
	cause: LevelCause;
	/** The level stored for this id, or null when there is none to read (missing, corrupt, invalid). A pinned id keeps its stored level here even though `level` is block. */
	configured: Level | null;
}

export interface RuleEntry {
	level: Level;
	prev?: Level;
	date: string;
	/** Set by a probation raise; the daily step clears it when that window is judged. */
	probation?: true;
	/** Epoch seconds. While this is in the future the daily step does not move the rule. */
	held_until?: number;
}

export interface RuleLevels {
	/** UTC day of the last step that moved a level. The undo's anchor. */
	date?: string;
	/** UTC day of the last daily scan, moved or not. The one-step-per-day gate. */
	checked?: string;
	rules: Record<string, RuleEntry>;
	tuner?: { bar: number };
	/** In memory only. Never written. A corrupt file reads as block and is not overwritten. */
	corrupt?: true;
}

/** Kinds the tuner must never drop: watcher liveness, the undo's own evidence, and the guard rules
 * that guard the owner's own surfaces (landing, notify secrets, protected files, claims, UI start). */
export const PINNED = ["release-regression", "beat-failed", "beat-stale", "main.push-merge", "tool.notify-secret", "tool.protected", "tool.claim-force", "tool.ui-start", "tool.review-lock"] as const;

/** Detector and watcher kinds the tuner may step. Everything else is never scored. */
export const TUNABLE = [
	"ledger-contradiction",
	"tool-crash",
	"block-loop",
	"owner-correction",
	"claim-unbacked",
	"suspicious-action",
	"block-then-bypass",
	"unreported-finding",
	"beat-failed",
	"beat-stale",
	"unit-failed",
	"ci-red-main",
	"ci-red-mr",
] as const;

const LEVELS: readonly Level[] = ["block", "tell", "off"];

export function isLevel(value: unknown): value is Level {
	return typeof value === "string" && (LEVELS as readonly string[]).includes(value);
}

function entryOf(value: unknown): RuleEntry | null {
	if (!isObj(value) || !isLevel(value.level) || typeof value.date !== "string") return null;
	if ("prev" in value && !isLevel(value.prev)) return null;
	if ("probation" in value && value.probation !== true) return null;
	if ("held_until" in value && (typeof value.held_until !== "number" || !Number.isFinite(value.held_until))) return null;
	const entry: RuleEntry = { level: value.level, date: value.date };
	if (isLevel(value.prev)) entry.prev = value.prev;
	if (value.probation === true) entry.probation = true;
	if (typeof value.held_until === "number") entry.held_until = value.held_until;
	return entry;
}

function parsed(value: unknown): RuleLevels | null {
	if (!isObj(value) || !isObj(value.rules)) return null;
	if ("date" in value && typeof value.date !== "string") return null;
	if ("checked" in value && typeof value.checked !== "string") return null;
	if ("tuner" in value && (!isObj(value.tuner) || typeof value.tuner.bar !== "number" || !Number.isFinite(value.tuner.bar))) return null;
	const rules: Record<string, RuleEntry> = {};
	for (const id of Object.keys(value.rules)) {
		const entry = entryOf(value.rules[id]);
		if (!entry) return null;
		rules[id] = entry;
	}
	const levels: RuleLevels = { rules };
	if (typeof value.date === "string") levels.date = value.date;
	if (typeof value.checked === "string") levels.checked = value.checked;
	if (isObj(value.tuner) && typeof value.tuner.bar === "number") levels.tuner = { bar: value.tuner.bar };
	return levels;
}

/** Missing file = empty. Unreadable or invalid JSON = corrupt, and the file is left as it is. */
export function readLevels(cfg: Config): RuleLevels {
	const path = join(cfg.paths.queue_state, "rule-levels.json");
	if (!existsSync(path)) return { rules: {} };
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return { rules: {}, corrupt: true };
	}
	try {
		const levels = parsed(JSON.parse(text));
		return levels ?? { rules: {}, corrupt: true };
	} catch {
		return { rules: {}, corrupt: true };
	}
}

/**
 * Level and cause in one read, the single resolution every reader shares. Pinned precedence is
 * first (a pinned id blocks even on a corrupt file); then corrupt; then the stored entry.
 * Absent, corrupt, pinned, or an inherited name (`constructor`, `__proto__`) resolves to block.
 * Callers must not index `levels.rules` themselves.
 */
export function resolveLevel(levels: RuleLevels, id: string): LevelResolution {
	const own = Object.hasOwn(levels.rules, id) ? levels.rules[id] : undefined;
	const configured = own && isLevel(own.level) ? own.level : null;
	if ((PINNED as readonly string[]).includes(id)) return { level: "block", cause: "pinned", configured };
	if (levels.corrupt) return { level: "block", cause: "corrupt", configured: null };
	if (!Object.hasOwn(levels.rules, id)) return { level: "block", cause: "missing", configured: null };
	if (configured === null) return { level: "block", cause: "invalid", configured: null };
	return { level: configured, cause: "configured", configured };
}

/** The level-only accessor. Absent, corrupt, pinned, or an inherited name is block. */
export function levelFor(levels: RuleLevels, id: string): Level {
	return resolveLevel(levels, id).level;
}

/** Writes the levels file. The in-memory `corrupt` flag is never stored. */
export function writeLevels(cfg: Config, levels: RuleLevels): void {
	const path = join(cfg.paths.queue_state, "rule-levels.json");
	const stored: Omit<RuleLevels, "corrupt"> = { rules: levels.rules };
	if (levels.date !== undefined) stored.date = levels.date;
	if (levels.checked !== undefined) stored.checked = levels.checked;
	if (levels.tuner !== undefined) stored.tuner = levels.tuner;
	writeAtomicSync(path, `${JSON.stringify(stored)}\n`);
}
