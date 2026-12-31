// `labels update` (plan 20261024_1915 P5 + P5b): P2+P3 over the episodes since the watermark
// (a watermark line in the same ledger), idempotent on a quiet second run; a flip to bad opens
// one `work-turned-bad` incident and a second update adds none.

import { afterEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Run } from "../src/core/adapter.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import type { Episode, EpisodeScoreEvent } from "../src/core/episodes.ts";
import { openIncidents } from "../src/core/incidents.ts";
import { buildEpisodes } from "../src/core/episodes.ts";
import { runLabels } from "../src/cli/labels.ts";
import { appendWatermark, labelEpisodes, labelLedgerPath, readLabels } from "../src/core/labels.ts";
import { ompRunSource } from "../src/adapters/omp/sessions.ts";
import * as tracesMod from "../src/adapters/omp/traces.ts";
import { updateLabels, type LabelUpdateDeps } from "../src/core/label-update.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function sandbox(): string {
	const dir = mkdtempSync(join(tmpdir(), "ns-labels-update-"));
	dirs.push(dir);
	return dir;
}

function homeCfg(): { home: string; cfg: Config } {
	const home = sandbox();
	mkdirSync(join(home, ".config/neurastream"), { recursive: true });
	writeFileSync(join(home, ".config/neurastream/config.yml"), `paths:\n  home: "${home}"\n`);
	return { home, cfg: loadConfig({ home, env: {} }) };
}

function episode(overrides: Partial<Episode> = {}): Episode {
	return { id: "agent:plan:P2", agent: "agent", model: "model", plan: "plan", phase: "P2", repo: "", commits: [], runId: "agent", briefRef: null, acceptedAt: 10, rework: false, ...overrides };
}

function run(status: Run["status"], startedAt = 50): Run {
	return { id: "agent", kind: "sub", model: "model", calls: 1, tokens: 1, cacheRead: 0, cost: 0, inputTokens: 1, prefillTokens: 1, status, statusDetail: status, startedAt, lastWriteAt: startedAt, endedAt: startedAt, messages: [], scoreModel: "", scoreCost: 0, scoreHours: 0, scoreRunning: false, scoreSurvived: true, scoreEnd: "done" };
}

function acceptEvent(repo = ""): EpisodeScoreEvent {
	return { type: "accept", agent: "agent", plan: "plan", phase: "P2", repo, commits: [], rework: false };
}

/** Episodes the builder may return, filtered exactly like buildEpisodes: only runs started after the cutoff. */
function deps(episodes: Episode[], events: EpisodeScoreEvent[], runs: Run[] = [run("done")]): LabelUpdateDeps {
	const started = new Map(runs.map(r => [r.id, r.startedAt]));
	return { episodesFor: cutoff => episodes.filter(e => (started.get(e.runId) ?? 0) > cutoff), events, runs };
}

function gitRepo(): { repo: string; sha: string; git: (...args: string[]) => void } {
	const repo = join(sandbox(), "repo");
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	return { repo, sha: "", git };
}

function linesOf(scoreState: string): Record<string, unknown>[] {
	return readFileSync(labelLedgerPath(scoreState), "utf8").split("\n").filter(l => l.trim()).map(l => JSON.parse(l) as Record<string, unknown>);
}

function bytesOf(scoreState: string): Buffer {
	return readFileSync(labelLedgerPath(scoreState));
}

function sessionBody(stamp: string): string {
	return JSON.stringify({ type: "message", timestamp: stamp, message: { role: "user", content: "build feature" } }) + "\n"
		+ JSON.stringify({ type: "message", timestamp: stamp, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } }) + "\n";
}

function spawnMarker(data: Record<string, unknown>): string {
	return JSON.stringify({ type: "custom", customType: "neurastream.agent", data }) + "\n";
}

test("late, chunk-split and escaped named markers preserve unfiltered runs, episodes and labels", () => {
	const { cfg } = homeCfg();
	const root = join(sandbox(), "sessions");
	const project = join(root, "-project");
	mkdirSync(project, { recursive: true });
	const events: EpisodeScoreEvent[] = [];
	for (const [index, offset] of [5000, 65530, 131072].entries()) {
		const id = `named-${index}`;
		const marker = JSON.stringify({ type: "custom", customType: "neurastream.agent", data: { id } });
		const encoded = index === 2 ? marker.replace("neurastream.agent", "\\u006eeurastream\\u002eagent") : marker;
		const header = JSON.stringify({ type: "session", padding: "" }) + "\n";
		const padding = offset - header.length - marker.indexOf("neurastream.agent");
		writeFileSync(join(project, `2026-12-15-helper-${index}.jsonl`),
			JSON.stringify({ type: "session", padding: "x".repeat(padding) }) + "\n" + encoded + "\n"
			+ JSON.stringify({ type: "message", timestamp: "2026-12-15T10:00:00Z", message: { role: "user", content: "build feature" } }) + "\n"
			+ JSON.stringify({ type: "message", timestamp: "2026-12-15T10:01:00Z", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } }) + "\n");
		events.push({ type: index === 1 ? "penalty" : "accept", agent: id, plan: "plan", phase: "P1", ts: 1800000000 });
	}
	writeFileSync(join(project, "2026-12-15-main.jsonl"), '{"message":{"role":"user","content":"main"}}\nmalformed\n');
	writeFileSync(join(project, "empty.jsonl"), "");
	const src = ompRunSource(root, cfg);
	const oldRuns = src.listRuns(0).filter(row => row.kind === "sub");
	const filtered = src.listRuns(0, { subOnly: true }).filter(row => row.kind === "sub");
	const oldEpisodes = buildEpisodes(oldRuns, events, [], 0);
	const oldLabels = labelEpisodes(oldEpisodes, events, oldRuns, 1800000001);
	expect(oldLabels.map(row => row.label).toSorted()).toEqual(["bad", "good", "good"]);
	expect(filtered).toEqual(oldRuns);
	const episodes = buildEpisodes(filtered, events, [], 0);
	expect(episodes).toEqual(oldEpisodes);
	expect(labelEpisodes(episodes, events, filtered, 1800000001)).toEqual(oldLabels);
});
test("windowed full builds with evidence stubs keep unfiltered runs, episodes and labels", () => {
	const { cfg } = homeCfg();
	const root = join(sandbox(), "sessions");
	const project = join(root, "-project");
	mkdirSync(project, { recursive: true });
	const oldMtime = 1577836800;
	// fresh named helper: full build inside the window
	writeFileSync(join(project, "2026-12-15-helper-a.jsonl"), spawnMarker({ id: "helper-a", launchStart: 500 }) + sessionBody("2026-12-15T10:00:00Z"));
	// pre-window relaunch of the same name: late marker, backdated mtime, old transcript stamps
	writeFileSync(join(project, "2026-12-15-helper-b.jsonl"),
		JSON.stringify({ type: "session", padding: "x".repeat(5000) }) + "\n" + spawnMarker({ id: "helper-a", launchStart: 100 }) + sessionBody("2020-01-01T00:00:00Z"));
	utimesSync(join(project, "2026-12-15-helper-b.jsonl"), oldMtime, oldMtime);
	// pre-window undated sub stubbed; a markerless dated Main is never entered
	writeFileSync(join(project, "legacy-helper.jsonl"), spawnMarker({ id: "legacy-helper" }) + sessionBody("2020-01-02T00:00:00Z"));
	utimesSync(join(project, "legacy-helper.jsonl"), oldMtime, oldMtime);
	writeFileSync(join(project, "2020-01-01-main.jsonl"), sessionBody("2020-01-01T00:00:00Z"));
	utimesSync(join(project, "2020-01-01-main.jsonl"), oldMtime, oldMtime);
	const since = 1600000000;
	const src = ompRunSource(root, cfg);
	const events: EpisodeScoreEvent[] = [
		{ type: "accept", agent: "helper-a", launchStart: 500, plan: "plan", phase: "P1", ts: 1800000000, commits: ["abc"] },
		// no launchStart: matches both helper-a attempts, so it stays rejected as ambiguous
		{ type: "penalty", agent: "helper-a", plan: "plan", phase: "P1", ts: 1800000001 },
		{ type: "accept", agent: "legacy-helper", plan: "plan", phase: "P1", ts: 1800000002 },
	];
	const evidence = src.listRunEvidence?.(since, { subOnly: true }) ?? [];
	expect(evidence.map(r => [r.id, r.kind, r.launchStart, r.startedAt, r.lastWriteAt]).toSorted()).toEqual([
		["helper-a", "sub", 100, 1577836800, oldMtime],
		["legacy-helper", "sub", undefined, 1577923200, oldMtime],
	]);
	const unfiltered = src.listRuns(0, { subOnly: true }).filter(r => r.kind === "sub");
	const oldEpisodes = buildEpisodes(unfiltered, events, [], since);
	const oldLabels = labelEpisodes(oldEpisodes, events, unfiltered, 1800000003);
	// the labeller attributes the launchless penalty to the episode's own identity
	expect(oldLabels.map(row => row.label)).toEqual(["bad"]);
	const episodes = buildEpisodes(src, events, [], since);
	expect(episodes).toEqual(oldEpisodes);
	expect(episodes.map(e => e.id)).toEqual(["helper-a:plan:P1@500"]);
	expect(labelEpisodes(episodes, events, [...src.listRuns(since, { subOnly: true }), ...evidence], 1800000003)).toEqual(oldLabels);
});

test("evidence stubs keep last-marker-wins fields and stay bounded on long lines", () => {
	const { cfg } = homeCfg();
	const root = join(sandbox(), "sessions");
	const flat = join(root, "-flat");
	mkdirSync(flat, { recursive: true });
	const oldMtime = 1577836800;
	// per-field last wins across two entries, exactly like a full build
	writeFileSync(join(flat, "twin.jsonl"),
		spawnMarker({ id: "first", phase: "P0" }) + spawnMarker({ id: "last", launchStart: 7, plan: "plan", phase: "P2", role: "implementer" }) + sessionBody("2020-01-01T00:00:00Z"));
	// first line beyond the bounded carry without a marker: the stub still reads the later marker
	writeFileSync(join(flat, "late-marker.jsonl"),
		JSON.stringify({ type: "session", padding: "x".repeat(200000) }) + "\n" + spawnMarker({ id: "late", launchStart: 8 }) + sessionBody("2020-01-01T00:01:00Z"));
	// the real entry itself beyond the bounded carry: undated files fall back to the exact full build
	writeFileSync(join(flat, "buried.jsonl"), spawnMarker({ id: "buried", launchStart: 9, note: "x".repeat(200000) }) + sessionBody("2020-01-01T00:02:00Z"));
	for (const name of ["twin.jsonl", "late-marker.jsonl", "buried.jsonl"]) utimesSync(join(flat, name), oldMtime, oldMtime);
	const evidence = ompRunSource(root, cfg).listRunEvidence?.(1600000000, { subOnly: true }) ?? [];
	expect(evidence.every(r => r.messages.length === 0)).toBe(true);
	const byId = new Map(evidence.map(r => [r.id, r]));
	expect(byId.get("last")).toMatchObject({ kind: "sub", launchStart: 7, phase: "P2", role: "implementer", startedAt: 1577836800, lastWriteAt: oldMtime });
	expect(byId.get("late")).toMatchObject({ kind: "sub", launchStart: 8, startedAt: 1577836860 });
	expect(byId.get("buried")).toMatchObject({ kind: "sub", launchStart: 9, startedAt: 1577836920 });
});

test("update appends once and not twice", () => {
	const { cfg } = homeCfg();
	const ep = episode();
	const d = deps([ep], [acceptEvent()]);
	const first = updateLabels(cfg, "", d, 100);
	expect(first.labels).toHaveLength(1);
	expect(first.labels[0]).toMatchObject({ episode: ep.id, label: "good" });
	expect(first.imported).toHaveLength(0);
	// no whytrail on PATH: the import step is skipped with a note, not a crash
	expect(first.importError).toBeDefined();
	// one watermark line marks what the run processed
	expect(linesOf(cfg.paths.score_state).filter(l => l.kind === "watermark")).toEqual([
		expect.objectContaining({ kind: "watermark", until: 100 }),
	]);
	const afterFirst = bytesOf(cfg.paths.score_state);
	const second = updateLabels(cfg, "", d, 200);
	expect(second.labels).toHaveLength(0);
	expect(second.imported).toHaveLength(0);
	expect(second.flips).toHaveLength(0);
	expect(bytesOf(cfg.paths.score_state)).toEqual(afterFirst);
	expect(readLabels(cfg.paths.score_state)).toEqual([
		expect.objectContaining({ episode: ep.id, label: "good" }),
	]);
});

test("a second run with a new episode appends only that episode", () => {
	const { cfg } = homeCfg();
	const d0 = deps([], [acceptEvent()]);
	updateLabels(cfg, "", d0, 100);
	const late = episode({ id: "late:plan:P3", runId: "late" });
	const lateRun = run("done", 150);
	lateRun.id = "late";
	const d1 = deps([late], [acceptEvent()], [run("done", 50), lateRun]);
	const second = updateLabels(cfg, "", d1, 200);
	expect(second.labels.map(l => l.episode)).toEqual([late.id]);
	expect(linesOf(cfg.paths.score_state).filter(l => l.kind === "watermark")).toEqual([
		expect.objectContaining({ kind: "watermark", until: 200 }),
	]);
});

test("one flip opens one work-turned-bad incident; a second update adds none", () => {
	const { cfg } = homeCfg();
	const { repo, git } = gitRepo();
	mkdirSync(dirname(join(repo, "src/a.ts")), { recursive: true });
	writeFileSync(join(repo, "src/a.ts"), "work\n");
	git("add", "-A");
	git("commit", "-qm", "episode work");
	const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const ep = episode({ repo, commits: [sha] });
	const d = deps([ep], [acceptEvent(repo)], [run("done", 50)]);
	updateLabels(cfg, repo, d, 100);

	writeFileSync(join(repo, "src/a.ts"), "reverted\n");
	git("commit", "-qam", `Revert "episode work"\n\nThis reverts commit ${sha}.`);
	const fixSha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const before = bytesOf(cfg.paths.score_state);
	const second = updateLabels(cfg, repo, d, 200);
	expect(second.flips).toEqual([{ episode: ep.id, party: expect.any(String), fixSha }]);
	// the flip lines are appended, nothing rewritten
	expect(bytesOf(cfg.paths.score_state).subarray(0, before.length)).toEqual(before);
	expect(readLabels(cfg.paths.score_state).find(l => l.episode === ep.id)?.label).toBe("bad");
	const incidents = openIncidents(cfg).filter(i => i.kind === "work-turned-bad");
	expect(incidents).toHaveLength(1);
	expect(incidents[0]!.fingerprint).toBe(`work-turned-bad:${ep.id}:${fixSha}`);
	expect(incidents[0]!.summary).toContain(`agent agent`);
	expect(incidents[0]!.summary).toContain(`plan plan`);
	expect(incidents[0]!.summary).toContain(`phase P2`);
	expect(incidents[0]!.summary).toContain(`fix ${fixSha}`);
	// a second update re-detects nothing: no new lines, no second incident
	const afterFlip = bytesOf(cfg.paths.score_state);
	const third = updateLabels(cfg, repo, d, 300);
	expect(third.flips).toHaveLength(0);
	expect(openIncidents(cfg).filter(i => i.kind === "work-turned-bad")).toHaveLength(1);
	expect(bytesOf(cfg.paths.score_state)).toEqual(afterFlip);
});

test("updateLabels calls episodesFor once when cutoff === windowStart and keeps outcomes when cutoff !== windowStart", () => {
	const { cfg } = homeCfg();
	let calls = 0;
	const ep = episode();
	const d: LabelUpdateDeps = {
		episodesFor: () => { calls++; return [ep]; },
		events: [acceptEvent()],
		runs: [run("done", 50)],
	};
	updateLabels(cfg, "", d, 100);
	expect(calls).toBe(1);

	const { cfg: cfgAfter } = homeCfg();
	appendWatermark(cfgAfter.paths.score_state, 200);
	let callsAfter = 0;
	const oldEp = episode({ id: "old:plan:P1", runId: "old" });
	const newEp = episode({ id: "new:plan:P2", runId: "new" });
	const rAfter = updateLabels(cfgAfter, "", {
		episodesFor: cutoff => { callsAfter++; return cutoff === 200 ? [newEp] : [oldEp, newEp]; },
		events: [{ type: "accept", agent: "old", plan: "plan", phase: "P1", rework: false }, { type: "accept", agent: "new", plan: "plan", phase: "P2", rework: false }],
		runs: [{ ...run("done", 150), id: "old" }, { ...run("done", 250), id: "new" }],
	}, 1000);
	expect(callsAfter).toBe(2);
	expect(rAfter.labels.map(l => l.episode)).toEqual(["new:plan:P2"]);

	const { cfg: cfgBefore } = homeCfg();
	appendWatermark(cfgBefore.paths.score_state, 50);
	const rBefore = updateLabels(cfgBefore, "", {
		episodesFor: cutoff => (cutoff === 50 ? [oldEp, newEp] : [newEp]),
		events: [{ type: "accept", agent: "old", plan: "plan", phase: "P1", rework: false }, { type: "accept", agent: "new", plan: "plan", phase: "P2", rework: false }],
		runs: [{ ...run("done", 60), id: "old" }, { ...run("done", 250), id: "new" }],
	}, 100 + cfgBefore.labels.episode_days * 86400);
	expect(rBefore.labels.map(l => l.episode)).toEqual(["old:plan:P1", "new:plan:P2"]);
});

test("ompLabelUpdateInputs matches independent ompEpisodes byte-for-byte across windows and straddling briefs", () => {
	const { home, cfg } = homeCfg();
	const root = join(home, ".omp", "agent", "sessions");
	const project = join(root, "-project");
	mkdirSync(project, { recursive: true });
	const now = 1800000000;
	const windowStart = now - cfg.labels.episode_days * 86400;
	const cutoff = windowStart + 500;
	const oldMtime = windowStart - 1000;
	const midMtime = windowStart + 200;
	const freshMtime = cutoff + 200;

	const f1 = join(project, "2020-01-01-late.jsonl");
	writeFileSync(f1, JSON.stringify({ type: "session", padding: "x".repeat(5000) }) + "\n" + spawnMarker({ id: "helper-a", launchStart: 100 }) + sessionBody("2020-01-01T00:00:00Z"));
	utimesSync(f1, oldMtime, oldMtime);

	const f2 = join(project, "2020-01-02-split.jsonl");
	const pad = "y".repeat(65530 - Buffer.byteLength(JSON.stringify({ type: "session", timestamp: "2027-01-01T00:00:00Z" }) + "\n"));
	writeFileSync(f2, JSON.stringify({ type: "session", timestamp: "2027-01-01T00:00:00Z" }) + "\n" + JSON.stringify({ type: "message", pad }) + "\n" + spawnMarker({ id: "helper-a", launchStart: 500 }) + sessionBody("2027-01-01T00:00:01Z"));
	utimesSync(f2, freshMtime, freshMtime);

	const f3 = join(project, "2020-01-03-escaped.jsonl");
	writeFileSync(f3, spawnMarker({ id: "mid-helper", launchStart: 300 }).replace("neurastream.agent", "\\u006eeurastream\\u002Eagent") + sessionBody("2026-12-20T00:00:00Z"));
	utimesSync(f3, midMtime, midMtime);

	const f4 = join(project, "legacy.jsonl");
	writeFileSync(f4, spawnMarker({ id: "legacy-helper" }) + sessionBody("2026-12-25T00:00:00Z"));
	utimesSync(f4, freshMtime, freshMtime);

	const briefFile = join(project, "2026-12-20-briefs.jsonl");
	writeFileSync(briefFile, [
		JSON.stringify({ type: "session", timestamp: "2026-12-20T00:00:00Z" }),
		JSON.stringify({ type: "message", timestamp: "2026-12-20T00:00:01Z", message: { role: "assistant", content: [{ type: "toolCall", id: "b1", name: "task", arguments: { context: "ctx", tasks: [{ name: "mid-helper", task: "do mid" }] } }] } }),
		JSON.stringify({ type: "message", timestamp: "2026-12-20T00:00:02Z", message: { role: "toolResult", toolCallId: "b1", toolName: "task", isError: false, content: [{ type: "text", text: "Spawned agent `mid-helper`." }] } }),
	].join("\n") + "\n");
	utimesSync(briefFile, midMtime, midMtime);

	const events: EpisodeScoreEvent[] = [
		{ type: "accept", agent: "helper-a", launchStart: 500, plan: "plan", phase: "P1", ts: freshMtime },
		{ type: "penalty", agent: "helper-a", plan: "plan", phase: "P1", ts: freshMtime + 1 },
		{ type: "accept", agent: "mid-helper", launchStart: 300, plan: "plan", phase: "P1", ts: midMtime + 1 },
		{ type: "accept", agent: "legacy-helper", plan: "plan", phase: "P1", ts: freshMtime + 2 },
	];
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(join(cfg.paths.score_state, "events.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n");

	const fn = (tracesMod as Record<string, unknown>).ompLabelUpdateInputs as ((c: Config, m: number, ev: EpisodeScoreEvent[]) => { runs: Run[]; episodesFor: (k: number) => Episode[] }) | undefined;
	expect(typeof fn).toBe("function");
	const shared = fn!(cfg, Math.min(cutoff, windowStart), events);
	expect(shared.episodesFor(cutoff)).toEqual(tracesMod.ompEpisodes(cfg, cutoff));
	expect(shared.episodesFor(windowStart)).toEqual(tracesMod.ompEpisodes(cfg, windowStart));
});

test("labels update CLI reads runs, evidence, and briefs in a single pass", () => {
	const { home, cfg } = homeCfg();
	const root = join(home, ".omp", "agent", "sessions");
	const project = join(root, "-project");
	mkdirSync(project, { recursive: true });
	const old = Math.floor(Date.now() / 1000) - 86400;
	const recent = Math.floor(Date.now() / 1000) - 60;
	const fSub = join(project, "sub.jsonl");
	writeFileSync(fSub, spawnMarker({ id: "sub-1", launchStart: 1 }) + sessionBody(new Date(recent * 1000).toISOString()));
	utimesSync(fSub, recent, recent);
	const fOld = join(project, "old.jsonl");
	writeFileSync(fOld, spawnMarker({ id: "old-1", launchStart: 2 }) + sessionBody("2020-01-01T00:00:00Z"));
	utimesSync(fOld, 1577836800, 1577836800);
	const fBrief = join(project, "2026-12-15-main.jsonl");
	writeFileSync(fBrief, JSON.stringify({ type: "session", timestamp: new Date(recent * 1000).toISOString() }) + "\n");
	utimesSync(fBrief, recent, recent);
	appendWatermark(cfg.paths.score_state, old);

	let readCalls = 0;
	const origOpen = fs.openSync;
	const briefSpy = spyOn(tracesMod, "spawnBriefsIn");
	const readSpy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
		if (String(args[0]) === fSub) readCalls++;
		return origOpen(...args);
	}) as typeof fs.openSync);
	try {
		expect(runLabels(["update", "--repo", "r"], { home })).toBe(0);
	} finally {
		readSpy.mockRestore();
		briefSpy.mockRestore();
	}
	// One marker scan (fileHasJsonToken) plus one read of the lines.
	expect(readCalls).toBe(2);
	expect(briefSpy.mock.calls.length).toBeLessThanOrEqual(1);
});
