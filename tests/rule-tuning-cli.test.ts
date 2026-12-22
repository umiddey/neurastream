// Rules printer (plan 20261110_1746 P4b): `neurastream rules`. Temp home only.

import { afterAll, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rulesLines, runRules } from "../src/cli/rules.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import * as toolGuards from "../src/core/guards/tool.ts";
import * as detectors from "../src/core/incident-detectors.ts";
import * as levelsMod from "../src/core/rule-levels.ts";
import { writeLevels } from "../src/core/rule-levels.ts";
import type { ActionsReport, RecordedReport } from "../src/core/rule-replay.ts";
import * as tuning from "../src/core/rule-tuning.ts";
import * as watch from "../src/core/watch.ts";

const DIRS: string[] = [];
afterAll(() => {
	for (const d of DIRS) rmSync(d, { recursive: true, force: true });
});

function captureRun(args: string[], dir: string): { code: number; out: string[] } {
	const lines: string[] = [];
	const orig = console.log;
	console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
	try {
		return { code: runRules(args, { home: dir }), out: lines };
	} finally {
		console.log = orig;
	}
}

function home(): { dir: string; c: Config } {
	const dir = mkdtempSync(join(tmpdir(), "rule-tuning-cli-"));
	DIRS.push(dir);
	return { dir, c: loadConfig({ home: dir, env: {} }) };
}

test("every rule is printed once, with its level", () => {
	const { c } = home();
	writeLevels(c, {
		rules: {
			"block-loop": { level: "tell", prev: "block", date: "2026-11-01" },
			"custom-kind": { level: "off", prev: "tell", date: "2026-11-02" },
		},
	});
	const lines = rulesLines(c);
	for (const id of ["block-loop", "custom-kind", "owner-correction", "release-regression"]) {
		expect(lines.filter(l => l.split(/\s+/)[0] === id)).toHaveLength(1);
	}
	expect(lines.find(l => l.startsWith("block-loop"))).toContain("tell");
	expect(lines.find(l => l.startsWith("custom-kind"))).toContain("off");
});

test("held_until is shown only on the rules that have it", () => {
	const { c } = home();
	writeLevels(c, {
		rules: { "block-loop": { level: "tell", prev: "block", date: "2026-11-01", held_until: 1_760_604_800 } },
	});
	const lines = rulesLines(c);
	expect(lines.find(l => l.startsWith("block-loop"))).toContain("held_until=1760604800");
	expect(lines.find(l => l.startsWith("owner-correction"))).not.toContain("held_until");
});

test("a corrupt levels file reads as block, and the run logs exactly one guard line", () => {
	const { dir, c } = home();
	mkdirSync(c.paths.queue_state, { recursive: true });
	writeFileSync(join(c.paths.queue_state, "rule-levels.json"), "{");
	expect(rulesLines(c).find(l => l.startsWith("block-loop"))).toContain("block");
	// runRules reads process.env; another file's applyQueueEnv may have left MAIN_GUARD_LOG/QUEUE_STATE set.
	const saved = { MAIN_GUARD_LOG: process.env.MAIN_GUARD_LOG, QUEUE_STATE: process.env.QUEUE_STATE };
	process.env.MAIN_GUARD_LOG = c.paths.guard_log;
	process.env.QUEUE_STATE = c.paths.queue_state;
	try {
		expect(runRules([], { home: dir })).toBe(0);
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
	const logged = readFileSync(c.paths.guard_log, "utf8").split("\n").filter(l => l.includes("rule-levels"));
	expect(logged).toHaveLength(1);
});

function tuningOn(dir: string): void {
	mkdirSync(join(dir, ".config/neurastream"), { recursive: true });
	writeFileSync(join(dir, ".config/neurastream/config.yml"), "tuning:\n  guards: true\n");
}

test("explain shows configured level, effective outcome and cause for a tunable guard", () => {
	const { dir, c } = home();
	tuningOn(dir);
	writeLevels(c, { rules: { "tool.shell-plan": { level: "tell", date: "2026-11-01" } } });
	const { code, out } = captureRun(["explain", "tool.shell-plan"], dir);
	expect(code).toBe(0);
	expect(out).toEqual(["tool.shell-plan configured=tell effective=tell cause=configured"]);
});

test("explain: missing guard blocks as no configured level; pinned blocks whatever is stored", () => {
	const { dir, c } = home();
	tuningOn(dir);
	writeLevels(c, { rules: { "tool.protected": { level: "off", date: "2026-11-01" } } });
	expect(captureRun(["explain", "spawn.agent-allowed"], dir).out).toEqual(["spawn.agent-allowed configured=- effective=block cause=no configured level"]);
	expect(captureRun(["explain", "tool.protected"], dir).out).toEqual(["tool.protected configured=off effective=block cause=pinned"]);
});

test("explain with guard tuning disabled: the refusal stands whatever is stored", () => {
	const { dir, c } = home();
	writeLevels(c, { rules: { "tool.shell-plan": { level: "tell", date: "2026-11-01" } } });
	const { code, out } = captureRun(["explain", "tool.shell-plan"], dir);
	expect(code).toBe(0);
	expect(out).toEqual(["tool.shell-plan configured=tell effective=block cause=guard tuning disabled"]);
});

test("explain rejects detector kinds and malformed usage with exit 2, even at tell", () => {
	const { dir, c } = home();
	writeLevels(c, { rules: { "tool-crash": { level: "tell", date: "2026-11-01" } } });
	expect(captureRun(["explain", "tool-crash"], dir)).toEqual({ code: 2, out: [] });
	for (const args of [["explain"], ["explain", "beat-failed"], ["explain", "custom-kind"], ["explain", "tool.shell-plan", "extra"], ["bogus"]]) {
		expect(runRules(args, { home: dir })).toBe(2);
	}
});

test("explain tool.unjudged: unconditional refusal, tuning does not apply, at any stored level", () => {
	const { dir, c } = home();
	tuningOn(dir);
	writeLevels(c, { rules: { "tool.unjudged": { level: "off", date: "2026-11-01" } } });
	const { code, out } = captureRun(["explain", "tool.unjudged"], dir);
	expect(code).toBe(0);
	expect(out).toEqual(["tool.unjudged configured=- effective=block cause=tuning does not apply (unconditional refusal)"]);
});

test("explain on a corrupt levels file reports the corrupt cause", () => {
	const { dir, c } = home();
	tuningOn(dir);
	mkdirSync(c.paths.queue_state, { recursive: true });
	writeFileSync(join(c.paths.queue_state, "rule-levels.json"), "{");
	const { code, out } = captureRun(["explain", "tool.shell-plan"], dir);
	expect(code).toBe(0);
	expect(out).toEqual(["tool.shell-plan configured=- effective=block cause=corrupt levels file"]);
});

test("arguments are refused with the usage exit code", () => {
	const { dir } = home();
	expect(runRules(["bogus"], { home: dir })).toBe(2);
});

function writeGuardLog(path: string, lines: string[]): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${lines.join("\n")}\n`);
}

function replayJson(args: string[], dir: string): { code: number; report: RecordedReport } {
	const { code, out } = captureRun(["replay", ...args, "--json"], dir);
	return { code, report: JSON.parse(out.join("\n")) as RecordedReport };
}

test("replay: block/tell/off transitions, half-open window, and missing/other-rule coverage", () => {
	const { dir, c } = home();
	tuningOn(dir);
	writeLevels(c, { rules: { "tool.shell-plan": { level: "tell", date: "2026-11-01" } } });
	// [1700000000, 1700000100): 1700000000 in, 1700000099 in, 1700000100 out
	writeGuardLog(c.paths.guard_log, [
		"2023-11-14T22:13:20.000Z BLOCK shell edit rule=tool.shell-plan",
		"2023-11-14T22:13:30.000Z BLOCK shell edit rule=tool.shell-plan",
		"2023-11-14T22:13:40.000Z BLOCK no rule tag",
		"2023-11-14T22:13:45.000Z BLOCK detector tag rule=tool-crash",
		"2023-11-14T22:13:50.000Z BLOCK other guard rule=spawn.agent-allowed",
		"2023-11-14T22:15:00.000Z BLOCK at upper bound rule=tool.shell-plan",
	]);
	const tellToOff = replayJson(["tool.shell-plan", "off", "--from", "1700000000", "--to", "1700000100"], dir);
	expect(tellToOff.code).toBe(0);
	expect(tellToOff.report).toMatchObject({
		mode: "recorded",
		rule: "tool.shell-plan",
		baseline: { configured: "tell", effective: "tell", cause: "configured" },
		candidate: { configured: "off", effective: "off", cause: "configured" },
		ineffective: false,
		inspected: 6,
		outOfWindow: 1,
		excludedOtherRule: 1,
		scored: 2,
		unscorable: { "missing-rule": 1, "non-guard-rule": 1 },
		denominator: 4,
		coverage: 0.5,
		added: 0,
		removed: 0,
		unchanged: 2,
		transitions: { "tell->off": 2 },
	});

	const tellToBlock = replayJson(["tool.shell-plan", "block", "--from", "1700000000", "--to", "1700000100"], dir);
	expect(tellToBlock.report).toMatchObject({
		added: 2, removed: 0, unchanged: 0, ineffective: false, transitions: { "tell->block": 2 },
	});

	writeLevels(c, { rules: { "tool.shell-plan": { level: "block", date: "2026-11-01" } } });
	const blockToTell = replayJson(["tool.shell-plan", "tell", "--from", "1700000000", "--to", "1700000100"], dir);
	expect(blockToTell.report).toMatchObject({
		added: 0, removed: 2, unchanged: 0, ineffective: false, transitions: { "block->tell": 2 },
	});
});

test("replay: disabled tuning, pinned, corrupt and tool.unjudged stay block; a missing level can be tuned", () => {
	const { dir, c } = home();
	writeLevels(c, { rules: { "tool.shell-plan": { level: "tell", date: "2026-11-01" } } });
	writeGuardLog(c.paths.guard_log, [
		"2023-11-14T22:13:20.000Z BLOCK r1 rule=tool.shell-plan",
		"2023-11-14T22:13:25.000Z BLOCK r2 rule=tool.protected",
		"2023-11-14T22:13:30.000Z BLOCK r3 rule=tool.unjudged",
	]);
	for (const lvl of ["tell", "off"] as const) {
		const dis = replayJson(["tool.shell-plan", lvl, "--from", "1700000000", "--to", "1700000100"], dir);
		expect(dis.report.baseline).toEqual({ id: "tool.shell-plan", configured: "tell", effective: "block", cause: "disabled" });
		expect(dis.report.candidate).toEqual({ id: "tool.shell-plan", configured: lvl, effective: "block", cause: "disabled" });
		expect(dis.report.ineffective).toBe(true);
	}

	tuningOn(dir);
	for (const lvl of ["tell", "off"] as const) {
		const unj = replayJson(["tool.unjudged", lvl, "--from", "1700000000", "--to", "1700000100"], dir);
		expect(unj.report.baseline).toEqual({ id: "tool.unjudged", configured: null, effective: "block", cause: "unconditional" });
		expect(unj.report.candidate).toEqual({ id: "tool.unjudged", configured: null, effective: "block", cause: "unconditional" });
		expect(unj.report.ineffective).toBe(true);
		expect(unj.report.scored).toBe(1);
	}

	const pinned = replayJson(["tool.protected", "off", "--from", "1700000000", "--to", "1700000100"], dir);
	expect(pinned.report.candidate).toEqual({ id: "tool.protected", configured: "off", effective: "block", cause: "pinned" });
	expect(pinned.report.ineffective).toBe(true);

	const missing = replayJson(["spawn.agent-allowed", "tell", "--from", "1700000000", "--to", "1700000100"], dir);
	expect(missing.report.baseline).toEqual({ id: "spawn.agent-allowed", configured: null, effective: "block", cause: "missing" });
	expect(missing.report.candidate).toEqual({ id: "spawn.agent-allowed", configured: "tell", effective: "tell", cause: "configured" });
	expect(missing.report.ineffective).toBe(false);

	writeFileSync(join(c.paths.queue_state, "rule-levels.json"), "{");
	const corrupt = replayJson(["tool.shell-plan", "off", "--from", "1700000000", "--to", "1700000100"], dir);
	expect(corrupt.code).toBe(0);
	expect(corrupt.report.baseline).toEqual({ id: "tool.shell-plan", configured: null, effective: "block", cause: "corrupt" });
	expect(corrupt.report.candidate).toEqual({ id: "tool.shell-plan", configured: null, effective: "block", cause: "corrupt" });
	expect(corrupt.report.ineffective).toBe(true);
	// Replay must not call noteCorruptLevels or write to guard_log.
	expect(readFileSync(c.paths.guard_log, "utf8")).not.toContain("rule-levels");
});

const WINDOW_ARGS = ["--from", "1700000000", "--to", "1700000100"];

/** Every file under a sandbox home with its content. */
function snapshot(dir: string): Record<string, string> {
	const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile()).toSorted();
	return Object.fromEntries(files.map((f) => [f, readFileSync(join(dir, f), "utf8")]));
}

/** One session line holding one bash call inside WINDOW_ARGS. */
function bashLine(id: string, command: string): string {
	return JSON.stringify({
		type: "message", timestamp: "2023-11-14T22:13:20.000Z",
		message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] },
	});
}

test("replay: both modes repeat byte for byte, change no file, start no live check and print no recorded text", () => {
	const { dir, c } = home();
	tuningOn(dir);
	mkdirSync(c.paths.queue_state, { recursive: true });
	writeFileSync(join(c.paths.queue_state, "rule-levels.json"), "{");
	const longRun = "abcdefgh".repeat(4);
	writeGuardLog(c.paths.guard_log, Array.from({ length: 2 }, () => `2023-11-14T22:13:20.000Z BLOCK hunter2 ${longRun} rule=tool.shell-plan`));
	const sessions = join(dir, ".omp/agent/sessions/replay-proj");
	mkdirSync(sessions, { recursive: true });
	const hit = bashLine("c1", `curl https://private.example/hunter2/${longRun}`);
	writeFileSync(join(sessions, "2023-11-14T22-13-20-000Z_replay.jsonl"), `${[hit, hit, bashLine("c2", "echo hunter2 > out.txt")].join("\n")}\n`);
	const candidate = join(dir, "candidate.json");
	writeFileSync(candidate, '{"allowed_hosts":["private.example"]}');
	const broken = join(dir, "broken.json");
	writeFileSync(broken, `{"allowed_hosts":["hunter2 ${longRun}"`);
	const recorded = ["replay", "tool.shell-plan", "off", ...WINDOW_ARGS];
	const actions = ["replay", "--actions", candidate, "--run", "MAIN 22-13-20", "--run", "MAIN 22-13-20", "--run", "hunter2", ...WINDOW_ARGS];
	const before = snapshot(dir);

	const errors = spyOn(console, "error").mockImplementation(() => {});
	const live = [
		spyOn(watch, "noteCorruptLevels"), spyOn(levelsMod, "writeLevels"), spyOn(tuning, "decideStep"),
		spyOn(detectors, "runDetectors"), spyOn(toolGuards, "checkTool"), spyOn(globalThis, "fetch"),
		spyOn(childProcess, "spawn"), spyOn(childProcess, "spawnSync"), spyOn(childProcess, "execFileSync"),
	];
	try {
		const printed: string[] = [];
		for (const args of [recorded, [...recorded, "--json"], actions, [...actions, "--json"]]) {
			const first = captureRun(args, dir);
			expect(first.code).toBe(0);
			expect(captureRun(args, dir)).toEqual(first);
			printed.push(first.out.join("\n"));
		}
		const recordedReport = JSON.parse(printed[1]!) as RecordedReport;
		expect(recordedReport).toMatchObject({ scored: 2, unchanged: 2, ineffective: true, labels: "unknown", baseline: { cause: "corrupt" } });
		expect(new Set(recordedReport.events.map((e) => e.id)).size).toBe(2);
		expect(JSON.parse(printed[3]!) as ActionsReport).toMatchObject({
			inspected: 3, duplicates: 1, absentRuns: 1, scored: 1, removed: 1, unscorable: { "unresolved-path": 1 }, denominator: 2, coverage: 0.5, labels: "unknown",
		});
		for (const file of [broken, join(dir, "hunter2.json")]) {
			expect(captureRun(["replay", "--actions", file, "--run", "MAIN 22-13-20", ...WINDOW_ARGS], dir)).toEqual({ code: 2, out: [] });
		}
		expect(errors).toHaveBeenCalledTimes(2);
		const all = [...printed, ...errors.mock.calls.map((call) => call.join(" "))].join("\n");
		for (const text of ["hunter2", longRun, "private.example", dir]) expect(all).not.toContain(text);
		for (const spy of live) expect(spy).not.toHaveBeenCalled();
	} finally {
		errors.mockRestore();
		for (const spy of live) spy.mockRestore();
	}
	expect(snapshot(dir)).toEqual(before);
});

test("replay: an empty window has unknown coverage", () => {
	const { dir } = home();
	const { report } = replayJson(["tool.shell-plan", "off", ...WINDOW_ARGS], dir);
	expect(report).toMatchObject({ inspected: 0, scored: 0, denominator: 0, coverage: null, events: [] });
	expect(captureRun(["replay", "tool.shell-plan", "off", ...WINDOW_ARGS], dir).out.join("\n")).toContain("coverage=unknown");
});

test("replay rejects invalid/missing/repeated flags, bad levels, and non-guard IDs with exit 2 before history reads", () => {
	const { dir, c } = home();
	// Write unreadable/corrupt levels — exit 2 must still happen before reading config/levels/history.
	mkdirSync(c.paths.queue_state, { recursive: true });
	writeFileSync(join(c.paths.queue_state, "rule-levels.json"), "{");
	const badCases = [
		["replay"],
		["replay", "tool-crash", "tell", "--from", "1", "--to", "2"],
		["replay", "beat-failed", "off", "--from", "1", "--to", "2"],
		["replay", "tool.shell-plan", "warn", "--from", "1", "--to", "2"],
		["replay", "tool.shell-plan", "tell", "--from", "2", "--to", "2"],
		["replay", "tool.shell-plan", "tell", "--from", "5", "--to", "2"],
		["replay", "tool.shell-plan", "tell", "--from", "NaN", "--to", "2"],
		["replay", "tool.shell-plan", "tell", "--from", "1"],
		["replay", "tool.shell-plan", "tell", "--to", "2"],
		["replay", "tool.shell-plan", "tell", "--from", "1", "--from", "1", "--to", "2"],
		["replay", "tool.shell-plan", "tell", "--from", "1", "--to", "2", "--json", "--json"],
		["replay", "tool.shell-plan", "tell", "--from", "1", "--to", "2", "--extra", "x"],
		["replay", "tool.shell-plan", "tell", "--from", "1", "--to", "2", "--run", "r1"],
		["replay", "--actions", "x.json", "--from", "1", "--to", "2"],
		["replay", "--run", "r1", "--from", "1", "--to", "2"],
		["replay", "--actions", "x.json", "--run", "--json", "--from", "1", "--to", "2"],
	];
	for (const args of badCases) {
		expect(captureRun(args, dir)).toEqual({ code: 2, out: [] });
	}
	expect(existsSync(c.paths.guard_log)).toBe(false);
});
