// Unit tests for `src/core/spawn-panes.ts`: the sweep allow-list file and `sweepDoneSpawns` —
// fake list/stop seams, an isolated queue_state dir; never a live herdr daemon.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/core/config.ts";
import type { RunnerAgentInfo } from "../src/core/runner.ts";
import { readPlanReviews, recordReviewSpawn } from "../src/core/guards/review.ts";
import { readSweepPanes, recordSweepPane, removeSweepPane, SWEEP_ENDED_GRACE_MS, sweepDoneSpawns, sweepPanesFile, type SweepSeams } from "../src/core/spawn-panes.ts";
import { appendRunRow } from "../src/core/oc-run.ts";
import { markRecoveryDispatched, readRecoveryReservations, reconcileRecovery, reserveRecovery, recoveryKey } from "../src/core/recovery.ts";

const TMP = mkdtempSync(join(tmpdir(), "ns-spawn-panes-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

/** A Config stub with only the path sweep code touches. */
function sandbox(): { cfg: Config; state: string } {
	const state = join(TMP, `case-${Math.random().toString(36).slice(2)}`);
	mkdirSync(state, { recursive: true });
	return { cfg: { paths: { queue_state: state, score_state: join(state, "score") } } as Config, state };
}

function agent(paneId: string, name: string, state: RunnerAgentInfo["state"]): RunnerAgentInfo {
	return { name, kind: "omp", paneId, state };
}

function seams(
	agents: RunnerAgentInfo[],
	stopped: string[],
	opts: { failStop?: string; listThrows?: boolean } = {},
): SweepSeams {
	return {
		list: async () => {
			if (opts.listThrows) throw new Error("herdr down");
			return agents;
		},
		stop: async (paneId) => {
			if (opts.failStop === paneId) throw new Error(`cannot close ${paneId}`);
			stopped.push(paneId);
		},
	};
}

test("recordSweepPane upserts under lock and drops a stale entry for a reused paneId", () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p1", "old-name", 100);
	recordSweepPane(cfg, "w2:p2", "other", 200);
	recordSweepPane(cfg, "w1:p1", "new-name", 300);
	expect(readSweepPanes(cfg)).toEqual({
		"w2:p2": { name: "other", ts: 200 },
		"w1:p1": { name: "new-name", ts: 300 },
	});
});

test("removeSweepPane deletes one entry under the same lock and leaves the rest", () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p1", "a", 100);
	recordSweepPane(cfg, "w2:p2", "b", 200);
	removeSweepPane(cfg, "w1:p1");
	expect(readSweepPanes(cfg)).toEqual({ "w2:p2": { name: "b", ts: 200 } });
	// an absent paneId is a no-op: the file keeps its other entries
	removeSweepPane(cfg, "w9:p9");
	expect(readSweepPanes(cfg)).toEqual({ "w2:p2": { name: "b", ts: 200 } });
});

test("a corrupt or malformed allow-list file reads as {}", () => {
	const { cfg, state } = sandbox();
	writeFileSync(sweepPanesFile(cfg), "{not json");
	expect(readSweepPanes(cfg)).toEqual({});
	writeFileSync(sweepPanesFile(cfg), JSON.stringify({ "w1:p1": { name: 5 }, "w2:p2": { name: "ok", ts: 1 } }));
	expect(readSweepPanes(cfg)).toEqual({ "w2:p2": { name: "ok", ts: 1 } });
	expect(join(state, "spawn-sweep-panes.json")).toBe(sweepPanesFile(cfg));
});

const T0 = 1_000;
const LATER = T0 + SWEEP_ENDED_GRACE_MS;

test("a done recorded pane closes only once it stayed done for the grace; unlisted panes never stopped", async () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p1", "helper", 1);
	const stopped: string[] = [];
	const list = [agent("w1:p1", "helper", "done"), agent("w9:p9", "other-main", "done")];
	expect(await sweepDoneSpawns(cfg, seams(list, stopped), T0)).toEqual({ closed: [], kept: ["w1:p1"] });
	expect(await sweepDoneSpawns(cfg, seams(list, stopped), LATER - 1)).toEqual({ closed: [], kept: ["w1:p1"] });
	expect(stopped).toEqual([]);
	expect(await sweepDoneSpawns(cfg, seams(list, stopped), LATER)).toEqual({ closed: ["w1:p1"], kept: [] });
	expect(stopped).toEqual(["w1:p1"]);
	expect(readSweepPanes(cfg)).toEqual({});
});

test("an idle recorded pane closes too after the grace (pick-up was confirmed at record time)", async () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p2", "helper", 1);
	const stopped: string[] = [];
	await sweepDoneSpawns(cfg, seams([agent("w1:p2", "helper", "idle")], stopped), T0);
	const res = await sweepDoneSpawns(cfg, seams([agent("w1:p2", "helper", "idle")], stopped), LATER);
	expect(res).toEqual({ closed: ["w1:p2"], kept: [] });
	expect(stopped).toEqual(["w1:p2"]);
	expect(readSweepPanes(cfg)).toEqual({});
});

test("a helper that reads done between its turns and then works again is never closed", async () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p3", "agy-helper", 1);
	const stopped: string[] = [];
	await sweepDoneSpawns(cfg, seams([agent("w1:p3", "agy-helper", "done")], stopped), T0);
	await sweepDoneSpawns(cfg, seams([agent("w1:p3", "agy-helper", "working")], stopped), T0 + 1);
	expect(readSweepPanes(cfg)).toEqual({ "w1:p3": { name: "agy-helper", ts: 1 } });
	const res = await sweepDoneSpawns(cfg, seams([agent("w1:p3", "agy-helper", "done")], stopped), LATER);
	expect(res).toEqual({ closed: [], kept: ["w1:p3"] });
	expect(stopped).toEqual([]);
});

test("working/blocked/unknown recorded panes are kept with their entries", async () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p3", "helper", 1);
	recordSweepPane(cfg, "w1:p4", "helper", 2);
	recordSweepPane(cfg, "w1:p5", "helper", 3);
	const stopped: string[] = [];
	const res = await sweepDoneSpawns(
		cfg,
		seams([agent("w1:p3", "helper", "working"), agent("w1:p4", "helper", "blocked"), agent("w1:p5", "helper", "unknown")], stopped),
	);
	expect(res).toEqual({ closed: [], kept: ["w1:p3", "w1:p4", "w1:p5"] });
	expect(stopped).toEqual([]);
	expect(Object.keys(readSweepPanes(cfg))).toEqual(["w1:p3", "w1:p4", "w1:p5"]);
});

test("a reused paneId (name mismatch) drops the stale entry and keeps the pane", async () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p1", "old-helper", 1);
	const stopped: string[] = [];
	const res = await sweepDoneSpawns(cfg, seams([agent("w1:p1", "new-helper", "done")], stopped));
	expect(res).toEqual({ closed: [], kept: [] });
	expect(stopped).toEqual([]);
	expect(readSweepPanes(cfg)).toEqual({});
});

test("an entry whose pane vanished from the list is pruned without a stop call", async () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p7", "helper", 1);
	const stopped: string[] = [];
	const res = await sweepDoneSpawns(cfg, seams([agent("w1:p8", "someone-else", "done")], stopped));
	expect(res).toEqual({ closed: [], kept: [] });
	expect(stopped).toEqual([]);
	expect(readSweepPanes(cfg)).toEqual({});
});

/** A plan whose staffing.json binds `names` to it; `progress` are its `## Progress` lines. */
function staffedPlan(cfg: Config, names: string[], progress: string[] = []): string {
	const plan = join(cfg.paths.queue_state, "plan.md");
	writeFileSync(plan, `# Plan\n\n## Progress\n${progress.map((l) => `${l}\n`).join("")}`);
	writeFileSync(join(cfg.paths.queue_state, "staffing.json"), JSON.stringify({ [plan]: { names, at: 1 } }));
	return plan;
}

const SPAWNED_0141 = new Date(2026, 11, 11, 1, 41, 30).getTime(); // a helper spawned at 01:41:30 local
const AT_0152 = new Date(2026, 11, 11, 1, 52).getTime();

test("a helper gone with no Progress entry since its spawn leaves one line on its plan, once", async () => {
	const { cfg } = sandbox();
	const plan = staffedPlan(cfg, ["h1"]);
	recordSweepPane(cfg, "w1:p1", "h1", SPAWNED_0141);
	const res = await sweepDoneSpawns(cfg, seams([], []), AT_0152);
	expect(res).toEqual({ closed: [], kept: [] });
	expect(readSweepPanes(cfg)).toEqual({});
	expect(readFileSync(plan, "utf8").trimEnd().split("\n").at(-1)).toBe(
		"- 2026-12-11 01:52 neurastream: helper h1 (pane w1:p1) gone with no Progress entry since 2026-12-11 01:41. Findings: none",
	);
	await sweepDoneSpawns(cfg, seams([], []), AT_0152 + 60_000);
	expect(readFileSync(plan, "utf8").match(/helper h1/g)).toHaveLength(1);
});

test("a Progress entry naming the helper since its spawn means nothing is added", async () => {
	const { cfg } = sandbox();
	const plan = staffedPlan(cfg, ["h1"], ["- 2026-12-11 01:45 h1: wrote the fix"]);
	const before = readFileSync(plan, "utf8");
	recordSweepPane(cfg, "w1:p1", "h1", SPAWNED_0141);
	await sweepDoneSpawns(cfg, seams([], []), AT_0152);
	expect(readFileSync(plan, "utf8")).toBe(before);
	expect(readSweepPanes(cfg)).toEqual({});
});

test("an entry stamped in the spawn's minute counts as since the spawn", async () => {
	const { cfg } = sandbox();
	const plan = staffedPlan(cfg, ["h1"], ["- 2026-12-11 01:41 h1: started"]);
	const before = readFileSync(plan, "utf8");
	recordSweepPane(cfg, "w1:p1", "h1", SPAWNED_0141);
	await sweepDoneSpawns(cfg, seams([], []), AT_0152);
	expect(readFileSync(plan, "utf8")).toBe(before);
});

test("an entry naming the helper from before its spawn does not count", async () => {
	const { cfg } = sandbox();
	const plan = staffedPlan(cfg, ["h1"], ["- 2026-12-11 01:40 h1: an earlier run"]);
	recordSweepPane(cfg, "w1:p1", "h1", SPAWNED_0141);
	await sweepDoneSpawns(cfg, seams([], []), AT_0152);
	expect(readFileSync(plan, "utf8").trimEnd().split("\n").at(-1)).toContain("helper h1 (pane w1:p1) gone");
});

test("the sweep leaves an audit's report byte-identical", async () => {
	const { cfg, state } = sandbox();
	const report = join(state, "20261224_1015_audit_report.md");
	const text = "# Audit\n\n## Phases\n- [ ] P1 quoted — verify: `true`\n\n## Progress\nStatus: open\n\n- quoted line\n";
	writeFileSync(report, text);
	writeFileSync(join(state, "staffing.json"), JSON.stringify({ [report]: { names: ["h1"], at: 1, roles: { h1: "audit" } } }));
	recordSweepPane(cfg, "w1:p1", "h1", SPAWNED_0141);
	await sweepDoneSpawns(cfg, seams([], []), AT_0152);
	expect(readFileSync(report, "utf8")).toBe(text);
});

test("a pane that was done and then closed says closed", async () => {
	const { cfg } = sandbox();
	const plan = staffedPlan(cfg, ["h1"]);
	recordSweepPane(cfg, "w1:p1", "h1", SPAWNED_0141);
	const stopped: string[] = [];
	const list = [agent("w1:p1", "h1", "done")];
	await sweepDoneSpawns(cfg, seams(list, stopped), AT_0152);
	await sweepDoneSpawns(cfg, seams(list, stopped), AT_0152 + SWEEP_ENDED_GRACE_MS);
	expect(stopped).toEqual(["w1:p1"]);
	expect(readFileSync(plan, "utf8").trimEnd().split("\n").at(-1)).toMatch(
		/^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} neurastream: helper h1 \(pane w1:p1\) closed with no Progress entry since 2026-12-11 01:41\. Findings: none$/,
	);
});

test("an empty list traces and prunes each recorded pane; an unstaffed name leaves no trace", async () => {
	const { cfg } = sandbox();
	const plan = staffedPlan(cfg, ["h1", "h2"]);
	recordSweepPane(cfg, "w1:p1", "h1", SPAWNED_0141);
	recordSweepPane(cfg, "w1:p2", "h2", SPAWNED_0141);
	recordSweepPane(cfg, "w1:p9", "ghost", SPAWNED_0141);
	const stopped: string[] = [];
	expect(await sweepDoneSpawns(cfg, seams([], stopped), AT_0152)).toEqual({ closed: [], kept: [] });
	expect(stopped).toEqual([]);
	expect(readSweepPanes(cfg)).toEqual({});
	const text = readFileSync(plan, "utf8");
	expect(text).toContain("helper h1 (pane w1:p1) gone");
	expect(text).toContain("helper h2 (pane w1:p2) gone");
	expect(text).not.toContain("ghost");
});

test("one failed stop keeps its pane and entry; the rest still close", async () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p1", "helper", 1);
	recordSweepPane(cfg, "w1:p2", "helper", 2);
	const stopped: string[] = [];
	const list = [agent("w1:p1", "helper", "done"), agent("w1:p2", "helper", "done")];
	await sweepDoneSpawns(cfg, seams(list, stopped), T0);
	const res = await sweepDoneSpawns(cfg, seams(list, stopped, { failStop: "w1:p1" }), LATER);
	expect(res).toEqual({ closed: ["w1:p2"], kept: ["w1:p1"] });
	expect(stopped).toEqual(["w1:p2"]);
	expect(readSweepPanes(cfg)).toEqual({ "w1:p1": { name: "helper", ts: 1, ended: T0 } });
});

test("a throwing list rejects and never stops or writes", async () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p1", "helper", 1);
	const stopped: string[] = [];
	expect(sweepDoneSpawns(cfg, seams([], stopped, { listThrows: true }))).rejects.toThrow("herdr down");
	expect(stopped).toEqual([]);
	expect(readSweepPanes(cfg)).toEqual({ "w1:p1": { name: "helper", ts: 1 } });
});

/** Plants one open oc-runs row with a known `start`, as a spawn would have written it. */
function plantRow(cfg: Config, runAgent: string, start: number): void {
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(
		join(cfg.paths.score_state, "oc-runs.jsonl"),
		`${JSON.stringify({ agent: runAgent, model: "m", plan: "", cwd: "/tmp", start })}\n`,
	);
}

function rowFor(cfg: Config, runAgent: string): Record<string, unknown> {
	return readFileSync(join(cfg.paths.score_state, "oc-runs.jsonl"), "utf8")
		.split("\n")
		.filter(l => l.trim())
		.map(l => JSON.parse(l) as Record<string, unknown>)
		.find(r => r.agent === runAgent)!;
}

test("a plain recorded pane the sweep closes ends its run row exit 0 final true", async () => {
	const { cfg } = sandbox();
	plantRow(cfg, "helper", 7);
	recordSweepPane(cfg, "w1:p2", "helper", 1, 7);
	const stopped: string[] = [];
	const list = [agent("w1:p2", "helper", "done")];
	await sweepDoneSpawns(cfg, seams(list, stopped), T0);
	expect(await sweepDoneSpawns(cfg, seams(list, stopped), LATER)).toEqual({ closed: ["w1:p2"], kept: [] });
	expect(stopped).toEqual(["w1:p2"]);
	expect(rowFor(cfg, "helper")).toMatchObject({ exit: 0, final: true });
});

test("a pane gone before ever being seen ended ends its run row exit 1 final false", async () => {
	const { cfg } = sandbox();
	plantRow(cfg, "helper", 8);
	recordSweepPane(cfg, "w1:p3", "helper", 1, 8);
	const stopped: string[] = [];
	expect(await sweepDoneSpawns(cfg, seams([agent("w1:p9", "someone-else", "done")], stopped))).toEqual({ closed: [], kept: [] });
	expect(stopped).toEqual([]);
	expect(rowFor(cfg, "helper")).toMatchObject({ exit: 1, final: false });
	expect(typeof rowFor(cfg, "helper").end).toBe("number");
});

test("an entry without run ends nothing: oc-runs stays byte-identical", async () => {
	const { cfg } = sandbox();
	plantRow(cfg, "helper", 9);
	const file = join(cfg.paths.score_state, "oc-runs.jsonl");
	const before = readFileSync(file, "utf8");
	recordSweepPane(cfg, "w1:p4", "helper", 1); // pre-ledger entry
	const stopped: string[] = [];
	const list = [agent("w1:p4", "helper", "done")];
	await sweepDoneSpawns(cfg, seams(list, stopped), T0);
	await sweepDoneSpawns(cfg, seams(list, stopped), LATER);
	expect(stopped).toEqual(["w1:p4"]);
	expect(readFileSync(file, "utf8")).toBe(before);
});

test("a pane that goes back to working keeps its run field", async () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p5", "helper", 1, 10);
	const stopped: string[] = [];
	await sweepDoneSpawns(cfg, seams([agent("w1:p5", "helper", "done")], stopped), T0);
	await sweepDoneSpawns(cfg, seams([agent("w1:p5", "helper", "working")], stopped), T0 + 1);
	expect(stopped).toEqual([]);
	expect(readSweepPanes(cfg)).toEqual({ "w1:p5": { name: "helper", ts: 1, run: 10 } });
});

test("a review spawn whose turn ends during the sweep records a PASS it finds as FAIL: no edit hook", async () => {
	const { cfg, state } = sandbox();
	const plan = join(state, "plan.md");
	const before = "# Plan\n\n## Progress\nStatus: open\n";
	writeFileSync(plan, before);
	recordReviewSpawn("rev1", plan, cfg.paths);
	writeFileSync(join(state, "staffing.json"), JSON.stringify({ [plan]: { names: ["rev1"], at: 1, roles: { rev1: "review" } } }));
	const passEntry = "\n- PLAN REVIEW: PASS — redundant: none — inefficient: none — insecure: none — MRs: none\n  Findings: none\n";
	writeFileSync(plan, before + passEntry);
	recordSweepPane(cfg, "w1:p5", "rev1", T0);
	const stopped: string[] = [];
	const list = [agent("w1:p5", "rev1", "done")];
	await sweepDoneSpawns(cfg, seams(list, stopped), T0);
	expect(stopped).toEqual([]);
	expect(readPlanReviews(cfg.paths)[plan]).toMatchObject({ verdict: "FAIL", by: "rev1", finding: `PASS reached ${plan} with no edit hook; re-review` });
	const reviewsFile = join(state, "plan-reviews.json");
	const reviewsBeforeSecondSweep = readFileSync(reviewsFile, "utf8");
	await sweepDoneSpawns(cfg, seams(list, stopped), LATER);
	expect(stopped).toEqual(["w1:p5"]);
	expect(readFileSync(reviewsFile, "utf8")).toBe(reviewsBeforeSecondSweep);
});

test("a review spawn whose pane vanishes traces wrote no verdict with plan path and blocked rule; a still-listed ended pane keeps closed trace", async () => {
	const { cfg, state } = sandbox();
	cfg.paths.plan_guard_log = join(state, "plan-guard.log");
	const plan = join(state, "plan.md");
	const before = "# Plan\n\n## Progress\nStatus: open\n";
	writeFileSync(plan, before);
	recordReviewSpawn("rev-gone", plan, cfg.paths);
	recordReviewSpawn("rev-listed", plan, cfg.paths);
	writeFileSync(join(state, "staffing.json"), JSON.stringify({ [plan]: { names: ["rev-gone", "rev-listed"], at: 1, roles: { "rev-gone": "review", "rev-listed": "review" } } }));
	writeFileSync(cfg.paths.plan_guard_log, `2026-12-14T16:13:56.000Z [main] BLOCK sub:rev-gone tool=edit ${plan} rule=sub.rule\n`);
	recordSweepPane(cfg, "w1:p6", "rev-gone", SPAWNED_0141);
	recordSweepPane(cfg, "w1:p7", "rev-listed", SPAWNED_0141);
	const stopped: string[] = [];
	const list = [agent("w1:p7", "rev-listed", "done")];

	await sweepDoneSpawns(cfg, seams(list, stopped), AT_0152);
	const afterGone = readFileSync(plan, "utf8");
	expect(afterGone).toContain("wrote no verdict");
	expect(afterGone).toContain(plan);
	expect(afterGone).toContain("sub.rule");
	expect(readSweepPanes(cfg)["w1:p6"]).toBeUndefined();

	// Still-listed ended pane keeps today's closed trace (agent_end delivers the review note)
	await sweepDoneSpawns(cfg, seams(list, stopped), AT_0152 + SWEEP_ENDED_GRACE_MS);
	expect(stopped).toEqual(["w1:p7"]);
	const afterClosed = readFileSync(plan, "utf8");
	const closedLine = afterClosed.split("\n").find((l) => l.includes("rev-listed"));
	expect(closedLine).toContain("closed with no Progress entry");
	expect(closedLine).not.toContain("wrote no verdict");
});

function recoverySandbox(enabled: boolean) {
	const s = sandbox();
	Object.assign(s.cfg, { spawn: { recovery_enabled: enabled } });
	return s;
}
const RES = { agent: "impl", rootRun: 100, plan: "/tmp/plan.md", phase: "P1", claimMain: "main-a", revision: "abc123", remainingCalls: 40, remainingMs: 600000, now: 1000 };
test("recovery reserve: disabled refuses, unknown budget refuses", () => {
	const off = recoverySandbox(false);
	expect(reserveRecovery(off.cfg, RES).ok).toBe(false);
	const on = recoverySandbox(true);
	expect(reserveRecovery(on.cfg, { ...RES, remainingCalls: null }).ok).toBe(false);
	expect(reserveRecovery(on.cfg, { ...RES, remainingMs: null }).ok).toBe(false);
	expect(reserveRecovery(on.cfg, { ...RES, remainingCalls: 0 }).ok).toBe(false);
	expect(reserveRecovery(on.cfg, { ...RES, revision: "" }).ok).toBe(false);
});
test("recovery reserve: binds root plan phase claim revision, one attempt charged", () => {
	const { cfg } = recoverySandbox(true);
	const r = reserveRecovery(cfg, RES);
	expect(r.ok).toBe(true);
	if (r.ok) {
		expect(r.reservation).toMatchObject({ key: "impl@100", rootRun: 100, plan: "/tmp/plan.md", phase: "P1", claimMain: "main-a", revision: "abc123", remainingCalls: 40, remainingMs: 600000, attempts: 1, state: "reserved" });
	}
});
test("recovery reserve: two Mains racing, second refused; duplicate wake same Main not recharged", () => {
	const { cfg } = recoverySandbox(true);
	expect(reserveRecovery(cfg, RES).ok).toBe(true);
	const rival = reserveRecovery(cfg, { ...RES, claimMain: "main-b" });
	expect(rival.ok).toBe(false);
	const dup = reserveRecovery(cfg, RES);
	expect(dup.ok).toBe(true);
	if (dup.ok) {
		expect(dup.duplicate).toBe(true);
		expect(dup.reservation.attempts).toBe(1);
	}
	expect(readRecoveryReservations(cfg)[recoveryKey("impl", 100)]?.attempts).toBe(1);
});
test("recovery: failed launch spends allowance, dispatched cannot reserve again", () => {
	const { cfg } = recoverySandbox(true);
	expect(reserveRecovery(cfg, RES).ok).toBe(true);
	expect(markRecoveryDispatched(cfg, recoveryKey("impl", 100), 200, "impl2", 1001)).toBe(true);
	expect(reserveRecovery(cfg, RES).ok).toBe(false);
});
test("recovery reconcile: interruption before dispatch is ambiguous and not re-reservable", () => {
	const { cfg } = recoverySandbox(true);
	expect(reserveRecovery(cfg, RES).ok).toBe(true);
	const rec = reconcileRecovery(cfg, 2000);
	expect(rec.ambiguous).toEqual(["impl@100"]);
	expect(readRecoveryReservations(cfg)["impl@100"]?.state).toBe("ambiguous");
	expect(reserveRecovery(cfg, RES).ok).toBe(false);
});
test("recovery reconcile: interruption after dispatch binds from run row lineage", () => {
	const { cfg } = recoverySandbox(true);
	expect(reserveRecovery(cfg, RES).ok).toBe(true);
	appendRunRow(cfg, { agent: "impl2", model: "m", plan: "/tmp/plan.md", cwd: "/tmp", start: 200, recoveryRoot: 100, attempt: 1 });
	const rec = reconcileRecovery(cfg, 2000);
	expect(rec.dispatched).toEqual(["impl@100"]);
	const bound = readRecoveryReservations(cfg)["impl@100"];
	expect(bound?.state).toBe("dispatched");
	expect(bound?.replacementRun).toBe(200);
	expect(bound?.replacementName).toBe("impl2");
});
