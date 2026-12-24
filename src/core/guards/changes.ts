// Change snapshots (plan 20261212_0634 P1; design: Caps, Copy set, Store modes, Restore safety).
// A judged call is saved before it runs and taken after it: the diff is what the call really changed in
// the worktree roots and the named guard files, and a refused change is undone from the store.
// Every store access runs under one lock beside the store dir: `<queue_state>/change-snapshots.lock`.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, type Stats } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ToolEvent } from "../adapter.ts";
import { currentPlanner, currentTier } from "../autonomy.ts";
import type { Config } from "../config.ts";
import { withFileLock, writeAtomicSync } from "../file-lock.ts";
import { notifyProtectedPaths } from "../notify.ts";
import { activePlans, expandHome, guardCodePaths, isOrchestrationPath, type Plan, packagePaths, pathArgs, planAt, planCovers, protectedHit as queueProtectedHit, protectedPaths, shellWriteTargets, touchedPaths } from "../queue/lib.ts";
import { PLACEHOLDER } from "../secret-redact.ts";
import { actionsRules, globMatch } from "../trace-actions.ts";
import { checkWrite } from "../write-check.ts";
import { checkPlanEdit } from "./plan-edit.ts";
import { editWindowEndMs, freeExt, helperPlan, type HelperPlan, isProjectPath, log, MAIN_PLAN_FILE, mainEditLimit, mainStateDir, ownInputText, projectSpaces, readStaffingEntries, restoreKeepingForeign, ruleOf, subCallCap, tuned, unlockUntilMs, updateWindow } from "./state.ts";

/** Per file: a larger file keeps its stat key only ("not restorable"). */
export const CAP_FILE = 1 << 20;
/** Per call: bytes copied into the store across all copied files; the rest are stat only. */
export const CAP_CALL = 4 << 20;
/** Per root: files git lists under the untracked dirs that existed before a call. Over it, no per-file facts for those dirs; post-tool logs `unjudged`. */
export const CAP_UNTRACKED = 10_000;
/** Entries older than this are pruned by GC; GC runs at most this often on save. */
export const TTL_MS = 60 * 60 * 1000;
const STORE = "change-snapshots";

/** One path at snapshot time. `blob` bytes live in the store (verified on read); `head` is a tracked clean file restored from the snapshot-time HEAD; `stat` is not restorable. */
export type Fact =
	| { t: "absent" }
	| { t: "stat"; key: string; mode: number }
	| { t: "blob"; id: string; key: string; mode: number }
	| { t: "head"; head: string };

/** What a judged call may touch: `roots` are git worktrees (dirty files and untracked dirs are seen there), `copy` paths are read into the store (a trailing "/" walks a dir), `stat` paths are stat only. Re-derived from config and plans by the caller on both save and restore. */
export interface Scope {
	roots: string[];
	copy: string[];
	stat: string[];
	/** The change store root: a path inside it is never a fact or a candidate. */
	store: string;
	secretGlobs: readonly string[];
	home: string;
}

export interface RootState {
	top: string;
	head: string | null;
	/** Untracked entries (`??`) at snapshot time; a dir ends with "/". */
	untracked: string[];
	/** Set at snapshot time when the files under its untracked dirs were over CAP_UNTRACKED: no per-file facts for them. */
	capped?: boolean;
	/** Set when git could not list this root (status, tracked or untracked listing exited non-zero): nothing under it is judged. */
	failed?: boolean;
}

/** One saved snapshot (stored as JSON; no bytes). `files` maps absolute path to its before fact. */
export interface Snapshot {
	agent: string;
	key: string;
	id: string;
	at: number;
	roots: RootState[];
	named: string[];
	files: Record<string, Fact>;
	/** Calls the agent made before this one: the cap count the post-tool judge checks against. */
	calls: number;
	/** The call's own targeted paths, resolved at save time (the result hook may carry no input). */
	targets?: string[];
	taken: boolean;
}

/** A snapshot in memory: `bytes` maps blob id to bytes (from the call, or verified from the store by `takeSaved`). */
export interface Taken extends Snapshot {
	bytes: Map<string, Buffer>;
}

function sha256hex(s: string): string {
	return new Bun.CryptoHasher("sha256").update(s).digest("hex");
}

/** git's blob id: sha1 over `blob <len>\0` plus the bytes. */
export function blobId(bytes: Uint8Array): string {
	const h = new Bun.CryptoHasher("sha1");
	h.update(`blob ${bytes.byteLength}\0`);
	h.update(bytes);
	return h.digest("hex");
}

function canon(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
	if (v && typeof v === "object") {
		const o = v as Record<string, unknown>;
		return `{${Object.keys(o).toSorted().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`;
	}
	return JSON.stringify(v) ?? "null";
}

/** Store key of a call: the harness call id when present, else the tool plus a hash of its input (key order ignored). */
export function callKey(tool: string, callId: string | undefined, input: unknown): string {
	return callId ? `id\0${callId}` : `in\0${tool}\0${sha256hex(canon(input))}`;
}

function storeRoot(stateDir: string): string {
	return join(stateDir, STORE);
}

/** Call file name is a hash, so agent or call ids (e.g. `../x`) never reach a path. */
function callFile(stateDir: string, agent: string, key: string): string {
	return join(storeRoot(stateDir), "calls", `${sha256hex(`${agent}\0${key}`)}.json`);
}

function blobFile(stateDir: string, id: string): string {
	return join(storeRoot(stateDir), "blobs", id);
}

function locked<T>(stateDir: string, fn: () => T): T {
	mkdirSync(stateDir, { recursive: true });
	return withFileLock(join(stateDir, `${STORE}.lock`), fn);
}

/** Makes the store, `calls/` and `blobs/` 0700 before any write (umask and a pre-existing dir can leave other bits). */
function ensureStore(stateDir: string): void {
	const root = storeRoot(stateDir);
	for (const dir of [root, join(root, "calls"), join(root, "blobs")]) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
	}
}

/** A call file is trusted only at mode 0600; another mode or bad JSON reads as empty. */
function readCall(file: string): Snapshot[] {
	let st;
	try {
		st = statSync(file);
	} catch {
		return [];
	}
	if ((st.mode & 0o777) !== 0o600) return [];
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Snapshot[];
	} catch {
		return [];
	}
}

function writeCall(file: string, list: Snapshot[]): void {
	if (list.length === 0) rmSync(file, { force: true });
	else writeAtomicSync(file, JSON.stringify(list), 0o600);
}

/** Reads one blob and re-hashes it. Missing, non-regular, not 0600, or a hash mismatch: null. */
export function readBlob(stateDir: string, id: string): Buffer | null {
	const file = blobFile(stateDir, id);
	try {
		const st = lstatSync(file);
		if (!st.isFile() || (st.mode & 0o777) !== 0o600) return null;
		const bytes = readFileSync(file);
		return blobId(bytes) === id ? bytes : null;
	} catch {
		return null;
	}
}

/** Prunes entries older than the TTL and blobs no entry names. Runs at most hourly unless forced. */
function gcLocked(stateDir: string, now: number, force: boolean): void {
	const root = storeRoot(stateDir);
	if (!existsSync(root)) return;
	const marker = join(root, "gc-at");
	if (!force && existsSync(marker) && now - statSync(marker).mtimeMs < TTL_MS) return;
	const live = new Set<string>();
	const calls = join(root, "calls");
	for (const name of readdirSync(calls)) {
		const file = join(calls, name);
		const list = readCall(file);
		const kept = list.filter((e) => now - e.at < TTL_MS);
		if (kept.length !== list.length) writeCall(file, kept);
		for (const e of kept) for (const f of Object.values(e.files)) if (f.t === "blob") live.add(f.id);
	}
	const blobs = join(root, "blobs");
	for (const name of readdirSync(blobs)) if (!live.has(name)) rmSync(join(blobs, name), { force: true });
	writeAtomicSync(marker, "", 0o600);
}

/** Saves a snapshot: blobs first, then the entry; GC when due. */
export function saveSnapshot(stateDir: string, snap: Taken, now = Date.now()): void {
	const { bytes, ...entry } = snap;
	locked(stateDir, () => {
		ensureStore(stateDir);
		for (const [id, data] of bytes) if (!existsSync(blobFile(stateDir, id))) writeAtomicSync(blobFile(stateDir, id), data, 0o600);
		const file = callFile(stateDir, entry.agent, entry.key);
		writeCall(file, [...readCall(file), { ...entry, taken: false }]);
		gcLocked(stateDir, now, false);
	});
}

/** Takes the oldest untaken entry for (agent, key), marks it taken, loads its blobs verified. Null when none. */
export function takeSaved(stateDir: string, agent: string, key: string): Taken | null {
	return locked(stateDir, () => {
		const file = callFile(stateDir, agent, key);
		const list = readCall(file);
		const entry = list.find((e) => !e.taken && e.agent === agent && e.key === key);
		if (!entry) return null;
		entry.taken = true;
		writeCall(file, list);
		const bytes = new Map<string, Buffer>();
		for (const f of Object.values(entry.files)) {
			if (f.t !== "blob" || bytes.has(f.id)) continue;
			const data = readBlob(stateDir, f.id);
			if (data) bytes.set(f.id, data);
		}
		return { ...entry, bytes };
	});
}

/** Removes the taken entry once its change was applied or refused. Its blobs go at the next GC. */
export function dropSaved(stateDir: string, agent: string, key: string, id: string): void {
	locked(stateDir, () => {
		const file = callFile(stateDir, agent, key);
		writeCall(file, readCall(file).filter((e) => e.id !== id));
	});
}

/** Runs GC now (tests and maintenance; save runs it at most hourly). */
export function gcSnapshots(stateDir: string, now = Date.now()): void {
	locked(stateDir, () => gcLocked(stateDir, now, true));
}

function git(cwd: string, args: string[]): Buffer | null {
	const r = spawnSync("git", args, { cwd, env: process.env, encoding: "buffer", maxBuffer: 1 << 30 });
	return r.status === 0 ? r.stdout : null;
}

function gitText(cwd: string, args: string[]): string | null {
	const out = git(cwd, args);
	return out === null ? null : out.toString("utf8").trim();
}

/** Stat key: any change to the file (inode, size, times, mode) changes it. */
function statKey(st: Stats): string {
	return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode}`;
}

/** Files git lists under untracked dirs (ignore rules hold; nested-repo dir entries skipped); "over" past CAP_UNTRACKED; "failed" when git exits non-zero. */
function untrackedFiles(top: string, dirs: string[]): string[] | "over" | "failed" {
	const out = git(top, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...dirs]);
	if (out === null) return "failed";
	const files = out.toString("utf8").split("\0").filter((p) => p && !p.endsWith("/"));
	return files.length > CAP_UNTRACKED ? "over" : files.map((p) => join(top, p));
}

/** Regular files under dir, no symlink follow, sorted by name. */
function walkFiles(dir: string, out: string[] = []): string[] {
	for (const ent of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
		const p = join(dir, ent.name);
		if (ent.isDirectory()) walkFiles(p, out);
		else if (ent.isFile()) out.push(p);
	}
	return out;
}

/** A named entry: a dir ("/" suffix) stands for its files; an absent dir has none. */
function expand(entry: string): string[] {
	if (!entry.endsWith("/")) return [entry];
	return existsSync(entry) ? walkFiles(entry) : [];
}

interface Status {
	dirty: string[];
	untracked: string[];
}

/** `git status -z`: records `XY path\0`, paths relative to the top; `--no-renames` keeps one record per path. Ignored files are not listed. Null when git exits non-zero. */
function statusOf(top: string): Status | null {
	const out = git(top, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"]);
	if (out === null) return null;
	const status: Status = { dirty: [], untracked: [] };
	for (const rec of out.toString("utf8").split("\0")) {
		if (rec.length < 4) continue;
		(rec.startsWith("??") ? status.untracked : status.dirty).push(rec.slice(3));
	}
	return status;
}

interface Scan {
	roots: RootState[];
	dirty: Set<string>;
	tracked: Set<string>;
}

/** The worktree top spelled as `dir` is: the ancestor whose realpath is git's toplevel, so paths match the spelling a call uses (macOS /var is /private/var). */
function spelledTop(dir: string, gitTop: string): string {
	for (let p = resolve(dir); ; p = dirname(p)) {
		if (realOf(p) === gitTop) return p;
		if (dirname(p) === p) return gitTop;
	}
}

/** Re-derives the scope's worktrees: one per git top, with HEAD, untracked entries, dirty and tracked absolute paths. */
function scanRoots(scope: Scope): Scan {
	const scan: Scan = { roots: [], dirty: new Set(), tracked: new Set() };
	const seen = new Set<string>();
	for (const dir of scope.roots) {
		const gitTop = gitText(dir, ["rev-parse", "--show-toplevel"]);
		if (!gitTop || seen.has(gitTop)) continue;
		seen.add(gitTop);
		const top = spelledTop(dir, gitTop);
		const st = statusOf(top);
		const tracked = git(top, ["ls-files", "-z"]);
		const failed = st === null || tracked === null;
		scan.roots.push({ top, head: gitText(top, ["rev-parse", "--verify", "-q", "HEAD"]), untracked: st?.untracked ?? [], ...(failed ? { failed: true } : {}) });
		if (st) for (const p of st.dirty) scan.dirty.add(join(top, p));
		if (tracked) for (const p of tracked.toString("utf8").split("\0")) if (p) scan.tracked.add(join(top, p));
	}
	return scan;
}

interface Ctx extends Scan {
	scope: Scope;
	bytes: Map<string, Buffer>;
	left: number;
}

function rootFor(abs: string, roots: RootState[]): RootState | undefined {
	let best: RootState | undefined;
	for (const r of roots) if (abs.startsWith(`${r.top}${sep}`) && (!best || r.top.length > best.top.length)) best = r;
	return best;
}

function isSecret(abs: string, scope: Scope): boolean {
	return scope.secretGlobs.some((g) => globMatch(g, abs, scope.home));
}

/** Fact of one path now. A clean tracked file is HEAD only; bytes only when asked, within caps and not secret; else stat only. */
function factFor(abs: string, bytes: boolean, ctx: Ctx): Fact {
	let st: Stats;
	try {
		st = lstatSync(abs);
	} catch {
		return { t: "absent" };
	}
	const key = statKey(st);
	const mode = st.mode & 0o777;
	const root = rootFor(abs, ctx.roots);
	if (root?.head && st.isFile() && ctx.tracked.has(abs) && !ctx.dirty.has(abs)) return { t: "head", head: root.head };
	if (!bytes || !st.isFile() || isSecret(abs, ctx.scope) || st.size > CAP_FILE || st.size > ctx.left) return { t: "stat", key, mode };
	const data = readFileSync(abs);
	const id = blobId(data);
	ctx.left -= data.byteLength;
	ctx.bytes.set(id, data);
	return { t: "blob", id, key, mode };
}

/** Snapshot of a scope before a call: copied named files first, then stat-only named entries, then dirty tracked and untracked files. Not saved. */
export function takeSnapshot(agent: string, key: string, scope: Scope, now = Date.now(), calls = 0): Taken {
	const scan = scanRoots(scope);
	const ctx: Ctx = { ...scan, scope, bytes: new Map(), left: CAP_CALL };
	const files: Record<string, Fact> = {};
	for (const entry of scope.copy) for (const abs of expand(entry)) if (!inside(abs, scope.store)) files[abs] ??= factFor(abs, true, ctx);
	for (const entry of scope.stat) for (const abs of expand(entry)) if (!inside(abs, scope.store)) files[abs] ??= factFor(abs, false, ctx);
	for (const abs of scan.dirty) files[abs] ??= factFor(abs, true, ctx);
	for (const r of scan.roots) {
		for (const u of r.untracked) if (!u.endsWith("/") && !inside(join(r.top, u), scope.store)) files[join(r.top, u)] ??= factFor(join(r.top, u), false, ctx);
		const dirs = r.untracked.filter((u) => u.endsWith("/"));
		if (dirs.length === 0) continue;
		const listed = untrackedFiles(r.top, dirs);
		if (listed === "failed") r.failed = true;
		else if (listed === "over") r.capped = true;
		else for (const abs of listed) if (!inside(abs, scope.store)) files[abs] ??= factFor(abs, false, ctx);
	}
	return { agent, key, id: randomUUID(), at: now, roots: scan.roots, named: [...scope.copy, ...scope.stat], files, calls, taken: false, bytes: ctx.bytes };
}

const ABSENT: Fact = { t: "absent" };

/** Paths that differ between two commits of one worktree (names only); null when git fails. */
function namesBetween(top: string, from: string, to: string): string[] | null {
	const out = gitText(top, ["diff", "--name-only", "-z", from, to]);
	return out === null ? null : out.split("\0").filter(Boolean);
}

/** A path the snapshot does not list was clean at snapshot time: in the snapshot HEAD tree it is HEAD, anything else absent; null when git fails. */
function unlistedBefore(abs: string, snap: Taken): Fact | null {
	const root = rootFor(abs, snap.roots);
	if (!root?.head) return ABSENT;
	const listed = gitText(root.top, ["ls-tree", "-z", "--name-only", root.head, "--", relative(root.top, abs)]);
	if (listed === null) return null;
	return listed ? { t: "head", head: root.head } : ABSENT;
}

/** One change of a call. `before` is the snapshot fact; `after` the fact now (blob bytes in `afterBytes`). A new untracked dir is one change: `path` ends with "/" and `walked` lists its files with their stat keys. */
export interface Change {
	path: string;
	before: Fact;
	after: Fact;
	afterBytes?: Buffer;
	walked?: { path: string; key: string }[];
}

/** A commit by the call (author time at or after the snapshot second, merges excluded) that touches the path in from..to; null when git fails. */
function committedInCall(top: string, from: string, to: string, rel: string, floor: number): boolean | null {
	const out = gitText(top, ["log", "--no-merges", "--format=%at", `${from}..${to}`, "--", rel]);
	if (out === null) return null;
	return out.split("\n").some((t) => Number(t) >= floor);
}

/** Whether a path differs from its before fact; null when git fails on its root. A pull, fast-forward or rebase that moved HEAD without a commit by the call is not a change. */
function changed(abs: string, b: Fact, a: Fact, ctx: Ctx, prior: RootState | undefined, floor: number): boolean | null {
	if (b.t === "head" && ctx.dirty.has(abs)) return true;
	const root = rootFor(abs, ctx.roots);
	const h0 = prior?.head ?? null;
	const h1 = root?.head ?? null;
	if (h0 !== h1 && root && h0 && h1) {
		const committed = committedInCall(root.top, h0, h1, relative(root.top, abs), floor);
		if (committed === null || committed) return committed;
	}
	if (b.t === "head" || a.t === "head") return h0 === h1 && a.t !== b.t;
	if (b.t === "absent") return a.t !== "absent";
	return a.t === "absent" || a.key !== b.key || a.mode !== b.mode;
}

/** A root whose changes could not be judged in a call: git failed on it, or its untracked files were over CAP_UNTRACKED. */
export interface Unjudged {
	top: string;
	why: "git failed" | "untracked over cap";
}

/** Diff of a taken snapshot against the worktree now: changed paths plus new untracked dirs (walked). Candidates are named and dirty files, snapshot files, names moved by a HEAD change, and files now under the untracked dirs the snapshot had. Named means named when the snapshot was taken (`snap.named`): a path the call only brought into scope (`queue add` indexing a plan) has no before fact and is not a change. A root git failed on (either side) yields no candidates; `unjudged` names it, with each root over CAP_UNTRACKED. Not restored. */
export function diffSnapshot(snap: Taken, scope: Scope, unjudged: Unjudged[] = []): Change[] {
	const ctx: Ctx = { ...scanRoots(scope), scope, bytes: new Map(), left: CAP_CALL };
	const prior = new Map(snap.roots.map((r) => [r.top, new Set(r.untracked)]));
	const copy = new Set(scope.copy.flatMap(expand));
	const floor = Math.floor(snap.at / 1000);
	const cands = new Set<string>([...Object.keys(snap.files), ...ctx.dirty, ...snap.named.flatMap(expand)]);
	const newDirs: string[] = [];
	const failed: string[] = [];
	for (const r of ctx.roots) {
		const snapRoot = snap.roots.find((s) => s.top === r.top);
		const old = prior.get(r.top) ?? new Set<string>();
		const dirs = [...old].filter((u) => u.endsWith("/"));
		const listed: string[] | "over" | "failed" = dirs.length === 0 ? [] : snapRoot?.capped ? "over" : untrackedFiles(r.top, dirs);
		if (r.failed || snapRoot?.failed || listed === "failed") {
			failed.push(r.top);
			continue;
		}
		if (listed === "over") unjudged.push({ top: r.top, why: "untracked over cap" });
		else for (const abs of listed) cands.add(abs);
		const was = snapRoot?.head;
		if (was && r.head && was !== r.head) {
			const names = namesBetween(r.top, was, r.head);
			if (names === null) {
				failed.push(r.top);
				continue;
			}
			for (const p of names) cands.add(join(r.top, p));
		}
		for (const u of r.untracked) {
			if (old.has(u)) continue;
			if (u.endsWith("/")) newDirs.push(join(r.top, u));
			else cands.add(join(r.top, u));
		}
	}
	for (const top of failed) unjudged.push({ top, why: "git failed" });
	for (const abs of cands) if (inside(abs, scope.store) || failed.some((top) => abs.startsWith(`${top}${sep}`))) cands.delete(abs);
	const changes: Change[] = [];
	for (const d of newDirs) {
		const files = walkFiles(d);
		if (inside(d, scope.store) || (inside(scope.store, d) && files.every((p) => inside(p, scope.store)))) continue;
		const st = lstatSync(d);
		const walked = files.filter((p) => !inside(p, scope.store)).flatMap((p) => {
			const s = lstatSync(p, { throwIfNoEntry: false });
			return s ? [{ path: p, key: statKey(s) }] : [];
		});
		changes.push({ path: d, before: ABSENT, after: { t: "stat", key: statKey(st), mode: st.mode & 0o777 }, walked });
	}
	const late = new Set<string>();
	for (const abs of cands) {
		if (newDirs.some((d) => abs.startsWith(d))) continue;
		const root = rootFor(abs, snap.roots);
		const before = snap.files[abs] ?? unlistedBefore(abs, snap);
		const moved = before === null ? null : changed(abs, before, factFor(abs, false, ctx), ctx, root, floor);
		if (before === null || moved === null) {
			if (root) late.add(root.top);
			continue;
		}
		if (!moved) continue;
		const out: Ctx = { ...ctx, bytes: new Map(), left: CAP_CALL };
		const after = factFor(abs, copy.has(abs) || ctx.dirty.has(abs), out);
		changes.push({ path: abs, before, after, afterBytes: after.t === "blob" ? out.bytes.get(after.id) : undefined });
	}
	for (const top of late) unjudged.push({ top, why: "git failed" });
	return changes.filter((c) => ![...late].some((top) => c.path.startsWith(`${top}${sep}`))).toSorted((x, y) => x.path.localeCompare(y.path));
}

/** Result of one refused change: `not restored` names a path that could not be put back. */
export interface Applied {
	path: string;
	action: "restored" | "removed" | "not restored";
}

type Step = () => Applied["action"];

function inside(child: string, base: string): boolean {
	return child === base || child.startsWith(`${base}${sep}`);
}

function realOf(p: string): string | null {
	return existsSync(p) ? realpathSync(p) : null;
}

/** A named file, or a path whose parent's realpath lies inside a base (a re-derived root or named dir, by realpath). */
function safePath(abs: string, bases: string[], entries: Set<string>): boolean {
	if (entries.has(abs)) return true;
	const parent = realOf(dirname(abs));
	return parent !== null && bases.some((b) => {
		const real = realOf(b);
		return real !== null && inside(parent, real);
	});
}

function keyAt(p: string): string | undefined {
	const st = lstatSync(p, { throwIfNoEntry: false });
	return st ? statKey(st) : undefined;
}

/** A tracked file's bytes and mode at its snapshot HEAD. A symlink (mode 120000) or a non-blob entry: null. */
function headFile(top: string, head: string, rel: string): { bytes: Buffer; mode: number } | null {
	const mode = /^(\d{6}) blob /.exec(gitText(top, ["ls-tree", head, "--", rel]) ?? "")?.[1];
	if (!mode || mode === "120000") return null;
	const bytes = git(top, ["cat-file", "blob", `${head}:${rel}`]);
	return bytes ? { bytes, mode: parseInt(mode, 8) & 0o777 } : null;
}

/** Bytes and mode to restore a before fact: a verified blob from the snapshot, or a clean tracked file at snapshot HEAD. Stat-only facts are not restorable. */
function restoreOf(before: Fact, path: string, snap: Taken): { bytes: Buffer; mode: number } | null {
	if (before.t === "blob") {
		const bytes = snap.bytes.get(before.id);
		return bytes ? { bytes, mode: before.mode } : null;
	}
	if (before.t !== "head") return null;
	const root = rootFor(path, snap.roots);
	return root ? headFile(root.top, before.head, relative(root.top, path)) : null;
}

/** A change's before bytes: null when the path was absent, undefined when its before cannot be restored (a stat-only fact). */
export function beforeOf(snap: Taken, c: Change): Buffer | null | undefined {
	if (c.before.t === "absent") return null;
	return restoreOf(c.before, c.path, snap)?.bytes;
}

/** Removes empty dirs bottom-up; a dir with a file another writer added stays. Symlinks are not followed. */
function removeEmptyDirs(dir: string): void {
	for (const ent of readdirSync(dir, { withFileTypes: true })) if (ent.isDirectory()) removeEmptyDirs(join(dir, ent.name));
	if (readdirSync(dir).length === 0) rmdirSync(dir);
}

/** Undo of an added file (deleted if its stat key still matches) or of a new untracked dir (its walked files that still match, then empty dirs). */
function removeStep(c: Change): Step {
	if (c.walked) {
		const walked = c.walked;
		return () => {
			for (const w of walked) if (keyAt(w.path) === w.key) rmSync(w.path);
			if (existsSync(c.path)) removeEmptyDirs(c.path);
			return "removed";
		};
	}
	const key = c.after.t === "stat" || c.after.t === "blob" ? c.after.key : undefined;
	return () => {
		const now = keyAt(c.path);
		if (now === undefined) return "removed";
		if (key !== undefined && now !== key) return "not restored";
		rmSync(c.path);
		return "removed";
	};
}

/** Checks one refused change without writing: null when it cannot be restored or is outside the re-derived roots and named entries. */
function prepare(c: Change, snap: Taken, bases: string[], entries: Set<string>, own?: string): Step | null {
	if (!safePath(c.path, bases, entries)) return null;
	if (c.before.t === "absent") return removeStep(c);
	const r = restoreOf(c.before, c.path, snap);
	if (!r) return null;
	// P1 (plan 20261214_1745): a refused plan edit's restore does not remove Progress entries the
	// caller's edit did not contain — a concurrent writer's verdict keeps its place on disk.
	if (own !== undefined && MAIN_PLAN_FILE.test(c.path)) {
		const now = textOf(c.path);
		if (now !== null) {
			const bytes = restoreKeepingForeign(r.bytes.toString("utf8"), now, own);
			return () => {
				if (lstatSync(c.path, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(c.path);
				writeAtomicSync(c.path, bytes, r.mode);
				return "restored";
			};
		}
	}
	return () => {
		if (lstatSync(c.path, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(c.path);
		writeAtomicSync(c.path, r.bytes, r.mode);
		return "restored";
	};
}

/** Applies the refused changes of a call. Validates the snapshot first (if invalid, nothing is written); a change that cannot be prepared is `not restored` and the others still apply. Blob bytes come from `snap.bytes` (verified by takeSaved). */
export function applyChangeDecision(snap: Taken, scope: Scope, refused: Change[], own?: string): Applied[] {
	const scan = scanRoots(scope);
	const entries = new Set([...scope.copy, ...scope.stat]);
	const dirs = [...entries].filter((e) => e.endsWith("/"));
	const bases = [...scan.roots.map((r) => r.top), ...dirs.map((d) => d.slice(0, -1))];
	const prefixes = [...scan.roots.map((r) => `${r.top}${sep}`), ...dirs];
	const tops = new Set(scan.roots.map((r) => r.top));
	const lexical = (p: string): boolean => isAbsolute(p) && !p.split(sep).includes("..") && (entries.has(p) || prefixes.some((x) => p.startsWith(x)));
	const valid = snap.roots.every((r) => tops.has(r.top)) && snap.named.every((n) => entries.has(n)) && Object.keys(snap.files).every(lexical);
	if (!valid) return refused.map((c) => ({ path: c.path, action: "not restored" }));
	const steps = refused.map((c) => ({ path: c.path, step: lexical(c.path) ? prepare(c, snap, bases, entries, own) : null }));
	return steps.map(({ path, step }) => ({ path, action: step ? step() : "not restored" }));
}

function sameFact(a: Fact | undefined, b: Fact): boolean {
	if (!a || a.t !== b.t) return false;
	if (a.t === "absent") return true;
	if (a.t === "head" && b.t === "head") return a.head === b.head;
	if (a.t === "blob" && b.t === "blob") return a.id === b.id;
	if (a.t === "stat" && b.t === "stat") return a.key === b.key;
	return false;
}

/** After a call: each untaken entry of the same agent (and any other agent's pending entry whose plan baseline still matches `c.before` for a verified plan edit) starts from that file's after state (its blob written first). Dir changes are not rebased. */
export function rebasePending(stateDir: string, agent: string, allowed: Change[], foreignPlanPaths?: ReadonlySet<string>): void {
	const moves = allowed.filter((c) => !c.path.endsWith("/"));
	if (moves.length === 0) return;
	locked(stateDir, () => {
		ensureStore(stateDir);
		for (const c of moves) {
			if (c.after.t === "blob" && c.afterBytes && !existsSync(blobFile(stateDir, c.after.id))) writeAtomicSync(blobFile(stateDir, c.after.id), c.afterBytes, 0o600);
		}
		const calls = join(storeRoot(stateDir), "calls");
		for (const name of readdirSync(calls)) {
			const file = join(calls, name);
			const list = readCall(file);
			let touched = false;
			for (const e of list) {
				if (e.taken) continue;
				const same = e.agent === agent;
				for (const c of moves) {
					if (!same && !MAIN_PLAN_FILE.test(c.path) && !foreignPlanPaths?.has(c.path)) continue;
					const cur = e.files[c.path];
					if (same) {
						if (!(c.path in e.files)) continue;
					} else {
						if (cur ? !sameFact(cur, c.before) : c.before.t !== "absent") continue;
					}
					e.files[c.path] = c.after;
					touched = true;
				}
			}
			if (touched) writeCall(file, list);
		}
	});
}

export interface Who {
	agent: "main" | "sub";
	agentId: string;
}

export interface Judgement {
	reasons: string[];
	rewrites: { path: string; text: string }[];
	notes: string[];
	planEdits: { path: string; before: string; after: string }[];
	deferred: { path: string; before: string | null; note?: string }[];
	logs: string[];
	allowed: Change[];
}

/** The files a write or edit call names, resolved against cwd: named, so their before bytes are in the snapshot.
 * `path`/`file_path`, plus the targets an `edit` patch names inside its `input` text: `[PATH#TAG]` hashline headers and `@@:open PATH` lines. */
function namedTarget(input: Record<string, unknown>, cwd: string): string[] {
	const raws: unknown[] = [input.path ?? input.file_path];
	if (typeof input.input === "string") for (const m of input.input.matchAll(/^(?:\[(.+)#[0-9A-Fa-f]{4}\]|@@:open\s+(.+?))\s*$/gm)) raws.push(m[1] ?? m[2]);
	return raws.filter((raw): raw is string => typeof raw === "string" && raw !== "" && !raw.includes("://")).map((raw) => resolve(cwd, raw));
}

/**
 * The paths one call names as its own write targets: the named target plus the input-derived
 * writes the pre-tool check computes (queue/lib `touchedPaths` / `shellWriteTargets`). A shell
 * call with no literal write target names none — its named-entry changes are then treated as a
 * concurrent writer's and rebased, never refused and restored (the stated tradeoff for indirect
 * writes; plan 20261215_1355).
 */
function targetedPaths(tool: string, input: Record<string, unknown>, cwd: string, cfg: Config): string[] {
	const named = namedTarget(input, cwd);
	const writes = cfg.guards.write_tools.includes(tool) ? touchedPaths(tool, pathArgs(input), cwd) : shellWriteTargets(tool, input, cwd, cfg.paths);
	return [...new Set([...named, ...writes])];
}

/** The roots and copy set of one call: the cwd and the bound plans' `Worktree:` dirs; bound plans first, then guard code, then the other indexed plans, then the call's own target. */
function scopeOf(who: Who, cwd: string, cfg: Config, input: Record<string, unknown>, store: string): Scope {
	const bound = helperPlan(who.agentId, readStaffingEntries(cfg.paths))?.plans ?? [];
	const worktrees = bound.map((f) => /^Worktree:\s*(\S+)/m.exec(textOf(f) ?? "")?.[1]).filter((w): w is string => !!w);
	const indexed = activePlans(cfg.paths).map((p) => p.file);
	const rules = actionsRules(cfg);
	return {
		roots: [...new Set([cwd, ...worktrees])],
		copy: [...new Set([...bound, ...guardCodePaths(cfg.paths), ...indexed, ...namedTarget(input, cwd)])],
		stat: [],
		store,
		secretGlobs: rules.secret_globs,
		home: rules.home,
	};
}

/** Saves the pre-call state of a call that can change files; the matching postTool call diffs against it. */
export function saveCall(stateDir: string, who: Who, callId: string | undefined, tool: string, input: Record<string, unknown>, cwd: string, cfg: Config, calls: number, now = Date.now()): void {
	if (tool === "task" || cfg.guards.skip_tools.includes(tool) || cfg.guards.read_tools.includes(tool)) return;
	const key = callKey(tool, callId, input);
	const snap = takeSnapshot(who.agentId, key, scopeOf(who, cwd, cfg, input, storeRoot(stateDir)), now, calls);
	snap.targets = targetedPaths(tool, input, cwd, cfg);
	saveSnapshot(stateDir, snap, now);
}

function textOf(path: string): string | null {
	try {
		const st = statSync(path);
		return st.isFile() && st.size <= CAP_FILE ? readFileSync(path, "utf8") : null;
	} catch {
		return null;
	}
}

/** Judges one saved call after it ran. Null when no state was saved for it. */
export function postTool(stateDir: string, who: Who, callId: string | undefined, tool: string, input: Record<string, unknown>, cwd: string, cfg: Config, failed: boolean): Judgement | null {
	const key = callKey(tool, callId, input);
	if (!existsSync(callFile(stateDir, who.agentId, key))) return null;
	const snap = takeSaved(stateDir, who.agentId, key);
	if (!snap) return null;
	const scope = scopeOf(who, cwd, cfg, input, storeRoot(stateDir));
	const unjudged: Unjudged[] = [];
	const changes = diffSnapshot(snap, scope, unjudged);
	for (const u of unjudged) log(cfg.paths.guard_log, u.why === "git failed" ? `BLOCK tool=${tool} unjudged: ${u.top} git failed rule=tool.unjudged` : `unjudged: ${u.top} ${u.why}`);
	// A call is judged on the changes it could have made: its targeted paths, plus everything
	// outside the snapshot's named entries (its worktree roots, dirty and untracked). A change on
	// a named entry the call did not target — an indexed plan or guard code another process wrote
	// while this call ran — is a concurrent writer's: it is rebased onto the caller's stored
	// baseline, never refused and restored as the caller's (plan 20261215_1355).
	// the save-time targets: the result hook's input can be empty (callId-keyed calls)
	const targeted = new Set(snap.targets ?? targetedPaths(tool, input, cwd, cfg));
	const own: Change[] = [];
	const foreign: Change[] = [];
	// a named entry is the entry itself or any file under a "/"-suffixed dir entry
	for (const c of changes)
		(pathsOf(c).every((p) => snap.named.some((n) => p === n || (n.endsWith("/") && p.startsWith(n))) && !targeted.has(p)) ? foreign : own).push(c);
	const { refused, out } = judge(own, snap, cfg, who, { tool, input, cwd }, failed);
	for (const u of unjudged) if (u.why === "git failed") out.reasons.push(`post-tool: git could not list ${u.top}; this call's changes there were not judged and nothing there was put back. Run git status in ${u.top}. [rule tool.unjudged]`);
	const applied = applyChangeDecision(snap, scope, refused, ownInputText(input));
	for (const a of applied) if (a.action === "not restored") out.reasons.push(`${a.path} could not be put back; the change stays`);
	dropSaved(stateDir, who.agentId, key, snap.id);
	const allowed = own.filter((c) => !refused.includes(c));
	// The foreign paths go to the cross-agent branch too: another agent's pending entry whose
	// baseline still matches `c.before` starts from the concurrent writer's after state.
	rebasePending(stateDir, who.agentId, [...allowed, ...foreign], new Set([...out.planEdits.map((p) => p.path), ...foreign.flatMap(pathsOf)]));
	return { ...out, allowed };
}

/** The paths one change covers: its walked paths for a directory, else its own path. */
function pathsOf(c: Change): string[] {
	return c.walked ? c.walked.map((w) => w.path) : [c.path];
}

/**
 * Counts one call's real project-file changes in Main's edit window (plan 20261212_0634 P3). Returns
 * the refusal once the window is full (the call is then restored), or a note when two or fewer
 * changes are left. The window itself is the edit-window.json state: main_window_min minutes from the
 * first counted change, cleared at every owner message; the limit follows the autonomy tier.
 */
function countEdit(tool: string, files: string[], cfg: Config): { why: string | null; note: string | null } {
	const tier = currentTier(cfg);
	const limit = mainEditLimit(cfg, tier);
	if (limit === Infinity) return { why: null, note: null }; // tier full: no cap, Main works unattended
	const now = Date.now();
	return updateWindow<{ why: string | null; note: string | null }>(cfg.paths, (w) => {
		if (w.used.length && now >= editWindowEndMs(w, cfg)) w.used = [];
		if (w.used.length >= limit) {
			const mins = Math.ceil((editWindowEndMs(w, cfg) - now) / 60_000);
			const why =
				`main-guard: tier ${tier} — Main already changed project files ${w.used.length} times in this ${cfg.guards.main_window_min}-minute window ` +
				`(${tier === "strict" ? "autonomy.strict_edit_limit" : "owner limit"} ${limit}; resets in ${mins} min or on an owner chat message). Main writes plans, not code: put the work in a plan ` +
				`(listed in ${cfg.paths.queue_index}, phase-0 blockers first) and spawn an implementer. Changes so far: ${w.used.join(", ")} [rule main.edit-window]`;
			return { write: false, result: { why, note: null } };
		}
		if (!w.used.length) w.windowStart = now;
		w.used.push(`${tool}:${files[0]!}`);
		const left = limit - w.used.length;
		const note = left <= 2 ? `main-guard: tier ${tier} — ${left} project-file change(s) left in this ${cfg.guards.main_window_min}-minute window; then delegate.` : null;
		return { write: true, result: { why: null, note } };
	});
}

/** A raw target that names a plan: under a docs/plans/ directory, or a plan file name (YYYYMMDD_HHMM_*.md). */
function namesPlan(raw: string): boolean {
	return /(^|\/)docs\/plans\//.test(raw) || /^\d{8}_\d{4}_[^/]*\.md$/.test(raw.split("/").pop() ?? "");
}

type Verdict = Omit<Judgement, "allowed">;

function judge(changes: Change[], snap: Taken, cfg: Config, who: Who, call: Pick<CallCtx, "tool" | "input" | "cwd">, failed: boolean): { refused: Change[]; out: Verdict } {
	const out: Verdict = { reasons: [], rewrites: [], notes: [], planEdits: [], deferred: [], logs: [] };
	const refused: Change[] = [];
	const plans = activePlans(cfg.paths);
	const sub = who.agent === "sub";
	const ctx: CallCtx = { agent: who.agent, agentId: who.agentId, ...call, calls: snap.calls, cap: sub ? subCallCap(who.agentId, cfg) : 0, bound: sub ? helperPlan(who.agentId, readStaffingEntries(cfg.paths, true)) : null, plans };
	const wc = cfg.write_check;
	const lintOn = wc.enabled && (wc.applies_to === "all" || who.agent === "sub");
	// The owner's level decides: block refuses and restores, tell keeps the change and notes the reason, off keeps it silently.
	const refuse = (c: Change, reason: string): void => {
		const d = tuned({ allow: false, reason }, cfg);
		if (d.allow) {
			if (d.reason) out.notes.push(d.reason);
			return;
		}
		out.reasons.push(reason);
		if (!refused.includes(c)) refused.push(c);
		const rule = ruleOf(reason);
		if (rule) log(cfg.paths.plan_guard_log, `BLOCK ${who.agent}:${who.agentId} tool=${call.tool} ${c.path} rule=${rule}`);
	};
	// A relative plan path resolves against cwd to a worktree copy the plan gate never sees. Judged on the real change: the copy is restored.
	const relPlan = cfg.guards.write_tools.includes(call.tool)
		? ["path", "file", "file_path"].map((k) => call.input[k]).find((v): v is string => typeof v === "string" && !v.startsWith("/") && namesPlan(v))
		: undefined;
	if (relPlan !== undefined) {
		const target = resolve(call.cwd, relPlan);
		for (const c of changes) if (pathsOf(c).includes(target)) refuse(c, `plan-guard: use the absolute plan path, not ${relPlan}. The plan gate cannot see a relative one. [rule tool.relative-plan]`);
	}
	const judgePath = (c: Change, path: string, before: Buffer | null | undefined): void => {
		const isPlan = planAt(path, plans) !== null || MAIN_PLAN_FILE.test(path);
		const lint = lintOn && wc.linters.some((l) => l.ext.includes(extname(path)));
		// The call's refusal first: protected files, the sub rules and the redaction placeholder, judged on the real change.
		const need = isPlan || lint || sub;
		const was = need && before ? before.toString("utf8") : null;
		const after = need ? textOf(path) : null;
		const why = changeRefusal(path, was, after, ctx, cfg);
		if (why) return refuse(c, why);
		// A stat-only before (an untracked file) is not restorable: a plan is refused; a lint file is judged as all-new content.
		if (before === undefined && isPlan) return refuse(c, `cannot restore ${path}: its before state is not in the snapshot; the call is refused`);
		if (before === undefined && !lint) return;
		if (isPlan) {
			const d = checkPlanEdit({ path, before: was ?? "", after: after ?? "", agent: who.agent, agentId: who.agentId, own: ownInputText(call.input) }, cfg);
			if (!d.allow) return refuse(c, d.reason);
			if (d.rewrite) out.rewrites.push(d.rewrite);
			if (d.note) out.notes.push(d.note);
			out.planEdits.push({ path, before: was ?? "", after: after ?? "" });
			return;
		}
		if (!lintOn) return;
		const r = checkWrite(path, was, after, wc);
		if (!r.allow) return refuse(c, r.reason ?? `write-check: ${path} refused`);
		if (r.note) out.logs.push(r.note);
		if (r.deferred) out.deferred.push({ path, before: was, note: r.note });
	};
	for (const c of changes) {
		if (c.walked) for (const w of c.walked) judgePath(c, w.path, null);
		else judgePath(c, c.path, beforeOf(snap, c));
	}
	// A sub's plan blockers judge the changed paths each plan covers, as the pre-tool check judged the paths a call named.
	if (sub) {
		const all = changes.flatMap(pathsOf);
		for (const plan of plans) {
			const hit = all.filter((p) => !isOrchestrationPath(p, plans, cfg.paths.queue_index) && planCovers(plan, p, plans));
			if (!hit.length) continue;
			const why = coveredRefusal(plan, hit, all, ctx, cfg, addedLines(changes, snap, hit));
			if (why) for (const c of changes) if (pathsOf(c).some((p) => hit.includes(p))) refuse(c, why);
		}
	}
	// Main's edit window (plan 20261212_0634 P3): a call that really changed project files counts once,
	// and a call past the limit is refused and restored. A failed call, or one another rule refused, counts nothing.
	if (who.agent === "main" && !failed && out.reasons.length === 0) {
		// A project file reached through a symlink, or named by its link spelling, counts: isProjectPath judges both forms.
		const spaces = projectSpaces(cfg);
		const files = changes.flatMap(pathsOf).filter(p => !freeExt(cfg).test(p) && isProjectPath(p, cfg, spaces));
		if (files.length) {
			const { why, note } = countEdit(call.tool, files, cfg);
			if (note) out.notes.push(note);
			if (why) {
				const d = tuned({ allow: false, reason: why }, cfg);
				if (d.allow) {
					if (d.reason) out.notes.push(d.reason);
				} else {
					out.reasons.push(why);
					log(cfg.paths.guard_log, `BLOCK tool=${call.tool} after ${files.length} project-file change(s): ${files.join(",")} rule=main.edit-window`);
					for (const c of changes) if (!refused.includes(c) && pathsOf(c).some((p) => files.includes(p))) refused.push(c);
				}
			}
		}
	}
	return { refused, out };
}

// Guard rules over one call's paths (plan 20261212_0634 P2b): protected files,
// the planner and review scope, the call budget, the redaction placeholder, and the plan blockers. The
// pre-tool checks (tool.ts) and the post-tool judgement of real changed paths both use them.

/** The caller a rule judges: who it is, what it ran, its call count and cap, its staffing binding and the active plans. */
export interface CallCtx {
	agent: ToolEvent["agent"];
	agentId: string;
	tool: string;
	input: Record<string, unknown>;
	cwd: string;
	calls: number;
	cap: number;
	bound: HelperPlan | null;
	plans: Plan[];
}

/** What a blocker script receives: the call's tool, input, cwd and agent. */
export type BlockerCall = Pick<ToolEvent, "tool" | "input" | "cwd" | "agent"> & { writes?: string[]; added?: string };

// The files that may hold the placeholder: the one that produces it and the tests that exercise it.
const PLACEHOLDER_FILES = [/\/src\/core\/secret-redact\.ts$/, /\/tests\/secret-redact[^/]*\.test\.ts$/];

/** The first protected guard path among `paths`, or null. */
export function protectedHit(paths: string[], cfg: Config): string | null {
	const hit = queueProtectedHit(paths, cfg.paths);
	if (hit) return hit;
	for (const p of paths) {
		for (const raw of cfg.guards.protected) {
			const g = expandHome(raw);
			if (g.endsWith("/") ? p.startsWith(g) || `${p}/` === g : p === g) return p;
		}
		// The user's config file and the configured notify secret files are guard surface too:
		// an agent that could rewrite them could point notify at its own webhook.
		if (notifyProtectedPaths(cfg).includes(p)) return p;
	}
	return null;
}

/** The refusal text for a write to a protected guard file. */
export function protectedText(hit: string, cfg: Config): string {
	// The plan index (plan 20261031_0911 P2) is guard surface like the rest, but unlike the
	// others an agent has a sanctioned way to change it: the queue add/move CLI through
	// writeIndex. Name it, so the refusal says what to do instead of naming the unlock.
	const viaQueue = hit === cfg.paths.queue_index ? ` Plans enter the index or move within it through \`neurastream queue add\` / \`neurastream queue move\`.` : "";
	return `plan-guard: ${hit} is a protected guard file. Only the owner changes it (unlock: \`touch ${cfg.paths.unlock}\` in a terminal${
		cfg.guards.chat_unlock ? `, or type \`unlock ${cfg.guards.unlock_minutes}\` in chat` : ""
	}, valid ${cfg.guards.unlock_minutes} min).${viaQueue}`;
}

/** The guard names the raw-input refusal looks for: stat-only guard files, notify files and guards.protected for every judged call; the queue store dir and the installed package surface for non-shell calls only. */
function rawNames(cfg: Config): { always: string[]; nonShell: string[] } {
	const code = guardCodePaths(cfg.paths);
	const nonShell = [`${cfg.paths.queue_state.replace(/\/$/, "")}/`, ...packagePaths()];
	const always = [...protectedPaths(cfg.paths).filter(p => !code.includes(p) && !nonShell.includes(p)), ...cfg.guards.protected.map(p => expandHome(p)), ...notifyProtectedPaths(cfg)];
	return { always, nonShell };
}

/** A path's spellings in raw text: absolute, and the home-relative forms `~/`, `$HOME/` and `${HOME}/`. */
function spellings(abs: string, home: string): string[] {
	if (!abs.startsWith(`${home}/`)) return [abs];
	const rel = abs.slice(home.length + 1);
	return [abs, `~/${rel}`, `$HOME/${rel}`, `\${HOME}/${rel}`];
}

const NAME_BEFORE = /[A-Za-z0-9._/+@~-]/;
const NAME_AFTER = /[A-Za-z0-9._+@~-]/;

/** Whether raw text spells a guard name. A dir name ("/" suffix) matches as a substring; any other name only as a whole path element: `<dir>/neurastream-x` and `<other>/<dir>/neurastream` do not hit, while `<dir>/neurastream/…` does (writes into it). */
function spelledIn(text: string, name: string): boolean {
	if (name.endsWith("/")) return text.includes(name);
	for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
		if (!NAME_BEFORE.test(text[i - 1] ?? "") && !NAME_AFTER.test(text[i + name.length] ?? "")) return true;
	}
	return false;
}

/** The first guard name the raw input spells (see spelledIn), or null. */
export function rawProtectedHit(tool: string, input: Record<string, unknown>, cfg: Config): string | null {
	const text = JSON.stringify(input);
	const names = rawNames(cfg);
	const set = cfg.guards.shell_tools.includes(tool) ? names.always : [...names.always, ...names.nonShell];
	for (const g of set) if (spellings(g, cfg.paths.home).some(s => spelledIn(text, s))) return g;
	return null;
}

/** Runs a plan's blocker scripts on the covered paths; the first failing one's reason, or null. */
export function runBlockers(plan: Plan, hit: string[], e: BlockerCall, cfg: Config, bound: HelperPlan | null): string | null {
	// A caller staffed on a different plan (staffing.json holds the task names, keyed by agentId)
	// only grazes this plan (I-20261028-111): its path blockers must judge the covered paths,
	// not every path the command names.
	const foreign = bound !== null && bound.role !== "ambiguous" && !bound.plans.includes(plan.file);
	for (const b of plan.blockers) {
		try {
			execFileSync(b.script, b.args, {
				input: JSON.stringify({ tool: e.tool, input: e.input, cwd: e.cwd, agent: e.agent, repo: plan.repo, plan: plan.file, paths: hit, writes: e.writes, added: e.added, ...(foreign ? { foreign: true } : {}) }),
				encoding: "utf8",
				timeout: cfg.guards.blocker_timeout_ms,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (err) {
			// P5c (plan 20261031_1207): the deny names the hit paths and the script's own output
			// (stdout+stderr, first 300 chars) so the worker can fix the named file instead of
			// retrying blind; the Error message is the last resort for a script with no output.
			const stdout = typeof err === "object" && err !== null && "stdout" in err && typeof err.stdout === "string" ? err.stdout.trim() : "";
			const stderr = typeof err === "object" && err !== null && "stderr" in err && typeof err.stderr === "string" ? err.stderr.trim() : "";
			const message = err instanceof Error ? err.message : String(err);
			const detail = `${stdout}\n${stderr}`.trim().slice(0, 300);
			const why = detail || `${basename(b.script)} failed (${message})`;
			return `blocked by plan ${basename(plan.file)} (${hit.join(", ")}): ${why}`;
		}
	}
	return null;
}

/**
 * The refusal for one really changed path, or null. `before` and `after` are its text (null when
 * not read or absent). Protected files apply to Main and subs; the other rules to subs only.
 */
/** Main's rollover note: a path that is a .md directly in <state>/rollover/ (the unattended note turn). */
export function isRolloverNote(p: string, cfg: Config): boolean {
	return extname(p) === ".md" && dirname(resolve(p)) === join(mainStateDir(cfg), "rollover");
}

export function changeRefusal(p: string, before: string | null, after: string | null, ctx: CallCtx, cfg: Config): string | null {
	const rolloverNote = ctx.agent === "main" && ctx.tool === "write" && isRolloverNote(p, cfg);
	if (cfg.guards.write_tools.includes(ctx.tool) && unlockUntilMs(cfg) === null && protectedHit([p], cfg) !== null && !rolloverNote)
		return `${protectedText(p, cfg)} [rule tool.protected]`;
	if (ctx.agent !== "sub") return null;
	const isPlan = planAt(p, ctx.plans) !== null;
	const abs = resolve(p);
	const yours = ctx.bound && ctx.bound.role !== "ambiguous" ? ctx.bound.plans.map(x => resolve(x)) : [];
	const delegated = currentPlanner(cfg) === "delegated";
	// planner mode P2: while delegated, a bound name writes its own plans only. Binding is
	// staffing.json alone (planner, review or implementer); a name bound on two roles is refused.
	if (delegated && MAIN_PLAN_FILE.test(p)) {
		if (ctx.bound?.role === "ambiguous")
			return `plan-guard: planner is delegated — ${ctx.agentId} is bound to ${ctx.bound.plans.join(", ")} with a planner or review role; one role per name. [rule sub.rule]`;
		if (!yours.includes(abs))
			return `plan-guard: planner is delegated — ${p} is not your plan (yours: ${yours.join(", ") || "none"}); report what you need in your own plan's ## Progress. [rule sub.rule]`;
	}
	const audit = ctx.bound?.role === "audit";
	const only = audit || ctx.bound?.role === "review" ? ctx.bound?.plans[0] : undefined;
	if (ctx.calls >= ctx.cap && !isPlan && !(audit && only !== undefined && abs === resolve(only)))
		return `plan-guard: call budget spent (${ctx.calls}/${ctx.cap}). Only reading and editing your plan's "## Progress" is allowed now: write what you did, what is verified, what is next, then end your run. [rule sub.rule]`;
	if (only !== undefined && abs !== resolve(only)) return `plan-guard: ${audit ? "audit" : "review"} spawn ${ctx.agentId} may ${audit ? "write only its report" : "edit only its plan"} ${only}. [rule tool.review-lock]`;
	if (isOrchestrationPath(p, ctx.plans, cfg.paths.queue_index)) {
		if (!isPlan && !(delegated && yours.includes(abs))) return `plan-guard: ${p} belongs to Main (main index / blocker script); read it, never change it. Report instead. [rule sub.rule]`;
		if (isPlan && ctx.tool !== "write" && ctx.tool !== "edit")
			return `plan-guard: ${p} is a plan file: change its "## Progress" section only with the edit or write tool. [rule sub.rule]`;
	}
	// The read tool's placeholder is never a real value: a sub may not write it into a file.
	if (after !== null && after.includes(PLACEHOLDER) && !(before ?? "").includes(PLACEHOLDER) && !PLACEHOLDER_FILES.some(rx => rx.test(p)))
		return "plan-guard: this is the read tool's redaction placeholder, not the real value; re-read the file raw or keep the original line [rule sub.rule]";
	return null;
}

/** The lines the covered changes added: each after line with no matching before line (a multiset difference). A new dir's files and a stat-only before count whole. */
function addedLines(changes: Change[], snap: Taken, hit: string[]): string {
	const added: string[] = [];
	for (const c of changes) {
		const afters = c.walked
			? c.walked.filter((w) => hit.includes(w.path)).map((w) => textOf(w.path))
			: hit.includes(c.path) ? [c.afterBytes ? c.afterBytes.toString("utf8") : textOf(c.path)] : [];
		if (!afters.length) continue;
		const before = new Map<string, number>();
		const old = c.walked ? null : beforeOf(snap, c);
		if (old) for (const l of old.toString("utf8").split("\n")) before.set(l, (before.get(l) ?? 0) + 1);
		for (const text of afters) {
			if (text === null) continue;
			for (const l of text.split("\n")) {
				const n = before.get(l) ?? 0;
				if (n > 0) before.set(l, n - 1);
				else added.push(l);
			}
		}
	}
	return added.join("\n");
}

/**
 * The refusal from one plan's checks over the changed paths it covers (`hit`), or null. An invalid
 * plan refuses code changes; repairing plan files skips the blockers.
 */
export function coveredRefusal(plan: Plan, hit: string[], changedPaths: string[], ctx: CallCtx, cfg: Config, added: string): string | null {
	if (changedPaths.every(p => planAt(p, ctx.plans) !== null)) return null;
	if (plan.errors.length) return `plan-guard: plan ${plan.file} is invalid (${plan.errors.join("; ")}). Stop and report to Main. [rule sub.rule]`;
	const why = runBlockers(plan, hit, { ...ctx, writes: hit, added }, cfg, ctx.bound);
	return why === null ? null : `plan-guard: ${why} [rule sub.rule]`;
}
