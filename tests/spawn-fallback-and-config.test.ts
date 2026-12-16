// Tests for spawn `fallback_harness` resolution/retry, native subagent tool blocking under HERDR_ENV=1
// in `agy`/`claude`, and `neurastream config set|get|list` for `spawn.fallback_harness` + `spawn.profiles.*`.

import { afterAll, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { allAdapters, getAdapter } from "../src/adapters/index.ts";
import { ensureAgyTrustedWorkspace, handleAgyHook } from "../src/adapters/agy/adapter.ts";
import { handleClaudeHook } from "../src/adapters/claude/adapter.ts";
import { liveHerdrSubagents } from "../src/adapters/shared.ts";
import { runConfigKeys } from "../src/cli/config-set.ts";
import { runSpawn } from "../src/cli/spawn.ts";
import { configFile, loadConfig, type Config } from "../src/core/config.ts";
import { resolveSpawnProfile, type AgentRunner, type SpawnHandle, type SpawnLaunchSpec } from "../src/core/runner.ts";
import { appendRunRow, endRunRow } from "../src/core/oc-run.ts";
import { briefHashOf, readRecoveryReservations, recoveryAccepted, recoveryKey } from "../src/core/recovery.ts";
import { fileClaimStore } from "../src/core/claims.ts";
import { nowSec } from "../src/core/clock.ts";

const TMP = mkdtempSync(join(tmpdir(), "neurastream-home-fallback-"));
const HOME = join(TMP, "home");
const CONFIG_FILE = configFile(HOME);

const savedQueueEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
for (const k of Object.keys(savedQueueEnv)) delete process.env[k];

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, savedQueueEnv);
	rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
	rmSync(HOME, { recursive: true, force: true });
	mkdirSync(HOME, { recursive: true });
});

function writeConfig(text: string): void {
	mkdirSync(dirname(CONFIG_FILE), { recursive: true });
	writeFileSync(CONFIG_FILE, text);
}

async function capture(fn: () => number | Promise<number>): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const log = console.log;
	const error = console.error;
	console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
	console.error = (...a: unknown[]) => void err.push(a.map(String).join(" "));
	try {
		const code = await fn();
		return { code, out: out.join("\n"), err: err.join("\n") };
	} finally {
		console.log = log;
		console.error = error;
	}
}

test("resolveSpawnProfile resolves per-profile and global fallback_harness and validates slugs", () => {
	writeConfig(
		[
			"harness: omp",
			"spawn:",
			"  fallback_harness: agy",
			"  profiles:",
			"    fable:",
			"      harness: omp",
			"      fallback_harness: claude",
			"    same:",
			"      harness: omp",
			"      fallback_harness: omp",
		].join("\n") + "\n",
	);
	const cfg = loadConfig({ home: HOME });
	const known = { knownHarnesses: ["agy", "claude", "codex", "omp"], knownRunners: ["herdr"] };

	const fable = resolveSpawnProfile("fable", cfg, known);
	expect(fable.harness).toBe("omp");
	expect(fable.fallbackHarness).toBe("claude");

	// Unlisted agent inherits opts.defaultHarness (Main's native harness) when provided, else cfg.harness.
	const nativeDefault = resolveSpawnProfile("other", cfg, { ...known, defaultHarness: "claude" });
	expect(nativeDefault.harness).toBe("claude");
	expect(nativeDefault.fallbackHarness).toBe("agy");

	// Explicit profile harness ("omp") overrides opts.defaultHarness ("claude").
	const explicitOverride = resolveSpawnProfile("fable", cfg, { ...known, defaultHarness: "claude" });
	expect(explicitOverride.harness).toBe("omp");
	expect(explicitOverride.fallbackHarness).toBe("claude");

	// Without defaultHarness, unlisted agent falls back to cfg.harness ("omp").
	const unlisted = resolveSpawnProfile("other", cfg, known);
	expect(unlisted.harness).toBe("omp");
	expect(unlisted.fallbackHarness).toBe("agy");

	// Same primary and fallback collapses fallbackHarness to undefined.
	const same = resolveSpawnProfile("same", cfg, known);
	expect(same.fallbackHarness).toBeUndefined();

	expect(() => resolveSpawnProfile("fable", cfg, { knownHarnesses: ["omp"], knownRunners: ["herdr"] })).toThrow(
		/unknown fallback_harness "claude"/,
	);
});

test("runSpawn tries primary harness first and falls back to fallback_harness on start failure", async () => {
	const agentDir = join(HOME, ".config/neurastream");
	const repoDir = join(HOME, "repo");
	const planFile = join(repoDir, "docs/plans/20261129_fallback.md");
	mkdirSync(dirname(planFile), { recursive: true });
	mkdirSync(join(repoDir, "src"), { recursive: true });
	mkdirSync(join(agentDir, "notes"), { recursive: true });
	mkdirSync(join(agentDir, "blockers"), { recursive: true });
	mkdirSync(join(HOME, ".local/state/queue"), { recursive: true });
	writeFileSync(join(agentDir, "blockers/no-push"), "#!/usr/bin/env bash\nexit 0\n");
	chmodSync(join(agentDir, "blockers/no-push"), 0o755);
	writeFileSync(join(repoDir, "src/a.ts"), "export const a = 1;\n");
	spawnSync("git", ["init", "-q"], { cwd: repoDir });
	writeFileSync(
		planFile,
		[
			"# Fallback Plan",
			"Worktree: -",
			"Branch: feat/fb",
			"## Goal",
			"- Test fallback.",
			"## Forbidden",
			"- None.",
			"## Blockers",
			"- no-push",
			"## Phases",
			"- [ ] P1 do it — verify: `bun test`",
			"## Done check",
			"`bun test`",
			"## Code read by Main",
			"- src/a.ts",
			"## Progress",
			"Status: open",
			"- 2026-11-29 10:00 Main: ready",
		].join("\n") + "\n",
	);
	writeFileSync(join(agentDir, "notes/subagents.md"), "## Allowed\n\n- `fable`\n");
	writeFileSync(join(agentDir, "CANCELLED.md"), "");
	writeFileSync(join(agentDir, "INDEX.md"), `${planFile}\n`);
	writeConfig(
		[
			"harness: omp",
			"review:",
			"  agents: []",
			"  plan: false",
			"spawn:",
			"  profiles:",
			"    fable:",
			"      harness: omp",
			"      fallback_harness: claude",
		].join("\n") + "\n",
	);

	const starts: SpawnLaunchSpec[] = [];
	const stopped: string[] = [];
	const mockRunner: AgentRunner = {
		name: "herdr",
		async start(spec: SpawnLaunchSpec): Promise<SpawnHandle> {
			starts.push(spec);
			if (spec.kind === "omp") throw new Error("omp startup timeout");
			return { runner: "herdr", target: spec.name, name: spec.name, paneId: "pane-fb-1", kind: spec.kind, cwd: spec.cwd };
		},
		async send() {
			return { state: "done" };
		},
		async wait() {
			return { state: "done" };
		},
		async read() {
			return "fallback helper output";
		},
		async list() {
			return [];
		},
		async stop(handle) {
			stopped.push(typeof handle === "string" ? handle : handle.paneId);
		},
	};

	const out: string[] = [];
	const err: string[] = [];
	const brief = [
		`Plan: ${planFile}`,
		"MR: none open",
		"Worktree: -",
		"Never push.",
		"Stop and report within ~40 calls.",
		"Run P1.",
	].join("\n");
	const code = await runSpawn(["--agent", "fable", "--plan", planFile, "--brief", brief, "--json"], {
		loadConfig: () => loadConfig({ home: HOME }),
		getAdapter,
		allAdapters,
		getRunner: () => mockRunner,
		knownRunners: () => ["herdr"],
		cwd: () => HOME,
		out: (line) => void out.push(line),
		err: (line) => void err.push(line),
	});

	expect(code).toBe(0);
	expect(starts.map((s) => s.kind)).toEqual(["omp", "claude"]);
	expect(stopped).toEqual(["pane-fb-1"]);
	const parsed = JSON.parse(out.join("\n"));
	expect(parsed.ok).toBe(true);
	expect(parsed.harness).toBe("claude");
	expect(parsed.fallbackFrom).toBe("omp");
	expect(parsed.output).toBe("fallback helper output");
});

test("runSpawn does not fall back when checkSpawn refuses a disallowed agent", async () => {
	const agentDir = join(HOME, ".config/neurastream");
	mkdirSync(join(agentDir, "notes"), { recursive: true });
	writeFileSync(join(agentDir, "notes/subagents.md"), "## Allowed\n- glm\n");
	writeFileSync(join(agentDir, "INDEX.md"), "");
	writeConfig("harness: omp\nspawn:\n  fallback_harness: claude\n");

	let startCalls = 0;
	const mockRunner: AgentRunner = {
		name: "herdr",
		async start() {
			startCalls++;
			throw new Error("should not be called");
		},
		async send() {
			return { state: "done" };
		},
		async wait() {
			return { state: "done" };
		},
		async read() {
			return "";
		},
		async list() {
			return [];
		},
		async stop() {},
	};

	const err: string[] = [];
	const code = await runSpawn(["--agent", "rogue", "--brief", "blocked brief"], {
		loadConfig: () => loadConfig({ home: HOME }),
		getAdapter,
		allAdapters,
		getRunner: () => mockRunner,
		knownRunners: () => ["herdr"],
		cwd: () => HOME,
		out: () => {},
		err: (line) => void err.push(line),
	});

	expect(code).toBe(2);
	expect(startCalls).toBe(0);
	expect(err.join("\n")).toContain("not in");
});

test("agy and claude PreToolUse block native subagent tools under HERDR_ENV=1 and allow them outside herdr", () => {
	const cfg = loadConfig({ home: HOME });

	// agy inside HERDR_ENV=1 as Main -> deny invoke_subagent
	const agyPayload = JSON.stringify({ toolCall: { name: "invoke_subagent", args: { TypeName: "self", Prompt: "hi" } } });
	const agyDenied = handleAgyHook("pre-tool", agyPayload, cfg, { NEURASTREAM_MAIN_LAUNCHER: "1", HERDR_ENV: "1" });
	expect(agyDenied.code).toBe(0);
	const agyDeniedJson = JSON.parse(agyDenied.stdout);
	expect(agyDeniedJson.decision).toBe("deny");
	expect(agyDeniedJson.reason).toContain("neurastream spawn");

	// agy outside HERDR_ENV -> allowed
	const agyAllowed = handleAgyHook("pre-tool", agyPayload, cfg, { NEURASTREAM_MAIN_LAUNCHER: "1" });
	expect(JSON.parse(agyAllowed.stdout).decision).toBe("allow");

	// claude inside HERDR_ENV=1 as Main -> deny Agent and Task
	for (const toolName of ["Agent", "Task"]) {
		const claudePayload = JSON.stringify({ tool_name: toolName, tool_input: { prompt: "do work" }, cwd: HOME });
		const claudeDenied = handleClaudeHook("pre-tool", claudePayload, cfg, { NEURASTREAM_MAIN_LAUNCHER: "1", HERDR_ENV: "1" });
		expect(claudeDenied.code).toBe(0);
		const parsed = JSON.parse(claudeDenied.stdout);
		expect(parsed.hookSpecificOutput.permissionDecision).toBe("deny");
		expect(parsed.hookSpecificOutput.permissionDecisionReason).toContain("neurastream spawn");

		// outside HERDR_ENV -> allowed (empty stdout)
		const claudeAllowed = handleClaudeHook("pre-tool", claudePayload, cfg, { NEURASTREAM_MAIN_LAUNCHER: "1" });
		expect(claudeAllowed.stdout).toBe("");
	}
});

test("neurastream config set|get|list supports spawn.fallback_harness and spawn.profiles.<agent>.<field>", async () => {
	// Start from a config with inline `profiles: {}` to prove setPath expands it cleanly.
	writeConfig("harness: omp\nspawn:\n  default_runner: herdr\n  profiles: {}   # keep comment\n");

	expect((await capture(() => runConfigKeys(["set", "spawn.fallback_harness", "agy"], HOME))).code).toBe(0);
	expect((await capture(() => runConfigKeys(["set", "spawn.profiles.fable.harness", "omp"], HOME))).code).toBe(0);
	expect((await capture(() => runConfigKeys(["set", "spawn.profiles.fable.fallback_harness", "claude"], HOME))).code).toBe(0);
	expect((await capture(() => runConfigKeys(["set", "spawn.profiles.fable.runner", "herdr"], HOME))).code).toBe(0);

	const rawText = readFileSync(CONFIG_FILE, "utf8");
	expect(rawText).toContain("# keep comment");
	expect(rawText).not.toContain("profiles: {}");

	const gotFallback = await capture(() => runConfigKeys(["get", "spawn.fallback_harness"], HOME));
	expect(gotFallback.code).toBe(0);
	expect(gotFallback.out).toBe("agy");

	const gotProfileHarness = await capture(() => runConfigKeys(["get", "spawn.profiles.fable.harness"], HOME));
	expect(gotProfileHarness.code).toBe(0);
	expect(gotProfileHarness.out).toBe("omp");

	const gotProfileFallback = await capture(() => runConfigKeys(["get", "spawn.profiles.fable.fallback_harness"], HOME));
	expect(gotProfileFallback.code).toBe(0);
	expect(gotProfileFallback.out).toBe("claude");

	// Unset profile field returns empty string without throwing.
	const gotUnset = await capture(() => runConfigKeys(["get", "spawn.profiles.unknown.harness"], HOME));
	expect(gotUnset.code).toBe(0);
	expect(gotUnset.out).toBe("");

	// List includes configured profile fields.
	const listed = await capture(() => runConfigKeys(["list"], HOME));
	expect(listed.code).toBe(0);
	expect(listed.out).toContain("spawn.fallback_harness = agy");
	expect(listed.out).toContain("spawn.profiles.fable.harness = omp");
	expect(listed.out).toContain("spawn.profiles.fable.fallback_harness = claude");

	// Clearing fallback_harness to empty string works.
	expect((await capture(() => runConfigKeys(["set", "spawn.fallback_harness", ""], HOME))).code).toBe(0);
	expect((await capture(() => runConfigKeys(["get", "spawn.fallback_harness"], HOME))).out).toBe("");

	// Invalid profile field is rejected and leaves file untouched.
	const before = readFileSync(CONFIG_FILE, "utf8");
	const bad = await capture(() => runConfigKeys(["set", "spawn.profiles.fable.bogus", "x"], HOME));
	expect(bad.code).toBe(1);
	expect(readFileSync(CONFIG_FILE, "utf8")).toBe(before);
});

test("agyAdapter.subagentLaunchSpec forwards --model and --dangerously-skip-permissions without duplicating it", () => {
	const agy = getAdapter({ harness: "agy" });
	expect(
		agy.subagentLaunchSpec?.({
			agent: "gemini",
			harness: "agy",
			runner: "herdr",
			model: "gemini-4-hydrogen-high",
			direction: "right",
			startTimeoutMs: 30000,
			timeoutMs: 600000,
			args: [],
			env: {},
		}),
	).toEqual({
		kind: "agy",
		args: ["--model", "gemini-4-hydrogen-high", "--dangerously-skip-permissions"],
	});

	expect(
		agy.subagentLaunchSpec?.({
			agent: "gemini",
			harness: "agy",
			runner: "herdr",
			direction: "right",
			startTimeoutMs: 30000,
			timeoutMs: 600000,
			args: ["--dangerously-skip-permissions", "--quiet"],
			env: {},
		}),
	).toEqual({
		kind: "agy",
		args: ["--dangerously-skip-permissions", "--quiet"],
	});
});

test("ensureAgyTrustedWorkspace pre-trusts work_roots directories in ~/.gemini/antigravity-cli/settings.json and skips outside dirs", () => {
	writeConfig(`paths:\n  work_roots: ["${join(HOME, "projects")}"]\n`);
	const cfg = loadConfig({ home: HOME });
	const settingsFile = join(HOME, ".gemini", "antigravity-cli", "settings.json");
	mkdirSync(dirname(settingsFile), { recursive: true });
	writeFileSync(settingsFile, `${JSON.stringify({ model: "Gemini 4 Neon (Medium)", trustedWorkspaces: [join(HOME, "projects")] }, null, 2)}\n`);

	const worktree = join(cfg.paths.work_roots[0] ?? join(HOME, "projects"), "pm-gf0240.wt");
	ensureAgyTrustedWorkspace(worktree, cfg);
	const after = JSON.parse(readFileSync(settingsFile, "utf8")) as { model: string; trustedWorkspaces: string[] };
	expect(after.model).toBe("Gemini 4 Neon (Medium)");
	expect(after.trustedWorkspaces).toEqual([join(HOME, "projects"), worktree]);

	// Idempotent on repeat call
	ensureAgyTrustedWorkspace(worktree, cfg);
	expect(JSON.parse(readFileSync(settingsFile, "utf8")).trustedWorkspaces).toEqual([join(HOME, "projects"), worktree]);

	// Outside work_roots is ignored
	const outside = join(TMP, "outside-dir");
	ensureAgyTrustedWorkspace(outside, cfg);
	expect(JSON.parse(readFileSync(settingsFile, "utf8")).trustedWorkspaces).not.toContain(outside);
});

test("liveHerdrSubagents returns only working herdr panes tracked in staffing.json, excluding Main and manual panes", () => {
	const cfg = loadConfig({ home: HOME });
	expect(liveHerdrSubagents({}, cfg)).toEqual([]);

	const fakeHerdr = join(TMP, "fake-herdr-stop.sh");
	writeFileSync(
		fakeHerdr,
		`#!/bin/sh
echo '{"result":{"agents":[{"pane_id":"w5:pK","agent":"agy","agent_status":"working"},{"pane_id":"w5:p9","agent":"agy","agent_status":"working"},{"pane_id":"w5:p10","agent":"agy","name":"manual-pane","agent_status":"working"},{"pane_id":"w5:p14","agent":"agy","name":"e2p413impl6","agent_status":"working"},{"pane_id":"w5:pQ","agent":"omp","name":"idle-helper","agent_status":"idle"}]}}'
`,
	);
	chmodSync(fakeHerdr, 0o755);

	// Nothing staffed yet -> empty
	const env = { HERDR_ENV: "1", HERDR_PANE_ID: "w5:pK", HERDR_BIN_PATH: fakeHerdr };
	expect(liveHerdrSubagents(env, cfg)).toEqual([]);

	// Record e2p413impl6 and idle-helper in staffing.json -> only working staffed e2p413impl6 is returned
	mkdirSync(cfg.paths.queue_state, { recursive: true });
	writeFileSync(
		join(cfg.paths.queue_state, "staffing.json"),
		JSON.stringify({ "/tmp/plan.md": { names: ["e2p413impl6", "idle-helper"], at: 1 } }),
	);
	expect(liveHerdrSubagents(env, cfg)).toEqual(["e2p413impl6"]);

	// When idle-helper holds a live heavy-run PID, it is also treated as live
	mkdirSync(dirname(cfg.paths.heavy_owner), { recursive: true });
	writeFileSync(cfg.paths.heavy_owner, `Idle-Helper | raw spec | since 2026-11-29 16:00:00 | pid ${process.pid}\n`);
	expect(liveHerdrSubagents(env, cfg)).toEqual(["e2p413impl6", "idle-helper"]);
	rmSync(cfg.paths.heavy_owner, { force: true });
});

function recoveryFixture(enabled: boolean) {
	const agentDir = join(HOME, ".config/neurastream");
	const repoDir = join(HOME, "repo");
	const planFile = join(repoDir, "docs/plans/20261129_fallback.md");
	mkdirSync(dirname(planFile), { recursive: true });
	mkdirSync(join(repoDir, "src"), { recursive: true });
	mkdirSync(join(agentDir, "notes"), { recursive: true });
	mkdirSync(join(agentDir, "blockers"), { recursive: true });
	mkdirSync(join(HOME, ".local/state/queue"), { recursive: true });
	writeFileSync(join(agentDir, "blockers/no-push"), "#!/usr/bin/env bash\nexit 0\n");
	chmodSync(join(agentDir, "blockers/no-push"), 0o755);
	writeFileSync(join(repoDir, "src/a.ts"), "export const a = 1;\n");
	spawnSync("git", ["init", "-q"], { cwd: repoDir });
	spawnSync("git", ["add", "-A"], { cwd: repoDir });
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: repoDir });
	writeFileSync(planFile, ["# Fallback Plan", "Worktree: -", "Branch: feat/fb", "## Goal", "- Test fallback.", "## Forbidden", "- None.", "## Blockers", "- no-push", "## Phases", "- [ ] P1 do it — verify: `bun test`", "## Done check", "`bun test`", "## Code read by Main", "- src/a.ts", "## Progress", "Status: open", "- 2026-11-29 10:00 Main: ready"].join("\n") + "\n");
	spawnSync("git", ["add", "-A"], { cwd: repoDir });
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "plan"], { cwd: repoDir });
	writeFileSync(join(agentDir, "notes/subagents.md"), "## Allowed\n\n- `fable`\n");
	writeFileSync(join(agentDir, "CANCELLED.md"), "");
	writeFileSync(join(agentDir, "INDEX.md"), planFile + "\n");
	writeConfig(["harness: omp", "review:", "  agents: []", "  plan: false", "spawn:", "  recovery_enabled: " + String(enabled), "  profiles:", "    fable:", "      harness: omp", "      fallback_harness: claude"].join("\n") + "\n");
	const cfg = loadConfig({ home: HOME });
	const head = spawnSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
	const brief = ["Plan: " + planFile, "MR: none open", "Worktree: -", "Never push.", "Stop and report within ~40 calls.", "Run P1."].join("\n");
	appendRunRow(cfg, { agent: "fable", model: "m", plan: planFile, cwd: repoDir, start: 111, profile: "fable", briefHash: briefHashOf(brief), revision: head, callBudget: 40, timeoutMs: 600000 });
	endRunRow(cfg, "fable", 111, { exit: 1, final: false, tail: "boom" });
	mkdirSync(cfg.paths.queue_state, { recursive: true });
	fileClaimStore(cfg.paths.queue_state, () => nowSec(), cfg.queue.claim_ttl_min).claim(planFile, process.env.NEURASTREAM_MAIN_ID ?? "main");
	return { cfg, planFile, repoDir, brief };
}
function recoveryRunner(starts: string[]): AgentRunner {
	const runner: AgentRunner = {
		name: "herdr",
		async start(spec) {
			starts.push(spec.kind);
			if (spec.kind === "omp") throw new Error("omp startup timeout");
			return { runner: "herdr", target: spec.name, name: spec.name, paneId: "pane-rec-1", kind: spec.kind, cwd: spec.cwd };
		},
		async send() { return { state: "done" }; },
		async wait() { return { state: "done" }; },
		async read() { return "recovered output"; },
		async list() { return []; },
		async stop() {},
	};
	return runner;
}
async function runRecoverySpawn(f: { cfg: Config; planFile: string; repoDir: string; brief: string }, starts: string[], extraEnv?: NodeJS.ProcessEnv) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runSpawn(["--agent", "fable", "--plan", f.planFile, "--brief", f.brief, "--recover-root", "111", "--json"], {
		loadConfig: () => f.cfg,
		getAdapter,
		allAdapters,
		getRunner: () => recoveryRunner(starts),
		knownRunners: () => ["herdr"],
		cwd: () => f.repoDir,
		env: extraEnv ?? process.env,
		out: (line) => void out.push(line),
		err: (line) => void err.push(line),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}
test("bounded recovery: fallback inside the reservation, accepted replacement, dedupe on retry", async () => {
	const f = recoveryFixture(true);
	const starts: string[] = [];
	const first = await runRecoverySpawn(f, starts);
	expect(first.out).toContain("recovered output");
	expect(first.code).toBe(0);
	expect(starts).toEqual(["omp", "claude"]);
	const key = recoveryKey("fable", 111);
	const res = readRecoveryReservations(f.cfg)[key];
	expect(res?.state).toBe("dispatched");
	expect(res?.replacementName).toBe("fable");
	expect(recoveryAccepted(f.cfg, key)).toBe(true);
	starts.length = 0;
	const again = await runRecoverySpawn(f, starts);
	expect(again.code).toBe(2);
	expect(starts).toEqual([]);
});
test("bounded recovery: disabled mode refuses before any start", async () => {
	const f = recoveryFixture(false);
	const starts: string[] = [];
	const r = await runRecoverySpawn(f, starts);
	expect(r.code).toBe(2);
	expect(starts).toEqual([]);
	expect(readRecoveryReservations(f.cfg)[recoveryKey("fable", 111)]).toBeUndefined();
});
test("bounded recovery: a cancelled retry (sub role) charges nothing", async () => {
	const f = recoveryFixture(true);
	const starts: string[] = [];
	const r = await runRecoverySpawn(f, starts, { ...process.env, NEURASTREAM_ROLE: "sub" });
	expect(r.code).toBe(2);
	expect(starts).toEqual([]);
	expect(readRecoveryReservations(f.cfg)[recoveryKey("fable", 111)]).toBeUndefined();
});
