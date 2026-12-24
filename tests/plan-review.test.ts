// Plan review gate (plan 20261028_1600): P1 reuse lines in queue problems, P2 reviewer PASS lock.
// Everything runs in-process against temp dirs; no live state dir, no real forge.

import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolEvent } from "../src/core/adapter.ts";
import { loadConfig, reloadingConfig } from "../src/core/config.ts";
import { checkPlanEdit, checkSpawn, checkTool, reviewHash, reviewSpawnEnd } from "../src/core/guards.ts";
import { nowSec } from "../src/core/clock.ts";
import { CAP_FILE } from "../src/core/guards/changes.ts";
import { recordReviewSpawn } from "../src/core/guards/review.ts";
import { ownInputText, recordSpawns } from "../src/core/guards/state.ts";
import type { CommandRunner } from "../src/core/mr-sweep.ts";
import { queueCheck } from "../src/core/queue-check.ts";
import { parsePlan, queueProblems, queueSummary, reviewAgentsProblem, type Plan } from "../src/core/queue/lib.ts";
import { fixturePlan } from "./fixtures/plan.ts";

const TMP = mkdtempSync(join(tmpdir(), "plan-review-"));
const REPO = join(TMP, "repo");
const BLOCKERS = join(TMP, "blockers");
/** A non-empty review.agents list: the reuse gate applies (P5: the gates are off only on an empty list). */
const AGENTS = ["reviewer"];

mkdirSync(join(REPO, ".git"), { recursive: true }); // planRepo walks up to .git; without it planGate resolves citations under docs/plans
mkdirSync(join(REPO, "docs/plans"), { recursive: true });
mkdirSync(join(REPO, "src"), { recursive: true });
mkdirSync(BLOCKERS, { recursive: true });
writeFileSync(join(REPO, "src/a.ts"), "export const a = 1;\n");
writeFileSync(join(BLOCKERS, "ok.sh"), "#!/bin/sh\nexit 0\n");
chmodSync(join(BLOCKERS, "ok.sh"), 0o755);

const REUSE_OK = "## Reuse\n- new: none — checked: src/a.ts:1 — reuse: the existing helper\n\n";

function planFile(stamp: string, reuse?: string): string {
	const file = join(REPO, "docs/plans", `${stamp}_toy.md`);
	writeFileSync(file, fixturePlan({ reuse: reuse ?? REUSE_OK }));
	return file;
}

function parsed(file: string): Plan {
	return parsePlan(REPO, file, readFileSync(file, "utf8"), BLOCKERS, AGENTS);
}

// --- P1: reuse lines ---

test("a plan with phases and no Reuse section is a queue problem", () => {
	const p = parsed(planFile("20261029_0100", ""));
	expect(p.errors.join("\n")).toMatch(/## Reuse/);
});

test("a reuse line without checked: <path>:<line> is a problem", () => {
	const p = parsed(planFile("20261029_0102", "## Reuse\n- new: gate — reuse: checked nowhere\n\n"));
	expect(p.errors.join("\n")).toMatch(/checked: <path>:<line>/);
});

test("a reuse line citing a nonexistent path is a problem", () => {
	const p = parsed(planFile("20261029_0103", "## Reuse\n- new: gate — checked: src/missing.ts:7 — reuse: would be nice\n\n"));
	expect(p.errors.join("\n")).toMatch(/does not exist/);
});

test("a reuse citation that exists only under the plan's Worktree: is clean (bare repo has no files)", () => {
	const wt = join(TMP, "wt");
	mkdirSync(join(wt, "src"), { recursive: true });
	writeFileSync(join(wt, "src/only-in-wt.ts"), "export const w = 1;\n");
	const reuse = "## Reuse\n- new: gate — checked: src/only-in-wt.ts:1 — reuse: the worktree helper\n\n";
	const file = join(REPO, "docs/plans", "20261029_0105_toy.md");
	writeFileSync(file, fixturePlan({ reuse }).replace("Worktree: -", `Worktree: ${wt}`));
	expect(parsed(file).errors.join("\n")).not.toMatch(/does not exist/);
	writeFileSync(file, fixturePlan({ reuse }));
	expect(parsed(file).errors.join("\n")).toMatch(/does not exist/);
});

test("a valid reuse line (including new: none) is clean", () => {
	expect(parsed(planFile("20261029_0104")).errors).toEqual([]);
});

test("a plan stamped before the old cutover is no longer exempt (P5)", () => {
	const p = parsed(planFile("20261020_0100", ""));
	expect(p.errors.join("\n")).toMatch(/## Reuse/);
});

test("Reuse is an allowed plan section", () => {
	const p = parsed(planFile("20261029_0105"));
	expect(p.errors.join("\n")).not.toMatch(/unknown section/);
});

test("queueProblems reports the missing Reuse section under the plan's file", () => {
	const file = planFile("20261029_0106", "");
	const index = join(TMP, "INDEX.md");
	writeFileSync(index, `${file}\n`);
	const probs = queueProblems({ ...gcfg.paths, queue_index: index, blockers: BLOCKERS }, AGENTS);
	expect(probs.map(q => `${q.where}: ${q.problem}`).join("\n")).toMatch(new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ".*## Reuse"));
});

// --- P2: reviewer PASS lock (fail-before: the gate and the record do not exist yet) ---

const GHOME = join(TMP, "ghome");
const GAGENT = join(GHOME, ".omp/agent");
const GSTATE = join(GHOME, ".local/state/queue");
const LOCKED = join(REPO, "docs/plans/20261030_0100_locked.md");
const REVIEWS = join(GSTATE, "plan-reviews.json");

mkdirSync(join(GAGENT, "blockers"), { recursive: true });
mkdirSync(join(GAGENT, "notes"), { recursive: true });
mkdirSync(GSTATE, { recursive: true });
mkdirSync(join(GHOME, ".config/neurastream"), { recursive: true });
writeFileSync(join(GAGENT, "INDEX.md"), `${LOCKED}\n`);
writeFileSync(join(GAGENT, "notes/subagents.md"), "## Allowed\n\n- `worker`\n- `reviewer`\n");
writeFileSync(join(GAGENT, "CANCELLED.md"), "");
writeFileSync(LOCKED, fixturePlan());
writeFileSync(
	join(GHOME, ".config/neurastream/config.yml"),
	`paths:
  home: "${GHOME}"
  work_roots: ["${REPO}"]
  agent_dir: "${GAGENT}"
  queue_index: "${join(GAGENT, "INDEX.md")}"
  blockers: "${BLOCKERS}"
  queue_state: "${GSTATE}"
  subagents: "${join(GAGENT, "notes/subagents.md")}"
  cancelled: "${join(GAGENT, "CANCELLED.md")}"
  unlock: "${join(GAGENT, ".guard-unlock")}"
  guard_log: "${join(GHOME, "main-guard.log")}"
  plan_guard_log: "${join(GHOME, "plan-guard.log")}"
review:
  agents: ["reviewer"]
`,
);

// The gate setup points QUEUE_* env at its sandbox; restore the caller's at the end so nothing
// leaks into the test files that run after this one.
const queueEnvBefore = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
const gcfg = loadConfig({ home: GHOME, env: {} });

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, queueEnvBefore);
});

// No origin remote: the P3 pending-work check degrades off the toy repo, so these tests see only the PASS gate.
const gRunner: CommandRunner = args =>
	args[0] === "git" ? { code: 1, stdout: "", stderr: "no origin", missing: false } : { code: 127, stdout: "", stderr: "", missing: true };

function gspawn(brief: string, agent = "worker", cfg = gcfg, name?: string) {
	return checkSpawn({ agent, invocationKind: "task", brief, runningJobs: [], ...(name === undefined ? {} : { name }) }, cfg, gRunner);
}

/** A fresh Progress entry so the plan's progress hash is spendable again. */
function freshProgress(): void {
	writeFileSync(LOCKED, `${readFileSync(LOCKED, "utf8")}- more progress\n`);
}

/** The named reviewer registry entry for LOCKED (P4f): written directly, so no spawn state is touched; idempotent. */
function registerReviewer(): void {
	mkdirSync(GSTATE, { recursive: true });
	const text = readFileSync(LOCKED, "utf8");
	writeFileSync(REVIEW_SPAWNS, JSON.stringify({ rev1: { plan: LOCKED, text, hash: reviewHash(text), verdicts: 0, at: nowSec() } }));
	writeFileSync(join(GSTATE, "staffing.json"), JSON.stringify({ [LOCKED]: { names: ["rev1"], at: 1, roles: { rev1: "review" } } }));
}

/** A subagent edit adding `entry` as spawn `agentId`'s plan edit (the guard's record path); returns the decision. `own` is the caller's tool-input text, as the live hook passes it. */
function reviewerEdit(entry: string, agentId = "rev1", own?: string) {
	registerReviewer();
	const before = readFileSync(LOCKED, "utf8");
	return checkPlanEdit({ path: LOCKED, before, after: before + entry, agent: "sub", agentId, own }, gcfg);
}

const PASS_ENTRY = "\n- PLAN REVIEW: PASS — redundant: none — inefficient: none — insecure: none — MRs: none\n  Findings: none\n";
const FAIL_ENTRY =
	"\n- PLAN REVIEW: FAIL — redundant: P1 redoes the sweep — inefficient: none — insecure: none — MRs: none\n  Findings: P1 redoes src/core/mr-sweep.ts:169\n";

test("a spawn on a plan with no recorded review is denied", () => {
	rmSync(REVIEWS, { force: true });
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("no current reviewer PASS"),
	});
});

test("a recorded PASS with the same hash allows the spawn", () => {
	expect(reviewerEdit(PASS_ENTRY).allow).toBe(true);
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({ allow: true });
});

test("a phase edited after the PASS expires it", () => {
	// Main's outside-Progress edit: written directly, the way the plan file really changes.
	writeFileSync(LOCKED, readFileSync(LOCKED, "utf8").replace("P1 do the thing", "P1 do it differently"));
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("changed since review"),
	});
});

test("a progress-only edit after the PASS keeps it valid", () => {
	expect(reviewerEdit(PASS_ENTRY).allow).toBe(true);
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({ allow: true });
});

test("a recorded FAIL denies with the finding", () => {
	rmSync(REVIEWS, { force: true });
	expect(reviewerEdit(FAIL_ENTRY).allow).toBe(true);
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({
		allow: false,
		reason: expect.stringMatching(/FAIL: .*mr-sweep\.ts:169/),
	});
});

test("Main writing the PASS line is refused and records nothing", () => {
	rmSync(REVIEWS, { force: true });
	const before = readFileSync(LOCKED, "utf8");
	expect(checkPlanEdit({ path: LOCKED, before, after: before + PASS_ENTRY, agent: "main" }, gcfg)).toMatchObject({ allow: false, restore: { path: LOCKED, text: before } });
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("no current reviewer PASS"),
	});
});

test("a review spawn is exempt without a record", () => {
	rmSync(REVIEWS, { force: true });
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true }); // the FAIL test's finding is an open incident; this test is about the PASS gate
	freshProgress();
	expect(gspawn(`Plan review: ${LOCKED}\nScope: whole plan\nReview P1 against its phases.`, "reviewer", gcfg, "rev1")).toMatchObject({ allow: true });
});

// --- P5 (plan 20261028_1600): the cutover is gone; every plan needs a current PASS ---

const PRE_SINCE = join(REPO, "docs/plans/20261020_0100_presince.md");
writeFileSync(join(GAGENT, "INDEX.md"), `${LOCKED}\n${PRE_SINCE}\n`);
writeFileSync(PRE_SINCE, fixturePlan());

test("a plan stamped before the old cutover is refused with no PASS (P5)", () => {
	rmSync(REVIEWS, { force: true });
	freshProgress();
	expect(gspawn(`Work ${PRE_SINCE} on P1`)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("no current reviewer PASS"),
	});
});

test("a plan with no PASS is refused however it is stamped", () => {
	rmSync(REVIEWS, { force: true });
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("no current reviewer PASS"),
	});
});

test("review.plan false turns the PASS gate off; an empty review.agents list no longer does (P6)", () => {
	rmSync(REVIEWS, { force: true });
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true }); // the FAIL tests' findings are open incidents; this test is about the off-switch
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`, "worker", { ...gcfg, review: { ...gcfg.review, agents: [], plan: false } })).toMatchObject({ allow: true });
	freshProgress(); // the first spawn spent the plan's progress hash; the PASS-gate spawn needs its own
	expect(gspawn(`Work ${LOCKED} on P1`, "worker", withAgents([]))).toMatchObject({
		allow: false,
		reason: expect.stringContaining("no current reviewer PASS"),
	});
});

test("a revision hold refuses implementers and reviewers even with gates off; release keeps a PASS and only a scope edit stales it", () => {
	rmSync(REVIEWS, { force: true });
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true });
	const open = fixturePlan();
	const held = open.replace("Status: open\n", "Status: open\nWAITING on owner: ask Main to reconcile revision r1 if interrupted\n");
	const off = { ...gcfg, review: { ...gcfg.review, plan: false } };
	const review = () => gspawn(`Plan review: ${LOCKED}\nScope: whole plan\nReview P1 against its phases.`, "reviewer", gcfg, "rev1");
	writeFileSync(LOCKED, held);
	const parked = { allow: false, reason: expect.stringContaining("WAITING on owner") };
	expect(gspawn(`Work ${LOCKED} on P1`, "worker", off)).toMatchObject(parked);
	expect(review()).toMatchObject(parked);
	writeFileSync(LOCKED, open);
	expect(review()).toMatchObject({ allow: true });
	expect(reviewerEdit(PASS_ENTRY).allow).toBe(true);
	const passed = readFileSync(LOCKED, "utf8");
	writeFileSync(LOCKED, passed.replace("Status: open\n", "Status: open\nWAITING on owner: revision r2\n"));
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject(parked);
	writeFileSync(LOCKED, `${passed}- released\n  Replan released: r2\n`);
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({ allow: true });
	writeFileSync(LOCKED, passed.replace("P1 do the thing", "P1 do the other thing"));
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({ allow: false, reason: expect.stringContaining("changed since review") });
	writeFileSync(LOCKED, open);
});

test("review.agents [glm] still refuses a plan with no PASS", () => {
	rmSync(REVIEWS, { force: true });
	freshProgress();
	expect(gspawn(`Work ${PRE_SINCE} on P1`, "worker", withAgents(["glm"]))).toMatchObject({
		allow: false,
		reason: expect.stringContaining("no current reviewer PASS"),
	});
});

test("review.agents [] is a valid config even when Allowed names agents (I-20261030-5)", () => {
	expect(reviewAgentsProblem(withAgents([]), new Set(["worker", "reviewer"])).problem).toBeNull();
});

test("queue-check passes with review.agents [] even for a plan without Reuse (I-20261030-5)", () => {
	const plan = planFile("20261031_0100", "");
	const index = join(GAGENT, "INDEX.md");
	const before = readFileSync(index, "utf8");
	writeFileSync(index, `${before}${plan}\n`);
	try {
		expect(queueCheck(["--no-mr-sweep"], withAgents([]), { listRuns: () => [], mainSession: () => null })).toBe(0);
	} finally {
		writeFileSync(index, before);
	}
});

// --- P4g: the review line is matched exactly; a PLAN REVIEW line outside that form is restored ---

const DATED_PASS = "\n- 2026-10-29 09:55 RevX: PLAN REVIEW: PASS — redundant: none — inefficient: none — insecure: none — MRs: none\n  Findings: none\n";
const DATED_FAIL = "\n- 2026-10-29 09:55 RevX: PLAN REVIEW: FAIL — redundant: P1 redoes the sweep — inefficient: none — insecure: none — MRs: none\n  Findings: P1 redoes src/core/mr-sweep.ts:169\n";
const SPOOFED_FAIL = "\n- PLAN REVIEW: FAIL: PLAN REVIEW: PASS — redundant: none — inefficient: none — insecure: none — MRs: none\n  Findings: P1 redoes src/core/mr-sweep.ts:169\n";
const LOOSE_LINE = "\n- PLAN REVIEW - pass\n  Findings: none\n";

test("a dated PASS line from a reviewer records a PASS", () => {
	rmSync(REVIEWS, { force: true });
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true });
	expect(reviewerEdit(DATED_PASS).allow).toBe(true);
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({ allow: true });
});

test("a dated PASS line whose time carries a zone word (23:35 CET) records a PASS", () => {
	rmSync(REVIEWS, { force: true });
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true });
	expect(reviewerEdit(DATED_PASS.replace("09:55 RevX", "09:55 CET RevX")).allow).toBe(true);
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({ allow: true });
});

test("a dated PASS line with a ~time and a note after the name (~17:55 RevX (re-verify, read-only):) records a PASS", () => {
	rmSync(REVIEWS, { force: true });
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true });
	expect(reviewerEdit(DATED_PASS.replace("09:55 RevX", "~09:55 RevX (re-verify, read-only)")).allow).toBe(true);
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({ allow: true });
});

test("a dated FAIL line denies with its finding", () => {
	rmSync(REVIEWS, { force: true });
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true });
	expect(reviewerEdit(DATED_FAIL).allow).toBe(true);
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({
		allow: false,
		reason: expect.stringMatching(/FAIL: .*mr-sweep\.ts:169/),
	});
});

test("a multi-line PASS written through a hashline edit body (+-prefixed lines) records a PASS", () => {
	rmSync(REVIEWS, { force: true });
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true });
	const body = DATED_PASS.trim().split("\n").map((l) => `+${l}`).join("\n");
	expect(reviewerEdit(DATED_PASS, "rev1", ownInputText({ input: `[plan.md#AB12]\nPUT >40:\n${body}` })).allow).toBe(true);
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({ allow: true });
});

test("a verdict word inside a FAIL line does not flip it to PASS", () => {
	rmSync(REVIEWS, { force: true });
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true });
	expect(reviewerEdit(SPOOFED_FAIL).allow).toBe(true);
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({
		allow: false,
		reason: expect.stringMatching(/FAIL: .*mr-sweep\.ts:169/),
	});
});

test("a PLAN REVIEW line outside the exact form is restored with a reason", () => {
	rmSync(REVIEWS, { force: true });
	const before = readFileSync(LOCKED, "utf8");
	expect(checkPlanEdit({ path: LOCKED, before, after: before + LOOSE_LINE, agent: "sub" }, gcfg)).toMatchObject({
		allow: false,
		reason: expect.stringMatching(/PLAN REVIEW/),
		restore: { path: LOCKED, text: before },
	});
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("no current reviewer PASS"),
	});
});

test("a review line with a date but no time is restored, not silently ignored", () => {
	rmSync(REVIEWS, { force: true });
	const before = readFileSync(LOCKED, "utf8");
	expect(checkPlanEdit({ path: LOCKED, before, after: before + DATED_PASS.replace("09:55 RevX", "RevX"), agent: "sub" }, gcfg)).toMatchObject({
		allow: false,
		reason: expect.stringMatching(/does not match/),
		restore: { path: LOCKED, text: before },
	});
});

// --- P4h: the queue summary counts done phases; ticking a phase box does not expire a PASS ---

const THREE_PHASES = fixturePlan().replace(
	"- [ ] P1 do the thing — verify: `test -f src/a.ts`",
	"- [x] P1 do the thing — verify: `test -f src/a.ts`\n- [x] P2 do the next thing — verify: `test -f src/a.ts`\n- [ ] P3 do the last thing — verify: `test -f src/a.ts`",
);

test("the queue summary shows N/M done for a plan's phases", () => {
	const file = join(REPO, "docs/plans/20261029_0110_threephase.md");
	writeFileSync(file, THREE_PHASES);
	const index = join(TMP, "INDEX3.md");
	writeFileSync(index, `${file}\n`);
	expect(queueSummary({ ...gcfg.paths, queue_index: index }, AGENTS)).toMatch(/\[open, 2\/3 done\]/);
});

test("ticking a phase box does not change the review hash", () => {
	const text = fixturePlan();
	expect(reviewHash(text.replace("- [ ] P1", "- [x] P1"))).toBe(reviewHash(text));
});

test("editing a phase's text changes the review hash", () => {
	const text = fixturePlan();
	expect(reviewHash(text.replace("P1 do the thing", "P1 do it differently"))).not.toBe(reviewHash(text));
});

// --- P4d: a review spawn needs a review.agents entry that Main may spawn (## Allowed) ---

const withAgents = (agents: string[]) => ({ ...gcfg, review: { ...gcfg.review, agents } });

test("review.agents with no entry in Allowed is a problem naming review.agents", () => {
	const r = reviewAgentsProblem(withAgents(["reviewer"]), new Set(["glm"]));
	expect(r.problem).toContain("review.agents");
});

test("review.agents of an allowed agent alone is clean", () => {
	const r = reviewAgentsProblem(withAgents(["glm"]), new Set(["glm"]));
	expect(r.problem).toBeNull();
	expect(r.warnings).toEqual([]);
});

test("review.agents with an allowed and a not-allowed entry warns naming the other, exit stays clean", () => {
	const r = reviewAgentsProblem(withAgents(["glm", "reviewer"]), new Set(["glm"]));
	expect(r.problem).toBeNull();
	expect(r.warnings.join("\n")).toContain("reviewer");
});

test("a fresh install (no Allowed agent yet) is not a problem: the review.agents entry only warns", () => {
	const r = reviewAgentsProblem(withAgents(["reviewer"]), new Set());
	expect(r.problem).toBeNull();
	expect(r.warnings.join("\n")).toContain("reviewer");
});

// --- P4j: a relative plan target is refused for every agent (the sub edit lands on a missing file, so the plan gate never sees it) ---

function editEvent(agent: "main" | "sub", input: Record<string, unknown>, tool = "edit"): ToolEvent {
	return { tool, input, cwd: REPO, agent, agentId: "p4j", calls: 1, paths: [], command: "" };
}

test("an edit to the absolute plan path is not refused by this rule", () => {
	expect(checkTool(editEvent("sub", { input: `[${LOCKED}#ABCD]\nPUT 1.=1:\n+x` }), gcfg).allow).toBe(true);
});

test("relative edits outside plan paths are unchanged", () => {
	expect(checkTool(editEvent("sub", { path: "src/a.ts" }), gcfg).allow).toBe(true);
	expect(checkTool(editEvent("sub", { path: "notes.md" }), gcfg).allow).toBe(true);
});

// --- P4e: the guard re-reads config.yml when its mtime changes; a broken edit keeps the last good config ---

const RHOME = join(TMP, "rhome");
const RCFG = join(RHOME, ".config/neurastream/config.yml");
mkdirSync(join(RHOME, ".config/neurastream"), { recursive: true });

/** Writes the config and pins its mtime, so two writes in one test always differ. */
function writeRConfig(text: string, mtimeSec: number): void {
	writeFileSync(RCFG, text);
	utimesSync(RCFG, mtimeSec, mtimeSec);
}

test("a config.yml edit is seen by the next guard call", () => {
	writeRConfig(`review:\n  agents: ["reviewer"]\n`, 1_800_000_000);
	const logged: string[] = [];
	const current = reloadingConfig(
		loadConfig({ home: RHOME, env: {} }),
		RCFG,
		() => loadConfig({ home: RHOME, env: {} }),
		line => logged.push(line),
	);
	expect(current().review.agents).toEqual(["reviewer"]);
	writeRConfig(`review:\n  agents: ["worker"]\n`, 1_800_000_100);
	expect(current().review.agents).toEqual(["worker"]);
	expect(logged).toEqual([]);
});

test("an invalid config.yml keeps the last good config and logs one line", () => {
	writeRConfig(`review:\n  agents: ["worker"]\n`, 1_800_000_200);
	const logged: string[] = [];
	const current = reloadingConfig(
		loadConfig({ home: RHOME, env: {} }),
		RCFG,
		() => loadConfig({ home: RHOME, env: {} }),
		line => logged.push(line),
	);
	writeRConfig(`review:\n  agents: ["worker"\n`, 1_800_000_300);
	expect(current().review.agents).toEqual(["worker"]);
	expect(current().review.agents).toEqual(["worker"]);
	expect(logged).toHaveLength(1);
	expect(logged[0]).toContain("keeping the last good config");
});

// --- Main-only spawning: subagents cannot spawn via task or bypass_spawn even with PASS + Allowed ---

const subEvent = (tool: string, input: Record<string, unknown>) => ({
	tool,
	input,
	cwd: REPO,
	agent: "sub" as const,
	agentId: "s1",
	calls: 0,
	paths: [],
	command: "",
});
const bypassCfg = { ...gcfg, guards: { ...gcfg.guards, bypass_spawn: ["opencode run"] } };

test("a sub task naming an agent outside Allowed is denied as Main-only", () => {
	const d = checkTool(subEvent("task", { context: "", tasks: [{ agent: "rogue", name: "t1", task: "x" }] }), gcfg);
	expect(d).toMatchObject({ allow: false, reason: expect.stringContaining("only Main may spawn subagents") });
});

test("a sub task naming a plan with no reviewer PASS is denied as Main-only", () => {
	rmSync(REVIEWS, { force: true });
	const input = { tasks: [{ agent: "worker", name: "t1", task: `Work ${LOCKED} on P1` }] };
	expect(checkTool(subEvent("task", input), gcfg)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("only Main may spawn subagents"),
	});
});

test("a sub task naming a plan with a current PASS and an Allowed agent is still denied (Main-only)", () => {
	expect(reviewerEdit(PASS_ENTRY).allow).toBe(true);
	freshProgress();
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true });
	const input = { tasks: [{ agent: "worker", name: "t1", task: `Work ${LOCKED} on P1` }] };
	expect(checkTool(subEvent("task", input), gcfg)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("only Main may spawn subagents"),
	});
});

test("a sub cannot spawn a plan review (Main-only)", () => {
	rmSync(REVIEWS, { force: true });
	freshProgress();
	const input = { tasks: [{ agent: "reviewer", name: "r1", task: `Plan review: ${LOCKED}\nScope: whole plan\nReview P1 against its phases.` }] };
	expect(checkTool(subEvent("task", input), gcfg)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("only Main may spawn subagents"),
	});
});

test("a sub's shell launch of a bypass agent is denied as Main-only", () => {
	rmSync(REVIEWS, { force: true });
	freshProgress();
	const input = { command: `opencode run "Work ${LOCKED} on P1"` };
	expect(checkTool(subEvent("bash", input), bypassCfg)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("only Main may spawn subagents"),
	});
});

test("Main's shell launch of a bypass agent naming an unreviewed plan is denied", () => {
	rmSync(REVIEWS, { force: true });
	rmSync(join(GSTATE, "incidents.jsonl"), { force: true });
	freshProgress();
	const input = { command: `opencode run "Work ${LOCKED} on P1"` };
	const main = { tool: "bash", input, cwd: REPO, agent: "main" as const, agentId: "m1", calls: 0, paths: [], command: "" };
	expect(checkTool(main, bypassCfg)).toMatchObject({
		allow: false,
		reason: expect.stringContaining("no current reviewer PASS"),
	});
});

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

// P4f (plan 20261028_1600): a PASS counts only from the plan's named review spawn, and that spawn
// is locked to reading, todo, and editing its own plan. The registry is review-spawns.json.
const REVIEW_SPAWNS = join(GSTATE, "review-spawns.json");
const reviewSpawns = (): Record<string, { plan: string; verdicts: number }> => (existsSync(REVIEW_SPAWNS) ? JSON.parse(readFileSync(REVIEW_SPAWNS, "utf8")) : {});
const reviewsNow = (): Record<string, { verdict: string }> => (existsSync(REVIEWS) ? JSON.parse(readFileSync(REVIEWS, "utf8")).reviews : {});
const spawnedAs = (tool: string, input: Record<string, unknown>, agentId: string, extra: Record<string, unknown> = {}): ToolEvent =>
	({ tool, input, cwd: REPO, agent: "sub", agentId, calls: 0, paths: [], command: String(input.command ?? ""), ...extra }) as ToolEvent;

test("a named review spawn of its plan is registered and exempt", () => {
	rmSync(REVIEW_SPAWNS, { force: true });
	freshProgress();
	expect(gspawn(`Plan review: ${LOCKED}\nScope: whole plan\nReview P1 of ${LOCKED}.`, "reviewer", gcfg, "rev1")).toMatchObject({ allow: true });
	expect(reviewSpawns()).toMatchObject({ rev1: { plan: LOCKED, verdicts: 0 } });
});

test("a review spawn with no name is denied", () => {
	freshProgress();
	expect(gspawn(`Plan review: ${LOCKED}\nReview P1 of ${LOCKED}.`, "reviewer")).toMatchObject({
		allow: false,
		reason: expect.stringContaining("needs a name"),
	});
});

test("a PASS from a spawn that is not the plan's review spawn is restored and not recorded", () => {
	rmSync(REVIEWS, { force: true });
	const before = readFileSync(LOCKED, "utf8");
	const d = checkPlanEdit({ path: LOCKED, before, after: before + PASS_ENTRY, agent: "sub", agentId: "rev2" }, gcfg);
	expect(d).toMatchObject({ allow: false, restore: { path: LOCKED, text: before } });
	expect(reviewsNow()[LOCKED]).toBeUndefined();
});

test("the named review spawn's PASS records", () => {
	rmSync(REVIEWS, { force: true });
	freshProgress();
	registerReviewer();
	const before = readFileSync(LOCKED, "utf8");
	expect(checkPlanEdit({ path: LOCKED, before, after: before + PASS_ENTRY, agent: "sub", agentId: "rev1" }, gcfg)).toMatchObject({ allow: true });
	expect(reviewsNow()[LOCKED]).toMatchObject({ verdict: "PASS" });
});

test("a review spawn is refused while the plan has a current PASS, and allowed once the plan text changed", () => {
	rmSync(REVIEWS, { force: true });
	freshProgress();
	registerReviewer();
	const before = readFileSync(LOCKED, "utf8");
	checkPlanEdit({ path: LOCKED, before, after: before + PASS_ENTRY, agent: "sub", agentId: "rev1" }, gcfg);
	expect(gspawn(`Plan review: ${LOCKED}\nScope: whole plan\nReview P1.`, "reviewer", gcfg, "rev2")).toMatchObject({
		allow: false,
		reason: expect.stringContaining("already has a current reviewer PASS"),
	});
	const original = readFileSync(LOCKED, "utf8");
	writeFileSync(LOCKED, original.replace("## Progress", "A changed body line.\n\n## Progress"));
	expect(gspawn(`Plan review: ${LOCKED}\nScope: whole plan\nReview P1.`, "reviewer", gcfg, "rev2")).toMatchObject({ allow: true });
	writeFileSync(LOCKED, original);
});

test("a review spawn without the `Scope: whole plan` line is refused", () => {
	rmSync(REVIEW_SPAWNS, { force: true });
	freshProgress();
	expect(gspawn(`Plan review: ${LOCKED}\nReview P1 only.`, "reviewer", gcfg, "rev1")).toMatchObject({
		allow: false,
		reason: expect.stringContaining("Scope: whole plan"),
	});
});

test("a non-review spawn reusing the review name drops the entry and its lock", () => {
	registerReviewer();
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`, "worker", gcfg, "rev1")).toMatchObject({ allow: true });
	expect(reviewSpawns()).toEqual({});
	expect(checkTool(spawnedAs("bash", { command: "echo hi" }, "rev1"), gcfg)).toMatchObject({ allow: true });
});

test("a review spawn's spawn, cancel and MCP tools are denied; read-only shell is allowed (P5)", () => {
	for (const [tool, input] of [
		["node_repl", { code: "1" }],
		["task", { tasks: [] }],
		["cancel_job", {}],
		["mcp__x_y", {}],
	] as const) {
		registerReviewer();
		const d = checkTool(spawnedAs(tool, { ...input }, "rev1"), gcfg);
		expect(`${tool}: ${d.allow}`).toBe(`${tool}: false`);
		expect(d.reason).toMatch(/review spawn/);
	}
	registerReviewer();
	expect(checkTool(spawnedAs("bash", { command: "git status --short" }, "rev1"), gcfg).allow).toBe(true);
	expect(checkTool(spawnedAs("eval", { code: "1" }, "rev1"), gcfg).allow).toBe(false);
});

test("a review spawn's edits and writes are judged post-tool, not refused pre-tool", () => {
	registerReviewer();
	expect(checkTool(spawnedAs("edit", {}, "rev1"), gcfg).allow).toBe(true);
	expect(checkTool(spawnedAs("edit", {}, "rev1", { paths: [join(REPO, "src/x.ts")] }), gcfg).allow).toBe(true);
	expect(checkTool(spawnedAs("write", {}, "rev1", { paths: [join(REPO, "docs/plans/20261030_0200_other.md")] }), gcfg).allow).toBe(true);
	expect(checkTool(spawnedAs("edit", {}, "rev1", { paths: [LOCKED] }), gcfg).reason).not.toMatch(/review spawn/);
});

test("a review spawn's read, grep and todo calls are allowed", () => {
	registerReviewer();
	const src = join(REPO, "src/a.ts");
	for (const tool of ["read", "grep", "glob", "find", "todo"]) {
		const d = checkTool(spawnedAs(tool, { path: src }, "rev1", { paths: [src] }), gcfg);
		expect(`${tool}: ${d.reason}`).not.toMatch(/review spawn/);
	}
});

test("a review spawn may not read credentials or env files", () => {
	registerReviewer();
	for (const p of [join(GHOME, ".config/sample/pin.env"), join(GHOME, ".ssh/id_sample"), join(REPO, ".env.local"), "~/.npmrc"]) {
		const d = checkTool(spawnedAs("read", { path: p }, "rev1"), gcfg);
		expect(`${p}: ${d.allow}`).toBe(`${p}: false`);
		expect(d.reason).toMatch(/credentials or env files/);
	}
});

test("review reads and todo use shared secret globs from both event and tool directories", () => {
	registerReviewer();
	for (const cwd of [".", "sub"]) {
		const target = join(REPO, cwd, "private/sample.dat");
		const globs = ["private/*.dat", "./private/*.dat", join(REPO, cwd, "private/*.dat")];
		if (cwd === "sub") globs.push("sub/private/*.dat", "./sub/private/*.dat");
		for (const glob of globs) {
			const cfg = { ...gcfg, traces: { ...gcfg.traces, actions: { ...gcfg.traces.actions, secret_globs: [glob] } } };
			for (const tool of ["read", "grep", "glob", "find", "todo"]) {
				for (const p of ["private/sample.dat", "./private/sample.dat", target]) {
					const d = checkTool(spawnedAs(tool, { path: p, cwd }, "rev1"), cfg);
					expect(`${tool} ${cwd} ${glob} ${p}: ${d.allow}`).toBe(`${tool} ${cwd} ${glob} ${p}: false`);
					expect(d.reason).toMatch(/credentials or env files/);
				}
				expect(checkTool(spawnedAs(tool, { path: "README.md", cwd }, "rev1"), cfg).allow).toBe(true);
				expect(checkTool(spawnedAs(tool, { path: "README.md", cwd }, "rev1", { paths: [target] }), cfg).reason).toMatch(/credentials or env files/);
			}
			for (const p of ["private/sample.dat", "./private/sample.dat", target]) {
				const d = checkTool(spawnedAs("bash", { command: `cat ${p}`, cwd }, "rev1"), cfg);
				expect(d).toMatchObject({ allow: false, reason: expect.stringContaining("credentials or env files") });
			}
		}
	}
});

test("review shell operands preserve quoted paths and leading-dash filenames after each --", () => {
	const cfg = { ...gcfg, traces: { ...gcfg.traces, actions: { ...gcfg.traces.actions, secret_globs: ["private sample.dat"] } } };
	for (const command of [
		"cat credentialsSample",
		"cat -- -sample.secret",
		'cat "private sample.dat"',
		"cat README | cat -- -sample.secret",
		"cat -- README | cat -- -sample.secret",
	]) {
		const d = revShell(command, cfg);
		expect(d).toMatchObject({ allow: false, reason: expect.stringContaining("credentials or env files") });
	}
	for (const command of ["cat README", "cat -- -sample.txt", 'cat "public sample.dat"', "cat -- README | cat -n README"]) {
		expect(revShell(command, cfg).allow).toBe(true);
	}
});

test("a suffixed sub agent id (rev1-2) is not the review spawn: the review lock does not apply", () => {
	registerReviewer();
	const d = checkTool(spawnedAs("task", { tasks: [] }, "rev1-2"), gcfg);
	expect(String(d.reason ?? "")).not.toMatch(/review spawn/);
});

test("a review spawn may not read a configured notify secret outside the credential dirs", () => {
	registerReviewer();
	const hook = join(TMP, "hooks/discord-webhook");
	const ncfg = { ...gcfg, notify: { ...gcfg.notify, discord_webhook_file: hook } };
	const d = checkTool(spawnedAs("read", { path: hook }, "rev1", { paths: [hook] }), ncfg);
	expect(d).toMatchObject({ allow: false });
	expect(d.reason).toContain(hook);
});

test("review reads count toward the sub call budget", () => {
	registerReviewer();
	const src = join(REPO, "src/a.ts");
	expect(checkTool(spawnedAs("read", { path: src }, "rev1", { paths: [src], calls: gcfg.guards.sub_max_calls }), gcfg).allow).toBe(false);
});

const REPORT = join(REPO, "docs/reports/20261224_1015_audit_report.md");

/** Binds "aud" to REPORT as its audit. */
function registerAuditor(): void {
	mkdirSync(GSTATE, { recursive: true });
	writeFileSync(join(GSTATE, "staffing.json"), JSON.stringify({ [REPORT]: { names: ["aud"], at: 1, roles: { aud: "audit" } } }));
}

test("an audit may write only its report, spelled exactly, and is refused before the call", () => {
	registerAuditor();
	mkdirSync(join(REPO, "docs/reports"), { recursive: true });
	mkdirSync(join(TMP, "elsewhere/deep"), { recursive: true });
	symlinkSync(join(TMP, "elsewhere/deep"), join(REPO, "link"));
	const big = join(REPO, "big.txt");
	writeFileSync(big, "x".repeat(CAP_FILE + 1));
	const src = join(REPO, "src/a.ts");
	const call = (tool: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => checkTool(spawnedAs(tool, input, "aud", extra), gcfg);
	const write = { path: REPORT, content: "# Report\n" };
	expect(call("write", write, { paths: [REPORT] })).toMatchObject({ allow: true });
	expect(call("write", write, { paths: [REPORT], calls: gcfg.guards.sub_max_calls })).toMatchObject({ allow: true });
	for (const [tool, input] of [
		["write", { path: src, content: "x" }],
		["edit", { path: src }],
		["edit", { path: REPORT }],
		["write", { content: "x" }],
		["write", { ...write, path: "docs/reports/20261224_1015_audit_report.md" }],
		["write", { ...write, path: `${REPO}/docs/../docs/reports/20261224_1015_audit_report.md` }],
		["write", { ...write, path: `${REPO}/link/../docs/reports/20261224_1015_audit_report.md` }],
		["write", { ...write, file_path: src }],
		["write", { path: big, content: "x" }],
	] as const)
		expect(call(tool, { ...input }).reason).toContain("may write only its report");
	rmSync(join(REPO, "docs/reports"), { recursive: true });
	symlinkSync(join(TMP, "elsewhere"), join(REPO, "docs/reports"));
	expect(call("write", write, { paths: [REPORT] }).allow).toBe(false);
	rmSync(join(REPO, "docs/reports"));
	mkdirSync(join(REPO, "docs/reports"));
	symlinkSync(src, REPORT);
	expect(call("write", write, { paths: [REPORT] }).allow).toBe(false);
	for (const f of [REPORT, big, join(REPO, "link")]) rmSync(f);
	expect(call("bash", { command: "git push" }).allow).toBe(false);
	expect(call("eval", { code: "1" }).reason).toContain("may not run eval");
	expect(call("bash", { command: "git log" })).toMatchObject({ allow: true });
});

test("reviewers and audits may search past sessions but not follow a link to a credential file", () => {
	mkdirSync(join(GHOME, ".ssh"), { recursive: true });
	writeFileSync(join(GHOME, ".ssh/id_sample"), "x\n");
	const link = join(REPO, "notes.txt");
	symlinkSync(join(GHOME, ".ssh/id_sample"), link);
	for (const [id, register] of [["rev1", registerReviewer], ["aud", registerAuditor]] as const) {
		register();
		const shell = (command: string): boolean => checkTool(spawnedAs("bash", { command }, id), gcfg).allow;
		expect(checkTool(spawnedAs("read", { path: link }, id), gcfg).reason).toContain("credentials or env files");
		expect(checkTool(spawnedAs("bash", { command: `cat ${link}` }, id), gcfg).reason).toContain("credentials or env files");
		expect(["--since 10d x", "--show x", "backfill", "topics"].map(a => shell(`neurastream recall ${a}`))).toEqual([true, true, false, false]);
	}
	rmSync(link);
});

test("a review spawn that writes PASS then FAIL has two verdicts: the record is FAIL", () => {
	rmSync(REVIEWS, { force: true });
	registerReviewer();
	const before = readFileSync(LOCKED, "utf8");
	expect(checkPlanEdit({ path: LOCKED, before, after: before + PASS_ENTRY, agent: "sub", agentId: "rev1" }, gcfg)).toMatchObject({ allow: true });
	const after = before + PASS_ENTRY;
	expect(checkPlanEdit({ path: LOCKED, before: after, after: after + FAIL_ENTRY, agent: "sub", agentId: "rev1" }, gcfg)).toMatchObject({ allow: true });
	expect(JSON.parse(readFileSync(REVIEWS, "utf8")).reviews[LOCKED]).toMatchObject({ verdict: "FAIL", finding: "review spawn wrote 2 verdicts", by: "rev1" });
});

test("a plan changed during review: the review spawn's PASS is recorded as FAIL", () => {
	rmSync(REVIEWS, { force: true });
	registerReviewer();
	const original = readFileSync(LOCKED, "utf8");
	const changed = `Edited during review.\n${original}`;
	writeFileSync(LOCKED, changed);
	expect(checkPlanEdit({ path: LOCKED, before: changed, after: changed + PASS_ENTRY, agent: "sub", agentId: "rev1" }, gcfg)).toMatchObject({ allow: true });
	expect(JSON.parse(readFileSync(REVIEWS, "utf8")).reviews[LOCKED]).toMatchObject({ verdict: "FAIL", finding: "plan changed during review" });
	writeFileSync(LOCKED, original);
});

test("Main may not add a PLAN REVIEW line: the edit is refused and restored", () => {
	rmSync(REVIEWS, { force: true });
	const before = readFileSync(LOCKED, "utf8");
	expect(checkPlanEdit({ path: LOCKED, before, after: before + PASS_ENTRY, agent: "main" }, gcfg)).toMatchObject({
		allow: false,
		restore: { path: LOCKED, text: before },
	});
	expect(reviewsNow()[LOCKED]).toBeUndefined();
});

test("a review spawn's PASS that never reached an edit is recorded as FAIL at its agent_end, and blocks the next spawn", () => {
	rmSync(REVIEWS, { force: true });
	registerReviewer();
	const before = readFileSync(LOCKED, "utf8");
	writeFileSync(LOCKED, before + PASS_ENTRY);
	expect(reviewSpawnEnd("rev1", gcfg)).toBeNull();
	expect(reviewsNow()[LOCKED]).toMatchObject({ verdict: "FAIL", by: "rev1" });
	freshProgress();
	expect(gspawn(`Work ${LOCKED} on P1`)).toMatchObject({ allow: false, reason: expect.stringContaining("no current reviewer PASS") });
	writeFileSync(LOCKED, before);
});

test("a review spawn whose PASS was recorded at its edit gets nothing more at agent_end", () => {
	rmSync(REVIEWS, { force: true });
	registerReviewer();
	const before = readFileSync(LOCKED, "utf8");
	expect(checkPlanEdit({ path: LOCKED, before, after: before + PASS_ENTRY, agent: "sub", agentId: "rev1" }, gcfg)).toMatchObject({ allow: true });
	const recorded = readFileSync(REVIEWS, "utf8");
	expect(reviewSpawnEnd("rev1", gcfg)).toBeNull();
	expect(readFileSync(REVIEWS, "utf8")).toBe(recorded);
});

test("a review spawn that ends with no verdict tells Main and records nothing", () => {
	rmSync(REVIEWS, { force: true });
	registerReviewer();
	expect(reviewSpawnEnd("rev1", gcfg)).toBe(`rev1 wrote no verdict on ${LOCKED}.`);
	expect(reviewSpawnEnd("rev1-2", gcfg)).toBeNull();
	expect(reviewsNow()[LOCKED]).toBeUndefined();
	expect(reviewSpawnEnd("worker-1", gcfg)).toBeNull();
});

// --- P6: review.code, the code review tick gate ---

const CODE_PASS = "\n- 2026-10-31 16:00 RevC1: CODE REVIEW: PASS — phase: P1 — redundant: none — inefficient: none — insecure: none — MRs: none\n  Findings: none\n";
const mainTick = (cfg: typeof gcfg, id = "P1") => {
	const before = readFileSync(LOCKED, "utf8");
	return checkPlanEdit({ path: LOCKED, before, after: before.replace(`- [ ] ${id} `, `- [x] ${id} `), agent: "main" }, cfg);
};
const codeReviewsNow = (): unknown => {
	try {
		const store = JSON.parse(readFileSync(REVIEWS, "utf8")) as { code?: Record<string, unknown> }; // the store readPlanReviews/writePlanReviews keep
		return store.code?.[LOCKED];
	} catch {
		return undefined;
	}
};

/** The reviewer's accepted edit, written back like the guard's caller does, so the plan text carries the verdict. */
function reviewerEditWritten(entry: string): void {
	const before = readFileSync(LOCKED, "utf8");
	expect(reviewerEdit(entry).allow).toBe(true);
	writeFileSync(LOCKED, before + entry);
}

test("review.code default false leaves Main's phase tick alone with no CODE REVIEW entry", () => {
	rmSync(REVIEWS, { force: true });
	expect(mainTick(gcfg)).toMatchObject({ allow: true });
});

test("review.code true refuses Main's tick until a review spawn records CODE REVIEW: PASS (P6)", () => {
	rmSync(REVIEWS, { force: true });
	const cfg = { ...gcfg, review: { ...gcfg.review, code: true } };
	const refused = mainTick(cfg);
	expect(refused.allow).toBe(false);
	expect(refused.restore).toMatchObject({ path: LOCKED });
	expect(refused.reason).toContain("P1");
	expect(refused.reason).toContain("spawn a code reviewer or set review.code: false");
	reviewerEditWritten(CODE_PASS);
	expect(codeReviewsNow()).toMatchObject({ verdict: "PASS", by: "rev1", phases: ["P1"] });
	expect(mainTick(cfg).allow).toBe(true);
});

test("a Main-written CODE REVIEW line is restored and never counts (P6)", () => {
	rmSync(REVIEWS, { force: true });
	const before = readFileSync(LOCKED, "utf8");
	const d = checkPlanEdit({ path: LOCKED, before, after: `${before.replace("- [ ] P1 ", "- [x] P1 ")}${CODE_PASS}`, agent: "main" }, { ...gcfg, review: { ...gcfg.review, code: true } });
	expect(d).toMatchObject({ allow: false, restore: { path: LOCKED, text: before } });
	expect(codeReviewsNow()).toBeUndefined();
});

// P6 rework (CODE REVIEW: FAIL 2026-11-01): "last entry naming the phase" is by entry time, not file order.

const OLDER_IMPL = "\n- 2026-10-31 10:00 worker-1: implemented P1 — done, tests green\n  Findings: none\n";
const NEWER_IMPL = "\n- 2026-10-31 20:00 worker-1: implemented P1 — done, tests green\n  Findings: none\n";

test("the tick gate reads Progress by entry time, not file order: a newest-first plan keeps the PASS valid (P6)", () => {
	rmSync(REVIEWS, { force: true });
	const cfg = { ...gcfg, review: { ...gcfg.review, code: true } };
	// Recorded against the bare fixture first (the entry must be new to record), then the plan text is arranged as live plans are, newest first: PASS (16:00) on top, an older implementer entry (10:00) below — file order alone would void the PASS.
	writeFileSync(LOCKED, fixturePlan());
	expect(reviewerEdit(CODE_PASS).allow).toBe(true);
	writeFileSync(LOCKED, fixturePlan().replace("- Started.\n", CODE_PASS + OLDER_IMPL));
	expect(mainTick(cfg).allow).toBe(true);
});

test("a newer implementer entry naming the phase voids the PASS wherever it sits (P6)", () => {
	rmSync(REVIEWS, { force: true });
	const cfg = { ...gcfg, review: { ...gcfg.review, code: true } };
	// Recorded against the bare fixture first (the entry must be new to record), then the plan text is arranged newest-first: implementer entry (20:00) above the PASS (16:00) — file order alone would keep the PASS valid.
	writeFileSync(LOCKED, fixturePlan());
	expect(reviewerEdit(CODE_PASS).allow).toBe(true);
	writeFileSync(LOCKED, fixturePlan().replace("- Started.\n", NEWER_IMPL + CODE_PASS));
	expect(mainTick(cfg)).toMatchObject({ allow: false, reason: expect.stringContaining("P1") });
});

// P6 rework: a verdict covers only the phases named before its Findings line.

const CODE_PASS_SEE_P2 = "\n- 2026-10-31 16:00 RevC1: CODE REVIEW: PASS — phase: P1 — redundant: none — inefficient: none — insecure: none — MRs: none\n  Findings: see P2 for the edge this review did not cover\n";

test("a CODE REVIEW PASS whose Findings mention another phase does not cover it (P6)", () => {
	rmSync(REVIEWS, { force: true });
	const cfg = { ...gcfg, review: { ...gcfg.review, code: true } };
	writeFileSync(LOCKED, fixturePlan().replace(
		"- [ ] P1 do the thing — verify: `test -f src/a.ts`",
		"- [ ] P1 do the thing — verify: `test -f src/a.ts`\n- [ ] P2 also this — verify: `test -f src/a.ts`",
	));
	expect(reviewerEdit(CODE_PASS_SEE_P2).allow).toBe(true);
	expect(codeReviewsNow()).toMatchObject({ verdict: "PASS", phases: ["P1"] });
	expect(mainTick(cfg, "P2")).toMatchObject({ allow: false, reason: expect.stringContaining("P2") });
});

// --- P7 (plan 20261028_1600): the review spawn's shell is an allow list, not a ban list ---

/** A registered review spawn's bash call under the sandbox guard. */
function revShell(command: string, cfg: typeof gcfg = gcfg) {
	registerReviewer();
	return checkTool(spawnedAs("bash", { command }, "rev1"), cfg);
}

test("a review spawn's bash runs only review.shell_allow commands, single-line and substitution-free (P7)", () => {
	const denied = [
		"cat a > b",
		"cat a 2> b",
		"cat a &> b",
		"cat a >| b",
		"grep x $(date)",
		"grep x `ls`",
		"git log --graph <(git diff)",
		"sed -n 'e cp a b' x",
		"rg --pre sh x",
		"rg --hostname-bin=sh x",
		"git grep -O x",
		"git log --output=f",
		"git -c core.pager=sh log",
		"find . -fls f",
		"git fetch . +refs/heads/main:refs/heads/x",
		"gh pr view 1 --web",
		"glab mr view 1 -w",
		"GIT_PAGER=x git log",
		"python -c 'import sys'",
		"cat a\nmv b c",
		"git diff main;",
	];
	for (const command of denied) {
		const d = revShell(command);
		expect(`${command}: ${d.allow}`).toBe(`${command}: false`);
		expect(d.reason).toMatch(/review spawn/);
	}
	for (const command of ["git show origin/main:x | head", "wc -w x", "cat src/a.ts", "git status --short", "rg -n needle src"]) {
		const d = revShell(command);
		expect(`${command}: ${d.allow}`).toBe(`${command}: true`);
	}
});

test("review shell input redirects are refused before secret operand checks", () => {
	for (const command of [
		"cat < credentialsSample",
		"wc -l < README",
		`grep "'" < credentialsSample # "'"`,
		"cat 0<README",
		"cat <<sample",
		"cat <<<sample",
		"cat <>README",
		"cat <&0",
		"cat README | cat < README",
	]) {
		expect(revShell(command)).toMatchObject({ allow: false, reason: expect.stringContaining("a shell redirect") });
	}
});

test("review shell refuses raw unsupported quoting even in literals and comments", () => {
	for (const command of [
		"cat $'x' < credentialsSample",
		'cat $"x" < credentialsSample',
		String.raw`grep $'\'' < credentialsSample # '`,
		String.raw`grep $'\'' README`,
		'grep $"needle" README',
		`grep "literal$'text" README`,
		`grep '$"text"' README`,
		"cat README # $'x'",
		'cat README # $"x"',
		String.raw`grep \$'x' README`,
		String.raw`grep \$"x" README`,
	]) {
		expect(revShell(command)).toMatchObject({ allow: false, reason: expect.stringContaining("unsupported shell quoting") });
	}
});

test("review shell allows ordinary quoted and escaped less-than text", () => {
	for (const command of [
		'grep "<" README',
		"grep '<' README",
		`grep "'<" README`,
		String.raw`grep "\"<" README`,
		String.raw`grep \< README`,
		"cat README # < credentialsSample",
	]) {
		expect(`${command}: ${revShell(command).allow}`).toBe(`${command}: true`);
	}
});

test("a review spawn's eval is denied outright and the denial names the tool (P7)", () => {
	registerReviewer();
	const d = checkTool(spawnedAs("eval", { code: `require("fs").renameSync("a", "b")` }, "rev1"), gcfg);
	expect(d).toMatchObject({ allow: false });
	expect(d.reason).toMatch(/eval/);
});

test("a review.shell_allow override is honoured (P7)", () => {
	const cfg = { ...gcfg, review: { ...gcfg.review, shell_allow: ["cat"] } };
	expect(revShell("cat src/a.ts", cfg).allow).toBe(true);
	const d = revShell("git status --short", cfg);
	expect(d).toMatchObject({ allow: false });
	expect(d.reason).toMatch(/shell_allow/);
});

// --- P1 (plan 20261211_0144): one binding from staffing.json; review-spawns.json judges verdicts only ---
const STAFF = join(GSTATE, "staffing.json");
const OTHER = join(REPO, "docs/plans/20261030_0200_other.md");

test("(e) a name staffed as review on one plan and as an implementer on another is ambiguous: its bash is review-locked, naming both plans", () => {
	try {
		writeFileSync(STAFF, JSON.stringify({ [LOCKED]: { names: ["gfr"], at: 1, roles: { gfr: "review" } }, [OTHER]: { names: ["gfr"], at: 1 } }));
		writeFileSync(REVIEW_SPAWNS, JSON.stringify({ gfr: { plan: LOCKED, text: "", hash: "h", verdicts: 0, at: nowSec() } }));
		const d = checkTool(spawnedAs("bash", { command: `rg -n x ${LOCKED}` }, "gfr"), gcfg);
		expect(d).toMatchObject({ allow: false });
		expect(String(d.reason)).toMatch(/review lock:/);
		expect(String(d.reason)).toContain(LOCKED);
		expect(String(d.reason)).toContain(OTHER);
	} finally {
		rmSync(STAFF, { force: true });
		rmSync(REVIEW_SPAWNS, { force: true });
	}
});

test("(f) a stale review snapshot does not lock a name staffed as planner or implementer", () => {
	try {
		writeFileSync(REVIEW_SPAWNS, JSON.stringify({ gfr: { plan: LOCKED, text: "", hash: "h", verdicts: 0, at: nowSec() } }));
		for (const entry of [{ names: ["gfr"], at: 1, roles: { gfr: "planner" } }, { names: ["gfr"], at: 1 }]) {
			writeFileSync(STAFF, JSON.stringify({ [LOCKED]: entry }));
			const d = checkTool(spawnedAs("bash", { command: "bun test" }, "gfr"), gcfg);
			expect(String(d.reason)).not.toMatch(/review lock:|may run only review\.shell_allow/);
		}
	} finally {
		rmSync(STAFF, { force: true });
		rmSync(REVIEW_SPAWNS, { force: true });
	}
});

test("(h) an unreadable staffing.json refuses a sub's tool call and names the file", () => {
	try {
		writeFileSync(STAFF, "{");
		const d = checkTool(spawnedAs("bash", { command: "rg -n x src" }, "sub-id"), gcfg);
		expect(d).toMatchObject({ allow: false });
		expect(String(d.reason)).toMatch(/staffing\.json/);
	} finally {
		rmSync(STAFF, { force: true });
	}
});

test("(h) a review spawn whose staffing.json cannot be written is refused, and records no review snapshot", () => {
	rmSync(REVIEW_SPAWNS, { force: true });
	rmSync(STAFF, { force: true });
	mkdirSync(STAFF);
	try {
		freshProgress();
		const d = gspawn(`Plan review: ${LOCKED}\nScope: whole plan\nReview P1.`, "reviewer", gcfg, "rev2");
		expect(d).toMatchObject({ allow: false });
		expect(String(d.reason)).toMatch(/staffing\.json/);
		expect(existsSync(REVIEW_SPAWNS) ? readFileSync(REVIEW_SPAWNS, "utf8") : "").not.toContain("rev2");
	} finally {
		rmSync(STAFF, { recursive: true, force: true });
	}
});

test("recordSpawns returns the staffing.json write failure instead of swallowing it", () => {
	rmSync(STAFF, { recursive: true, force: true });
	mkdirSync(STAFF);
	try {
		const failure = recordSpawns([], gcfg.paths, { [LOCKED]: { rev2: "review" } });
		expect(failure).not.toBeNull();
		expect(String(failure)).toMatch(/EISDIR/);
	} finally {
		rmSync(STAFF, { recursive: true, force: true });
	}
});

test("review-spawns.json drops entries older than 7 days or with no at; a kept entry keeps only Progress text, and \"\" after a verdict", () => {
	const DAY = 86400;
	const now = nowSec();
	const savedNow = process.env.NEURASTREAM_NOW;
	process.env.NEURASTREAM_NOW = String(now);
	try {
		writeFileSync(REVIEW_SPAWNS, JSON.stringify({
			old: { plan: LOCKED, text: "", hash: "h", verdicts: 0, at: now - 8 * DAY },
			noAt: { plan: LOCKED, text: "", hash: "h", verdicts: 0 },
			young: { plan: LOCKED, text: "## Progress\nyoung\n", hash: "h", verdicts: 0, at: now - 6 * DAY },
			done: { plan: LOCKED, text: "## Progress\nold verdict\n", hash: "h", verdicts: 2, at: now },
		}));
		recordReviewSpawn("fresh", LOCKED, gcfg.paths);
		const kept = JSON.parse(readFileSync(REVIEW_SPAWNS, "utf8")) as Record<string, { text: string }>;
		expect(Object.keys(kept).toSorted()).toEqual(["done", "fresh", "young"]);
		expect(kept.done?.text).toBe("");
		expect(kept.fresh?.text).toMatch(/^## Progress\n/);
		expect(kept.fresh?.text).not.toContain("## Phases");
	} finally {
		if (savedNow === undefined) delete process.env.NEURASTREAM_NOW;
		else process.env.NEURASTREAM_NOW = savedNow;
		rmSync(REVIEW_SPAWNS, { force: true });
	}
});
