// Rules printer (plan 20261110_1746 P4b): `neurastream rules`. Temp home only.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rulesLines, runRules } from "../src/cli/rules.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { writeLevels } from "../src/core/rule-levels.ts";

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
