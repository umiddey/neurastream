// Guard tuning read red tests (plan 20261110_1746_rule_tuning, P8b): with tuning.guards off a
// refusal is unchanged; with it on, a refusal whose rule id is at tell is allowed with its reason,
// at off is allowed silently, and pinned, unset, or corrupt stays blocked.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SpawnEvent, ToolEvent } from "../src/core/adapter.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { checkSpawn, checkTool, explainRefusal, isGuardRuleId, resolveRefusal } from "../src/core/guards.ts";
import { writeLevels, type RuleLevels } from "../src/core/rule-levels.ts";

const REPO = dirname(dirname(import.meta.path));
// Scratch sits beside the worktree, never under the system temp dir.
const ROOT = join(dirname(REPO), "guard-tuning-read-scratch");
const HOME = join(ROOT, "home");
let cfg: Config;
let on: Config;
const QUEUE_ENV_BEFORE = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));

beforeAll(() => {
	mkdirSync(HOME, { recursive: true });
	cfg = loadConfig({ home: HOME, env: {} });
	on = { ...cfg, tuning: { ...cfg.tuning, guards: true } };
});

afterAll(() => {
	// applyQueueEnv writes process.env; later test files in this process must not see it.
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, QUEUE_ENV_BEFORE);
	rmSync(ROOT, { recursive: true, force: true });
});

// A main sed -i on a plan through bash: refused under tool.shell-plan, a non-pinned id.
function shellPlanWrite(): ToolEvent {
	return {
		tool: "bash",
		input: { command: "sed -i 's/a/b/' docs/plans/20261110_1746_scratch.md" },
		cwd: HOME,
		agent: "main",
		agentId: "MAIN",
		calls: 0,
		paths: [],
		command: "",
		runningJobs: [],
	};
}

// A protected guard file write: refused under tool.protected, which is pinned.
function protectedWrite(): ToolEvent {
	const path = cfg.paths.unlock;
	return { ...shellPlanWrite(), tool: "write", input: { path, content: "" }, cwd: HOME, paths: [path] };
}

function levelsWith(rules: RuleLevels["rules"]): void {
	writeLevels(cfg, { rules });
}

const RELATIVE = "tool.shell-plan";
const entry = (level: "block" | "tell" | "off") => ({ level, date: "2026-11-10" });

test("tuning.guards is off by default, and a refusal is unchanged even when its id is at tell", () => {
	expect(cfg.tuning.guards).toBe(false);
	levelsWith({ [RELATIVE]: entry("tell") });
	const d = checkTool(shellPlanWrite(), cfg);
	expect(d.allow).toBe(false);
	expect(d.reason.endsWith(` [rule ${RELATIVE}]`)).toBe(true);
});

test("tuning.guards on, id at tell: allowed, and the refusal reason is kept", () => {
	levelsWith({ [RELATIVE]: entry("tell") });
	const d = checkTool(shellPlanWrite(), on);
	expect(d.allow).toBe(true);
	expect(d.reason).toContain("is a plan file");
});

test("tuning.guards on, id at off: allowed with an empty reason", () => {
	levelsWith({ [RELATIVE]: entry("off") });
	const d = checkTool(shellPlanWrite(), on);
	expect(d.allow).toBe(true);
	expect(d.reason).toBe("");
});

test("tuning.guards on, id unset: still blocked", () => {
	levelsWith({});
	const d = checkTool(shellPlanWrite(), on);
	expect(d.allow).toBe(false);
});

test("tuning.guards on, pinned id at tell: still blocked", () => {
	levelsWith({ "tool.protected": entry("tell") });
	const d = checkTool(protectedWrite(), on);
	expect(d.allow).toBe(false);
});

test("tuning.guards on, id at explicit block: still blocked, with its rule suffix", () => {
	levelsWith({ [RELATIVE]: entry("block") });
	const d = checkTool(shellPlanWrite(), on);
	expect(d.allow).toBe(false);
	expect(d.reason.endsWith(` [rule ${RELATIVE}]`)).toBe(true);
});

// Logged is not effective (P1 trace, policy_decisions): shellPlanRefusal writes its BLOCK line
// before tuned() applies the level, so at tell/off the call is allowed yet the raw BLOCK line is
// in the log and parseBlocks/scoreGuards would count it as a fire. Explain must compute the
// outcome from level+cause, never from the log.
test("tool at tell/off: allowed, but the raw BLOCK line is still logged (logged block, no effective refusal)", () => {
	mkdirSync(dirname(cfg.paths.plan_guard_log), { recursive: true });
	for (const level of ["tell", "off"] as const) {
		writeFileSync(cfg.paths.plan_guard_log, "");
		levelsWith({ [RELATIVE]: entry(level) });
		const d = checkTool(shellPlanWrite(), on);
		expect(d.allow).toBe(true);
		expect(readFileSync(cfg.paths.plan_guard_log, "utf8")).toContain(`rule=${RELATIVE}`);
	}
});

// Spawn parity (P1): checkSpawn goes through the same tuned() mapping. spawn.agent-allowed is a
// non-pinned early deny that logs nothing, so even a blocked spawn leaves no BLOCK line.
function disallowedSpawn(): SpawnEvent {
	return { agent: "nobody", invocationKind: "task", brief: "Work P1" };
}

const SPAWN_RULE = "spawn.agent-allowed";

test("spawn: disabled tuning leaves the refusal intact even at tell", () => {
	levelsWith({ [SPAWN_RULE]: entry("tell") });
	const d = checkSpawn(disallowedSpawn(), cfg);
	expect(d.allow).toBe(false);
	expect(d.reason.endsWith(` [rule ${SPAWN_RULE}]`)).toBe(true);
});

test("spawn: tell keeps the reason, off drops it, explicit block and missing block", () => {
	levelsWith({ [SPAWN_RULE]: entry("tell") });
	const tell = checkSpawn(disallowedSpawn(), on);
	expect(tell.allow).toBe(true);
	expect(tell.reason).toContain("is not in");
	levelsWith({ [SPAWN_RULE]: entry("off") });
	const off = checkSpawn(disallowedSpawn(), on);
	expect(off.allow).toBe(true);
	expect(off.reason).toBe("");
	levelsWith({ [SPAWN_RULE]: entry("block") });
	expect(checkSpawn(disallowedSpawn(), on).allow).toBe(false);
	levelsWith({});
	expect(checkSpawn(disallowedSpawn(), on).allow).toBe(false);
});

test("spawn: corrupt levels file blocks, and a blocked spawn writes no BLOCK line for the early deny", () => {
	mkdirSync(cfg.paths.queue_state, { recursive: true });
	writeFileSync(join(cfg.paths.queue_state, "rule-levels.json"), "{ not json");
	for (const p of [cfg.paths.guard_log, cfg.paths.plan_guard_log]) {
		mkdirSync(dirname(p), { recursive: true });
		writeFileSync(p, "");
	}
	const d = checkSpawn(disallowedSpawn(), on);
	expect(d.allow).toBe(false);
	const logged = [cfg.paths.guard_log, cfg.paths.plan_guard_log]
		.filter(p => existsSync(p))
		.map(p => readFileSync(p, "utf8"))
		.join("\n");
	expect(logged).not.toContain(`rule=${SPAWN_RULE}`);
});

// explainRefusal is tuned()'s offline twin (P2): same verdict as the live check, with the cause.
test("explainRefusal agrees with the live tool outcome at every level cause", () => {
	const cases = [
		{ rules: { [RELATIVE]: entry("tell") }, use: on, want: { configured: "tell", effective: "tell", cause: "configured" } },
		{ rules: { [RELATIVE]: entry("off") }, use: on, want: { configured: "off", effective: "off", cause: "configured" } },
		{ rules: { [RELATIVE]: entry("block") }, use: on, want: { configured: "block", effective: "block", cause: "configured" } },
		{ rules: {}, use: on, want: { configured: null, effective: "block", cause: "missing" } },
		{ rules: { [RELATIVE]: entry("tell") }, use: cfg, want: { configured: "tell", effective: "block", cause: "disabled" } },
	] as const;
	for (const { rules, use, want } of cases) {
		levelsWith(rules);
		const live = checkTool(shellPlanWrite(), use);
		const ex = explainRefusal(RELATIVE, use);
		expect(ex).toEqual({ id: RELATIVE, ...want });
		expect(live.allow).toBe(want.effective !== "block");
	}
	levelsWith({ "tool.protected": entry("tell") });
	expect(explainRefusal("tool.protected", on)).toEqual({ id: "tool.protected", configured: "tell", effective: "block", cause: "pinned" });
});

test("tuning.guards on, corrupt levels file: every id blocks", () => {
	mkdirSync(cfg.paths.queue_state, { recursive: true });
	writeFileSync(join(cfg.paths.queue_state, "rule-levels.json"), "{ not json");
	const d = checkTool(shellPlanWrite(), on);
	expect(d.allow).toBe(false);
});

test("resolveRefusal: guard id boundary, unconditional tool.unjudged, disabled tuning and corrupt levels", () => {
	expect(isGuardRuleId("tool.shell-plan")).toBe(true);
	expect(isGuardRuleId("spawn.agent-allowed")).toBe(true);
	expect(isGuardRuleId("main.push-merge")).toBe(true);
	expect(isGuardRuleId("sub.wait")).toBe(true);
	expect(isGuardRuleId("tool-crash")).toBe(false);
	expect(isGuardRuleId("tool.")).toBe(false);
	expect(isGuardRuleId("other.rule")).toBe(false);

	expect(resolveRefusal("tool.unjudged", { rules: { "tool.unjudged": entry("off") } }, true)).toEqual({
		id: "tool.unjudged", configured: null, effective: "block", cause: "unconditional",
	});
	expect(resolveRefusal("tool.unjudged", { rules: { "tool.unjudged": entry("tell") } }, false)).toEqual({
		id: "tool.unjudged", configured: null, effective: "block", cause: "unconditional",
	});
	expect(resolveRefusal(RELATIVE, { rules: { [RELATIVE]: entry("off") } }, false)).toEqual({
		id: RELATIVE, configured: "off", effective: "block", cause: "disabled",
	});
	expect(resolveRefusal(RELATIVE, { rules: {}, corrupt: true }, true)).toEqual({
		id: RELATIVE, configured: null, effective: "block", cause: "corrupt",
	});
});
