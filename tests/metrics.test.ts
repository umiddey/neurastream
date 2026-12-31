import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Run, RunSource, TraceEvent } from "../src/core/adapter.ts";
import { loadConfig } from "../src/core/config.ts";
import { ompRunSource, SPAWN_NAME_ENTRY } from "../src/adapters/omp/sessions.ts";
import {
	appendMetric,
	inWindow,
	loadInputs,
	m1,
	m2,
	m3,
	m4,
	m5,
	parseBlocks,
	readMetricEvents,
	spendEconomics,
	spendLines,
	windows,
	replayRequest,
	replaySpans,
	replayPartition,
	replayMeasurements,
	measuredAttention,
	prepareReplayAttention,
	replayAttention,
	replayAlerts,
	replayComparison,
	type Inputs,
} from "../src/core/metrics.ts";
import { featuresCmd, recordCharge, recordCi, recordFalseAlarm, recordRule, releasesCmd, reportCmd } from "../src/cli/metrics.ts";
import { buildReport, m6 } from "../src/core/report.ts";
import { activityWindow, prepareActivity, prepareLedger } from "../src/core/results.ts";
import type { IncidentView } from "../src/core/incidents.ts";
import { buildHandoff, noteRequest } from "../src/core/rollover.ts";
import { metricsDueLine } from "../src/core/main-start.ts";
import { efficiencyRules } from "../src/core/trace-efficiency.ts";
import { queueDependencies } from "../src/core/queue/lib.ts";
import { prepareReplayResults, replayResults, type PlanNode } from "../src/core/results.ts";
import * as resultsModule from "../src/core/results.ts";
import { prepareReplayRecovery, replayRecovery } from "../src/core/episodes.ts";

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "metrics-"))); // macOS: /var is a link to /private/var
// Inherited QUEUE_* paths are the bunfig preload's job now (plan 20261031_0911 P3).
afterAll(() => {
	rmSync(TMP, { recursive: true, force: true });
});

const DAY = 86400;
const NOW = 1_000_000_000;
const DAYS = 7;
const cur = windows(NOW, DAYS).cur;

function run(over: Partial<Run> & Pick<Run, "id" | "kind" | "lastWriteAt">): Run {
	return { calls: 0, cost: 0, status: "done", messages: [], ...over } as Run;
}

function iso(ts: number): string {
	return new Date(ts * 1000).toISOString();
}

test("explicit windows use elapsed seconds across midnight and both DST transitions", () => {
	for (const [from, to, seconds] of [
		["2026-12-15T23:00:00Z", "2026-12-16T01:00:00Z", 7200],
		["2026-03-08T01:00:00-05:00", "2026-03-08T04:00:00-04:00", 7200],
		["2026-11-01T00:00:00-04:00", "2026-11-01T03:00:00-05:00", 14400],
	] as const) {
		const w = replayRequest(["--from", from, "--to", to]).windows[0]!;
		expect(w.to - w.from).toBe(seconds);
		expect(replayPartition(w, []).unknown).toBe(seconds);
	}
});

test("invalid replay requests exit 2 before evidence reads or notes writes", () => {
	const cfg = cfgWith(join(TMP, "invalid-replay"), "");
	let listings = 0;
	const source = { listRuns: () => { listings++; return []; }, mainSession: () => null };
	const base = ["--from", "2026-12-15T20:00:00Z", "--to", "2026-12-16T00:00:00Z"];
	const errors = [
		["--json"], ["--from"], ["--to", base[3]!], ["--from", "", "--to", base[3]!],
		["--from", "2026-02-30T00:00:00Z", "--to", base[3]!],
		["--from", "2026-12-15T20:00:00", "--to", base[3]!],
		["--from", "2026-12-15T20:00:00+24:00", "--to", base[3]!],
		["--from", base[3]!, "--to", base[1]!],
		["--from", base[1]!, "--to", base[1]!],
		[...base, "--days", "1"], [...base, "--compare", base[1]!],
		[...base, "--compare", `${base[1]},${base[3]}`],
		[...base, "--compare", "2026-12-14T20:00:00Z,2026-12-14T21:00:00Z"],
		[...base, "--from", base[1]!], [...base, "--json", "--json"],
		["--from", "Infinity", "--to", base[3]!],
	];
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	try { for (const args of errors) expect(reportCmd(cfg, source, args, NOW)).toBe(2); }
	finally { stderr.mockRestore(); }
	expect(listings).toBe(0);
	expect(() => readFileSync(join(cfg.paths.notes, "metrics.md"))).toThrow();
});

function timedPair(id: string, from: number | null, to: number | null, tool = "edit", args = {}): TraceEvent[] {
	return [
		{ kind: "toolCall", runId: id, callId: id, ts: from, tool, args },
		{ kind: "toolResult", runId: id, callId: id, ts: to, isError: false },
	];
}

test("replay partition clips evidence and unions concurrency by precedence without inventing silence", () => {
	const cfg = cfgWith(join(TMP, "partition"), "");
	const rules = efficiencyRules(cfg);
	const traces = [...timedPair("a", -20, 40), ...timedPair("b", 20, 60), ...timedPair("untimed", null, 90), ...timedPair("reverse", 90, 80),
		...timedPair("poll", 60, 100, rules.shell_tools[0], { command: "sleep 10" })];
	const stall = { ...incident("stall", 30, null), kind: "worker-stall", fingerprint: "watch:worker-stall:worker@1", lastSeen: 70, count: 5 };
	const spans = replaySpans(traces, [{ type: "limit", since: 50_000, back_at: 80_000 }, { type: "limit", since: 80_000, minutes: 0.1 }], [stall], rules);
	const seconds = replayPartition({ from: 0, to: 100 }, spans);
	expect(seconds).toEqual({ activity: 60, stall: 10, wait: 16, idle: 0, unknown: 14 });
	expect(Object.values(seconds).reduce((a, b) => a + b, 0)).toBe(100);
	expect(replayPartition({ from: 0, to: 100 }, replaySpans([], [], [], rules, [
		{ from: 86, to: 95, dependencies: queueDependencies([]) },
	]))).toEqual({ activity: 0, stall: 0, wait: 0, idle: 9, unknown: 91 });
	expect(replayPartition({ from: 90, to: 100 }, spans).unknown).toBe(10);
});

test("measured attention deduplicates and unions intervention plus morning review, with explicit null denominators", () => {
	const w = { from: NOW, to: NOW + 14400 }, parent = { from: iso(w.from), to: iso(w.to), interventionsComplete: true, reviewComplete: true };
	const intervention = { from: iso(NOW + 100), to: iso(NOW + 400), kind: "intervention", source: "timer-1" };
	const review = { from: iso(w.to), to: iso(w.to + 600), kind: "morning-review", source: "review" };
	const measurement = replayMeasurements([{ ...parent, intervals: [intervention, intervention, review] }], [w]).get(JSON.stringify(w));
	expect(measuredAttention(measurement, 1)).toMatchObject({ interventions: 1, interventionSeconds: 300, reviewSeconds: 600, recordedSeconds: 900, hours: 0.25, closuresPerOwnerHour: 4 });
	const overlap = replayMeasurements([{ ...parent, intervals: [intervention, { ...intervention, from: iso(NOW + 200), to: iso(NOW + 500) }] }], [w]).get(JSON.stringify(w));
	expect(measuredAttention(overlap, 1)).toMatchObject({ interventions: 1, interventionSeconds: 400 });
	const morningOnly = replayMeasurements([{ ...parent, intervals: [review] }], [w]).get(JSON.stringify(w));
	expect(measuredAttention(morningOnly, 1)).toMatchObject({ interventions: 0, hours: 1 / 6, closuresPerOwnerHour: 6 });
	const empty = replayMeasurements([{ ...parent, intervals: [] }], [w]).get(JSON.stringify(w));
	expect(measuredAttention(empty, 0)).toMatchObject({ interventions: 0, hours: null, closuresPerOwnerHour: null, reason: "zero measured owner hours" });
	expect(measuredAttention(undefined, 1)).toMatchObject({ interventions: null, hours: null, closuresPerOwnerHour: null });
	expect(measuredAttention({ ...measurement!, reviewComplete: false }, 1).hours).toBeNull();
	for (const intervals of [
		[{ ...intervention, from: iso(w.from - 1) }], [{ ...intervention, to: iso(w.to + 1) }],
		[{ ...review, from: iso(w.to - 1) }], [{ ...intervention, to: intervention.from }],
		[{ ...intervention, source: "" }], [{ ...intervention, kind: "guess" }],
		[{ ...intervention, from: "2026-02-30T00:00:00Z" }],
	]) expect(() => replayMeasurements([{ ...parent, intervals }], [w])).toThrow();
	expect(() => replayMeasurements([{ ...parent, intervals: [] }, { ...parent, intervals: [] }], [w])).toThrow();
	expect(() => replayMeasurements([{ ...parent, intervals: [] }], [])).toThrow();
	const other = { from: w.from + 14400, to: w.to + 14400 };
	expect(() => replayMeasurements([{ ...parent, intervals: [review] },
		{ from: iso(other.from), to: iso(other.to), intervals: [{ ...review, from: iso(other.to), to: iso(other.to + 600) }] }], [w, other])).toThrow();
});

test("timestamped attention filters boundaries and machine rollover, deduplicates cache mirrors and exposes unknown coverage", () => {
	const messages = [
		{ role: "user", cost: 0, ts: NOW, text: "wrong fix" },
		{ role: "user", cost: 0, ts: NOW + 1, text: noteRequest("/tmp/metrics/note.md") },
		{ role: "assistant", cost: 0, ts: NOW + 2, text: "Proceed?" },
		{ role: "user", cost: 0, ts: NOW + 10, text: "outside" },
		{ role: "user", cost: 0, ts: null, text: "undated" },
	];
	const main = run({ id: "main", kind: "main", lastWriteAt: NOW + 100, messages });
	const prep = prepareReplayAttention([main, main], [{ at: NOW, text: "wrong fix" }], [{ at: NOW + 2, answer: "Proceed?" }]);
	expect(replayAttention(prep, { from: NOW, to: NOW + 10 }, [/wrong/])).toMatchObject({ users: 1, corrections: 1, questions: 1, basis: "transcript", lowerBound: true, undated: 2 });
	const fallback = prepareReplayAttention([], [{ at: NOW, text: "wrong fix" }, { at: NOW, text: "wrong  fix" }], []);
	expect(replayAttention(fallback, { from: NOW, to: NOW + 10 }, [/wrong/])).toMatchObject({ users: 1, basis: "cache-fallback" });
	expect(replayAttention(prepareReplayAttention([], [], []), { from: NOW, to: NOW + 10 }, [])).toMatchObject({ users: 0, retainedFrom: null, coverage: "truncated/unknown (last 50 messages, 20 answers)" });
});

test("deferred and sent evidence is separate from interventions and never multiplies sightings", () => {
	const events = [{ type: "attention-deferred", incident: "i", ts: NOW }, { type: "attention-deferred", incident: "i", ts: NOW + 1 },
		{ type: "attention-digest-queued", date: "d", ts: NOW }, { type: "attention-digest-failed", date: "d", ts: NOW },
		{ type: "attention-digest-sent", date: "d", ts: NOW }, { type: "attention-digest-sent", date: "d", ts: NOW + 1 }];
	expect(replayAlerts(events, [incident("i", NOW, null), incident("i", NOW, null)], { from: NOW, to: NOW + 10 })).toEqual({ deferred: 1, digestDeliveries: 1, incidentGroups: 1 });
	expect(measuredAttention(undefined, 0).interventions).toBeNull();
});

test("four-hour fixture conserves activity, costs, recovery and measured attention", () => {
	const w = { from: NOW, to: NOW + 14400 }, cfg = cfgWith(join(TMP, "four-hours"), "");
	const stem = "20010801_0900_fixture", repo = join(TMP, "fixture-repo"), plan = `${repo}/docs/plans/${stem}.md`;
	const plans: PlanNode[] = [{ file: plan, stem, repo, parents: [], ambiguous: [], archived: true, closed: true, closedAt: NOW + 10000 }];
	const worker = (id: string, start: number, cost: number, status: Run["status"]): Run =>
		run({ id, kind: "sub", lastWriteAt: start + 10, startedAt: start, endedAt: start + 10, launchStart: start, plan, phase: "P1", cost, status,
			messages: [{ role: "user", text: "work", ts: start, cost: 0 }] });
	const root = worker("root", NOW + 1, 1, "died"), replacement = worker("replacement", NOW + 100, 1, "done");
	const main = run({ id: "main", kind: "main", startedAt: NOW - 1, lastWriteAt: NOW + 8000, messages: [
		{ role: "assistant", ts: NOW + 1, text: stem, cost: 1 },
		{ role: "assistant", ts: NOW + 7200, text: "unattributed", cost: 1 },
	] });
	const scores = [
		{ type: "failure", agent: "root", launchStart: root.launchStart, plan, phase: "P1", ts: NOW + 20 },
		{ type: "accept", agent: "replacement", launchStart: replacement.launchStart, plan, phase: "P1", ts: NOW + 200, commits: ["abcdef12"] },
	];
	const prep = prepareReplayResults([root, root, replacement, main], plans, scores, [], null);
	// Projection uses prepared proof; results.test.ts exercises actual local git proof.
	prep.closures = [{ key: `${repo}/${stem}`, ts: NOW + 10000, reason: null, commits: ["abcdef12"] }];
	const outcomes = replayResults(prep, w);
	expect(outcomes.closures).toBe(1);
	expect(outcomes.costs).toMatchObject({ direct: 2, estimated: 1, unattributed: 1, spend: 4, undated: 0, missingPrices: 0 });
	expect(outcomes.outcomeCosts).toMatchObject({ failed: 1, accepted: 1, abandoned: 0 });
	const spans = replaySpans([...timedPair("first", NOW - 1, NOW + 3600), ...timedPair("second", NOW + 1800, NOW + 7200)],
		[{ type: "limit", since: (NOW + 9000) * 1000, back_at: (NOW + 10800) * 1000 }],
		[{ ...incident("stall-fixture", NOW + 7200, null), kind: "worker-stall", fingerprint: "watch:worker-stall:root@1", lastSeen: NOW + 9000 }],
		efficiencyRules(cfg));
	expect(replayPartition(w, spans)).toEqual({ activity: 7200, stall: 1800, wait: 1800, idle: 0, unknown: 3600 });
	const recovery = prepareReplayRecovery(prep.runs, scores, [], [
		{ agent: "root", start: root.launchStart, plan, phase: "P1" },
		{ agent: "replacement", start: replacement.launchStart, plan, phase: "P1", recoveryRoot: root.launchStart, end: NOW + 110, exit: 0 },
	]);
	expect(replayRecovery(recovery, w)).toMatchObject({ cohort: 1, accepted: 1, failed: 0, pending: 0, unknown: 0, rate: 1 });
	const measured = replayMeasurements([{ from: iso(w.from), to: iso(w.to), interventionsComplete: true, reviewComplete: true, intervals: [
		{ from: iso(NOW + 100), to: iso(NOW + 400), kind: "intervention", source: "timer" },
		{ from: iso(w.to), to: iso(w.to + 600), kind: "morning-review", source: "review" },
	] }], [w]);
	expect(measuredAttention(measured.get(JSON.stringify(w)), outcomes.closures)).toMatchObject({
		recordedSeconds: 900, hours: 0.25, closuresPerOwnerHour: 4, interventions: 1,
	});
});

test("replay comparisons require compatible complete evidence and never divide by zero or null", () => {
	const coverage = { basis: "measured", complete: true, reason: null };
	const value = (n: number | null) => ({ value: n, coverage });
	expect(replayComparison({ n: value(4) }, { n: value(2) }).n).toEqual({ absolute: 2, percent: 100, reason: null });
	expect(replayComparison({ n: value(4) }, { n: value(0) }).n).toMatchObject({ absolute: 4, percent: null, reason: "zero baseline; percentage unavailable" });
	expect(replayComparison({ n: value(null) }, { n: value(2) }).n).toMatchObject({ absolute: null, percent: null, reason: "null value or denominator" });
	expect(replayComparison({ n: value(4) }, { n: { value: 2, coverage: { ...coverage, basis: "cache" } } }).n).toMatchObject({ absolute: null, reason: "incompatible evidence basis" });
	expect(replayComparison({ n: { value: 4, coverage: { ...coverage, complete: false, reason: "partial pricing" } } }, { n: value(2) }).n).toMatchObject({ absolute: null, reason: "partial pricing" });
	expect(replayComparison({ n: value(4) }, {}).n).toMatchObject({ absolute: null, reason: "baseline unavailable" });
});

/** Inventory directories and file bytes/mtime; reading may change access time only. */
function inventory(root: string): unknown[] {
	return readdirSync(root, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name)).map(entry => {
		const file = join(root, entry.name), stat = statSync(file);
		return [entry.name, stat.mtimeMs, entry.isDirectory() ? inventory(file) : readFileSync(file).toString("base64")];
	});
}

test("real CLI text and JSON are deterministic and read-only; legacy report keeps notes and heartbeat", () => {
	const home = join(TMP, "real-replay"), cfg = cfgWith(home, "");
	cfg.paths.work_roots = [join(home, "work")];
	mkdirSync(join(home, ".config/neurastream"), { recursive: true });
	mkdirSync(cfg.paths.score_state, { recursive: true });
	mkdirSync(cfg.paths.queue_state, { recursive: true });
	const attention = join(home, "attention.json"), w = { from: NOW, to: NOW + 14400 };
	writeFileSync(attention, JSON.stringify([{ from: iso(w.from), to: iso(w.to), interventionsComplete: true, reviewComplete: true, intervals: [] }]));
	writeFileSync(join(cfg.paths.score_state, "metrics.jsonl"), JSON.stringify({ type: "limit", since: NOW * 1000, minutes: 30 }) + "\n");
	writeFileSync(join(home, ".config/neurastream/config.yml"), JSON.stringify({ paths: { queue_state: cfg.paths.queue_state, score_state: cfg.paths.score_state, queue_index: cfg.paths.queue_index, work_roots: cfg.paths.work_roots } }));
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("QUEUE_")));
	env.HOME = home;
	env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0"; // Bun itself must not write into the compared home
	const cli = (args: string[]) => spawnSync(process.execPath, ["src/cli/main.ts", "metrics", "report", ...args], {
		cwd: join(import.meta.dir, ".."), env, encoding: "utf8",
	});
	const before = inventory(home), args = ["--from", iso(w.from), "--to", iso(w.to), "--attention", attention];
	const text = cli(args), textAgain = cli(args), json = cli([...args, "--json"]), jsonAgain = cli([...args, "--json"]);
	for (const r of [text, textAgain, json, jsonAgain]) { expect(r.status).toBe(0); expect(r.stderr).toBe(""); }
	expect(textAgain.stdout).toBe(text.stdout);
	expect(jsonAgain.stdout).toBe(json.stdout);
	expect(text.stdout).toContain("Verified closes (not forge merges): 0");
	expect(text.stdout).toContain("Measured owner attention:");
	expect(text.stdout).toContain("Evidence coverage:");
	expect(JSON.parse(json.stdout)[0]).toMatchObject({
		from: iso(w.from), to: iso(w.to), seconds: { activity: 0, stall: 0, wait: 1800, idle: 0, unknown: 12600 },
		attention: { interventions: 0, hours: null, closuresPerOwnerHour: null, reason: "zero measured owner hours" },
		coverage: { duration: { complete: false }, cost: { complete: false } },
	});
	expect(cli(["--json"]).status).toBe(2);
	expect(cli(["--from", "2026-02-30T00:00:00Z", "--to", iso(w.to)]).status).toBe(2);
	expect(inventory(home)).toEqual(before);
	expect(cli(["--days", "1"]).status).toBe(0);
	expect(readFileSync(join(cfg.paths.notes, "metrics.md"), "utf8")).toContain("Self-metrics:");
	expect(JSON.parse(readFileSync(join(cfg.paths.queue_state, "heartbeats/metrics-report.json"), "utf8")).ok).toBe(true);
});

test("comparison windows share one retained listing and one ledger preparation", () => {
	const cfg = cfgWith(join(TMP, "shared-replay"), "");
	cfg.paths.work_roots = [];
	let listings = 0;
	const source = { listRuns: () => { listings++; return []; }, mainSession: () => null };
	const prepare = spyOn(resultsModule, "prepareReplayResults"), log = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(reportCmd(cfg, source, ["--from", iso(NOW), "--to", iso(NOW + 14400), "--json",
			"--compare", `${iso(NOW - 14400)},${iso(NOW)}`, "--compare", `${iso(NOW - 7200)},${iso(NOW + 7200)}`], NOW)).toBe(0);
		expect(listings).toBe(1);
		expect(prepare).toHaveBeenCalledTimes(1);
		const output = JSON.parse(String(log.mock.calls[0]![0]));
		expect(output).toHaveLength(3);
		expect(output[1].comparison.metrics.spend).toMatchObject({ absolute: null, percent: null });
		expect(output[1].comparison.metrics.spend.reason).toContain("incomplete");
	} finally { prepare.mockRestore(); log.mockRestore(); }
});

test("BLOCK parsing accepts bare and Main-id lines but not notes mentioning BLOCK", () => {
	const ts = iso(NOW);
	expect(parseBlocks(`${ts} BLOCK x\n${ts} [main-2] BLOCK x\n${ts} [a] note BLOCK x`)).toEqual([
		{ ts: NOW, reason: "x", rule: undefined },
		{ ts: NOW, reason: "x", rule: undefined },
	]);
});

test("windows split the last 2N days into current and previous, half-open", () => {
	const w = windows(NOW, DAYS);
	expect(w.cur).toEqual({ from: NOW - 7 * DAY, to: NOW });
	expect(w.prev).toEqual({ from: NOW - 14 * DAY, to: NOW - 7 * DAY });
	expect(inWindow(NOW - 7 * DAY, w.cur)).toBe(true);
	expect(inWindow(NOW, w.cur)).toBe(false);
});

const inp: Inputs = {
	runs: [
		run({ id: "a", kind: "sub", lastWriteAt: NOW - 100, calls: 10, cost: 1 }),
		run({ id: "b", kind: "sub", lastWriteAt: NOW - 200, calls: 7, cost: 2 }),
		run({ id: "c", kind: "sub", lastWriteAt: NOW - 300, calls: 50, cost: 9, status: "running" }),
		run({ id: "d", kind: "sub", lastWriteAt: NOW - 500, calls: 5, cost: 0.25 }),
		run({ id: "e", kind: "sub", lastWriteAt: NOW - 600, calls: 12, cost: 0.5 }),
		run({ id: "f", kind: "sub", lastWriteAt: NOW - 700, calls: 3, cost: 0.5, status: "died" }),
		run({ id: "g", kind: "sub", lastWriteAt: NOW - 800, calls: 12, cost: 0.5 }),
		run({ id: "old", kind: "sub", lastWriteAt: NOW - 8 * DAY, calls: 99, cost: 100 }),
		run({ id: "20261020-main", kind: "main", lastWriteAt: NOW - 400, cost: 0.5 }),
	],
	events: [
		{ type: "accept", agent: "a", ts: NOW - 50 },
		// Accepted long before the window: must not count in M1, but still clears M2 for "d".
		{ type: "accept", agent: "d", ts: NOW - 20 * DAY },
	],
};

test("M1 sums sub and main cost written in the window, per in-window accept", () => {
	const r = m1(inp, cur);
	// Worker: a+b+c+d+e+f+g = 1+2+9+0.25+0.5+0.5+0.5 (running c included); main 0.5; "old" excluded.
	expect(r.worker).toBeCloseTo(13.75);
	expect(r.main).toBeCloseTo(0.5);
	expect(r.accepts).toBe(1);
	expect(r.perMerge).toBeCloseTo(14.25);
});

test("M1 with no accepts in the window has no per-merge figure", () => {
	const r = m1({ runs: inp.runs, events: [] }, cur);
	expect(r.accepts).toBe(0);
	expect(r.perMerge).toBeNull();
});

test("M2 counts calls of finished or died sub runs with no judgement, top 3 by calls", () => {
	const r = m2(inp, cur);
	// Unjudged in window: b(7), e(12), f(3, died), g(12). a and d have accepts; c is running; old is outside.
	expect(r.calls).toBe(34);
	expect(r.top).toEqual([
		{ id: "e", calls: 12 },
		{ id: "g", calls: 12 },
		{ id: "b", calls: 7 },
	]);
});

test("loadInputs reads the ledger from the configured state dir and asks for two windows of runs", () => {
	const home = join(TMP, "home");
	const stateDir = join(home, ".local", "state", "agent-score");
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, "events.jsonl"), `${JSON.stringify({ type: "accept", agent: "x", ts: NOW - 1 })}\n`);
	const cfg = loadConfig({ home });

	let asked = -1;
	const source = {
		listRuns(since: number) {
			asked = since;
			return [];
		},
	} as unknown as RunSource;

	const got = loadInputs(cfg, source, NOW, DAYS);
	expect(asked).toBe(NOW - 14 * DAY);
	expect(got.runs).toEqual([]);
	expect(got.events).toEqual([{ type: "accept", agent: "x", ts: NOW - 1 }]);
	expect(cfg.metrics.report_days).toBe(7);
});

test("M3 is the mean tries of ci events in the window, with MRs at 3 or more", () => {
	const events = [
		{ type: "ci", mr: "10", tries: 1, ts: NOW - 10 },
		{ type: "ci", mr: "11", tries: 3, ts: NOW - 20 },
		{ type: "ci", mr: "12", tries: 4, ts: NOW - 30 },
		{ type: "ci", mr: "old", tries: 9, ts: NOW - 20 * DAY },
	];
	const r = m3(events, cur);
	expect(r.n).toBe(3);
	expect(r.mean).toBeCloseTo(8 / 3);
	expect(r.big).toEqual(["11", "12"]);
	expect(m3([], cur)).toEqual({ n: 0, mean: null, big: [] });
});

test("M4 counts owner messages, corrections and Main's trailing-? questions from JSON-dumped content", () => {
	const main = run({
		id: "20261021-main",
		kind: "main",
		lastWriteAt: NOW - 100,
		messages: [
			{ role: "user", cost: 0, ts: null, text: JSON.stringify([{ type: "text", text: "no, that is wrong" }]) },
			{ role: "user", cost: 0, ts: null, text: JSON.stringify("ok thanks") },
			{ role: "assistant", cost: 0, ts: null, text: JSON.stringify([{ type: "text", text: "Shall I continue?" }]) },
			{ role: "assistant", cost: 0, ts: null, text: JSON.stringify([{ type: "text", text: "Done." }]) },
			// A working note before a tool call asks the owner nothing.
			{ role: "assistant", cost: 0, ts: null, text: JSON.stringify([{ type: "text", text: "Why is it red?" }, { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }]) },
		],
	});
	const sub = run({ id: "s", kind: "sub", lastWriteAt: NOW - 100, messages: [{ role: "user", cost: 0, ts: null, text: "no" }] });
	const patterns = ["\\bno\\b", "wrong"].map((p) => new RegExp(p, "i"));
	expect(m4([main, sub], cur, patterns)).toEqual({ users: 2, corrections: 1, questions: 1 });
});

test("M4 counts each message in the window it was written in, not in the window its session ended in", () => {
	const main = run({
		id: "20261021-long",
		kind: "main",
		lastWriteAt: NOW - 100,
		messages: [NOW - 200, NOW - 20 * DAY, null].map(ts => ({ role: "user", cost: 0, ts, text: JSON.stringify([{ type: "text", text: "no, wrong" }]) })),
	});
	expect(m4([main], cur, [/wrong/i])).toEqual({ users: 2, corrections: 2, questions: 0 });
});

test("M4 does not count a handoff whose dump the reader cut, wherever the cut falls", () => {
	const handoff = buildHandoff({ generated: "x", note: "No \"holds\" \\ ü; do not stop.\n".repeat(20), previousSessionFile: "/x/previous.jsonl", ownerMessage: "continue" });
	const dump = JSON.stringify([{ type: "text", text: handoff }]).replaceAll("ü", "\\u00fc");
	const start = dump.indexOf("No ");
	const messages = Array.from({ length: 80 }, (_, i) => ({ role: "user", cost: 0, ts: NOW - 100, text: dump.slice(0, start + 5 + i) }));
	const main = run({ id: "20261023-cut", kind: "main", lastWriteAt: NOW - 100, messages });
	expect(m4([main], cur, [/\bno\b/i, /stop/i])).toEqual({ users: 80, corrections: 0, questions: 0 });
});

test("M4 does not count the rollover note request or a handoff's note as owner corrections; the owner's own words count", () => {
	const machine = [
		noteRequest("/x/rollover/s.md", "neurastream on disk is 0.1.21, this session runs 0.1.19"),
		buildHandoff({ generated: "=== generated state", note: "Do not stop; no holds.", previousSessionFile: "/x/previous.jsonl", ownerMessage: "continue" }),
		buildHandoff({ generated: "=== generated state", note: "Do not stop; no holds.", previousSessionFile: "/x/previous.jsonl", ownerMessage: "no, that is wrong" }),
	];
	const main = run({
		id: "20261023-main",
		kind: "main",
		lastWriteAt: NOW - 100,
		messages: machine.map(text => ({ role: "user", cost: 0, ts: null, text: JSON.stringify([{ type: "text", text }]) })),
	});
	const patterns = ["\\bno\\b", "wrong", "stop"].map((p) => new RegExp(p, "i"));
	expect(m4([main], cur, patterns)).toEqual({ users: 3, corrections: 1, questions: 0 });
});

test("M5 counts BLOCK lines in the window, groups reasons, and counts in-window false alarms", () => {
	const longPath = "/home/ukd/some/very/long/path/that/keeps/going/forever";
	const logText = [
		`${iso(NOW - 100)} BLOCK rm -rf ${longPath} 1`,
		`${iso(NOW - 200)} BLOCK rm -rf ${longPath} 2`,
		`${iso(NOW - 300)} BLOCK plan edit outside scope`,
		`${iso(NOW - 20 * DAY)} BLOCK plan edit outside scope`,
		`${iso(NOW - 10)} ALLOW ok`,
	].join("\n");
	const blocks = parseBlocks(logText);
	const events = [
		{ type: "false-alarm", log_ts: iso(NOW - 100), why: "fine", ts: NOW - 50 },
		{ type: "false-alarm", log_ts: iso(NOW - 20 * DAY), why: "old", ts: NOW - 20 * DAY },
	];
	const r = m5(blocks, events, cur);
	expect(r.blocks).toBe(3);
	expect(r.falseAlarms).toBe(1);
	expect(r.top).toEqual([
		{ reason: "rm -rf /home/ukd/some/very/long/path/that/keeps… N", count: 2 },
		{ reason: "plan edit outside scope", count: 1 },
	]);
});

test("M5 groups every open: <plan list> block reason into one key", () => {
	const logText = [
		`${iso(NOW - 100)} BLOCK stop; open: /a/x.md`,
		`${iso(NOW - 200)} BLOCK stop; open: /a/x.md | /b/y.md`,
		`${iso(NOW - 300)} BLOCK stop; open: /a/x.md`,
	].join("\n");
	const r = m5(parseBlocks(logText), [], cur);
	expect(r.blocks).toBe(3);
	expect(r.top).toEqual([{ reason: "stop; open: <list>", count: 3 }]);
});

function cfgWith(home: string, ciCmd: string) {
	const cfg = loadConfig({ home });
	cfg.metrics.ci_pipelines_cmd = ciCmd;
	cfg.paths.score_state = join(home, "score");
	cfg.paths.queue_state = join(home, "state");
	cfg.paths.queue_index = join(home, "INDEX.md");
	return cfg;
}

test("metrics ci runs the configured command in the repo and records tries = array length", () => {
	const cfg = cfgWith(join(TMP, "home-ci"), "printf '[1,2,3]' # {mr}");
	expect(recordCi(cfg, TMP, "42", NOW)).toBe(0);
	const ci = readMetricEvents(cfg).filter((e) => e.type === "ci");
	expect(ci).toEqual([{ type: "ci", mr: "42", repo: TMP, tries: 3, ts: NOW }]);
});

test("metrics ci re-runs every hold check after recording and prints the stale holds", () => {
	const cfg = cfgWith(join(TMP, "home-ci-holds"), "printf '[1,2,3]' # {mr}");
	const file = join(TMP, "ci-holds", "20261027_0008_hold.md");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "# Hold\n\n## Progress\nStatus: open\nWAITING on owner: keep the rollover paused — still true if: `exit 1 # metrics-ci`\n");
	mkdirSync(dirname(cfg.paths.queue_index), { recursive: true });
	writeFileSync(cfg.paths.queue_index, `${file}\n`);
	const printed: string[] = [];
	const ran: string[] = [];
	const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
		printed.push(args.join(" "));
	});
	try {
		expect(recordCi(cfg, TMP, "42", NOW, cmd => {
			ran.push(cmd);
			return { code: 1 };
		})).toBe(0);
	} finally {
		log.mockRestore();
	}
	expect(ran).toEqual(["exit 1 # metrics-ci"]);
	expect(printed).toContain(`STALE HOLD: ${file}: keep the rollover paused — check \`exit 1 # metrics-ci\` exited 1`);
});

test("metrics ci with an empty command template exits 2", () => {
	const cfg = cfgWith(join(TMP, "home-empty"), "");
	expect(recordCi(cfg, TMP, "42", NOW)).toBe(2);
	expect(readMetricEvents(cfg)).toEqual([]);
});

test("metrics false-alarm and metrics rule append valid JSON lines", () => {
	const cfg = cfgWith(join(TMP, "home-cmds"), "");
	expect(recordFalseAlarm(cfg, iso(NOW - 100), "guard was wrong", NOW)).toBe(0);
	expect(recordRule(cfg, "stop asking about tests", "approved", NOW)).toBe(0);
	expect(readMetricEvents(cfg)).toEqual([
		{ type: "false-alarm", log_ts: iso(NOW - 100), why: "guard was wrong", ts: NOW },
		{ type: "rule", text: "stop asking about tests", decision: "approved", ts: NOW },
	]);
});

test("appendMetric creates the state dir and writes one JSON object per line", () => {
	const cfg = cfgWith(join(TMP, "home-append"), "");
	appendMetric(cfg, { type: "ci", mr: "1", tries: 1, ts: NOW });
	appendMetric(cfg, { type: "ci", mr: "2", tries: 2, ts: NOW });
	expect(readMetricEvents(cfg).map((e) => e.mr)).toEqual(["1", "2"]);
});

test("report compares this window with the previous one, marks the worst change, and gates approved rules", () => {
	const cfg = cfgWith(join(TMP, "home-report"), "");
	cfg.metrics.correction_patterns = ["\\bno\\b"];
	cfg.metrics.report_days = DAYS;
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(
		join(cfg.paths.score_state, "events.jsonl"),
		[
			{ type: "accept", agent: "cur", ts: NOW - 50 },
			{ type: "accept", agent: "prev", ts: NOW - 8 * DAY },
		]
			.map((e) => JSON.stringify(e))
			.join("\n") + "\n",
	);
	appendMetric(cfg, { type: "rule", text: "recent rule", decision: "approved", ts: NOW - 2 * DAY });
	appendMetric(cfg, { type: "rule", text: "old rule", decision: "approved", ts: NOW - 20 * DAY });
	const runs = [
		run({ id: "cur", kind: "sub", lastWriteAt: NOW - 100, cost: 2, calls: 1 }),
		run({ id: "prev", kind: "sub", lastWriteAt: NOW - 8 * DAY, cost: 1, calls: 1 }),
	];
	const source = {
		listRuns: (since: number) => runs.filter((r) => r.lastWriteAt >= since),
		mainSession: () => null,
	} as unknown as RunSource;

	const r = buildReport(cfg, source, DAYS, NOW);
	expect(r.text).toContain("| M1 cost per merge | $2.00 | $1.00 | +100.0% ◀ worst |");
	expect(r.text.match(/◀ worst/g)?.length).toBe(1);
	expect(r.text).toContain("| M4 owner messages | 0 | 0 | n/a |");
	expect(r.text).toContain("recent rule (approved");
	expect(r.text).toContain("M6 incidents 0 opened, 0 planned, 0 dismissed, 0 fixed; median open→fixed n/a");
	expect(r.text).toContain("): measuring");
	expect(r.text).toContain("- old rule (approved");
	expect(r.text).toContain("→");
	expect(r.md).toContain("GENERATED");
});

test("report ends with the weekly prompt-bloat line when the caller supplies one", () => {
	const cfg = cfgWith(join(TMP, "home-bloatline"), "");
	const source = { listRuns: () => [], mainSession: () => null } as unknown as RunSource;
	const bloat = { runs: 9, flagged: 2, largest: { runId: "MAIN 01-03-38", firstCall: 1172629 } };
	const r = buildReport(cfg, source, DAYS, NOW, undefined, bloat);
	expect(r.text).toContain("Prompt bloat over 9 runs: 2 flagged, largest first call 1172629 tokens (MAIN 01-03-38)");
	const none = buildReport(cfg, source, DAYS, NOW, undefined, { runs: 9, flagged: 0, largest: null });
	expect(none.text).toContain("Prompt bloat over 9 runs: 0 flagged");
	expect(buildReport(cfg, source, DAYS, NOW).text).not.toContain("Prompt bloat");
});

test("report counts ci-flaky events in the window: a same-commit red then green is one flaky job", () => {
	const cfg = cfgWith(join(TMP, "home-flaky"), "");
	const source = { listRuns: () => [], mainSession: () => null } as unknown as RunSource;
	appendMetric(cfg, { type: "ci-flaky", repo: "/w/app", sha: "abc123", ts: NOW - 10 });
	appendMetric(cfg, { type: "ci-flaky", repo: "/w/app", sha: "old999", ts: NOW - 30 * DAY });
	expect(buildReport(cfg, source, DAYS, NOW).text).toContain("Flaky jobs: 1 same-commit red→green re-runs");
});

// Plan 20261027_1500 P4: finished limit episodes show as one line; the raw error text a metric may
// carry in a last_error field is never lifted into the report — times and counts only.
test("report shows Main limited over the window's episodes and never the error text", () => {
	const cfg = cfgWith(join(TMP, "home-limitline"), "");
	const source = { listRuns: () => [], mainSession: () => null } as unknown as RunSource;
	appendMetric(cfg, { type: "limit", since: (NOW - 3600) * 1000, back_at: (NOW - 3240) * 1000, minutes: 45, probes: 9, reset_named: true });
	appendMetric(cfg, { type: "limit", since: (NOW - 1800) * 1000, back_at: null, minutes: 25, probes: 288, reset_named: false, last_error: "429 TOPSECRET-TEXT" });
	appendMetric(cfg, { type: "limit", since: (NOW - 30 * DAY) * 1000, back_at: (NOW - 30 * DAY) * 1000, minutes: 500, probes: 1, reset_named: false });
	const r = buildReport(cfg, source, DAYS, NOW);
	expect(r.text).toContain("Main limited: 1.2 h over 2 episodes");
	expect(r.text).not.toContain("TOPSECRET-TEXT");
});

test("report omits the Main limited line when no episode is in the window", () => {
	const cfg = cfgWith(join(TMP, "home-nolimit"), "");
	const source = { listRuns: () => [], mainSession: () => null } as unknown as RunSource;
	appendMetric(cfg, { type: "limit", since: (NOW - 30 * DAY) * 1000, back_at: null, minutes: 10, probes: 2, reset_named: false });
	expect(buildReport(cfg, source, DAYS, NOW).text).not.toContain("Main limited");
});

test("metrics report scans the window's runs for the bloat line: a rejected call with no usage flags from its dump", async () => {
	const home = join(TMP, "home-bloatscan");
	const sessions = join(home, ".omp/agent/sessions/scan-proj");
	const dumps = join(home, ".omp/logs/http-400-requests");
	mkdirSync(sessions, { recursive: true });
	mkdirSync(dumps, { recursive: true });
	writeFileSync(
		join(sessions, "2026-10-24T10-00-00-000Z_scan.jsonl"),
		[
			{ type: "session", timestamp: "2026-10-24T10:00:00.000Z", id: "x" },
			{ type: "message", timestamp: "2026-10-24T10:00:01.000Z", message: { role: "assistant", model: "big-model", provider: "p", responseId: "rr", stopReason: "toolUse", content: [] } },
		]
			.map((l) => JSON.stringify(l))
			.join("\n") + "\n",
	);
	const rejected = JSON.parse(readFileSync(join(dirname(import.meta.path), "fixtures", "traces", "bloat-dump-rejected.json"), "utf8")) as unknown;
	writeFileSync(join(dumps, `${Date.parse("2026-10-24T10:02:00.000Z")}-synthscan01.json`), JSON.stringify(rejected));
	const cfg = cfgWith(home, "");
	cfg.metrics.report_days = DAYS;
	const source = { listRuns: () => [], mainSession: () => null } as unknown as RunSource;
	expect(reportCmd(cfg, source, ["--days", String(DAYS)], NOW)).toBe(0);
	const written = Bun.file(join(cfg.paths.notes, "metrics.md"));
	expect(await written.text()).toContain("Prompt bloat over 1 runs: 1 flagged, largest first call 1172629 tokens (MAIN 10-00-00)");
});

// Session lines of the recorded report below, in the shape the harness writes them.
const lineUsage = (input: number, total: number | null) => ({ input, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: input + 5, ...(total === null ? {} : { cost: { total } }) });
const banner = (ts: number) => ({ type: "session", timestamp: iso(ts), id: "x" });
const userLine = (ts: number, text: string) => ({ type: "message", id: "u", timestamp: iso(ts), message: { role: "user", content: [{ type: "text", text }] } });
const reply = (id: string, ts: number, tools: string[], cost: number | null, model = "model-a", text = "") => ({ type: "message", id, timestamp: iso(ts), message: {
	role: "assistant", model, provider: "p", responseId: id, stopReason: tools.length ? "toolUse" : "stop", usage: lineUsage(1000, cost),
	content: [...(text ? [{ type: "text", text }] : []), ...tools.map((name, i) => ({ type: "toolCall", id: `${id}-${i}`, name, arguments: { path: "x" } }))],
} });
const billed = (ts: number | null, input: number, model: string, messageId?: string) =>
	({ type: "model_usage", ...(ts === null ? {} : { timestamp: iso(ts) }), ...(messageId ? { messageId } : {}), model, provider: "p", usage: lineUsage(input, 9) });

// The snapshot was recorded from the code that held every run's events at once (831f6cc). A
// different number is a bug in the reader, never a reason to update the text.
test("metrics report over Main, helper, unknown, same-id and undated runs prints the recorded text", () => {
	const home = join(TMP, "home-recorded"), cfg = spendCfg(home);
	cfg.paths.work_roots = [];
	const sessions = join(home, ".omp/agent/sessions"), dumps = join(home, ".omp/logs/http-400-requests");
	mkdirSync(dumps, { recursive: true });
	const at = NOW - 10_000, prior = NOW - 8 * DAY;
	const session = (path: string, mtime: number, lines: object[]) => {
		const file = join(sessions, "proj", `${path}.jsonl`);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
		utimesSync(file, mtime, mtime);
	};
	session("2001-09-08T10-00-00-000Z_main", NOW - 100, [
		banner(at), userLine(at, "no, that is wrong"),
		reply("a1", at + 10, ["read", "edit"], 3), billed(at + 11, 100_000, "model-a", "a1"),
		reply("a2", at + 20, ["read"], 2), billed(at + 21, 200_000, "model-a", "a2"),
		billed(at + 30, 1000, "no-price"), billed(null, 1000, "model-a"),
		reply("a3", at + 40, [], null, "big-model", "Shall I go on?"),
	]);
	session("2001-08-31T12-00-00-000Z_old", prior, [banner(prior), userLine(prior, "go"), reply("o1", prior + 1, ["edit"], 1.5), billed(prior + 2, 300_000, "model-b", "o1")]);
	session("parent/helper", NOW - 200, [
		banner(at), userLine(at + 50, "work"), reply("h1", at + 51, ["read"], 0.5), reply("h2", at + 52, ["read"], 0.5),
		billed(at + 53, 400_000, "model-b", "h1"), billed(null, 1000, "model-b"), reply("h3", at + 54, [], 0.25, "model-b", "done"),
	]);
	// Its ledger row carries the spawn name, its trace the dated id: one row without a trace, one trace without a row.
	session("2001-09-08T11-00-00-000Z_named", NOW - 300, [
		banner(at), { type: "custom", customType: SPAWN_NAME_ENTRY, data: { id: "named" } }, userLine(at + 60, "work"),
		reply("n1", at + 61, ["edit"], 0.75), billed(at + 62, 500_000, "model-a", "n1"), reply("n2", at + 63, [], 0.25, "model-a", "done"),
	]);
	session("parent/stranger", NOW - 400, [banner(at), userLine(at + 70, "work"), reply("s1", at + 71, ["read"], 4), billed(at + 72, 600_000, "model-a", "s1"), billed(null, 1000, "model-a")]);
	for (const [dir, start] of [["parent", 80], ["parent2", 90]] as const) session(`${dir}/twin`, NOW - 500 + start, [
		banner(at + start), userLine(at + start, "work"), reply("t1", at + start + 1, ["edit"], 1), billed(at + start + 2, start * 10_000, "model-a", "t1"), reply("t2", at + start + 3, [], 0.5, "model-a", "done"),
	]);
	writeFileSync(join(dumps, `${(at + 100) * 1000}-synthrecorded01.json`), readFileSync(join(import.meta.dir, "fixtures/traces/bloat-dump-rejected.json")));
	const runs = ompRunSource(sessions, cfg).listRuns(0).filter(r => r.id !== "stranger");
	expect(runs.map(r => r.id).toSorted()).toEqual(["MAIN 10-00-00", "MAIN 12-00-00", "helper", "named", "twin", "twin"]);
	// The ledger holds a2 twice, so its key is ambiguous and its usage must stay "unknown".
	const main = runs.find(r => r.id === "MAIN 10-00-00")!;
	main.messages.push({ ...main.messages.find(m => m.messageKey?.endsWith("#id:a2"))! });
	const source: RunSource = {
		listRuns: (since, opts) => runs.filter(r => r.lastWriteAt >= since)
			.map(r => ({ ...r, messages: r.messages.map(m => ({ ...m, text: opts?.text ? opts.text(m.role, m.text) : m.text })) })),
		mainSession: () => null,
	};
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(reportCmd(cfg, source, ["--days", String(DAYS)], NOW)).toBe(0);
		expect(log.mock.calls[0]![0]).toMatchInlineSnapshot(`
		  "Self-metrics: last 7 days [2001-09-02 to 2001-09-09) vs previous 7 days.

		  | metric | this window | previous | change |
		  |---|---|---|---|
		  | M1 cost per merge | n/a (0 merged) | n/a (0 merged) | n/a |
		  | M2 idle calls | 14 | 0 | n/a |
		  | M3 mean CI tries | n/a | n/a | n/a |
		  | M4 owner corrections | 1 | 0 | n/a |
		  | M4 Main questions | 1 | 0 | n/a |
		  | M4 owner messages | 1 | 1 | +0.0% |
		  | M5 guard blocks | 0 | 0 | n/a |
		  | M9 adjusted merges per $ | 0.000 | 0.000 | n/a |

		  M1 worker $50.25, main $41.00, accepts 0
		  M2 top idle runs: helper 5, named 3, twin 3
		  M3 CI runs 0; MRs at 3+ tries: none
		  M4 owner messages 1, corrections 1, Main questions 1
		  M5 guard blocks 0, false alarms 0; top reasons: none
		  M6 incidents 0 opened, 0 planned, 0 dismissed, 0 fixed; median open→fixed n/a
		  M9 adjusted merges per $ 0.000
		  Nominal usage: USD 5.400180 (traces.provider.prices; priced 6, missing prices 1, undated 3)
		  Configured fixed expense: EUR 20.00 account shared period [999395210, 1000000010) partial period; no proration (quota.accounts)
		  Recorded charges only; invoice coverage unknown. Configured fees are not proof of payment.

		  Activity / orchestration overhead (current → prior)
		  Recorded: Main message dates; sub-entry basis (whole retained attempt, not event-time billing). Nominal: usage event dates; traces.provider.prices, not invoices.
		  | activity | calls (share) current → prior | recorded valuation (share) current → prior | nominal valuation (share) current → prior |
		  |---|---|---|---|
		  | routine-compliance | 0 (0.0%) → 0 (0.0%) | 0.000000 (0.0%) → 0.000000 (0.0%) | 0.000000 (0.0%) → 0.000000 (0.0%) |
		  | verification | 0 (0.0%) → 0 (0.0%) | 0.000000 (0.0%) → 0.000000 (0.0%) | 0.000000 (0.0%) → 0.000000 (0.0%) |
		  | implementation | 1 (20.0%) → 1 (100.0%) | 1.500000 (1.8%) → 1.500000 (14.3%) | 0.100015 (1.9%) → 0.600030 (100.0%) |
		  | investigation | 4 (80.0%) → 0 (0.0%) | 2.500000 (3.0%) → 0.000000 (0.0%) | 0.900045 (16.7%) → 0.000000 (0.0%) |
		  | steering | 0 (0.0%) → 0 (0.0%) | 0.000000 (0.0%) → 0.000000 (0.0%) | 0.000000 (0.0%) → 0.000000 (0.0%) |
		  | unknown | 0 (0.0%) → 0 (0.0%) | 80.250000 (95.3%) → 9.000000 (85.7%) | 4.400120 (81.5%) → 0.000000 (0.0%) |
		  current [999395200, 1000000000): calls 5; recorded 84.250000; nominal USD 5.400180.
		  current coverage: history start 999308800; retained attempts 6, in-window 5, trace-covered 2; assistant charge units 7, priced 6, missing 1; nominal priced 6, missing 1, undated 3; undated Main valuation 9.000000, calls 0, charge units 0.
		  current activity confidence (units / valuation): recorded 2 / 1.000000, estimated 1 / 3.000000, unknown 11 / 80.250000; unknown activity valuation 80.250000.
		  current ownership: direct 0.000000, estimated 0.000000, unattributed 84.250000; overhead subset 34.000000.
		  current non-additive overlays: product 0.000000, maintenance 0.000000, unknown repository 84.250000; recorded cancellation 0.000000, abandonment unknown 84.250000; linked recovery 0.000000, recovery unknown 84.250000; waste 0 calls / 0.000000 estimated valuation.
		  current coverage reasons: missing or ambiguous message identity: 1, unjoined residual valuation: 4, missing trace: 3.
		  prior [998790400, 999395200): calls 1; recorded 10.500000; nominal USD 0.600030.
		  prior coverage: history start 999308800; retained attempts 6, in-window 1, trace-covered 1; assistant charge units 1, priced 1, missing 0; nominal priced 1, missing 0, undated 3; undated Main valuation 9.000000, calls 0, charge units 0.
		  prior activity confidence (units / valuation): recorded 1 / 1.500000, estimated 0 / 0.000000, unknown 1 / 9.000000; unknown activity valuation 9.000000.
		  prior ownership: direct 0.000000, estimated 0.000000, unattributed 10.500000; overhead subset 10.500000.
		  prior non-additive overlays: product 0.000000, maintenance 0.000000, unknown repository 10.500000; recorded cancellation 0.000000, abandonment unknown 10.500000; linked recovery 0.000000, recovery unknown 10.500000; waste 0 calls / 0.000000 estimated valuation.
		  prior coverage reasons: none.
		  Mixed-message valuation uses equal tool shares (estimated, not measured per-tool billing). Missing valuation is not free usage. Overlays overlap; failed checks and guard blocks are not automatically waste. Invoice currencies and fixed fees remain separate context. Coverage differs; association is not causal savings.

		  Silent failures: 0 watch incidents; suspected false blocks: 0
		  Flaky jobs: 0 same-commit red→green re-runs
		  Dismiss rate by kind (opened, planned, fixed, dismissed):

		  Approved rules, before vs after:
		  (none approved yet)

		  Provider honesty over 5 runs: 6 unoffered-tool, 5 cost-mismatch

		  Prompt bloat over 5 runs: 1 flagged, largest first call 1172629 tokens (MAIN 10-00-00)"
		`);
	} finally { log.mockRestore(); }
});

test("metrics report writes notes/metrics.md and exits 0; a bad --days exits 2", () => {
	const cfg = cfgWith(join(TMP, "home-write"), "");
	const source = { listRuns: () => [], mainSession: () => null } as unknown as RunSource;
	expect(reportCmd(cfg, source, ["--days", "0"], NOW)).toBe(2);
	expect(reportCmd(cfg, source, ["--days", "7"], NOW)).toBe(0);
	const written = Bun.file(join(cfg.paths.notes, "metrics.md"));
	expect(written.size).toBeGreaterThan(0);
});

test("metricsDueLine: missing report says never, an 8-day-old report is due, a 1-day-old one is fresh", () => {
	const cfg = cfgWith(join(TMP, "home-due"), "");
	cfg.metrics.report_days = DAYS;
	mkdirSync(cfg.paths.notes, { recursive: true });
	const file = join(cfg.paths.notes, "metrics.md");
	const nowMs = NOW * 1000;
	expect(metricsDueLine(cfg, nowMs)).toContain("(last: never)");
	writeFileSync(file, "report");
	utimesSync(file, new Date(nowMs - 8 * DAY * 1000), new Date(nowMs - 8 * DAY * 1000));
	expect(metricsDueLine(cfg, nowMs)).toContain("report due");
	utimesSync(file, new Date(nowMs - DAY * 1000), new Date(nowMs - DAY * 1000));
	expect(metricsDueLine(cfg, nowMs)).toBeNull();
});

function incident(id: string, ts: number, resolution: IncidentView["resolution"]): IncidentView {
	return { id, fingerprint: id, source: "realtime", kind: "k", summary: id, evidence: "", ts, count: 1, lastSeen: ts, resolution, proposal: null };
}

test("M6 counts the window's incident stories and the median hours from open to fixed", () => {
	const w = { from: NOW, to: NOW + DAY };
	const view = m6(
		[
			incident("I-1", NOW + 100, { type: "fixed", id: "I-1", plan: "p", ts: NOW + 100 + 3600 }),
			incident("I-2", NOW + 200, { type: "fixed", id: "I-2", plan: "p", ts: NOW + 200 + 3 * 3600 }),
			// A fixed record without a timestamp (old shape) counts as fixed but not in the median.
			incident("I-3", NOW + 300, { type: "fixed", id: "I-3", plan: "p" }),
			incident("I-4", NOW + 400, { type: "plan", id: "I-4", plan: "p" }),
			incident("I-5", NOW + 500, { type: "dismiss", id: "I-5", why: "not a bug" }),
			incident("I-6", NOW + 600, null),
			// Opened before the window, fixed inside it: its story is the older window's.
			incident("I-0", NOW - DAY, { type: "fixed", id: "I-0", plan: "p", ts: NOW + 700 }),
		],
		w,
	);
	expect(view).toEqual({ opened: 6, planned: 1, dismissed: 1, fixed: 3, medianHours: 2 });
	// An empty window reads zeros with no median, and the numbers land in the report text.
	expect(m6([], w)).toEqual({ opened: 0, planned: 0, dismissed: 0, fixed: 0, medianHours: null });
});

// --- P3: product numbers on every merge, and product_cmds validation ---

test("metrics ci runs the repo's product_cmds once and appends one product row per number; a failing or non-numeric number is skipped with a stderr line", () => {
	const repo = join(TMP, "prod-repo");
	mkdirSync(repo, { recursive: true });
	const cfg = cfgWith(join(TMP, "home-prod"), "printf '[1]'");
	cfg.metrics.product_cmds = { [repo]: { seven: "printf '7'", words: "printf 'nope'", boom: "exit 3" } };
	const errs: string[] = [];
	const orig = console.error;
	console.error = (m?: unknown) => errs.push(String(m));
	let status: number;
	try {
		status = recordCi(cfg, repo, "9", NOW);
	} finally {
		console.error = orig;
	}
	expect(status).toBe(0);
	expect(readMetricEvents(cfg)).toEqual([
		{ type: "ci", mr: "9", repo, tries: 1, ts: NOW },
		{ type: "product", repo, name: "seven", value: 7, ts: NOW },
	]);
	expect(errs.some(l => l.includes("words"))).toBe(true);
	expect(errs.some(l => l.includes("boom"))).toBe(true);
});

test("metrics.product_cmds validates shape; the template default is {}", () => {
	const home = join(TMP, "home-pc");
	mkdirSync(home, { recursive: true });
	expect(loadConfig({ home }).metrics.product_cmds).toEqual({});
	const file = join(home, "user.yml");
	writeFileSync(file, "metrics:\n  product_cmds: nope\n");
	expect(() => loadConfig({ home, file })).toThrow(/product_cmds/);
	writeFileSync(file, "metrics:\n  product_cmds:\n    /repo: printf 1\n");
	expect(() => loadConfig({ home, file })).toThrow(/product_cmds\.\/repo/);
	writeFileSync(file, "metrics:\n  product_cmds:\n    /repo:\n      dist_mb: \"\"\n");
	expect(() => loadConfig({ home, file })).toThrow(/product_cmds\.\/repo\.dist_mb/);
	writeFileSync(file, "metrics:\n  product_cmds:\n    /repo:\n      dist_mb: \"du -sm frontend/dist | cut -f1\"\n");
	expect(loadConfig({ home, file }).metrics.product_cmds).toEqual({ "/repo": { dist_mb: "du -sm frontend/dist | cut -f1" } });
});

// --- P4: CLI listRuns(0), coverage & incomplete history labels ---

test("featuresCmd and releasesCmd call listRuns(0), label coverage/incomplete history and separate totals", () => {
	const home = join(TMP, "home-p4-cli");
	const work = join(TMP, "work-p4-cli");
	const plansDir = join(work, "proj", "docs", "plans");
	mkdirSync(plansDir, { recursive: true });
	mkdirSync(home, { recursive: true });
	const cfg = cfgWith(home, "printf '[1]'");
	cfg.paths.work_roots = [work];

	const stamp = (ts: number) => {
		const d = new Date(ts * 1000);
		const two = (n: number) => String(n).padStart(2, "0");
		return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
	};
	const stem = "20010801_0900_alpha";
	const fix = "20010907_0900_fix_alpha";
	writeFileSync(join(plansDir, `${stem}.md`), `# Alpha\n## Goal\n- build alpha\n## Progress\nStatus: complete\n- ${stamp(NOW - 20 * DAY)} Main: initial. Findings: none\n`);
	writeFileSync(join(plansDir, `${fix}.md`), `# Fix\n## Goal\n- fix ${stem}\n## Progress\nStatus: complete\n- ${stamp(NOW - 2 * DAY)} Main: fixed. Findings: none\n`);

	const preWindow = NOW - 20 * DAY;
	const inWindow = NOW - 2 * DAY;
	const runs: Run[] = [
		run({
			id: "m-pre",
			kind: "main",
			lastWriteAt: preWindow,
			messages: [{ role: "assistant", cost: 4, ts: preWindow, text: `work ${stem}` }],
		}),
		run({
			id: "m-in",
			kind: "main",
			lastWriteAt: inWindow,
			messages: [
				{ role: "assistant", cost: 3, ts: inWindow, text: `work ${fix}` },
				{ role: "assistant", cost: null, ts: inWindow + 60, text: "unpriced" },
				{ role: "assistant", cost: 1.5, ts: inWindow + 7200, text: "bare overhead" },
			],
		}),
	];
	const asked: number[] = [];
	const source = {
		listRuns(since: number) {
			asked.push(since);
			return runs;
		},
		mainSession: () => null,
	} as unknown as RunSource;

	const out: string[] = [];
	const origLog = console.log;
	console.log = (m?: unknown) => out.push(String(m));
	try {
		expect(featuresCmd(cfg, source, ["--days", "7"], NOW)).toBe(0);
		expect(featuresCmd(cfg, source, ["--days", "7", "--json"], NOW)).toBe(0);
		expect(releasesCmd(cfg, source, ["--days", "7"], NOW)).toBe(0);
	} finally {
		console.log = origLog;
	}
	expect(asked).toEqual([0, 0, 0]);
	const textOut = out[0]!;
	expect(textOut).toContain("totals: product $7.00, maintenance $0.00, overhead $1.50 (windowed)");
	expect(textOut).toContain("missing prices 1");
	expect(textOut).toContain("unknown beginnings 1");
	expect(textOut).toContain("incomplete history:");
	expect(textOut.toLowerCase()).not.toContain("lifetime");

	const jsonOut = JSON.parse(out[1]!);
	expect(jsonOut.rows[0].total).toBeCloseTo(7);
	expect(jsonOut.coverage.missingPrices).toBe(1);
	expect(jsonOut.coverage.unknownBeginnings).toBe(1);
	expect(jsonOut.coverage.totals).toEqual({ product: 7, maintenance: 0, overhead: 1.5 });
	expect(out[2]!).toContain("coverage:");
});

// Quota economics P2: nominal schedule value, recorded charges and configured fixed fees stay
// separate (currency, provenance); a fixed fee lands once per period and account, never per model.
function usageEvent(model: string, ts: number | null, input = 1_000_000): TraceEvent {
	return { kind: "usage", ts, runId: "r", model, usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input, cost: 999 } };
}
function spendCfg(home: string) {
	const cfg = cfgWith(home, "");
	cfg.traces.provider.prices = {
		"model-a": { input: 2, output: 6, cache_read: 0, cache_write: 0 },
		"model-b": { input: 2, output: 6, cache_read: 0, cache_write: 0 },
		free: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
	};
	cfg.quota.accounts = { shared: { currency: "EUR", fixed_fee: 20, periods: [{ from: cur.from + 10, to: cur.to + 10 }] } };
	return cfg;
}

test("activity economics: event-time nominal ignores copied tool usage; standalone usage remains unknown and invoices stay context", () => {
	const cfg = spendCfg(join(TMP, "activity-economics"));
	const ts = cur.from + 10;
	const r = run({ id: "activity", kind: "main", startedAt: ts, lastWriteAt: ts, cost: 3, messages: [{ role: "assistant", messageKey: "a", cost: 3, ts, text: "" }] });
	const first: TraceEvent = { kind: "toolCall", runId: r.id, ts, tool: "read", messageKey: "a", usage: usageEvent("model-a", ts).usage };
	const trace: TraceEvent[] = [first, { kind: "toolCall", runId: r.id, ts, tool: "edit", messageKey: "a", usage: first.usage },
		{ ...usageEvent("model-a", ts), messageKey: "a" }, usageEvent("model-a", ts), usageEvent("free", ts), usageEvent("no-price", ts), usageEvent("model-a", null)];
	const prep = prepareActivity(cfg, prepareLedger([r], [], null), new Map([[r, trace]]));
	const view = activityWindow(prep, cur.from, cur.to);
	const economics = spendEconomics(cfg, trace, [
		{ type: "charge", id: "a", account: "shared", amount: 7, currency: "EUR", source: "invoice", kind: "marginal", ts },
		{ type: "charge", id: "b", account: "other", amount: 1, currency: "USD", source: "receipt", kind: "marginal", ts },
	], cur);
	expect(view.recorded).toBe(3);
	expect(view.nominal).toBe(economics.nominal.amount);
	expect(view.nominal).toBe(4);
	expect(view.buckets.find(b => b.category === "investigation")!).toMatchObject({ recorded: 1.5, nominal: 1, callShare: 0.5, recordedShare: 0.5, nominalShare: 0.25 });
	expect(view.buckets.find(b => b.category === "unknown")!.nominal).toBe(2);
	expect(view.coverage).toMatchObject({ nominalPriced: 3, nominalMissing: 1, nominalUndated: 1, assistantUnits: 1, pricedUnits: 1 });
	expect(economics.fixed).toHaveLength(1);
	expect(economics.charges.map(e => e.currency)).toEqual(["EUR", "USD"]);
	expect(JSON.stringify(view)).not.toContain("invoice");
});
test("activity economics: all missing and empty are null; explicit zero is priced but has no share denominator", () => {
	const cfg = spendCfg(join(TMP, "activity-missing"));
	const r = run({ id: "missing", kind: "main", startedAt: cur.from, lastWriteAt: cur.from, messages: [{ role: "assistant", cost: null, ts: cur.from, text: "", messageKey: "a" }] });
	for (const model of ["no-price", "free"]) {
		const prep = prepareActivity(cfg, prepareLedger([r], [], null), new Map([[r, [usageEvent(model, cur.from)]]]));
		const view = activityWindow(prep, cur.from, cur.to);
		expect(view.nominal).toBe(model === "free" ? 0 : null);
		expect(view.coverage).toMatchObject({ missingUnits: 1, pricedUnits: 0, nominalMissing: model === "free" ? 0 : 1, nominalPriced: model === "free" ? 1 : 0 });
		expect(view.buckets.every(b => b.nominalShare === null && b.recordedShare === null)).toBe(true);
		expect(activityWindow(prep, cur.to, cur.to + 10).nominal).toBeNull();
	}
});
test("activity economics: sub entered in previous window retains recorded valuation there, later nominal stays event-dated", () => {
	const cfg = spendCfg(join(TMP, "activity-sub-window"));
	const entry = cur.from - 1;
	const ts = cur.from + 1;
	const r = run({ id: "prior", kind: "sub", cost: 6, startedAt: entry, lastWriteAt: ts, messages: [{ role: "user", cost: 0, text: "", ts: entry }] });
	const trace: TraceEvent[] = [{ kind: "toolCall", runId: r.id, ts, tool: "read", messageKey: "a", usage: { ...usageEvent("model-a", ts).usage!, cost: 6 } },
		{ ...usageEvent("model-a", ts), messageKey: "a" }];
	const prep = prepareActivity(cfg, prepareLedger([r], [], null), new Map([[r, trace]]));
	const current = activityWindow(prep, cur.from, cur.to);
	const prior = activityWindow(prep, cur.from - DAY, cur.from);
	expect(current).toMatchObject({ recorded: 0, calls: 0, nominal: 2 });
	expect(prior).toMatchObject({ recorded: 6, calls: 1, nominal: null });
	expect(current.buckets.find(b => b.category === "investigation")!.nominal).toBe(2);
});
test("activity guard logs: legacy/Main-tagged repeated refusals have counts but never create prices or nearby joins", () => {
	const text = `${iso(NOW - 10)} BLOCK refusal\n${iso(NOW - 9)} [main] BLOCK refusal\n${iso(NOW - 8)} [main] BLOCK refusal`;
	expect(parseBlocks(text)).toHaveLength(3);
	const cfg = spendCfg(join(TMP, "activity-blocks"));
	const r = run({ id: "blocked", kind: "main", lastWriteAt: NOW - 10, messages: [{ role: "assistant", cost: 4, ts: NOW - 10, text: "BLOCK refusal" }] });
	const view = activityWindow(prepareActivity(cfg, prepareLedger([r], [], null), new Map()), cur.from, cur.to);
	expect(view.recorded).toBe(4);
	expect(view.buckets.find(b => b.category === "unknown")!.recorded).toBe(4);
	expect(view.overlays.waste).toEqual({ calls: 0, recorded: 0 });
});

test("spendEconomics: overlapping models on one subscription share one fixed fee; charges keep currency and source", () => {
	const cfg = spendCfg(join(TMP, "home-spend1"));
	const events = [
		{ type: "charge", id: "inv1", account: "shared", amount: 3.5, currency: "EUR", source: "invoice-1", ts: cur.from + 100, kind: "marginal" },
		{ type: "charge", id: "free1", account: "other", amount: 0, currency: "USD", source: "receipt-0", ts: cur.from + 100, kind: "marginal" },
		{ type: "charge", id: "bad", account: "shared", amount: -5, currency: "EUR", source: "nope", ts: cur.from + 100, kind: "marginal" },
		{ type: "charge", id: "old", account: "shared", amount: 9, currency: "EUR", source: "invoice-0", ts: cur.from - 100, kind: "marginal" },
	];
	const view = spendEconomics(cfg, [usageEvent("p/model-a", cur.from + 50), usageEvent("model-b", cur.from + 60, 500_000)], events, cur);
	expect(view.nominal).toMatchObject({ amount: 3, currency: "USD", priced: 2, missing: 0, undated: 0, source: "traces.provider.prices" });
	expect(view.fixed).toEqual([{ account: "shared", from: cur.from + 10, to: cur.to + 10, amount: 20, currency: "EUR", source: "quota.accounts", partial: true }]);
	expect(view.charges.map((e) => e.id)).toEqual(["inv1", "free1"]);
	const lines = spendLines(view);
	expect(lines[0]).toContain("USD 3.000000");
	expect(lines).toContain("Recorded marginal spend: EUR 3.50 account shared (invoice-1; id inv1)");
	expect(lines).toContain("Recorded marginal spend: USD 0.00 account other (receipt-0; id free1)");
	expect(lines.some((l) => l.startsWith("Configured fixed expense: EUR 20.00"))).toBe(true);
	expect(lines.at(-1)).toContain("invoice coverage unknown");
});

test("spendEconomics: missing prices and undated usage stay explicit; all-missing nominal is unknown, free usage is 0", () => {
	const cfg = spendCfg(join(TMP, "home-spend2"));
	const mixed = spendEconomics(cfg, [usageEvent("model-a", cur.from + 1), usageEvent("no-price", cur.from + 1), usageEvent("model-a", null)], [], cur);
	expect(mixed.nominal).toMatchObject({ amount: 2, priced: 1, missing: 1, undated: 1 });
	const none = spendEconomics(cfg, [usageEvent("no-price", cur.from + 1)], [], cur);
	expect(none.nominal.amount).toBeNull();
	expect(spendLines(none)[0]).toContain("unknown");
	const free = spendEconomics(cfg, [usageEvent("free", cur.from + 1)], [], cur);
	expect(free.nominal).toMatchObject({ amount: 0, priced: 1, missing: 0 });
});

test("spendEconomics: a recorded fixed charge replaces the configured fee; a pre-window period is partial with no proration", () => {
	const cfg = spendCfg(join(TMP, "home-spend3"));
	cfg.quota.accounts = { shared: { currency: "EUR", fixed_fee: 20, periods: [{ from: cur.from - 1000, to: cur.from + 1000 }] } };
	const partial = spendEconomics(cfg, [], [], cur);
	expect(partial.fixed).toEqual([{ account: "shared", from: cur.from - 1000, to: cur.from + 1000, amount: 0, currency: "EUR", source: "quota.accounts", partial: true }]);
	expect(spendLines(partial).some((l) => l.includes("partial period; no proration"))).toBe(true);
	const recorded = spendEconomics(cfg, [], [
		{ type: "charge", id: "fix1", account: "shared", amount: 20, currency: "EUR", source: "bank", ts: cur.from + 5, kind: "fixed", from: cur.from - 1000, to: cur.from + 1000 },
	], cur);
	expect(recorded.fixed).toEqual([]);
	expect(recorded.charges.map((e) => e.id)).toEqual(["fix1"]);
});

test("spendEconomics: the newest record per charge id wins", () => {
	const cfg = spendCfg(join(TMP, "home-spend4"));
	const view = spendEconomics(cfg, [], [
		{ type: "charge", id: "dup", account: "a", amount: 1, currency: "USD", source: "first", ts: cur.from + 1, kind: "marginal" },
		{ type: "charge", id: "dup", account: "a", amount: 2, currency: "USD", source: "correction", ts: cur.from + 2, kind: "marginal" },
	], cur);
	expect(view.charges).toHaveLength(1);
	expect(view.charges[0]).toMatchObject({ amount: 2, source: "correction" });
});

test("metrics charge records explicit evidence (incl. zero) and refuses incomplete flags without appending", () => {
	const cfg = spendCfg(join(TMP, "home-charge"));
	const log = spyOn(console, "log").mockImplementation(() => {});
	const err = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(recordCharge(cfg, ["--id", "z", "--account", "shared", "--amount", "0", "--currency", "USD", "--source", "receipt"], cur.from + 1)).toBe(0);
		expect(recordCharge(cfg, ["--id", "x", "--account", "shared", "--currency", "USD", "--source", "receipt"], cur.from + 1)).toBe(2);
		expect(recordCharge(cfg, ["--id", "f", "--account", "shared", "--amount", "20", "--currency", "EUR", "--source", "bank", "--fixed", "--from", "1"], cur.from + 1)).toBe(2);
	} finally {
		log.mockRestore();
		err.mockRestore();
	}
	const recorded = readMetricEvents(cfg).filter((e) => e.type === "charge");
	expect(recorded).toHaveLength(1);
	expect(recorded[0]).toMatchObject({ id: "z", amount: 0, kind: "marginal" });
});

test("report carries recorded charges through the spend fallback when no usage source is supplied", () => {
	const cfg = spendCfg(join(TMP, "home-spendreport"));
	cfg.metrics.report_days = DAYS;
	appendMetric(cfg, { type: "charge", id: "inv9", account: "shared", amount: 4, currency: "EUR", source: "invoice-9", ts: NOW - 100, kind: "marginal" });
	const source = { listRuns: () => [], mainSession: () => null } as unknown as RunSource;
	const r = buildReport(cfg, source, DAYS, NOW);
	expect(r.text).toContain("Recorded marginal spend: EUR 4.00 account shared (invoice-9; id inv9)");
	expect(r.text).toContain("Nominal usage: unknown");
});
