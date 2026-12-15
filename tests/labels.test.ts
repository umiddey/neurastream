import { afterEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../src/core/adapter.ts";
import * as episodesMod from "../src/core/episodes.ts";
import type { Episode } from "../src/core/episodes.ts";
import { appendWatermark, appendLabel, labelEpisodes, readWatermark, readLabelHistory, readLabels } from "../src/core/labels.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function sandbox(): string {
	const dir = mkdtempSync(join(tmpdir(), "ns-labels-"));
	dirs.push(dir);
	return dir;
}

function episode(overrides: Partial<Episode> = {}): Episode {
	return { id: "agent:plan:P2", agent: "agent", model: "model", plan: "plan", phase: "P2", repo: "", commits: [], runId: "agent", briefRef: null, acceptedAt: null, rework: false, ...overrides };
}

function run(status: Run["status"], statusDetail: string = status): Run {
	return { id: "agent", kind: "sub", model: "model", calls: 1, tokens: 1, cacheRead: 0, cost: 0, inputTokens: 1, prefillTokens: 1, status, statusDetail, startedAt: 1, lastWriteAt: 1, endedAt: 1, messages: [], scoreModel: "", scoreCost: 0, scoreHours: 0, scoreRunning: false, scoreSurvived: true, scoreEnd: "done" };
}

test("accept without rework is good", () => {
	const [label] = labelEpisodes([episode()], [{ type: "accept", agent: "agent", plan: "plan", phase: "P2", rework: false }], [run("done")], 42);
	expect(label).toMatchObject({ label: "good", reason: "accepted without rework", party: "none" });
});

test("accept with rework is bad and assigned to implementer", () => {
	const [label] = labelEpisodes([episode({ rework: true })], [{ type: "accept", agent: "agent", plan: "plan", phase: "P2", rework: true }], [run("done")], 42);
	expect(label).toMatchObject({ label: "bad", reason: "accepted with rework", party: "implementer" });
});

test("penalty is bad", () => {
	const [label] = labelEpisodes([episode()], [{ type: "penalty", agent: "agent", plan: "plan", phase: "P2", kind: "scope" }], [run("done")], 42);
	expect(label).toMatchObject({ label: "bad", reason: "penalty" });
});

test("DIED and over-budget without accept are bad", () => {
	const died = labelEpisodes([episode()], [], [run("died", "DIED")], 42)[0];
	const over = labelEpisodes([episode()], [], [run("done", "OVER-BUDGET(101>100 calls)")], 42)[0];
	expect(died).toMatchObject({ label: "bad", reason: "run died without accept" });
	expect(over).toMatchObject({ label: "bad", reason: "run over budget without accept" });
});

test("a later revert of an episode commit is bad", () => {
	const repo = join(sandbox(), "repo");
	mkdirSync(repo);
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	writeFileSync(join(repo, "source.txt"), "original\n");
	git("add", "source.txt");
	git("commit", "-qm", "episode work");
	const commit = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	writeFileSync(join(repo, "source.txt"), "reverted\n");
	git("commit", "-qam", `Revert "episode work"\n\nThis reverts commit ${commit}.`);
	const [label] = labelEpisodes([episode({ repo, commits: [commit] })], [], [], 42);
	expect(label).toMatchObject({ label: "bad", reason: "episode commit later reverted", found_by: expect.any(String) });
});

test("a watermark line is ledger history but never a label", () => {
	const state = sandbox();
	appendLabel(state, { ts: 1, episode: "e", label: "good", reason: "accepted", party: "none", evidence: "accept" });
	appendWatermark(state, 50);
	expect(readWatermark(state)).toBe(50);
	expect(readLabelHistory(state)).toEqual([{ ts: 1, episode: "e", label: "good", reason: "accepted", party: "none", evidence: "accept" }]);
	expect(readLabels(state)).toEqual([expect.objectContaining({ episode: "e" })]);
	appendWatermark(state, 60);
	expect(readWatermark(state)).toBe(60);
	expect(readLabels(state)).toHaveLength(1);
});

test("readWatermark is null on a ledger without a watermark", () => {
	const state = sandbox();
	appendLabel(state, { ts: 1, episode: "e", label: "good", reason: "accepted", party: "none", evidence: "accept" });
	expect(readWatermark(state)).toBeNull();
	expect(readWatermark(sandbox())).toBeNull();
});

test("ledger writes preserve all previous bytes as an unchanged prefix and last line is effective", () => {
	const state = sandbox();
	const first = { ts: 1, episode: "e", label: "good" as const, reason: "accepted", party: "none" as const, evidence: "accept" };
	appendLabel(state, first);
	const firstBytes = readFileSync(join(state, "labels.jsonl"));
	appendLabel(state, { ...first, ts: 2, label: "bad", reason: "reverted", found_by: "fixsha" });
	const secondBytes = readFileSync(join(state, "labels.jsonl"));
	expect(secondBytes.subarray(0, firstBytes.length)).toEqual(firstBytes);
	appendLabel(state, { ...first, ts: 3, label: "unknown", reason: "relabelled" });
	const finalBytes = readFileSync(join(state, "labels.jsonl"));
	expect(finalBytes.subarray(0, secondBytes.length)).toEqual(secondBytes);
	expect(readLabels(state)).toEqual([{ ...first, ts: 3, label: "unknown", reason: "relabelled" }]);
});

test("labelEpisodes pre-matches events once per event, runs git log once per unique repo, and preserves run ambiguity rejection", () => {
	const repo = join(sandbox(), "repo");
	mkdirSync(repo);
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	writeFileSync(join(repo, "a.txt"), "1\n");
	git("add", "a.txt");
	git("commit", "-qm", "c1");
	const c1 = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	writeFileSync(join(repo, "a.txt"), "2\n");
	git("commit", "-qam", "c2");
	const c2 = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	writeFileSync(join(repo, "a.txt"), "3\n");
	git("commit", "-qam", `Revert "c2"\n\nThis reverts commit ${c2}.`);

	const episodes: Episode[] = [
		episode({ id: "a1:plan:P1@1", agent: "a1", runId: "a1", launchStart: 1, phase: "P1", repo, commits: [c1] }),
		episode({ id: "a2:plan:P2@2", agent: "a2", runId: "a2", launchStart: 2, phase: "P2", repo, commits: [c2] }),
		episode({ id: "ambig:plan:P3", agent: "ambig", runId: "ambig", phase: "P3", repo, commits: [c1] }),
	];
	const events = [
		{ type: "accept", agent: "a1", launchStart: 1, plan: "plan", phase: "P1", rework: false },
		{ type: "penalty", agent: "a1", launchStart: 1, plan: "plan", phase: "P1", kind: "lint" },
	];
	const runs: Run[] = [
		{ ...run("done"), id: "a1", launchStart: 1 },
		{ ...run("died", "DIED"), id: "ambig", launchStart: 10 },
		{ ...run("died", "DIED"), id: "ambig", launchStart: 20 },
	];

	const matchSpy = spyOn(episodesMod, "matchRunEvidence");
	const execSpy = spyOn(childProcess, "execFileSync");
	try {
		const labels = labelEpisodes(episodes, events, runs, 99);
		expect(labels.map(l => [l.episode, l.label, l.reason])).toEqual([
			["a1:plan:P1@1", "bad", "penalty"],
			["a2:plan:P2@2", "bad", "episode commit later reverted"],
			["ambig:plan:P3", "unknown", "no recorded outcome"],
		]);
		// 2 events matched once + at most 3 episode->run lookups (<= 5 calls, never 3 * 2 + 3 = 9)
		expect(matchSpy.mock.calls.length).toBeLessThanOrEqual(events.length + episodes.length);
		// 2 episodes reached revertedCommit in the same repo -> 1 git log call
		expect(execSpy.mock.calls.length).toBe(1);
	} finally {
		matchSpy.mockRestore();
		execSpy.mockRestore();
	}
});
