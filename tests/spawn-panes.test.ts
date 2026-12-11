// Unit tests for `src/core/spawn-panes.ts`: the sweep allow-list file and `sweepDoneSpawns` —
// fake list/stop seams, an isolated queue_state dir; never a live herdr daemon.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/core/config.ts";
import type { RunnerAgentInfo } from "../src/core/runner.ts";
import { readPlanReviews, recordReviewSpawn } from "../src/core/guards/review.ts";
import { readSweepPanes, recordSweepPane, SWEEP_ENDED_GRACE_MS, sweepDoneSpawns, sweepPanesFile, type SweepSeams } from "../src/core/spawn-panes.ts";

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

test("an empty list does nothing: no stops, no write, entries kept", async () => {
	const { cfg } = sandbox();
	recordSweepPane(cfg, "w1:p1", "helper", 1);
	const before = readFileSync(sweepPanesFile(cfg), "utf8");
	const stopped: string[] = [];
	const res = await sweepDoneSpawns(cfg, seams([], stopped));
	expect(res).toEqual({ closed: [], kept: [] });
	expect(stopped).toEqual([]);
	expect(readFileSync(sweepPanesFile(cfg), "utf8")).toBe(before);
	expect(readSweepPanes(cfg)).toEqual({ "w1:p1": { name: "helper", ts: 1 } });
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
