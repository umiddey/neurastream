// Core runner contract, spawn config, subagent env builder, and MultiRunSource unit tests.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MultiRunSource, type MainSession, type Run, type RunSource } from "../src/core/adapter.ts";
import { ConfigError, loadConfig } from "../src/core/config.ts";
import { buildSubagentEnv, resolveSpawnProfile } from "../src/core/runner.ts";

const TMP = mkdtempSync(join(tmpdir(), "neurastream-runner-core-"));
const HOME = join(TMP, "home");

afterAll(() => {
	rmSync(TMP, { recursive: true, force: true });
});

let seq = 0;
function writeCfg(yaml: string): string {
	const file = join(TMP, `cfg-${seq++}.yml`);
	writeFileSync(file, yaml);
	return file;
}

function makeRun(id: string, lastWriteAt: number, model = "provider/model"): Run {
	return {
		id,
		kind: "sub",
		model,
		calls: 3,
		tokens: 1000,
		cacheRead: 200,
		cost: 0.02,
		inputTokens: 400,
		prefillTokens: 900,
		status: "done",
		statusDetail: "done",
		startedAt: lastWriteAt - 10,
		lastWriteAt,
		endedAt: lastWriteAt,
		messages: [],
		scoreModel: model,
		scoreCost: 0.02,
		scoreHours: 0.01,
		scoreRunning: false,
		scoreSurvived: true,
		scoreEnd: "done",
	};
}

describe("spawn config", () => {
	test("loads template spawn defaults", () => {
		const cfg = loadConfig({ file: join(TMP, "missing.yml"), home: HOME, env: {} });
		expect(cfg.spawn).toEqual({
			default_runner: "herdr",
			fallback_harness: "",
			direction: "right",
			start_timeout_ms: 30000,
			timeout_ms: 600000,
			profiles: {},
			cache_window_min: 5,
			recovery_enabled: false,
			cache_window_by_provider: {},
			resume_commands: ["omp -r", "omp --resume", "omp --restore", "omp -c", "omp --continue"],
			pane_send_commands: ["herdr agent prompt", "herdr agent send-keys", "herdr pane send-text", "herdr pane send-keys"],
		});
	});

	test("merges spawn defaults and per-agent profiles", () => {
		const file = writeCfg(`spawn:
  direction: down
  timeout_ms: 120000
  profiles:
    coder-gemini:
      harness: agy
      runner: herdr
      model: gemini-3-pro
      args: ["--yolo"]
      env:
        CUSTOM_FLAG: "1"
`);
		const cfg = loadConfig({ file, home: HOME, env: {} });
		expect(cfg.spawn.default_runner).toBe("herdr");
		expect(cfg.spawn.direction).toBe("down");
		expect(cfg.spawn.start_timeout_ms).toBe(30000);
		expect(cfg.spawn.timeout_ms).toBe(120000);
		expect(cfg.spawn.profiles["coder-gemini"]).toEqual({
			harness: "agy",
			runner: "herdr",
			model: "gemini-3-pro",
			args: ["--yolo"],
			env: { CUSTOM_FLAG: "1" },
		});
	});

	test.each([
		["bad direction", "spawn:\n  direction: left\n", /spawn\.direction/],
		["non-positive start_timeout_ms", "spawn:\n  start_timeout_ms: 0\n", /spawn\.start_timeout_ms/],
		["non-positive timeout_ms", "spawn:\n  timeout_ms: -5\n", /spawn\.timeout_ms/],
		["bad default_runner", 'spawn:\n  default_runner: "bad runner"\n', /spawn\.default_runner/],
		["unknown profile key", "spawn:\n  profiles:\n    w1:\n      unknown_field: 1\n", /unknown key spawn\.profiles\.w1\.unknown_field/],
		["bad profile harness", 'spawn:\n  profiles:\n    w1:\n      harness: "bad/harness"\n', /spawn\.profiles\.w1\.harness/],
		["bad profile args", "spawn:\n  profiles:\n    w1:\n      args: [123]\n", /spawn\.profiles\.w1\.args/],
		["bad profile env", "spawn:\n  profiles:\n    w1:\n      env:\n        A: 1\n", /spawn\.profiles\.w1\.env/],
	])("rejects %s", (_label, yaml, pattern) => {
		expect(() => loadConfig({ file: writeCfg(yaml), home: HOME, env: {} })).toThrow(ConfigError);
		expect(() => loadConfig({ file: writeCfg(yaml), home: HOME, env: {} })).toThrow(pattern);
	});
});

describe("resolveSpawnProfile", () => {
	test("falls back to cfg.harness and cfg.spawn defaults when unconfigured", () => {
		const cfg = loadConfig({ file: join(TMP, "missing.yml"), home: HOME, env: {} });
		expect(resolveSpawnProfile("worker-a", cfg)).toEqual({
			agent: "worker-a",
			harness: "omp",
			runner: "herdr",
			direction: "right",
			startTimeoutMs: 30000,
			timeoutMs: 600000,
			args: [],
			env: {},
		});
	});

	test("resolves profile overrides and validates against known registries", () => {
		const file = writeCfg(`spawn:
  profiles:
    coder-gemini:
      harness: agy
      runner: herdr
      model: gemini-2.5-pro
      direction: down
      start_timeout_ms: 45000
      timeout_ms: 900000
      args: ["--fast"]
      env:
        FOO: bar
`);
		const cfg = loadConfig({ file, home: HOME, env: {} });
		const resolved = resolveSpawnProfile("coder-gemini", cfg, {
			knownHarnesses: ["omp", "agy"],
			knownRunners: ["herdr"],
		});
		expect(resolved).toEqual({
			agent: "coder-gemini",
			harness: "agy",
			runner: "herdr",
			model: "gemini-2.5-pro",
			direction: "down",
			startTimeoutMs: 45000,
			timeoutMs: 900000,
			args: ["--fast"],
			env: { FOO: "bar" },
		});
	});

	test("throws on empty agent name or unknown runner/harness", () => {
		const cfg = loadConfig({ file: join(TMP, "missing.yml"), home: HOME, env: {} });
		expect(() => resolveSpawnProfile("   ", cfg)).toThrow(/non-empty/);
		expect(() => resolveSpawnProfile("w1", cfg, { knownHarnesses: ["agy"] })).toThrow(/unknown harness "omp"/);
		expect(() => resolveSpawnProfile("w1", cfg, { knownRunners: ["other"] })).toThrow(/unknown runner "herdr"/);
	});
});

describe("buildSubagentEnv", () => {
	test("builds deterministic guard env vars with optional plan and extra vars", () => {
		expect(buildSubagentEnv({ agentId: "coder-1" })).toEqual({
			NEURASTREAM_ROLE: "sub",
			NEURASTREAM_AGENT_ID: "coder-1",
		});

		expect(
			buildSubagentEnv({
				agentId: "coder-2",
				plan: "/tmp/repo/docs/plans/p1.md",
				extra: {
					CUSTOM: "yes",
					NEURASTREAM_ROLE: "main",
					NEURASTREAM_AGENT_ID: "wrong",
				},
			}),
		).toEqual({
			CUSTOM: "yes",
			NEURASTREAM_ROLE: "sub",
			NEURASTREAM_AGENT_ID: "coder-2",
			NEURASTREAM_PLAN: "/tmp/repo/docs/plans/p1.md",
		});
	});

	test("rejects empty agentId", () => {
		expect(() => buildSubagentEnv({ agentId: "  " })).toThrow(/non-empty/);
	});
});

describe("MultiRunSource", () => {
	test("retains retries and unknown-start sources without using transcript time as a launch key", () => {
		const first = { ...makeRun("retry", 120), launchStart: 80 };
		const second = { ...makeRun("retry", 220), launchStart: 180 };
		const unknown = { ...makeRun("retry", 320), startedAt: null };
		const multi = new MultiRunSource([
			{ listRuns: () => [first, second, unknown], mainSession: () => null },
			{ listRuns: () => [{ ...first, lastWriteAt: 130, startedAt: 111 }, { ...unknown }], mainSession: () => null },
		]);
		expect(multi.listRuns(0).map(row => [row.launchStart, row.lastWriteAt])).toEqual([
			[undefined, 320], [undefined, 320], [180, 220], [80, 130],
		]);
		const legacy = new MultiRunSource([{ listRuns: () => [
			makeRun("old", 100), makeRun("old", 200), { ...makeRun("old", 100), lastWriteAt: 110 },
		], mainSession: () => null }]);
		expect(legacy.listRuns(0).map(row => row.startedAt)).toEqual([190, 90]);
	});
	test("merges runs sorted by lastWriteAt descending, deduplicates observations, and delegates mainSession", () => {
		const session: MainSession = { file: "/tmp/main.jsonl", calls: [{ inputPlusCache: 500 }], lastUser: null };
		const s1: RunSource = {
			listRuns: (since) => [makeRun("r1", 100), { ...makeRun("r-dup", 200, "a/1"), launchStart: 180 }].filter((r) => r.lastWriteAt >= since),
			mainSession: () => session,
		};
		const s2: RunSource = {
			listRuns: (since) => [makeRun("r2", 300), { ...makeRun("r-dup", 250, "b/2"), launchStart: 180 }].filter((r) => r.lastWriteAt >= since),
			mainSession: () => ({ file: "/tmp/other.jsonl", calls: [], lastUser: null }),
		};

		const multi = new MultiRunSource([s1, s2]);
		const runs = multi.listRuns(50);
		expect(runs.map((r) => [r.id, r.lastWriteAt, r.model])).toEqual([
			["r2", 300, "provider/model"],
			["r-dup", 250, "b/2"],
			["r1", 100, "provider/model"],
		]);
		expect(multi.mainSession()).toBe(session);
		expect(new MultiRunSource([]).mainSession()).toBeNull();
		expect(new MultiRunSource([]).listRuns(0)).toEqual([]);
	});
});
