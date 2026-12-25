// Queue model: ONE index — the main index lists plan files, one absolute path per line (templates/queue/TEMPLATE.md).

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { accessSync, appendFileSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "../config.ts";
import type { ClaimStore } from "../claims.ts";
import { strftime } from "../clock.ts";
import { withFileLock, writeAtomicSync } from "../file-lock.ts";
import { MAX_TERMS, NONE_TERMS_MIN, citedQuotes, hasBareChecked, isMapOrNoneLine, normRel, parseMapLine, parseNoneLine, type ParsedMapLine, type ParsedNoneLine } from "../reuse-map.ts";

// --- landing detection (plan 20261031_0911 P4/P5): lives here, not queue-close.ts, because
// queueProblems' landed lock needs it and lib must not import the closer that imports lib ---

/** `{ ok, out }` from a git run in `cwd` (stdout+stderr, trimmed). */
export function gitOut(cwd: string, ...args: string[]): { ok: boolean; out: string } {
	const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: process.env });
	return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

// True when commit `into` already holds everything in `from`: a clean merge of `from` into it
// yields exactly its own tree.
function contains(repo: string, into: string, from: string): boolean {
	const m = gitOut(repo, "merge-tree", "--write-tree", into, from);
	return m.ok && m.out.split("\n")[0] === gitOut(repo, "rev-parse", `${into}^{tree}`).out;
}

// Squash or rebase merges put a new commit on base, so the branch tip is never an ancestor of it.
// The branch counts as landed when (a) a commit on base carries the same combined patch as the
// whole branch, (b) every file the branch changed is identical on base, or (c) merging the branch
// into some first-parent commit of base since the fork point changes nothing (the release squash
// that shipped it; later edits on base would otherwise conflict).
function squashMerged(repo: string, ref: string, base: string): boolean {
	const mb = gitOut(repo, "merge-base", ref, base);
	if (!mb.ok) return false;
	const probe = gitOut(repo, "commit-tree", `${ref}^{tree}`, "-p", mb.out, "-m", "queue-close squash probe");
	if (probe.ok && gitOut(repo, "cherry", base, probe.out).out.startsWith("-")) return true;
	const files = gitOut(repo, "diff", "--name-only", mb.out, ref);
	if (!files.ok || !files.out) return false;
	if (gitOut(repo, "diff", "--quiet", ref, base, "--", ...files.out.split("\n")).ok) return true;
	const since = gitOut(repo, "rev-list", "--first-parent", "--max-count=200", `${mb.out}..${base}`);
	return since.ok && !!since.out && since.out.split("\n").some(s => contains(repo, s, ref));
}

// (d) Stacked branches squashed together with later edits conflict in (c). The plan then names
// the release: "Landed: <commit on base> from <pre-squash commit>". Verified, never trusted: the
// first must be on base, the branch tip must be in the second's history, and the first must
// already contain the second.
function declaredLanded(repo: string, ref: string, base: string, text: string): boolean {
	const m = text.match(/^(?:- )?Landed: ([0-9a-f]{7,40}) from ([0-9a-f]{7,40})\s*$/m);
	if (!m || !m[1] || !m[2]) return false;
	return gitOut(repo, "merge-base", "--is-ancestor", m[1], base).ok &&
		gitOut(repo, "merge-base", "--is-ancestor", ref, m[2]).ok &&
		contains(repo, m[1], m[2]);
}

/** P4 (plan 20261031_0911): `branch` has landed on `base` — an ancestor, squash/rebase-merged, or declared landed in the plan text. Re-exported by queue-close.ts. */
export function landed(repo: string, branch: string, base: string, text: string): boolean {
	return gitOut(repo, "merge-base", "--is-ancestor", `refs/heads/${branch}`, base).ok ||
		squashMerged(repo, `refs/heads/${branch}`, base) ||
		declaredLanded(repo, `refs/heads/${branch}`, base, text);
}

/** The base landing is judged against outside queueClose: origin's default branch, no fetch (the filter and queueProblems run per prompt; queue-close --auto re-checks with its own upstreamBase). */
function originBase(repo: string): string {
	const head = gitOut(repo, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD");
	return head.ok && head.out ? `refs/remotes/${head.out}` : "refs/remotes/origin/main";
}

/** P4 (plan 20261031_0911), tightened by 20261031_2320: an open plan auto-close starts for only when every phase is ticked AND (its branch exists and has landed, or it names no branch — a Main-only plan). An empty landed branch is not done: 0.2.60 held the queue on 0/N plans. Shared by the adapter's autoClose filter and queueProblems' landed lock (P5); queue-close --auto re-checks authoritatively. */
export function autoCloseCandidate(p: Plan): boolean {
	if (p.status !== "open" || p.errors.length) return false;
	if (!(p.phases.total > 0 && p.phases.done === p.phases.total)) return false;
	if (!p.branch) return true;
	if (!gitOut(p.repo, "rev-parse", "--verify", "-q", `refs/heads/${p.branch}`).ok) return false;
	return landed(p.repo, p.branch, originBase(p.repo), p.text);
}

/** Resolve the current home directory dynamically so runtime `process.env.HOME` changes take effect. */
export function currentHome(): string {
	return process.env.HOME && process.env.HOME.trim() !== "" ? process.env.HOME : os.homedir();
}

/** Explicit filesystem paths for queue operations (structurally satisfied by `Config["paths"]`). */
export interface QueuePaths {
	agent_dir: string;
	queue_index: string;
	blockers: string;
	queue_state: string;
	subagents: string;
	cancelled: string;
	unlock: string;
}

/** FINISHED.md sits beside the main index: one short entry per closed plan. */
export function finishedPath(paths: Pick<QueuePaths, "queue_index">): string {
	return path.join(path.dirname(paths.queue_index), "FINISHED.md");
}

/** Pending-cancel flag file inside the queue state directory. */
export function cancelPendingPath(paths: Pick<QueuePaths, "queue_state">): string {
	return path.join(paths.queue_state, "cancel-pending.json");
}

export const BACKGROUND_MAX_LINES = 40;
const REQUIRED = ["goal", "forbidden", "blockers", "phases", "done check", "progress"] as const;
// Plans stamped at or after this must carry a "## Code read by Main" section; older plans are grandfathered.
const READ_CUTOVER = "20261021_0100";

export interface Blocker {
	script: string;
	args: string[];
}

export interface Plan {
	repo: string;
	file: string;
	text: string;
	status: "open" | "complete" | "cancelled" | null;
	blockers: Blocker[];
	doneCheck: string | null;
	worktree: string | null;
	branch: string | null;
	appliesTo: string[];
	waiting: boolean;
	waitingLine: string | null;
	/** What the owner should do. Null when the plan has no WAITING line. */
	waitingAsk: string | null;
	/** What stays stuck until then. Null when the line has no `— blocked:`. */
	waitingBlocked: string | null;
	/** Why Main cannot do it. Null when the line has no `— why you:`. */
	waitingWhy: string | null;
	/** The command from `— still true if: \`<cmd>\``; exit 0 keeps the card up. Null without one. */
	waitingCheck: string | null;
	waitsOn: string[];
	priorityId: string | null;
	/** First level-1 "# " heading in the plan, else the file basename. */
	title: string;
	/** Bullet lines under "## Goal", capped at 6. */
	goal: string[];
	/** Header line `Summary: <text>`, or null when the plan has none. */
	summary: string | null;
	/** Checkbox lines under `## Phases`: done is ticked `[x]`/`[X]`. */
	phases: { done: number; total: number };
	/** True when a phase is ticked, or `## Progress` has a real `- ` entry. */
	started: boolean;
	errors: string[];
}

export function expandHome(p: string, home = currentHome()): string {
	return p === "~" ? home : p.startsWith("~/") ? `${home}/${p.slice(2)}` : p;
}

export function sha(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Parse normalized absolute plan paths from index file text, resolving relative lines against `base`. */
export function parseIndex(text: string, base = process.cwd()): string[] {
	const lines = text
		.split("\n")
		.map(l => l.trim().replace(/^[-*]\s+/, "").replace(/`/g, "").trim())
		.filter(Boolean);
	return [...new Set(lines.map(l => path.resolve(base, expandHome(l))))];
}

// Relative lines resolve against `base` (default: the cwd); a repo INDEX.md passes its repo dir.
export function readIndex(file: string, base = process.cwd()): string[] {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	return parseIndex(text, base);
}

/** Lock file sibling for `INDEX.md`, serializing read-modify-write index updates. */
export function indexLockPath(index: string): string {
	return path.join(path.dirname(index), `.${path.basename(index)}.lock`);
}

function writeIndexUnlocked(
	lines: string[],
	why: { removed?: "close" | "cancel" | "migrate" } | undefined,
	file: string,
	currentText: string,
): void {
	const newSet = new Set(
		lines.filter(l => l.trim()).map(l => path.resolve(expandHome(l.trim().replace(/^[-*]\s+/, "").replace(/`/g, "").trim()))),
	);
	const gone = parseIndex(currentText).filter(p => !newSet.has(p));
	if (gone.length && !why?.removed)
		throw new Error(
			`writeIndex: ${gone.join(", ")} would leave the index; only a close, cancel or migrate removes a plan (why: { removed: "close" | "cancel" | "migrate" })`,
		);
	writeAtomicSync(file, lines.length ? `${lines.join("\n")}\n` : "", 0o444);
}

/**
 * Locked read-modify-write helper for the queue index: acquires `indexLockPath(file)`, reads the
 * current text under the lock, invokes `mutate(currentText)`, verifies no plan disappears without
 * an explicit `why.removed` reason, and atomically writes the new index with `0o444` applied
 * before `renameSync`. Returning `null` from `mutate` aborts cleanly without writing.
 *
 * Args:
 *     file (string): Path to the queue index file
 *     why ({ removed?: "close" | "cancel" | "migrate" } | undefined): Removal authorization if lines are dropped
 *     mutate ((currentText: string) => string[] | null): Pure transform from current file text to next lines
 *
 * Returns:
 *     boolean: True when the index was written; false when `mutate` returned null
 */
export function updateIndex(
	file: string,
	why: { removed?: "close" | "cancel" | "migrate" } | undefined,
	mutate: (currentText: string) => string[] | null,
): boolean {
	return withFileLock(indexLockPath(file), () => {
		let currentText = "";
		try {
			currentText = readFileSync(file, "utf8");
		} catch {}
		const next = mutate(currentText);
		if (next === null) return false;
		writeIndexUnlocked(next, why, file, currentText);
		return true;
	});
}

// The one writer of the index (plan 20261031_0911 P2): the index can only grow. A plan that would
// disappear without an explicit close/cancel/migrate reason throws before anything is written, and
// every write lands temp + chmod 0444 + rename under the index lock. No 0o644 before the rename:
// rename(2) replaces a read-only target with directory-write permission only, so the file is never
// writable — not even between the rename and the chmod.
export function writeIndex(lines: string[], why: { removed?: "close" | "cancel" | "migrate" } | undefined, file: string): void {
	updateIndex(file, why, () => lines);
}

// Doctor's enforcement half of the same plan: the live index must sit at 0444 between writes, so
// no program — not just an agent tool call — can rewrite it. Returns the mode it had to fix.
export function enforceReadOnlyIndex(index: string): string | null {
	try {
		const mode = statSync(index).mode & 0o777;
		if (mode === 0o444) return null;
		chmodSync(index, 0o444);
		return `0${mode.toString(8)}`;
	} catch {
		return null;
	}
}

export function sections(text: string): Map<string, string> {
	const out = new Map<string, string>();
	const parts = text.split(/^## /m);
	for (const chunk of parts.slice(1)) {
		const nl = chunk.indexOf("\n");
		const head = (nl === -1 ? chunk : chunk.slice(0, nl)).trim().toLowerCase();
		out.set(head, nl === -1 ? "" : chunk.slice(nl + 1));
	}
	return out;
}

/** The difficulty of a piece of work, or null with the reason it is not known. */
export interface WorkDifficulty {
	difficulty: number | null;
	why: string;
}

/**
 * Reads `difficulty: N` from one phase line of a plan.
 *
 * Args:
 *     text (string): Plan text
 *     phase (string): Phase id, e.g. `P2`
 *
 * Returns:
 *     number | null | undefined: The number, null when the line has none, undefined when there is no such phase
 */
export function phaseLineDifficulty(text: string, phase: string): number | null | undefined {
	const re = new RegExp(`^- \\[[ xX]\\] ${phase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
	const line = text.split("\n").find(l => re.test(l));
	if (line === undefined) return undefined;
	const m = line.match(/difficulty:\s*(\d+)/);
	return m ? Number(m[1]) : null;
}

/**
 * The hardest difficulty of the given phases. One phase without a usable number makes the whole
 * answer unknown, so a hard phase is never routed as an easy one.
 *
 * Args:
 *     phases ({ text: string; phase: string }[]): Plan text and phase id per phase
 *
 * Returns:
 *     WorkDifficulty: 1..8, or null with the reason
 */
export function hardestPhase(phases: { text: string; phase: string }[]): WorkDifficulty {
	let difficulty = 0;
	for (const { text, phase } of phases) {
		const d = phaseLineDifficulty(text, phase);
		if (d === undefined) return { difficulty: null, why: `phase ${phase} not found` };
		if (d === null) return { difficulty: null, why: `phase ${phase} has no difficulty` };
		if (d < 1 || d > 8) return { difficulty: null, why: `phase ${phase} difficulty ${d} is not 1..8` };
		difficulty = Math.max(difficulty, d);
	}
	return difficulty === 0 ? { difficulty: null, why: "no open phase named" } : { difficulty, why: "" };
}

function items(body: string): string[] {
	return body
		.split("\n")
		.map(l => l.trim().replace(/^[-*]\s+/, "").trim())
		.filter(l => l && !l.startsWith("<!--"));
}

export function outsideProgress(text: string): string {
	return text.replace(/^## Progress[^\n]*\n[\s\S]*?(?=^## |(?![\s\S]))/m, "## Progress\n");
}

export function progressBody(text: string): string {
	return sections(text).get("progress") ?? "";
}

/** The text with `line` as the last line of its `## Progress` section, or in a new section at the end when the plan has none. */
export function withProgress(text: string, line: string): string {
	const lines = text.replace(/\s*$/, "").split("\n");
	const head = lines.findIndex(l => /^## Progress\s*$/.test(l));
	if (head < 0) return `${lines.join("\n")}\n\n## Progress\n${line}\n`;
	let end = lines.findIndex((l, i) => i > head && l.startsWith("## "));
	if (end < 0) end = lines.length;
	let last = end - 1;
	while (last > head && lines[last]?.trim() === "") last--;
	lines.splice(last + 1, 0, line);
	return `${lines.join("\n")}\n`;
}

/** Last real Progress bullet, collapsed to one line. Main-only lines and the archive pointer are not entries. */
export function lastProgressLine(text: string): string {
	let last = "";
	for (const line of progressBody(text).split("\n")) {
		if (/^\s*-\s+/.test(line) && !line.startsWith(POINTER_PREFIX)) last = line.replace(/^\s*-\s+/, "");
	}
	return last.replace(/\s+/g, " ").trim();
}

export type ProgressTrim = { body: string; moved: string; count: number };

// Entries start at a top-level "- " line. The pointer line that a trim leaves behind is not an entry,
// and Main-only lines (status, owner parking, plan waits, owner cancel, cancelled-list clearance) never move to the archive.
const POINTER_PREFIX = "- Older Progress entries:";
const MAIN_ONLY_LINE = /^\s*(?:[-*]\s+)?(Status:|WAITING on owner:|Waits on:|Cancelled by owner:|False positive:)/;
const PLAN_REVIEW_LINE = /^- (?:\d{4}-\d{2}-\d{2} ~?\d{2}:\d{2}(?: [A-Z]{2,5})? [^:\n]+?: )?PLAN REVIEW: (PASS|FAIL)\b/;
const DATED_MAIN_LINE = /^- \d{4}-\d{2}-\d{2} ~?\d{2}:\d{2}(?: [A-Z]{2,5})? Main:/;

/** The value after the entry's last "Findings:", or null when it has no Findings line with content. A "Findings:"
 *  quoted earlier in the entry (e.g. inside resume steps) is entry text, never the findings (I-20261025-51). */
export function findingsValue(block: string): string | null {
	const line = block.split("\n").findLast(l => l.includes("Findings:"));
	if (!line) return null;
	return line.slice(line.lastIndexOf("Findings:") + "Findings:".length).trim() || null;
}

const WAITING_BLOCKED = " — blocked: ";
const WAITING_WHY = " — why you: ";
/** The hold's own proof: exit 0 means the hold is still real (src/core/waiting-check.ts). */
const WAITING_CHECK = " — still true if: ";

export interface WaitingParts {
	ask: string;
	blocked: string | null;
	why: string | null;
	/** The backticked command after `— still true if:`, or null. */
	check: string | null;
}

/** Split `WAITING on owner:` text. An old one-part line is ask only; a missing part is null. */
export function splitWaiting(line: string): WaitingParts {
	const marks: { at: number; kind: "blocked" | "why" | "check"; len: number }[] = [];
	const blockedAt = line.indexOf(WAITING_BLOCKED);
	const whyAt = line.indexOf(WAITING_WHY);
	const checkAt = line.indexOf(WAITING_CHECK);
	if (blockedAt >= 0) marks.push({ at: blockedAt, kind: "blocked", len: WAITING_BLOCKED.length });
	if (whyAt >= 0) marks.push({ at: whyAt, kind: "why", len: WAITING_WHY.length });
	if (checkAt >= 0) marks.push({ at: checkAt, kind: "check", len: WAITING_CHECK.length });
	marks.sort((a, b) => a.at - b.at);
	if (marks.length === 0) return { ask: line.trim(), blocked: null, why: null, check: null };
	let blocked: string | null = null;
	let why: string | null = null;
	let check: string | null = null;
	for (let i = 0; i < marks.length; i++) {
		const mark = marks[i]!;
		const end = i + 1 < marks.length ? marks[i + 1]!.at : line.length;
		const text = line.slice(mark.at + mark.len, end).trim();
		if (mark.kind === "blocked") blocked = text || null;
		else if (mark.kind === "why") why = text || null;
		else check = text.match(/`([^`]+)`/)?.[1]?.trim() || null;
	}
	return { ask: line.slice(0, marks[0]!.at).trim(), blocked, why, check };
}

export type TrimProgressOptions = {
	verdict?: { verdict: "PASS" | "FAIL"; finding: string };
	open?: boolean;
};

function entryBlockAt(lines: string[], start: number): string {
	const block = [lines[start]!];
	for (let i = start + 1; i < lines.length; i++) {
		const cont = lines[i];
		if (cont === undefined || !/^[ \t]/.test(cont)) break;
		block.push(cont);
	}
	return block.join("\n");
}

/** Keep the first `keep` entries (the file lists them newest first) and move the rest. Pure. */
export function trimProgressBody(body: string, keep: number, pointer: string, opts?: TrimProgressOptions): ProgressTrim | undefined {
	const lines = body.split("\n").filter(l => !l.startsWith(POINTER_PREFIX));
	const starts = lines.flatMap((l, i) => (l.startsWith('- ') && !MAIN_ONLY_LINE.test(l) ? [i] : []));
	if (starts.length <= keep) return undefined;

	const isOpen = opts?.open ?? /^Status:\s*open\s*$/m.test(body);
	const pinnedIndices = new Set<number>();
	if (isOpen) {
		if (opts?.verdict) {
			for (let idx = 0; idx < starts.length; idx++) {
				const s = starts[idx]!;
				const m = PLAN_REVIEW_LINE.exec(lines[s]!);
				if (m && m[1] === opts.verdict.verdict && (findingsValue(entryBlockAt(lines, s)) ?? "") === opts.verdict.finding) {
					if (idx >= keep) pinnedIndices.add(idx);
					break;
				}
			}
		}
		for (let idx = 0; idx < starts.length; idx++) {
			if (DATED_MAIN_LINE.test(lines[starts[idx]!]!)) {
				if (idx >= keep) pinnedIndices.add(idx);
				break;
			}
		}
	}

	const movedCount = starts.length - keep - pinnedIndices.size;
	if (movedCount <= 0) return undefined;

	const cut = starts[keep]!;
	let lastNonEmpty = lines.length - 1;
	while (lastNonEmpty >= cut && lines[lastNonEmpty] === "") lastNonEmpty--;
	const pinned: string[] = [];
	const moved: string[] = [];
	let entryIdx = keep;
	let inPinnedEntry = false;
	for (let i = cut; i <= lastNonEmpty; i++) {
		const l = lines[i]!;
		if (MAIN_ONLY_LINE.test(l)) {
			inPinnedEntry = false;
			pinned.push(l);
		} else if (entryIdx < starts.length && i === starts[entryIdx]) {
			inPinnedEntry = pinnedIndices.has(entryIdx);
			entryIdx++;
			(inPinnedEntry ? pinned : moved).push(l);
		} else {
			(inPinnedEntry ? pinned : moved).push(l);
		}
	}
	let end = moved.length;
	while (end > 0 && moved[end - 1] === "") end--;
	return {
		body: [...lines.slice(0, cut), ...pinned, pointer, ...lines.slice(lastNonEmpty + 1)].join("\n"),
		moved: moved.slice(0, end).join("\n"),
		count: movedCount,
	};
}

function readRecordedPlanVerdict(planFile: string, paths?: Pick<QueuePaths, "queue_state">): { verdict: "PASS" | "FAIL"; finding: string } | undefined {
	if (!paths) return undefined;
	try {
		const raw = JSON.parse(readFileSync(path.join(paths.queue_state, "plan-reviews.json"), "utf8")) as {
			reviews?: Record<string, { verdict?: "PASS" | "FAIL"; finding?: string }>;
		};
		const rec = raw.reviews?.[planFile];
		if (rec && (rec.verdict === "PASS" || rec.verdict === "FAIL")) {
			return { verdict: rec.verdict, finding: rec.finding ?? "" };
		}
	} catch {}
	return undefined;
}

/** Trim the `## Progress` body of a plan file in place and append the moved entries to its archive (newest batch on top). */
export function trimPlanProgress(planFile: string, keep: number, paths?: Pick<QueuePaths, "queue_state">): { count: number; archive: string; before: string; after: string } | undefined {
	const text = readFileSync(planFile, "utf8");
	const head = /^## Progress[^\n]*\n/m.exec(text);
	if (!head) return undefined;
	const start = head.index + head[0].length;
	const next = text.slice(start).search(/^## /m);
	const end = next === -1 ? text.length : start + next;
	const before = text.slice(start, end);
	const archiveName = `${path.basename(planFile, ".md")}-progress.md`;
	const res = trimProgressBody(before, keep, `- Older Progress entries: archive/${archiveName}`, {
		verdict: readRecordedPlanVerdict(planFile, paths),
		open: statusOf(text) === "open",
	});
	if (!res) return undefined;
	const dir = path.join(path.dirname(planFile), "archive");
	const archive = path.join(dir, archiveName);
	const older = (existsSync(archive) ? readFileSync(archive, "utf8") : "").replace(/^# Progress archive:[^\n]*\n?/, "").trim();
	mkdirSync(dir, { recursive: true });
	writeFileSync(archive, `# Progress archive: ${path.basename(planFile)}\n\n${res.moved.trim()}\n${older ? `\n${older}\n` : ""}`);
	writeFileSync(planFile, text.slice(0, start) + res.body + text.slice(end));
	return { count: res.count, archive, before, after: res.body };
}

/** Number of ticked phase lines ("- [x]") in a plan. */
export function doneCount(text: string): number {
	return (text.match(/^\s*[-*] \[x\]/gm) ?? []).length;
}

export function statusOf(text: string): Plan["status"] {
	const m = progressBody(text).match(/^Status:\s*(\S+)\s*$/m);
	const st = m?.[1];
	if (st === "open" || st === "complete" || st === "cancelled") return st;
	return null;
}

function executable(p: string): boolean {
	try {
		accessSync(p, constants.X_OK);
		return statSync(p).isFile();
	} catch {
		return false;
	}
}

export function headerField(text: string, name: string): string | null {
	const m = text.split(/^## /m)[0]?.match(new RegExp(`^${name}:\\s*(.+?)\\s*$`, "m"));
	const v = m?.[1];
	return v ? v.replace(/`/g, "").trim() || null : null;
}

/**
 * P1 (plan 20261028_1600): every new thing a plan adds carries a reuse line with a checked
 * `path:line` citation that exists relative to the plan's repo. Applies to every plan (P5
 * removed the cutover); an empty `review.agents` list turns the gate off (P5c).
 *
 * P2 (plan 20261122_1828_reuse_map): text only. When a map or none line is present the section
 * follows the map rule instead: those lines skip the plain `checked:` rule, every `new:` citation
 * carries a quoted line, the map's matched files are cited on >= N distinct lines, a none line
 * searches >= 3 and at most MAX_TERMS distinct terms. Quote equality and the graphify re-run live
 * in plan-edit's reuseMapWriteProblems — this function stays on the hot path, so it never reads
 * a graph or runs graphify.
 */
function reuseProblems(roots: string[], file: string, secs: Map<string, string>, reviewAgents: string[]): string[] {
	if (!reviewAgents.length) return [];
	const lines = items(secs.get("reuse") ?? "");
	if (!lines.length)
		return [`missing or empty "## Reuse" section (one line per new thing: - new: <thing> — checked: <path>:<line> — reuse: <how, or why not>; "- new: none — ..." when nothing is new)`];
	const map = lines.map(parseMapLine).find((m) => m !== null) ?? null;
	const none = lines.map(parseNoneLine).find((n) => n !== null) ?? null;
	if (!map && !none) {
		const probs: string[] = [];
		for (const line of lines) {
			const m = /checked:\s*`?([^`\s—]+):(\d+)(?:-\d+)?`?/.exec(line);
			if (!m) probs.push(`reuse line without "checked: <path>:<line>": ${line.slice(0, 80)}`);
			else if (!roots.some((root) => existsSync(path.resolve(root, m[1]!)))) probs.push(`reuse citation does not exist: ${m[1]}`);
		}
		return probs;
	}
	return mapGateProblems(roots, lines, map, none);
}

/** Text half of the map gate (plan 20261122_1828_reuse_map P2a): shapes only, never a graphify run. */
function mapGateProblems(roots: string[], lines: string[], map: ParsedMapLine | null, none: ParsedNoneLine | null): string[] {
	const probs: string[] = [];
	if (map && none) probs.push("either a - map: line or a none-to-reuse line under ## Reuse, not both");
	for (const line of lines) {
		if (isMapOrNoneLine(line) || !/map:|none to reuse/.test(line)) continue;
		probs.push(`a "- map:" or "none to reuse" line that does not parse — rerun \`neurastream reuse map\`: ${line.slice(0, 80)}`);
	}
	if (map && map.terms.length > MAX_TERMS)
		probs.push(`${map.terms.length} terms on the map line (at most ${MAX_TERMS} — each term is one graphify query)`);
	if (none) {
		if (none.terms.length < NONE_TERMS_MIN)
			probs.push(`the none line searches ${none.terms.length} terms (search at least ${NONE_TERMS_MIN} distinct terms: - new: none to reuse — searched: "t1", "t2", "t3")`);
		if (none.terms.length > MAX_TERMS)
			probs.push(`${none.terms.length} terms on the none line (at most ${MAX_TERMS} — each term is one graphify query)`);
	}
	const matched = map ? new Set(map.files.map(normRel)) : null;
	const cited = new Set<string>();
	for (const line of lines) {
		if (isMapOrNoneLine(line) || !line.includes("new:")) continue;
		if (hasBareChecked(line)) {
			probs.push(`reuse citation without a quoted line ("checked: <path>:<n> \\"the file's text at that line\\""): ${line.slice(0, 80)}`);
			continue;
		}
		for (const c of citedQuotes(line)) {
			if (!roots.some((root) => existsSync(path.resolve(root, c.file)))) probs.push(`reuse citation does not exist: ${c.file}`);
			if (matched) cited.add(normRel(c.file));
		}
	}
	if (matched && cited.size < map!.cite)
		probs.push(`${cited.size} of the map's ${map!.cite} matched files cited — cite ${map!.cite} of ${[...matched].join(", ")} as "checked: <path>:<n> \\"the file's text at that line\\""`);
	return probs;
}

/**
 * `localPaths` false is for text that came from a team server (P4): it names paths on its
 * author's machine, so nothing here may stat this machine's disk — no blocker executable()
 * check and no reuse existsSync. Its blockers are `[]`; every other field is parsed as usual.
 */
export function parsePlan(repo: string, file: string, text: string | null, blockersDir = "", reviewAgents: string[] = [], localPaths = true, agentDir?: string): Plan {
	const empty = { repo, file, text: "", status: null, blockers: [], doneCheck: null, worktree: null, branch: null, appliesTo: [], waiting: false, waitingLine: null, waitingAsk: null, waitingBlocked: null, waitingWhy: null, waitingCheck: null, waitsOn: [], priorityId: null, title: path.basename(file), goal: [], summary: null, phases: { done: 0, total: 0 }, started: false };
	if (text === null) return { ...empty, errors: ["plan file listed in the index does not exist"] };
	const errors: string[] = [];
	const secs = sections(text);
	const templateHint = agentDir ? `${agentDir}/queue/TEMPLATE.md` : "queue/TEMPLATE.md";
	for (const s of REQUIRED) {
		if (s === "progress" ? !secs.has(s) : !items(secs.get(s) ?? "").length)
			errors.push(`missing or empty "## ${s.replace(/^\w/, c => c.toUpperCase())}" section (template: ${templateHint})`);
	}
	const stamp = /^(\d{8}_\d{4})/.exec(path.basename(file))?.[1] ?? "";
	if (stamp >= READ_CUTOVER && !items(secs.get("code read by main") ?? "").length)
		errors.push(`missing or empty "## Code read by Main" section (plans stamped ${READ_CUTOVER} or later list each file they cite)`);
	// Citations resolve under the repo or the plan's `Worktree:` (a bare repo has no files on disk).
	const worktree = headerField(text, "Worktree");
	const roots = worktree && path.isAbsolute(worktree) ? [repo, worktree] : [repo];
	for (const problem of localPaths ? reuseProblems(roots, file, secs, reviewAgents) : []) errors.push(problem);
	const known = new Set([...REQUIRED, "applies to", "background", "code read by main", "reuse"]);
	for (const s of secs.keys()) if (!known.has(s)) errors.push(`unknown section "## ${s}" (allowed: ${[...known].join(", ")})`);
	const status = statusOf(text);
	if (!status) errors.push('"## Progress" must start with a line "Status: open", "Status: complete" or "Status: cancelled"');
	if (status === "cancelled" && !/^Cancelled by owner:\s*\S.{5,}/m.test(progressBody(text)))
		errors.push('a cancelled plan needs a Progress line: Cancelled by owner: <date> "<the owner\'s words>"');
	const blockers: Blocker[] = [];
	for (const line of localPaths ? items(secs.get("blockers") ?? "") : []) {
		const [ref = "", ...args] = line.replace(/`/g, "").split(/\s+/);
		const script = ref.includes("/") ? path.resolve(path.dirname(file), expandHome(ref)) : path.join(blockersDir, ref);
		if (!executable(script)) errors.push(`blocker "${ref}": ${script} missing or not executable`);
		blockers.push({ script, args });
	}
	const phaseLines = items(secs.get("phases") ?? "").filter(l => /^\[[ xX]\]/.test(l));
	if (secs.has("phases") && !phaseLines.length) errors.push('"## Phases" needs checkbox lines: "- [ ] P1 <what> — verify: `<command>`"');
	for (const p of phaseLines) if (!/verify:\s*`[^`]+`/.test(p)) errors.push(`phase without "verify: \`<command>\`": ${p.slice(0, 60)}`);
	const phases = { total: phaseLines.length, done: phaseLines.filter(l => /^\[[xX]\]/.test(l)).length };
	const started = phases.done > 0 || progressBody(text).split("\n").some(l => l.startsWith('- ') && !l.startsWith(POINTER_PREFIX) && !MAIN_ONLY_LINE.test(l));
	const dc = (secs.get("done check") ?? "").match(/```[a-z]*\n([\s\S]*?)```|`([^`\n]+)`/);
	const doneCheck = dc ? (dc[1] ?? dc[2] ?? "").trim() : null;
	if (secs.has("done check") && !doneCheck) errors.push('"## Done check" needs one command in backticks (exit 0 = done)');
	const bg = (secs.get("background") ?? "").split("\n").filter(l => l.trim()).length;
	if (bg > BACKGROUND_MAX_LINES) errors.push(`"## Background" has ${bg} lines (max ${BACKGROUND_MAX_LINES}); link a separate file for long context`);
	const queue = headerField(text, "Queue");
	if (queue !== null && queue !== "team" && queue !== "personal")
		errors.push(`Queue: header must be "team" or "personal" (got "${queue}"; absent means personal)`);
	const wt = headerField(text, "Worktree");
	const waitingLine = text.match(/^WAITING on owner:[ \t]*(.*)$/m)?.[1] ?? null;
	const waitingParts = waitingLine === null ? { ask: null, blocked: null, why: null, check: null } : splitWaiting(waitingLine);
	return {
		repo,
		file,
		text,
		status,
		blockers,
		doneCheck,
		worktree: wt && wt !== "-" ? path.resolve(expandHome(wt)) : null,
		branch: headerField(text, "Branch")?.replace(/^-$/, "") || null,
		appliesTo: items(secs.get("applies to") ?? "").map(p => path.resolve(repo, expandHome(p.replace(/`/g, "")))),
		waiting: /^WAITING on owner:/m.test(text),
		waitingLine,
		waitingAsk: waitingParts.ask,
		waitingBlocked: waitingParts.blocked,
		waitingWhy: waitingParts.why,
		waitingCheck: waitingParts.check,
		// A note may follow the plan path ("Waits on: /x.md (owner said ...)"); the path alone is the target.
		waitsOn: [...text.matchAll(/^[ \t]*(?:[-*][ \t]+)?Waits on:[ \t]*(.+)$/gm)].map(m => m[1]!.trim().match(/^\S+\.md(?=\s|$)/)?.[0] ?? m[1]!.trim()),
		priorityId: text.match(/^PRIORITY-ID:\s*`?([A-Z]{2}[0-9]{2})`?/m)?.[1] ?? null,
		title: text.match(/^# (.+)$/m)?.[1]?.trim() || path.basename(file),
		goal: items(secs.get("goal") ?? "").slice(0, 6),
		summary: headerField(text, "Summary"),
		phases,
		started,
		errors,
	};
}

/** A plan's repo: the main checkout holding the plan file; a linked worktree resolves to its main repo; without git, an archived plan reports the repo dir above docs/plans/archive/<YYYYMM>, never the month folder. */
export function planRepo(file: string): string {
	const root = repoRoot(file);
	if (root) return root;
	const dir = path.dirname(file);
	const m = /^(.*\/)docs\/plans\/archive\/\d{6}$/.exec(dir);
	return m?.[1] ? m[1].replace(/\/$/, "") : dir;
}

export function readPlans(files: string[], blockersDir = "", reviewAgents: string[] = [], agentDir?: string): Plan[] {
	return files.map(file => {
		let text: string | null = null;
		try {
			text = readFileSync(file, "utf8");
		} catch {}
		return parsePlan(planRepo(file), file, text, blockersDir, reviewAgents, true, agentDir);
	});
}

export function activePlans(paths: Pick<QueuePaths, "queue_index" | "blockers" | "agent_dir">, reviewAgents: string[] = []): Plan[] {
	return readPlans(readIndex(paths.queue_index), paths.blockers, reviewAgents, paths.agent_dir);
}

/** Owner holds: one line per plan with a WAITING on owner line. The only real holds; the summary, the rollover context and the handoff all read them here. */
export function ownerHolds(paths: Pick<QueuePaths, "queue_index" | "blockers" | "agent_dir">): string[] {
	return activePlans(paths)
		.filter(p => p.waiting)
		.map(p => `${p.file}: WAITING on owner: ${p.waitingLine ?? ""}`);
}

export function gitTop(p: string): { top: string; repo: string } | null {
	let dir = path.resolve(p);
	for (;;) {
		const git = path.join(dir, ".git");
		let st: ReturnType<typeof statSync> | null = null;
		try {
			st = statSync(git);
		} catch {}
		if (st?.isDirectory()) return { top: dir, repo: dir };
		if (st?.isFile()) {
			const m = readFileSync(git, "utf8").match(/^gitdir:\s*(.+)$/m);
			const gd = m ? path.resolve(dir, (m[1] ?? "").trim()) : "";
			const w = gd.match(/^(.*)\/\.git\/worktrees\/[^/]+$/);
			return { top: dir, repo: w?.[1] ?? dir };
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

export function repoRoot(p: string): string | null {
	return gitTop(p)?.repo ?? null;
}

// Symlinks resolved on the longest existing prefix (macOS: /tmp → /private/tmp); a path not yet
// written keeps its tail. A helper's cwd comes back resolved, the plan's paths as written.
export function realish(p: string): string {
	const abs = path.resolve(p);
	try {
		return realpathSync(abs);
	} catch {}
	const up = path.dirname(abs);
	return up === abs ? abs : path.join(realish(up), path.basename(abs));
}

/** True when `p` is `root` or inside it, as written or with symlinks resolved. */
export function under(p: string, root: string): boolean {
	const lex = (a: string, r: string): boolean => a === r || a.startsWith(`${r}/`);
	return lex(p, root) || lex(realish(p), realish(root));
}

export function planCovers(plan: Plan, p: string, plans: Plan[] = []): boolean {
	// One plan = one worktree (0.2.0 one-index): a linked worktree that another open plan names
	// as its Worktree is that plan's ground, so this plan covers such a path only through its
	// own Worktree or ## Applies to — the repo-level fallback below must not claim every
	// worktree of the shared repo. Paths in the main checkout and in worktrees no open plan
	// names stay covered as before (safe default).
	const g = gitTop(p);
	if (g && plans.some(o => o !== plan && o.status === "open" && o.worktree && realish(o.worktree) === realish(g.top)))
		return plan.appliesTo.some(a => under(p, a)) || (!!plan.worktree && under(p, plan.worktree));
	const repo = repoRoot(p);
	return under(p, plan.repo) || plan.appliesTo.some(a => under(p, a)) || (!!plan.worktree && under(p, plan.worktree)) || (repo !== null && realish(repo) === realish(plan.repo));
}

export function planAt(p: string, plans: Plan[]): Plan | null {
	const clean = p.replace(/:[\d+\-,]*(:raw)?$|:raw(:[\d+\-,]+)?$/, "");
	const exact = plans.find(pl => pl.file === clean || pl.file === p);
	if (exact) return exact;
	const g = gitTop(clean);
	if (!g) return null;
	const rel = path.relative(g.top, clean);
	return plans.find(pl => pl.repo === g.repo && path.relative(pl.repo, pl.file) === rel) ?? null;
}

export function isOrchestrationPath(p: string, plans: Plan[], indexFile: string): boolean {
	if (p === indexFile) return true;
	if (planAt(p, plans)) return true;
	return plans.some(pl => pl.blockers.some(b => b.script === p));
}

const SHELL_TOOLS = new Set(["bash", "eval"]);
// A shell command is a list of segments; each `cd` segment moves the directory for the ones after it.
// `$(`, backticks, `<(`/`>(` and a lone `&` also start a segment; `2>&1`, `&>` and `>&` do not.
export const SHELL_SEGMENT = /&&|\|\||[;|\n]|\$\(|`|<\(|>\(|(?<![<>])&(?![>&])/;
const CD_SEGMENT = /^\s*cd\s+(\S+)/;

/** The words of one shell segment, with the quotes and grouping parens at each end removed. */
export function shellWords(seg: string): string[] {
	return seg.trim().split(/\s+/).map(w => w.replace(/^["'(]+|["')]+$/g, "")).filter(Boolean);
}
/** A word the shell expands at run time, so the file it names is not in the text. */
export function dynamicWord(w: string): boolean {
	return /[$`*?[{]|<\(|>\(/.test(w);
}

/** The directory a shell command leaves in effect: `base`, moved by each `cd` segment in order. */
export function shellCwd(command: string, base: string): string {
	let dir = base;
	for (const seg of command.split(SHELL_SEGMENT)) {
		const cd = CD_SEGMENT.exec(seg);
		if (cd) dir = path.resolve(dir, expandHome(cd[1] ?? ""));
	}
	return dir;
}
// Only a tool call's path arguments — the paths it names as targets, not its prose fields.
export function pathArgs(input: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of ["path", "file", "file_path"]) if (typeof input[key] === "string") out[key] = input[key];
	return out;
}

export function touchedPaths(toolName: string, input: Record<string, unknown>, cwd: string, home = currentHome()): string[] {
	const out = new Set<string>();
	const base = typeof input?.cwd === "string" ? path.resolve(cwd, expandHome(input.cwd, home)) : cwd;
	const add = (raw: string, from = base) => {
		const s = expandHome(raw.trim().replace(/:[\d+\-,]*(:raw)?$|:raw(:[\d+\-,]+)?$/, ""), home);
		if (!s || s.includes("://")) return;
		out.add(path.resolve(from, s));
	};
	for (const key of ["path", "file", "file_path"]) {
		const v = input?.[key];
		if (typeof v === "string") for (const part of v.split(";")) add(part.replace(/:[\d+\-,]*(:raw)?$|:raw(:[\d+\-,]+)?$/, ""));
	}
	const text = JSON.stringify(input ?? {});
	for (const m of text.matchAll(/(?:^|[\s"'=:([])((?:~|\/)[^\s"'`;|&)\]\\]+)/g)) {
		const tok = (m[1] ?? "").replace(/#[0-9A-Fa-f]{4}$/, "");
		if (tok.startsWith("~") || tok.split("/").length > 2) add(tok);
	}
	if (SHELL_TOOLS.has(toolName)) {
		out.add(base);
		let dir = base;
		// Mask quoted words before splitting: regex separators are data, not shell operators.
		const quotes: string[] = [];
		const command = String(input?.command ?? input?.code ?? "").replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, raw => {
			const value = raw[0] === "'" ? raw.slice(1, -1) : raw.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
			return `\0${quotes.push(value) - 1}\0`;
		});
		for (const seg of command.split(SHELL_SEGMENT)) {
			const words = seg.split(/[\s<>()'"`,=]+/).filter(Boolean).map(raw => ({
				quoted: raw.includes("\0"),
				value: raw.replace(/\0(\d+)\0/g, (_, n: string) => quotes[Number(n)] ?? ""),
			}));
			const commandIndex = words.findIndex(w => w.value !== "!");
			const grep = /^(?:grep|egrep|fgrep|rg)$/.test(path.basename(words[commandIndex]?.value ?? ""));
			let patternSeen = false;
			let operandOption = false;
			let patternOption = false;
			for (let i = 0; i < words.length; i++) {
				const { value: w, quoted } = words[i]!;
				let pattern = false;
				if (grep && i > commandIndex) {
					if (operandOption) operandOption = false;
					else if (patternOption) { pattern = true; patternOption = false; }
					else if (/^(?:-[A-Za-z]*e|--regexp)$/.test(w)) { patternSeen = true; patternOption = true; }
					else if (/^(?:-[A-Za-z]*[ef].+|--regexp.+|--file.+)$/.test(w)) patternSeen = true;
					else if (/^(?:-[A-Za-z]*f|--file|--glob|-g|--iglob|--include|--exclude|-A|-B|-C|--after-context|--before-context|--context)$/.test(w)) {
						if (/^(?:-[A-Za-z]*f|--file)$/.test(w)) patternSeen = true;
						operandOption = true;
					} else if (!w.startsWith("-") && !patternSeen) { pattern = true; patternSeen = true; }
				}
				if (quoted && pattern) continue;
				if (!w || w.startsWith("-") || w.includes("://") || !/[./]/.test(w) || /^\d+(\.\d+)*$/.test(w)) continue;
				add(w, dir);
			}
			if (words[0]?.value === "cd" && words[1]) dir = path.resolve(dir, expandHome(words[1].value, home));
		}
	}
	return [...out];
}

export const MUTATING =
	/(\brm\b|\bmv\b|\bcp\b|\bmkdir\b|\brmdir\b|\bcurl\b|\bwget\b|\btouch\b|\btruncate\b|\bchmod\b|\bln\b|\bsed\s+(-\w*\s+)*-i|\bperl\s+(-\w*\s+)*-[a-z]*i|\btee\b|(^|[^0-9&>=-])>{1,2}\s*[^\s&>]|\bgit\s+(rm|mv|checkout|restore|apply|am|stash|reset|clean)\b|\bpatch\b|\binstall\b|\bdd\b|\bsd\b|writeFile|appendFile|Bun\.write|unlink|rmSync|renameSync|cpSync|copyFileSync|linkSync|symlinkSync|mkdtempSync|mkdirSync|rmdirSync|\.write_text\(|\.write_bytes\(|\bopen\([^)]*,\s*["'][wax]b?\+?["']|shutil\.|os\.(remove|rename|replace|unlink|chmod)|\.writelines\()/;

export function withoutQuotedRedirects(code: string): string {
	return code.replace(/'[^']*'/g, m => m.replace(/>/g, " ")).replace(/"(?:[^"\\]|\\.)*"/g, m => m.replace(/>/g, " "));
}

// P8: package-manager and cutover commands change the running guard package.
// Their write target is the protected root they touch, so the ordinary
// protected-path check refuses them without the owner's unlock. Matched per
// shell segment, with leading KEY=VALUE assignments stripped; the cutover
// scripts stay free when the same segment pins HOME to /tmp (how every sandbox
// test and the P9 session test run them). Harness-owned command shapes are NOT
// matched here: the adapter registers them through registerPackageOpTarget,
// because core never names a harness.
function isNeurastreamSpec(t: string): boolean {
	const base = t.replace(/^["']|["']$/g, "").replace(/^\.?\//, "").replace(/^.*\//, "");
	return base === "neurastream" || base.startsWith("neurastream@") || /^neurastream-[^/]*\.tgz$/.test(base);
}

// Adapter-registered matcher for harness package operations (plugin install,
// link, ...). Returns the protected root the command writes, or null.
export type PackageOpMatcher = (code: string) => string | null;
export let packageOpMatcher: PackageOpMatcher | null = null;

export function registerPackageOpTarget(fn: PackageOpMatcher): void {
	packageOpMatcher = fn;
}

function packageOpTarget(code: string, paths?: Pick<QueuePaths, "agent_dir">): string | null {
	for (const seg of code.split(SHELL_SEGMENT)) {
		const toks = seg.trim().split(/\s+/).filter(Boolean);
		let i = 0;
		while (i < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i] ?? "")) i++;
		const cmd = (toks[i] ?? "").replace(/^["']|["']$/g, "").replace(/^.*\//, "");
		const rest = toks.slice(i + 1).map(t => t.replace(/^["']+|["']+$/g, ""));
		const sub = rest[0] ?? "";
		const hasGlobal = rest.some(t => t === "-g" || t === "--global");
		const names = rest.slice(1).filter(t => !t.startsWith("-"));
		if (cmd === "bun" && ["add", "install", "remove", "rm", "update", "link", "unlink"].includes(sub) && hasGlobal) {
			if (!names.length || names.some(isNeurastreamSpec)) return `${bunGlobalRoot()}/install/global/node_modules/neurastream`;
			continue;
		}
		if (cmd === "npm" && ["install", "i", "uninstall", "update", "link"].includes(sub) && hasGlobal) {
			if (!names.length || names.some(isNeurastreamSpec)) return `${bunGlobalRoot()}/install/global/node_modules/neurastream`;
			continue;
		}
		if (cmd === "neurastream" && sub === "adapter" && ["install", "uninstall"].includes(rest[1] ?? ""))
			return `${bunGlobalRoot()}/install/global/node_modules/neurastream`;
		if ((cmd === "bash" || cmd === "sh") && rest.some(t => {
			const base = t.replace(/^.*\//, "");
			return base === "cutover.sh" || base === "rollback.sh";
		})) {
			const envHome = toks.slice(0, i).find(t => t.startsWith("HOME="));
			if (envHome && envHome.slice("HOME=".length).replace(/^["']|["']$/g, "").startsWith("/tmp/")) continue;
			return `${paths?.agent_dir ?? `${currentHome()}/.config/neurastream`}/extensions/`;
		}
	}
	return packageOpMatcher?.(code) ?? null;
}

// Heredoc bodies are data, not commands: a `<<WORD` body (up to a line that is
// exactly WORD; leading tabs are ignored for `<<-`) is dropped from the text the
// redirect and command-word scans read. The line that opens the heredoc stays,
// so its own redirects (`cat <<EOF > out.txt`) still count. An unterminated
// heredoc is kept as command text: failing open would hide real writes.
const HEREDOC_START = /(?<!<)<<(-?)\s*\\?(["']?)([A-Za-z_][A-Za-z0-9_]*)\2/g;
function withoutHeredocBodies(code: string): string {
	const lines = code.split("\n");
	const keep: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		keep.push(line);
		for (const m of line.matchAll(HEREDOC_START)) {
			const word = m[3] ?? "";
			const dash = m[1] === "-";
			const end = lines.findIndex((l, j) => j > i && (dash ? l.replace(/^\t+/, "") : l) === word);
			if (end > i) i = end;
		}
	}
	return keep.join("\n");
}

// `neurastream agents allow|deny` and `neurastream init --allow` edit the subagent allow-list,
// a protected guard file, so they count as writes to it (also when run as `bun .../src/cli/main.ts`).
function subagentsOpWrites(code: string): boolean {
	for (const seg of code.split(SHELL_SEGMENT)) {
		const toks = seg.trim().split(/\s+/).filter(Boolean);
		let i = 0;
		while (i < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i] ?? "")) i++;
		const cmd = (toks[i] ?? "").replace(/^["']|["']$/g, "").replace(/^.*\//, "");
		const rest = toks.slice(i + 1).map(t => t.replace(/^["']+|["']+$/g, ""));
		const off = cmd === "neurastream" ? 0 : cmd === "bun" && (rest[0] ?? "").endsWith("src/cli/main.ts") ? 1 : -1;
		if (off < 0) continue;
		const sub = rest[off] ?? "";
		if (sub === "agents" && ["allow", "deny"].includes(rest[off + 1] ?? "")) return true;
		if (sub === "init" && rest.some(t => t === "--allow" || t.startsWith("--allow="))) return true;
	}
	return false;
}

export function shellWriteTargets(toolName: string, input: Record<string, unknown>, cwd: string, paths?: Pick<QueuePaths, "agent_dir" | "subagents">, dynamic?: string[], home = currentHome()): string[] {
	const out = new Set<string>();
	const add = (raw: string, from: string) => {
		const typed = String(raw).trim().replace(/^["']|["']$/g, "");
		if (dynamic && dynamicWord(typed)) dynamic.push(typed);
		const s = expandHome(typed, home);
		if (!s || s.includes("://") || s.startsWith("$") || s === "/dev/null" || s.startsWith("/dev/")) return;
		out.add(path.resolve(from, s));
	};
	if (!SHELL_TOOLS.has(toolName)) return [];
	const code = String(input?.command ?? input?.code ?? "");
	// A package/plugin/cutover command is a write even though none of the
	// generic mutating heuristics fire on its text.
	const pkgOp = packageOpTarget(code, paths);
	const subOp = subagentsOpWrites(code);
	if (!MUTATING.test(withoutQuotedRedirects(code)) && !pkgOp && !subOp) return [];
	let dir = typeof input?.cwd === "string" ? path.resolve(cwd, expandHome(input.cwd, home)) : cwd;
	for (const seg of withoutHeredocBodies(code).split(SHELL_SEGMENT)) {
		const s = seg.trim();
		const cd = s.match(/^cd\s+(\S+)/);
		if (cd) {
			dir = path.resolve(dir, expandHome((cd[1] ?? "").replace(/^["']|["']$/g, ""), home));
			continue;
		}
		const noQuotedRedirect = withoutQuotedRedirects(s);
		for (const m of noQuotedRedirect.matchAll(/(?:^|[^0-9&>=-])>{1,2}\s*([^\s&|;)<>]+)/g)) {
			// A target with no letter, digit, `.` or `/` (`>,`) is prose, not a file.
			const target = (m[1] ?? "").replace(/^["']|["']$/g, "");
			if (/[\p{L}\p{N}./]/u.test(target)) add(target, dir);
		}
		const words = s.split(/\s+/).filter(Boolean);
		const cmd = words[0]?.replace(/^.*\//, "") ?? "";
		const args = words.slice(1).filter(w => !w.startsWith("-"));
		for (const w of words) if (w.startsWith("of=")) add(w.slice(3), dir);
		const outFlag = cmd === "curl" ? /^-[A-Za-z]*o$/ : cmd === "wget" ? /^-[A-Za-z]*O$/ : undefined;
		if (outFlag) for (let i = 0; i < words.length; i++) {
			const w = words[i]!;
			if (w === "--output" || w === "--output-document" || outFlag.test(w)) add(words[i + 1] ?? "", dir);
			else if (w.startsWith("--output=") || w.startsWith("--output-document=")) add(w.slice(w.indexOf("=") + 1), dir);
		}
		if (["rm", "mv", "touch", "truncate", "chmod", "tee", "unlink", "rmdir", "mkdir"].includes(cmd))
			for (const a of cmd === "chmod" ? args.slice(1) : args) add(a, dir);
		if (["cp", "install", "ln"].includes(cmd) && args.length) add(args[args.length - 1] ?? "", dir);
		if ((cmd === "sed" && /\s-[a-zA-Z]*i/.test(s)) || (cmd === "perl" && /\s-[a-z]*i/.test(s)))
			for (const a of args.slice(1)) add(a, dir);
		if (cmd === "sd") for (const a of args.slice(2)) add(a, dir);
		const g = s.match(/^git\s+(?:-C\s+(\S+)\s+)?(rm|mv|checkout|restore|apply|am|stash|reset|clean)\b/);
		if (g && !(g[2] === "checkout" && /\s-b\s/.test(s)) && !(g[2] === "reset" && !/--hard/.test(s)))
			add(g[1] ?? ".", dir);
	}
	for (const re of [
		/\bopen\(\s*(["'][^"']+["'])\s*,\s*["'][wax]b?\+?["']/g,
		/\bPath\(\s*(["'][^"']+["'])\s*\)\.(?:write_text|write_bytes|unlink|rename|touch|mkdir)\(/g,
		/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|Bun\.write|rmSync|unlinkSync)\(\s*(["'`][^"'`]+["'`])/g,
		/\bos\.(?:remove|unlink|rename|replace)\(\s*(["'][^"']+["'])/g,
		/\bshutil\.\w+\(\s*["'][^"']+["']\s*,\s*(["'][^"']+["'])/g,
	])
		for (const m of code.matchAll(re)) add((m[1] ?? "").replace(/`/g, ""), dir);
	if (pkgOp) out.add(pkgOp);
	if (subOp) out.add(paths?.subagents ?? `${currentHome()}/.config/neurastream/notes/subagents.md`);
	return [...out];
}

export const UNLOCK_MINUTES = 30;
// P8 (2026-10-21): after the npm cutover the running guards load from the
// installed package, so the package itself is guard surface. The package root
// is only claimed when this file really is part of a published neurastream
// package (package.json name check): the pre-cutover standalone copy under
// <agent>/queue/ has no package.json above it and must not protect the home.
function packageManifest(): { root: string; bins: string[] } | null {
	try {
		const root = realpathSync(path.resolve(path.dirname(import.meta.path), "..", "..", ".."));
		const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { name?: string; bin?: Record<string, string> };
		if (pkg.name !== "neurastream") return null;
		return { root, bins: Object.keys(pkg.bin ?? {}) };
	} catch {
		return null;
	}
}

function bunGlobalRoot(): string {
	return process.env.BUN_INSTALL ? path.resolve(expandHome(process.env.BUN_INSTALL)) : `${currentHome()}/.bun`;
}

/** The guard code surface: the files and dirs whose change a refused tool call is undone for (plan 20261212_0634 P1). Split out of protectedPaths so the snapshot engine can name it. */
export function guardCodePaths(paths: QueuePaths): string[] {
	const agent = paths.agent_dir;
	const home = currentHome();
	return [
		`${agent}/extensions/`,
		`${agent}/queue/`,
		`${agent}/blockers/`,
		`${paths.blockers.replace(/\/$/, "")}/`,
		`${agent}/agents/`,
		`${agent}/AGENTS.md`,
		`${agent}/CANCELLED.md`,
		paths.cancelled,
		`${agent}/notes/subagents.md`,
		paths.subagents,
		`${path.dirname(agent)}/git-no-verify-guard.mjs`,
		`${home}/.local/bin/queue-check`,
		`${home}/.local/bin/queue-close`,
		`${home}/.local/bin/queue-cancel`,
		`${home}/.local/bin/agent-ledger`,
		`${home}/.local/bin/brief-lint`,
		`${home}/.local/bin/main-start`,
		`${home}/.local/bin/git`,
		`${home}/.local/bin/git-secret-gate`,
	];
}

export function protectedPaths(paths: QueuePaths): string[] {
	const agent = paths.agent_dir;
	const home = currentHome();
	const out = [
		...guardCodePaths(paths),
		// The plan index (plan 20261031_0911 P2): append-only and 0444 on disk. Agents add or
		// reorder through `neurastream queue add` / `queue move`; only the owner writes directly.
		paths.queue_index,
		`${paths.queue_state.replace(/\/$/, "")}/`,
		`${agent}/config.yml`,
		// The user's neurastream config file, even when agent_dir points elsewhere: an agent that
		// could rewrite it could point notify at its own webhook.
		`${home}/.config/neurastream/config.yml`,
		// The planner mode guard baseline beside that file (plan 20261102_1515 P2 d): the
		// owner-only anchor of the mode facts. A write that could plant or edit it would make the
		// writer's own dirt the truth, so no tool may touch it.
		`${home}/.config/neurastream/guard-baseline`,
		`${agent}/.guard-unlock`,
		paths.unlock,
		`${home}/.config/git-secret-gate/`,
	];
	return [...out, ...packagePaths()];
}

/** The installed package surface: where `bun add -g neurastream` lands and its bins. shellWriteTargets points package operations here so they need the owner's unlock like any guard edit. The plugin dir is adapter surface: the installer lists it in the config's guards.protected (core never names a harness path). */
export function packagePaths(): string[] {
	const home = currentHome();
	const out = [`${bunGlobalRoot()}/install/global/node_modules/neurastream/`];
	const pkg = packageManifest();
	if (pkg) {
		out.push(`${pkg.root}/`);
		for (const name of pkg.bins) out.push(`${home}/.bun/bin/${name}`);
	}
	return out;
}

export function unlocked(paths: Pick<QueuePaths, "unlock">, unlockMinutes = UNLOCK_MINUTES): boolean {
	try {
		return Date.now() - statSync(paths.unlock).mtimeMs < unlockMinutes * 60_000;
	} catch {
		return false;
	}
}

export interface ChatUnlockResult {
	/** True when the text was a whole-message unlock/lock command that took effect. */
	applied: boolean;
	command?: "unlock" | "lock";
	/** For an unlock: the minutes the existing mtime window stays open (for the owner notice). */
	minutes?: number;
	/** For an unlock: epoch seconds when the guard window closes (mtime + unlock_minutes). */
	until?: number;
}

const CHAT_CMD = /^(unlock|lock)(?:\s+(\d+))?$/i;

/**
 * Owner unlock by chat (guards.chat_unlock): the whole trimmed message, case-insensitive —
 * "unlock" (open for guards.unlock_minutes), "unlock N" (open for exactly N minutes, N clamped
 * to 1..unlock_minutes) or "lock" (close again). Only the adapter and the owner page call this,
 * with text the owner really typed or tapped; a model, a tool result or a machine prompt must
 * never reach it. The file is written or removed from the extension process (or the ui server),
 * not through a tool call, so plan-guard does not see the write. Every applied unlock/lock is
 * logged to the plan-guard log with `word` naming the entry point ("chat" or "ui").
 */
export function chatUnlock(text: string, cfg: Config, source: string, word: "chat" | "ui" = "chat"): ChatUnlockResult {
	if (!cfg.guards.chat_unlock) return { applied: false };
	const m = CHAT_CMD.exec(text.trim());
	if (!m) return { applied: false };
	const minutes = cfg.guards.unlock_minutes;
	if ((m[1] ?? "").toLowerCase() === "lock") {
		rmSync(cfg.paths.unlock, { force: true });
		try {
			appendFileSync(cfg.paths.plan_guard_log, `${new Date().toISOString()} LOCK ${word} source=${source}\n`);
		} catch {}
		return { applied: true, command: "lock" };
	}
	const want = m[2] === undefined ? minutes : Number(m[2]);
	if (want < 1) return { applied: false }; // "unlock 0" is no unlock
	const n = Math.min(want, minutes);
	const file = cfg.paths.unlock;
	writeFileSync(file, "");
	// Backdate the mtime so the existing window (mtime + unlock_minutes) closes after exactly n minutes.
	const past = (Date.now() - (minutes - n) * 60_000) / 1000; // utimesSync takes seconds
	utimesSync(file, past, past);
	try {
		appendFileSync(cfg.paths.plan_guard_log, `${new Date().toISOString()} UNLOCK ${word} source=${source} minutes=${n}\n`);
	} catch {}
	return { applied: true, command: "unlock", minutes: n, until: Math.floor(past + minutes * 60) };
}

// P2b (plan 20261122_1828_reuse_map): the reuse map's own directory and the worktree registry are
// protected in any repo, the directory itself included (`rm -rf graphify-out`, `ln -s … graphify-out`).
const PROTECTED_SEGMENTS = [/(^|\/)graphify-out(\/|$)/, /(^|\/)\.git\/worktrees(\/|$)/];

export function protectedHit(targetPaths: string[], paths: QueuePaths): string | null {
	const guarded = protectedPaths(paths);
	for (const p of targetPaths) {
		if (PROTECTED_SEGMENTS.some((re) => re.test(p))) return p;
		for (const g of guarded) if (g.endsWith("/") ? p.startsWith(g) || `${p}/` === g : p === g) return p;
	}
	return null;
}

export function allowedAgents(file: string): Set<string> {
	let text = "";
	try {
		text = readFileSync(file, "utf8");
	} catch {}
	const body = sections(text).get("allowed") ?? "";
	return new Set([...body.matchAll(/^\s*[-*]\s+`([a-z0-9-]+)`/gm)].map(m => m[1] ?? ""));
}

// P4d (plan 20261028_1600): a review spawn runs under a review.agents entry that Main may spawn
// (## Allowed of the subagents file). When Allowed names agents and none of them is a review.agents
// entry, every review spawn is refused: a problem. An empty review.agents list turns both review
// gates off (P5c, I-20261030-5), so it is valid whatever Allowed holds. When Allowed is empty (a
// fresh install), no subagent can spawn at all yet, so there is no review spawn to refuse. An
// entry not allowed is a warning.
export function reviewAgentsProblem(cfg: Config, allowed: Set<string>): { problem: string | null; warnings: string[] } {
	const agents = cfg.review.agents;
	const warnings = agents
		.filter(a => !allowed.has(a))
		.map(a => `review.agents lists "${a}", which is not in "## Allowed" of ${cfg.paths.subagents}; it cannot run a review spawn`);
	const problem = agents.length === 0 || allowed.size === 0 || agents.some(a => allowed.has(a))
		? null
		: `no review.agents entry is in "## Allowed" of ${cfg.paths.subagents}: set review.agents to an allowed agent in config.yml`;
	return { problem, warnings };
}

export const CANCELLED_REL = "docs/plans/CANCELLED.md";
export function cancelledFile(repo: string): string {
	return path.join(repo, CANCELLED_REL);
}
const STOP = new Set(
	"about after again also among another before being both could does done each every from have here into just like make many more most much must need never only other over same should some such than that their them then there these they this those through under until very want what when where which while will with within without would your yours plan plans goal owner main agent agents work file files".split(
		" ",
	),
);
function keyWords(text: string): string[] {
	const words = text.toLowerCase().match(/[a-z0-9][a-z0-9_.-]{3,}/g) ?? [];
	return [...new Set(words.map(w => w.replace(/[._-]+$/, "")).filter(w => w.length >= 4 && !STOP.has(w)))].toSorted();
}
export function planWords(text: string): string[] {
	const title = text.match(/^# (.+)$/m)?.[1] ?? "";
	return keyWords(`${title} ${items(sections(text).get("goal") ?? "").join(" ")}`);
}
export interface CancelledEntry {
	name: string;
	date: string;
	owner: string;
	words: string[];
	list: string;
}
function readList(file: string): CancelledEntry[] {
	let text = "";
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const out: CancelledEntry[] = [];
	for (const line of text.split("\n")) {
		const m = line.match(/^\s*[-*]\s+(\S+)\s*\|\s*([^|]*?)\s*\|\s*owner:\s*([^|]*?)\s*\|\s*words:\s*(.*)$/);
		if (m) out.push({ name: m[1] ?? "", date: m[2] ?? "", owner: m[3] ?? "", words: (m[4] ?? "").split(/\s+/).filter(Boolean), list: file });
	}
	return out;
}
export function readCancelled(repo: string): CancelledEntry[] {
	return readList(cancelledFile(repo));
}
export function readGlobalCancelled(paths: Pick<QueuePaths, "cancelled">): CancelledEntry[] {
	return readList(paths.cancelled);
}
export function banLine(what: string, owner: string, date: string): string {
	const words = keyWords(what);
	const name = `ban-${words.slice(0, 4).join("-") || "x"}-${sha(`${what}${date}`).slice(0, 4)}`;
	return `- ${name} | ${date} | owner: ${owner.replace(/[|\n]/g, "/")} — never: ${what.replace(/[|\n]/g, "/")} | words: ${words.join(" ")}`;
}
export function cancelledLine(file: string, text: string, date: string): string {
	const owner = (progressBody(text).match(/^Cancelled by owner:\s*(.+?)\s*$/m)?.[1] ?? "").replace(/\|/g, "/");
	return `- ${path.basename(file)} | ${date} | owner: ${owner} | words: ${planWords(text).join(" ")}`;
}
const FINISHED_HEADER = "# Finished plans (newest first; written by queue-close and queue-finished)\n";

/** Heading plus at most 4 body lines: Summary, Result, Plan path. */
export function finishedEntry(plan: Plan, archived: string, date: string): string {
	const summary = (plan.summary ?? plan.goal[0] ?? "").replace(/\s+/g, " ").trim();
	const result = lastProgressLine(plan.text);
	const body = [`Summary: ${summary}`, `Result: ${result}`, `Plan: ${path.resolve(archived)}`];
	return [`## ${date} · ${path.basename(plan.repo)} · ${plan.title}`, ...body].join("\n");
}

/** Identity of a finished entry: its heading title (the text after the second ` · ` of
 * `## <date> · <repo> · <title>`) plus the `Plan:` line's file basename. The repo name drops
 * out so a plan copied into separate clones with no shared .git still matches once per plan. */
export function finishedKey(entry: string): string {
	const lines = entry.split("\n");
	const title = (lines[0] ?? "").split(" · ").slice(2).join(" · ").trim();
	const plan = (lines.find(l => l.startsWith("Plan: ")) ?? "").slice("Plan: ".length);
	return `${title}\n${path.basename(plan)}`;
}

/** Inserts the entry above older ones. Returns false when the same plan (title + file name) is already listed. */
export function prependFinished(entry: string, file: string): boolean {
	let current = "";
	try {
		current = readFileSync(file, "utf8");
	} catch {}
	const key = finishedKey(entry);
	if (current.split(/^(?=## )/m).some(b => finishedKey(b) === key)) return false;
	mkdirSync(path.dirname(file), { recursive: true });
	const block = entry.endsWith("\n") ? entry : `${entry}\n`;
	if (!current.trim()) {
		writeFileSync(file, `${FINISHED_HEADER}\n${block}`);
		return true;
	}
	const at = current.search(/^## /m);
	const next = at < 0 ? `${current.replace(/\s*$/, "\n\n")}${block}` : `${current.slice(0, at)}${block}\n${current.slice(at)}`;
	writeFileSync(file, next);
	return true;
}
const slug = (name: string) => name.replace(/\.md$/, "").replace(/^\d{8}_\d{4}_/, "");
export function cancelledMatches(plan: Plan, paths: Pick<QueuePaths, "cancelled">): CancelledEntry[] {
	if (plan.status !== "open") return [];
	const mine = new Set(planWords(plan.text));
	const name = path.basename(plan.file);
	return [...readCancelled(plan.repo), ...readGlobalCancelled(paths)].filter(c => {
		const cleared = plan.text.split("\n").some(l => {
			const m = l.match(/^\s*(?:[-*]\s+)?False positive:\s*`?([^\s`]+)`?\s+[—:–-]+\s*(.+)$/);
			return m && m[1] === c.name && (m[2] ?? "").trim().length >= 15;
		});
		if (cleared || c.name === name) return false;
		if (!c.name.startsWith("ban-") && slug(c.name) === slug(name)) return true;
		const shared = c.words.filter(w => mine.has(w)).length;
		const need = Math.min(3, c.words.length);
		return need >= 2 && shared >= need && shared / Math.max(1, Math.min(c.words.length, mine.size)) >= 0.5;
	});
}
export function cancelledProblem(plan: Plan, c: CancelledEntry, paths: Pick<QueuePaths, "queue_index">): string {
	const what = c.name.startsWith("ban-")
		? `work the owner said NEVER to do: ${c.name} (${c.date}, owner: ${c.owner}; list ${c.list})`
		: `a plan the owner CANCELLED: ${c.name} (${c.date}, owner: ${c.owner}; archived under ${path.dirname(plan.file)}/archive/)`;
	return `resembles ${what}. Check it before going on. Same work: drop this plan (remove it from ${paths.queue_index}) and don't do it. Different work: add the line "False positive: ${c.name} — <why it differs>" to this plan.`;
}

export const CANCEL_WORDS =
	/\b(?:cancel(?:led|ed)?|abort|scrap|call (?:it|that|this) off|forget (?:it|about)|no longer (?:do|need|want)|skip (?:it|that|this|the)|(?:don'?t|do not|never|stop|quit|not to|not) (?:do|doing|start|starting|work(?:ing)? on|implement|implementing|build|building|touch|run|running|continue|continuing|bother|pursue|go ahead|proceed)|stop (?:it|that|this|the|working|now)|drop (?:it|that|this|the))\b/i;

export function cancelPending(paths: Pick<QueuePaths, "queue_state">): { at: string; words: string } | null {
	try {
		return JSON.parse(readFileSync(cancelPendingPath(paths), "utf8"));
	} catch {
		return null;
	}
}

export function closeLog(file: string, paths: Pick<QueuePaths, "queue_state">): string {
	return path.join(paths.queue_state, `close-${path.basename(file, ".md")}-${sha(file).slice(0, 6)}.log`);
}

export function lastCloseResult(file: string, paths: Pick<QueuePaths, "queue_state">): string | null {
	try {
		const lines = readFileSync(closeLog(file, paths), "utf8").split("\n").filter(l => /^queue-close: (REFUSED|CLOSED|AWAITING|already)/.test(l));
		return lines.at(-1) ?? null;
	} catch {
		return null;
	}
}

export function awaitingMerge(p: Plan, paths: Pick<QueuePaths, "queue_state">): boolean {
	return p.status === "complete" && (lastCloseResult(p.file, paths) ?? "").startsWith("queue-close: AWAITING merge");
}

/** P5 (plan 20261031_0911): the plan's last queue-close attempt did not close it — a refusal or still awaiting merge ("already running" is another close in flight, not a failure). */
export function lastCloseFailed(file: string, paths: Pick<QueuePaths, "queue_state">): boolean {
	const last = lastCloseResult(file, paths);
	return !!last && !last.startsWith("queue-close: CLOSED") && !last.startsWith("queue-close: already");
}

/** Resolved, unique open prerequisites and unresolved names for one ordered queue snapshot. */
export interface QueueDependencies {
	plans: Plan[];
	rank: Map<string, number>;
	waits: Map<string, number[]>;
	unresolved: Map<string, string[]>;
}

/** Build adjacency once from the snapshot; closed and absent targets never become blockers. */
export function queueDependencies(plans: Plan[]): QueueDependencies {
	const rank = new Map(plans.map((p, i) => [p.file, i + 1] as const));
	const waits = new Map<string, number[]>();
	const unresolved = new Map<string, string[]>();
	for (const p of plans) {
		if (p.status !== "open") continue;
		const edges: number[] = [];
		const names: string[] = [];
		for (const f of new Set(p.waitsOn)) {
			const at = rank.get(f);
			const target = at === undefined ? undefined : plans[at - 1];
			if (target?.status === "open") edges.push(at!);
			else if (!target || target.status === null) names.push(f);
		}
		waits.set(p.file, edges);
		if (names.length) unresolved.set(p.file, names);
	}
	return { plans, rank, waits, unresolved };
}

/** Preserve index-order refusals and report concrete self/multi-plan cycle paths. */
export function dependencyOrderProblems(plans: Plan[], dependencies = queueDependencies(plans)): string[] {
	const problems: string[] = [];
	const label = (at: number) => `#${at} ${plans[at - 1]!.title}`;
	for (const [file, edges] of dependencies.waits) {
		const at = dependencies.rank.get(file)!;
		for (const target of edges) {
			if (target <= at) continue;
			problems.push(`${label(at)} waits on ${label(target)}; it cannot sit above it — move #${target} up first or remove the "Waits on" line`);
		}
	}
	const visited = new Set<number>();
	const active = new Map<number, number>();
	const trail: number[] = [];
	const visit = (at: number): void => {
		const start = active.get(at);
		if (start !== undefined) {
			problems.push(`${label(at)} dependency cycle: ${[...trail.slice(start), at].map(label).join(" -> ")}; remove a "Waits on" edge to break the cycle`);
			return;
		}
		if (visited.has(at)) return;
		visited.add(at);
		active.set(at, trail.length);
		trail.push(at);
		for (const target of dependencies.waits.get(plans[at - 1]!.file) ?? []) visit(target);
		trail.pop();
		active.delete(at);
	};
	for (const file of dependencies.waits.keys()) visit(dependencies.rank.get(file)!);
	return problems;
}

export interface QueueProblem {
	where: string;
	problem: string;
}

export function queueProblems(paths: QueuePaths, reviewAgents: string[] = [], dependencies = queueDependencies(activePlans(paths, reviewAgents))): QueueProblem[] {
	const index = paths.queue_index;
	const probs: QueueProblem[] = [];
	if (!existsSync(index)) probs.push({ where: index, problem: "main index missing: create it (empty = no open work)" });
	const plans = dependencies.plans;
	const byWorktree = new Map<string, Plan[]>();
	for (const p of plans) {
		for (const e of p.errors) probs.push({ where: p.file, problem: e });
		if ((p.status === "complete" || p.status === "cancelled") && !awaitingMerge(p, paths)) {
			const last = lastCloseResult(p.file, paths);
			probs.push({ where: p.file, problem: `says ${p.status} but is still indexed; auto-close runs at every prompt, every 15 min and after a push${last ? ` (last: ${last.replace(/^queue-close: /, "")})` : ""}` });
		}
		// P5 (plan 20261031_0911): a landed open plan whose auto-close failed locks the queue — the
		// spawn gate and the stop gate refuse everything that does not name it until it closes.
		if (p.status === "open" && autoCloseCandidate(p) && lastCloseFailed(p.file, paths))
			probs.push({ where: p.file, problem: `landed but not closed: ${path.basename(p.file)} — ${(lastCloseResult(p.file, paths) ?? "").replace(/^queue-close: /, "")}` });
		// P5: a done check that rides `merge-base --is-ancestor` re-does the landing check the
		// closer already owns, squash-aware — and misses squashes.
		if (p.doneCheck?.includes("merge-base --is-ancestor"))
			probs.push({ where: p.file, problem: "done check runs git merge-base --is-ancestor — queue-close checks landing itself, squash-aware; drop it" });
		for (const c of cancelledMatches(p, paths)) probs.push({ where: p.file, problem: cancelledProblem(p, c, paths) });
		probs.push(...doneClaimProblems(p));
		// A plan file must live in a main checkout, never in a linked worktree.
		const g = gitTop(p.file);
		if (g && g.top !== g.repo)
			probs.push({ where: p.file, problem: `plan file lives in the linked worktree ${g.top}; move it to the main checkout ${g.repo}` });
		// One plan = one worktree: two open plans naming the same worktree is a splitting bug.
		if (p.status === "open" && p.worktree) byWorktree.set(p.worktree, [...(byWorktree.get(p.worktree) ?? []), p]);
	}
	for (const [wt, ps] of byWorktree)
		if (ps.length > 1)
			probs.push({ where: wt, problem: `${ps.length} open plans name this worktree (${ps.map(p => p.file).join(", ")}); one plan = one worktree` });
	// Order violations and cycles fail queue-check and appear in the summary.
	for (const m of dependencyOrderProblems(plans, dependencies)) {
		const i = Number(/^#(\d+) /.exec(m)?.[1] ?? 0);
		probs.push({ where: plans[i - 1]?.file ?? index, problem: m });
	}
	return probs;
}

/** Readiness metrics derived from one QueueDependencies snapshot (input for 5D scheduling). */
export interface QueueReadiness {
	/** 1-based ranks of open plans with no owner hold and no open prerequisites, in index order. */
	eligible: number[];
	/** Direct open dependents (1-based ranks in index order) per plan file. */
	dependents: Map<string, number[]>;
	/** Unique open downstream plan count per open plan file (shared descendants counted once). */
	downstream: Map<string, number>;
	/** Longest remaining open chain starting at each open plan file, in plan units (1 = leaf). */
	chain: Map<string, number>;
}

/** Derive eligibility, direct dependents, unique downstream counts, and longest remaining chains from one snapshot. */
export function queueReadiness(dependencies: QueueDependencies): QueueReadiness {
	const { plans, rank, waits } = dependencies;
	const eligible: number[] = [];
	const dependents = new Map<string, number[]>();
	for (const p of plans) {
		if (p.status !== "open") continue;
		const at = rank.get(p.file)!;
		const blockers = waits.get(p.file) ?? [];
		if (!p.waiting && blockers.length === 0) eligible.push(at);
		for (const blocker of blockers) {
			if (blocker === at) continue;
			const blockerFile = plans[blocker - 1]!.file;
			const list = dependents.get(blockerFile);
			if (list) list.push(at);
			else dependents.set(blockerFile, [at]);
		}
	}
	const downstream = new Map<string, number>();
	const chain = new Map<string, number>();
	const memo = new Map<number, number>();
	const active = new Set<number>();
	const longest = (at: number): number => {
		const cached = memo.get(at);
		if (cached !== undefined) return cached;
		if (active.has(at)) return 0;
		active.add(at);
		let best = 0;
		for (const child of dependents.get(plans[at - 1]!.file) ?? []) {
			best = Math.max(best, longest(child));
		}
		active.delete(at);
		const val = 1 + best;
		memo.set(at, val);
		return val;
	};
	for (const p of plans) {
		if (p.status !== "open") continue;
		const start = rank.get(p.file)!;
		const seen = new Set<number>([start]);
		const stack = [...(dependents.get(p.file) ?? [])];
		while (stack.length) {
			const next = stack.pop()!;
			if (seen.has(next)) continue;
			seen.add(next);
			stack.push(...(dependents.get(plans[next - 1]!.file) ?? []));
		}
		downstream.set(p.file, seen.size - 1);
		chain.set(p.file, longest(start));
	}
	return { eligible, dependents, downstream, chain };
}

/** Queue ranks of the open queue plans an open plan waits on (I-20261025-208); empty when it is free to start. */
export function openWaits(p: Plan, dependencies: QueueDependencies): number[] {
	return dependencies.waits.get(p.file) ?? [];
}

// P4 (plan 20261027_0915): from this day on, a Progress entry claiming a phase done/complete/
// "nothing left"/"finished" must quote that phase's verify command (or the Done check) and its
// result, or queue-check fails the plan; entries without a date or dated before it are grandfathered.
export const DONE_CLAIM_SINCE = "2026-11-01";

// "Done check" (also "Done-check", "Done line", "Done command") names the plan section, not a claim.
const DONE_WORD_SRC = String.raw`(?:done(?![\s-]+(?:check|line|command)\b)|completed?|nothing left|finished)`;
const NOT_DONE = /\b(?:not|never)\s+(?:done|completed?|finished)\b/i;
// A reviewer's PLAN/CODE REVIEW entry critiques a plan; it claims no phase done.
const REVIEW_ENTRY = /\b(?:PLAN|CODE) REVIEW:/;
const RESULT_MARK = /\bexit(?: code|ed)?\s*\d|\b\d+ pass|\b\d+ fail|\bpass(?:ed|ing)?\b|\bfail(?:ed|ing)?\b|\bresult\b/i;

/** Progress entries: the "- " line plus the lines up to the next entry start (trimProgressBody's rule). */
function progressEntryBlocks(text: string): string[] {
	const lines = progressBody(text).split("\n").filter(l => !l.startsWith(POINTER_PREFIX));
	const blocks: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i]!.startsWith("- ") || MAIN_ONLY_LINE.test(lines[i]!)) continue;
		let j = i + 1;
		while (j < lines.length && !(lines[j]!.startsWith("- ") && !MAIN_ONLY_LINE.test(lines[j]!))) j++;
		blocks.push(lines.slice(i, j).join("\n"));
		i = j - 1;
	}
	return blocks;
}

/** `P4`, `P15b`, and sub-phases such as `P4-14` or `P4-15a2`. */
const PHASE_ID_SRC = String.raw`P\d+[a-z]?(?:-\d+(?:[a-z]\d*)?)?`;

/** Phase ids the entry says are done: a done word within 40 characters of the id, in the same sentence. */
function claimedPhases(entry: string): string[] {
	const ids = new Set([...entry.matchAll(new RegExp(String.raw`\b(${PHASE_ID_SRC})\b`, "g"))].map(m => m[1]!));
	return [...ids].filter(id => new RegExp(String.raw`\b${id}\b[^.;\n]{0,40}\b${DONE_WORD_SRC}\b|\b${DONE_WORD_SRC}\b[^.;\n]{0,40}\b${id}\b`, "i").test(entry)).map(id => id.toUpperCase());
}

/** A dated done claim about phase Pn must quote Pn's verify (or the Done check) with its result; else one problem per entry. */
function doneClaimProblems(p: Plan): QueueProblem[] {
	const probs: QueueProblem[] = [];
	const verifies = new Map<string, string>();
	for (const line of items(sections(p.text).get("phases") ?? "")) {
		const id = new RegExp(String.raw`\[.\]\s*(${PHASE_ID_SRC})\b`, "i").exec(line)?.[1];
		const cmd = /verify:\s*`([^`]+)`/.exec(line)?.[1];
		if (id && cmd) verifies.set(id.toUpperCase(), cmd);
	}
	for (const entry of progressEntryBlocks(p.text)) {
		const date = /^- (\d{4}-\d{2}-\d{2})/.exec(entry)?.[1];
		if (!date || date < DONE_CLAIM_SINCE || REVIEW_ENTRY.test(entry.split("\n")[0]!) || NOT_DONE.test(entry)) continue;
		const ids = claimedPhases(entry);
		if (!ids.length) continue;
		// "P1-3" without a phase line of its own is a range: its first phase counts.
		const backings = [...new Set(ids.flatMap(id => verifies.get(id) ?? verifies.get(id.split("-")[0]!) ?? []))];
		if (p.doneCheck) backings.push(p.doneCheck);
		// No verify command and no Done check to quote: nothing this plan can back a claim with, so it is not judged.
		if (!backings.length) continue;
		if (backings.some(c => entry.includes(c)) && RESULT_MARK.test(entry)) continue;
		probs.push({ where: p.file, problem: `unbacked done claim: ${p.file} ${entry.split("\n")[0]!.slice(0, 80)}` });
	}
	return probs;
}

/** P4: a hold dated DONE_CLAIM_SINCE or later without `still true if` is a warning; the exit code never changes. */
export function holdWarnings(plans: Plan[]): string[] {
	return plans.flatMap(p => {
		if (!p.waiting || p.waitingCheck) return [];
		const date = /^(\d{4}-\d{2}-\d{2})/.exec(p.waitingLine ?? "")?.[1];
		return date && date >= DONE_CLAIM_SINCE ? [`${p.file}: WAITING hold dated ${date} carries no "still true if" check`] : [];
	});
}

// P5b (plan 20261031_1207, I-20261031-330): the summary rides every Main prompt and the stop
// refusal repeats on every blocked stop, so both cap their lists; queue-check prints everything
// and passes `cap = Infinity`.
export const SUMMARY_CAP = 10;

export function queueSummary(paths: QueuePaths, reviewAgents: string[] = [], staleOrClaims: ReadonlySet<string> | Pick<ClaimStore, "holder"> | null = null, cap: number = SUMMARY_CAP): string {
	// Index order IS priority (20261025_0215_index_priority): the list is flat and ranked,
	// rank 1 = the index's top line; repos only surface through each plan's own path.
	const index = paths.queue_index;
	const plans = activePlans(paths, reviewAgents);
	const dependencies = queueDependencies(plans);
	const readiness = queueReadiness(dependencies);
	const repos = [...new Set(plans.map(p => p.repo))];
	const lines = [`Queue (${index}): ${plans.length ? `${plans.length} plan(s) in ${repos.length} repo(s)` : "empty, no open work"}`];
	if (plans.length) {
		const shownEligible = readiness.eligible.slice(0, cap).map(at => `#${at}`);
		const moreEligible = readiness.eligible.length - shownEligible.length;
		const eligibleText = shownEligible.length
			? `${shownEligible.join(", ")}${moreEligible > 0 ? ` (+${moreEligible} more)` : ""}`
			: "none";
		lines.push(`Eligible: ${eligibleText}`);
	}
	let claimStore: Pick<ClaimStore, "holder"> | null = null;
	let stale: ReadonlySet<string> = new Set<string>();
	if (staleOrClaims != null && typeof (staleOrClaims as Pick<ClaimStore, "holder">).holder === 'function') {
		claimStore = staleOrClaims as Pick<ClaimStore, "holder">;
	} else {
		stale = staleOrClaims as ReadonlySet<string> ?? new Set<string>();
	}
	plans.slice(0, cap).forEach((p, i) => {
		const status = awaitingMerge(p, paths) ? "complete, awaiting merge" : (p.status ?? "INVALID");
		const ask = (p.waitingLine ?? "").slice(0, 80);
		const hold = p.waiting ? (stale?.has(p.file) ? `[STALE?] ${ask}` : `WAITING on owner: ${ask}`) : "";
		// I-20261025-208: an open plan waiting on an open plan of the queue shows the target's rank.
		const waits = openWaits(p, dependencies).map(at => `waits on #${at}`);
		const done = p.phases.total ? `${p.phases.done}/${p.phases.total} done` : "";
		// P4 multi-main (20261027_1300): with the claim store handed in (guards' inject and
		// queue-check pass it), every plan shows `held by <id> since HH:MM` or `free`.
		const holder = claimStore?.holder(p.file) ?? null;
		const claimFlag = claimStore
			? (holder === null
				? "free"
				: "unreachable" in holder
					? `team server ${holder.unreachable} unreachable`
					: `held by ${holder.main} since ${strftime(holder.since, "%H:%M")}`)
			: "";
		const flags = [status, done, hold, ...waits, claimFlag, p.priorityId ?? ""].filter(Boolean).join(", ");
		const impact = p.status === "open"
			? `(unblocks ${readiness.downstream.get(p.file) ?? 0}, chain ${readiness.chain.get(p.file) ?? 1})`
			: "";
		const goal = items(sections(p.text).get("goal") ?? "")[0]?.slice(0, 100) ?? "";
		const tail = [impact, goal].filter(Boolean).join(" ");
		lines.push(`  ${i + 1}. ${p.file} [${flags}]${tail ? ` ${tail}` : ""}`);
		for (const name of dependencies.unresolved.get(p.file) ?? [])
			lines.push(`    warning: unresolved Waits on: ${name} — Main: verify this target; nonblocking until it is an open indexed plan`);
	});
	const nCancelled = repos.reduce((n, repo) => n + readCancelled(repo).length, 0);
	if (nCancelled) lines.push(`Cancelled rules: ${nCancelled}`);
	const more = plans.length - Math.min(plans.length, cap);
	if (more > 0) lines.push(`… ${more} more plans (queue-check lists all)`);
	const probs = queueProblems(paths, reviewAgents, dependencies);
	const shown = new Set(plans.slice(0, cap).map(p => p.file));
	const planProbs = probs.filter(x => shown.has(x.where));
	const hidden = probs.length - planProbs.length;
	if (planProbs.length) lines.push(`Problems (fix first):`, ...planProbs.map(x => `  - ${x.where}: ${x.problem}`));
	if (hidden > 0) lines.push(`… ${hidden} more problems (queue-check)`);
	return lines.join("\n");
}
