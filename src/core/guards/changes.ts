// Change snapshots (plan 20261212_0634 P1; design: Caps, Copy set, Store modes, Restore safety).
// A judged call is saved before it runs and taken after it: the diff is what the call really changed in
// the worktree roots and the named guard files, and a refused change is undone from the store.
// Every store access runs under one lock beside the store dir: `<queue_state>/change-snapshots.lock`.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { withFileLock, writeAtomicSync } from "../file-lock.ts";
import { globMatch } from "../trace-actions.ts";

/** Per file: a larger file keeps its stat key only ("not restorable"). */
export const CAP_FILE = 1 << 20;
/** Per call: bytes copied into the store across all copied files; the rest are stat only. */
export const CAP_CALL = 4 << 20;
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
	secretGlobs: string[];
	home: string;
}

export interface RootState {
	top: string;
	head: string | null;
	/** Untracked entries (`??`) at snapshot time; a dir ends with "/". */
	untracked: string[];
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
	const r = spawnSync("git", args, { cwd, encoding: "buffer", maxBuffer: 1 << 30 });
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

/** Regular files under dir, no symlink follow, sorted by name. */
function walkFiles(dir: string, out: string[] = []): string[] {
	for (const ent of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
		const p = join(dir, ent.name);
		if (ent.isDirectory()) walkFiles(p, out);
		else if (ent.isFile()) out.push(p);
	}
	return out;
}

/** A named entry: a dir ("/" suffix) stands for its files. */
function expand(entry: string): string[] {
	return entry.endsWith("/") ? walkFiles(entry) : [entry];
}

interface Status {
	dirty: string[];
	untracked: string[];
}

/** `git status -z`: records `XY path\0`, paths relative to the top; `--no-renames` keeps one record per path. Ignored files are not listed. */
function statusOf(top: string): Status {
	const out = git(top, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"]);
	const status: Status = { dirty: [], untracked: [] };
	for (const rec of (out ?? Buffer.alloc(0)).toString("utf8").split("\0")) {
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

/** Re-derives the scope's worktrees: one per top, with HEAD, untracked entries, dirty and tracked absolute paths. */
function scanRoots(scope: Scope): Scan {
	const scan: Scan = { roots: [], dirty: new Set(), tracked: new Set() };
	for (const dir of scope.roots) {
		const top = gitText(dir, ["rev-parse", "--show-toplevel"]);
		if (!top || scan.roots.some((r) => r.top === top)) continue;
		const st = statusOf(top);
		scan.roots.push({ top, head: gitText(top, ["rev-parse", "--verify", "-q", "HEAD"]), untracked: st.untracked });
		for (const p of st.dirty) scan.dirty.add(join(top, p));
		for (const p of (git(top, ["ls-files", "-z"]) ?? Buffer.alloc(0)).toString("utf8").split("\0")) if (p) scan.tracked.add(join(top, p));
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
export function takeSnapshot(agent: string, key: string, scope: Scope, now = Date.now()): Taken {
	const scan = scanRoots(scope);
	const ctx: Ctx = { ...scan, scope, bytes: new Map(), left: CAP_CALL };
	const files: Record<string, Fact> = {};
	for (const entry of scope.copy) for (const abs of expand(entry)) files[abs] ??= factFor(abs, true, ctx);
	for (const entry of scope.stat) for (const abs of expand(entry)) files[abs] ??= factFor(abs, false, ctx);
	for (const abs of scan.dirty) files[abs] ??= factFor(abs, true, ctx);
	for (const r of scan.roots) for (const u of r.untracked) if (!u.endsWith("/")) files[join(r.top, u)] ??= factFor(join(r.top, u), false, ctx);
	return { agent, key, id: randomUUID(), at: now, roots: scan.roots, named: [...scope.copy, ...scope.stat], files, taken: false, bytes: ctx.bytes };
}

const ABSENT: Fact = { t: "absent" };

/** Paths that differ between two commits of one worktree (names only). */
function namesBetween(top: string, from: string, to: string): string[] {
	const out = gitText(top, ["diff", "--name-only", "-z", from, to]);
	return out ? out.split("\0").filter(Boolean) : [];
}

/** A path the snapshot does not list was clean at snapshot time: in the snapshot HEAD tree it is HEAD, anything else absent. */
function unlistedBefore(abs: string, snap: Taken): Fact {
	const root = rootFor(abs, snap.roots);
	if (!root?.head) return ABSENT;
	const listed = gitText(root.top, ["ls-tree", "-z", "--name-only", root.head, "--", relative(root.top, abs)]);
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

/** A commit by the call (author time at or after the snapshot second, merges excluded) that touches the path in from..to. */
function committedInCall(top: string, from: string, to: string, rel: string, floor: number): boolean {
	const out = gitText(top, ["log", "--no-merges", "--format=%at", `${from}..${to}`, "--", rel]);
	return (out ?? "").split("\n").some((t) => Number(t) >= floor);
}

/** Whether a path differs from its before fact. A pull, fast-forward or rebase that moved HEAD without a commit by the call is not a change. */
function changed(abs: string, b: Fact, a: Fact, ctx: Ctx, prior: RootState | undefined, floor: number): boolean {
	if (b.t === "head" && ctx.dirty.has(abs)) return true;
	const root = rootFor(abs, ctx.roots);
	const h0 = prior?.head ?? null;
	const h1 = root?.head ?? null;
	if (h0 !== h1 && root && h0 && h1 && committedInCall(root.top, h0, h1, relative(root.top, abs), floor)) return true;
	if (b.t === "head" || a.t === "head") return h0 === h1 && a.t !== b.t;
	if (b.t === "absent") return a.t !== "absent";
	return a.t === "absent" || a.key !== b.key || a.mode !== b.mode;
}

/** Diff of a taken snapshot against the worktree now: changed paths plus new untracked dirs (walked). Named and dirty files are the candidates, plus snapshot files. Not restored. */
export function diffSnapshot(snap: Taken, scope: Scope): Change[] {
	const ctx: Ctx = { ...scanRoots(scope), scope, bytes: new Map(), left: CAP_CALL };
	const prior = new Map(snap.roots.map((r) => [r.top, new Set(r.untracked)]));
	const copy = new Set(scope.copy.flatMap(expand));
	const floor = Math.floor(snap.at / 1000);
	const cands = new Set<string>([...Object.keys(snap.files), ...ctx.dirty, ...[...scope.copy, ...scope.stat].flatMap(expand)]);
	const newDirs: string[] = [];
	for (const r of ctx.roots) {
		const was = snap.roots.find((s) => s.top === r.top)?.head;
		if (was && r.head && was !== r.head) for (const p of namesBetween(r.top, was, r.head)) cands.add(join(r.top, p));
		const old = prior.get(r.top) ?? new Set<string>();
		for (const u of r.untracked) {
			if (old.has(u)) continue;
			if (u.endsWith("/")) newDirs.push(join(r.top, u));
			else cands.add(join(r.top, u));
		}
	}
	const changes: Change[] = [];
	for (const d of newDirs) {
		const st = lstatSync(d);
		const walked = walkFiles(d).flatMap((p) => {
			const s = lstatSync(p, { throwIfNoEntry: false });
			return s ? [{ path: p, key: statKey(s) }] : [];
		});
		changes.push({ path: d, before: ABSENT, after: { t: "stat", key: statKey(st), mode: st.mode & 0o777 }, walked });
	}
	for (const abs of cands) {
		if (newDirs.some((d) => abs.startsWith(d))) continue;
		const before = snap.files[abs] ?? unlistedBefore(abs, snap);
		if (!changed(abs, before, factFor(abs, false, ctx), ctx, rootFor(abs, snap.roots), floor)) continue;
		const out: Ctx = { ...ctx, bytes: new Map(), left: CAP_CALL };
		const after = factFor(abs, copy.has(abs) || ctx.dirty.has(abs), out);
		changes.push({ path: abs, before, after, afterBytes: after.t === "blob" ? out.bytes.get(after.id) : undefined });
	}
	return changes.toSorted((x, y) => x.path.localeCompare(y.path));
}

/** Result of one refused change: `not restored` names a path the call is refused for; `skipped` was not written because another change failed. */
export interface Applied {
	path: string;
	action: "restored" | "removed" | "not restored" | "skipped";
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
function prepare(c: Change, snap: Taken, bases: string[], entries: Set<string>): Step | null {
	if (!safePath(c.path, bases, entries)) return null;
	if (c.before.t === "absent") return removeStep(c);
	const r = restoreOf(c.before, c.path, snap);
	if (!r) return null;
	return () => {
		if (lstatSync(c.path, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(c.path);
		writeAtomicSync(c.path, r.bytes, r.mode);
		return "restored";
	};
}

/** Applies the refused changes of a call. Validates the snapshot and every change first; if any fails, nothing is written. Blob bytes come from `snap.bytes` (verified by takeSaved). */
export function applyChangeDecision(snap: Taken, scope: Scope, refused: Change[]): Applied[] {
	const scan = scanRoots(scope);
	const entries = new Set([...scope.copy, ...scope.stat]);
	const dirs = [...entries].filter((e) => e.endsWith("/"));
	const bases = [...scan.roots.map((r) => r.top), ...dirs.map((d) => d.slice(0, -1))];
	const prefixes = [...scan.roots.map((r) => `${r.top}${sep}`), ...dirs];
	const tops = new Set(scan.roots.map((r) => r.top));
	const lexical = (p: string): boolean => isAbsolute(p) && !p.split(sep).includes("..") && (entries.has(p) || prefixes.some((x) => p.startsWith(x)));
	const valid = snap.roots.every((r) => tops.has(r.top)) && snap.named.every((n) => entries.has(n)) && Object.keys(snap.files).every(lexical);
	if (!valid) return refused.map((c) => ({ path: c.path, action: "not restored" }));
	const steps: Array<[string, Step]> = [];
	for (const c of refused) {
		const step = lexical(c.path) ? prepare(c, snap, bases, entries) : null;
		if (!step) return refused.map((r) => ({ path: r.path, action: r.path === c.path ? "not restored" : "skipped" }));
		steps.push([c.path, step]);
	}
	return steps.map(([path, step]) => ({ path, action: step() }));
}

/** After a call: each untaken entry of the same agent that holds a changed file starts from that file's after state (its blob written first). Dir changes are not rebased. */
export function rebasePending(stateDir: string, agent: string, allowed: Change[]): void {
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
				if (e.taken || e.agent !== agent) continue;
				for (const c of moves) {
					if (!(c.path in e.files)) continue;
					e.files[c.path] = c.after;
					touched = true;
				}
			}
			if (touched) writeCall(file, list);
		}
	});
}
