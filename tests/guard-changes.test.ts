import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolEvent } from "../src/core/adapter";
import { loadConfig } from "../src/core/config";
import { plannerFile } from "../src/core/autonomy";
import { applyChangeDecision, callKey, CAP_UNTRACKED, type CallCtx, changeRefusal, diffSnapshot, dropSaved, gcSnapshots, protectedHit, rawProtectedHit, rebasePending, saveSnapshot, takeSaved, takeSnapshot, type Change, type Scope, type Unjudged } from "../src/core/guards/changes";
import type { HelperPlan } from "../src/core/guards/state";
import { nowSec } from "../src/core/clock";
import { checkTool, postTool, reviewHash, saveCall, writeWindow } from "../src/core/guards";
import { PLACEHOLDER } from "../src/core/secret-redact";
import { BUILTIN_SECRET_GLOBS } from "../src/core/trace-actions";

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const HOUR = 3600_000;

function callSetup() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "neurastream-home-")));
	dirs.push(home);
	const cfg = loadConfig({ home });
	const ctx = (over: Partial<CallCtx> = {}): CallCtx => ({ agent: "sub", agentId: "X", tool: "write", input: {}, cwd: home, calls: 0, cap: 100, bound: null, plans: [], ...over });
	return { home, cfg, ctx };
}

describe("changeRefusal", () => {
	test("a sub may not add the read tool's placeholder to a file; the producer and an existing placeholder are exempt", () => {
		const { home, cfg, ctx } = callSetup();
		const after = `key = ${PLACEHOLDER}generic-secret]`;
		const file = join(home, "projects/app/src/config.ts");
		expect(changeRefusal(file, null, after, ctx(), cfg)).toMatch(/redaction placeholder/);
		expect(changeRefusal(file, after, after, ctx(), cfg)).toBeNull();
		expect(changeRefusal(join(home, "src/core/secret-redact.ts"), null, after, ctx(), cfg)).toBeNull();
	});

	test("a sub at its call cap may not change a file that is not its plan", () => {
		const { home, cfg, ctx } = callSetup();
		const file = join(home, "projects/app/src/a.ts");
		expect(changeRefusal(file, null, "x", ctx({ calls: 100, cap: 100 }), cfg)).toMatch(/call budget spent \(100\/100\)/);
		expect(changeRefusal(file, null, "x", ctx({ calls: 99, cap: 100 }), cfg)).toBeNull();
	});

	test("a review spawn may change only its own plan", () => {
		const { home, cfg, ctx } = callSetup();
		const plan = join(home, "docs/plans/20261212_0634_review.md");
		const bound = { role: "review", plans: [plan] } as HelperPlan;
		expect(changeRefusal(join(home, "projects/app/src/a.ts"), null, "x", ctx({ bound }), cfg)).toMatch(/review spawn X may edit only its plan/);
		expect(changeRefusal(plan, null, "x", ctx({ bound }), cfg)).toBeNull();
	});

	test("an audit may change only its report, also at its call cap", () => {
		const { home, cfg, ctx } = callSetup();
		const report = join(home, "projects/app/docs/reports/20261224_1015_audit_report.md");
		const bound = { role: "audit", plans: [report] } as HelperPlan;
		expect(changeRefusal(join(home, "projects/app/src/a.ts"), null, "x", ctx({ bound }), cfg)).toMatch(/audit spawn X may write only its report/);
		expect(changeRefusal(report, null, "x", ctx({ bound, calls: 100, cap: 100 }), cfg)).toBeNull();
	});

	test("a protected guard file refuses a write by Main; Main's shell calls are not judged here", () => {
		const { cfg, ctx } = callSetup();
		expect(changeRefusal(cfg.paths.queue_index, null, "x", ctx({ agent: "main", tool: "write" }), cfg)).toMatch(/protected guard file/);
		expect(changeRefusal(cfg.paths.queue_index, null, "x", ctx({ agent: "main", tool: "bash" }), cfg)).toBeNull();
	});
});

// protectedPaths reads $HOME for the owner's config and git-secret-gate paths, and the raw
// spellings are built from the config home: the two must be the same directory for these tests.
function homeSetup() {
	const s = callSetup();
	process.env.HOME = s.home;
	return s;
}

describe("protectedHit and rawProtectedHit", () => {
	const savedHome = process.env.HOME;
	afterEach(() => {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
	});

	test("the snapshot store under queue_state is protected", () => {
		const { cfg } = homeSetup();
		expect(protectedHit([join(cfg.paths.queue_state, "change-snapshots", "x.json")], cfg)).not.toBeNull();
	});

	test("raw input that spells a guard file, absolute or home-relative, is named", () => {
		const { home, cfg } = homeSetup();
		const store = join(cfg.paths.queue_state, "change-snapshots", "blobs", "abc");
		// The queue store is a non-shell raw name: a shell command's store write is judged by its target.
		expect(rawProtectedHit("write", { path: store }, cfg)).not.toBeNull();
		expect(rawProtectedHit("bash", { command: "cat ~/.config/git-secret-gate/key" }, cfg)).not.toBeNull();
		expect(rawProtectedHit("bash", { command: "cat $HOME/.config/neurastream/config.yml" }, cfg)).not.toBeNull();
		expect(rawProtectedHit("bash", { command: `ls ${join(home, "projects/app")}` }, cfg)).toBeNull();
	});

	test("a guard file name matches only as a whole path: a longer name that starts with it is not the guard", () => {
		const { cfg } = homeSetup();
		expect(rawProtectedHit("bash", { command: "cat ~/.config/neurastream/config.yml" }, cfg)).not.toBeNull();
		expect(rawProtectedHit("bash", { command: "cat ~/.config/neurastream/config.yml.bak" }, cfg)).toBeNull();
	});

	test("checkTool refuses a Main shell command that names a guard file", () => {
		const { home, cfg } = homeSetup();
		const store = join(cfg.paths.queue_state, "change-snapshots", "blobs", "abc");
		for (const command of [`echo x > ${store}`, "cat ~/.config/git-secret-gate/key"]) {
			const e: ToolEvent = { tool: "bash", input: { command }, cwd: home, agent: "main", agentId: "M", calls: 0, paths: [], command };
			const d = checkTool(e, cfg);
			expect(d.allow).toBe(false);
			expect(d.reason).toMatch(/protected guard file/);
		}
	});

	test("checkTool allows prose writes and eval cells that only mention a protected path, while still refusing real writes to it", () => {
		const { home, cfg } = homeSetup();
		const store = join(cfg.paths.queue_state, "change-snapshots", "blobs", "abc");
		const cfgFile = join(home, ".config", "neurastream", "config.yml");
		const planDraft = join(home, "projects", "app", "docs", "plans", "draft.md");

		// Prose write whose content mentions protected paths is allowed.
		const draftWrite = checkTool(
			{ tool: "write", input: { path: planDraft, content: `Mentions ${store} and ${cfgFile}` }, cwd: home, agent: "main", agentId: "M", calls: 0, paths: [planDraft], command: "" },
			cfg,
		);
		expect(draftWrite.allow).toBe(true);

		// Eval cell whose code contains a protected path in a string is allowed.
		const evalProse = checkTool(
			{ tool: "eval", input: { code: `const s = ${JSON.stringify(store)}; const c = ${JSON.stringify(cfgFile)}; console.log(s, c);` }, cwd: home, agent: "main", agentId: "M", calls: 0, paths: [], command: "" },
			cfg,
		);
		expect(evalProse.allow).toBe(true);

		// Write whose target IS the protected path is still refused.
		const realWrite = checkTool(
			{ tool: "write", input: { path: cfgFile, content: "x" }, cwd: home, agent: "main", agentId: "M", calls: 0, paths: [cfgFile], command: "" },
			cfg,
		);
		expect(realWrite.allow).toBe(false);
		expect(realWrite.reason).toMatch(/protected guard file/);

		// Eval cell that actually writes to the protected path is still refused.
		const evalWrite = checkTool(
			{ tool: "eval", input: { code: `writeFileSync(${JSON.stringify(cfgFile)}, "x")` }, cwd: home, agent: "main", agentId: "M", calls: 0, paths: [], command: "" },
			cfg,
		);
		expect(evalWrite.allow).toBe(false);
		expect(evalWrite.reason).toMatch(/protected guard file/);
	});
});

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
	const r = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...env },
	});
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}

function fixture() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "neurastream-home-")));
	dirs.push(home);
	const repo = join(home, "repo");
	mkdirSync(repo);
	git(repo, ["init", "-q", "-b", "main"]);
	writeFileSync(join(repo, "tracked.txt"), "v1\n");
	writeFileSync(join(repo, ".gitignore"), "*.log\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-qm", "init"]);
	const scope = (over: Partial<Scope> = {}): Scope => ({ roots: [repo], copy: [], stat: [], store: join(home, "state", "change-snapshots"), secretGlobs: [...BUILTIN_SECRET_GLOBS], home, ...over });
	return { home, repo, state: join(home, "state"), scope, tracked: join(repo, "tracked.txt") };
}

const paths = (changes: Change[]): string[] => changes.map((c) => c.path);

describe("diff", () => {
	test("a dirty tracked file is a change; an untouched file is not", () => {
		const f = fixture();
		const snap = takeSnapshot("A", "k", f.scope());
		writeFileSync(f.tracked, "v2\n");
		expect(paths(diffSnapshot(snap, f.scope()))).toEqual([f.tracked]);
	});

	test("a commit made by the call is a change; a fast-forward that moves HEAD is not", () => {
		const commit = fixture();
		const snap = takeSnapshot("A", "k", commit.scope());
		writeFileSync(commit.tracked, "v2\n");
		git(commit.repo, ["commit", "-qam", "edit"]);
		expect(paths(diffSnapshot(snap, commit.scope()))).toEqual([commit.tracked]);

		const ff = fixture();
		const old = Math.floor((Date.now() - HOUR) / 1000);
		const oldDate = { GIT_AUTHOR_DATE: `@${old}`, GIT_COMMITTER_DATE: `@${old}` };
		git(ff.repo, ["checkout", "-q", "-b", "side"]);
		writeFileSync(join(ff.repo, "other.txt"), "o\n");
		git(ff.repo, ["add", "other.txt"]);
		git(ff.repo, ["commit", "-qm", "side"], oldDate);
		git(ff.repo, ["checkout", "-q", "main"]);
		const before = takeSnapshot("A", "k", ff.scope());
		git(ff.repo, ["merge", "-q", "--ff-only", "side"]);
		expect(diffSnapshot(before, ff.scope())).toEqual([]);
	});

	test("a rename is a delete plus an add", () => {
		const f = fixture();
		const snap = takeSnapshot("A", "k", f.scope());
		git(f.repo, ["mv", "tracked.txt", "renamed.txt"]);
		expect(paths(diffSnapshot(snap, f.scope())).toSorted()).toEqual([f.tracked, join(f.repo, "renamed.txt")].toSorted());
	});

	test("ignored files are not seen", () => {
		const f = fixture();
		const snap = takeSnapshot("A", "k", f.scope());
		expect(snap.files[join(f.repo, "x.log")]).toBeUndefined();
		writeFileSync(join(f.repo, "x.log"), "noise\n");
		expect(diffSnapshot(snap, f.scope())).toEqual([]);
	});

	test("a new untracked dir is one change; a file added after the walk survives a refusal", () => {
		const f = fixture();
		const snap = takeSnapshot("A", "k", f.scope());
		mkdirSync(join(f.repo, "n"));
		writeFileSync(join(f.repo, "n", "a.txt"), "a\n");
		writeFileSync(join(f.repo, "n", "b.txt"), "b\n");
		const changes = diffSnapshot(snap, f.scope());
		expect(paths(changes)).toEqual([`${join(f.repo, "n")}/`]);
		writeFileSync(join(f.repo, "n", "c.txt"), "concurrent\n");
		expect(applyChangeDecision(snap, f.scope(), changes)).toEqual([{ path: `${join(f.repo, "n")}/`, action: "removed" }]);
		expect(existsSync(join(f.repo, "n", "a.txt"))).toBe(false);
		expect(existsSync(join(f.repo, "n", "c.txt"))).toBe(true);
	});

	test("a tracked file committed by the call is restored from the snapshot-time HEAD", () => {
		const f = fixture();
		const snap = takeSnapshot("A", "k", f.scope());
		writeFileSync(f.tracked, "v2\n");
		git(f.repo, ["commit", "-qam", "edit"]);
		const changes = diffSnapshot(snap, f.scope());
		expect(applyChangeDecision(snap, f.scope(), changes)).toEqual([{ path: f.tracked, action: "restored" }]);
		expect(readFileSync(f.tracked, "utf8")).toBe("v1\n");
	});

	test("a dirty binary tracked file is restored byte for byte from the store", () => {
		const f = fixture();
		const bin = join(f.repo, "bin.dat");
		writeFileSync(bin, Buffer.from([0, 1, 2]));
		git(f.repo, ["add", "bin.dat"]);
		git(f.repo, ["commit", "-qm", "bin"]);
		const dirty = Buffer.from([9, 8, 7, 0, 255]);
		writeFileSync(bin, dirty);
		const snap = takeSnapshot("A", "k", f.scope());
		expect(snap.files[bin]?.t).toBe("blob");
		writeFileSync(bin, Buffer.from([1, 1]));
		const changes = diffSnapshot(snap, f.scope());
		expect(applyChangeDecision(snap, f.scope(), changes)).toEqual([{ path: bin, action: "restored" }]);
		expect(readFileSync(bin)).toEqual(dirty);
	});

	test("named untracked files are restored from their blob, in the repo and outside it", () => {
		const f = fixture();
		const plan = join(f.repo, "plan.md");
		const guard = join(f.home, "agent", "guard.md");
		mkdirSync(join(f.home, "agent"));
		writeFileSync(plan, "P1\n");
		writeFileSync(guard, "G1\n");
		const scope = f.scope({ copy: [plan, guard] });
		const snap = takeSnapshot("A", "k", scope);
		writeFileSync(plan, "P2 changed\n");
		writeFileSync(guard, "G2 changed\n");
		const changes = diffSnapshot(snap, scope);
		expect(paths(changes).toSorted()).toEqual([guard, plan].toSorted());
		expect(applyChangeDecision(snap, scope, changes).map((a) => a.action)).toEqual(["restored", "restored"]);
		expect(readFileSync(plan, "utf8")).toBe("P1\n");
		expect(readFileSync(guard, "utf8")).toBe("G1\n");
	});

	test("a new untracked file is removed on refusal", () => {
		const f = fixture();
		const snap = takeSnapshot("A", "k", f.scope());
		writeFileSync(join(f.repo, "new.txt"), "new\n");
		const changes = diffSnapshot(snap, f.scope());
		expect(applyChangeDecision(snap, f.scope(), changes)).toEqual([{ path: join(f.repo, "new.txt"), action: "removed" }]);
		expect(existsSync(join(f.repo, "new.txt"))).toBe(false);
	});

	test("a file the call only brought into scope is not a change: queue add must not delete a planner's plan", () => {
		const f = fixture();
		const plan = join(f.home, "other", "docs", "plans", "20261214_1115_x.md");
		mkdirSync(join(f.home, "other", "docs", "plans"), { recursive: true });
		writeFileSync(plan, "planner text\n");
		const snap = takeSnapshot("A", "k", f.scope());
		// `neurastream queue add` indexes the plan: the post-call scope copies it, the file itself is untouched.
		const changes = diffSnapshot(snap, f.scope({ copy: [plan] }));
		expect(changes).toEqual([]);
		expect(applyChangeDecision(snap, f.scope({ copy: [plan] }), changes)).toEqual([]);
		expect(readFileSync(plan, "utf8")).toBe("planner text\n");
	});

	test("secret-glob files are never copied, even when named", () => {
		const f = fixture();
		const env = join(f.repo, ".env");
		const pem = join(f.repo, "x.pem");
		const creds = join(f.repo, "config", "credentials.json");
		mkdirSync(join(f.repo, "config"));
		writeFileSync(env, "S=1\n");
		writeFileSync(pem, "PEM\n");
		writeFileSync(creds, "{}\n");
		const dirtyPem = join(f.repo, "key.pem");
		writeFileSync(dirtyPem, "k1\n");
		git(f.repo, ["add", "key.pem"]);
		git(f.repo, ["commit", "-qm", "key"]);
		writeFileSync(dirtyPem, "k2\n");
		const snap = takeSnapshot("A", "k", f.scope({ copy: [env, pem, creds] }));
		expect(snap.bytes.size).toBe(0);
		for (const p of [env, pem, creds, dirtyPem]) expect(snap.files[p]?.t).toBe("stat");
	});

	test("an extra config secret glob adds to the built-in list", () => {
		const f = fixture();
		const vault = join(f.repo, "x.vault");
		writeFileSync(vault, "V\n");
		expect(takeSnapshot("A", "k", f.scope({ copy: [vault] })).files[vault]?.t).toBe("blob");
		const extra = takeSnapshot("A", "k", f.scope({ copy: [vault], secretGlobs: [...BUILTIN_SECRET_GLOBS, "**/*.vault"] }));
		expect(extra.files[vault]?.t).toBe("stat");
	});

	test("a named file over 1 MiB is stat only and not restorable", () => {
		const f = fixture();
		const big = join(f.repo, "big.bin");
		writeFileSync(big, Buffer.alloc(2 << 20, 1));
		const scope = f.scope({ copy: [big] });
		const snap = takeSnapshot("A", "k", scope);
		writeFileSync(big, "y");
		const changes = diffSnapshot(snap, scope);
		expect(snap.files[big]?.t).toBe("stat");
		expect(applyChangeDecision(snap, scope, changes)).toEqual([{ path: big, action: "not restored" }]);
	});

	test("dirty files past the 4 MiB per-call cap are stat only", () => {
		const f = fixture();
		const names = ["d1.bin", "d2.bin", "d3.bin", "d4.bin", "d5.bin"].map((n) => join(f.repo, n));
		for (const p of names) writeFileSync(p, "x\n");
		git(f.repo, ["add", "."]);
		git(f.repo, ["commit", "-qm", "dirs"]);
		for (const p of names) writeFileSync(p, Buffer.alloc(900 * 1024, 2));
		const snap = takeSnapshot("A", "k", f.scope());
		expect(names.slice(0, 4).map((p) => snap.files[p]?.t)).toEqual(["blob", "blob", "blob", "blob"]);
		expect(snap.files[names[4] as string]?.t).toBe("stat");
	});

	test("untracked notes are not copied; files inside an untracked dir are stat only", () => {
		const f = fixture();
		const notes = join(f.repo, "notes.md");
		mkdirSync(join(f.repo, "archive"));
		writeFileSync(notes, "n\n");
		writeFileSync(join(f.repo, "archive", "old.txt"), "o\n");
		const snap = takeSnapshot("A", "k", f.scope());
		expect(snap.files[notes]?.t).toBe("stat");
		expect(snap.files[join(f.repo, "archive", "old.txt")]?.t).toBe("stat");
	});
});

describe("untracked dirs seen per file", () => {
	test("a file a call adds to an untracked dir is removed on refusal; the dir's old file stays", () => {
		const f = fixture();
		const u = join(f.repo, "u");
		mkdirSync(u);
		writeFileSync(join(u, "a.txt"), "a\n");
		const snap = takeSnapshot("A", "k", f.scope());
		writeFileSync(join(u, "b.txt"), "b\n");
		const changes = diffSnapshot(snap, f.scope());
		expect(paths(changes)).toEqual([join(u, "b.txt")]);
		expect(applyChangeDecision(snap, f.scope(), changes)).toEqual([{ path: join(u, "b.txt"), action: "removed" }]);
		expect(existsSync(join(u, "b.txt"))).toBe(false);
		expect(existsSync(join(u, "a.txt"))).toBe(true);
	});

	test("a new subdir inside an untracked dir loses its file on refusal; the empty subdir stays", () => {
		const f = fixture();
		const u = join(f.repo, "u");
		mkdirSync(u);
		writeFileSync(join(u, "a.txt"), "a\n");
		const snap = takeSnapshot("A", "k", f.scope());
		mkdirSync(join(u, "s"));
		writeFileSync(join(u, "s", "c.txt"), "c\n");
		const changes = diffSnapshot(snap, f.scope());
		expect(paths(changes)).toEqual([join(u, "s", "c.txt")]);
		applyChangeDecision(snap, f.scope(), changes);
		expect(existsSync(join(u, "s", "c.txt"))).toBe(false);
		expect(existsSync(join(u, "s"))).toBe(true);
	});

	test("an edit of a file already in an untracked dir is not restorable", () => {
		const f = fixture();
		const u = join(f.repo, "u");
		mkdirSync(u);
		writeFileSync(join(u, "a.txt"), "a\n");
		const snap = takeSnapshot("A", "k", f.scope());
		writeFileSync(join(u, "a.txt"), "changed\n");
		const changes = diffSnapshot(snap, f.scope());
		expect(paths(changes)).toEqual([join(u, "a.txt")]);
		expect(applyChangeDecision(snap, f.scope(), changes)).toEqual([{ path: join(u, "a.txt"), action: "not restored" }]);
	});

	test("a delete of a file already in an untracked dir is not restorable", () => {
		const f = fixture();
		const u = join(f.repo, "u");
		mkdirSync(u);
		writeFileSync(join(u, "d.txt"), "d\n");
		const snap = takeSnapshot("A", "k", f.scope());
		rmSync(join(u, "d.txt"));
		const changes = diffSnapshot(snap, f.scope());
		expect(paths(changes)).toEqual([join(u, "d.txt")]);
		expect(applyChangeDecision(snap, f.scope(), changes)).toEqual([{ path: join(u, "d.txt"), action: "not restored" }]);
	});

	test("an ignored file a call adds to an untracked dir is not seen", () => {
		const f = fixture();
		const u = join(f.repo, "u");
		mkdirSync(u);
		writeFileSync(join(u, "a.txt"), "a\n");
		const snap = takeSnapshot("A", "k", f.scope());
		writeFileSync(join(u, "x.log"), "log\n");
		expect(diffSnapshot(snap, f.scope())).toEqual([]);
	});

	test("past CAP_UNTRACKED files the root is over: no per-file facts for the dir, the top is logged unjudged, root-level files still judged", () => {
		const f = fixture();
		const u = join(f.repo, "u");
		mkdirSync(u);
		for (let i = 0; i <= CAP_UNTRACKED; i++) writeFileSync(join(u, `f${i}.txt`), "");
		const snap = takeSnapshot("A", "k", f.scope());
		expect(snap.roots.find((r) => r.top === f.repo)?.capped).toBe(true);
		expect(Object.keys(snap.files).filter((p) => p.startsWith(`${u}/`))).toEqual([]);
		writeFileSync(join(u, "extra.txt"), "x\n");
		writeFileSync(join(f.repo, "small.txt"), "s\n");
		const unjudged: Unjudged[] = [];
		const changes = diffSnapshot(snap, f.scope(), unjudged);
		expect(unjudged).toEqual([{ top: f.repo, why: "untracked over cap" }]);
		expect(paths(changes)).toEqual([join(f.repo, "small.txt")]);
	});
});

describe("git failure fails closed", () => {
	test("git cannot list the root after the snapshot: nothing under it is judged and the top is reported", () => {
		const f = fixture();
		const snap = takeSnapshot("A", "k", f.scope());
		writeFileSync(f.tracked, "v2\n");
		writeFileSync(join(f.repo, "new.txt"), "n\n");
		writeFileSync(join(f.repo, ".git", "index"), "garbage");
		const unjudged: Unjudged[] = [];
		expect(diffSnapshot(snap, f.scope(), unjudged)).toEqual([]);
		expect(unjudged).toEqual([{ top: f.repo, why: "git failed" }]);
	});

	test("git cannot list the root when the snapshot is taken: a file the call adds there is not judged", () => {
		const f = fixture();
		const index = join(f.repo, ".git", "index");
		const good = readFileSync(index);
		writeFileSync(index, "garbage");
		const snap = takeSnapshot("A", "k", f.scope());
		writeFileSync(index, good);
		writeFileSync(join(f.repo, "new.txt"), "n\n");
		const unjudged: Unjudged[] = [];
		expect(diffSnapshot(snap, f.scope(), unjudged)).toEqual([]);
		expect(unjudged).toEqual([{ top: f.repo, why: "git failed" }]);
	});

	test("a change that cannot be restored does not stop the others: the copied file is restored, the untracked edit is not", () => {
		const f = fixture();
		const c = join(f.home, "copied.txt");
		writeFileSync(c, "c1\n");
		const u = join(f.repo, "u");
		mkdirSync(u);
		writeFileSync(join(u, "a.txt"), "a\n");
		const sc = f.scope({ copy: [c] });
		const snap = takeSnapshot("A", "k", sc);
		writeFileSync(c, "c2\n");
		writeFileSync(join(u, "a.txt"), "changed\n");
		const results = applyChangeDecision(snap, sc, diffSnapshot(snap, sc));
		expect(Object.fromEntries(results.map((r) => [r.path, r.action]))).toEqual({ [c]: "restored", [join(u, "a.txt")]: "not restored" });
		expect(readFileSync(c, "utf8")).toBe("c1\n");
	});
});

const modeOf = (p: string): number => statSync(p).mode & 0o777;

describe("store", () => {
	test("store dirs and files are 0700 and 0600, even under umask 0 and a pre-existing 0755 dir", () => {
		const f = fixture();
		const root = join(f.state, "change-snapshots");
		mkdirSync(root, { recursive: true });
		chmodSync(root, 0o755);
		writeFileSync(f.tracked, "dirty\n");
		const old = process.umask(0);
		try {
			saveSnapshot(f.state, takeSnapshot("A", "k", f.scope()), Date.now());
		} finally {
			process.umask(old);
		}
		for (const n of readdirSync(root)) expect(["calls", "blobs", "gc-at"]).toContain(n);
		expect(modeOf(root)).toBe(0o700);
		expect(modeOf(join(root, "calls"))).toBe(0o700);
		expect(modeOf(join(root, "blobs"))).toBe(0o700);
		for (const b of readdirSync(join(root, "blobs"))) expect(modeOf(join(root, "blobs", b))).toBe(0o600);
		for (const c of readdirSync(join(root, "calls"))) expect(modeOf(join(root, "calls", c))).toBe(0o600);
	});

	test("takeSaved takes the oldest untaken entry once; dropSaved removes it", () => {
		const f = fixture();
		const T = Date.now();
		writeFileSync(f.tracked, "one\n");
		const s1 = takeSnapshot("A", "k", f.scope(), T);
		saveSnapshot(f.state, s1, T);
		writeFileSync(f.tracked, "two\n");
		const s2 = takeSnapshot("A", "k", f.scope(), T);
		saveSnapshot(f.state, s2, T);
		expect(takeSaved(f.state, "A", "k")?.id).toBe(s1.id);
		expect(takeSaved(f.state, "A", "k")?.id).toBe(s2.id);
		expect(takeSaved(f.state, "A", "k")).toBeNull();
		dropSaved(f.state, "A", "k", s1.id);
		dropSaved(f.state, "A", "k", s2.id);
		const calls = join(f.state, "change-snapshots", "calls");
		expect(readdirSync(calls).flatMap((n) => readFileSync(join(calls, n), "utf8"))).not.toContain(s1.id);
	});

	test("the key ignores input key order; another agent or other input finds nothing", () => {
		const f = fixture();
		expect(callKey("Edit", undefined, { a: 1, b: 2 })).toBe(callKey("Edit", undefined, { b: 2, a: 1 }));
		const key = callKey("Edit", undefined, { a: 1, b: 2 });
		saveSnapshot(f.state, takeSnapshot("A", key, f.scope()), Date.now());
		expect(takeSaved(f.state, "B", key)).toBeNull();
		expect(takeSaved(f.state, "A", callKey("Edit", undefined, { a: 2 }))).toBeNull();
		expect(takeSaved(f.state, "A", callKey("Edit", undefined, { b: 2, a: 1 }))?.key).toBe(key);
	});

	test("a call id and agent never reach a store file name", () => {
		const f = fixture();
		const key = callKey("Edit", "../../x", {});
		saveSnapshot(f.state, takeSnapshot("../evil", key, f.scope()), Date.now());
		const calls = join(f.state, "change-snapshots", "calls");
		for (const n of readdirSync(calls)) expect(n).toMatch(/^[0-9a-f]{64}\.json$/);
	});

	test("a tampered blob is not restored: nothing is written", () => {
		const f = fixture();
		const a = join(f.repo, "a.txt");
		const b = join(f.repo, "b.txt");
		writeFileSync(a, "A1\n");
		writeFileSync(b, "B1\n");
		const scope = f.scope({ copy: [a, b] });
		const T = Date.now();
		saveSnapshot(f.state, takeSnapshot("A", "k", scope, T), T);
		writeFileSync(a, "A2 changed\n");
		writeFileSync(b, "B2 changed\n");
		const blobs = join(f.state, "change-snapshots", "blobs");
		for (const n of readdirSync(blobs)) writeFileSync(join(blobs, n), "garbage");
		const taken = takeSaved(f.state, "A", "k");
		if (!taken) throw new Error("no entry");
		const applied = applyChangeDecision(taken, scope, diffSnapshot(taken, scope));
		expect(applied.map((x) => x.action)).not.toContain("restored");
		expect(readFileSync(a, "utf8")).toBe("A2 changed\n");
		expect(readFileSync(b, "utf8")).toBe("B2 changed\n");
	});

	test("a snapshot whose roots fall outside the scope is refused whole", () => {
		const f = fixture();
		writeFileSync(f.tracked, "x\n");
		const snap = takeSnapshot("A", "k", f.scope());
		const changes = diffSnapshot(snap, f.scope());
		const bad = { ...snap, roots: [{ top: "/", head: null, untracked: [] }] };
		expect(applyChangeDecision(bad, f.scope(), changes).map((x) => x.action)).not.toContain("restored");
		expect(readFileSync(f.tracked, "utf8")).toBe("x\n");
	});

	test("a symlink left where a tracked file was is replaced; its target is never written", () => {
		const f = fixture();
		const snap = takeSnapshot("A", "k", f.scope());
		writeFileSync(f.tracked, "v2\n");
		git(f.repo, ["commit", "-qam", "edit"]);
		const changes = diffSnapshot(snap, f.scope());
		const outside = join(f.home, "outside.txt");
		writeFileSync(outside, "OUT\n");
		rmSync(f.tracked);
		symlinkSync(outside, f.tracked);
		expect(applyChangeDecision(snap, f.scope(), changes)).toEqual([{ path: f.tracked, action: "restored" }]);
		expect(lstatSync(f.tracked).isFile()).toBe(true);
		expect(readFileSync(f.tracked, "utf8")).toBe("v1\n");
		expect(readFileSync(outside, "utf8")).toBe("OUT\n");
	});

	test("a call's post-state is rebased onto the agent's other pending entries", () => {
		const f = fixture();
		writeFileSync(f.tracked, "d1\n");
		const T = Date.now();
		const s1 = takeSnapshot("A", "k1", f.scope(), T);
		saveSnapshot(f.state, s1, T);
		saveSnapshot(f.state, takeSnapshot("A", "k2", f.scope(), T), T);
		writeFileSync(f.tracked, "v2\n");
		git(f.repo, ["commit", "-qam", "edit"]);
		const head = git(f.repo, ["rev-parse", "HEAD"]);
		rebasePending(f.state, "A", diffSnapshot(s1, f.scope()));
		expect(takeSaved(f.state, "A", "k2")?.files[f.tracked]).toEqual({ t: "head", head });
	});

	test("GC prunes entries past the TTL and their blobs; a live entry keeps its blob", () => {
		const f = fixture();
		const old = join(f.repo, "old.txt");
		const live = join(f.repo, "live.txt");
		writeFileSync(old, "O1\n");
		writeFileSync(live, "L1\n");
		const T0 = Date.now();
		saveSnapshot(f.state, takeSnapshot("A", "old", f.scope({ copy: [old] }), T0), T0);
		const T1 = T0 + 2 * HOUR - 60_000;
		saveSnapshot(f.state, takeSnapshot("A", "live", f.scope({ copy: [live] }), T1), T1);
		gcSnapshots(f.state, T1);
		expect(readdirSync(join(f.state, "change-snapshots", "blobs"))).toHaveLength(1);
		expect(takeSaved(f.state, "A", "old")).toBeNull();
		expect(takeSaved(f.state, "A", "live")?.bytes.size).toBe(1);
	});

	test("a taken entry keeps its bytes in memory across a GC", () => {
		const f = fixture();
		const live = join(f.repo, "live.txt");
		writeFileSync(live, "L1\n");
		const T = Date.now();
		const scope = f.scope({ copy: [live] });
		saveSnapshot(f.state, takeSnapshot("A", "k", scope, T), T);
		const taken = takeSaved(f.state, "A", "k");
		if (!taken) throw new Error("no entry");
		gcSnapshots(f.state, T + 2 * HOUR);
		writeFileSync(live, "L2 changed\n");
		expect(applyChangeDecision(taken, scope, diffSnapshot(taken, scope)).map((x) => x.action)).toEqual(["restored"]);
		expect(readFileSync(live, "utf8")).toBe("L1\n");
	});
});

function planAtWorktree(worktree: string): string {
	return `# P4b deny-text ground

Worktree: ${worktree}
Branch: feat/p4b

## Goal
- Judge post-tool deny-text.

## Forbidden
- Never skip tests.

## Blockers
- deny-text FORBIDDEN_PHRASE

## Phases
- [ ] P1 do the thing — verify: \`test -f notes.txt\`

## Done check
\`test -f notes.txt\`

## Code read by Main
- \`notes.txt\`

## Progress
Status: open

- Started.
`;
}

function storedText(state: string): string {
	const root = join(state, "change-snapshots");
	return (readdirSync(root, { recursive: true }) as string[]).map((n) => join(root, n)).filter((p) => statSync(p).isFile()).map((p) => readFileSync(p, "utf8")).join("\n");
}

// Post-tool judgement of writes whose command text hides the target (plan 20261212_0634 P4b): the real change decides.
describe("post-tool judged writes", () => {
	const main = { agent: "main" as const, agentId: "main" };
	const commit = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

	function setup(secretGlobs: string[] = []) {
		const root = mkdtempSync(join(tmpdir(), "neurastream-p4b-"));
		dirs.push(root);
		const state = join(root, "state");
		const agent = join(root, "agent");
		const repo = join(root, "repo");
		mkdirSync(state, { recursive: true });
		mkdirSync(agent, { recursive: true });
		mkdirSync(join(repo, "src"), { recursive: true });
		execFileSync("git", ["init", "-q", repo]);
		writeFileSync(join(repo, "src/code.ts"), "export const a = 1;\n");
		execFileSync("git", ["-C", repo, "add", "-A"]);
		execFileSync("git", ["-C", repo, ...commit, "commit", "-qm", "init"]);
		writeFileSync(join(agent, "INDEX.md"), "");
		writeFileSync(join(agent, "CANCELLED.md"), "");
		writeFileSync(join(agent, "subagents.md"), "## Allowed\n- `task`\n");
		const configDir = join(root, ".config/neurastream");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			join(configDir, "config.yml"),
			`paths:
  home: "${root}"
  agent_dir: "${agent}"
  queue_index: "${join(agent, "INDEX.md")}"
  blockers: "${join(agent, "blockers")}"
  queue_state: "${state}"
  subagents: "${join(agent, "subagents.md")}"
  cancelled: "${join(agent, "CANCELLED.md")}"
  unlock: "${join(agent, ".guard-unlock")}"
  guard_log: "${join(root, "guard.log")}"
  plan_guard_log: "${join(root, "plan-guard.log")}"
  work_roots: ["${repo}"]
guards:
  main_edit_limit: 5
  main_window_min: 15
traces:
  actions:
    secret_globs: [${secretGlobs.map((g) => JSON.stringify(g)).join(", ")}]
`,
		);
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("QUEUE_")));
		const cfg = loadConfig({ home: root, env: { ...env, HOME: root } });
		writeWindow({ used: ["edit:a", "edit:b", "edit:c", "edit:d", "edit:e"], windowStart: Date.now(), mainCalls: 0 }, cfg.paths);
		return { state, repo, cfg };
	}

	test("an interpreter write of a new code file is judged by the change: refused in a full Main window and removed", () => {
		const { state, repo, cfg } = setup();
		const file = join(repo, "u/x.ts");
		mkdirSync(join(repo, "u"));
		const input = { command: `python3 -c "open('${file}','w').write('q')"` };
		saveCall(state, main, "p4b-py", "bash", input, repo, cfg, 0);
		writeFileSync(file, "q\n");
		const j = postTool(state, main, "p4b-py", "bash", input, repo, cfg, false);
		expect(j?.reasons.join("\n")).toContain("[rule main.edit-window]");
		expect(existsSync(file)).toBe(false);
	});

	test("cp into a directory writes a new code file: refused in a full Main window and removed", () => {
		const { state, repo, cfg } = setup();
		mkdirSync(join(repo, "u"));
		const input = { command: "cp src/code.ts u/" };
		saveCall(state, main, "p4b-cp", "bash", input, repo, cfg, 0);
		execFileSync("cp", [join(repo, "src/code.ts"), join(repo, "u/")]);
		const j = postTool(state, main, "p4b-cp", "bash", input, repo, cfg, false);
		expect(j?.reasons.join("\n")).toContain("[rule main.edit-window]");
		expect(existsSync(join(repo, "u/code.ts"))).toBe(false);
	});

	test("git checkout -- of a dirty tracked file is judged by the revert: refused in a full Main window and the dirty bytes come back", () => {
		const { state, repo, cfg } = setup();
		const tracked = join(repo, "src/code.ts");
		writeFileSync(tracked, "export const a = 2;\n");
		const input = { command: "git checkout -- src/code.ts" };
		saveCall(state, main, "p4b-co", "bash", input, repo, cfg, 0);
		execFileSync("git", ["-C", repo, "checkout", "--", "src/code.ts"]);
		const j = postTool(state, main, "p4b-co", "bash", input, repo, cfg, false);
		expect(j?.reasons.join("\n")).toContain("[rule main.edit-window]");
		expect(readFileSync(tracked, "utf8")).toBe("export const a = 2;\n");
	});

	test("a relative write to a file named like a plan is refused as relative and removed, in any Main window", () => {
		const { state, repo, cfg } = setup();
		const input = { path: "20261212_0634_guard.md" };
		saveCall(state, main, "p4b-rel", "write", input, repo, cfg, 0);
		writeFileSync(join(repo, "20261212_0634_guard.md"), "# copy\n");
		const j = postTool(state, main, "p4b-rel", "write", input, repo, cfg, false);
		expect(j?.reasons.join("\n")).toContain("[rule tool.relative-plan]");
		expect(existsSync(join(repo, "20261212_0634_guard.md"))).toBe(false);
	});

	test("a literal ~/ plan copy is a relative plan target: refused and removed in any Main window", () => {
		const { state, repo, cfg } = setup();
		const copy = join(repo, "~/x/docs/plans/20261212_0634_guard.md");
		const input = { path: "~/x/docs/plans/20261212_0634_guard.md" };
		saveCall(state, main, "p4b-tilde", "write", input, repo, cfg, 0);
		mkdirSync(join(repo, "~/x/docs/plans"), { recursive: true });
		writeFileSync(copy, "# copy\n");
		const j = postTool(state, main, "p4b-tilde", "write", input, repo, cfg, false);
		expect(j?.reasons.join("\n")).toContain("[rule tool.relative-plan]");
		expect(existsSync(copy)).toBe(false);
	});

	test("a repo reached through a symlinked dir: a tracked edit named by the link is one change, refused and restored", () => {
		const { state, repo, cfg } = setup();
		const link = join(repo, "..", "linked");
		symlinkSync(repo, link);
		const input = { command: "sh edit.sh" };
		saveCall(state, main, "p4b-link", "bash", input, link, cfg, 0);
		writeFileSync(join(repo, "src/code.ts"), "export const a = 2;\n");
		const j = postTool(state, main, "p4b-link", "bash", input, link, cfg, false);
		expect(j?.reasons.join("\n").match(/main\.edit-window/g)).toHaveLength(1);
		expect(readFileSync(join(repo, "src/code.ts"), "utf8")).toBe("export const a = 1;\n");
	});

	test("a relative write to a differently named file is judged normally and kept", () => {
		const { state, repo, cfg } = setup();
		writeWindow({ used: [], windowStart: Date.now(), mainCalls: 0 }, cfg.paths);
		const input = { path: "notes.ts" };
		saveCall(state, main, "p4b-rel-ok", "write", input, repo, cfg, 0);
		writeFileSync(join(repo, "notes.ts"), "export const n = 1;\n");
		const j = postTool(state, main, "p4b-rel-ok", "write", input, repo, cfg, false);
		expect(j?.reasons).toEqual([]);
		expect(existsSync(join(repo, "notes.ts"))).toBe(true);
	});

	// --- P1 (plan 20261214_1745): a concurrent writer's Progress entry is not the caller's edit ---
	test("a sub's FAIL verdict landing between Main's snapshot and judge keeps its author: the refusal does not blame Main, the restore keeps it, and it counts once", () => {
		const { state, repo, cfg } = setup();
		writeWindow({ used: [], windowStart: Date.now(), mainCalls: 0 }, cfg.paths);
		const plan = join(repo, "docs/plans/20261214_1900_race.md");
		mkdirSync(join(repo, "docs/plans"), { recursive: true });
		const planText = [
			"# race plan",
			"",
			"## Goal",
			"- Judge the verdict race.",
			"",
			"## Phases",
			"- [ ] P1 thing — verify: `true`",
			"",
			"## Forbidden",
			"- never push, never open a PR",
			"",
			"## Progress",
			"- 2026-12-14 10:00 Main: started.",
			"  Findings: none",
			"",
		].join("\n");
		writeFileSync(plan, planText);
		writeFileSync(cfg.paths.queue_index, `${plan}\n`);
		const spawnName = "racerev1";
		writeFileSync(join(cfg.paths.queue_state, "review-spawns.json"), JSON.stringify({ [spawnName]: { plan, text: planText, hash: reviewHash(planText), verdicts: 0, at: nowSec() } }));
		writeFileSync(join(cfg.paths.queue_state, "staffing.json"), JSON.stringify({ [plan]: { names: [spawnName], at: 1, roles: { [spawnName]: "review" } } }));
		const verdict = "\n- PLAN REVIEW: FAIL — redundant: none — inefficient: none — insecure: none — MRs: none\n  Findings: scope drift\n";
		const sub = { agent: "sub" as const, agentId: spawnName };

		// Main's edit (a real outside-Progress change) snapshots first; its write lands
		const mainInput = { path: plan, content: planText.replace("- [ ] P1 thing", "- [x] P1 thing") + "\n- Main: ticked.\n  Findings: none\n" };
		saveCall(state, main, "main-edit", "write", mainInput, repo, cfg, 0);
		writeFileSync(plan, mainInput.content);

		// the sub's verdict write lands during Main's call and is judged: counted once
		const subInput = { path: plan, content: mainInput.content + verdict };
		saveCall(state, sub, "rev-write", "write", subInput, repo, cfg, 0);
		writeFileSync(plan, subInput.content);
		const subJudge = postTool(state, sub, "rev-write", "write", subInput, repo, cfg, false);
		expect(subJudge?.reasons).toEqual([]);

		// Main's judge: the verdict is not Main's edit, so the refusal names only Main's own violation
		const j = postTool(state, main, "main-edit", "write", mainInput, repo, cfg, false);
		expect(j?.reasons.join("\n")).toMatch(/cites code Main has not read/);
		expect(j?.reasons.join("\n")).not.toMatch(/never by Main/);
		// the restore keeps the verdict entry and drops Main's own edit
		const disk = readFileSync(plan, "utf8");
		expect(disk).toContain("PLAN REVIEW: FAIL");
		expect(disk).not.toContain("- [x] P1 thing");
		expect(disk).not.toContain("- Main: ticked.");
		// the verdict counted exactly once, and a re-write of the same entry counts no second time
		const spawns = JSON.parse(readFileSync(join(cfg.paths.queue_state, "review-spawns.json"), "utf8")) as Record<string, { verdicts: number }>;
		expect(spawns[spawnName]?.verdicts).toBe(1);
		saveCall(state, sub, "rev-rewrite", "write", { path: plan, content: disk + verdict }, repo, cfg, 0);
		writeFileSync(plan, disk + verdict);
		const subJudge2 = postTool(state, sub, "rev-rewrite", "write", { path: plan, content: disk + verdict }, repo, cfg, false);
		expect(subJudge2?.reasons).toEqual([]);
		const spawns2 = JSON.parse(readFileSync(join(cfg.paths.queue_state, "review-spawns.json"), "utf8")) as Record<string, { verdicts: number }>;
		expect(spawns2[spawnName]?.verdicts).toBe(1);
		// plan-reviews.json is { reviews, code }: the PLAN verdict record is keyed by the plan path
		const reviewsFile = JSON.parse(readFileSync(join(cfg.paths.queue_state, "plan-reviews.json"), "utf8")) as { reviews: Record<string, { finding: string }> };
		expect(reviewsFile.reviews[plan]?.finding).not.toBe("review spawn wrote 2 verdicts");
	});

	const sub = { agent: "sub" as const, agentId: "w1" };

	test("a sub's edit adding a deny-text match to a clean tracked file is refused and the file restored", () => {
		const { state, repo, cfg } = blockerSetup();
		const file = join(repo, "notes.txt");
		const input = { path: "notes.txt" };
		saveCall(state, sub, "p4b-dt-tracked", "write", input, repo, cfg, 0);
		writeFileSync(file, "hello\nFORBIDDEN_PHRASE\n");
		const j = postTool(state, sub, "p4b-dt-tracked", "write", input, repo, cfg, false);
		expect(j?.reasons.join("\n")).toContain("deny-text");
		expect(readFileSync(file, "utf8")).toBe("hello\n");
	});

	test("a sub's edit adding a deny-text match to a brand-new file is refused and the file removed", () => {
		const { state, repo, cfg } = blockerSetup();
		const file = join(repo, "fresh.txt");
		const input = { path: "fresh.txt" };
		saveCall(state, sub, "p4b-dt-new", "write", input, repo, cfg, 0);
		writeFileSync(file, "FORBIDDEN_PHRASE\n");
		const j = postTool(state, sub, "p4b-dt-new", "write", input, repo, cfg, false);
		expect(j?.reasons.join("\n")).toContain("deny-text");
		expect(existsSync(file)).toBe(false);
	});

	test("a sub's edit whose added lines match no deny-text is allowed and kept", () => {
		const { state, repo, cfg } = blockerSetup();
		const file = join(repo, "notes.txt");
		const input = { path: "notes.txt" };
		saveCall(state, sub, "p4b-dt-ok", "write", input, repo, cfg, 0);
		writeFileSync(file, "hello\nall clear\n");
		const j = postTool(state, sub, "p4b-dt-ok", "write", input, repo, cfg, false);
		expect(j?.reasons).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe("hello\nall clear\n");
	});

	test("an eval whose backtick command writes a file is judged by the change: refused in a full Main window and removed", () => {
		const { state, repo, cfg } = setup();
		const file = join(repo, "u/x.ts");
		mkdirSync(join(repo, "u"));
		const input = { code: `Bun.$\`printf q > ${file}\`` };
		saveCall(state, main, "p4b-eval", "eval", input, repo, cfg, 0);
		execFileSync("sh", ["-c", `printf q > ${file}`]);
		const j = postTool(state, main, "p4b-eval", "eval", input, repo, cfg, false);
		expect(j?.reasons.join("\n")).toContain("[rule main.edit-window]");
		expect(existsSync(file)).toBe(false);
	});

	test("the change store never copies a named file matching a config secret glob, and keeps only its stat", () => {
		const { state, repo, cfg } = setup(["**/*.vault"]);
		const vault = join(repo, "x.vault");
		writeFileSync(vault, "MARK-p6b\n");
		const input = { path: vault, content: "x" };
		saveCall(state, main, "p6b-vault", "write", input, repo, cfg, 0);
		expect(takeSaved(state, "main", callKey("write", "p6b-vault", input))?.files[vault]?.t).toBe("stat");
		expect(storedText(state)).not.toContain("MARK-p6b");
	});

	test("control: the same named file is copied when config adds no secret glob", () => {
		const { state, repo, cfg } = setup([]);
		const vault = join(repo, "x.vault");
		writeFileSync(vault, "MARK-p6b\n");
		const input = { path: vault, content: "x" };
		saveCall(state, main, "p6b-vault-ctl", "write", input, repo, cfg, 0);
		expect(takeSaved(state, "main", callKey("write", "p6b-vault-ctl", input))?.files[vault]?.t).toBe("blob");
		expect(storedText(state)).toContain("MARK-p6b");
	});

	function blockerSetup() {
		const made = setup();
		const { cfg, repo } = made;
		mkdirSync(cfg.paths.blockers, { recursive: true });
		const script = readFileSync(join(import.meta.dir, "../blockers/deny-text"), "utf8").replace("../src/core/blockers.ts", join(import.meta.dir, "../src/core/blockers.ts"));
		writeFileSync(join(cfg.paths.blockers, "deny-text"), script);
		chmodSync(join(cfg.paths.blockers, "deny-text"), 0o755);
		const plans = join(cfg.paths.agent_dir, "plans");
		mkdirSync(plans, { recursive: true });
		const plan = join(plans, "20261212_0634_p4b_ground.md");
		writeFileSync(plan, planAtWorktree(repo));
		writeFileSync(cfg.paths.queue_index, `${plan}\n`);
		writeFileSync(join(repo, "notes.txt"), "hello\n");
		execFileSync("git", ["-C", repo, "add", "-A"]);
		execFileSync("git", ["-C", repo, ...commit, "commit", "-qm", "notes"]);
		return made;
	}

	test("P18: concurrent delegated planner body edit + Main Progress during a pending Main eval both survive without refusal", () => {
		const { state, repo, cfg } = blockerSetup();
		const plan = join(cfg.paths.agent_dir, "plans/20261212_0634_p4b_ground.md");
		const base = readFileSync(plan, "utf8");
		const withPlanner = `${base.replace("Worktree:", "Planner: PlannerGlm\nWorktree:").replace("- [ ] P1 do the thing — verify: `test -f notes.txt`", "- [ ] P1 do the thing — verify: `test -f notes.txt`\n- [ ] P2 planner added — verify: `test -f notes.txt`")}`;
		writeFileSync(plan, base);
		writeFileSync(plannerFile(cfg.paths), "delegated\n");
		writeFileSync(join(cfg.paths.queue_state, "staffing.json"), JSON.stringify({ [plan]: { names: ["PlannerGlm"], at: 1, roles: { PlannerGlm: "planner" } } }));

		// Order A: Main eval saved -> Main allowed Progress -> Planner body edit -> Main eval finishes
		const evalInput = { code: "spawn()" };
		saveCall(state, main, "p18-eval-a", "eval", evalInput, repo, cfg, 0);

		const progLine = "- 2026-11-29 00:00 Main: parked\n  Findings: none\n";
		const progInput = { path: plan, oldText: "## Progress\n", newText: `## Progress\n${progLine}` };
		saveCall(state, main, "p18-prog-a", "edit", progInput, repo, cfg, 0);
		writeFileSync(plan, base + progLine);
		const jProgA = postTool(state, main, "p18-prog-a", "edit", progInput, repo, cfg, false);
		expect(jProgA?.reasons).toEqual([]);

		const plannerInput = { path: plan, content: withPlanner + progLine };
		saveCall(state, { agent: "sub", agentId: "PlannerGlm" }, "p18-plan-a", "write", plannerInput, repo, cfg, 0);
		writeFileSync(plan, withPlanner + progLine);
		const jPlanA = postTool(state, { agent: "sub", agentId: "PlannerGlm" }, "p18-plan-a", "write", plannerInput, repo, cfg, false);
		expect(jPlanA?.reasons).toEqual([]);

		const jEvalA = postTool(state, main, "p18-eval-a", "eval", evalInput, repo, cfg, false);
		expect(jEvalA?.reasons).toEqual([]);
		expect(readFileSync(plan, "utf8")).toBe(withPlanner + progLine);

		// Order B: Main eval saved -> Planner body edit -> Main allowed Progress -> Main eval finishes
		writeFileSync(plan, base);
		saveCall(state, main, "p18-eval-b", "eval", evalInput, repo, cfg, 0);

		saveCall(state, { agent: "sub", agentId: "PlannerGlm" }, "p18-plan-b", "write", { path: plan, content: withPlanner }, repo, cfg, 0);
		writeFileSync(plan, withPlanner);
		expect(postTool(state, { agent: "sub", agentId: "PlannerGlm" }, "p18-plan-b", "write", { path: plan, content: withPlanner }, repo, cfg, false)?.reasons).toEqual([]);

		saveCall(state, main, "p18-prog-b", "edit", progInput, repo, cfg, 0);
		writeFileSync(plan, withPlanner + progLine);
		expect(postTool(state, main, "p18-prog-b", "edit", progInput, repo, cfg, false)?.reasons).toEqual([]);

		const jEvalB = postTool(state, main, "p18-eval-b", "eval", evalInput, repo, cfg, false);
		expect(jEvalB?.reasons).toEqual([]);
		expect(readFileSync(plan, "utf8")).toBe(withPlanner + progLine);

		// Order C (20261215_1355): the pending eval is untargeted, so the body rewrite under it is
		// a concurrent writer's change — rebased, never refused-and-restored as the eval's. The
		// delegated gate fires where it belongs: on the edit call that targets the plan.
		saveCall(state, main, "p18-eval-c", "eval", evalInput, repo, cfg, 0);
		const withPlanner2 = withPlanner.replace("- [ ] P2 planner added\n", "- [ ] P2 planner added\n- [ ] P3 planner added\n");
		saveCall(state, { agent: "sub", agentId: "PlannerGlm" }, "p18-plan-c", "write", { path: plan, content: withPlanner2 + progLine }, repo, cfg, 0);
		writeFileSync(plan, withPlanner2 + progLine);
		expect(postTool(state, { agent: "sub", agentId: "PlannerGlm" }, "p18-plan-c", "write", { path: plan, content: withPlanner2 + progLine }, repo, cfg, false)?.reasons).toEqual([]);

		const hijacked = `${withPlanner2 + progLine}`.replace("- [ ] P1 do the thing", "- [ ] P1 main hijacked");
		writeFileSync(plan, hijacked);
		const jEvalC = postTool(state, main, "p18-eval-c", "eval", evalInput, repo, cfg, false);
		expect(jEvalC?.reasons).toEqual([]);
		expect(readFileSync(plan, "utf8")).toBe(hijacked);
	});
});
