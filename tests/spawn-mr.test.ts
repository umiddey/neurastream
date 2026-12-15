// Plan review gate P3 (plan 20261028_1600): a spawn on a plan with done-but-not-merged work — an
// open MR the plan mentions, or an unlanded branch the plan or its worktree names — is denied
// until the brief says what that work already holds ("MR !N: … — this task: …" / "Branch x: …").
// Everything runs in-process against temp dirs with an injected command runner; no live state
// dir, no real forge.

import { afterAll, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnEvent } from "../src/core/adapter.ts";
import type { Config } from "../src/core/config.ts";
import { loadConfig } from "../src/core/config.ts";
import { checkPlanEdit, checkSpawn, checkTool, pendingWorkProblem, reviewHash, spawnProblem, type StaffingRoles } from "../src/core/guards.ts";
import { listOpenMrs, type CommandResult, type CommandRunner } from "../src/core/mr-sweep.ts";
import { unlandedRows } from "../src/core/wip-check.ts";
import { fixturePlan } from "./fixtures/plan.ts";
import { overlapCandidates } from "../src/core/guards/overlap.ts";
import * as overlap from "../src/core/guards/overlap.ts";

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "spawn-mr-")));
const HOME = join(TMP, "home");
const AGENT = join(HOME, ".omp/agent");
const TOY = join(HOME, "projects/toy");
const STATE = join(HOME, ".local/state/queue");
const PLAN = join(TOY, "docs/plans/20261029_0100_gate.md");

const OPEN_211 = JSON.stringify([{ iid: 211, source_branch: "feat/e2-classification", state: "opened", title: "E2 classification" }]);
const MERGED_211 = JSON.stringify([{ iid: 211, source_branch: "feat/e2-classification", state: "merged" }]);
const UNLANDED = [
	"UNLANDED branches (commits on no remote): 2  limit 5",
	"  toy                           feat/gate                             abc1234 +2   3.0h old",
	"  toy                           feat/other                           def5678 +1   9.0h old",
	"DIRTY worktrees (uncommitted tracked changes): 1",
	"  /some/wt  2 files",
	"",
].join("\n");

const queueEnvBefore = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
for (const k of Object.keys(queueEnvBefore)) delete process.env[k];

function planText(): string {
	return fixturePlan({
		branch: "feat/gate",
		blocker: "no-push",
		goal: "- Never redo work already pushed as MR !211.",
		reuse: "## Reuse\n- new: pending-work gate — checked: src/a.ts:1 — reuse: mr-sweep's lister and mentioned\n\n",
	});
}

// A repo whose git answers but has no origin: the whole pending-work check degrades off it.
const NO_ORIGIN_RUNNER: CommandRunner = args =>
	args[0] === "git" ? { code: 1, stdout: "", stderr: "no origin", missing: false } : { code: 127, stdout: "", stderr: "", missing: true };

mkdirSync(join(TOY, "src"), { recursive: true });
mkdirSync(join(TOY, ".git"), { recursive: true }); // planRepo walks up to .git; without it citations resolve under docs/plans
for (const d of [join(AGENT, "blockers"), join(AGENT, "notes"), join(TOY, "docs/plans"), STATE, join(HOME, ".config/neurastream")])
	mkdirSync(d, { recursive: true });
writeFileSync(PLAN, planText());
writeFileSync(join(TOY, "src/a.ts"), "export const a = 1;\n");
writeFileSync(join(AGENT, "blockers/no-push"), "#!/bin/sh\nexit 0\n");
chmodSync(join(AGENT, "blockers/no-push"), 0o755);
writeFileSync(join(AGENT, "INDEX.md"), `${PLAN}\n`);
writeFileSync(join(AGENT, "notes/subagents.md"), "## Allowed\n\n- `worker`\n- `reviewer`\n");
writeFileSync(join(AGENT, "CANCELLED.md"), "");

const cfg: Config = (() => {
	writeFileSync(
		join(HOME, ".config/neurastream/config.yml"),
		`paths:
  home: "${HOME}"
  work_roots: ["${TOY}"]
  agent_dir: "${AGENT}"
  queue_index: "${join(AGENT, "INDEX.md")}"
  blockers: "${join(AGENT, "blockers")}"
  queue_state: "${STATE}"
  subagents: "${join(AGENT, "notes/subagents.md")}"
  cancelled: "${join(AGENT, "CANCELLED.md")}"
  unlock: "${join(AGENT, ".guard-unlock")}"
  guard_log: "${join(HOME, "main-guard.log")}"
  plan_guard_log: "${join(HOME, "plan-guard.log")}"
`,
	);
	return loadConfig({ home: HOME, env: {} });
})();

// The P2 PASS gate sits beside the P3 gate: record one review through the guard's named review
// spawn (P4k) so these tests exercise only the pending-work check.
{
	const before = readFileSync(PLAN, "utf8");
	writeFileSync(join(STATE, "review-spawns.json"), JSON.stringify({ rev1: { plan: PLAN, text: before, hash: reviewHash(before), verdicts: 0 } }));
	writeFileSync(join(STATE, "staffing.json"), JSON.stringify({ [PLAN]: { names: ["rev1"], at: 1, roles: { rev1: "review" } } }));
	checkPlanEdit(
		{ path: PLAN, before, after: `${before}\n- PLAN REVIEW: PASS — redundant: none — inefficient: none — insecure: none — MRs: !211\n  Findings: none\n`, agent: "sub", agentId: "rev1" },
		cfg,
	);
}

// The injected forge: one gitlab repo with MR !211; every command the gate runs is fake.
let mrsJson = OPEN_211;
let glabFails = false;
let wipOutput = "";
let glabCalls = 0;
const runner: CommandRunner = (args: string[]): CommandResult => {
	const bin = args[0];
	if (bin === "git") return { code: 0, stdout: "git@gitlab.example:acme/toy.git\n", stderr: "", missing: false };
	if (bin === "glab") {
		glabCalls++;
		if (glabFails) return { code: 1, stdout: "", stderr: "forge down", missing: false };
		return { code: 0, stdout: mrsJson, stderr: "", missing: false };
	}
	if (bin === "wip-check") return { code: 0, stdout: wipOutput, stderr: "", missing: false };
	return { code: 127, stdout: "", stderr: `unexpected command ${bin}`, missing: true };
};

function resetForge(mrs = OPEN_211, wip = ""): void {
	mrsJson = mrs;
	glabFails = false;
	wipOutput = wip;
	glabCalls = 0;
	rmSync(join(STATE, "mr-cache.json"), { force: true }); // a reset forge must be asked again, not served the previous test's cache
}

function spawnEv(brief: string): SpawnEvent {
	return { agent: "worker", invocationKind: "task", brief };
}

/** A fresh Progress line so the plan's progress hash is spendable again. */
function refresh(): void {
	appendFileSync(PLAN, "\n- more progress\n");
}

function guardLog(): string {
	try {
		return readFileSync(join(HOME, "main-guard.log"), "utf8");
	} catch {
		return "";
	}
}

// --- the gate's pieces ---

test("listOpenMrs lists open MRs with their token and degrades like the sweep", () => {
	resetForge();
	expect(listOpenMrs(TOY, runner)).toEqual({
		ok: true,
		mrs: [{ forge: "gitlab", number: 211, token: "!211", branch: "feat/e2-classification", title: "E2 classification" }],
	});
	glabFails = true;
	expect(listOpenMrs(TOY, runner)).toEqual({ ok: false, why: "forge unreachable" });
	expect(listOpenMrs(TOY, NO_ORIGIN_RUNNER)).toEqual({ ok: false, why: "no origin remote" });
});

test("unlandedRows parses wip-check's UNLANDED rows and stops at the next block", () => {
	expect(unlandedRows(UNLANDED)).toEqual([
		{ name: "toy", branch: "feat/gate" },
		{ name: "toy", branch: "feat/other" },
	]);
	expect(unlandedRows("UNLANDED branches (commits on no remote): 0  limit 5\nDIRTY worktrees: 0\n")).toEqual([]);
});

// --- P3: the spawn gate (fail-before: all of these denied nothing before the gate existed) ---

test("a plan mentioning open MR !211 denies a silent brief", () => {
	resetForge();
	expect(checkSpawn(spawnEv(`Work ${PLAN} on P1`), cfg, runner)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("MR !211"),
	});
});

test("the MR !211: line allows the spawn", () => {
	resetForge();
	refresh();
	expect(
		checkSpawn(spawnEv(`Work ${PLAN} on P1\nMR !211: the e2 classification half — this task: only the export half`), cfg, runner),
	).toMatchObject({ allow: true });
});

test("a merged MR is not pending work", () => {
	resetForge(MERGED_211);
	refresh();
	expect(checkSpawn(spawnEv(`Work ${PLAN} on P1`), cfg, runner)).toMatchObject({ allow: true });
});

test("a forge outage degrades to a logged allow", () => {
	resetForge();
	glabFails = true;
	refresh();
	expect(checkSpawn(spawnEv(`Work ${PLAN} on P1`), cfg, runner)).toMatchObject({ allow: true });
	expect(guardLog()).toMatch(/pending-work: .*forge unreachable/);
});

test("an unlanded branch named by the plan denies a silent brief", () => {
	resetForge("[]", UNLANDED);
	refresh();
	expect(checkSpawn(spawnEv(`Work ${PLAN} on P1`), cfg, runner)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("branch feat/gate"),
	});
});

test("the Branch <name>: line allows the spawn", () => {
	resetForge("[]", UNLANDED);
	refresh();
	expect(checkSpawn(spawnEv(`Work ${PLAN} on P1\nBranch feat/gate: probe harness — this task: docs only`), cfg, runner)).toMatchObject({
		allow: true,
	});
});

test("the open-MR list is cached for review.mr_cache_minutes", () => {
	resetForge();
	refresh();
	expect(checkSpawn(spawnEv(`Work ${PLAN} on P1\nMR !211: the e2 half — this task: export only`), cfg, runner)).toMatchObject({ allow: true });
	refresh();
	expect(checkSpawn(spawnEv(`Work ${PLAN} on P1\nMR !211: the e2 half — this task: export only`), cfg, runner)).toMatchObject({ allow: true });
	expect(glabCalls).toBe(1);
});

test("the task tool path runs the same gate", () => {
	resetForge();
	refresh();
	const files: string[] = [];
	const budgets: Record<string, number | null> = {};
	const staffing: Record<string, StaffingRoles> = {};
	const why = spawnProblem(
		{ tasks: [{ name: "w", agent: "worker", task: `Work ${PLAN} on P1`, context: "" }] },
		cfg,
		files,
		budgets,
		staffing,
		undefined,
		runner,
	);
	expect(why).toContain("MR !211");
});

test("pendingWorkProblem passes a clean plan through", () => {
	resetForge("[]", "");
	refresh();
	expect(pendingWorkProblem([PLAN], `Work ${PLAN} on P1`, cfg, runner)).toBeNull();
});

/** Each overlap case has its own index and staffing; no live queue or forge is used. */
function overlapFixture() {
	const root = join(TMP, `overlap-${Math.random().toString(36).slice(2)}`);
	const repo = join(root, "repo");
	const tree = join(root, "tree");
	const other = join(root, "other", "repo");
	const files = [repo, tree, other].map((dir, i) => {
		mkdirSync(join(dir, "docs/plans"), { recursive: true });
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/read.ts"), "read\n");
		const file = join(dir, "docs/plans", `plan${i}.md`);
		writeFileSync(file, fixturePlan({ blocker: "no-push", branch: `feat/part${i}`, reuse: '## Reuse\n- new: reader — checked: src/read.ts:1 "read" — reuse: reader\n\n' }));
		return file;
	});
	mkdirSync(join(repo, ".git/worktrees/tree"), { recursive: true });
	writeFileSync(join(tree, ".git"), `gitdir: ${repo}/.git/worktrees/tree\n`);
	mkdirSync(join(other, ".git"), { recursive: true });
	const state = join(root, "state");
	mkdirSync(state);
	const index = join(root, "INDEX.md");
	writeFileSync(index, files.join("\n"));
	const config = { ...cfg, paths: { ...cfg.paths, queue_index: index, queue_state: state } };
	return { repo, tree, other, files: files as [string, string, string], state, config };
}

const renameRunner: CommandRunner = args => ({
	code: 0, stderr: "",
	stdout: args.includes("symbolic-ref") ? "refs/remotes/origin/trunk\n" : "R100\0src/old.ts\0src/new.ts\0M\0tests/shared.ts\0",
});

test("overlap evidence resolves linked repos and retains both renamed paths, not read citations", () => {
	const f = overlapFixture();
	const found = overlapCandidates([{ plans: [f.files[1]], brief: "Writes: src/intended.ts\nchecked: src/read.ts:1 \"read\"" }], f.config, [], renameRunner);
	expect(found).toHaveLength(1);
	expect(found[0]).toMatchObject({
		plan: f.files[1], repo: f.repo, incoming: true,
		writes: ["src/intended.ts", "src/old.ts", "src/new.ts", "tests/shared.ts"],
		reads: ["src/read.ts"], unavailable: false,
	});
});

test("overlap evidence ignores stale staffing, planners, reviewers and distinct repositories", () => {
	const f = overlapFixture();
	writeFileSync(join(f.state, "staffing.json"), JSON.stringify({
		[f.files[0]]: { names: ["stale", "review", "planner", "live"], roles: { review: "review", planner: "planner" } },
		[f.files[2]]: { names: ["foreign"] },
	}));
	const found = overlapCandidates([{ plans: [f.files[1]], brief: "Writes: src/a.ts" }], f.config, ["review", "planner", "live-2", "foreign"], NO_ORIGIN_RUNNER, { "live-2": "Writes: src/live.ts" });
	expect(found.map(c => c.plan)).toEqual([f.files[1], f.files[0]]);
	expect(found[1]).toMatchObject({ name: "live", incoming: false, writes: ["src/live.ts"], unavailable: true });
	expect(overlapCandidates([{ plans: [f.files[1]], brief: "" }], f.config, undefined, NO_ORIGIN_RUNNER)).toHaveLength(1);
});

test("overlap evidence distinguishes unavailable diffs and constrains intended writes to the repo", () => {
	const f = overlapFixture();
	const [c] = overlapCandidates([{ plans: [f.files[0]], brief: `Writes: src/a.ts, ${f.tree}/src/b.ts, ../escape.ts\nReads: src/common.ts` }], f.config, [], NO_ORIGIN_RUNNER);
	expect(c).toMatchObject({ writes: ["src/a.ts", "src/b.ts"], reads: ["src/read.ts"], unavailable: true });
});

test("shared fixture writes are direct; disjoint writes and common read-only dependencies are not overlap", () => {
	const f = overlapFixture();
	const candidates = overlapCandidates([
		{ plans: [f.files[0]], brief: "Writes: tests/shared.ts, src/a.ts" },
		{ plans: [f.files[1]], brief: "Writes: tests/shared.ts, src/b.ts" },
	], f.config, [], NO_ORIGIN_RUNNER);
	expect(overlap.assessOverlap(candidates)).toMatchObject([{ confidence: "direct", paths: ["tests/shared.ts"] }]);
	candidates[1]!.writes = ["src/b.ts"];
	expect(overlap.assessOverlap(candidates)).toEqual([]);
	candidates[1]!.repo = f.other;
	candidates[1]!.writes = ["tests/shared.ts"];
	expect(overlap.assessOverlap(candidates)).toEqual([]);
});

test("local conflict history supports a write warning but cannot create one", () => {
	const f = overlapFixture();
	writeFileSync(join(f.repo, ".git/MERGE_MSG"), "Merge previous work\n\n# Conflicts:\n#\ttests/shared.ts\n");
	const candidates = overlapCandidates([
		{ plans: [f.files[0]], brief: "Writes: tests/shared.ts" },
		{ plans: [f.files[1]], brief: "Writes: tests/shared.ts" },
	], f.config, [], NO_ORIGIN_RUNNER);
	expect(overlap.assessOverlap(candidates)).toMatchObject([{ confidence: "direct", history: ["tests/shared.ts"] }]);
	candidates[1]!.writes = ["src/disjoint.ts"];
	expect(overlap.assessOverlap(candidates)).toEqual([]);
});

test("allowed task batches inject one bounded overlap warning per pair with both plans and order", () => {
	const f = overlapFixture();
	const config = { ...f.config, review: { ...f.config.review, plan: false } };
	const tasks = [f.files[0], f.files[1]].map((plan, i) => ({ name: `batch${i}`, agent: "worker", task: `Work ${plan} on P1\nWrites: tests/shared.ts` }));
	const d = checkTool({ tool: "task", input: { tasks }, cwd: f.repo, agent: "main", agentId: "main", calls: 0, paths: [], command: "", runningJobs: [] }, config);
	expect(d).toMatchObject({ allow: true });
	expect(d.inject).toContain("spawn overlap (direct)");
	expect(d.inject).toContain(f.files[0]);
	expect(d.inject).toContain(f.files[1]);
	expect(d.inject).toContain("tests/shared.ts");
	expect(d.inject).toContain("Suggested order:");
	expect(d.inject).toContain("Main confirms");
	expect(d.inject?.match(/spawn overlap/g)).toHaveLength(1);
});

test("allowed named launches inject overlap advice without extra forge queries", () => {
	resetForge("[]");
	refresh();
	writeFileSync(join(STATE, "staffing.json"), JSON.stringify({ [PLAN]: { names: ["keeper"], at: 1 } }));
	let forge = 0;
	const local: CommandRunner = args => {
		if (args[0] === "glab") forge++;
		if (args.includes("symbolic-ref") || args.includes("diff")) return renameRunner(args, {});
		return runner(args, {});
	};
	const d = checkSpawn({ ...spawnEv(`Work ${PLAN} on P1\nWrites: tests/shared.ts`), name: "next", runningJobs: ["keeper"] }, cfg, local);
	expect(d).toMatchObject({ allow: true });
	expect(d.inject).toContain("spawn overlap (direct)");
	expect(d.inject).toContain("tests/shared.ts");
	expect(forge).toBe(1);
	resetForge("[]");
	refresh();
	forge = 0;
	const advice: string[] = [];
	expect(spawnProblem({ tasks: [{ name: "tasknext", agent: "worker", task: `Work ${PLAN} on P1\nWrites: tests/shared.ts` }] }, cfg, [], {}, {}, ["keeper"], local, "main", undefined, advice)).toBeNull();
	expect(advice.join("\n")).toContain("spawn overlap (direct)");
	expect(forge).toBe(1);
});

test("overlap feedback caps pairs and path evidence instead of flooding a launch", () => {
	const f = overlapFixture();
	const candidates = Array.from({ length: 30 }, (_, i) => ({
		plan: `${f.files[0]}-${i}`, name: `batch${i}`, repo: f.repo, incoming: true,
		writes: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"], reads: [], unavailable: false,
	}));
	const found = overlap.assessOverlap(candidates);
	expect(found).toHaveLength(8);
	for (const pair of found) expect(pair.paths).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
});

test("review-only incoming jobs get no overlap advice", () => {
	const f = overlapFixture();
	const config = { ...f.config, review: { ...f.config.review, agents: ["reviewer"], plan: false } };
	writeFileSync(join(f.state, "staffing.json"), JSON.stringify({ [f.files[0]]: { names: ["keeper"] } }));
	const d = checkSpawn({ agent: "reviewer", invocationKind: "task", name: "rev", runningJobs: ["keeper"], brief: `Plan review: ${f.files[1]}\nScope: whole plan\nP1\nWrites: tests/shared.ts` }, config, renameRunner);
	expect(d).toMatchObject({ allow: true });
	expect(d.inject).toBeUndefined();
});

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, queueEnvBefore);
	rmSync(TMP, { recursive: true, force: true });
});
