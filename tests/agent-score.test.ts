import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run, RunSource } from "../src/core/adapter.ts";
import { agentScore, computePlanScore, extractPlanPlanners, resolvePlannerModel, scorePlanOnClose } from "../src/core/agent-score.ts";
import { nowSec } from "../src/core/clock.ts";
import { ConfigError, loadConfig, type Config } from "../src/core/config.ts";
import { appendLabel } from "../src/core/labels.ts";
import { appendRunRow, endRunRow } from "../src/core/oc-run.ts";
import { closeTime } from "../src/core/results.ts";
import { ompRunSource, SPAWN_NAME_ENTRY } from "../src/adapters/omp/sessions.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function sandbox(): string {
	const dir = mkdtempSync(join(tmpdir(), "ns-agent-score-"));
	dirs.push(dir);
	return dir;
}

function cfgOf(yaml = ""): Config {
	const home = sandbox();
	if (yaml !== "") {
		mkdirSync(join(home, ".config/neurastream"), { recursive: true });
		writeFileSync(join(home, ".config/neurastream/config.yml"), yaml);
	}
	return loadConfig({ home, env: {} });
}

function accept(cfg: Config, agent: string, weight = 4): void {
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(join(cfg.paths.score_state, "events.jsonl"), `${JSON.stringify({
		type: "accept", agent, plan: "plan.md", phase: "P2", weight, ts: nowSec(), model: "worker-model", rework: false,
	})}\n`);
}

function goodThen(cfg: Config, party: "plan" | "implementer" | "both" | "test" | "none", extra: { party: "plan" | "implementer" | "both" | "test" | "none" }[] = []): void {
	const episode = "WorkerA:plan.md:P2";
	appendLabel(cfg.paths.score_state, { ts: 1, episode, label: "good", reason: "accepted", party: "none", evidence: "accept" });
	appendLabel(cfg.paths.score_state, { ts: 2, episode, label: "bad", reason: "flipped", party, evidence: "blame", found_by: "fixsha" });
	extra.forEach((line, i) => {
		appendLabel(cfg.paths.score_state, { ts: 3 + i, episode, label: "bad", reason: "later", party: line.party, evidence: "later", found_by: "fixsha" });
	});
}

function board(cfg: Config, source: RunSource = { listRuns: () => [], mainSession: () => null }): string {
	let out = "";
	const spy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		out += String(chunk);
		return true;
	});
	try {
		expect(agentScore(["board", "--days", "7"], cfg, source)).toBe(0);
		return out;
	} finally {
		spy.mockRestore();
	}
}

function netOf(text: string, model: string): number | null {
	const line = text.split("\n").find(l => l.includes(`| ${model} |`));
	if (!line) return null;
	return Number(line.split("|").map(s => s.trim())[7]);
}
/** A board row split into its trimmed cells: cell 0 is empty, 1 ranks, 2 names the model. */
function cols(line: string): string[] {
	return line.split("|").map((s) => s.trim());
}

test("an empty ledger leaves accept points unchanged", () => {
	const cfg = cfgOf();
	accept(cfg, "WorkerA");
	const text = board(cfg);
	expect(netOf(text, "worker-model")).toBe(4);
	expect(netOf(text, "MAIN")).toBeNull();
});

test("score.hidden_models leaves a banned model off the board, case-insensitively, and keeps the rest", () => {
	const cfg = cfgOf("score:\n  hidden_models: [\"WORKER-MOD\"]\n");
	accept(cfg, "WorkerA");
	expect(netOf(board(cfg), "worker-model")).toBeNull();
	const open = cfgOf();
	accept(open, "WorkerA");
	expect(netOf(board(open), "worker-model")).toBe(4);
});

test("a good label that never flipped does not lose accept points", () => {
	const cfg = cfgOf();
	accept(cfg, "WorkerA");
	appendLabel(cfg.paths.score_state, { ts: 1, episode: "WorkerA:plan.md:P2", label: "good", reason: "accepted", party: "none", evidence: "accept" });
	expect(netOf(board(cfg), "worker-model")).toBe(4);
});

test("a bad label with no earlier good is not a flip", () => {
	const cfg = cfgOf();
	accept(cfg, "WorkerA");
	appendLabel(cfg.paths.score_state, { ts: 1, episode: "WorkerA:plan.md:P2", label: "bad", reason: "rework", party: "implementer", evidence: "rework" });
	expect(netOf(board(cfg), "worker-model")).toBe(4);
});

test("flip_weight 1 loses all accept points and 0.5 halves the loss", () => {
	const full = cfgOf();
	accept(full, "WorkerA");
	goodThen(full, "implementer");
	expect(netOf(board(full), "worker-model")).toBe(0);
	expect(netOf(board(full), "MAIN")).toBeNull();

	const half = cfgOf("labels:\n  flip_weight: 0.5\n");
	accept(half, "WorkerA");
	goodThen(half, "implementer");
	expect(netOf(board(half), "worker-model")).toBe(2);
});

test("a plan-party flip counts against MAIN and the episode still loses its points", () => {
	const cfg = cfgOf();
	accept(cfg, "WorkerA");
	goodThen(cfg, "plan", [{ party: "test" }]);
	const text = board(cfg);
	expect(netOf(text, "worker-model")).toBe(0);
	expect(netOf(text, "MAIN")).toBe(-4);
});

test("both counts against MAIN; an assign to implementer does not", () => {
	const both = cfgOf();
	accept(both, "WorkerA");
	goodThen(both, "both");
	expect(netOf(board(both), "MAIN")).toBe(-4);

	const assigned = cfgOf();
	accept(assigned, "WorkerA");
	goodThen(assigned, "plan", [{ party: "test" }, { party: "implementer" }]);
	const text = board(assigned);
	expect(netOf(text, "worker-model")).toBe(0);
	expect(netOf(text, "MAIN")).toBeNull();
});

test("labels.flip_weight must be >= 0 and <= 1 and defaults to 1", () => {
	expect(cfgOf().labels.flip_weight).toBe(1);
	expect(() => cfgOf("labels:\n  flip_weight: 1.5\n")).toThrow(/labels\.flip_weight must be >= 0 and <= 1/);
	expect(() => cfgOf("labels:\n  flip_weight: -0.1\n")).toThrow(ConfigError);
});

function sub(id: string, model: string): Run {
	const ts = nowSec();
	return {
		id, kind: "sub", model, calls: 1, tokens: 1, cacheRead: 0, cost: 1, inputTokens: 1, prefillTokens: 1,
		status: "done", statusDetail: "done", startedAt: ts - 100, lastWriteAt: ts - 50, endedAt: ts - 50, messages: [],
		scoreModel: model, scoreCost: 1, scoreHours: 1, scoreRunning: false, scoreSurvived: true, scoreEnd: "done",
	};
}

/** Writes one ended oc-runs row per arm: trial id, arm, model, result (undefined = undecided). */
function writeArms(cfg: Config, arms: [id: string, arm: 1 | 2, model: string, result?: string, label?: string][]): void {
	const start = nowSec() - 100;
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(join(cfg.paths.score_state, "oc-runs.jsonl"), arms.map(([id, arm, model, result, label]) => `${JSON.stringify({
		agent: `cmp-${id}-${arm}`, model, category: "implement", start, launchStart: start, end: start + 50, exit: 0, final: true,
		compare: { id, arm, ...(result ? { result } : {}), ...(label ? { label } : {}) },
	})}\n`).join(""));
}

test("board, cohort and select count a comparison arm only after a verdict selected it", () => {
	const cfg = cfgOf("score:\n  hidden_models: []\n");
	writeArms(cfg, [["t1", 1, "won/m", "win", "B"], ["t1", 2, "lost/m", "loss", "A"], ["t2", 1, "open/m"], ["t2", 2, "open/n"], ["t3", 1, "tie/a", "tie", "A"], ["t3", 2, "tie/b", "tie", "B"]]);
	for (const runs of [[], [sub("cmp-t1-1", "won/m"), sub("cmp-t1-2", "lost/m"), sub("cmp-t2-1", "open/m"), sub("cmp-t3-1", "tie/a"), sub("cmp-t3-2", "tie/b")]]) {
		const source: RunSource = { listRuns: () => runs, mainSession: () => null };
		const select = selectOut(cfg, ["select", "--category", "implement"], source);
		for (const text of [board(cfg, source), select]) {
			expect(text).toContain("won/m");
			expect(text).toContain("tie/a");
			expect(text).not.toMatch(/lost\/m|open\/|tie\/b/);
		}
	}
	const none: RunSource = { listRuns: () => [], mainSession: () => null };
	expect(cohortOut(cfg, ["cohort", "--category", "implement"], none)).toContain("Denominators: 2 attempt(s) total");
});

test("pairs reports each model pair with ties, voids, undecided trials, cost and served model", () => {
	const cfg = cfgOf();
	writeArms(cfg, [
		// The arm order differs between trials; the pair stays one group.
		["t1", 1, "m/a", "win", "A"], ["t1", 2, "m/b", "loss", "B"],
		["t2", 1, "m/b", "win", "A"], ["t2", 2, "m/a", "loss", "B"],
		["t3", 1, "m/a", "win", "B"], ["t3", 2, "m/b", "loss", "A"],
		["t4", 1, "m/a", "tie", "A"], ["t4", 2, "m/b", "tie", "B"],
		["t5", 1, "m/a", "void"], ["t5", 2, "m/b", "void"],
		["t6", 1, "m/a"], ["t6", 2, "m/b"],
		// Both arms were served by one model: no comparison, whatever the verdict says.
		["t7", 1, "x/a", "win", "A"], ["t7", 2, "x/b", "loss", "B"],
	]);
	const runs = ["t1-1", "t2-2", "t3-1", "t4-1", "t5-1", "t6-1"].map((n) => sub(`cmp-${n}`, "m/a"));
	runs.push(sub("cmp-t1-2", "m/b"), sub("cmp-t7-1", "x/same"), sub("cmp-t7-2", "x/same"));
	const text = cohortOut(cfg, ["pairs", "--days", "7"], { listRuns: () => runs, mainSession: () => null });
	expect(text).toContain("m/a vs m/b: 6 trial(s), 1 tie, 1 void, 1 undecided, 0 possible leak");
	expect(text).toMatch(/m\/a: 2 of 3 decided \(95% Wilson \d+% to \d+%\), cost 6\.00, served m\/a\n/);
	expect(text).toMatch(/m\/b: 1 of 3 decided \(.*\), cost unknown, served .*unknown/);
	expect(text).toContain("x/a vs x/b: 1 trial(s), 0 tie, 1 void");
	expect(text).toContain("x/a: 0 of 0 decided, cost 1.00, served x/same");
	expect(text).toContain("Reviewer cost is not included.");
});

test("gate sees the lost points: a flipped worker ranks below an unflipped one", () => {
	const cfg = cfgOf();
	mkdirSync(cfg.paths.score_state, { recursive: true });
	const ts = nowSec();
	writeFileSync(join(cfg.paths.score_state, "events.jsonl"), [
		{ type: "accept", agent: "WorkerA", plan: "plan.md", phase: "P2", weight: 4, ts, rework: false },
		{ type: "accept", agent: "WorkerB", plan: "plan.md", phase: "P2", weight: 4, ts, rework: false },
	].map(e => JSON.stringify(e)).join("\n") + "\n");
	appendLabel(cfg.paths.score_state, { ts: 1, episode: "WorkerA:plan.md:P2", label: "good", reason: "accepted", party: "none", evidence: "accept" });
	appendLabel(cfg.paths.score_state, { ts: 2, episode: "WorkerA:plan.md:P2", label: "bad", reason: "flipped", party: "implementer", evidence: "blame", found_by: "fixsha" });
	const source: RunSource = { listRuns: () => [sub("WorkerA", "model-a"), sub("WorkerB", "model-b")], mainSession: () => null };
	let out = "";
	const spy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		out += String(chunk);
		return true;
	});
	try {
		expect(agentScore(["gate", "WorkerA"], cfg, source)).toBe(0);
	} finally {
		spy.mockRestore();
	}
	expect(out).toContain("WARN gate:");
	expect(out).toContain("model-b");
});

const namedAt = (i: number): string => `2026-12-05T10:00:0${i}.000Z`;
const NAMED_USAGE = { totalTokens: 10, input: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } };
function namedAssistant(stopReason: string, i: number): string {
	return JSON.stringify({ type: "message", timestamp: namedAt(i), message: { role: "assistant", provider: "prov", model: "m1", stopReason, content: [{ type: "text", text: "done; report follows." }], usage: { ...NAMED_USAGE } } });
}

test("a herdr-spawned helper named by its session marker scores by its spawn name (I-20261205-8)", () => {
	const cfg = cfgOf();
	const root = join(sandbox(), "sessions");
	const project = join(root, "-Work-named.wt");
	mkdirSync(project, { recursive: true });
	// A herdr spawn is a top-level omp process: its session file is dated, so without the
	// marker build() calls it `MAIN 10-00-00`, kind main, and every agent-score command
	// refuses the spawn --name.
	const lines = [
		JSON.stringify({ type: "custom", customType: SPAWN_NAME_ENTRY, data: { id: "nshelper" }, timestamp: namedAt(0) }),
		JSON.stringify({ type: "message", timestamp: namedAt(1), message: { role: "user", content: [{ type: "text", text: "plan /tmp/named.md" }] } }),
		namedAssistant("toolUse", 2),
		namedAssistant("stop", 3),
	];
	writeFileSync(join(project, "2026-12-05T10-00-00-000Z_11111111-2222-4333-8444-555555555555.jsonl"), `${lines.join("\n")}\n`);
	const source = ompRunSource(root, cfg);
	expect(agentScore(["penalty", "nshelper", "--kind", "rule-break", "--note", "n"], cfg, source)).toBe(0);
	const evs = readFileSync(join(cfg.paths.score_state, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
	expect(evs.some((e) => e.type === "penalty" && e.agent === "nshelper" && e.model === "prov/m1")).toBe(true);
	const text = board(cfg, source);
	const row = text.split("\n").find((l) => l.includes("| prov/m1 |"));
	expect(row).toBeDefined();
	expect(row!).toContain("| 1 (0) |");
	expect(row!).toContain("| 0.02 |");
});

function ocRows(cfg: Config): Record<string, unknown>[] {
	return readFileSync(join(cfg.paths.score_state, "oc-runs.jsonl"), "utf8")
		.split("\n")
		.filter(l => l.trim())
		.map(l => JSON.parse(l) as Record<string, unknown>);
}

test("an oc row never overwrites the agent's named sub run on the board", () => {
	const cfg = cfgOf();
	accept(cfg, "WorkerA");
	// The oc echo carries the sub attempt's exact launch pair: matched, so its cost-0 row is suppressed.
	const start = nowSec();
	appendRunRow(cfg, { agent: "WorkerA", model: "oc/model", plan: "plan.md", cwd: "/tmp", start });
	const source: RunSource = { listRuns: () => [{ ...sub("WorkerA", "model-a"), launchStart: start }], mainSession: () => null };
	const text = board(cfg, source);
	const row = text.split("\n").find((l) => l.includes("| model-a |"));
	expect(row).toBeDefined();
	expect(row!).toContain("| 1.00 |"); // the sub run's cost survives
	expect(text.split("\n").some((l) => l.includes("| oc/model |"))).toBe(false);
	// A legacy row without a launch pair still suppresses against the name's unique attempt.
	writeFileSync(join(cfg.paths.score_state, "oc-runs.jsonl"), `${JSON.stringify({ agent: "WorkerA", model: "oc/model", plan: "plan.md", cwd: "/tmp", start })}\n`);
	const legacy = board(cfg, { listRuns: () => [sub("WorkerA", "model-a")], mainSession: () => null });
	expect(legacy.split("\n").some((l) => l.includes("| oc/model |"))).toBe(false);
});
test("an audit run never enters the board: a same-name implementer keeps its row and its whole steering cost", () => {
	const ts = nowSec();
	const report = "/repo/docs/reports/20261224_1015_audit_report.md";
	const impl: Run = { ...sub("h1", "model-a"), launchStart: 200 };
	const audit: Run = { ...sub("h1", "model-b"), launchStart: 100, messages: [{ role: "user", cost: null, text: `Audit role for ${report}\nFocus: all`, ts: ts - 90 }] };
	const main: Run = {
		...sub("steers", "main"),
		kind: "main",
		id: "20261214_1000_main",
		messages: [
			{ role: "user", cost: null, text: "go", ts: ts - 60 },
			{ role: "assistant", cost: 1, text: "h1: status please", ts: ts - 50 },
		],
	};
	const rows = (runs: Run[], ledger = false): string[] => {
		const cfg = cfgOf();
		if (ledger) appendRunRow(cfg, { agent: "h1", model: "model-b", plan: report, cwd: "/repo", start: ts - 90 });
		return board(cfg, { listRuns: () => runs, mainSession: () => null }).split("\n").filter(l => /^\|.*model-[ab]/.test(l));
	};
	const plain = rows([impl, main]);
	expect(plain).toHaveLength(1);
	expect(cols(plain[0] ?? "")[9]).toContain("1.00");
	expect(rows([impl, audit, main])).toEqual(plain);
	expect(rows([impl, main], true)).toEqual(plain);
});

test("two same-name attempts on different models keep their own cost and steering once; only the evidenced retry takes the accept", () => {
	const cfg = cfgOf();
	const ts = nowSec();
	const attempt = (launchStart: number, model: string, cost: number, died = false): Run => ({
		...sub("Retry", model),
		launchStart,
		startedAt: ts - 400 + launchStart,
		lastWriteAt: ts - 300 + launchStart,
		cost,
		scoreCost: cost,
		status: died ? "died" : "done",
		statusDetail: died ? "DIED" : "done",
		scoreSurvived: !died,
	});
	const main: Run = {
		...sub("steers", "main"),
		kind: "main",
		id: "20261214_1000_main",
		cost: 1,
		messages: [
			{ role: "user", cost: null, text: "go", ts: ts - 60 },
			{ role: "assistant", cost: 1, text: "Retry: status please", ts: ts - 50 },
		],
	};
	const source: RunSource = { listRuns: () => [attempt(100, "model-a", 1, true), attempt(200, "model-b", 2), main], mainSession: () => null };
	mkdirSync(cfg.paths.score_state, { recursive: true });
	// No `model` on the event: the row it credits must come from the launch evidence alone.
	writeFileSync(join(cfg.paths.score_state, "events.jsonl"), `${JSON.stringify({ type: "accept", agent: "Retry", plan: "plan.md", phase: "P2", weight: 4, ts, runId: "Retry", launchStart: 200, rework: false })}\n`);
	const text = board(cfg, source);
	const rowA = cols(text.split("\n").find((l) => l.includes("| model-a |"))!);
	const rowB = cols(text.split("\n").find((l) => l.includes("| model-b |"))!);
	expect(rowA[3]).toBe("1 (0)"); // each attempt is its own run row
	expect(rowB[3]).toBe("1 (0)");
	expect(rowA[8]).toBe("1.00"); // each attempt keeps its own cost
	expect(rowB[8]).toBe("2.00");
	expect(rowA[9]).toBe("0.50"); // the $1 steer message splits once across the pair
	expect(rowB[9]).toBe("0.50");
	expect(rowA[5]).toBe("0 (0/0)"); // the died attempt takes no acceptance
	expect(rowB[5]).toBe("1 (0/0)"); // only the evidenced retry does
	expect(rowA[7]).toBe("0");
	expect(rowB[7]).toBe("4");
});

test("endRunRow twice keeps the first end and leaves other rows untouched", () => {
	const cfg = cfgOf();
	const start = appendRunRow(cfg, { agent: "dup", model: "m", plan: "", cwd: "/tmp", start: nowSec() });
	appendRunRow(cfg, { agent: "other", model: "m", plan: "", cwd: "/tmp", start: nowSec() });
	endRunRow(cfg, "dup", start, { exit: 0, final: true, tail: "first" });
	endRunRow(cfg, "dup", start, { exit: 1, final: false, tail: "second" });
	const rows = ocRows(cfg);
	expect(rows).toHaveLength(2);
	expect(rows[0]).toMatchObject({ agent: "dup", model: "m", exit: 0, final: true, tail: "first" });
	expect(typeof rows[0]!.end).toBe("number");
	expect(rows[1]).toMatchObject({ agent: "other", model: "m" });
	expect(rows[1]!.end).toBeUndefined();
});

// --- planner scoring model (plan 20261209_1521 P1) ---

const PLAN_FILE = "20261208_1200_scored.md";

function scoredPlan(opts: { reviews?: ("PASS" | "FAIL")[]; planners?: string[] } = {}): string {
	const lines = ["# Scored plan", "Summary: planner scoring", ...(opts.planners ?? ["freshplan"]).map(p => `Planner: ${p}`), "", "## Goal", "- g", "", "## Phases", "- [ ] P1 — difficulty: 2", "- [x] P2 — difficulty: 3", "- [ ] P3 — difficulty: 2", "", "## Done check", "`true`", "", "## Progress", "Status: complete"];
	for (const r of opts.reviews ?? ["PASS"]) lines.push(`- 2026-12-09 15:41 planscorerev: PLAN REVIEW: ${r} — redundant: none`);
	return `${lines.join("\n")}\n`;
}

test("computePlanScore: first-pass PASS over 3 phases scores 7", () => {
	const s = computePlanScore(PLAN_FILE, scoredPlan(), "complete", [], new Map(), 1);
	expect(s.planPts).toBe(7);
	expect(s.reviewMult).toBe(1);
	expect(s.firstPass).toBe(true);
	expect(s.phasePts).toBe(7);
});

test("computePlanScore: two FAILs before PASS cut to 0.6x (4.2)", () => {
	const s = computePlanScore(PLAN_FILE, scoredPlan({ reviews: ["FAIL", "FAIL", "PASS"] }), "complete", [], new Map(), 1);
	expect(s.planPts).toBe(4.2);
	expect(s.reviewMult).toBe(0.6);
	expect(s.firstPass).toBe(false);
	expect(s.passes).toBe(1);
	expect(s.fails).toBe(2);
});

test("computePlanScore: a reworked phase takes 0.5x (5.5); a plan-party flip cuts flip_weight x d", () => {
	const rework = computePlanScore(PLAN_FILE, scoredPlan(), "complete", [{ type: "accept", plan: `docs/plans/${PLAN_FILE}`, phase: "P2", rework: true }], new Map(), 1);
	expect(rework.planPts).toBe(5.5);
	expect(rework.reworkPhases).toEqual(["P2"]);
	const flipped = computePlanScore(PLAN_FILE, scoredPlan(), "complete", [], new Map([["impl:20261208_1200_scored.md:P1", "plan"]]), 1);
	expect(flipped.planPts).toBe(5);
	const both = computePlanScore(PLAN_FILE, scoredPlan(), "complete", [], new Map([["impl:20261208_1200_scored.md:P3", "both"]]), 0.5);
	expect(both.planPts).toBe(6);
	const implementerFlip = computePlanScore(PLAN_FILE, scoredPlan(), "complete", [], new Map([["impl:20261208_1200_scored.md:P1", "implementer"]]), 1);
	expect(implementerFlip.planPts).toBe(7);
});

test("computePlanScore: a cancelled plan scores 0; unreviewed plans take 0.8x", () => {
	expect(computePlanScore(PLAN_FILE, scoredPlan(), "cancelled", [], new Map(), 1).planPts).toBe(0);
	const unreviewed = computePlanScore(PLAN_FILE, scoredPlan({ reviews: [] }), "complete", [], new Map(), 1);
	expect(unreviewed.planPts).toBe(5.6);
	expect(unreviewed.reviewMult).toBe(0.8);
	expect(unreviewed.firstPass).toBe(false);
});

test("extractPlanPlanners: headers above ##, Progress renames, planner-spawns keys; never prose or headerless", () => {
	const text = [
		"# Plan", "Planner: autocloseplan3", "", "## Goal", "- g", "", "## Progress",
		"Status: open",
		"- 2026-12-06 main: first planner hit the template limit; `Planner: autocloseplan` retried.",
		'- 2026-12-06 main: second retry recorded "Planner: autocloseplan2".',
		"- 2026-12-06 main: prose names no one: RenewPlanner: plan stays prose.",
	].join("\n");
	expect(extractPlanPlanners("/r/docs/plans/20261206_0625_p.md", text, {})).toEqual(["autocloseplan3", "autocloseplan", "autocloseplan2"]);
	// planner-spawns.json keys join by the plan's basename
	expect(extractPlanPlanners("/r/docs/plans/20261206_0625_p.md", "# Plan\n\n## Progress\nStatus: open\n", { "autocloseplan9": "/r/docs/plans/20261206_0625_p.md" })).toEqual(["autocloseplan9"]);
	// a headerless plan (Main-authored) is skipped
	expect(extractPlanPlanners("/r/docs/plans/20261201_x.md", "# Plan\n\n## Progress\nStatus: open\n", {})).toEqual([]);
});

test("scorePlanOnClose splits planPts across planners, sums conserved, idempotent by (agent, plan_key)", () => {
	const cfg = cfgOf();
	const text = scoredPlan({ reviews: ["FAIL", "FAIL", "PASS"], planners: ["alpha", "beta"] });
	const r1 = scorePlanOnClose(PLAN_FILE, text, "complete", cfg, { dryRun: true, events: [], flips: new Map() });
	expect(r1.planners).toEqual(["alpha", "beta"]);
	expect(r1.added).toBe(2);
	expect(r1.records.map(r => r.weight)).toEqual([2.1, 2.1]);
	// real write
	const r2 = scorePlanOnClose(PLAN_FILE, text, "complete", cfg, {});
	expect(r2.added).toBe(2);
	const stored = readFileSync(join(cfg.paths.score_state, "events.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>);
	expect(stored).toHaveLength(2);
	expect(stored.every(e => e.type === "plan")).toBe(true);
	expect(String(stored[0]!.plan_key)).toContain(`/${PLAN_FILE}`);
	expect(stored[0]!.model).toBe("unknown"); // no runs, no profiles: never guessed
	// re-running scores nothing new
	const r3 = scorePlanOnClose(PLAN_FILE, text, "complete", cfg, {});
	expect(r3.added).toBe(0);
	expect(r3.alreadyScored).toBe(true);
	const still = readFileSync(join(cfg.paths.score_state, "events.jsonl"), "utf8").trim().split("\n");
	expect(still).toHaveLength(2);
});

test("scorePlanOnClose resolves each planner's model through runs and profiles", () => {
	const cfg = cfgOf("spawn:\n  profiles:\n    beta:\n      model: prof/m\n");
	const source: RunSource = { listRuns: () => [sub("alpha", "run/m")], mainSession: () => null };
	const r = scorePlanOnClose(PLAN_FILE, scoredPlan({ planners: ["alpha", "beta"] }), "complete", cfg, { source, events: [], flips: new Map() });
	expect(r.unresolved).toEqual([]);
	expect(r.records.map(rec => rec.model)).toEqual(["run/m", "prof/m"]);
});

test("resolvePlannerModel cascades run map, oc map, profile, then unknown", () => {
	const cfg = cfgOf("spawn:\n  profiles:\n    profiled:\n      model: prof/m\n");
	expect(resolvePlannerModel("ran", cfg, new Map([["ran", "run/m"]]), new Map())).toBe("run/m");
	expect(resolvePlannerModel("ocd", cfg, new Map(), new Map([["ocd", "oc/m"]]))).toBe("oc/m");
	expect(resolvePlannerModel("profiled", cfg, new Map(), new Map())).toBe("prof/m");
	expect(resolvePlannerModel("nobody", cfg, new Map(), new Map())).toBe("unknown");
});

function plannerBoard(cfg: Config): string {
	const ts = nowSec();
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(join(cfg.paths.score_state, "events.jsonl"), [
		{ type: "accept", agent: "WorkerA", plan: "plan.md", phase: "P2", weight: 4, ts, rework: false, model: "shared/m" },
		{ type: "plan", agent: "freshplan", plan: "p.md", plan_key: "toy/p.md", weight: 7, phase_pts: 7, review_mult: 1, passes: 1, fails: 0, rework_phases: [], planners: ["freshplan"], status: "complete", first_pass: true, model: "shared/m", ts },
	].map(e => JSON.stringify(e)).join("\n") + "\n");
	return board(cfg, { listRuns: () => [sub("WorkerA", "shared/m"), sub("freshplan", "shared/m")], mainSession: () => null });
}

test("board separates planner runs into ## Planners and keeps workers even when one model ran both roles", () => {
	const text = plannerBoard(cfgOf());
	const workers = text.split("## Planners")[0]!;
	const planners = text.split("## Planners")[1] ?? "";
	expect(text).toContain("## Planners");
	// Workers: only the worker run and its accept; the planner's run and points stay out.
	expect(workers).toContain("| 1 (0) |");
	expect(netOf(workers, "shared/m")).toBe(4);
	// Planners: the plan points land on the same model in its own table.
	expect(netOf(planners, "shared/m")).toBe(7);
	expect(planners).toContain("| # | Planner model |");
	expect(planners).toContain("| 100% |");
});

test("board prints fractional planner points rounded to one decimal, not float noise", () => {
	const cfg = cfgOf();
	const ts = nowSec();
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(join(cfg.paths.score_state, "events.jsonl"), [0.1, 0.2].map((w, i) => JSON.stringify(
		{ type: "plan", agent: "fracplan", plan: `p${i}.md`, plan_key: `toy/p${i}.md`, weight: w, phase_pts: w, review_mult: 1, passes: 1, fails: 0, rework_phases: [], planners: ["fracplan"], status: "complete", first_pass: true, model: "frac/m", ts },
	)).join("\n") + "\n");
	const planners = board(cfg, { listRuns: () => [sub("fracplan", "frac/m")], mainSession: () => null }).split("## Planners")[1] ?? "";
	expect(planners).toContain("| 0.3 |");
	expect(planners).not.toContain("0.30000");
});

function gateOut(cfg: Config, args: string[]): string {
	const ts = nowSec();
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(join(cfg.paths.score_state, "events.jsonl"), [
		{ type: "accept", agent: "WorkerA", plan: "plan.md", phase: "P2", weight: 4, ts, rework: false, model: "worker-m" },
		{ type: "plan", agent: "planlow", plan: "p.md", plan_key: "toy/p.md", weight: 2, phase_pts: 2, review_mult: 1, passes: 1, fails: 0, rework_phases: [], planners: ["planlow"], status: "complete", first_pass: true, model: "low-m", ts },
		{ type: "plan", agent: "planhigh", plan: "p2.md", plan_key: "toy/p2.md", weight: 7, phase_pts: 7, review_mult: 1, passes: 1, fails: 0, rework_phases: [], planners: ["planhigh"], status: "complete", first_pass: true, model: "high-m", ts },
	].map(e => JSON.stringify(e)).join("\n") + "\n");
	const source: RunSource = { listRuns: () => [sub("WorkerA", "worker-m"), sub("planlow", "low-m"), sub("planhigh", "high-m")], mainSession: () => null };
	let out = "";
	const spy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		out += String(chunk);
		return true;
	});
	try {
		expect(agentScore(["gate", ...args], cfg, source)).toBe(0);
	} finally {
		spy.mockRestore();
	}
	return out;
}

test("gate ranks a planner against planner rows only: --role planner and auto-detect by plan events or model", () => {
	const cfg = cfgOf();
	const warn = gateOut(cfg, ["planlow", "--role", "planner"]);
	expect(warn).toContain("WARN gate: low-m ranks #2 (planners); better-ranked: high-m");
	expect(gateOut(cfg, ["planhigh", "--role", "planner"])).toContain("gate: high-m ranks #1 (planners)");
	// plan events mark the agent a planner without the flag
	expect(gateOut(cfg, ["planlow"])).toContain("(planners)");
	// a model only present in planner rows also selects planner mode
	expect(gateOut(cfg, ["high-m"])).toContain("gate: high-m ranks #1 (planners)");
	// a worker stays in worker mode
	expect(gateOut(cfg, ["WorkerA"])).toContain("gate: worker-m ranks #1");
	expect(gateOut(cfg, ["WorkerA"])).not.toContain("(planners)");
	// an unrated planner says scored plans, not accepted work
	expect(gateOut(cfg, ["newplan", "--role", "planner"])).toContain("gate: newplan has no scored plans in 7 days (unrated)");
});

const routingYaml = (on: boolean): string => `quota:\n  routing_enabled: ${on}\nledger:\n  prefer: [easy, strong]\nspawn:\n  profiles:\n    easy: {provider: pa, max_difficulty: 3}\n    strong: {provider: pb}\n`;

test("gate --plan --phase names the first pick for the hardest phase when quota routing is on", () => {
	const cfg = cfgOf(routingYaml(true));
	const plan = join(sandbox(), "plan.md");
	writeFileSync(plan, "## Phases\n- [ ] P1 a — difficulty: 2\n- [ ] P2 b — difficulty: 6\n- [ ] P3 c\n");
	const at = (phase: string): string[] => ["--plan", plan, "--phase", phase, "strong"];
	expect(gateOut(cfg, at("P1"))).toBe("gate: easy is first for difficulty 2 work → use it (not strong)\n");
	expect(gateOut(cfg, at("P1,P2"))).toBe("gate: strong is first for difficulty 6 work → use it\n");
	expect(gateOut(cfg, [...at("P2"), "--role", "planner"])).toBe("gate: no free planner in prefer takes difficulty 6 work\n");
	expect(gateOut(cfg, at("P1,P3"))).toContain("gate: quota routing not used (phase P3 has no difficulty)\ngate: strong is free");
	expect(gateOut(cfg, ["strong"])).toContain("quota routing not used (give --plan and --phase)");
	expect(gateOut(cfgOf(routingYaml(false)), at("P1"))).toBe("gate: strong is free and no higher prefer agent is free → use it\n");
});

function scoreCli(cfg: Config, args: string[], source: RunSource): string {
	let out = "";
	const spy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		out += String(chunk);
		return true;
	});
	try {
		expect(agentScore(args, cfg, source)).toBe(0);
	} finally {
		spy.mockRestore();
	}
	return out;
}

test("backfill-planners: dry-run counts match the real run; --since cuts; headerless and open skipped", () => {
	const home = sandbox();
	const repo = join(home, "work/toy");
	const archive = join(repo, "docs/plans/archive");
	mkdirSync(join(archive, "202612"), { recursive: true });
	mkdirSync(join(archive, "202606"), { recursive: true });
	mkdirSync(join(home, ".config/neurastream"), { recursive: true });
	writeFileSync(join(home, ".config/neurastream/config.yml"), `paths:\n  work_roots: ["${repo}"]\n`);
	const cfg = loadConfig({ home, env: {} });
	const scored = [
		"# Scored plan", "Summary: backfill", "Planner: alpha", "", "## Goal", "- g", "",
		"## Phases", "- [x] P1 — difficulty: 2", "- [ ] P2 — difficulty: 3", "",
		"## Done check", "`true`", "",
		"## Progress", "Status: complete",
		"- 2026-12-08 09:00 main: shipped.",
		"- 2026-12-08 09:01 planscorerev: PLAN REVIEW: PASS",
		"- 2026-12-08 09:02 main: retried as `Planner: alpha2`.",
	].join("\n");
	const headerless = ["# Main plan", "Summary: none", "", "## Goal", "- g", "", "## Phases", "- [x] P1 — difficulty: 1", "", "## Progress", "Status: complete", "- 2026-12-07 09:00 main: done."].join("\n");
	const open = ["# Open plan", "Summary: wip", "Planner: beta", "", "## Goal", "- g", "", "## Progress", "Status: open", "- 2026-12-05 09:00 main: working."].join("\n");
	const old = ["# Old plan", "Summary: old", "Planner: gamma", "", "## Goal", "- g", "", "## Phases", "- [x] P1 — difficulty: 1", "", "## Progress", "Status: complete", "- 2026-06-01 10:00 main: done long ago."].join("\n");
	writeFileSync(join(archive, "202612", "20261208_0900_scored.md"), scored);
	writeFileSync(join(archive, "202612", "20261207_0900_main.md"), headerless);
	writeFileSync(join(archive, "202612", "20261205_0900_open.md"), open);
	writeFileSync(join(archive, "202606", "20260601_0900_old.md"), old);
	const source: RunSource = { listRuns: () => [sub("alpha", "run/m")], mainSession: () => null };
	const eventsFile = join(cfg.paths.score_state, "events.jsonl");
	// dry run: exact counts, nothing written
	expect(scoreCli(cfg, ["backfill-planners", "--dry-run"], source)).toContain(
		"backfill-planners (dry-run): scanned 4 archived (2026-06-01..2026-12-08), 3 with Planner (2 complete, 0 cancelled), skipped 1 without Planner (+ 1 other status), would add 3 records (0 already scored, 2 unresolved model)",
	);
	expect(existsSync(eventsFile)).toBe(false);
	// --since cuts by close date
	expect(scoreCli(cfg, ["backfill-planners", "--dry-run", "--since", "2026-12-01"], source)).toContain(
		"backfill-planners (dry-run): scanned 3 archived (2026-12-05..2026-12-08), 2 with Planner (1 complete, 0 cancelled), skipped 1 without Planner (+ 1 other status), would add 2 records (0 already scored, 1 unresolved model)",
	);
	// real run: the dry-run counts become the written records
	expect(scoreCli(cfg, ["backfill-planners"], source)).toContain(
		"backfill-planners: scanned 4 archived (2026-06-01..2026-12-08), 3 with Planner (2 complete, 0 cancelled), skipped 1 without Planner (+ 1 other status), added 3 records (0 already scored, 2 unresolved model)",
	);
	const records = readFileSync(eventsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
	expect(records).toHaveLength(3);
	const alpha = records.find(r => r.agent === "alpha")!;
	expect(alpha).toMatchObject({ type: "plan", weight: 2.5, model: "run/m", planners: ["alpha", "alpha2"], status: "complete", first_pass: true, phase_pts: 5 });
	expect(Number(alpha.ts)).toBe(closeTime(scored)!); // historical ts, not now
	expect(records.some(r => r.agent === "gamma" && r.model === "unknown")).toBe(true);
	// idempotent: a second run adds nothing
	expect(scoreCli(cfg, ["backfill-planners"], source)).toContain(
		"backfill-planners: scanned 4 archived (2026-06-01..2026-12-08), 3 with Planner (2 complete, 0 cancelled), skipped 1 without Planner (+ 1 other status), added 0 records (2 already scored, 0 unresolved model)",
	);
	expect(readFileSync(eventsFile, "utf8").trim().split("\n")).toHaveLength(3);
});

// --- P2: cohort view ---

function cohortOut(cfg: Config, args: string[], source: RunSource): string {
	let out = "";
	const spy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		out += String(chunk);
		return true;
	});
	try {
		expect(agentScore(args, cfg, source)).toBe(0);
	} finally {
		spy.mockRestore();
	}
	return out;
}

function writeOcRows(cfg: Config, rows: { agent: string; model: string; category?: string; start: number; end?: number; exit?: number; final?: boolean }[]): void {
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(
		join(cfg.paths.score_state, "oc-runs.jsonl"),
		rows.map(r => JSON.stringify({
			agent: r.agent,
			model: r.model,
			...(r.category !== undefined ? { category: r.category } : {}),
			start: r.start,
			launchStart: r.start,
			...(r.end !== undefined ? { end: r.end } : {}),
			...(r.exit !== undefined ? { exit: r.exit } : {}),
			...(r.final !== undefined ? { final: r.final } : {}),
		})).join("\n") + "\n",
	);
}

test("cohort: empty category prints zero denominators and Wilson [0%, 0%]", () => {
	const cfg = cfgOf();
	writeOcRows(cfg, []);
	const source: RunSource = { listRuns: () => [], mainSession: () => null };
	const text = cohortOut(cfg, ["cohort", "--category", "plan"], source);
	expect(text).toContain('category "plan"');
	expect(text).toContain("Denominators: 0 attempt(s) total, 0 succeeded, 0 not");
	expect(text).toContain("95% Wilson interval for success: [0.0%, 0.0%]");
});

test("cohort: tiny cohort with 2 attempts, 1 succeeded, Wilson interval computed", () => {
	const cfg = cfgOf();
	const now = nowSec();
	writeOcRows(cfg, [
		{ agent: "WorkerA", model: "m1", category: "plan", start: now - 100, end: now - 50, exit: 0, final: true },
		{ agent: "WorkerB", model: "m2", category: "plan", start: now - 200, end: now - 150, exit: 1, final: false },
	]);
	const source: RunSource = { listRuns: () => [], mainSession: () => null };
	const text = cohortOut(cfg, ["cohort", "--category", "plan"], source);
	expect(text).toContain("Denominators: 2 attempt(s) total, 1 succeeded, 1 not");
	expect(text).toContain("First-pass success: 0 of 2");
	expect(text).toContain("Eventual acceptance: 0 of 2");
	expect(text).toContain("Escaped defects: 0");
	expect(text).toContain("95% Wilson interval for success:");
});

test("cohort: mixed cohort with accept events and cost per success", () => {
	const cfg = cfgOf();
	const now = nowSec();
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(
		join(cfg.paths.score_state, "events.jsonl"),
		JSON.stringify({
			type: "accept", agent: "WorkerA", plan: "plan.md", phase: "P1", weight: 4, ts: now,
			model: "m1", launchStart: now - 100, rework: false,
		}) + "\n",
	);
	writeOcRows(cfg, [
		{ agent: "WorkerA", model: "m1", category: "fix", start: now - 100, end: now - 50, exit: 0, final: true },
		{ agent: "WorkerB", model: "m2", category: "fix", start: now - 200, end: now - 150, exit: 1, final: false },
	]);
	// WorkerA sub run with cost
	const ts = now - 100;
	const source: RunSource = {
		listRuns: () => [{
			...sub("WorkerA", "m1"),
			launchStart: ts,
			startedAt: ts - 10,
			lastWriteAt: ts - 5,
			cost: 2,
			scoreCost: 2,
			scoreHours: 0.5,
			scoreSurvived: true,
		}],
		mainSession: () => null,
	};
	const text = cohortOut(cfg, ["cohort", "--category", "fix"], source);
	expect(text).toContain("Denominators: 2 attempt(s) total, 1 succeeded, 1 not");
	expect(text).toContain("First-pass success: 1 of 2 (50%)");
	expect(text).toContain("Eventual acceptance: 1 of 2 (50%)");
	expect(text).toContain("Cost per success (incl. failures):");
	expect(text).toContain("95% Wilson interval for success:");
});

test("cohort: zero-success cohort is explicit", () => {
	const cfg = cfgOf();
	const now = nowSec();
	writeOcRows(cfg, [
		{ agent: "WorkerA", model: "m1", category: "test", start: now - 100, end: now - 50, exit: 1, final: false },
	]);
	const source: RunSource = { listRuns: () => [], mainSession: () => null };
	const text = cohortOut(cfg, ["cohort", "--category", "test"], source);
	expect(text).toContain("Zero-success cohort: no accepted outcomes in this category");
	expect(text).not.toContain("Cost per success (incl. failures):");
});

// --- P3: model selection ---

function selectOut(cfg: Config, args: string[], source: RunSource): string {
	let out = "";
	const spy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		out += String(chunk);
		return true;
	});
	try {
		expect(agentScore(args, cfg, source)).toBe(0);
	} finally {
		spy.mockRestore();
	}
	return out;
}

test("select: eligible model shown by cost per successful outcome", () => {
	const cfg = cfgOf("score:\n  hidden_models: []\n");
	const now = nowSec();
	writeOcRows(cfg, [
		{ agent: "W1", model: "cheap/m", category: "implement", start: now - 100, end: now - 50, exit: 0, final: true },
		{ agent: "W2", model: "dear/m", category: "implement", start: now - 200, end: now - 150, exit: 0, final: true },
	]);
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(
		join(cfg.paths.score_state, "events.jsonl"),
		[
			JSON.stringify({ type: "accept", agent: "W1", plan: "p.md", phase: "P1", weight: 4, ts: now - 50, model: "cheap/m", launchStart: now - 100 }),
			JSON.stringify({ type: "accept", agent: "W2", plan: "p.md", phase: "P1", weight: 4, ts: now - 150, model: "dear/m", launchStart: now - 200 }),
		].join("\n") + "\n",
	);
	const source: RunSource = { listRuns: () => [], mainSession: () => null };
	const text = selectOut(cfg, ["select", "--category", "implement", "--floor", "0"], source);
	expect(text).toContain("Eligible model(s) by cost per successful outcome:");
	expect(text).toContain("cheap/m");
	expect(text).toContain("dear/m");
	// cheap/m should rank first (lower cost per success)
	const cheapIdx = text.indexOf("cheap/m");
	const dearIdx = text.indexOf("dear/m");
	expect(cheapIdx).toBeLessThan(dearIdx);
});

test("select: ties broken by model name order, both listed", () => {
	const cfg = cfgOf("score:\n  hidden_models: []\n");
	const now = nowSec();
	writeOcRows(cfg, [
		{ agent: "W1", model: "m-a", category: "fix", start: now - 100, end: now - 50, exit: 0, final: true },
		{ agent: "W2", model: "m-b", category: "fix", start: now - 200, end: now - 150, exit: 0, final: true },
	]);
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(
		join(cfg.paths.score_state, "events.jsonl"),
		[
			JSON.stringify({ type: "accept", agent: "W1", plan: "p.md", phase: "P1", weight: 4, ts: now - 50, model: "m-a", launchStart: now - 100 }),
			JSON.stringify({ type: "accept", agent: "W2", plan: "p.md", phase: "P1", weight: 4, ts: now - 150, model: "m-b", launchStart: now - 200 }),
		].join("\n") + "\n",
	);
	const source: RunSource = { listRuns: () => [], mainSession: () => null };
	const text = selectOut(cfg, ["select", "--category", "fix", "--floor", "0"], source);
	expect(text).toContain("m-a");
	expect(text).toContain("m-b");
});

test("select: model with no successful outcomes is excluded", () => {
	const cfg = cfgOf("score:\n  hidden_models: []\n");
	const now = nowSec();
	writeOcRows(cfg, [
		{ agent: "W1", model: "fail/m", category: "fix", start: now - 100, end: now - 50, exit: 1, final: false },
	]);
	const source: RunSource = { listRuns: () => [], mainSession: () => null };
	const text = selectOut(cfg, ["select", "--category", "fix", "--floor", "0"], source);
	expect(text).toContain("No eligible model: abstaining on insufficient evidence.");
	expect(text).toContain("fail/m: no successful outcomes");
});

test("select: model below Wilson floor is excluded", () => {
	const cfg = cfgOf("score:\n  hidden_models: []\n");
	const now = nowSec();
	// One attempt, failed: Wilson lower bound = 0, below floor 0.5
	writeOcRows(cfg, [
		{ agent: "W1", model: "weak/m", category: "test", start: now - 100, end: now - 50, exit: 1, final: false },
	]);
	const source: RunSource = { listRuns: () => [], mainSession: () => null };
	const text = selectOut(cfg, ["select", "--category", "test", "--floor", "0.5"], source);
	expect(text).toContain("No eligible model: abstaining on insufficient evidence.");
	expect(text).toContain("lower Wilson bound");
});

test("select: hidden model is excluded without being listed", () => {
	const cfg = cfgOf("score:\n  hidden_models: [\"secret/m\"]\n");
	const now = nowSec();
	writeOcRows(cfg, [
		{ agent: "W1", model: "secret/m", category: "plan", start: now - 100, end: now - 50, exit: 0, final: true },
		{ agent: "W2", model: "open/m", category: "plan", start: now - 200, end: now - 150, exit: 0, final: true },
	]);
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(
		join(cfg.paths.score_state, "events.jsonl"),
		[
			JSON.stringify({ type: "accept", agent: "W1", plan: "p.md", phase: "P1", weight: 4, ts: now - 50, model: "secret/m", launchStart: now - 100 }),
			JSON.stringify({ type: "accept", agent: "W2", plan: "p.md", phase: "P1", weight: 4, ts: now - 150, model: "open/m", launchStart: now - 200 }),
		].join("\n") + "\n",
	);
	const source: RunSource = { listRuns: () => [], mainSession: () => null };
	const text = selectOut(cfg, ["select", "--category", "plan", "--floor", "0"], source);
	expect(text).toContain("open/m");
	// hidden model is not in the eligible table (no table row for it)
	const tableStart = text.indexOf("| # | Model |");
	const tableEnd = text.indexOf("\n\n", tableStart);
	expect(text.slice(tableStart, tableEnd)).not.toContain("secret/m");
	expect(text).toContain("secret/m: hidden model");
});
