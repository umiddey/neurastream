import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run, RunSource } from "../src/core/adapter.ts";
import { buildEpisodes, prepareReplayRecovery, replayRecovery } from "../src/core/episodes.ts";
import type { RecoveryReservation } from "../src/core/recovery.ts";
import { attributeCosts } from "../src/core/results.ts";
import { labelEpisodes } from "../src/core/labels.ts";
import { runLabels } from "../src/cli/labels.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function run(id: string, status: Run["status"] = "done"): Run {
	return { id, kind: "sub", model: "test-model", calls: 1, tokens: 2, cacheRead: 0, cost: 0, inputTokens: 1, prefillTokens: 1, status, statusDetail: status === "died" ? "DIED" : "done", startedAt: 100, lastWriteAt: 200, endedAt: 200, messages: [], scoreModel: "", scoreCost: 0, scoreHours: 0, scoreRunning: false, scoreSurvived: status === "done", scoreEnd: "done" };
}

function source(...rows: Run[]): RunSource {
	return { listRuns: since => rows.filter(row => (row.startedAt ?? 0) >= since), mainSession: () => null };
}

test("overnight recovery uses exact cohorts, dated acceptance and as-of boundaries, never exit/final", () => {
	const plan = "/product/docs/plans/20261213_0405_work.md";
	const root = { ...run("root", "died"), launchStart: 10, plan, phase: "P1" };
	const replacement = { ...run("reuse"), launchStart: 100, plan, phase: "P1", lastWriteAt: 250, endedAt: 250 };
	const reused = { ...replacement, launchStart: 20 };
	const reservation: RecoveryReservation = { key: "root@10", agent: "root", rootRun: 10, plan, phase: "P1", claimMain: "main", revision: "abc",
		remainingCalls: 10, remainingMs: 1000, attempts: 1, state: "dispatched", replacementName: "reuse", replacementRun: 100, createdAt: 50, updatedAt: 100 };
	const rows = [{ agent: "root", start: 10, plan, phase: "P1" },
		{ agent: "reuse", start: 100, plan, phase: "P1", recoveryRoot: 10, end: 250, exit: 0, final: true }];
	const accept = { type: "accept", agent: "reuse", launchStart: 100, plan, phase: "P1", ts: 300, commits: ["abc"] };
	const initialFailure = { type: "failure", agent: "root", launchStart: 10, plan, phase: "P1", ts: 50 };
	const prep = prepareReplayRecovery([root, replacement, reused], [initialFailure, accept, { ...accept }], [reservation], rows);
	expect(replayRecovery(prep, { from: 0, to: 200 })).toMatchObject({ cohort: 1, pending: 1, accepted: 0, rate: null });
	expect(replayRecovery(prep, { from: 0, to: 300 })).toMatchObject({ cohort: 1, unknown: 1, accepted: 0 });
	expect(replayRecovery(prep, { from: 0, to: 400 })).toMatchObject({ cohort: 1, accepted: 1, failed: 0, rate: 1 });
	expect(replayRecovery(prep, { from: 200, to: 400 }).cohort).toBe(0);
	for (const events of [[], [{ ...accept, commits: [] }], [{ ...accept, launchStart: 20 }], [{ ...accept, plan: "/other/docs/plans/20261213_0405_work.md" }]]) {
		expect(replayRecovery(prepareReplayRecovery([root, replacement, reused], events, [reservation], rows), { from: 0, to: 400 }).accepted).toBe(0);
	}
	expect(replayRecovery(prepareReplayRecovery([root, replacement], [{ ...accept, type: "validate", commits: [] }], [reservation], rows), { from: 0, to: 400 }).accepted).toBe(1);
	expect(replayRecovery(prepareReplayRecovery([root, replacement], [], [reservation], [{ ...rows[1], exit: 1 }]), { from: 0, to: 400 })).toMatchObject({ failed: 1, rate: 0 });
	const exhausted = { ...reservation, state: "exhausted" as const, updatedAt: 350 };
	expect(replayRecovery(prepareReplayRecovery([root, replacement], [], [exhausted], rows), { from: 0, to: 400 }).unknown).toBe(1);
	expect(replayRecovery(prepareReplayRecovery([root, replacement], [{ type: "exhausted", agent: "root", launchStart: 10, plan, phase: "P1", ts: 350 }], [exhausted], rows), { from: 0, to: 400 }).failed).toBe(1);
});

test("recovery timestamps alone cannot join two roots, nor multiply a duplicate launch", () => {
	const plan = "/product/docs/plans/a.md";
	const rows = [{ agent: "a", start: 10, plan }, { agent: "b", start: 10, plan },
		{ agent: "replacement", start: 20, recoveryRoot: 10, plan }];
	const prep = prepareReplayRecovery([], [], [], rows);
	expect(replayRecovery(prep, { from: 0, to: 100 })).toMatchObject({ cohort: 1, unknown: 1, rate: null });
	const exact = prepareReplayRecovery([], [], [], [rows[0]!, rows[2]!, rows[2]!]);
	expect(replayRecovery(exact, { from: 0, to: 100 }).cohort).toBe(1);
});

test("episode builder requests only subs but keeps all-history ambiguity evidence", () => {
	const calls: unknown[][] = [];
	const rows = [run("reuse"), { ...run("reuse"), startedAt: 1 }, { ...run("main"), kind: "main" as const }];
	const src: RunSource = {
		listRuns: (since, options) => { calls.push([since, options]); return rows; },
		mainSession: () => null,
	};
	expect(buildEpisodes(src, [{ type: "accept", agent: "reuse", ts: 150 }], [], 50)).toEqual([]);
	expect(calls).toEqual([[0, { subOnly: true }]]);
});
test("the builder full-builds only its window and keeps pre-window evidence candidates", () => {
	const calls: unknown[][] = [];
	const older = { ...run("reuse"), startedAt: 1, lastWriteAt: 10 };
	const fresh = run("reuse");
	const src: RunSource = {
		listRuns: (since, options) => { calls.push(["listRuns", since, options]); return [fresh]; },
		listRunEvidence: (since, options) => { calls.push(["listRunEvidence", since, options]); return [older]; },
		mainSession: () => null,
	};
	const events = [{ type: "accept", agent: "reuse", ts: 150 }];
	// Windowed full builds plus the pre-window stub must equal the unfiltered build: the reused
	// name stays two match candidates, so the event stays rejected as ambiguous and the surviving
	// episode keeps its @legacy id.
	const windowed = buildEpisodes(src, events, [], 50, true);
	const unfiltered = buildEpisodes([older, fresh], events, [], 50, true);
	expect(windowed).toEqual(unfiltered);
	expect(windowed.map(e => e.id)).toEqual([`reuse::@legacy-${fresh.startedAt}`]);
	expect(calls).toEqual([["listRunEvidence", 50, { subOnly: true }], ["listRuns", 50, { subOnly: true }]]);
});

test("joins accept events with run data and the matching spawn brief", () => {
	const result = buildEpisodes(source(run("AgentA")), [{ type: "accept", agent: "AgentA", plan: "plan.md", phase: "P1", repo: "/repo", commits: ["abc"], ts: 150, rework: false }], [{ agent: "AgentA", brief: "build feature", ts: 90 }], 0);
	expect(result).toEqual([{ id: "AgentA:plan.md:P1", agent: "AgentA", model: "test-model", plan: "plan.md", phase: "P1", repo: "/repo", commits: ["abc"], runId: "AgentA", briefRef: "90:AgentA", acceptedAt: 150, rework: false }]);
});

test("retries retain their own costs, outcomes, review and fix evidence despite clock differences and duplicate events", () => {
	const plan = "/product/docs/plans/20261213_0302_feature.md";
	const failed = { ...run("reuse", "died"), launchStart: 80, startedAt: 103, plan, phase: "P2", role: "implementer", cost: 2 };
	const accepted = { ...run("reuse"), launchStart: 180, startedAt: 197, lastWriteAt: 290, plan, phase: "P2", role: "reviewer", cost: 3 };
	const event = { type: "accept", agent: "reuse", runId: "reuse", launchStart: 180, plan, phase: "P2", ts: 350, commits: ["abc"], reviewedCommit: "abc", fixes: ["/product/docs/plans/fix.md"] };
	const events = [event, { ...event }, { type: "penalty", agent: "reuse", launchStart: 80, plan, phase: "P2", ts: 160 }];
	const rows = [failed, accepted, { ...accepted, lastWriteAt: 291 }];
	const episodes = buildEpisodes(rows, events, [
		{ agent: "reuse", launchStart: 80, brief: "first", ts: 79 },
		{ agent: "reuse", launchStart: 180, brief: "retry", ts: 179 },
	], 0);
	expect(episodes).toHaveLength(2);
	const first = episodes.find(e => e.launchStart === 80)!;
	const retry = episodes.find(e => e.launchStart === 180)!;
	expect(first.acceptedAt).toBeNull();
	expect(first.commits).toEqual([]);
	expect(first.role).toBe("implementer");
	expect(retry).toMatchObject({ acceptedAt: 350, commits: ["abc"], role: "reviewer", reviewedCommit: "abc", fixes: ["/product/docs/plans/fix.md"], briefRef: "179:reuse" });
	expect(first.id).not.toBe(retry.id);
	const labels = labelEpisodes(episodes, events, rows, 400);
	expect(labels.find(label => label.episode === first.id)?.label).toBe("bad");
	expect(labels.find(label => label.episode === retry.id)?.label).toBe("good");
	const att = attributeCosts(rows, ["/product/20261213_0302_feature"], 0, 400, events);
	expect(att.byPlan.get("/product/20261213_0302_feature")).toBe(5);
	expect(att.overhead).toBe(0);
});

test("explicit plan evidence keeps unrelated repositories with the same stem separate", () => {
	const first = { ...run("a"), launchStart: 80, plan: "/one/docs/plans/feature.md", cost: 2 };
	const second = { ...run("b"), launchStart: 180, plan: "/two/docs/plans/archive/202612/feature.md", cost: 7 };
	const att = attributeCosts([first, second], ["/one/feature", "/two/feature"], 0, 400);
	expect([...att.byPlan.entries()].toSorted()).toEqual([["/one/feature", 2], ["/two/feature", 7]]);
});

test("ambiguous legacy outcomes and briefs cannot transfer acceptance between reused names", () => {
	const rows = [{ ...run("old", "died"), startedAt: 100 }, { ...run("old"), startedAt: 200 }];
	const events = [{ type: "accept", agent: "old", plan: "/repo/docs/plans/a.md", phase: "P1", ts: 300, commits: ["abc"] }];
	const episodes = buildEpisodes(rows, events, [{ agent: "old", brief: "uncertain", ts: 90 }], 0, true);
	expect(episodes).toHaveLength(2);
	expect(episodes.every(e => e.acceptedAt === null && e.commits.length === 0 && e.briefRef === null)).toBe(true);
	expect(new Set(episodes.map(e => e.id)).size).toBe(2);
	expect(buildEpisodes(source(...rows), events, [], 150).every(e => e.acceptedAt === null)).toBe(true);
});

test("plan and phase evidence must agree even when the launch pair matches", () => {
	const row = { ...run("same"), launchStart: 80, plan: "/one/docs/plans/p.md", phase: "P2" };
	const events = [
		{ type: "accept", agent: "same", launchStart: 80, plan: "/other/docs/plans/p.md", phase: "P2" },
		{ type: "accept", agent: "same", launchStart: 80, plan: row.plan, phase: "P1" },
		{ type: "accept", agent: "same", launchStart: 100, plan: row.plan, phase: "P2" },
	];
	expect(buildEpisodes([row], events, [], 0)).toEqual([]);
	const legacy = buildEpisodes([row], [{ type: "accept", agent: "same", plan: row.plan, phase: "P2", ts: 300 }], [], 0);
	expect(legacy[0]?.acceptedAt).toBe(300);
});

test("DIED runs without accept become commitless episodes", () => {
	const result = buildEpisodes(source(run("AgentDead", "died")), [], [], 0);
	expect(result).toHaveLength(1);
	expect(result[0]?.commits).toEqual([]);
	expect(result[0]?.acceptedAt).toBeNull();
});

test("over-budget runs without accept become commitless episodes", () => {
	const overBudget = { ...run("AgentOver"), statusDetail: "RUNNING OVER-BUDGET(101>100 calls)" };
	const result = buildEpisodes(source(overBudget), [], [], 0);
	expect(result).toHaveLength(1);
	expect(result[0]?.commits).toEqual([]);
});

test("since cutoff excludes older runs", () => {
	const result = buildEpisodes(source(run("AgentOld")), [{ type: "accept", agent: "AgentOld", ts: 50 }], [], 101);
	expect(result).toEqual([]);
});

test("labels episodes --json emits the expected output shape", () => {
	const home = mkdtempSync(join(tmpdir(), "ns-episodes-"));
	dirs.push(home);
	mkdirSync(join(home, ".config/neurastream"), { recursive: true });
	writeFileSync(join(home, ".config/neurastream/config.yml"), `paths:\n  home: "${home}"\n`);
	const previousLog = console.log;
	const lines: string[] = [];
	try {
		console.log = (line?: unknown) => lines.push(String(line ?? ""));
		const status = runLabels(["episodes", "--since", "30d", "--json"], { home });
		expect(status).toBe(0);
		expect(JSON.parse(lines[0] ?? "null")).toEqual([]);
	} finally {
		console.log = previousLog;
	}
});
