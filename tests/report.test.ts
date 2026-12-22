// Weekly report self-grading (src/core/report.ts, plan 20261027_1430 P6): silent failures, suspected
// false blocks, per-kind dismiss rates and the noisy-detector rule. All counts are per window.

import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncidentView } from "../src/core/incidents.ts";
import { flipRows, topFlipFiles, type EpisodeKey } from "../src/core/report.ts";
import { kindStats, m7, noisyDetectors, silentFailures } from "../src/core/report.ts";
import { loadConfig } from "../src/core/config.ts";
import { buildReport } from "../src/core/report.ts";
import type { ActivityWindow } from "../src/core/results.ts";
import type { RunSource } from "../src/core/adapter.ts";

// P3: activity rendering in the weekly report (plan 20261213_0505).
const activityFixture = (over: Partial<ActivityWindow> = {}): ActivityWindow => ({
	from: 1_000_000_000 - 7 * 86400,
	to: 1_000_000_000,
	buckets: ["routine-compliance", "verification", "implementation", "investigation", "steering", "unknown"].map(category => ({
		category,
		calls: 0,
		recorded: 0,
		nominal: null,
		callShare: null,
		recordedShare: null,
		nominalShare: null,
	})),
	calls: 4,
	recorded: 12,
	nominal: 9,
	nominalCurrency: "USD",
	undated: { recorded: 0, calls: 0, assistantUnits: 0 },
	ownership: { direct: 8, estimated: 4, unattributed: 0, overhead: 2 },
	confidence: {
		recorded: { units: 2, recorded: 8 },
		estimated: { units: 2, recorded: 4 },
		unknown: { units: 0, recorded: 0 },
	},
	coverage: {
		historyFrom: 0,
		retainedAttempts: 2,
		attempts: 2,
		traceCoveredAttempts: 2,
		assistantUnits: 4,
		pricedUnits: 4,
		missingUnits: 0,
		nominalPriced: 2,
		nominalMissing: 0,
		nominalUndated: 0,
		reasons: {},
	},
	overlays: {
		repository: { product: 10, maintenance: 2, unknown: 0 },
		abandoned: 0,
		abandonmentUnknown: 12,
		recovery: 0,
		recoveryUnknown: 0,
		waste: { calls: 0, recorded: 0 },
	},
	...over,
} as ActivityWindow);

test("activity section renders current→prior calls, recorded and nominal valuation, shares, confidence and coverage", () => {
	const home = mkdtempSync(join(tmpdir(), "report-activity-"));
	const cfg = loadConfig({ home });
	const source = { listRuns: () => [], mainSession: () => null } as unknown as RunSource;
	const act = activityFixture();
	const r = buildReport(cfg, source, 7, 1_000_000_000, undefined, undefined, undefined, { cur: act, prev: act });
	expect(r.text).toContain("Activity / orchestration overhead");
	expect(r.text).toContain("| activity | calls (share) current → prior |");
	expect(r.text).toContain("current [");
	expect(r.text).toContain("ownership: direct");
	expect(r.text).toContain("overhead subset");
	expect(r.text).toContain("non-additive overlays");
	expect(r.text).toContain("recorded valuation");
	expect(r.text).toContain("nominal valuation");
	rmSync(home, { recursive: true, force: true });
});

test("overhead subset appears in ownership and activity is absent when not supplied", () => {
	const home = mkdtempSync(join(tmpdir(), "report-overhead-"));
	const cfg = loadConfig({ home });
	const source = { listRuns: () => [], mainSession: () => null } as unknown as RunSource;
	expect(buildReport(cfg, source, 7, 1_000_000_000).text).not.toContain("Activity / orchestration overhead");
	const act = activityFixture({ ownership: { direct: 8, estimated: 4, unattributed: 0, overhead: 3 } });
	const r = buildReport(cfg, source, 7, 1_000_000_000, undefined, undefined, undefined, { cur: act, prev: act });
	expect(r.text).toContain("overhead subset 3.000000");
	rmSync(home, { recursive: true, force: true });
});

const W = { from: 1000, to: 2000 };
const NOISY = { noisy_min: 5, noisy_ratio: 0.5 };

function inc(id: string, kind: string, ts: number, resolution: IncidentView["resolution"] = null, source: IncidentView["source"] = "realtime"): IncidentView {
	return { id, fingerprint: id, source, kind, summary: id, evidence: "", ts, count: 1, lastSeen: ts, resolution, proposal: null };
}

/** `n` incidents of `kind` inside the window, each dismissed with reason "reason <i>". */
function dismissed(n: number, kind: string): IncidentView[] {
	return Array.from({ length: n }, (_, i) => inc(`${kind}${i}`, kind, 1100 + i, { type: "dismiss", id: `${kind}${i}`, why: `reason ${i}` }));
}

/** `n` incidents of `kind` inside the window, still open. */
function open(n: number, kind: string): IncidentView[] {
	return Array.from({ length: n }, (_, i) => inc(`${kind}o${i}`, kind, 1500 + i));
}

test("silent failures count only watch-source incidents opened in the window", () => {
	const incidents = [
		inc("w1", "job-stale", 1100, null, "watch"),
		inc("w2", "unit-failed", 1900, null, "watch"),
		inc("w0", "job-stale", 900, null, "watch"),
		inc("r1", "owner-correction", 1100),
	];
	expect(silentFailures(incidents, W)).toBe(2);
	expect(silentFailures(incidents, { from: 0, to: 1000 })).toBe(1);
});

test("M7 suspected false blocks = D8 incidents in the window + false-alarm events in the window", () => {
	const incidents = [inc("b1", "block-then-bypass", 1100), inc("b2", "block-then-bypass", 1900), inc("b0", "block-then-bypass", 900), inc("x", "owner-correction", 1100)];
	expect(m7(incidents, 2, W)).toBe(4);
	expect(m7(incidents, 0, { from: 0, to: 1000 })).toBe(1);
});

test("per-kind rates count opened, planned and dismissed inside the window only", () => {
	const incidents = [
		inc("a", "owner-correction", 1100, { type: "dismiss", id: "a", why: "not a bug" }),
		inc("b", "owner-correction", 1200, { type: "dismiss", id: "b", why: "fine" }),
		inc("c", "owner-correction", 1300, { type: "plan", id: "c", plan: "p" }),
		inc("d", "owner-correction", 1400),
		inc("old", "owner-correction", 500, { type: "dismiss", id: "old", why: "x" }),
	];
	const [s] = kindStats(incidents, W);
	expect(s).toMatchObject({ kind: "owner-correction", opened: 4, planned: 1, fixed: 0, dismissed: 2, dismissRate: 0.5 });
});

test("per-kind fixed counts a fixed resolution the same way M6 does", () => {
	const incidents = [
		inc("a", "tool-crash", 1100, { type: "fixed", id: "a", plan: "p", ts: 1500 }),
		inc("b", "tool-crash", 1200, { type: "plan", id: "b", plan: "p" }),
		inc("c", "tool-crash", 1300, { type: "dismiss", id: "c", why: "no" }),
		inc("old", "tool-crash", 500, { type: "fixed", id: "old", plan: "p", ts: 600 }),
	];
	expect(kindStats(incidents, W)[0]).toMatchObject({ kind: "tool-crash", opened: 3, planned: 1, fixed: 1, dismissed: 1 });
});

test("noisy detector fires at the threshold and stays off below it", () => {
	// 5 opened, 3 dismissed: at noisy_min and at noisy_ratio (0.6 >= 0.5) -> fires
	const on = noisyDetectors([...dismissed(3, "d4"), ...open(2, "d4")], W, NOISY);
	expect(on).toHaveLength(1);
	expect(on[0]!.kind).toBe("noisy-detector");
	expect(on[0]!.summary).toBe("noisy detector: d4 (3/5 dismissed)");

	// 4 opened: below noisy_min -> off, however high the rate
	expect(noisyDetectors([...dismissed(3, "d4"), ...open(1, "d4")], W, NOISY)).toEqual([]);

	// 5 opened, 2 dismissed: rate 0.4 < 0.5 -> off
	expect(noisyDetectors([...dismissed(2, "d4"), ...open(3, "d4")], W, NOISY)).toEqual([]);
});

test("noisy detector evidence carries the 3 latest dismiss reasons", () => {
	const incidents = [
		...Array.from({ length: 4 }, (_, i) => inc(`d${i}`, "d4", 1100 + i * 100, { type: "dismiss", id: `d${i}`, why: `reason ${i}` })),
		inc("open", "d4", 1500),
	];
	const [f] = noisyDetectors(incidents, W, NOISY);
	expect(f!.summary).toBe("noisy detector: d4 (4/5 dismissed)");
	expect(f!.evidence).toContain("reason 3");
	expect(f!.evidence).toContain("reason 2");
	expect(f!.evidence).toContain("reason 1");
	expect(f!.evidence).not.toContain("reason 0");
});

// P5b: per agent and per plan "bad flips this week / episodes", and the files bad work touched.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function flip(episode: string, ts: number): { episode: string; ts: number } {
	return { episode, ts };
}

function key(id: string, agent: string, plan: string): EpisodeKey {
	return { id, agent, plan };
}

test("flip rows count flips in the window over episodes, per agent and per plan", () => {
	const flips = [flip("a:p:P1", 1100), flip("a:q:P2", 900), flip("b:p:P1", 1200)];
	const episodes = [key("a:p:P1", "a", "p"), key("a:q:P2", "a", "q"), key("b:p:P1", "b", "p"), key("b:p:P2", "b", "p")];
	const r = flipRows(flips, episodes, W);
	expect(r.agents).toEqual([
		{ key: "a", flips: 1, episodes: 2 },
		{ key: "b", flips: 1, episodes: 2 },
	]);
	expect(r.plans).toEqual([
		{ key: "p", flips: 2, episodes: 3 },
		{ key: "q", flips: 0, episodes: 1 },
	]);
});

test("flip rows sort by flips then episodes then key, outside-window flips do not count", () => {
	const flips = [flip("b:p:P1", 1500), flip("a:p:P1", 900), flip("a:p:P1", 800)];
	const episodes = [key("a:p:P1", "a", "p"), key("b:p:P1", "b", "p")];
	const r = flipRows(flips, episodes, W);
	expect(r.agents).toEqual([
		{ key: "b", flips: 1, episodes: 1 },
		{ key: "a", flips: 0, episodes: 1 },
	]);
	expect(r.plans).toEqual([{ key: "p", flips: 1, episodes: 2 }]);
});

test("top files lists at most three most-touched files of flipped work", () => {
	const repo = join(mkdtempSync(join(tmpdir(), "ns-report-flip-")), "repo");
	dirs.push(repo);
	mkdirSync(join(repo, "src"), { recursive: true });
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	writeFileSync(join(repo, "src/one.ts"), "one\n");
	writeFileSync(join(repo, "src/two.ts"), "two\n");
	git("add", "-A");
	git("commit", "-qm", "first");
	const sha1 = git("rev-parse", "HEAD").trim();
	writeFileSync(join(repo, "src/three.ts"), "three\n");
	git("add", "-A");
	git("commit", "-qm", "second");
	const sha2 = git("rev-parse", "HEAD").trim();
	const events = [
		{ type: "accept", agent: "a", plan: "p", phase: "P1", repo, commits: [sha1] },
		{ type: "accept", agent: "b", plan: "p", phase: "P1", repo, commits: [sha2, sha1] },
	];
	const files = topFlipFiles([flip("a:p:P1", 1100), flip("b:p:P1", 1200)], events);
	// src/one.ts twice; src/two.ts and src/three.ts once each, then by name
	expect(files).toEqual(["src/one.ts", "src/two.ts", "src/three.ts"]);
});
