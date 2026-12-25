// queue-close writes one short entry to FINISHED.md (beside the main index) when it archives a
// complete plan. Cancelled plans stay on CANCELLED.md only. A second close of the same plan
// does not add a second entry. Everything lives under a temp dir.

import { afterAll, expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileClaimStore } from "../src/core/claims.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { isBusy, tryLock } from "../src/core/file-lock.ts";
import { queueClose } from "../src/core/queue-close.ts";
import { recordPenalty, scorePlanOnClose } from "../src/core/agent-score.ts";
import { canonicalPlan } from "../src/core/episodes.ts";
import { sha } from "../src/core/queue/lib.ts";

const TMP = mkdtempSync(join(tmpdir(), "ns-qclose-finished-"));
const HOME = join(TMP, "home");
const AGENT = join(HOME, "agent");
const TOY = join(HOME, "projects/toy");
const QUEUE_STATE = join(HOME, "state");
const INDEX = join(AGENT, "INDEX.md");
const FINISHED = join(AGENT, "FINISHED.md");
const COMPLETE = join(TOY, "docs/plans/20261020_1200_done.md");
const CANCELLED = join(TOY, "docs/plans/20261020_1300_drop.md");

const queueEnvBefore = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
const pathBefore = process.env.PATH;
const NO_RUNNER_BIN = join(TMP, "no-runner-bin");
mkdirSync(NO_RUNNER_BIN, { recursive: true });
writeFileSync(join(NO_RUNNER_BIN, "ps"), "#!/bin/sh\necho '1 sh'\n");
chmodSync(join(NO_RUNNER_BIN, "ps"), 0o755);
process.env.PATH = `${NO_RUNNER_BIN}:${pathBefore ?? ""}`;

function seed(): Config {
	for (const d of [join(AGENT, "blockers"), join(TOY, "docs/plans"), join(HOME, ".config/neurastream"), QUEUE_STATE]) {
		mkdirSync(d, { recursive: true });
	}
	const blocker = join(AGENT, "blockers/no-push");
	writeFileSync(blocker, "#!/bin/sh\nexit 0\n");
	chmodSync(blocker, 0o755);
	rmSync(INDEX, { force: true });
	writeFileSync(INDEX, `${COMPLETE}\n${CANCELLED}\n`);
	writeFileSync(
		join(HOME, ".config/neurastream/config.yml"),
		`paths:
  home: "${HOME}"
  work_roots: ["${TOY}"]
  agent_dir: "${AGENT}"
  queue_index: "${INDEX}"
  blockers: "${join(AGENT, "blockers")}"
  queue_state: "${QUEUE_STATE}"
  subagents: "${join(AGENT, "notes/subagents.md")}"
  cancelled: "${join(AGENT, "CANCELLED.md")}"
  unlock: "${join(AGENT, ".guard-unlock")}"
  guard_log: "${join(HOME, "main-guard.log")}"
  plan_guard_log: "${join(HOME, "plan-guard.log")}"
`,
	);
	spawnSync("git", ["-C", TOY, "init", "-q"]);
	return loadConfig({ home: HOME, env: {} });
}

function plan(title: string, status: "complete" | "cancelled", extra: string[]): string {
	return [
		`# ${title}`,
		"Summary: short summary of the work",
		"",
		"## Goal",
		"- first goal line",
		"",
		"## Forbidden",
		"- never push",
		"",
		"## Blockers",
		"- no-push",
		"",
		"## Phases",
		"- [x] P1 done — verify: `true`",
		"",
		"## Done check",
		"`true`",
		"",
		"## Progress",
		`Status: ${status}`,
		"- first note.",
		"- shipped the fix.",
		...extra,
		"",
	].join("\n");
}

function headings(text: string): string[] {
	return text.split("\n").filter(l => l.startsWith("## "));
}

function bodyUnder(text: string, planPath: string): string[] {
	const parts = text.split(/^(?=## )/m);
	const entry = parts.find(p => p.includes(`Plan: ${planPath}`));
	expect(entry).toBeTruthy();
	return entry!.split("\n").slice(1).filter(l => l.trim() && !l.startsWith("## "));
}

test("a complete close writes one short entry; a cancel writes none; a second close does not duplicate", () => {
	const cfg = seed();
	writeFileSync(COMPLETE, plan("Done plan", "complete", []));
	writeFileSync(CANCELLED, plan("Dropped plan", "cancelled", ['Cancelled by owner: 2026-10-27 "stop this work now"']));

	// Multi-main P3: a close frees the closer's own claim; another Main's claim survives it
	// (release is holder-keyed). The id here is "main": NEURASTREAM_MAIN_ID is unset.
	const savedId = process.env.NEURASTREAM_MAIN_ID;
	process.env.NEURASTREAM_MAIN_ID = "main";
	const claims = fileClaimStore(QUEUE_STATE, () => 0, 30);
	claims.claim(COMPLETE, "main");
	expect(queueClose([COMPLETE], cfg)).toBe(0);
	expect(claims.list()).toEqual([]);
	const month = new Date().toISOString().slice(0, 7).replace("-", "");
	const archived = join(TOY, "docs/plans/archive", month, "20261020_1200_done.md");
	const text = readFileSync(FINISHED, "utf8");
	const body = bodyUnder(text, archived);
	expect(body.length).toBeLessThanOrEqual(4);
	expect(body).toContain(`Plan: ${archived}`);
	expect(body).toContain("Summary: short summary of the work");
	expect(body).toContain("Result: shipped the fix.");
	expect(headings(text)).toHaveLength(1);
	expect(headings(text)[0]).toContain("· toy · Done plan");

	copyFileSync(archived, COMPLETE);
	rmSync(archived);
	// queueClose leaves the index 0444 (plan 20261031_0911 P2); reseed fresh instead of writing over it.
	rmSync(INDEX);
	writeFileSync(INDEX, `${COMPLETE}\n${CANCELLED}\n`);
	expect(queueClose([COMPLETE], cfg)).toBe(0);
	expect(headings(readFileSync(FINISHED, "utf8"))).toHaveLength(1);

	claims.claim(CANCELLED, "other");
	expect(queueClose([CANCELLED], cfg)).toBe(0);
	const after = readFileSync(FINISHED, "utf8");
	expect(headings(after)).toHaveLength(1);
	expect(after).not.toContain("Dropped plan");
	expect(after).not.toContain("20261020_1300_drop.md");
	expect(claims.list().map(c => c.main)).toEqual(["other"]);
	if (savedId === undefined) delete process.env.NEURASTREAM_MAIN_ID;
	else process.env.NEURASTREAM_MAIN_ID = savedId;
	const cancelledList = readFileSync(join(TOY, "docs/plans/CANCELLED.md"), "utf8");
	expect(cancelledList).toContain("20261020_1300_drop.md");
});

// --- P5e-b: --help must print the usage and exit 0 (it used to die "--help is not listed") ---

function childEnv(home: string): NodeJS.ProcessEnv {
	const env: Record<string, string | undefined> = { ...process.env, HOME: home };
	for (const k of Object.keys(env)) {
		if (k.startsWith("QUEUE_") || k === "NEURASTREAM_HEAVY_LOCK") delete env[k];
	}
	return env;
}

function gitRun(...args: string[]): SpawnSyncReturns<string> {
	return spawnSync("git", args, { encoding: "utf8" });
}

const CLI = join(import.meta.dir, "..", "src/cli/main.ts");

test("queue-close --help prints the usage and exits 0", () => {
	mkdirSync(join(HOME, ".config/neurastream"), { recursive: true });
	writeFileSync(
		join(HOME, ".config/neurastream/config.yml"),
		`paths:\n  home: "${HOME}"\n  work_roots: ["${TOY}"]\n  agent_dir: "${AGENT}"\n  queue_index: "${INDEX}"\n  blockers: "${join(AGENT, "blockers")}"\n  queue_state: "${QUEUE_STATE}"\n  subagents: "${join(AGENT, "notes/subagents.md")}"\n  cancelled: "${join(AGENT, "CANCELLED.md")}"\n  unlock: "${join(AGENT, ".guard-unlock")}"\n  guard_log: "${join(HOME, "main-guard.log")}"\n  plan_guard_log: "${join(HOME, "plan-guard.log")}"\n`,
	);
	const r = spawnSync("bun", [CLI, "queue-close", "--help"], { env: childEnv(HOME), encoding: "utf8" });
	expect(r.status).toBe(0);
	expect(r.stdout).toContain("usage: queue-close");
});

// --- P5e-f: the upstream default branch can be gone (renamed, pruned); the close falls back to
// the local base ref, then the local main branch, instead of refusing ---

test("queue-close still closes when the upstream default branch is gone: it falls back to the local base", () => {
	const U = mkdtempSync(join(tmpdir(), "ns-qclose-upstream-"));
	try {
		const UHOME = join(U, "home");
		const UAGENT = join(UHOME, "agent");
		const USTATE = join(UHOME, "state");
		const UIX = join(UAGENT, "INDEX.md");
		const REMOTE = join(U, "remote.git");
		const SEED = join(U, "seed");
		const UCLONE = join(UHOME, "projects/toy");
		for (const d of [join(UAGENT, "blockers"), join(UHOME, ".config/neurastream"), USTATE]) mkdirSync(d, { recursive: true });
		// The plan template names the no-push blocker; the parser requires it to be an executable file.
		const blocker = join(UAGENT, "blockers/no-push");
		writeFileSync(blocker, "#!/bin/sh\nexit 0\n");
		chmodSync(blocker, 0o755);
		writeFileSync(
			join(UHOME, ".config/neurastream/config.yml"),
			`paths:\n  home: "${UHOME}"\n  work_roots: ["${UCLONE}"]\n  agent_dir: "${UAGENT}"\n  queue_index: "${UIX}"\n  blockers: "${join(UAGENT, "blockers")}"\n  queue_state: "${USTATE}"\n  subagents: "${join(UAGENT, "notes/subagents.md")}"\n  cancelled: "${join(UAGENT, "CANCELLED.md")}"\n  unlock: "${join(UAGENT, ".guard-unlock")}"\n  guard_log: "${join(UHOME, "main-guard.log")}"\n  plan_guard_log: "${join(UHOME, "plan-guard.log")}"\n`,
		);
		gitRun("init", "-q", "-b", "main", SEED);
		writeFileSync(join(SEED, "f.txt"), "x\n");
		gitRun("-C", SEED, "add", "f.txt");
		gitRun("-C", SEED, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "seed");
		// The remote is a bare clone (never a push): no host git hook can interfere, and the remote
		// starts with main exactly as the source left it. The bare clone carries origin→seed in its
		// config; cut it, or the hop-follow walks to seed and the fetch there succeeds, never
		// exercising the fallback.
		gitRun("clone", "-q", "--bare", SEED, REMOTE);
		gitRun("-C", REMOTE, "remote", "remove", "origin");
		gitRun("clone", "-q", REMOTE, UCLONE);
		// The clone already made its local copy of origin/main; now the upstream branch disappears.
		gitRun("-C", REMOTE, "branch", "-D", "main");
		const UPLAN = join(UCLONE, "docs/plans/20261020_1500_upstream.md");
		mkdirSync(join(UCLONE, "docs/plans"), { recursive: true });
		writeFileSync(UPLAN, plan("Upstream plan", "complete", []));
		writeFileSync(UIX, `${UPLAN}\n`);
		const r = spawnSync("bun", [CLI, "queue-close", UPLAN], { env: childEnv(UHOME), encoding: "utf8" });
		// The fallback must be loud (a stale local base hides the fetch error from the landing
		// check) but never refuse the close.
		expect(r.stderr).toContain("warning:");
		expect(r.stderr).toContain("stale local base");
		expect(r.stderr).not.toContain("REFUSED");
		expect(r.status).toBe(0);
		const month = new Date().toISOString().slice(0, 7).replace("-", "");
		expect(existsSync(join(UCLONE, "docs/plans/archive", month, "20261020_1500_upstream.md"))).toBe(true);
	} finally {
		rmSync(U, { recursive: true, force: true });
	}
});

test("queueClose returns 1 in-process on refusal without exiting, and returns 3 when flock is held", () => {
	const cfg = seed();
	expect(queueClose([], cfg)).toBe(1);
	const unlisted = join(TOY, "docs/plans/20261020_1600_unlisted.md");
	expect(queueClose([unlisted], cfg)).toBe(1);

	const lockPath = join(QUEUE_STATE, `close-${sha(unlisted)}.lock`);
	expect(isBusy(lockPath)).toBe(false);

	const held = tryLock(lockPath);
	expect(held).not.toBeNull();
	try {
		expect(queueClose([unlisted], cfg)).toBe(3);
	} finally {
		held!.release();
	}
	expect(isBusy(lockPath)).toBe(false);
	// Once released, queueClose acquires and releases the lock cleanly even on refusal.
	expect(queueClose([unlisted], cfg)).toBe(1);
	expect(isBusy(lockPath)).toBe(false);
});

test("detached done-check clone failure reports the clone error and never runs git checkout", () => {
	const D = mkdtempSync(join(tmpdir(), "ns-qclose-clone-fail-"));
	try {
		const DHOME = join(D, "home");
		const DAGENT = join(DHOME, "agent");
		const DSTATE = join(DHOME, "state");
		const DIX = join(DAGENT, "INDEX.md");
		const DREPO = join(DHOME, "projects/toy");
		const DBIN = join(D, "bin");
		const GITLOG = join(D, "git.log");
		for (const d of [join(DAGENT, "blockers"), join(DHOME, ".config/neurastream"), DSTATE, join(DREPO, "docs/plans"), DBIN]) {
			mkdirSync(d, { recursive: true });
		}
		const blocker = join(DAGENT, "blockers/no-push");
		writeFileSync(blocker, "#!/bin/sh\nexit 0\n");
		chmodSync(blocker, 0o755);
		writeFileSync(
			join(DHOME, ".config/neurastream/config.yml"),
			`paths:\n  home: "${DHOME}"\n  work_roots: ["${DREPO}"]\n  agent_dir: "${DAGENT}"\n  queue_index: "${DIX}"\n  blockers: "${join(DAGENT, "blockers")}"\n  queue_state: "${DSTATE}"\n  subagents: "${join(DAGENT, "notes/subagents.md")}"\n  cancelled: "${join(DAGENT, "CANCELLED.md")}"\n  unlock: "${join(DAGENT, ".guard-unlock")}"\n  guard_log: "${join(DHOME, "main-guard.log")}"\n  plan_guard_log: "${join(DHOME, "plan-guard.log")}"\n`,
		);
		gitRun("init", "-q", "-b", "main", DREPO);
		writeFileSync(join(DREPO, "f.txt"), "hello\n");
		gitRun("-C", DREPO, "add", "f.txt");
		gitRun("-C", DREPO, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");

		const DPLAN = join(DREPO, "docs/plans/20261020_1700_clonefail.md");
		const planBody = plan("Clone fail plan", "complete", []).replace(
			"# Clone fail plan\n",
			`# Clone fail plan\nWorktree: ${join(D, "missing-wt")}\nBranch: main\n`,
		);
		writeFileSync(DPLAN, planBody);
		writeFileSync(DIX, `${DPLAN}\n`);

		const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
		const stub = join(DBIN, "git");
		writeFileSync(
			stub,
			`#!/bin/sh\necho "$@" >> "${GITLOG}"\nfor a in "$@"; do\n  if [ "$a" = "clone" ]; then\n    echo "simulated clone failure" >&2\n    exit 128\n  fi\ndone\nexec "${realGit}" "$@"\n`,
		);
		chmodSync(stub, 0o755);

		const env = { ...childEnv(DHOME), PATH: `${DBIN}:${process.env.PATH}` };
		const r = spawnSync("bun", [CLI, "queue-close", DPLAN], { env, encoding: "utf8" });
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("simulated clone failure");
		const calls = readFileSync(GITLOG, "utf8");
		expect(calls).toContain("clone");
		expect(calls).not.toContain("checkout");
		const leftover = readdirSync(DSTATE).filter(n => n.startsWith("done-base-"));
		expect(leftover).toEqual([]);
	} finally {
		rmSync(D, { recursive: true, force: true });
	}
});

test("score.require_on_close: a complete plan closes only once agent-score has a record for it; a cancel never needs one", () => {
	const base = seed();
	const cfg: Config = { ...base, score: { ...base.score, require_on_close: true } };
	rmSync(join(TOY, "docs/plans/archive"), { recursive: true, force: true });
	rmSync(INDEX);
	writeFileSync(INDEX, `${COMPLETE}\n${CANCELLED}\n`);
	writeFileSync(COMPLETE, plan("Done plan", "complete", []));
	writeFileSync(CANCELLED, plan("Dropped plan", "cancelled", ['Cancelled by owner: 2026-10-27 "stop this work now"']));
	const events = join(cfg.paths.score_state, "events.jsonl");
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(events, `${JSON.stringify({ type: "accept", agent: "glm", plan: "/elsewhere/other.md", phase: "P1" })}\n`);
	expect(queueClose([COMPLETE], cfg)).toBe(1);
	expect(existsSync(COMPLETE)).toBe(true);
	expect(queueClose([CANCELLED], cfg)).toBe(0);
	writeFileSync(events, `${JSON.stringify({ type: "penalty", agent: "glm", kind: "rule-break", plan: COMPLETE, note: "x" })}\n`, { flag: "a" });
	expect(queueClose([COMPLETE], cfg)).toBe(0);
	expect(existsSync(COMPLETE)).toBe(false);
});

test("score.require_on_close: a plan in a docs/plans subfolder closes on the record agent-score writes for it", () => {
	const base = seed();
	const cfg: Config = { ...base, score: { ...base.score, require_on_close: true } };
	const nested = join(TOY, "docs/plans/immediate/20261020_1400_nested.md");
	mkdirSync(join(TOY, "docs/plans/immediate"), { recursive: true });
	rmSync(join(TOY, "docs/plans/archive"), { recursive: true, force: true });
	rmSync(INDEX);
	writeFileSync(INDEX, `${nested}\n`);
	writeFileSync(nested, plan("Nested plan", "complete", []));
	rmSync(join(cfg.paths.score_state, "events.jsonl"), { force: true });
	expect(queueClose([nested], cfg)).toBe(1);
	recordPenalty(cfg, { agent: "glm", kind: "rule-break", plan: canonicalPlan(nested), note: "x" });
	expect(queueClose([nested], cfg)).toBe(0);
	expect(existsSync(nested)).toBe(false);
});

const PLANNER_SUMMARY = "Summary: short summary of the work\nPlanner: freshplan";

test("queueClose auto-scores the plan's planner once; a type: plan record never satisfies require_on_close; a cancel scores 0", () => {
	const base = seed();
	const events = join(base.paths.score_state, "events.jsonl");
	const evs = (): Record<string, unknown>[] =>
		readFileSync(events, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
	// (b) a type: "plan" record alone is not a worker score: require_on_close still refuses
	rmSync(join(TOY, "docs/plans/archive"), { recursive: true, force: true });
	rmSync(INDEX);
	writeFileSync(INDEX, `${COMPLETE}\n${CANCELLED}\n`);
	writeFileSync(COMPLETE, plan("Auto-score plan", "complete", []).replace("Summary: short summary of the work", PLANNER_SUMMARY));
	writeFileSync(CANCELLED, plan("Auto-score cancel", "cancelled", ['Cancelled by owner: 2026-10-27 "stop this work now"']).replace("Summary: short summary of the work", PLANNER_SUMMARY));
	mkdirSync(base.paths.score_state, { recursive: true });
	writeFileSync(events, `${JSON.stringify({ type: "plan", agent: "freshplan", plan: COMPLETE, plan_key: "toy/20261020_1200_done.md", weight: 7 })}\n`);
	const strict: Config = { ...base, score: { ...base.score, require_on_close: true } };
	expect(queueClose([COMPLETE], strict)).toBe(1);
	expect(existsSync(COMPLETE)).toBe(true);
	// (a) a normal close auto-writes exactly one planner record; scoring again adds none
	rmSync(events);
	expect(queueClose([COMPLETE], base)).toBe(0);
	const month = new Date().toISOString().slice(0, 7).replace("-", "");
	const archived = join(TOY, "docs/plans/archive", month, "20261020_1200_done.md");
	expect(existsSync(archived)).toBe(true);
	let records = evs();
	expect(records).toHaveLength(1);
	expect(records[0]).toMatchObject({ type: "plan", agent: "freshplan", status: "complete", plan_key: "toy/20261020_1200_done.md" });
	expect(scorePlanOnClose(archived, readFileSync(archived, "utf8"), "complete", base, {}).added).toBe(0);
	expect(evs()).toHaveLength(1);
	// (c) a cancelled close records a 0-pt planner event
	rmSync(INDEX);
	writeFileSync(INDEX, `${CANCELLED}\n`);
	expect(queueClose([CANCELLED], base)).toBe(0);
	records = evs();
	expect(records).toHaveLength(2);
	expect(records[1]).toMatchObject({ type: "plan", agent: "freshplan", status: "cancelled", weight: 0 });
});

function makeSerialSandbox(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const home = join(dir, "home");
	const agent = join(home, "agent");
	const state = join(home, "state");
	const repo = join(home, "projects/toy");
	const index = join(agent, "INDEX.md");
	const heavyLock = join(state, "heavy.lock");
	const heavyOwner = join(state, "heavy.owner");
	const heavyLog = join(state, "heavy.log");
	for (const d of [join(agent, "blockers"), join(home, ".config/neurastream"), state, join(repo, "docs/plans")]) {
		mkdirSync(d, { recursive: true });
	}
	const blocker = join(agent, "blockers/no-push");
	writeFileSync(blocker, "#!/bin/sh\nexit 0\n");
	chmodSync(blocker, 0o755);
	writeFileSync(
		join(home, ".config/neurastream/config.yml"),
		`paths:
  home: "${home}"
  work_roots: ["${repo}"]
  agent_dir: "${agent}"
  queue_index: "${index}"
  blockers: "${join(agent, "blockers")}"
  queue_state: "${state}"
  subagents: "${join(agent, "notes/subagents.md")}"
  cancelled: "${join(agent, "CANCELLED.md")}"
  unlock: "${join(agent, ".guard-unlock")}"
  guard_log: "${join(home, "main-guard.log")}"
  plan_guard_log: "${join(home, "plan-guard.log")}"
  heavy_lock: "${heavyLock}"
  heavy_owner: "${heavyOwner}"
  heavy_log: "${heavyLog}"
`,
	);
	gitRun("init", "-q", "-b", "main", repo);
	const writePlan = (name: string, status: "complete" | "cancelled", doneCheck: string, extra: string[] = []): string => {
		const p = join(repo, "docs/plans", name);
		writeFileSync(p, plan(name, status, extra).replace("## Done check\n`true`", `## Done check\n\`${doneCheck}\``));
		return p;
	};
	return { dir, home, agent, state, repo, index, heavyLock, heavyOwner, heavyLog, writePlan };
}

async function readUntilText(stream: ReadableStream<Uint8Array>, marker: string): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let seen = "";
	while (!seen.includes(marker)) {
		const { value, done } = await reader.read();
		if (done) break;
		seen += decoder.decode(value);
	}
	reader.releaseLock();
	return seen;
}

test("(a) parallel queue-close runs serialize their done checks through heavy-run", async () => {
	const s = makeSerialSandbox("ns-qclose-serial-a-");
	try {
		const stamps = join(s.dir, "stamps.txt");
		const planA = s.writePlan("20261020_1801_a.md", "complete", `echo "start A" >> "${stamps}"; sleep 0.3; echo "end A" >> "${stamps}"`);
		const planB = s.writePlan("20261020_1802_b.md", "complete", `echo "start B" >> "${stamps}"; sleep 0.3; echo "end B" >> "${stamps}"`);
		writeFileSync(s.index, `${planA}\n${planB}\n`);

		const spawnClose = (p: string) =>
			Bun.spawn(["bun", CLI, "queue-close", p], { env: childEnv(s.home), stdout: "pipe", stderr: "pipe" });
		const procA = spawnClose(planA);
		const procB = spawnClose(planB);
		const [codeA, codeB] = await Promise.all([procA.exited, procB.exited]);
		expect(codeA).toBe(0);
		expect(codeB).toBe(0);
		expect(existsSync(planA)).toBe(false);
		expect(existsSync(planB)).toBe(false);

		const lines = readFileSync(stamps, "utf8").trim().split("\n");
		expect(lines).toHaveLength(4);
		expect(lines[1]).toBe(lines[0]!.replace("start", "end"));
		expect(lines[3]).toBe(lines[2]!.replace("start", "end"));
	} finally {
		rmSync(s.dir, { recursive: true, force: true });
	}
});

test("(b) queue-close waits on an external heavy-run holder and prints waiting message", async () => {
	const s = makeSerialSandbox("ns-qclose-serial-b-");
	try {
		const marker = join(s.dir, "marker.txt");
		const planA = s.writePlan("20261020_1803_ext.md", "complete", `touch "${marker}"`);
		writeFileSync(s.index, `${planA}\n`);

		const holder = Bun.spawn(["bun", CLI, "heavy-run", "ext", "hold", "--", "sh", "-c", "echo READY; read x"], {
			env: childEnv(s.home),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			await readUntilText(holder.stdout, "READY");

			const closer = Bun.spawn(["bun", CLI, "queue-close", planA], {
				env: childEnv(s.home),
				stdout: "pipe",
				stderr: "pipe",
			});
			const stderrSeen = await readUntilText(closer.stderr, "[heavy-run] waiting — busy: ext | hold");
			expect(stderrSeen).toContain("[heavy-run] waiting — busy: ext | hold");
			expect(existsSync(marker)).toBe(false);

			holder.stdin.end();
			await holder.exited;
			const code = await closer.exited;
			expect(code).toBe(0);
			expect(existsSync(planA)).toBe(false);
			expect(existsSync(marker)).toBe(true);
		} finally {
			try { holder.kill(); } catch {}
		}
	} finally {
		rmSync(s.dir, { recursive: true, force: true });
	}
});

test("(c) re-entrant direction 1: heavy-run wrapping queue-close does not deadlock and keeps outer owner", () => {
	const s = makeSerialSandbox("ns-qclose-serial-c-");
	try {
		const ownerSnap = join(s.dir, "owner-during-check.txt");
		const planA = s.writePlan("20261020_1804_outer.md", "complete", `cat "${s.heavyOwner}" > "${ownerSnap}"`);
		writeFileSync(s.index, `${planA}\n`);

		const r = spawnSync("bun", [CLI, "heavy-run", "outer", "wrap", "--", "bun", CLI, "queue-close", planA], {
			env: childEnv(s.home),
			encoding: "utf8",
			timeout: 10_000,
		});
		expect(r.status).toBe(0);
		expect(existsSync(planA)).toBe(false);
		expect(readFileSync(ownerSnap, "utf8")).toMatch(/^outer \| wrap \| since /);
	} finally {
		rmSync(s.dir, { recursive: true, force: true });
	}
});

test("(d) re-entrant direction 2: queue-close done check calling heavy-run keeps owner, while different lock path still serializes", () => {
	const s1 = makeSerialSandbox("ns-qclose-serial-d1-");
	const s2 = makeSerialSandbox("ns-qclose-serial-d2-");
	try {
		const innerOut = join(s1.dir, "inner.txt");
		const ownerAfter = join(s1.dir, "owner-after.txt");
		const stamps2 = join(s2.dir, "stamps2.txt");
		const script = `
bun "${CLI}" heavy-run inner check -- sh -c 'echo inner-ok > "${innerOut}"' &&
cat "${s1.heavyOwner}" > "${ownerAfter}" &&
HOME="${s2.home}" bun -e '
const [a, b] = await Promise.all([
  Bun.spawn(["bun", "${CLI}", "heavy-run", "A", "other", "--", "sh", "-c", "echo \\"start A\\" >> \\"${stamps2}\\"; sleep 0.2; echo \\"end A\\" >> \\"${stamps2}\\""]).exited,
  Bun.spawn(["bun", "${CLI}", "heavy-run", "B", "other", "--", "sh", "-c", "echo \\"start B\\" >> \\"${stamps2}\\"; sleep 0.2; echo \\"end B\\" >> \\"${stamps2}\\""]).exited,
]);
if (a !== 0 || b !== 0) process.exit(1);
'`;
		const planA = s1.writePlan("20261020_1805_inner.md", "complete", script.trim().replace(/\n/g, " "));
		writeFileSync(s1.index, `${planA}\n`);

		const r = spawnSync("bun", [CLI, "queue-close", planA], {
			env: childEnv(s1.home),
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(r.status).toBe(0);
		expect(existsSync(planA)).toBe(false);
		expect(readFileSync(innerOut, "utf8").trim()).toBe("inner-ok");
		expect(readFileSync(ownerAfter, "utf8")).toContain("queue-close | 20261020_1805_inner.md");
		const lines = readFileSync(stamps2, "utf8").trim().split("\n");
		expect(lines).toHaveLength(4);
		expect(lines[1]).toBe(lines[0]!.replace("start", "end"));
		expect(lines[3]).toBe(lines[2]!.replace("start", "end"));
	} finally {
		rmSync(s1.dir, { recursive: true, force: true });
		rmSync(s2.dir, { recursive: true, force: true });
	}
});

test("(e) cancel and cached done-check paths do not block on an external heavy-run holder", async () => {
	const s = makeSerialSandbox("ns-qclose-serial-e-");
	try {
		const cachedPlan = s.writePlan("20261020_1806_cached.md", "complete", "true");
		const cancelledPlan = s.writePlan("20261020_1807_cancel.md", "cancelled", "true", ['Cancelled by owner: 2026-10-27 "drop"']);
		writeFileSync(s.index, `${cachedPlan}\n`);
		expect(spawnSync("bun", [CLI, "queue-close", cachedPlan], { env: childEnv(s.home), encoding: "utf8" }).status).toBe(0);
		const month = new Date().toISOString().slice(0, 7).replace("-", "");
		const archived = join(s.repo, "docs/plans/archive", month, "20261020_1806_cached.md");
		copyFileSync(archived, cachedPlan);
		rmSync(archived);
		rmSync(s.index);
		writeFileSync(s.index, `${cachedPlan}\n${cancelledPlan}\n`);

		const holder = Bun.spawn(["bun", CLI, "heavy-run", "ext", "hold", "--", "sh", "-c", "echo READY; read x"], {
			env: childEnv(s.home),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		await readUntilText(holder.stdout, "READY");
		try {
			const rCancel = spawnSync("bun", [CLI, "queue-close", cancelledPlan], {
				env: childEnv(s.home),
				encoding: "utf8",
				timeout: 5_000,
			});
			expect(rCancel.status).toBe(0);
			expect(existsSync(cancelledPlan)).toBe(false);

			const rCached = spawnSync("bun", [CLI, "queue-close", cachedPlan], {
				env: childEnv(s.home),
				encoding: "utf8",
				timeout: 5_000,
			});
			expect(rCached.status).toBe(0);
			expect(existsSync(cachedPlan)).toBe(false);
		} finally {
			holder.stdin.end();
			await holder.exited;
		}
	} finally {
		rmSync(s.dir, { recursive: true, force: true });
	}
});

test("(f) queue-close waits on active CI job and runs done check after CI release", async () => {
	const s = makeSerialSandbox("ns-qclose-serial-f-");
	try {
		const bin = join(s.dir, "ci-bin");
		mkdirSync(bin);
		const sock = join(s.dir, "runner.sock");
		const jobsFile = join(s.dir, "ci-jobs.txt");
		writeFileSync(sock, "");
		writeFileSync(jobsFile, "c111\t18948423980\thttps://gitlab.example/jobs/18948423980\n");
		writeFileSync(join(bin, "ps"), "#!/bin/sh\necho 'gitlab-runner'\n");
		writeFileSync(
			join(bin, "docker"),
			`#!/bin/sh
if [ "$1" = "--host" ] || [ "$1" = "-H" ]; then shift 2; fi
if [ "$1" = "context" ] && [ "$2" = "inspect" ]; then printf 'unix://%s\\n' ${JSON.stringify(sock)}; exit 0; fi
if [ "$1" = "ps" ]; then cat ${JSON.stringify(jobsFile)}; exit 0; fi
exit 1
`,
		);
		chmodSync(join(bin, "ps"), 0o755);
		chmodSync(join(bin, "docker"), 0o755);

		const marker = join(s.dir, "marker.txt");
		const planA = s.writePlan("20261020_1808_ci.md", "complete", `touch "${marker}"`);
		writeFileSync(s.index, `${planA}\n`);

		const env = { ...childEnv(s.home), PATH: `${bin}:${pathBefore ?? ""}` };
		const closer = Bun.spawn(["bun", CLI, "queue-close", planA], { env, stdout: "pipe", stderr: "pipe" });
		try {
			const stderrSeen = await readUntilText(closer.stderr, "[heavy-run] waiting — busy: CI job 18948423980");
			expect(stderrSeen).toContain("[heavy-run] waiting — busy: CI job 18948423980 | https://gitlab.example/jobs/18948423980");
			expect(existsSync(marker)).toBe(false);

			writeFileSync(jobsFile, "");
			const code = await closer.exited;
			expect(code).toBe(0);
			expect(existsSync(planA)).toBe(false);
			expect(existsSync(marker)).toBe(true);
		} finally {
			try { closer.kill(); } catch {}
		}
	} finally {
		rmSync(s.dir, { recursive: true, force: true });
	}
});

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	for (const [k, v] of Object.entries(queueEnvBefore)) if (v !== undefined) process.env[k] = v;
	if (pathBefore === undefined) delete process.env.PATH;
	else process.env.PATH = pathBefore;
	rmSync(TMP, { recursive: true, force: true });
});
