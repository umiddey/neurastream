// Results (plan 20261025_2148 P1+P2): message timestamps through the omp mapper, then the
// feature ledger — plans found with the queue's walkers, chains via Goal stems, Main message
// cost bucketed per hour and split over the plans that hour names. Fixtures only; the live
// setup is never read.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ompRunSource } from "../src/adapters/omp/sessions.ts";
import type { Run, RunMessage, TraceEvent } from "../src/core/adapter.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { activityWindow, attributeCosts, chains, chainTimeline, closeTime, featuresReport, gatherTags, loadPlans, prepareActivity, prepareLedger, prepareReplayResults, registryTags, releasesReport, replayResults, toolActivity, verifiedCloses, type PlanNode, type ActivityAttempt, type ActivityCategory } from "../src/core/results.ts";
import { MultiRunSource } from "../src/core/adapter.ts";
import { appendMetric, type Ev } from "../src/core/metrics.ts";
import { realish } from "../src/core/queue/lib.ts";
import type { IncidentView } from "../src/core/incidents.ts";

const TMP = mkdtempSync(join(tmpdir(), "ns-results-"));
const HOME = join(TMP, "home");
const REPO = join(TMP, "proj");
const NSREPO = join(TMP, "nsrepo");
const PLANS = join(REPO, "docs/plans");
const ARCHIVE = join(PLANS, "archive");
const SESSIONS = join(TMP, "sessions");
const PROJ = join(SESSIONS, "-proj");
const AGENT = join(HOME, "agent");

// The caller's shell may export live QUEUE_* (omp's plugin does, to every child); the sandbox
// must win, so the saved vars are restored at the end.
const queueEnvBefore = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
afterAll(() => {
	// The snapshot above is empty under the deletion-only preload (it deletes every inherited
	// QUEUE_* before any module loads), so delete what the runs below apply, not just the
	// snapshot's keys, then put the snapshot back — else the sandbox paths leak into later files.
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, queueEnvBefore);
	rmSync(TMP, { recursive: true, force: true });
});

mkdirSync(ARCHIVE, { recursive: true });
mkdirSync(NSREPO, { recursive: true });
mkdirSync(join(NSREPO, "docs/plans"), { recursive: true });
mkdirSync(join(HOME, ".config/neurastream"), { recursive: true });
mkdirSync(AGENT, { recursive: true });
mkdirSync(PROJ, { recursive: true });
writeFileSync(
	join(HOME, ".config/neurastream/config.yml"),
	`paths:
  home: "${HOME}"
  work_roots: ["${TMP}"]
  agent_dir: "${AGENT}"
  queue_index: "${join(AGENT, "INDEX.md")}"
  blockers: "${join(AGENT, "blockers")}"
  queue_state: "${join(HOME, "state")}"
  subagents: "${join(AGENT, "notes/subagents.md")}"
  cancelled: "${join(AGENT, "CANCELLED.md")}"
  unlock: "${join(AGENT, ".guard-unlock")}"
  guard_log: "${join(HOME, "main-guard.log")}"
  plan_guard_log: "${join(HOME, "plan-guard.log")}"
adapter:
  name: omp
  sessions: "${SESSIONS}"
  pins: "${join(AGENT, "pins")}"
  extensions: "${join(AGENT, "ext")}"
`,
);
const CFG: Config = loadConfig({ home: HOME, env: {} });

function planText(title: string, goal: string[], status: "open" | "complete" | "cancelled", progress: string[]): string {
	return [
		`# ${title}`,
		"Summary: short summary",
		"",
		"## Goal",
		...goal.map(g => `- ${g}`),
		"",
		"## Forbidden",
		"- never push",
		"",
		"## Blockers",
		"- no-push",
		"",
		"## Phases",
		"- [x] P1 done — verify: `true`",
		"",
		"## Done check",
		"`true`",
		"",
		"## Progress",
		`Status: ${status}`,
		...progress,
		"",
	].join("\n");
}

const ALPHA = "20261025_0900_alpha";
const FIX = "20261026_1112_fix_alpha";
const GAMMA = "20261027_1213_gamma";
const NS2 = "20261024_1414_ns2";
const OLD = "20261020_0800_old";
const NS = "20261022_1010_ns";

writeFileSync(join(PLANS, `${ALPHA}.md`), planText("Alpha", ["build the alpha widget"], "complete", ["- 2026-10-26 12:00 CEST Main: alpha shipped. Findings: none"]));
writeFileSync(join(PLANS, `${FIX}.md`), planText("Fix alpha", [`fix ${ALPHA}: the widget leaked`], "open", ["- 2026-10-27 12:00 CET Main: fix in review. Findings: none"]));
writeFileSync(join(PLANS, `${GAMMA}.md`), planText("Gamma", ["gamma without links"], "open", ["- still going"]));
writeFileSync(join(ARCHIVE, `${OLD}.md`), planText("Old", ["long done"], "complete", ["- 2026-10-21 09:00 CEST Main: old done. Findings: none"]));
// Progress archives and files without a plan stamp are not plans.
writeFileSync(join(ARCHIVE, "20261019_1200_old-progress.md"), "# Progress archive\n\n- 2026-10-19 08:00 X: noise\n");
writeFileSync(join(PLANS, "CANCELLED.md"), "# Cancelled\n");
writeFileSync(join(NSREPO, "docs/plans", `${NS}.md`), planText("Ns", ["engine work"], "complete", ["- 2026-10-20 10:00 CEST Main: ns done. Findings: none"]));

// Real repos live outside TMP: it is a work root, and loadPlans would list their plans.
const PROOF = realpathSync(mkdtempSync(join(tmpdir(), "closure-proof-")));
afterAll(() => rmSync(PROOF, { recursive: true, force: true }));

test("overnight closure requires historical complete archive and locally reachable accepted commits", () => {
	const repo = join(PROOF, "closure-proof"), stem = "20261213_0405_delivery", file = join(repo, "docs/plans", `${stem}.md`);
	mkdirSync(join(repo, "docs/plans/archive/202612"), { recursive: true });
	const who = ["-c", "user.email=t@t", "-c", "user.name=t"];
	git(["init", "-q", "--initial-branch=trunk"], repo);
	writeFileSync(file, planText("Delivery", ["build"], "complete", ["- 2026-12-13 01:00 Main: complete. Findings: none"]));
	git(["add", "docs/plans"], repo);
	git([...who, "commit", "-qm", "implementation"], repo, ["2026-12-13T01:00:00Z", "2026-12-13T01:00:00Z"]);
	const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout!.trim();
	const archive = join(repo, "docs/plans/archive/202612", `${stem}.md`);
	git(["mv", file, archive], repo);
	git([...who, "commit", "-qm", `chore(plans): archive ${stem}.md (done check passed)`], repo, ["2026-12-13T02:00:00Z", "2026-12-13T02:00:00Z"]);
	git(["update-ref", "refs/remotes/test/trunk", "HEAD"], repo);
	git(["symbolic-ref", "refs/remotes/test/HEAD", "refs/remotes/test/trunk"], repo);
	const node: PlanNode = { stem, file: archive, repo, parents: [], ambiguous: [], archived: true, closed: true, closedAt: 9999999999, progress: [] };
	const ts = Date.parse("2026-12-13T02:00:00Z") / 1000;
	const accept = { type: "accept", agent: "worker", launchStart: ts - 4000, plan: file, phase: "P1", ts: ts - 3000, commits: [commit] };
	expect(verifiedCloses([node, node], [accept, accept])).toEqual([{ key: `${realish(repo)}/${stem}`, ts, reason: null, commits: [commit] }]);
	for (const events of [[], [{ ...accept, type: "validate", commits: [] }], [{ ...accept, commits: ["deadbeef"] }],
		[{ ...accept, commits: [commit, "not-a-commit"] }], [{ ...accept, ts: ts + 1 }]]) {
		expect(verifiedCloses([node], events)[0]?.ts).toBeNull();
	}
	writeFileSync(archive, planText("Delivery", ["build"], "complete", ["- 2099-01-01 00:00 Main: later progress. Findings: none"]));
	expect(verifiedCloses([node], [accept])[0]?.ts).toBe(ts);
	expect(verifiedCloses([{ ...node, repo: join(TMP, "not-a-repo") }], [accept])[0]?.ts).toBeNull();
	git(["symbolic-ref", "--delete", "refs/remotes/test/HEAD"], repo);
	expect(verifiedCloses([node], [accept])[0]?.reason).toContain("remote-default");
	git(["symbolic-ref", "refs/remotes/test/HEAD", "refs/remotes/test/trunk"], repo);
	const shallow = join(PROOF, "shallow-proof");
	git(["clone", "-q", "--depth=1", `file://${repo}`, shallow], TMP);
	expect(verifiedCloses([{ ...node, repo: shallow, file: join(shallow, "docs/plans", `${stem}.md`) }], [accept])[0]?.reason).toContain("shallow");
});

test("archive-only, cancelled historical content and CI/worker success never prove delivery", () => {
	for (const status of ["cancelled", "complete"] as const) {
		const repo = join(PROOF, `not-delivered-${status}`), stem = "20261213_0405_no_delivery", file = join(repo, "docs/plans", `${stem}.md`);
		mkdirSync(join(repo, "docs/plans/archive"), { recursive: true });
		git(["init", "-q"], repo);
		writeFileSync(file, planText("No delivery", [], status, []));
		git(["add", "."], repo);
		git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "impl"], repo);
		const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout!.trim();
		git(["mv", file, join(repo, "docs/plans/archive", `${stem}.md`)], repo);
		git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", status === "cancelled" ? `chore(plans): archive ${stem}.md (done check passed)` : "archive only"], repo);
		git(["update-ref", "refs/remotes/test/trunk", "HEAD"], repo);
		git(["symbolic-ref", "refs/remotes/test/HEAD", "refs/remotes/test/trunk"], repo);
		const node = tlNode(stem, repo, []);
		expect(verifiedCloses([node], [{ type: "accept", plan: file, commits: [commit], ts: 1 }])[0]?.ts).toBeNull();
		const prep = prepareReplayResults([{ ...fakeRun("success", "sub", 2, []), plan: file, startedAt: 10, endedAt: 20 }], [node], [{ type: "ci", repo, ts: 20 }], [], null);
		expect(replayResults(prep, { from: 0, to: 100 }).closures).toBe(0);
	}
});

test("overnight costs conserve 3B buckets and separate failed from explicitly abandoned, without future replacement leakage", () => {
	const repo = realish(join(TMP, "cost-proof")), stem = "20261213_0405_cost", file = `${repo}/docs/plans/${stem}.md`;
	const failed = { ...fakeRun("failed", "sub", 2, [msg("user", 0, 10, "")]), plan: file, phase: "P1", launchStart: 10, startedAt: 10, endedAt: 30, status: "died" as const };
	const unnamed = { ...fakeRun("unknown", "sub", 1, [msg("user", 0, 15, "")]), startedAt: 15 };
	const main = fakeRun("main", "main", 1, [msg("assistant", 1, 20, stem), msg("assistant", 4, null, "undated"), { role: "assistant", cost: null, ts: 25, text: "" }]);
	const replacement = { ...failed, id: "retry", launchStart: 110, startedAt: 110, endedAt: 140, status: "done" as const, cost: 3, messages: [msg("user", 0, 110, "")] };
	const cancel = { type: "discard", agent: "failed", launchStart: 10, plan: file, phase: "P1", ts: 40 };
	const accept = { type: "accept", agent: "retry", launchStart: 110, plan: file, phase: "P1", ts: 150, commits: ["abc"] };
	const prep = prepareReplayResults([failed, unnamed, main, replacement], [tlNode(stem, repo, []), tlNode(stem, `${repo}-other`, [])], [cancel, accept], [], null);
	const early = replayResults(prep, { from: 0, to: 100 });
	expect(early.costs.direct + early.costs.estimated + early.costs.unattributed).toBe(early.costs.spend);
	expect(early.costs.undated).toBe(4);
	expect(early.costs.missingPrices).toBe(1);
	expect(early.failedAttemptCost).toBe(2);
	expect(early.outcomeCosts.abandoned).toBe(2);
	expect(replayResults(prep, { from: 0, to: 200 }).outcomeCosts.abandoned).toBe(0);
	const unjudged = prepareReplayResults([failed], [tlNode(stem, repo, [])], [], [], null);
	expect(replayResults(unjudged, { from: 0, to: 100 }).outcomeCosts).toMatchObject({ failed: 2, abandoned: 0 });
});

test("overnight regressions require exact delivered-plan evidence and dated labels; validation is not delivery", () => {
	const repo = realish(join(TMP, "regression-proof")), stem = "20261213_0405_feature", plan = `${repo}/docs/plans/${stem}.md`;
	const worker = { ...fakeRun("worker", "sub", 2, []), launchStart: 10, plan, phase: "P1", startedAt: 10, endedAt: 40 };
	const accept = { type: "accept", agent: "worker", launchStart: 10, plan, phase: "P1", ts: 40, commits: ["abcdef12"] };
	const fixes = { ...accept, ts: 80, fixes: [plan] };
	const mention = { id: "mention", fingerprint: "mention", kind: "bug", source: "main" as const, summary: `maybe ${stem}`,
		evidence: "", ts: 70, lastSeen: 70, count: 1, resolution: null, proposal: null };
	const prep = prepareReplayResults([worker], [tlNode(stem, repo, []), tlNode(stem, `${repo}-other`, [])],
		[accept, fixes, fixes, { ...accept, type: "validate", ts: 90, commits: [] }], [mention], null);
	prep.closures = [{ key: `${repo}/${stem}`, ts: 50, reason: null, commits: ["abcdef12"] }];
	const episode = prep.episodes[0]!.id;
	prep.labels = [
		{ episode, label: "good", ts: 55 },
		{ episode, label: "bad", ts: 85 },
		{ episode, label: "bad", ts: 85 },
	] as never[];
	expect(replayResults(prep, { from: 0, to: 80 })).toMatchObject({ closures: 1, regressions: 0, ambiguousRegressions: 1, validations: 0 });
	expect(replayResults(prep, { from: 0, to: 100 })).toMatchObject({ closures: 1, regressions: 2, ambiguousRegressions: 1, validations: 1 });
	expect(replayResults(prep, { from: 80, to: 100 }).regressions).toBe(2);
	// Repeating a bad label is not a new good-to-bad flip in a later night.
	expect(replayResults(prep, { from: 86, to: 100 }).regressions).toBe(0);
	prep.closures = [{ key: `${repo}-other/${stem}`, ts: 50, reason: null, commits: ["fedcba98"] }];
	expect(replayResults(prep, { from: 0, to: 100 }).regressions).toBe(0);
	const validation = prepareReplayResults([worker], [tlNode(stem, repo, [])], [{ ...accept, type: "validate", commits: [] }], [], null);
	expect(replayResults(validation, { from: 0, to: 100 })).toMatchObject({ closures: 0, validations: 1 });
});

/** Fixture charge-bearing tool part; copied usage is intentional. */
function activityTool(key: string | undefined, tool: string, cost: number | null = 6, command?: string, ts: number | null = 100): TraceEvent {
	return { kind: "toolCall", ts, runId: "activity", messageKey: key, tool, args: command ? { command } : { path: "x" },
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost } };
}
/** Prepare one fixture attempt without touching history. */
function activityFixture(run: Run, trace: TraceEvent[]): ActivityAttempt {
	return prepareActivity(CFG, prepareLedger([run], [], null), new Map([[run, trace]])).attempts[0]!;
}
/** Sum a partition, including unknown valuation. */
function activityAmounts(attempt: ActivityAttempt) {
	const amounts: Record<string, number> = {};
	for (const u of attempt.units) for (const s of u.shares) amounts[s.category] = (amounts[s.category] ?? 0) + (u.cost ?? 0) * s.share;
	return amounts;
}
test("activity: mixed tools plus text split one charge, coalesce equal categories and keep unknown shares", () => {
	const r = fakeRun("activity", "main", 6, [{ ...msg("assistant", 6, 100, "opaque"), messageKey: "a" }]);
	const trace = [activityTool("a", "edit"), activityTool("a", "read"), activityTool("a", "read"), activityTool("a", "opaque"),
		{ kind: "assistantText", ts: 100, runId: r.id, messageKey: "a", text: "bun test is only prose" } as TraceEvent];
	const a = activityFixture(r, trace);
	expect(activityAmounts(a)).toEqual({ implementation: 1.5, investigation: 3, unknown: 1.5 });
	expect(a.units[0]!.shares.filter(s => s.category !== "unknown").every(s => s.confidence === "estimated")).toBe(true);
	expect(a.calls).toHaveLength(4);
});
test("activity: structural precedence rejects opaque scripts and unwraps only heavy-run argv", () => {
	const cases: [string, ActivityCategory][] = [
		["queue-check", "routine-compliance"], ["main-start", "routine-compliance"],
		["bun test tests/x.ts", "verification"], ["bun run typecheck", "verification"], ["bun run lint", "verification"],
		["heavy-run label 'P1 verify' -- bun test", "verification"], ["queue-close plan", "steering"],
		["sh -ec 'bun test'", "unknown"], ["bun test && queue-close x", "unknown"],
		["echo 'bun test'", "unknown"], ["bun test | cat", "unknown"], ["bun test > out", "unknown"],
	];
	for (const [command, expected] of cases) expect(toolActivity(CFG, activityTool("a", "bash", 1, command))).toBe(expected);
	expect(toolActivity(CFG, activityTool("a", "task"), "reviewer")).toBe("investigation");
	expect(toolActivity(CFG, activityTool("a", "edit"), "reviewer")).toBe("implementation");
	expect(toolActivity(CFG, activityTool("a", "bash", 1, "bun test"), "reviewer")).toBe("verification");
});
test("activity: text-only and empty reviewer messages are investigation; unjoined Main valuation stays unknown", () => {
	for (const text of ["review failed", ""]) {
		const r = { ...fakeRun("activity", "main", 4, [{ ...msg("assistant", 4, 100, text), messageKey: "a" }]), role: "reviewer" };
		const a = activityFixture(r, [{ kind: "assistantText", ts: 100, runId: r.id, messageKey: "a", text }]);
		expect(activityAmounts(a)).toEqual({ investigation: 4 });
		expect(a.units[0]!.shares[0]!.confidence).toBe("recorded");
		expect(activityAmounts(activityFixture(r, []))).toEqual({ unknown: 4 });
	}
	const r = fakeRun("activity", "main", 3, [msg("assistant", 3, 100, "read x")]);
	expect(activityAmounts(activityFixture(r, [activityTool("other", "read")]))).toEqual({ unknown: 3 });
});
test("activity: identical timestamp response and usage never merge distinct messages; ambiguous Main keys stay unknown", () => {
	const messages = ["a", "b"].map(messageKey => ({ role: "assistant", cost: 6, ts: 100, text: "", messageKey }));
	const r = fakeRun("activity", "main", 12, messages);
	const trace = [activityTool("a", "edit"), activityTool("b", "read")];
	for (const event of trace) event.responseId = "same";
	expect(activityAmounts(activityFixture(r, trace))).toEqual({ implementation: 6, investigation: 6 });
	r.messages[1]!.messageKey = "a";
	expect(activityAmounts(activityFixture(r, trace))).toEqual({ unknown: 12 });
});
test("activity: sub copied usage charges once; partial or missing traces conserve residual valuation", () => {
	const r = fakeRun("activity", "sub", 10, [msg("user", 0, 100, "")]);
	expect(activityAmounts(activityFixture(r, [activityTool("a", "read"), activityTool("a", "read")]))).toEqual({ investigation: 6, unknown: 4 });
	expect(activityAmounts(activityFixture(r, []))).toEqual({ unknown: 10 });
	expect(activityAmounts(activityFixture(r, [activityTool(undefined, "read")]))).toEqual({ unknown: 10 });
	expect(activityAmounts(activityFixture(r, [activityTool("a", "read", null)]))).toEqual({ investigation: 0, unknown: 10 });
});
test("activity: conflicting sub usage or overcount puts the whole ledger valuation in unknown", () => {
	const r = fakeRun("activity", "sub", 10, [msg("user", 0, 100, "")]);
	for (const trace of [
		[activityTool("a", "read", 6), activityTool("a", "edit", 7)],
		[activityTool("a", "read", 6), activityTool("b", "read", 6)],
	]) {
		const a = activityFixture(r, trace);
		expect(activityAmounts(a)).toEqual({ unknown: 10 });
		expect(a.reasons.length).toBeGreaterThan(0);
	}
});
test("activity: waste joins first-match full-trace ordinal to its single mixed-message charge", () => {
	const r = fakeRun("activity", "main", 6, [{ ...msg("assistant", 6, 100, ""), messageKey: "a" }]);
	const first = activityTool("a", "bash", 6, "bun test");
	first.callId = "first";
	const second = activityTool("a", "bash", 6, "bun test");
	second.callId = "second";
	const a = activityFixture(r, [
		first,
		{ kind: "toolResult", ts: 100, runId: r.id, callId: "first", tool: "bash", isError: true, text: "main-guard: refused" },
		second,
		{ kind: "toolResult", ts: 100, runId: r.id, callId: "second", tool: "bash", isError: true, text: "main-guard: refused" },
	]);
	expect(activityAmounts(a)).toEqual({ verification: 6 });
	expect(a.calls.map(c => c.wasted)).toEqual([false, true]);
	expect(a.units[0]!.wasteShare).toBe(0.5);
});

test("activity windows: Main message/call dates, sub-entry dates, undated lanes and half-open boundaries reconcile", () => {
	const main = fakeRun("main", "main", 15, [99, 100, 199, 200, null].map((ts, i) => ({ role: "assistant", cost: 3, ts, text: "", messageKey: `m${i}` })));
	const prior = fakeRun("prior", "sub", 6, [msg("user", 0, 99, "")]);
	const current = fakeRun("current", "sub", 6, [msg("user", 0, 100, "")]);
	const traces = new Map<Run, TraceEvent[]>([
		[main, main.messages.map(m => activityTool(m.messageKey, "read", 3, undefined, m.ts))],
		[prior, [activityTool("p", "edit", 6, undefined, 150)]],
		[current, [activityTool("c", "edit", 6, undefined, 250)]],
	]);
	const runs = [main, prior, current];
	const ledger = prepareLedger(runs, [], null);
	const prep = prepareActivity(CFG, ledger, traces);
	const view = activityWindow(prep, 100, 200);
	expect(view.recorded).toBe(12);
	expect(view.buckets.reduce((sum, b) => sum + b.recorded, 0)).toBe(view.recorded);
	expect(view.calls).toBe(3);
	expect(view.undated).toEqual({ recorded: 3, calls: 1, assistantUnits: 1 });
	expect(view.coverage).toMatchObject({ attempts: 2, traceCoveredAttempts: 2, assistantUnits: 3, pricedUnits: 3 });
	const att = attributeCosts(runs, [], 100, 200);
	expect(view.ownership.direct + view.ownership.estimated + view.ownership.unattributed).toBe(att.spend);
	expect(view.ownership.overhead).toBe(att.overhead);
	const prev = activityWindow(prep, 0, 100);
	expect(prev.recorded).toBe(9);
	expect(prev.calls).toBe(2);
	expect(view.buckets.find(b => b.category === "implementation")!.recorded).toBe(6);
	expect(activityWindow(prep, 300, 400).buckets.every(b => b.callShare === null && b.recordedShare === null && b.nominalShare === null)).toBe(true);
});
test("activity windows: first user then startedAt then lastWriteAt determines the whole retained sub", () => {
	const runs = [
		{ ...fakeRun("first", "sub", 2, [msg("user", 0, 150, "")]), startedAt: 50, lastWriteAt: 300 },
		{ ...fakeRun("start", "sub", 3, [msg("user", 0, null, "")]), startedAt: 110, lastWriteAt: 300 },
		{ ...fakeRun("write", "sub", 4, []), startedAt: null, lastWriteAt: 120 },
	];
	const prep = prepareActivity(CFG, prepareLedger(runs, [], null), new Map());
	expect(prep.attempts.map(a => a.enteredAt).toSorted()).toEqual([110, 120, 150]);
	const view = activityWindow(prep, 100, 200);
	expect(view.recorded).toBe(9);
	expect(view.buckets.find(b => b.category === "unknown")!.recorded).toBe(9);
	expect(view.coverage).toMatchObject({ attempts: 3, traceCoveredAttempts: 0 });
});
test("activity outcomes: failed self-review is investigation plus maintenance; only cancellation and explicit recovery qualify", () => {
	const own = tlNode(ALPHA, NSREPO, []);
	const cancelled = { ...tlNode(GAMMA, REPO, []), cancelled: true };
	const active = tlNode(FIX, REPO, []);
	const review = { ...fakeRun("review", "sub", 6, [msg("user", 0, 100, "")]), plan: own.file, role: "reviewer", phase: "P1", status: "died" as const };
	const abandon = { ...fakeRun("cancel", "sub", 2, [msg("user", 0, 100, "")]), plan: cancelled.file, phase: "P1" };
	const runs: Run[] = [review, abandon];
	for (const status of ["running", "waiting", "died"] as const) runs.push({ ...fakeRun(status, "sub", 1, [msg("user", 0, 100, "")]), plan: active.file, phase: "P1", status });
	const ledger = prepareLedger(runs, [own, cancelled, active], NSREPO);
	const incidents = [{ id: "incident", summary: "explicit fix", evidence: "", resolution: { type: "fixed", id: "incident", plan: own.file, ts: 150 } }] as IncidentView[];
	const prep = prepareActivity(CFG, ledger, new Map([[review, [{ kind: "assistantText", runId: review.id, messageKey: "r", ts: 100, text: "FAIL", usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: 6 } }]]]), { incidents });
	const view = activityWindow(prep, 100, 200);
	expect(view.recorded).toBe(11);
	expect(view.buckets.find(b => b.category === "investigation")!.recorded).toBe(6);
	expect(view.overlays).toMatchObject({ repository: { maintenance: 6, product: 5, unknown: 0 }, abandoned: 2, abandonmentUnknown: 9, recovery: 6, recoveryUnknown: 5, waste: { calls: 0, recorded: 0 } });
});
test("activity ownership: same-stem cross-repo Main ambiguity stays unknown without changing exclusive or 3B sums", () => {
	const nodes = [tlNode(ALPHA, REPO, []), tlNode(ALPHA, NSREPO, [])];
	const main = fakeRun("main", "main", 4, [msg("user", 0, 100, ALPHA), { ...msg("assistant", 4, 101, ""), messageKey: "m" }]);
	const prep = prepareActivity(CFG, prepareLedger([main], nodes, NSREPO), new Map([[main, [activityTool("m", "read", 4)]]]));
	const view = activityWindow(prep, 100, 200);
	expect(view.recorded).toBe(4);
	expect(view.ownership.estimated).toBe(4);
	expect(view.overlays.repository).toEqual({ product: 0, maintenance: 0, unknown: 4 });
	expect(view.buckets.find(b => b.category === "investigation")!.recorded).toBe(4);
});
test("activity retention: rollover duplicates collapse once, retries and uncertain unknown starts survive", () => {
	const old = { ...fakeRun("same", "sub", 1, []), startedAt: 100, launchStart: 100, lastWriteAt: 110 };
	const newer = { ...old, cost: 2, lastWriteAt: 150 };
	const retry = { ...old, cost: 3, startedAt: 120, launchStart: 120, lastWriteAt: 160 };
	const uncertain = { ...fakeRun("unknown", "sub", 4, []), startedAt: null, lastWriteAt: 130 };
	const other = { ...uncertain, cost: 5, lastWriteAt: 140 };
	const sources = [old, newer, retry, uncertain, other].map(r => ({ listRuns: () => [r], mainSession: () => null }));
	const runs = new MultiRunSource(sources).listRuns(0);
	const prep = prepareActivity(CFG, prepareLedger(runs, [], null), new Map());
	const view = activityWindow(prep, 100, 200);
	expect(view.recorded).toBe(14);
	expect(view.coverage).toMatchObject({ retainedAttempts: 4, attempts: 4, traceCoveredAttempts: 0, historyFrom: 100 });
	expect(view.confidence.unknown.recorded).toBe(14);
});

// --- P1: the omp mapper stamps messages ---

const T0 = Date.UTC(2026, 9, 27, 10, 0) / 1000;
function userLine(ts: string, text: string): string {
	return JSON.stringify({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } });
}
function assistantLine(ts: string, text: string, cost: number): string {
	return JSON.stringify({
		type: "message",
		timestamp: ts,
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text }],
			usage: { totalTokens: 10, input: 5, cacheRead: 0, cacheWrite: 0, cost: { total: cost } },
		},
	});
}

test("P1: two messages an hour apart carry two ts values", () => {
	mkdirSync(SESSIONS, { recursive: true });
	writeFileSync(
		join(PROJ, "20261028_1000_main.jsonl"),
		[userLine("2026-10-27T10:00:00", "start please"), assistantLine("2026-10-27T11:00:00", "done", 0.01)].join("\n") + "\n",
	);
	const runs = ompRunSource(SESSIONS, CFG).listRuns(T0 - 60);
	expect(runs).toHaveLength(1);
	const [a, b] = runs[0]!.messages;
	expect(a!.ts).toBe(new Date(2026, 9, 27, 10, 0).getTime() / 1000);
	expect(b!.ts! - a!.ts!).toBe(3600);
});

test("P1: a sub run carries its first user message with ts", () => {
	writeFileSync(join(PROJ, "NsProbe1.jsonl"), userLine("2026-10-27T10:05:00", "please run the checks") + "\n");
	const run = ompRunSource(SESSIONS, CFG).listRuns(0).find(r => r.id === "NsProbe1");
	expect(run?.messages).toHaveLength(1);
	expect(run?.messages[0]?.role).toBe("user");
	expect(run?.messages[0]?.ts).not.toBeNull();
});

test("P3: an absent price stays null on the message; an explicit zero keeps its zero", () => {
	const noPrice = JSON.stringify({
		type: "message",
		timestamp: "2026-10-27T10:06:00",
		message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }], usage: { totalTokens: 10, input: 5, cacheRead: 0, cacheWrite: 0 } },
	});
	const priced = join(PROJ, "20261028_1130_main.jsonl");
	writeFileSync(priced, [
		userLine("2026-10-27T10:05:00", "start"),
		noPrice,
		assistantLine("2026-10-27T10:08:00", "done", 0),
	].join("\n") + "\n");
	// An mtime before the earlier window test's since keeps this file out of its listRuns.
	utimesSync(priced, new Date(Date.UTC(2026, 9, 20)), new Date(Date.UTC(2026, 9, 20)));
	const [u, x, z] = ompRunSource(SESSIONS, CFG).listRuns(0).find(r => r.id === "MAIN 30_main")!.messages;
	expect(u!.cost).toBeNull(); // the user line carried no usage at all
	expect(x!.cost).toBeNull(); // usage without a cost key stays unpriced, never folded to 0
	expect(z!.cost).toBe(0); // the explicit zero keeps its price
	expect(z!.ts! - u!.ts!).toBe(180);
});

// --- P2: close times ---

function datedBody(lines: string[]): string {
	return `## Progress\nStatus: complete\n${lines.join("\n")}\n`;
}

test("closeTime reads the newest dated Progress entry; CEST/CET are zone offsets, a bare stamp is local", () => {
	const body = datedBody;
	expect(closeTime(body(["- 2026-10-25 09:00 X: b", "- 2026-10-26 12:00 CEST X: a"]))).toBe(Date.UTC(2026, 9, 26, 12) / 1000 - 7200);
	expect(closeTime(body(["- 2026-10-27 12:00 CET X: a"]))).toBe(Date.UTC(2026, 9, 26 + 1, 12) / 1000 - 3600);
	expect(closeTime(body(["- 2026-10-26 10:00 X: a"]))).toBe(new Date(2026, 9, 26, 10, 0).getTime() / 1000);
	expect(closeTime(body(["- 2026-10-26 X: a"]))).toBe(new Date(2026, 9, 26).getTime() / 1000);
	expect(closeTime("## Progress\nStatus: open\n- no dates here\n")).toBeNull();
});

// --- P2: chains and the ledger ---

test("plans are discovered in docs/plans and archive; progress archives and unstamped files are not plans", () => {
	const stems = loadPlans(CFG).map(p => p.stem).toSorted();
	expect(stems).toEqual([ALPHA, FIX, GAMMA, NS, OLD].toSorted());
});

test("a split child or combine survivor links one way: its Goal names the earlier source", () => {
	const SOURCE = "20261101_0900_source";
	const LATER = "20261102_0900_decoder";
	const files = [join(PLANS, `${SOURCE}.md`), join(PLANS, `${LATER}.md`)];
	try {
		writeFileSync(files[0]!, planText("Source", ["both consumers decode"], "open", [`- 2026-11-02 09:00 CET Main: split into ${files[1]}. Findings: none`]));
		writeFileSync(files[1]!, planText("Decoder", [`the decoder split from ${SOURCE}`], "open", []));
		const plans = loadPlans(CFG);
		expect(plans.find(p => p.stem === SOURCE)!.parents).toEqual([]);
		expect(plans.find(p => p.stem === LATER)!.parents).toEqual([SOURCE]);
		expect(chains(plans, null).find(c => c.stem === SOURCE)!.stems).toEqual([SOURCE, LATER]);
	} finally {
		for (const file of files) rmSync(file, { force: true });
	}
});

test("a two-plan chain closes only when its fix closes", () => {
	// The closed FIX write is undone: later cases own their snapshots instead of inheriting this one.
	const fixPath = join(PLANS, `${FIX}.md`);
	const fixKeep = readFileSync(fixPath, "utf8");
	try {
		const plans = loadPlans(CFG);
		const cs = chains(plans, null);
		expect(cs.map(c => c.stem).sort()).toEqual([ALPHA, GAMMA, OLD, NS].sort());
		const alpha = cs.find(c => c.stem === ALPHA)!;
		expect(alpha.stems).toEqual([ALPHA, FIX]);
		expect(alpha.fixPlans).toBe(1);
		expect(alpha.closed).toBe(false);
		writeFileSync(fixPath, planText("Fix alpha", [`fix ${ALPHA}: the widget leaked`], "complete", ["- 2026-10-27 12:00 CET Main: fix shipped. Findings: none"]));
		const after = chains(loadPlans(CFG), null).find(c => c.stem === ALPHA)!;
		expect(after.closed).toBe(true);
		expect(after.closedAt).toBe(Date.UTC(2026, 9, 27, 12) / 1000 - 3600);
	} finally {
		writeFileSync(fixPath, fixKeep);
	}
});

test("chain kind follows the self repo", () => {
	const cs = chains(loadPlans(CFG), NSREPO);
	expect(cs.find(c => c.stem === NS)!.kind).toBe("neurastream");
	expect(cs.find(c => c.stem === ALPHA)!.kind).toBe("product");
});

// P5c fixture: a git repo plus a linked worktree, both holding the same plan; a second home
// keeps the sandbox config scoped to them so the other tests' discovery lists stay untouched.
const WTHOME = join(TMP, "wthome");
const WTROOT = join(TMP, "wtroot");
const WT = "20261024_2100_wtplan";
mkdirSync(join(WTHOME, ".config/neurastream"), { recursive: true });
writeFileSync(
	join(WTHOME, ".config/neurastream/config.yml"),
	`paths:
  home: "${WTHOME}"
  work_roots: ["${WTROOT}"]
  agent_dir: "${join(WTHOME, "agent")}"
  queue_index: "${join(WTHOME, "agent/INDEX.md")}"
  blockers: "${join(WTHOME, "agent/blockers")}"
  queue_state: "${join(WTHOME, "state")}"
  subagents: "${join(WTHOME, "agent/notes/subagents.md")}"
  cancelled: "${join(WTHOME, "agent/CANCELLED.md")}"
  unlock: "${join(WTHOME, "agent/.guard-unlock")}"
`,
);
const WT_CFG: Config = loadConfig({ home: WTHOME, env: {} });

test("a linked worktree's plan copy collapses onto the main checkout (one chain, self kind)", () => {
	const who = ["-c", "user.email=t@t", "-c", "user.name=t"];
	mkdirSync(join(WTROOT, "mainrepo", "docs/plans"), { recursive: true });
	// macOS tmpdir is a symlink (/var → /private/var); loadPlans reports the real path.
	const mainRepo = realpathSync(join(WTROOT, "mainrepo"));
	writeFileSync(join(mainRepo, "docs/plans", `${WT}.md`), planText("Wt", ["worktree copy of the plan"], "open", ["- 2026-10-25 10:00 CEST Main: started. Findings: none"]));
	git(["init", "-q"], mainRepo);
	git([...who, "add", "-A"], mainRepo);
	git([...who, "commit", "-q", "-m", "one"], mainRepo);
	const copy = join(WTROOT, "wtcopy");
	git(["worktree", "add", "-q", copy, "-b", "wtbranch"], mainRepo);
	// The copy closes while the main checkout's copy stays open and is touched last: closed
	// beats open, so the newest-mtime open copy must not win.
	writeFileSync(join(copy, "docs/plans", `${WT}.md`), planText("Wt", ["worktree copy of the plan"], "complete", ["- 2026-10-26 10:00 CEST Main: done. Findings: none"]));
	// A relocated archive of the same plan (the worktree's own archive dir) is still the same
	// (canonical repo, stem); an unrelated repo sharing the bare stem is a different plan.
	mkdirSync(join(copy, "docs/plans/archive"), { recursive: true });
	writeFileSync(join(copy, "docs/plans/archive", `${WT}.md`), planText("Wt", ["worktree copy of the plan"], "complete", ["- 2026-10-26 10:00 CEST Main: done. Findings: none"]));
	const other = join(WTROOT, "otherrepo");
	mkdirSync(join(other, "docs/plans"), { recursive: true });
	writeFileSync(join(other, "docs/plans", `${WT}.md`), planText("Wt", ["unrelated repo, same stem"], "complete", ["- 2026-10-27 10:00 CEST Main: done. Findings: none"]));
	git(["init", "-q"], other);
	utimesSync(join(mainRepo, "docs/plans", `${WT}.md`), new Date(), new Date());
	const nodes = loadPlans(WT_CFG).filter(p => p.stem === WT);
	expect(nodes.length).toBe(2); // main + worktree + its relocated archive collapse; the other repo keeps its own node
	const self = nodes.find(n => n.repo === mainRepo)!;
	expect(self.closed).toBe(true);
	expect(self.closedAt).toBe(Date.UTC(2026, 9, 26, 10) / 1000 - 7200);
	expect(chains(nodes, mainRepo).map(c => c.kind).toSorted()).toEqual(["neurastream", "product"]);
	// Costs key on repo + stem: a Main hour naming the bare stem prices the self chain only.
	const t = Date.UTC(2026, 9, 26, 9, 10) / 1000;
	const runs = [fakeRun("wtmain", "main", 6, [msg("user", 0, t, `plan ${WT} together`), msg("assistant", 6, t + 60, "ok")])];
	const rep = featuresReport(runs, nodes, mainRepo, Date.UTC(2026, 9, 25) / 1000, Date.UTC(2026, 9, 29) / 1000);
	expect(rep.rows.map(r => r.kind).toSorted()).toEqual(["neurastream", "product"]);
	expect(rep.rows.find(r => r.kind === "neurastream")!.total).toBe(6);
	expect(rep.rows.find(r => r.kind === "product")!.total).toBe(0);
});

function msg(role: string, cost: number, ts: number | null, text: string): RunMessage {
	return { role, cost, text, ts };
}
function fakeRun(id: string, kind: Run["kind"], cost: number, messages: RunMessage[]): Run {
	return {
		id,
		kind,
		model: "m",
		calls: 1,
		tokens: 1,
		cacheRead: 0,
		cost,
		inputTokens: 0,
		prefillTokens: 0,
		status: "done",
		statusDetail: "",
		startedAt: null,
		lastWriteAt: NOW - 60,
		endedAt: null,
		messages,
		scoreModel: "m",
		scoreCost: 0,
		scoreHours: 0,
		scoreRunning: false,
		scoreSurvived: false,
		scoreEnd: "",
	} as Run;
}

const NOW = Date.UTC(2026, 9, 30, 12) / 1000;
const DAYS = 7;
const DAY = 86400;
const H1 = Date.UTC(2026, 9, 26, 8, 10) / 1000;
const H2 = Date.UTC(2026, 9, 26, 9, 10) / 1000;
const H3 = Date.UTC(2026, 9, 26, 15, 10) / 1000;

const RUNS: Run[] = [
	fakeRun("20261026-main", "main", 8, [
		msg("user", 0, H1, `plan ${ALPHA} and ${FIX} together`),
		msg("assistant", 2, H1 + 1200, "ok"),
		msg("assistant", 3, H2, "no plan named here"),
		msg("assistant", 3, H3, `${ALPHA} again`),
		msg("assistant", 5, null, `${ALPHA} without a stamp counts nowhere`),
	]),
	fakeRun("NsFixAlpha1", "sub", 4, [msg("user", 0, H1 + 60, `fix ${FIX} now`)]),
	fakeRun("NsBare1", "sub", 1, [msg("user", 0, H1 + 60, "nothing named")]),
	fakeRun("NsGamma1", "sub", 2, [msg("user", 0, H1 + 60, `work ${GAMMA}`)]),
];

test("feature rows and the per-kind summary price finished chains", () => {
	// This case owns its closed FIX snapshot: the chain test above restores the open file.
	const fixPath = join(PLANS, `${FIX}.md`);
	const fixKeep = readFileSync(fixPath, "utf8");
	writeFileSync(fixPath, planText("Fix alpha", [`fix ${ALPHA}: the widget leaked`], "complete", ["- 2026-10-27 12:00 CET Main: fix shipped. Findings: none"]));
	try {
		featureLedgerAssertions();
	} finally {
		writeFileSync(fixPath, fixKeep);
	}
	function featureLedgerAssertions(): void {
		const report = featuresReport(RUNS, loadPlans(CFG), NSREPO, NOW - DAYS * DAY, NOW);
	// The Main hour naming two plans splits 50/50: alpha and fix get 1 each of the 2.
	// The hour naming none is overhead, as is the sub naming none.
	const row = report.rows.find(r => r.stem === ALPHA)!;
	expect(report.rows).toHaveLength(1);
	expect(row.kind).toBe("product");
	expect(row.plans).toBe(2);
	expect(row.fixPlans).toBe(1);
	expect(row.total).toBeCloseTo(1 + 1 + 3 + 4); // alpha 1+3, fix 1+4
	expect(row.first).toBeCloseTo(4);
	expect(row.closedAt).toBe(Date.UTC(2026, 9, 27, 12) / 1000 - 3600);
	const product = report.summaries.find(s => s.kind === "product")!;
	expect(product.finished).toBe(1);
	expect(product.perDay).toBeCloseTo(1 / DAYS);
	expect(product.perFeature).toBeCloseTo(9);
	expect(product.firstPass).toBeCloseTo(4);
	// Main $ in window = 2+3+3 = 8; overhead = the bare Main hour's 3 only (the bare sub is
	// unattributed, not overhead) → 37.5%.
	expect(product.overheadPct).toBeCloseTo(37.5);
	expect(product.openChains).toBe(1);
	expect(product.openSunk).toBeCloseTo(2);
	const ns = report.summaries.find(s => s.kind === "neurastream")!;
	expect(ns.finished).toBe(0);
	expect(ns.perFeature).toBeNull();
	// The old archived chain closed outside the window: no row, no $.
	expect(report.rows.find(r => r.stem === OLD)).toBeUndefined();
	}
});

test("P3: direct + estimated + unattributed equal the window spend once; overhead stays a subset; undated separate", () => {
	const keys = ["/w/plan_a", "/w/plan_b"];
	const retry = (n: number, plan: string, cost: number): Run => ({
		...fakeRun("NsSame", "sub", cost, [msg("user", 0, 10 + n, `attempt ${n}`)]),
		model: n === 1 ? "m1" : "m2",
		plan,
		launchStart: n * 10,
		startedAt: 5,
		lastWriteAt: 20 + n,
	});
	const runs: Run[] = [
		retry(1, "/w/docs/plans/plan_a.md", 2),
		retry(2, "/w/docs/plans/plan_b.md", 3), // same name, own evidence, own model, own cost
		{ ...retry(3, "/w/docs/plans/plan_a.md", 1), id: "NsNamed", launchStart: undefined, plan: undefined, messages: [msg("user", 0, 12, "continue plan_a tonight")] },
		{ ...retry(4, "/w/docs/plans/plan_a.md", 1.5), id: "NsBare", launchStart: undefined, plan: undefined, status: "died", statusDetail: "DIED" }, // a failure prices nothing
		fakeRun("ovmain", "main", 0, [
			msg("assistant", 4, 100, "plan_a with plan_b split"),
			msg("assistant", 2, 3700, "nothing named here"),
			msg("assistant", 5, null, "undated counts nowhere"),
		]),
	];
	const att = attributeCosts(runs, keys, 0, 8000);
	expect(att.direct).toBe(5); // each same-name retry keeps its own evidenced cost exactly once
	expect(att.estimated).toBe(5); // the named sub 1 + the Main hour's 4 split 2/2
	expect(att.unattributed).toBe(3.5); // the died bare sub's 1.5 + the bare Main hour's 2
	expect(att.overhead).toBe(2); // a subset of unattributed
	expect(att.spend).toBeCloseTo(att.direct + att.estimated + att.unattributed);
	expect(att.spend).toBeCloseTo(13.5);
	expect(att.undated).toBe(5); // outside every window, kept separate
	expect(att.mainTotal).toBe(6);
	expect(att.byPlan.get("/w/plan_a")).toBeCloseTo(5);
	expect(att.byPlan.get("/w/plan_b")).toBeCloseTo(5);
});

// --- the real-CLI tests: every fixture hangs off BASE (P4 step 0) ---

// The spawned CLI windows on the wall clock, so calendar-pinned fixtures leave the window as
// the days pass (the 2026-10-30 fixtures died on 2026-11-01). These two tests build every
// timestamp — session lines, plan Progress dates, ci/product rows, even the session files'
// mtimes, which listRuns pre-filters on — relative to BASE, the current second, and pin the
// child to the same second through NEURASTREAM_NOW (src/core/clock.ts's test seam). A scratch
// copy with BASE shifted +30 days must still pass, which proves the pair is day-independent.
const BASE = Math.floor(Date.now() / 1000);
const HOUR = 3600;
/** Local `YYYY-MM-DD HH:MM`, the stamp closeTime parses (bare = local time). */
function two(n: number): string {
	return String(n).padStart(2, "0");
}
const stamp = (ts: number): string => {
	const d = new Date(ts * 1000);
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};
const iso = (ts: number): string => new Date(ts * 1000).toISOString();
/** The CLI's run source skips session files whose mtime is older than the window, so fixture files carry BASE-relative mtimes. */
function backdate(path: string, ts: number): void {
	utimesSync(path, ts, ts);
}
function cliEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const k of Object.keys(env)) if (k.startsWith("QUEUE_")) delete env[k];
	env.HOME = HOME;
	env.NEURASTREAM_NOW = String(BASE);
	return env;
}

test("metrics features prints the table through the real CLI on fixture data", () => {
	// ALPHA/FIX carry the chain's close time, so both plans get BASE-relative Progress dates
	// here (restored after — the fixed-date unit tests above read the same files).
	const alphaPath = join(PLANS, `${ALPHA}.md`);
	const fixPath = join(PLANS, `${FIX}.md`);
	const alphaKeep = readFileSync(alphaPath, "utf8");
	const fixKeep = readFileSync(fixPath, "utf8");
	writeFileSync(alphaPath, planText("Alpha", ["build the alpha widget"], "complete", [`- ${stamp(BASE - 3 * DAY)} Main: alpha shipped. Findings: none`]));
	writeFileSync(fixPath, planText("Fix alpha", [`fix ${ALPHA}: the widget leaked`], "complete", [`- ${stamp(BASE - 2 * DAY + HOUR)} Main: fix shipped. Findings: none`]));
	try {
		const main = join(PROJ, "20261026_0900_main.jsonl");
		// Both Main lines must share one epoch hour: attributeCosts buckets Main $ per epoch
		// hour, and a :50+ start puts the +600s "done" line in the next hour's unnamed bucket
		// (overhead), losing the $2 — a minute-of-run lottery, not a TZ effect. Anchor to the
		// hour top of BASE - 3 * DAY so the pair is start-minute-independent.
		const mainHour = Math.floor((BASE - 3 * DAY) / HOUR) * HOUR;
		writeFileSync(
			main,
			[
				userLine(iso(mainHour + 60), `plan ${ALPHA} and ${FIX} together`),
				assistantLine(iso(mainHour + 120), "done", 2),
			].join("\n") + "\n",
		);
		backdate(main, mainHour + 60);
		// A sub naming alpha only: its whole cost goes to alpha's chain, outside the Main hour split.
		const sub = join(PROJ, "NsAlpha1.jsonl");
		writeFileSync(
			sub,
			[
				userLine(iso(BASE - 3 * DAY + 80 * 60), `continue ${ALPHA}: run the checks`),
				assistantLine(iso(BASE - 3 * DAY + 81 * 60), "checks done", 0.04),
			].join("\n") + "\n",
		);
		backdate(sub, BASE - 3 * DAY + 80 * 60);
		const r = spawnSync(process.execPath, ["src/cli/main.ts", "metrics", "features", "--days", "7"], {
			cwd: join(import.meta.dir, ".."),
			env: cliEnv(),
			encoding: "utf8",
		});
		expect(r.status).toBe(0);
		expect(r.stdout).toContain("Results: last 7 days");
		expect(r.stdout).toContain(ALPHA);
		expect(r.stdout).toContain("2.04"); // alpha 1 + fix 1 + sub 0.04
	} finally {
		writeFileSync(alphaPath, alphaKeep);
		writeFileSync(fixPath, fixKeep);
	}
});

// --- P3: releases ---

/** Runs git in `cwd`; tag dates are pinned through the committer/author date env (a lightweight tag dates as its commit). */
function git(args: string[], cwd: string, dates?: [string, string]): void {
	const env: NodeJS.ProcessEnv = { ...process.env };
	if (dates) {
		env.GIT_AUTHOR_DATE = dates[0];
		env.GIT_COMMITTER_DATE = dates[1];
	}
	spawnSync("git", args, { cwd, env, encoding: "utf8" });
}

test("gatherTags lists the v* tags of a repo with their tag dates; none outside a git repo", () => {
	git(["init", "-q"], REPO);
	const who = ["-c", "user.email=t@t", "-c", "user.name=t"];
	git([...who, "commit", "-q", "--allow-empty", "-m", "one"], REPO, ["2026-10-15T00:00:00Z", "2026-10-15T00:00:00Z"]);
	git(["tag", "v1.0.0"], REPO);
	git([...who, "commit", "-q", "--allow-empty", "-m", "two"], REPO, ["2026-10-20T12:00:00Z", "2026-10-20T12:00:00Z"]);
	git(["tag", "v1.1.0"], REPO);
	const tags = gatherTags(REPO);
	expect(tags.map(t => t.name)).toEqual(["v1.0.0", "v1.1.0"]);
	expect(tags[0]!.ts).toBe(Date.UTC(2026, 9, 15) / 1000);
	expect(tags[1]!.ts).toBe(Date.UTC(2026, 9, 20, 12) / 1000);
	expect(gatherTags(join(TMP, "no-repo-here"))).toEqual([]);
});

test("registryTags turns the npm publish dates into v* release dates and skips created/modified and junk", () => {
	const doc = { time: { created: "2026-10-01T00:00:00.000Z", modified: "2026-11-03T09:00:00.000Z", "0.2.70": "2026-11-02T10:00:00.000Z", "0.2.71": "2026-11-03T08:00:00.000Z", "0.2.72": "not a date" } };
	expect(registryTags(doc)).toEqual([
		{ name: "v0.2.70", ts: Date.UTC(2026, 10, 2, 10) / 1000 },
		{ name: "v0.2.71", ts: Date.UTC(2026, 10, 3, 8) / 1000 },
	]);
	expect(registryTags({})).toEqual([]);
	expect(registryTags(null)).toEqual([]);
});

test("releases: a 10-day-old tag shows both sides, a 2-day-old tag is measuring, product values are picked per repo", () => {
	// A second neurastream chain closing inside v1.0.0's after window. Written here so the P2
	// tests above keep their exact fixture. This case owns its closed FIX snapshot: the alpha
	// chain must be closed for the product merge row below.
	const fixPath = join(PLANS, `${FIX}.md`);
	const fixKeep = readFileSync(fixPath, "utf8");
	writeFileSync(fixPath, planText("Fix alpha", [`fix ${ALPHA}: the widget leaked`], "complete", ["- 2026-10-27 12:00 CET Main: fix shipped. Findings: none"]));
	writeFileSync(join(NSREPO, "docs/plans", `${NS2}.md`), planText("Ns2", ["engine work two"], "complete", ["- 2026-10-26 15:00 CEST Main: ns2 done. Findings: none"]));
	try {
		releaseAssertions();
	} finally {
		writeFileSync(fixPath, fixKeep);
	}
	function releaseAssertions(): void {
	const cmsg = (cost: number, ts: number, text: string): RunMessage => ({ role: "assistant", cost, text, ts });
	const runs: Run[] = [
		// The cmsg runs carry only $: calls/tokens stay 0 so the tokens-per-call windows below
		// read from the relc runs alone.
		{ ...fakeRun("relm1", "main", 3, [cmsg(3, Date.UTC(2026, 9, 19, 9, 10) / 1000, `work on ${NS}`)]), calls: 0, tokens: 0 },
		{ ...fakeRun("relm2", "main", 5, [cmsg(5, Date.UTC(2026, 9, 26, 14, 10) / 1000, `work on ${NS2}`)]), calls: 0, tokens: 0 },
		{ ...fakeRun("relm3", "main", 2, [cmsg(2, Date.UTC(2026, 9, 26, 10, 10) / 1000, `work on ${ALPHA}`)]), calls: 0, tokens: 0 },
		{ ...fakeRun("relm4", "main", 4, [cmsg(4, Date.UTC(2026, 9, 20, 9, 10) / 1000, `work on ${OLD}`)]), calls: 0, tokens: 0 },
		{ ...fakeRun("relc1", "main", 0, []), calls: 10, tokens: 2000, lastWriteAt: NOW - 11 * DAY },
		{ ...fakeRun("relc2", "sub", 0, []), calls: 5, tokens: 500, lastWriteAt: NOW - 11 * DAY + 60 },
		{ ...fakeRun("relc3", "main", 0, []), calls: 4, tokens: 800, lastWriteAt: NOW - 9 * DAY },
	];
	const tags = [
		{ name: "v1.0.0", ts: NOW - 10 * DAY },
		{ name: "v1.1.0", ts: NOW - 2 * DAY },
	];
	const events: Ev[] = [
		{ type: "ci", mr: "77", repo: REPO, tries: 1, ts: NOW - 7.5 * DAY },
		{ type: "ci", mr: "88", repo: NSREPO, tries: 1, ts: NOW - 3 * DAY }, // a self merge is its tag, not a second release
		{ type: "product", repo: REPO, name: "dist_mb", value: 10, ts: NOW - 11 * DAY },
		{ type: "product", repo: REPO, name: "dist_mb", value: 12, ts: NOW - 4 * DAY },
		{ type: "product", repo: NSREPO, name: "dist_mb", value: 3, ts: NOW - 9 * DAY },
	];
	const report = releasesReport(runs, loadPlans(CFG), NSREPO, DAYS, NOW, tags, events);
	expect(report.rows.map(r => r.name)).toEqual(["v1.0.0", "proj#77", "v1.1.0"]);
	// The same self merge through a symlinked path to the self repo is still self (macOS
	// /var → /private/var): the ci event's repo is compared by real path on both sides.
	symlinkSync(NSREPO, join(TMP, "nsrepo-link"), "dir");
	const linkEvents: Ev[] = events.map(e => (e.type === "ci" && e.mr === "88" ? { type: "ci", mr: "88", repo: join(TMP, "nsrepo-link"), tries: e.tries, ts: e.ts } : e));
	expect(releasesReport(runs, loadPlans(CFG), NSREPO, DAYS, NOW, tags, linkEvents).rows.map(r => r.name)).toEqual(["v1.0.0", "proj#77", "v1.1.0"]);
	// v1.0.0, 10 days old: both windows are complete.
	const old = report.rows[0]!;
	expect(old.kind).toBe("neurastream");
	expect(old.measuring).toBe(false);
	expect(old.before.perFeature).toBeCloseTo(3);
	expect(old.before.featuresPerDay).toBeCloseTo(1 / DAYS);
	expect(old.before.callsPerFeature).toBeCloseTo(10);
	expect(old.before.tokensPerCall).toBeCloseTo(2500 / 15);
	expect(old.before.fixPlansPerFeature).toBeCloseTo(0);
	expect(old.after.perFeature).toBeCloseTo(5);
	expect(old.after.callsPerFeature).toBeCloseTo(4);
	expect(old.after.tokensPerCall).toBeCloseTo(200);
	// Product numbers are picked per repo: nsrepo recorded nothing before v1.0.0.
	expect(old.before.products).toEqual([
		{ repo: NSREPO, name: "dist_mb", value: null },
		{ repo: REPO, name: "dist_mb", value: 10 },
	]);
	expect(old.after.products).toEqual([
		{ repo: NSREPO, name: "dist_mb", value: 3 },
		{ repo: REPO, name: "dist_mb", value: 12 },
	]);
	// proj#77 is a product merge: priced from the product chains only.
	const merge = report.rows[1]!;
	expect(merge.kind).toBe("product");
	expect(merge.measuring).toBe(false);
	expect(merge.before.perFeature).toBeCloseTo(4);
	expect(merge.after.perFeature).toBeCloseTo(2);
	expect(merge.after.fixPlansPerFeature).toBeCloseTo(1); // alpha's chain carries its fix plan
	expect(merge.before.products).toEqual([
		{ repo: NSREPO, name: "dist_mb", value: 3 },
		{ repo: REPO, name: "dist_mb", value: 10 },
	]);
	expect(merge.after.products).toEqual([
		{ repo: NSREPO, name: "dist_mb", value: null },
		{ repo: REPO, name: "dist_mb", value: 12 },
	]);
	// v1.1.0, 2 days old: the after window is still measuring.
	const fresh = report.rows[2]!;
	expect(fresh.measuring).toBe(true);
	expect(fresh.before.perFeature).toBeCloseTo(5);
	expect(fresh.after.perFeature).toBeNull();
	expect(fresh.after.callsPerFeature).toBeNull();
	expect(fresh.after.tokensPerCall).toBeNull();
	expect(fresh.before.products).toEqual([
		{ repo: NSREPO, name: "dist_mb", value: 3 },
		{ repo: REPO, name: "dist_mb", value: 12 },
	]);
	expect(fresh.after.products).toEqual([
		{ repo: NSREPO, name: "dist_mb", value: null },
		{ repo: REPO, name: "dist_mb", value: null },
	]);
	}
});

test("metrics releases prints one row per release with before and after through the real CLI", () => {
	// All BASE-relative, like the features CLI test: #77 sits 4 days back, before the fixture
	// work (3 days back) and before alpha's and ns2's closes (2 days back), so both land in its
	// after window and the after side is still measuring.
	const alphaPath = join(PLANS, `${ALPHA}.md`);
	const fixPath = join(PLANS, `${FIX}.md`);
	const ns2Path = join(NSREPO, "docs/plans", `${NS2}.md`);
	const alphaKeep = readFileSync(alphaPath, "utf8");
	const fixKeep = readFileSync(fixPath, "utf8");
	const ns2Keep = readFileSync(ns2Path, "utf8");
	writeFileSync(alphaPath, planText("Alpha", ["build the alpha widget"], "complete", [`- ${stamp(BASE - 3 * DAY)} Main: alpha shipped. Findings: none`]));
	writeFileSync(fixPath, planText("Fix alpha", [`fix ${ALPHA}: the widget leaked`], "complete", [`- ${stamp(BASE - 2 * DAY + HOUR)} Main: fix shipped. Findings: none`]));
	writeFileSync(ns2Path, planText("Ns2", ["engine work two"], "complete", [`- ${stamp(BASE - 2 * DAY)} Main: ns2 done. Findings: none`]));
	try {
		appendMetric(CFG, { type: "ci", mr: "77", repo: REPO, tries: 1, ts: BASE - 4 * DAY });
		appendMetric(CFG, { type: "product", repo: REPO, name: "dist_mb", value: 10, ts: BASE - 5 * DAY });
		appendMetric(CFG, { type: "product", repo: REPO, name: "dist_mb", value: 12, ts: BASE - 1 * DAY });
		const r = spawnSync(process.execPath, ["src/cli/main.ts", "metrics", "releases", "--days", "7"], {
			cwd: join(import.meta.dir, ".."),
			env: cliEnv(),
			encoding: "utf8",
		});
		expect(r.status).toBe(0);
		expect(r.stdout).toContain("Releases:");
		expect(r.stdout).toContain("proj#77");
		expect(r.stdout).toContain("measuring");
		expect(r.stdout).toContain("dist_mb 10→12");
		expect(r.stdout).toContain("1.02"); // after #77: (alpha 2.04 + ns2 0.00) / 2 finished product chains
		// One row per release: the self repo's v* tags plus the one product merge.
		const vtags = spawnSync("git", ["for-each-ref", "refs/tags/v*", "--format=%(refname:short)"], {
			cwd: join(import.meta.dir, ".."),
			encoding: "utf8",
		}).stdout.split("\n").filter(Boolean).length;
		expect(r.stdout.split("\n").filter(l => l.includes("→")).length).toBe(vtags + 1);
	} finally {
		writeFileSync(alphaPath, alphaKeep);
		writeFileSync(fixPath, fixKeep);
		writeFileSync(ns2Path, ns2Keep);
	}
});

// --- P4: close-date selection vs retained history, coverage, incomplete history, release boundaries ---

test("P4: pre-window attempt + in-window fix sums retained work < to, keeps overhead/calls/tokens windowed, repeated reads & late regression", () => {
	const alphaPath = join(PLANS, `${ALPHA}.md`);
	const fixPath = join(PLANS, `${FIX}.md`);
	const ns2Path = join(NSREPO, "docs/plans", `${NS2}.md`);
	const alphaKeep = readFileSync(alphaPath, "utf8");
	const fixKeep = readFileSync(fixPath, "utf8");
	const ns2Keep = readFileSync(ns2Path, "utf8");
	// Close ALPHA+FIX in [NOW - 7d, NOW) and NS2 (maintenance) in [NOW - 7d, NOW).
	// ALPHA's attempt happened 20 days ago (pre-window); FIX's attempt happened 2 days ago (in-window).
	writeFileSync(alphaPath, planText("Alpha", ["build the alpha widget"], "complete", ["- 2026-10-27 12:00 CET Main: alpha shipped. Findings: none"]));
	writeFileSync(fixPath, planText("Fix alpha", [`fix ${ALPHA}: the widget leaked`], "complete", ["- 2026-10-28 12:00 CET Main: fix shipped. Findings: none"]));
	writeFileSync(ns2Path, planText("Ns2", ["engine work two"], "complete", ["- 2026-10-28 14:00 CET Main: ns2 done. Findings: none"]));
	try {
		const preWindow = NOW - 20 * DAY;
		const inWindow = NOW - 2 * DAY;
		const afterWindow = NOW + 2 * DAY;
		const unpricedMsg: RunMessage = { role: "assistant", cost: null, text: "unpriced assistant", ts: inWindow + 10 };
		const runs: Run[] = [
			// Pre-window attempt on ALPHA ($4) + pre-window overhead ($10, must NOT leak into windowed overhead).
			{ ...fakeRun("pre-main", "main", 14, [msg("assistant", 4, preWindow, `work ${ALPHA}`), msg("assistant", 10, preWindow + 7200, "pre-window bare overhead")]), calls: 8, tokens: 1600, lastWriteAt: preWindow + 7200 },
			// In-window fix on FIX ($3) + maintenance on NS2 ($2) + in-window overhead ($1) + unpriced assistant message.
			{ ...fakeRun("in-main", "main", 6, [msg("assistant", 3, inWindow, `work ${FIX}`), msg("assistant", 2, inWindow + 7200, `work ${NS2}`), msg("assistant", 1, inWindow + 14400, "in-window bare overhead"), unpricedMsg]), calls: 4, tokens: 800, lastWriteAt: inWindow + 14400 },
			// Post-to work ($50) on ALPHA must NOT be summed into [from, to) (< to only).
			{ ...fakeRun("post-main", "main", 50, [msg("assistant", 50, afterWindow, `future ${ALPHA}`)]), calls: 99, tokens: 9900, lastWriteAt: afterWindow },
		];
		const plans = loadPlans(CFG);
		const ledger = prepareLedger(runs, plans, NSREPO);
		const from = NOW - DAYS * DAY;
		const rep1 = featuresReport(runs, plans, NSREPO, from, NOW, ledger);
		const rep2 = featuresReport(runs, plans, NSREPO, from, NOW, ledger);
		expect(rep2).toEqual(rep1); // repeated reads with shared ledger are identical

		const alphaRow = rep1.rows.find(r => r.stem === ALPHA)!;
		expect(alphaRow.total).toBeCloseTo(7); // $4 pre-window + $3 in-window fix; $50 post-to excluded
		expect(alphaRow.first).toBeCloseTo(4);
		const nsRow = rep1.rows.find(r => r.stem === NS2)!;
		expect(nsRow.total).toBeCloseTo(2);

		// Separate product, maintenance, and windowed overhead totals.
		expect(rep1.coverage?.totals.product).toBeCloseTo(7);
		expect(rep1.coverage?.totals.maintenance).toBeCloseTo(2);
		expect(rep1.coverage?.totals.overhead).toBeCloseTo(1); // only in-window bare Main hour, not pre-window $10
		expect(rep1.coverage?.missingPrices).toBe(1); // unpriced assistant message
		expect(rep1.coverage?.historyFrom).toBe(preWindow);
		expect(rep1.coverage?.unknownBeginnings).toBe(0); // preWindow (Oct 10) predates ALPHA/NS2 stems (Oct 24/25)

		// Release boundary: release at NOW - 5d splits pre-release window (NS closed with $0) from post-release close (NS2 closed with $2, calls/tokens windowed).
		const rel = releasesReport(runs, plans, NSREPO, DAYS, NOW, [{ name: "v1.0.0", ts: NOW - 5 * DAY }], [], ledger);
		expect(rel.rows[0]!.before.perFeature).toBeCloseTo(0);
		expect(rel.rows[0]!.after.perFeature).toBeCloseTo(2); // NS2 (neurastream) closed in after
		expect(rel.rows[0]!.after.callsPerFeature).toBeCloseTo(4); // windowed main calls only
		expect(rel.rows[0]!.after.tokensPerCall).toBeCloseTo(200); // 800 / 4

		// Late regression on ALPHA only changes ALPHA's chain, leaving NS2 untouched.
		const lateFix = join(PLANS, "20261029_0900_late_fix.md");
		writeFileSync(lateFix, planText("Late fix", [`fix ${ALPHA}: another regression`], "complete", ["- 2026-10-29 12:00 CET Main: late fix. Findings: none"]));
		try {
			const runsWithLate = [...runs, { ...fakeRun("late-main", "main", 5, [msg("assistant", 5, NOW - DAY, "work 20261029_0900_late_fix")]), calls: 1, tokens: 100, lastWriteAt: NOW - DAY }];
			const lateRep = featuresReport(runsWithLate, loadPlans(CFG), NSREPO, from, NOW);
			expect(lateRep.rows.find(r => r.stem === ALPHA)!.total).toBeCloseTo(12);
			expect(lateRep.rows.find(r => r.stem === ALPHA)!.fixPlans).toBe(2);
			expect(lateRep.rows.find(r => r.stem === NS2)!.total).toBeCloseTo(2);
		} finally {
			rmSync(lateFix, { force: true });
		}
	} finally {
		writeFileSync(alphaPath, alphaKeep);
		writeFileSync(fixPath, fixKeep);
		writeFileSync(ns2Path, ns2Keep);
	}
});
// --- P1: execution timeline join (plan 20261213_0503) ---

function tlNode(stem: string, repo: string, progress: { ts: number | null; text: string }[], parents: string[] = []): PlanNode {
	// `repo` is canonical, as loadPlans yields it (macOS tmpdir is a symlink: /var → /private/var); `file` stays as walked.
	return { stem, file: `${repo}/docs/plans/${stem}.md`, repo: realish(repo), parents, ambiguous: [], archived: false, closed: true, closedAt: null, progress };
}

test("P1 timeline: recorded joins only; equal stems in another repo, untimed progress and mention-only incidents stay unjoined", () => {
	// Canonical repos, as loadPlans yields them (macOS: /tmp → /private/tmp).
	const repoA = realish("/tmp/tl-a");
	const repoB = realish("/tmp/tl-b");
	const S = "20261213_0503_feature";
	const F = "20261214_0600_fix_feature";
	const nodes = [
		tlNode(S, repoA, [{ ts: 100, text: "- 2026-12-13 Main: started" }, { ts: null, text: "- still going" }]),
		tlNode(F, repoA, [{ ts: 500, text: "- 2026-12-14 Main: fix shipped" }], [S]),
		tlNode(S, repoB, [{ ts: 120, text: "- other repo, same stem" }]),
	];
	const chain = chains(nodes, null).find(c => c.repo === repoA && c.stem === S)!;
	const planPath = `${repoA}/docs/plans/${S}.md`;
	const run = { ...fakeRun("w1", "sub", 3, [msg("user", 0, 110, "build it")]), plan: planPath, phase: "P1", launchStart: 100, startedAt: 100, model: "m-test" };
	const scoreEvents = [{ type: "accept", agent: "w1", runId: "w1", launchStart: 100, plan: planPath, phase: "P1", ts: 300, commits: ["abc1234567890"], reviewedCommit: "abc1234567890", fixes: [`${repoA}/docs/plans/${F}.md`] }];
	const inc = (id: string, summary: string, resolution: unknown, ts: number) => ({ id, fingerprint: id, source: "main" as const, kind: "bug", summary, evidence: "", ts, count: 1, lastSeen: ts, resolution, proposal: null });
	const incidents = [
		inc("I-FIX", "widget leaked", { type: "fixed", id: "I-FIX", plan: `${repoA}/docs/plans/${F}.md`, ts: 400 }, 350),
		inc("I-MEN", `worry about ${S}`, null, 250),
	] as never[];
	const metricEvents: Ev[] = [
		{ type: "ci", mr: "7", repo: repoA, stem: S, tries: 2, ts: 350 },
		{ type: "ci", mr: "8", repo: repoA, tries: 1, ts: 360 },
	];
	const tl = chainTimeline(chain, nodes, { runs: [run], scoreEvents: scoreEvents as never[], metricEvents, incidents });
	const bySource = (s: string) => tl.events.filter(e => e.source === s);
	expect(tl.plans).toEqual([S, F]);
	expect(tl.events.every(e => e.repo === repoA)).toBe(true);
	expect(bySource("plan").map(e => e.stem)).toEqual([S, F]);
	expect(bySource("progress").some(e => e.ts === null && e.label.includes("still going"))).toBe(true);
	expect(tl.unknowns.some(u => u.includes("undated progress"))).toBe(true);
	expect(bySource("run")[0]).toMatchObject({ model: "m-test", phase: "P1", ts: 110, confidence: "recorded" });
	expect(bySource("review")[0]?.commits).toEqual(["abc1234567890"]);
	expect(bySource("accept")[0]?.commits).toEqual(["abc1234567890"]);
	expect(tl.events.some(e => String(e.source) === "merge")).toBe(false);
	expect(bySource("correction")[0]?.evidence).toEqual([F]);
	expect(bySource("fix")[0]).toMatchObject({ ts: 400, outcome: "fixed", confidence: "recorded" });
	expect(bySource("ci")[0]).toMatchObject({ ts: 350, confidence: "recorded" });
	expect(tl.events.find(e => e.evidence.includes("I-MEN"))?.confidence).toBe("ambiguous");
	expect(tl.unknowns.some(u => u.includes("no recorded plan link"))).toBe(true);
});

test("P1 timeline: loadPlans carries dated and undated progress entries", () => {
	const alpha = loadPlans(CFG).find(p => p.stem === ALPHA)!;
	expect(alpha.progress?.some(e => e.text.includes("alpha shipped") && e.ts !== null)).toBe(true);
	const gamma = loadPlans(CFG).find(p => p.stem === GAMMA)!;
	expect(gamma.progress).toEqual([{ ts: null, text: "- still going" }]);
});
test("P2 timeline: dedup by stable id, deterministic ties, retries and later repair preserved, charge counted once", () => {
	const repo = realish("/tmp/tl-p2");
	const S = "20261213_0302_feature";
	const planPath = `${repo}/docs/plans/${S}.md`;
	const nodes = [tlNode(S, repo, [{ ts: 100, text: "- 2026-12-13 Main: started" }])];
	const chain = chains(nodes, null).find(c => c.stem === S)!;
	const failed = { ...fakeRun("reuse", "sub", 2, [msg("user", 0, 103, "attempt one")]), plan: planPath, phase: "P2", launchStart: 80, startedAt: 103, status: "died" as const, statusDetail: "DIED", model: "m1" };
	const accepted = { ...fakeRun("reuse", "sub", 3, [msg("user", 0, 197, "retry")]), plan: planPath, phase: "P2", launchStart: 180, startedAt: 197, lastWriteAt: 290, model: "m2" };
	const acceptEv = { type: "accept", agent: "reuse", runId: "reuse", launchStart: 180, plan: planPath, phase: "P2", ts: 300, commits: ["deadbeefcafe"], reviewedCommit: "deadbeefcafe", fixes: [planPath] };
	const events = [acceptEv, { ...acceptEv }, { type: "penalty", agent: "reuse", runId: "reuse", launchStart: 80, plan: planPath, phase: "P2", ts: 160 }];
	const runs = [failed, accepted, { ...accepted }];
	const ciRow: Ev = { type: "ci", mr: "9", repo, stem: S, tries: 1, ts: 300 };
	const ledger = prepareLedger(runs, nodes, null, events as never[]);
	const tl = chainTimeline(chain, nodes, { runs, scoreEvents: events as never[], metricEvents: [ciRow, { ...ciRow }], ledger, until: 400 });
	const ids = tl.events.map(e => e.id);
	expect(new Set(ids).size).toBe(ids.length);
	const runEvents = tl.events.filter(e => e.source === "run");
	expect(runEvents.map(e => e.outcome)).toEqual(["died", "done"]);
	expect(runEvents.map(e => e.model)).toEqual(["m1", "m2"]);
	expect(tl.events.filter(e => e.source === "ci")).toHaveLength(1);
	expect(tl.events.filter(e => e.source === "accept")).toHaveLength(1);
	// Same-ts ties order by kind rank, then id: review, accept, correction, ci all at ts 300.
	const at300 = tl.events.filter(e => e.ts === 300).map(e => e.source);
	expect(at300).toEqual(["review", "accept", "correction", "ci"]);
	expect(tl.events.find(e => e.source === "correction")?.ts).toBe(300);
	// Charge once through 3B and reconcile with a direct attribution over the same inputs.
	const att = attributeCosts(runs, [`${repo}/${S}`], -Infinity, 400, events as never[]);
	expect(tl.total).toBeCloseTo(att.byPlan.get(`${repo}/${S}`) ?? 0);
	expect(tl.total).toBeCloseTo(5);
	const again = chainTimeline(chain, nodes, { runs, scoreEvents: events as never[], metricEvents: [ciRow], ledger, until: 400 });
	expect(again.events.map(e => e.id)).toEqual(ids.filter(id => id !== "ci:undefined"));
});
