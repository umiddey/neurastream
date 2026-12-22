// `neurastream spawn compare`: two arms, one task, a blind choice. Real git repos in a temp HOME, fixture runners only.

import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSpawn } from "../src/cli/spawn.ts";
import { nowSec, strftime } from "../src/core/clock.ts";
import { armRows, checkPair, type ArmRow } from "../src/core/compare.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { recordBudgets, subCallCap } from "../src/core/guards.ts";
import { appendRunRow, endRunRow } from "../src/core/oc-run.ts";
import { recordOut } from "../src/core/provider-state.ts";
import { queueClose } from "../src/core/queue-close.ts";
import type { AgentRunner, SpawnHandle, SpawnLaunchSpec } from "../src/core/runner.ts";

const REPO = join(import.meta.dir, "..");
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "neurastream-home-compare-")));
const HOME = join(TMP, "home");
const TOY = join(TMP, "repo");
const TREES = [join(TMP, "tree-one"), join(TMP, "tree-two")] as const;
const PLANS = [join(TOY, "docs/plans/20261201_0000_one.md"), join(TOY, "docs/plans/20261201_0000_two.md")] as const;
const AGENT_DIR = join(HOME, ".config/neurastream");
const STATE = join(HOME, ".local/state/queue");
const SCORE = join(HOME, ".local/state/agent-score");
const INDEX = join(AGENT_DIR, "INDEX.md");
const SUBAGENTS = join(AGENT_DIR, "subagents.md");
const BRIEF = join(TMP, "brief.md");
const CHECK = "grep -q good src/a.ts && test ! -e ignored.txt";
let cfg: Config;

const savedEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_") || k === "PATH"));
for (const k of Object.keys(savedEnv)) if (k !== "PATH") delete process.env[k];
// heavy-run waits for foreign test runners; the suite itself is one, so `ps` shows none here.
const NO_RUNNER_BIN = join(TMP, "no-runner-bin");
mkdirSync(NO_RUNNER_BIN, { recursive: true });
writeFileSync(join(NO_RUNNER_BIN, "ps"), "#!/bin/sh\necho '1 sh'\n");
chmodSync(join(NO_RUNNER_BIN, "ps"), 0o755);
process.env.PATH = `${NO_RUNNER_BIN}:${process.env.PATH ?? ""}`;
afterAll(() => {
	Object.assign(process.env, savedEnv);
	rmSync(TMP, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
	const r = spawnSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}

/** Writes `files` in a checkout and commits them; returns the new commit. */
function commit(dir: string, files: Record<string, string>): string {
	for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
	git(dir, "add", "-A");
	git(dir, "commit", "-qm", "change by a secret author");
	return git(dir, "rev-parse", "HEAD");
}

function edit(file: string, from: string, to: string): void {
	const text = readFileSync(file, "utf8");
	expect(text).toContain(from);
	writeFileSync(file, text.replace(from, to));
}

function planText(arm: 0 | 1): string {
	return `# Toy plan ${arm + 1}

Worktree: ${TREES[arm]}
Branch: ${["feat/one", "feat/two"][arm]}

## Goal
- Make the toy good.

## Forbidden
- Never skip tests.

## Blockers
- no-push

## Phases
- [ ] P1 make it good — verify: \`bun test\`

## Done check
\`${CHECK}\`

## Code read by Main
- src/a.ts

## Progress
Status: open

- 2026-12-01 00:00 Main: started.
`;
}

beforeEach(() => {
	for (const dir of [HOME, TOY, ...TREES]) rmSync(dir, { recursive: true, force: true });
	for (const dir of [join(TOY, "docs/plans"), join(TOY, "src"), join(TOY, "tests"), join(AGENT_DIR, "blockers"), join(AGENT_DIR, "notes"), STATE]) mkdirSync(dir, { recursive: true });
	git(TOY, "init", "-q", "-b", "main");
	commit(TOY, { "src/a.ts": "export const a = 1;\n", "tests/a.test.ts": "// decides\n", ".gitignore": "ignored.txt\ndocs/\n" });
	git(TOY, "worktree", "add", "-q", "-b", "feat/one", TREES[0]);
	git(TOY, "worktree", "add", "-q", "-b", "feat/two", TREES[1]);
	writeFileSync(PLANS[0], planText(0));
	writeFileSync(PLANS[1], planText(1));
	writeFileSync(INDEX, `${PLANS.join("\n")}\n`);
	writeFileSync(SUBAGENTS, "## Allowed\n\n- `zebra`\n- `walrus`\n");
	writeFileSync(join(AGENT_DIR, "CANCELLED.md"), "");
	writeFileSync(BRIEF, "Do P1 as the plan says.\n");
	writeFileSync(join(STATE, "incidents-daily.json"), JSON.stringify({ date: strftime(nowSec(), "%Y-%m-%d") }));
	writeFileSync(join(STATE, "incident-scan.json"), JSON.stringify({ lastScan: nowSec() + 86400, mainTs: 0 }));
	const blocker = join(AGENT_DIR, "blockers/no-push");
	writeFileSync(blocker, readFileSync(join(REPO, "blockers/no-push"), "utf8").replace("../src/core/blockers.ts", join(REPO, "src/core/blockers.ts")));
	chmodSync(blocker, 0o755);
	const file = join(AGENT_DIR, "config.yml");
	writeFileSync(file, `paths:
  home: "${HOME}"
  work_roots: ["${TOY}"]
  config_dir: "${AGENT_DIR}"
  agent_dir: "${AGENT_DIR}"
  score_state: "${SCORE}"
  queue_state: "${STATE}"
  queue_index: "${INDEX}"
  blockers: "${join(AGENT_DIR, "blockers")}"
  notes: "${join(AGENT_DIR, "notes")}"
  ranking_board: "${join(AGENT_DIR, "notes/subagent-ranking.md")}"
  subagents: "${SUBAGENTS}"
  cancelled: "${join(AGENT_DIR, "CANCELLED.md")}"
  unlock: "${join(AGENT_DIR, ".guard-unlock")}"
  guard_log: "${join(HOME, "main-guard.log")}"
  plan_guard_log: "${join(HOME, "plan-guard.log")}"
guards:
  ledger_command: "true"
  sub_max_calls: 120
  sub_max_calls_cap: 150
review:
  agents: []
  plan: false
spawn:
  profiles:
    zebra: { harness: omp, fallback_harness: claude, role: implementer, model: acme/zz-nine, provider: acme }
    walrus: { harness: omp, fallback_harness: claude, role: implementer, model: bolt/qq-seven, provider: bolt }
    same: { harness: omp, role: implementer, model: acme/zz-nine, provider: acme }
    critic: { harness: omp, role: reviewer, model: bolt/other, provider: bolt }
`);
	cfg = loadConfig({ file, home: HOME, env: {} });
});

/** A runner that keeps its panes in `names`; `onStart` runs inside `start`, before the pane exists. */
function panes(onStart: (spec: SpawnLaunchSpec) => void = () => {}): { runner: AgentRunner; names: string[]; calls: string[] } {
	const names: string[] = [];
	const calls: string[] = [];
	return {
		names,
		calls,
		runner: {
			name: "herdr",
			async start(spec): Promise<SpawnHandle> {
				calls.push(`start ${spec.name}`);
				onStart(spec);
				names.push(spec.name);
				return { runner: "herdr", target: spec.name, name: spec.name, paneId: `pane-${spec.name}`, kind: spec.kind, cwd: spec.cwd };
			},
			async send() {
				calls.push("send");
				return { state: "idle" };
			},
			async wait() {
				return { state: "working" };
			},
			async read() {
				return "";
			},
			async list() {
				calls.push("list");
				return names.map((name) => ({ name, kind: "omp", paneId: `pane-${name}`, state: "working" as const, cwd: TOY }));
			},
			async stop() {
				calls.push("stop");
			},
		},
	};
}

async function cli(args: string[], fake = panes(), getRunner: () => AgentRunner = () => fake.runner): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runSpawn(["compare", ...args], { loadConfig: () => cfg, getRunner, env: {}, out: (l) => out.push(l), err: (l) => err.push(l) });
	return { code, out: out.join("\n"), err: err.join("\n") };
}

function start(over: Record<string, string> = {}): string[] {
	const flags = { "--id": "t1", "--agents": "zebra,walrus", "--plans": PLANS.join(","), "--phase": "P1", "--brief-file": BRIEF, "--calls": "200", "--trust": "tests/a.test.ts", ...over };
	return ["start", ...Object.entries(flags).flat()];
}

/** Records arms of trial `id` as started without a launch, the way `start` would. */
function recordArms(...arms: (1 | 2)[]): void {
	const spec = { id: "t1", agents: ["zebra", "walrus"], plans: [...PLANS], phase: "P1", brief: readFileSync(BRIEF, "utf8"), calls: 200, trusted: ["tests/a.test.ts"] };
	const checked = checkPair(cfg, spec);
	expect(checked.problems).toEqual([]);
	for (const l of checked.launch) {
		if (!arms.includes(l.compare.arm)) continue;
		appendRunRow(cfg, { agent: l.name, model: cfg.spawn.profiles[l.agent]!.model!, plan: l.plan, cwd: l.cwd, start: 1000 + l.compare.arm, phase: "P1", role: "implementer", category: "implement", profile: l.agent, compare: l.compare });
	}
}

test("a clean dry run prints the terms, calls no runner and records nothing", async () => {
	const fake = panes();
	const r = await cli([...start(), "--dry-run"], fake);
	expect(r).toMatchObject({ code: 0, err: "" });
	expect(r.out).toContain(`base ${git(TOY, "rev-parse", "HEAD")}`);
	expect(r.out).toContain(`check ${CHECK}`);
	expect(r.out).toContain("trusted tests/a.test.ts");
	expect(r.out).toContain("calls per arm 100");
	expect(r.out).toContain("gates run only at launch");
	expect(fake.calls).toEqual([]);
	expect(armRows(cfg)).toEqual([]);
});

const none = (): void => {};
function inBothPlans(from: string, to: string): void {
	for (const p of PLANS) edit(p, from, to);
}
const refusals: [string, () => void, Record<string, string>, string][] = [
	["a bad id", none, { "--id": "Bad_Id" }, "must match"],
	["one agent", none, { "--agents": "zebra" }, "exactly two agents"],
	["too few calls", none, { "--calls": "19" }, "must be 10 to 150"],
	["too many calls", none, { "--calls": "400" }, "must be 10 to 150"],
	["calls that are no number", none, { "--calls": "many" }, "must be 10 to 150"],
	["an unknown profile", none, { "--agents": "zebra,nobody" }, '"nobody" is not an implementer'],
	["a reviewer profile", none, { "--agents": "zebra,critic" }, '"critic" is not an implementer'],
	["equal models", none, { "--agents": "zebra,same" }, "both arms use acme/zz-nine"],
	["a provider that is out", () => recordOut(cfg, "bolt", nowSec() + 3600, "test"), {}, "provider bolt is out"],
	["an unindexed plan", () => writeFileSync(INDEX, `${PLANS[0]}\n`), {}, "is not an open indexed plan"],
	["a completed plan", () => edit(PLANS[1], "Status: open", "Status: complete"), {}, "is not an open indexed plan"],
	["one plan twice", none, { "--plans": `${PLANS[0]},${PLANS[0]}` }, "both arms use worktree"],
	["a dirty worktree", () => writeFileSync(join(TREES[1], "junk.txt"), "x"), {}, "is not a clean checkout"],
	["a foreign branch", () => { git(TREES[1], "checkout", "-q", "--detach"); }, {}, "is not on feat/two"],
	["different commits", () => { commit(TREES[1], { "src/b.ts": "x\n" }); }, {}, "different commits"],
	["a ticked phase", () => inBothPlans("- [ ] P1", "- [x] P1"), {}, "P1 is not an open phase"],
	["different plan text", () => edit(PLANS[1], "Make the toy good", "Make the toy great"), {}, "the two plans differ"],
	["plan text that names a branch", () => inBothPlans("Make the toy good", "Make feat/one good"), {}, "the plan text names feat/one"],
	["a brief that names a plan", () => writeFileSync(BRIEF, `Do P1 of ${PLANS[0]}\n`), {}, "the brief names"],
	["a brief that names a worktree", () => writeFileSync(BRIEF, `Do P1 in ${TREES[1]}\n`), {}, "the brief names"],
	["a brief with its own budget", () => writeFileSync(BRIEF, "Do P1\nCall budget: 50\n"), {}, "no Call budget line"],
	["a branch that names the model", () => { git(TREES[1], "checkout", "-qb", "feat/QQ-Seven"); edit(PLANS[1], "feat/two", "feat/QQ-Seven"); }, {}, 'names "qq-seven"'],
	["a trusted path that is not there", none, { "--trust": "tests/a.test.ts,tests/b.test.ts" }, "trusted path tests/b.test.ts does not exist"],
];
for (const [name, arrange, over, text] of refusals)
	test(`start refuses ${name}`, async () => {
		arrange();
		const fake = panes();
		const r = await cli([...start(over), "--dry-run"], fake);
		expect(r.code).toBe(2);
		expect(r.err).toContain(text);
		expect(fake.calls).toEqual([]);
		expect(armRows(cfg)).toEqual([]);
	});

test("start lists every problem at once", async () => {
	const r = await cli([...start({ "--calls": "19", "--agents": "zebra,same" }), "--dry-run"]);
	expect(r.err).toContain("must be 10 to 150");
	expect(r.err).toContain("both arms use acme/zz-nine");
});

test("with one spent arm only the missing arm is checked, against the recorded terms", async () => {
	recordArms(1);
	edit(PLANS[0], "- [ ] P1", "- [x] P1");
	commit(TREES[0], { "src/a.ts": "good\n" });
	const ok = await cli([...start(), "--dry-run"]);
	expect(ok).toMatchObject({ code: 0, err: "" });
	expect(ok.out).toContain("cmp-t1-1: lost (no pane)");
	expect(ok.out).toContain("would start cmp-t1-2;");

	expect((await cli([...start({ "--calls": "220" }), "--dry-run"])).err).toContain("differ from the recorded start");
	writeFileSync(BRIEF, "Do P1 in another way.\n");
	expect((await cli([...start(), "--dry-run"])).err).toContain("differ from the recorded start");
	writeFileSync(BRIEF, "Do P1 as the plan says.\n");
	edit(PLANS[1], "Make the toy good", "Make the toy great");
	expect((await cli([...start(), "--dry-run"])).err).toContain("differ from the recorded start");
});

test("with both arms spent start prints their states and checks nothing else", async () => {
	recordArms(1, 2);
	writeFileSync(INDEX, "");
	const r = await cli([...start(), "--dry-run"]);
	expect(r).toMatchObject({ code: 0, err: "" });
	expect(r.out).toContain("cmp-t1-1: lost");
	expect(r.out).toContain("cmp-t1-2: lost");
});

/** The panes a fixture runner was asked to open. */
function started(fake: { calls: string[] }): string[] {
	return fake.calls.filter((c) => c.startsWith("start "));
}

test("start records the row and the call cap before each pane opens", async () => {
	const seen: unknown[] = [];
	const fake = panes((spec) => {
		const row = armRows(cfg, "t1").find((r) => r.agent === spec.name)!;
		seen.push([row.compare.arm, row.model, row.cwd, row.end, row.callBudget, subCallCap(spec.name, cfg)]);
	});
	expect((await cli(start(), fake)).code).toBe(0);
	expect(seen).toEqual([
		[1, "acme/zz-nine", TREES[0], undefined, 100, 100],
		[2, "bolt/qq-seven", TREES[1], undefined, 100, 100],
	]);
	expect(armRows(cfg).map((r) => r.end)).toEqual([undefined, undefined]);
});

test("an unwritable ledger opens no pane for an arm", async () => {
	mkdirSync(join(SCORE, "oc-runs.jsonl"), { recursive: true });
	const fake = panes();
	expect((await cli(start(), fake)).code).toBe(1);
	expect(started(fake)).toEqual([]);
});

test("an unwritable ledger does not stop an ordinary spawn", async () => {
	mkdirSync(join(SCORE, "oc-runs.jsonl"), { recursive: true });
	const fake = panes();
	const code = await runSpawn(["--agent", "zebra", "--name", "plain", "--plan", PLANS[0], "--cwd", TREES[0], "--brief", "Do P1", "--no-wait"], { loadConfig: () => cfg, getRunner: () => fake.runner, env: {}, out: () => {}, err: () => {} });
	expect(code).toBe(0);
	expect(started(fake)).toEqual(["start plain"]);
});

test("an open row without a pane is never launched again, also after both phases are ticked", async () => {
	recordArms(1, 2);
	inBothPlans("- [ ] P1", "- [x] P1");
	const fake = panes();
	expect((await cli(start(), fake)).code).toBe(0);
	expect(started(fake)).toEqual([]);
});

test("two starts at once open one pane per arm", async () => {
	const fake = panes();
	const codes = (await Promise.all([cli(start(), fake), cli(start(), fake)])).map((r) => r.code);
	expect(codes).toContain(0);
	expect(codes).toContain(1);
	expect(started(fake)).toEqual(["start cmp-t1-1", "start cmp-t1-2"]);
	expect(armRows(cfg)).toHaveLength(2);
});

test("a start that loses the arm to other terms cannot change the winner's cap or row", async () => {
	const fake = panes();
	let lookups = 0;
	const r = await cli(start({ "--calls": "160" }), fake, () => {
		// The second lookup comes after every check, right before the launch.
		if (++lookups === 2) {
			recordArms(1);
			recordBudgets({ "cmp-t1-1": 100 }, cfg.paths);
		}
		return fake.runner;
	});
	expect(r.code).toBe(1);
	expect(r.err).toContain("already recorded");
	expect(started(fake)).toEqual([]);
	expect(subCallCap("cmp-t1-1", cfg)).toBe(100);
	expect(armRows(cfg).map((row) => [row.agent, row.end])).toEqual([["cmp-t1-1", undefined]]);
});

test("a failed budget write ends the row, opens no pane and spends the arm", async () => {
	mkdirSync(join(STATE, "spawn-budgets.json"));
	const fake = panes();
	const r = await cli(start(), fake);
	expect(r.code).toBe(1);
	expect(r.err).toContain("could not record the call budget of cmp-t1-1");
	expect(armRows(cfg)).toMatchObject([{ agent: "cmp-t1-1", exit: 1, final: false }]);
	await cli(start(), fake);
	expect(armRows(cfg).filter((row) => row.agent === "cmp-t1-1")).toHaveLength(1);
	expect(started(fake)).toEqual([]);
});

test("an arm that never takes its brief stops the trial before arm 2 is paid for, also on a rerun", async () => {
	const fake = panes();
	fake.runner.wait = async () => ({ state: "idle" });
	const r = await cli(start(), fake);
	expect(r.code).toBe(1);
	expect(r.err).toContain("cmp-t1-1 did not start or never took its brief");
	expect(started(fake)).toEqual(["start cmp-t1-1"]);
	expect(armRows(cfg)).toMatchObject([{ agent: "cmp-t1-1", exit: 1, final: false }]);

	const again = panes();
	const rerun = await cli(start(), again);
	expect(rerun.code).toBe(2);
	expect(rerun.err).toContain("cmp-t1-1 ended without a result");
	expect(started(again)).toEqual([]);
});

test("when a gate refuses arm 2 the same command later starts only arm 2", async () => {
	writeFileSync(SUBAGENTS, "## Allowed\n\n- `zebra`\n");
	const fake = panes();
	const refused = await cli(start(), fake);
	expect(refused.code).toBe(1);
	expect(refused.err).toContain('agent "walrus" is not in');
	expect(started(fake)).toEqual(["start cmp-t1-1"]);

	edit(PLANS[0], "- [ ] P1", "- [x] P1");
	commit(TREES[0], { "src/a.ts": "good\n" });
	writeFileSync(SUBAGENTS, "## Allowed\n\n- `zebra`\n- `walrus`\n");
	const resumed = await cli(start(), fake);
	expect(resumed.code).toBe(0);
	expect(resumed.out).toContain("cmp-t1-1: running");
	expect(started(fake)).toEqual(["start cmp-t1-1", "start cmp-t1-2"]);
});

const PACKET = join(SCORE, "compare/t1.md");

/** Both arms ran and committed their `src/a.ts`; only a text with "good" passes the check. */
function endArms(one = "good one\n", two = "good two\n"): void {
	recordArms(1, 2);
	commit(TREES[0], { "src/a.ts": one });
	commit(TREES[1], { "src/a.ts": two });
	for (const arm of [1, 2]) endRunRow(cfg, `cmp-t1-${arm}`, 1000 + arm, { exit: 0, final: true });
}

/** Runs `judge`; returns the sha256 it printed. */
async function judge(): Promise<string> {
	const r = await cli(["judge", "--id", "t1"]);
	expect(r).toMatchObject({ code: 0, err: "" });
	return /^sha256 ([0-9a-f]{64})$/m.exec(r.out)![1]!;
}

function verdict(...flags: string[]): Promise<{ code: number; out: string; err: string }> {
	return cli(["verdict", "--id", "t1", ...flags]);
}

function labelled(label: "A" | "B"): ArmRow {
	return armRows(cfg, "t1").find((r) => r.compare.label === label)!;
}

/** Marks an arm's plan complete and closes it; returns the exit code and everything it said. */
function close(plan: string): { code: number; said: string } {
	edit(plan, "- [ ] P1", "- [x] P1");
	edit(plan, "Status: open", "Status: complete");
	let said = "";
	const spies = (["log", "error", "warn"] as const).map((m) => spyOn(console, m).mockImplementation((...a: unknown[]) => { said += `${a.join(" ")}\n`; }));
	try {
		return { code: queueClose([plan], cfg), said };
	} finally {
		for (const s of spies) s.mockRestore();
	}
}

test("judge freezes both arms, runs the check on clean clones and tells nobody who is A", async () => {
	endArms("good one\n", "poor two\n");
	// Ignored by git, so the worktree is clean; the check would fail if it ran there.
	writeFileSync(join(TREES[0], "ignored.txt"), "x");
	const r = await cli(["judge", "--id", "t1"]);
	expect(r).toMatchObject({ code: 0, err: "" });
	const packet = readFileSync(PACKET, "utf8");
	for (const text of [r.out, packet]) expect(text).not.toMatch(/zebra|walrus|zz-nine|qq-seven|cmp-t1|feat\/|tree-|secret author/);
	expect(packet).toContain("Make the toy good.");
	expect(armRows(cfg, "t1").map((row) => row.compare.exit === 0)).toEqual([true, false]);
	for (const label of ["A", "B"] as const) {
		const row = labelled(label);
		expect(row.compare.commit).toBe(git(row.cwd, "rev-parse", "HEAD"));
		const patch = packet.split("# Patch ").find((part) => part.startsWith(`${label}: check exit ${row.compare.exit}\n`));
		expect(patch).toContain(row.compare.arm === 1 ? "+good one" : "+poor two");
	}
	expect((await cli(["judge", "--id", "t1"])).err).toContain("not yet judged");
});

test("judge warns when a patch names a model", async () => {
	endArms("good, says zz-nine\n");
	const r = await cli(["judge", "--id", "t1"]);
	expect(r.code).toBe(0);
	expect(r.out).toContain('WARNING: the packet contains "zz-nine"');
	expect(armRows(cfg, "t1").map((row) => row.compare.leak)).toEqual([true, true]);
});

const unjudgeable: [string, () => void, string][] = [
	["an arm that still runs", () => recordArms(1, 2), "both arms must be recorded, ended"],
	["a dirty arm", () => { endArms(); writeFileSync(join(TREES[1], "notes.txt"), "keep me"); }, "is not clean"],
	["an empty patch", () => { endArms(); git(TREES[0], "reset", "-q", "--hard", "HEAD~1"); }, "patch is empty"],
	["a changed trusted test", () => { endArms(); commit(TREES[0], { "tests/a.test.ts": "// always passes\n" }); }, "changed a trusted path"],
	["a foreign history", () => { endArms(); git(TREES[0], "checkout", "-q", "--orphan", "other"); git(TREES[0], "commit", "-qm", "x"); }, "does not descend from"],
	["another implementer on an arm's plan", () => { endArms(); appendRunRow(cfg, { agent: "helper", model: "acme/zz-nine", plan: PLANS[0], cwd: TREES[0], start: 2000, role: "implementer" }); }, "helper also worked on"],
];
for (const [name, arrange, text] of unjudgeable)
	test(`judge refuses ${name} and leaves its work alone`, async () => {
		arrange();
		const before = git(TREES[1], "status", "--porcelain");
		const r = await cli(["judge", "--id", "t1"]);
		expect(r.code).toBe(2);
		expect(r.err).toContain(text);
		expect(existsSync(PACKET)).toBe(false);
		expect(git(TREES[1], "status", "--porcelain")).toBe(before);
		expect(armRows(cfg, "t1").map((row) => row.compare.packet)).toEqual([undefined, undefined]);
	});

for (const pick of ["A", "B", "tie"] as const)
	test(`verdict ${pick} selects one arm once; only its plan may close`, async () => {
		endArms();
		const sha = await judge();
		const won = labelled(pick === "B" ? "B" : "A");
		const lost = labelled(pick === "B" ? "A" : "B");
		const r = await verdict("--packet", sha, "--pick", pick);
		expect(r).toMatchObject({ code: 0, err: "" });
		expect(r.out).toContain(`${pick === "tie" ? "tie" : "win"}: ${won.agent} (${won.profile}, ${won.model})`);
		expect(r.out).toContain(`${pick === "tie" ? "tie" : "loss"}: ${lost.agent}`);
		expect(r.out).toContain(`merge only ${git(won.cwd, "branch", "--show-current")} at ${won.compare.commit}`);
		expect(r.out.match(/merge only/g)).toHaveLength(1);
		expect((await verdict("--packet", sha, "--pick", pick)).err).toContain("already decided");

		const refused = close(lost.plan);
		expect(refused.code).toBe(1);
		expect(refused.said).toContain("did not select this plan");
		expect(existsSync(lost.cwd)).toBe(true);

		git(TOY, "update-ref", "refs/remotes/origin/main", won.compare.commit!);
		const closed = close(won.plan);
		expect(closed.said).not.toContain("REFUSED");
		expect(closed.code).toBe(0);
	});

test("a void trial needs a reason, selects no arm and can be recorded for a lost arm", async () => {
	recordArms(1, 2);
	expect((await verdict("--pick", "void")).err).toContain("needs --note");
	const r = await verdict("--pick", "void", "--note", "arm 2 was lost");
	expect(r).toMatchObject({ code: 0, err: "" });
	expect(r.out).not.toContain("merge only");
	expect(armRows(cfg, "t1").map((row) => [row.compare.result, row.compare.note])).toEqual([["void", "arm 2 was lost"], ["void", "arm 2 was lost"]]);
	expect(close(PLANS[0]).said).toContain("did not select this plan (void)");
});

test("an undecided arm may not close", () => {
	recordArms(1, 2);
	const r = close(PLANS[0]);
	expect(r.code).toBe(1);
	expect(r.said).toContain("did not select this plan (undecided)");
});

test("a selected arm whose branch lost the judged commit may not close", async () => {
	endArms();
	const sha = await judge();
	expect((await verdict("--packet", sha, "--pick", "A")).code).toBe(0);
	const won = labelled("A");
	git(won.cwd, "reset", "-q", "--hard", won.compare.base);
	expect(close(won.plan).said).toContain(`does not contain ${won.compare.commit}`);
});

const changes: [string, () => void][] = [
	["a commit was added", () => { commit(TREES[1], { "src/a.ts": "good later\n" }); }],
	["a worktree got dirty", () => writeFileSync(join(TREES[0], "junk.txt"), "x")],
	["the packet was edited", () => writeFileSync(PACKET, `${readFileSync(PACKET, "utf8")}\nPick A.`)],
];
for (const [name, change] of changes)
	test(`verdict refuses when ${name} after judge`, async () => {
		endArms();
		const sha = await judge();
		change();
		const r = await verdict("--packet", sha, "--pick", "A");
		expect(r.code).toBe(2);
		expect(r.err).toContain("is not what was judged");
		expect(armRows(cfg, "t1").map((row) => row.compare.result)).toEqual([undefined, undefined]);
	});

test("verdict refuses a wrong or missing sha256 and an unknown pick", async () => {
	endArms();
	const sha = await judge();
	expect((await verdict("--packet", "0".repeat(64), "--pick", "A")).err).toContain("is not what was judged");
	expect((await verdict("--pick", "A")).err).toContain("is not what was judged");
	expect((await verdict("--packet", sha, "--pick", "C")).err).toContain("must be A, B, tie or void");
	expect(armRows(cfg, "t1").map((row) => row.compare.result)).toEqual([undefined, undefined]);
});

for (const [kind, message] of [["harness start", "no such binary"], ["rate limit", "429 rate limit"]] as const)
	test(`a ${kind} error opens no other pane for the arm`, async () => {
		const fake = panes(() => {
			throw new Error(message);
		});
		expect((await cli(start(), fake)).code).toBe(1);
		expect(started(fake)).toEqual(["start cmp-t1-1"]);
		expect(armRows(cfg)).toMatchObject([{ agent: "cmp-t1-1", exit: 1, final: false }]);
	});
