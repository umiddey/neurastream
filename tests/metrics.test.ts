import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Run, RunSource, TraceEvent } from "../src/core/adapter.ts";
import { loadConfig } from "../src/core/config.ts";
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
	type Inputs,
} from "../src/core/metrics.ts";
import { featuresCmd, recordCharge, recordCi, recordFalseAlarm, recordRule, releasesCmd, reportCmd } from "../src/cli/metrics.ts";
import { buildReport, m6 } from "../src/core/report.ts";
import { activityWindow, prepareActivity, prepareLedger } from "../src/core/results.ts";
import type { IncidentView } from "../src/core/incidents.ts";
import { buildHandoff, noteRequest } from "../src/core/rollover.ts";
import { metricsDueLine } from "../src/core/main-start.ts";

const TMP = mkdtempSync(join(tmpdir(), "metrics-"));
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
		],
	});
	const sub = run({ id: "s", kind: "sub", lastWriteAt: NOW - 100, messages: [{ role: "user", cost: 0, ts: null, text: "no" }] });
	const patterns = ["\\bno\\b", "wrong"].map((p) => new RegExp(p, "i"));
	expect(m4([main, sub], cur, patterns)).toEqual({ users: 2, corrections: 1, questions: 1 });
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
