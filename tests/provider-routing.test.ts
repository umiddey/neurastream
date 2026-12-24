// Unit and E2E tests for cross-harness provider availability routing:
// spawn.profiles.<agent>.provider/role validation, agentProvider, reachableAgentsLine,
// providerOutProblem in checkSpawn + taskLaunch/spawnProblem, agy SessionStart injection,
// and runSpawn automatic rate-limit recording.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { allAdapters, getAdapter } from "../src/adapters/index.ts";
import { agyQuota, agyQuotaWindows, handleAgyHook } from "../src/adapters/agy/adapter.ts";
import { codexQuota } from "../src/adapters/codex/adapter.ts";
import { buildContinuitySnapshot, buildSessionStartContext } from "../src/adapters/hook-bridge.ts";
import { runConfigKeys } from "../src/cli/config-set.ts";
import { runSpawn } from "../src/cli/spawn.ts";
import { strftime } from "../src/core/clock.ts";
import { utcDate, writeFreeCache } from "../src/core/free-models.ts";
import { ConfigError, configFile, loadConfig, type Config } from "../src/core/config.ts";
import { checkSpawn, preferProblem, providerOutProblem, spawnProblem, taskLaunch } from "../src/core/guards.ts";
import { agentProvider, agentsForWork, harnessProviderLines, outUntil, providersLine, quotaAdvisories, reachableAgentsLine, readOut, recordOut, resetEpochFromText, saveQuota, type QuotaReport, type QuotaWindow } from "../src/core/provider-state.ts";
import { quotaReset } from "../src/core/quota-reset.ts";
import { wallToEpoch } from "../src/core/reset-time.ts";
import { resolveSpawnProfile, type AgentRunner, type SpawnHandle, type SpawnLaunchSpec } from "../src/core/runner.ts";

const REPO = join(import.meta.dir, "..");

// These tests act as Main against fake runners; a suite started by a helper must not inherit its role.
const savedRole = process.env.NEURASTREAM_ROLE;
delete process.env.NEURASTREAM_ROLE;
afterAll(() => {
	if (savedRole !== undefined) process.env.NEURASTREAM_ROLE = savedRole;
});
const TMP = mkdtempSync("/tmp/neurastream-home-routing-");
const NOW = 1_764_500_000;

const savedQueueEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
const savedNow = process.env.NEURASTREAM_NOW;
for (const k of Object.keys(savedQueueEnv)) delete process.env[k];
process.env.NEURASTREAM_NOW = String(NOW);

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, savedQueueEnv);
	if (savedNow === undefined) delete process.env.NEURASTREAM_NOW;
	else process.env.NEURASTREAM_NOW = savedNow;
	rmSync(TMP, { recursive: true, force: true });
});

const iso = (epoch: number): string => new Date(epoch * 1000).toISOString();

/** `agy usage --json`, cut down to the read fields; the values are made up. */
const AGY_USAGE = JSON.stringify({
	status: "SUCCESS",
	command: {
		name: "usage",
		data: {
			groups: [
				{ name: "Gemini Models", buckets: [
					{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: iso(NOW + 500_000) },
					{ id: "gemini-5h", window: "5h", remaining_fraction: 0.5, reset_time: iso(NOW + 9000) },
				] },
				{ name: "Claude and GPT models", buckets: [
					{ id: "3p-weekly", window: "weekly", remaining_fraction: 0, reset_time: iso(NOW + 90_000) },
					{ id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 },
				] },
				{ name: "Some new group", buckets: [{ id: "x", window: "5h", remaining_fraction: 1, reset_time: iso(NOW + 9000) }] },
			],
		},
	},
});

test("agy usage maps known groups to model scopes; disabled limits, new groups and bad output give nothing", () => {
	expect(agyQuotaWindows(AGY_USAGE, NOW).map(w => [w.window, w.scope, w.remaining, w.resetAt])).toEqual([
		["weekly", "model:gemini*", 90, NOW + 500_000],
		["5h", "model:gemini*", 50, NOW + 9000],
		["weekly", "model:claude*,model:gpt*", 0, NOW + 90_000],
	]);
	for (const raw of ["", "not json", "[]", "{}", '{"command":{"data":{"groups":[null,{"name":"Gemini Models"}]}}}']) {
		expect(agyQuotaWindows(raw, NOW)).toEqual([]);
	}
});

test("agyQuota runs the CLI only for a configured provider and gives up on a missing, failing or slow one", async () => {
	const sb = createRoutingSandbox("agy-quota");
	const bin = join(sb.home, "bin");
	mkdirSync(bin, { recursive: true });
	const fake = (body: string): void => {
		writeFileSync(join(bin, "agy"), `#!/bin/sh\n${body}\n`);
		chmodSync(join(bin, "agy"), 0o755);
	};
	const path = process.env.PATH;
	try {
		process.env.PATH = `${bin}:/usr/bin:/bin`;
		writeFileSync(join(sb.home, "usage.json"), AGY_USAGE);
		fake(`cat "${join(sb.home, "usage.json")}"`);
		sb.cfg.spawn.profiles = {};
		expect(await agyQuota(sb.cfg)).toBeNull();
		sb.cfg.spawn.profiles = { gemini: { harness: "agy", provider: "google-antigravity" } };
		const report = await agyQuota(sb.cfg);
		expect(report?.provider).toBe("google-antigravity");
		expect(report?.windows).toHaveLength(3);
		fake(`cat "${join(sb.home, "usage.json")}"; exit 1`);
		expect(await agyQuota(sb.cfg)).toBeNull();
		fake("exec sleep 20");
		expect(await agyQuota(sb.cfg, 200)).toBeNull();
		process.env.PATH = "/nonexistent";
		expect(await agyQuota(sb.cfg)).toBeNull();
	} finally {
		process.env.PATH = path;
	}
});

test("codexQuota takes the newest account-wide event of the recent session files", async () => {
	const sb = createRoutingSandbox("codex-quota");
	sb.cfg.spawn.profiles = { sol: { harness: "codex", provider: "openai-codex" } };
	const dir = join(sb.home, ".codex/sessions/2026/01/01");
	mkdirSync(dir, { recursive: true });
	const event = (at: number, used: number, limit_id = "codex"): string => JSON.stringify({
		timestamp: iso(at), type: "event_msg",
		payload: { type: "token_count", rate_limits: {
			limit_id,
			primary: { used_percent: used, window_minutes: 300, resets_at: NOW + 5000 },
			secondary: { used_percent: 10, window_minutes: 10080, resets_at: NOW + 90_000 },
		} },
	});
	const file = (name: string, lines: string[], mtime: number): void => {
		writeFileSync(join(dir, name), `${lines.join("\n")}\n`);
		utimesSync(join(dir, name), mtime, mtime);
	};
	expect(await codexQuota(sb.cfg)).toBeNull();
	file("old.jsonl", [event(NOW - 1, 99)], NOW - 1801);
	expect(await codexQuota(sb.cfg)).toBeNull();
	file("a.jsonl", [event(NOW - 50, 20), "broken", event(NOW - 5, 80, "codex_other")], NOW - 5);
	file("b.jsonl", [event(NOW - 90, 5)], NOW - 90);
	const report = await codexQuota(sb.cfg);
	expect(report?.provider).toBe("openai-codex");
	expect(report?.windows.map(w => [w.window, w.scope, w.remaining, w.observedAt, w.harness])).toEqual([
		["5h", "*", 80, NOW - 50, "codex"],
		["7d", "*", 90, NOW - 50, "codex"],
	]);
	sb.cfg.spawn.profiles.other = { harness: "codex", provider: "somewhere-else" };
	expect(await codexQuota(sb.cfg)).toBeNull();
});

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

const PLAN_BODY = `# Routing Plan

Worktree: -
Branch: feat/routing

## Goal
- Verify cross-harness provider routing.

## Forbidden
- Never skip tests.

## Blockers
- no-push

## Phases
- [ ] P1 verify routing — verify: \`bun test\`

## Done check
\`bun test\`

## Code read by Main
- src/a.ts

## Reuse
- new: none — checked: src/a.ts:1 — reuse: none

## Progress
Status: open

- 2026-11-29 00:00 Main: started.
`;

interface RoutingSandbox {
	home: string;
	repoDir: string;
	planFile: string;
	cfgFile: string;
	cfg: Config;
}

function createRoutingSandbox(name: string, opts: { withPins?: boolean; withSubagentsFile?: boolean; extraYaml?: string } = {}): RoutingSandbox {
	const root = join(TMP, name);
	const home = join(root, "home");
	const repoDir = join(root, "repo");
	const agentDir = join(home, ".config/neurastream");
	const stateDir = join(home, ".local/state/queue");
	const pinsDir = join(home, ".omp/agent/agents");
	const indexFile = join(agentDir, "INDEX.md");
	const subagentsFile = join(agentDir, "notes/subagents.md");
	const planFile = join(repoDir, "docs/plans/20261129_routing.md");

	for (const d of [
		join(repoDir, "docs/plans"),
		join(repoDir, "src"),
		join(agentDir, "blockers"),
		join(agentDir, "notes"),
		stateDir,
		pinsDir,
	]) {
		mkdirSync(d, { recursive: true });
	}

	writeFileSync(join(stateDir, "incidents-daily.json"), `${JSON.stringify({ date: strftime(NOW, "%Y-%m-%d") })}\n`);
	writeFileSync(join(stateDir, "incident-scan.json"), `${JSON.stringify({ lastScan: NOW + 86400, mainTs: 0 })}\n`);
	writeFileSync(join(repoDir, "AGENTS.md"), "# Routing Repo\n- Keep deterministic.\n");
	writeFileSync(join(repoDir, "src/a.ts"), "export const a = 1;\n");
	writeFileSync(planFile, PLAN_BODY);
	writeFileSync(indexFile, `${planFile}\n`);
	writeFileSync(join(agentDir, "MAIN.md"), "# Owner Main Rules\n");
	writeFileSync(join(agentDir, "CANCELLED.md"), "");

	if (opts.withSubagentsFile !== false) {
		writeFileSync(
			subagentsFile,
			"## Allowed\n\n- `haiku`\n- `gemini`\n- `glm`\n- `opus-planner`\n- `carbon-planner`\n- `neon-reviewer`\n",
		);
	}

	if (opts.withPins) {
		writeFileSync(join(pinsDir, "haiku.md"), "---\nname: haiku\nmodel: anthropic/claude-haiku-5-5\n---\n");
		writeFileSync(join(pinsDir, "glm.md"), "---\nname: glm\nmodel: zai/glm-5.3-flash\n---\n");
		writeFileSync(join(pinsDir, "legacy-pin.md"), "---\nname: legacy-pin\nmodel: openai-codex/gpt-5.4\n---\n");
	}

	const noPush = join(agentDir, "blockers/no-push");
	writeFileSync(noPush, readFileSync(join(REPO, "blockers/no-push"), "utf8").replace("../src/core/blockers.ts", join(REPO, "src/core/blockers.ts")));
	chmodSync(noPush, 0o755);

	const cfgFile = configFile(home);
	mkdirSync(dirname(cfgFile), { recursive: true });
	writeFileSync(
		cfgFile,
		`harness: agy
paths:
  home: "${home}"
  work_roots: ["${repoDir}"]
  config_dir: "${agentDir}"
  agent_dir: "${agentDir}"
  score_state: "${join(home, ".local/state/agent-score")}"
  queue_state: "${stateDir}"
  queue_index: "${indexFile}"
  blockers: "${join(agentDir, "blockers")}"
  notes: "${join(agentDir, "notes")}"
  ranking_board: "${join(agentDir, "notes/subagent-ranking.md")}"
  subagents: "${subagentsFile}"
  cancelled: "${join(agentDir, "CANCELLED.md")}"
  unlock: "${join(agentDir, ".guard-unlock")}"
  guard_log: "${join(home, "main-guard.log")}"
  plan_guard_log: "${join(home, "plan-guard.log")}"
adapter:
  name: omp
  sessions: "${join(home, ".omp/agent/sessions")}"
  pins: "${pinsDir}"
  extensions: "${join(home, ".omp/agent/extensions")}"
guards:
  ledger_command: "true"
review:
  agents: ["neon-reviewer"]
  plan: false
ledger:
  prefer:
    - haiku
    - gemini
    - glm
spawn:
  default_runner: herdr
  profiles:
    haiku:
      harness: claude
      provider: anthropic
      role: implementer
    gemini:
      harness: agy
      provider: google-antigravity
      role: implementer
    glm:
      harness: omp
      provider: zai
      role: implementer
    opus-planner:
      harness: claude
      provider: anthropic
      role: planner
    carbon-planner:
      harness: agy
      provider: google-antigravity
      role: planner
    neon-reviewer:
      harness: agy
      provider: google-antigravity
      role: reviewer
${opts.extraYaml ?? ""}`,
	);
	spawnSync("git", ["init", "-q"], { cwd: repoDir });
	const cfg = loadConfig({ file: cfgFile, home, env: {} });
	return { home, repoDir, planFile, cfgFile, cfg };
}

test("provider and role validate in config.ts, resolveSpawnProfile, and neurastream config set|get|list", async () => {
	const home = join(TMP, "cfg-validation-home");
	const cfgPath = configFile(home);
	mkdirSync(dirname(cfgPath), { recursive: true });

	writeFileSync(
		cfgPath,
		[
			"spawn:",
			"  profiles:",
			"    gemini:",
			"      harness: agy",
			"      provider: google-antigravity",
			"      role: implementer",
		].join("\n") + "\n",
	);
	const loaded = loadConfig({ file: cfgPath, home, env: {} });
	expect(loaded.spawn.profiles.gemini?.provider).toBe("google-antigravity");
	expect(loaded.spawn.profiles.gemini?.role).toBe("implementer");

	const resolved = resolveSpawnProfile("gemini", loaded);
	expect(resolved.provider).toBe("google-antigravity");
	expect(resolved.role).toBe("implementer");

	// Invalid provider slug and invalid role fail in loadConfig
	writeFileSync(cfgPath, "spawn:\n  profiles:\n    bad:\n      provider: Bad/Provider\n");
	expect(() => loadConfig({ file: cfgPath, home, env: {} })).toThrow(ConfigError);

	writeFileSync(cfgPath, "spawn:\n  profiles:\n    bad:\n      role: manager\n");
	expect(() => loadConfig({ file: cfgPath, home, env: {} })).toThrow(ConfigError);

	// Invalid provider/role fail in resolveSpawnProfile
	const manualBadProvider = structuredClone(loaded);
	manualBadProvider.spawn.profiles.gemini = { harness: "agy", provider: "bad/slug" };
	expect(() => resolveSpawnProfile("gemini", manualBadProvider)).toThrow(/invalid provider name/);

	const manualBadRole = structuredClone(loaded);
	manualBadRole.spawn.profiles.gemini = { harness: "agy", role: "invalid" as "implementer" };
	expect(() => resolveSpawnProfile("gemini", manualBadRole)).toThrow(/role must be/);

	// neurastream config set|get|list round-trip and validation
	writeFileSync(cfgPath, "harness: agy\nspawn:\n  profiles: {}\n");
	expect((await capture(() => runConfigKeys(["set", "spawn.profiles.carbon-planner.provider", "google-antigravity"], home))).code).toBe(0);
	expect((await capture(() => runConfigKeys(["set", "spawn.profiles.carbon-planner.role", "planner"], home))).code).toBe(0);
	expect((await capture(() => runConfigKeys(["set", "spawn.profiles.carbon-planner.role", "bogus"], home))).code).toBe(1);

	const gotProv = await capture(() => runConfigKeys(["get", "spawn.profiles.carbon-planner.provider"], home));
	expect(gotProv.code).toBe(0);
	expect(gotProv.out).toBe("google-antigravity");

	const gotRole = await capture(() => runConfigKeys(["get", "spawn.profiles.carbon-planner.role"], home));
	expect(gotRole.code).toBe(0);
	expect(gotRole.out).toBe("planner");

	const listed = await capture(() => runConfigKeys(["list"], home));
	expect(listed.code).toBe(0);
	expect(listed.out).toContain("spawn.profiles.carbon-planner.provider = google-antigravity");
	expect(listed.out).toContain("spawn.profiles.carbon-planner.role = planner");
});

test("agentProvider prefers spawn.profiles provider over pinModel and falls back to pinModel", () => {
	const sb = createRoutingSandbox("agent-provider", { withPins: true });
	// Profile has explicit provider: override wins over pin file model
	sb.cfg.spawn.profiles.haiku = { ...sb.cfg.spawn.profiles.haiku, provider: "openrouter" };
	expect(agentProvider(sb.cfg, "haiku")).toBe("openrouter");

	// Without explicit profile provider, falls back to pinModel
	expect(agentProvider(sb.cfg, "legacy-pin")).toBe("openai-codex");

	// Neither profile provider nor pin file -> null
	expect(agentProvider(sb.cfg, "unconfigured-agent")).toBeNull();
});

test("reachableAgentsLine groups by role in prefer order, filters out-of-quota providers, and returns null when unconfigured", () => {
	const sb = createRoutingSandbox("reachable-line");
	expect(reachableAgentsLine(sb.cfg, NOW)).toBe(
		"reachable: implementer: haiku, gemini, glm · planner: opus-planner, carbon-planner · reviewer: neon-reviewer",
	);

	// Mark anthropic out -> haiku and opus-planner disappear
	recordOut(sb.cfg, "anthropic", NOW + 7200, "quota-reset", NOW);
	expect(reachableAgentsLine(sb.cfg, NOW)).toBe(
		"reachable: implementer: gemini, glm · planner: carbon-planner · reviewer: neon-reviewer",
	);

	// Mark zai out too -> glm disappears
	recordOut(sb.cfg, "zai", NOW + 7200, "quota-reset", NOW);
	expect(reachableAgentsLine(sb.cfg, NOW)).toBe(
		"reachable: implementer: gemini · planner: carbon-planner · reviewer: neon-reviewer",
	);

	// Empty profiles and empty prefer -> null
	const emptyCfg = structuredClone(sb.cfg);
	emptyCfg.ledger.prefer = [];
	emptyCfg.spawn.profiles = {};
	expect(reachableAgentsLine(emptyCfg, NOW)).toBeNull();
});

test("providerOutProblem blocks out-provider spawns in checkSpawn and taskLaunch, names reset and alternatives, and honors Pick note:", async () => {
	const sb = createRoutingSandbox("out-gate");
	const resetStamp = strftime(NOW + 2 * 3600, "%Y-%m-%d %H:%M");

	// Record anthropic out via quota-reset CLI logic
	const qRes = await capture(() => quotaReset([resetStamp, "--tz", Intl.DateTimeFormat().resolvedOptions().timeZone, "--provider", "anthropic"], sb.cfg));
	expect(qRes.code).toBe(0);

	// Direct providerOutProblem check for implementer & planner
	const implProblem = providerOutProblem("haiku", `Work ${sb.planFile} P1.`, sb.cfg, NOW);
	expect(implProblem).toContain("provider anthropic is out until");
	expect(implProblem).toContain(resetStamp);
	expect(implProblem).toContain("gemini or glm (implementer)");
	expect(implProblem).toContain("Pick note:");

	const planProblem = providerOutProblem("opus-planner", "Plan feature", sb.cfg, NOW);
	expect(planProblem).toContain("provider anthropic is out until");
	expect(planProblem).toContain("carbon-planner (planner)");

	// checkSpawn refuses haiku when anthropic is out
	const deniedCheck = checkSpawn(
		{ agent: "haiku", invocationKind: "task", brief: `Work ${sb.planFile} on P1.`, runningJobs: [] },
		sb.cfg,
	);
	expect(deniedCheck.allow).toBe(false);
	expect(deniedCheck.reason).toContain("provider anthropic is out until");
	expect(deniedCheck.reason).toContain(resetStamp);
	expect(deniedCheck.reason).toContain("gemini or glm (implementer)");

	// taskLaunch / spawnProblem refuses haiku when anthropic is out
	const deniedTask = spawnProblem(
		{ tasks: [{ name: "w-haiku", agent: "haiku", task: `Work ${sb.planFile} on P1.`, context: "" }], context: "" },
		sb.cfg,
		[],
		{},
		{},
		[],
	);
	expect(deniedTask).toContain("provider anthropic is out until");
	expect(deniedTask).toContain("gemini or glm (implementer)");

	// Pick note overrides providerOutProblem in checkSpawn and taskLaunch
	const overrideCheck = checkSpawn(
		{
			agent: "haiku",
			invocationKind: "task",
			brief: `Work ${sb.planFile} on P1.\nPick note: owner requested retrying anthropic.`,
			runningJobs: [],
		},
		sb.cfg,
	);
	expect(overrideCheck.allow).toBe(true);

	// Reset plan progress for next spawn check
	writeFileSync(sb.planFile, `${PLAN_BODY}- 2026-11-29 00:05 Main: recorded override check.\n`);

	// Spawning reachable gemini succeeds without Pick note (preferProblem skips out haiku!)
	expect(preferProblem("gemini", `Work ${sb.planFile} on P1.`, [], sb.cfg)).toBeNull();
	const geminiTask = taskLaunch(
		{ tasks: [{ name: "w-gemini", agent: "gemini", task: `Work ${sb.planFile} on P1.`, context: "" }], context: "" },
		sb.cfg,
		[],
		"main",
	);
	expect(geminiTask).toBeNull();
});

test("out-provider guard offers at most three unranked cached free models only without reachable alternatives", () => {
	const sb = createRoutingSandbox("free-cache-guard");
	sb.cfg.free_fallback = { ...sb.cfg.free_fallback, enabled: true, provider: "openrouter" };
	const cache = { provider: "openrouter", fetched_at: NOW, models: ["one", "two", "three", "four"].map(id => ({ id: `vendor/${id}`, contextLength: 1000, expiresOn: utcDate(NOW) })) };
	writeFreeCache(sb.cfg, cache);
	recordOut(sb.cfg, "anthropic", NOW + 3600, "out", NOW);
	expect(providerOutProblem("haiku", "", sb.cfg, NOW)).not.toContain("Free models");
	recordOut(sb.cfg, "google-antigravity", NOW + 3600, "out", NOW);
	recordOut(sb.cfg, "zai", NOW + 3600, "out", NOW);
	const problem = providerOutProblem("haiku", "", sb.cfg, NOW);
	expect(problem).toContain("Free models (unranked): vendor/one");
	expect(problem).toContain(`expires ${utcDate(NOW)}`);
	expect(problem).toContain("vendor/three");
	expect(problem).not.toContain("vendor/four");
	expect(problem).toContain("neurastream free-models --role implementer");
	expect(problem).not.toContain("suggested:");
	writeFreeCache(sb.cfg, { ...cache, fetched_at: NOW - 48 * 3600 });
	expect(providerOutProblem("haiku", "", sb.cfg, NOW)).not.toContain("Free models");
	writeFreeCache(sb.cfg, { ...cache, provider: "other" });
	expect(providerOutProblem("haiku", "", sb.cfg, NOW)).not.toContain("Free models");
	writeFreeCache(sb.cfg, cache);
	recordOut(sb.cfg, "openrouter", NOW + 3600, "spent", NOW, true);
	const blocked = providerOutProblem("haiku", "", sb.cfg, NOW);
	expect(blocked).not.toContain("Free models (unranked)");
	expect(blocked).toContain("free models are blocked too");
	sb.cfg.free_fallback.enabled = false;
	expect(providerOutProblem("haiku", "", sb.cfg, NOW)).not.toContain("free-models");
	expect(providerOutProblem("haiku", "Pick note: explicit retry", sb.cfg, NOW)).toBeNull();
});

test("buildContinuitySnapshot and agy SessionStart inject providers and reachable agents even when panes/runs/turns are empty", () => {
	const sb = createRoutingSandbox("session-start-routing");
	recordOut(sb.cfg, "anthropic", NOW + 3600, "quota-reset", NOW);

	const expectedProviders = providersLine(sb.cfg, NOW)!;
	const expectedReachable = reachableAgentsLine(sb.cfg, NOW)!;
	expect(expectedProviders).toContain("anthropic out until");
	expect(expectedReachable).toBe("reachable: implementer: gemini, glm · planner: carbon-planner · reviewer: neon-reviewer");

	// buildContinuitySnapshot returns snapshot even with zero live panes, runs, or turns
	const snap = buildContinuitySnapshot(sb.cfg, { HOME: sb.home }, { nowSec: NOW });
	expect(snap).toContain("## Cross-Harness Continuity Snapshot");
	expect(snap).toContain(expectedProviders);
	expect(snap).toContain("quota left: unknown for anthropic, google-antigravity, zai");
	expect(snap).toContain(expectedReachable);

	// buildSessionStartContext and agy SessionStart hook inject both lines for Main
	const mainEnv: NodeJS.ProcessEnv = { HOME: sb.home, NEURASTREAM_MAIN_LAUNCHER: "1" };
	const ctx = buildSessionStartContext(sb.cfg, mainEnv, { nowSec: NOW });
	expect(ctx).toContain(expectedProviders);
	expect(ctx).toContain(expectedReachable);

	const hookRes = handleAgyHook("session-start", "{}", sb.cfg, mainEnv);
	expect(hookRes?.code).toBe(0);
	const payload = JSON.parse(hookRes?.stdout ?? "{}") as {
		injectSteps?: { systemMessage?: { systemMessage?: string } }[];
	};
	const injected = payload.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
	expect(injected).toContain("providers:");
	expect(injected).toContain("anthropic out until");
	expect(injected).toContain("reachable: implementer: gemini, glm · planner: carbon-planner · reviewer: neon-reviewer");
});

test("runSpawn auto-records rate-limit lockouts to provider-out.jsonl on blocked output and failed throws", async () => {
	const sb = createRoutingSandbox("spawn-rate-limit");
	const resetUtc = `${new Date((NOW + 3 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

	const makeRunner = (mode: "blocked-with-reset" | "throw-without-reset"): AgentRunner => ({
		name: "herdr",
		async start(spec: SpawnLaunchSpec): Promise<SpawnHandle> {
			return { runner: "herdr", target: "pane-1", name: spec.name, paneId: "pane-1", kind: spec.kind, cwd: spec.cwd };
		},
		async send(): Promise<{ state: "blocked" | "done" }> {
			if (mode === "throw-without-reset") {
				throw new Error("HTTP 429 rate_limit exceeded on upstream");
			}
			return { state: "blocked" };
		},
		async wait(): Promise<{ state: "blocked" | "done" }> {
			return { state: "blocked" };
		},
		async read(): Promise<string> {
			return `Error: 429 overloaded; quota will reset at ${resetUtc}`;
		},
		async list() {
			return [];
		},
		async stop(): Promise<void> {},
	});

	// Case 1: Blocked helper quoting a reset timestamp
	const blockedOut: string[] = [];
	const blockedCode = await runSpawn(
		["--agent", "haiku", "--brief", `Work ${sb.planFile} on P1.\nPick note: test rate-limit detection.`, "--json"],
		{
			loadConfig: () => sb.cfg,
			getAdapter,
			allAdapters,
			getRunner: () => makeRunner("blocked-with-reset"),
			knownRunners: () => ["herdr"],
			cwd: () => sb.repoDir,
			out: (l) => blockedOut.push(l),
			err: () => {},
		},
	);
	expect(blockedCode).toBe(1);
	const rowsAfterBlock = readOut(sb.cfg);
	expect(rowsAfterBlock.some((r) => r.provider === "anthropic" && r.source === "spawn-rate-limit")).toBe(true);
	expect(outUntil(sb.cfg, "anthropic", NOW)).not.toBeNull();

	// Subsequent checkSpawn blocks haiku without Pick note and points to remaining reachable implementer (glm)
	const blockedSpawn = checkSpawn(
		{ agent: "haiku", invocationKind: "task", brief: `Work ${sb.planFile} on P1.`, runningJobs: [] },
		sb.cfg,
	);
	expect(blockedSpawn.allow).toBe(false);
	expect(blockedSpawn.reason).toContain("provider anthropic is out until");
	expect(blockedSpawn.reason).toContain("glm (implementer)");

	// Case 2: Failed (thrown) helper without quoted reset timestamp falls back to bounded 30-min cooldown
	writeFileSync(sb.planFile, `${PLAN_BODY}- 2026-11-29 00:10 Main: case 1 blocked.\n`);
	const failCode = await runSpawn(
		["--agent", "glm", "--brief", `Work ${sb.planFile} on P1.\nPick note: test fallback window.`, "--json"],
		{
			loadConfig: () => sb.cfg,
			getAdapter,
			allAdapters,
			getRunner: () => makeRunner("throw-without-reset"),
			knownRunners: () => ["herdr"],
			cwd: () => sb.repoDir,
			out: () => {},
			err: () => {},
		},
	);
	expect(failCode).toBe(1);
	const expectedFallbackUntil = Math.floor(NOW) + Math.min(1800, sb.cfg.guards.rate_limit.probe_interval_s * sb.cfg.guards.rate_limit.max_probes);
	const zaiRecord = readOut(sb.cfg).findLast((r) => r.provider === "zai");
	expect(zaiRecord?.source).toBe("spawn-rate-limit");
	expect(zaiRecord?.until).toBe(expectedFallbackUntil);
});

test("resetEpochFromText parses Beijing-time GLM, ISO-8601, relative durations, and human 12h/24h local/zoned reset strings", () => {
	const cfg = loadConfig({ home: join(TMP, "reset-formats-home"), env: {} });
	const rule = { pattern: cfg.quota.reset_pattern, zone: cfg.quota.reset_tz };
	const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

	// 1. GLM Beijing-time format (Asia/Shanghai = UTC+8)
	expect(resetEpochFromText("Your quota will reset at 2026-11-29 18:00:00", rule, NOW)).toBe(
		Date.UTC(2026, 10, 29, 10, 0, 0) / 1000,
	);

	// 2. ISO-8601 UTC and explicit numeric offset
	expect(resetEpochFromText("resets at 2026-12-01T19:48Z", rule, NOW)).toBe(Date.UTC(2026, 11, 1, 19, 48, 0) / 1000);
	expect(resetEpochFromText("Quota resets 2026-12-01T14:00:00+01:00", rule, NOW)).toBe(
		Date.UTC(2026, 11, 1, 13, 0, 0) / 1000,
	);

	// 3. Relative durations
	expect(resetEpochFromText("Try again in ~42091 min", rule, NOW)).toBe(NOW + 42091 * 60);
	expect(resetEpochFromText("Try again in 2 hours 15 minutes", rule, NOW)).toBe(NOW + 2 * 3600 + 15 * 60);
	expect(resetEpochFromText("Quota will reset after 4h23m12s", rule, NOW)).toBe(NOW + 4 * 3600 + 23 * 60 + 12);
	expect(resetEpochFromText("retry after 90 seconds", rule, NOW)).toBe(NOW + 90);

	// 4. Human 12h/24h + optional month/day + optional IANA/UTC zone
	// NOW = 2025-11-30T10:53:20Z -> 3pm UTC same day is in the future
	expect(resetEpochFromText("5-hour limit reached - resets 3pm (UTC)", rule, NOW)).toBe(
		Date.UTC(2025, 10, 30, 15, 0, 0) / 1000,
	);
	expect(resetEpochFromText("resets 14:30 (UTC)", rule, NOW)).toBe(Date.UTC(2025, 10, 30, 14, 30, 0) / 1000);
	// Dec 1, 2025 at 2pm Europe/Berlin (CET = UTC+1) -> 13:00Z
	expect(resetEpochFromText("You've hit your limit · resets Dec 1 at 2pm (Europe/Berlin)", rule, NOW)).toBe(
		Date.UTC(2025, 11, 1, 13, 0, 0) / 1000,
	);
	// Explicit year defaults to local machine timezone when no zone is printed
	expect(resetEpochFromText("Try again at Dec 1, 2026 2:00 PM", rule, NOW)).toBe(
		wallToEpoch({ y: 2026, mo: 12, d: 1, h: 14, mi: 0, s: 0 }, localZone),
	);
	// Time-only rollover when past `now`: 9am UTC is before NOW (10:53:20Z), so rolls forward to Dec 1 09:00Z
	expect(resetEpochFromText("resets 9am (UTC)", rule, NOW)).toBe(Date.UTC(2025, 11, 1, 9, 0, 0) / 1000);
});

/** Sandbox with quota routing on. P1 is routine, P2 is hard, P3 has no difficulty. */
function routedSandbox(name: string): RoutingSandbox {
	const sb = createRoutingSandbox(name);
	sb.cfg.quota.routing_enabled = true;
	const verify = "verify: `bun test`";
	writeFileSync(sb.planFile, PLAN_BODY.replace(/^- \[ \] P1 .*$/m, `- [ ] P1 easy — difficulty: 2 — ${verify}\n- [ ] P2 hard — difficulty: 6 — ${verify}\n- [ ] P3 plain — ${verify}`));
	return sb;
}

function left(provider: string, harness: string, remaining: number, over: Partial<QuotaWindow> = {}): QuotaReport {
	return { provider, windows: [{ window: "5h", account: `${harness}-login`, scope: "*", remaining, total: 100, unit: "%", resetAt: NOW + 9000, source: "test", observedAt: NOW - 10, harness, ...over }] };
}

test("routine work goes to the most quota left, unknown agents keep their place, hard work keeps the prefer order", () => {
	const { cfg } = routedSandbox("routed-order");
	const order = (difficulty: number | null, ...quota: QuotaReport[]): string[] => {
		harnessProviderLines(cfg, [], NOW, quota);
		return agentsForWork(cfg, "implementer", difficulty, NOW);
	};
	const legacy = ["haiku", "gemini", "glm"];
	const [haiku, gemini, glm] = [left("anthropic", "claude", 10), left("google-antigravity", "agy", 50), left("zai", "omp", 80)];
	expect(order(3, haiku, gemini, glm)).toEqual(["glm", "gemini", "haiku"]);
	expect(order(4, haiku, gemini, glm)).toEqual(legacy);
	expect(order(null, haiku, gemini, glm)).toEqual(legacy);
	expect(order(1)).toEqual(legacy);
	// all scarce: still most left first; a scarce strong agent stays usable for hard work
	expect(order(1, haiku, left("google-antigravity", "agy", 0), left("zai", "omp", 15))).toEqual(["glm", "haiku", "gemini"]);
	expect(order(8, left("anthropic", "claude", 0), gemini, glm)).toEqual(legacy);
	// gemini is unknown: it stays second
	expect(order(1, haiku, glm)).toEqual(["glm", "gemini", "haiku"]);
	expect(order(1, left("anthropic", "claude", 50), gemini, left("zai", "omp", 50))).toEqual(legacy);
	// the tightest window decides
	expect(order(1, haiku, glm, left("zai", "omp", 5, { window: "weekly" }))).toEqual(legacy);
	// stale, or measured for another harness: unknown
	expect(order(1, haiku, left("zai", "omp", 80, { observedAt: NOW - 1800 }))).toEqual(legacy);
	expect(order(1, haiku, left("zai", "codex", 80))).toEqual(legacy);
	// a profile environment may select another account, until quota_account names it
	cfg.spawn.profiles.glm = { harness: "omp", provider: "zai", role: "implementer", env: { X: "1" } };
	expect(order(1, haiku, glm)).toEqual(legacy);
	cfg.spawn.profiles.glm.quota_account = "omp-login";
	expect(order(1, haiku, glm)).toEqual(["glm", "gemini", "haiku"]);
	cfg.spawn.profiles.glm.quota_account = "other";
	expect(order(1, haiku, glm)).toEqual(legacy);
	// a lockout stays a lockout
	recordOut(cfg, "google-antigravity", NOW + 600, "test", NOW);
	expect(order(1)).toEqual(["haiku", "glm"]);
});

test("shares saved by a watch run hours after main-start still route, up to the age limit", () => {
	const { cfg } = routedSandbox("routed-refresh");
	harnessProviderLines(cfg, [], NOW, [left("anthropic", "claude", 80), left("zai", "omp", 10)]);
	const later = NOW + 4 * 3600;
	const fresh = { observedAt: later, resetAt: later + 9000 };
	saveQuota(cfg, [], [left("anthropic", "claude", 10, fresh), left("google-antigravity", "agy", 50, fresh), left("zai", "omp", 80, fresh)]);
	const order = (now: number): string[] => agentsForWork(cfg, "implementer", 2, now);
	expect(order(later)).toEqual(["glm", "gemini", "haiku"]);
	expect(order(later + 1799)).toEqual(["glm", "gemini", "haiku"]);
	expect(order(later + 1800)).toEqual(["haiku", "gemini", "glm"]);
});

/** Runs the real `neurastream watch` in a sandbox whose slow `agy` first copies the watch heartbeat. */
function runWatch(name: string, extraYaml: string, preload?: string) {
	const sb = createRoutingSandbox(name, { extraYaml });
	const bin = join(sb.home, "bin");
	const beatFile = join(sb.cfg.paths.queue_state, "heartbeats/watch.json");
	const beatCopy = join(sb.home, "beat.json");
	mkdirSync(bin);
	writeFileSync(join(sb.home, "usage.json"), AGY_USAGE);
	writeFileSync(join(bin, "agy"), `#!/bin/sh\ncp "${beatFile}" "${beatCopy}"\nsleep 1\ncat "${join(sb.home, "usage.json")}"\n`);
	chmodSync(join(bin, "agy"), 0o755);
	harnessProviderLines(sb.cfg, [], NOW, []);
	const snapshot = join(sb.cfg.paths.queue_state, "harness-providers.json");
	const before = readFileSync(snapshot, "utf8");
	const args = [join(REPO, "src/cli/main.ts"), "watch"];
	if (preload !== undefined) {
		writeFileSync(join(sb.home, "preload.ts"), preload);
		args.unshift("--preload", join(sb.home, "preload.ts"));
	}
	const r = spawnSync(process.execPath, args, { cwd: sb.home, env: { HOME: sb.home, PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
	return { ...sb, r, before, after: readFileSync(snapshot, "utf8"), beatFile, beatCopy };
}

test("the watch command saves fresh shares after its heartbeat, and only with routing on", () => {
	const on = runWatch("watch-on", "quota:\n  routing_enabled: true\n");
	expect(on.r.status, on.r.stderr).toBe(0);
	expect(JSON.parse(readFileSync(on.beatCopy, "utf8")).ok).toBe(true);
	const { at, quota } = JSON.parse(on.after);
	expect(at).toBe(NOW);
	expect(quota.map((q: QuotaReport) => [q.provider, q.windows.map(w => w.remaining)])).toEqual([["google-antigravity", [90, 50, 0]]]);

	const off = runWatch("watch-off", "");
	expect(off.r.status).toBe(0);
	expect(existsSync(off.beatCopy)).toBe(false);
	expect(off.after).toBe(off.before);
}, 60_000);

test("a failed quota refresh leaves the watch run, its posts and the saved shares alone", () => {
	const root = join(TMP, "watch-fail");
	const posted = join(root, "posted");
	const hook = join(root, "slack");
	mkdirSync(root);
	writeFileSync(hook, "https://hooks.example/fake\n");
	const run = runWatch("watch-fail", `quota:\n  routing_enabled: true\nnotify:\n  slack_webhook_file: "${hook}"\n`, `
import { writeFileSync } from "node:fs";
import { getAdapter } from "${join(REPO, "src/adapters/index.ts")}";
getAdapter({ harness: "codex" }).quota = () => Promise.reject(new Error("quota boom"));
globalThis.fetch = (async () => {
	await Bun.sleep(300);
	writeFileSync("${posted}", "");
	return new Response("ok");
}) as unknown as typeof fetch;
`);
	expect(run.r.status, run.r.stderr).toBe(0);
	expect(JSON.parse(readFileSync(run.beatFile, "utf8")).ok).toBe(true);
	expect(existsSync(posted)).toBe(true);
	expect(run.after).toBe(run.before);
	expect(readFileSync(run.cfg.paths.guard_log, "utf8")).toContain("watch quota refresh failed: quota boom");
}, 60_000);

test("the spawn gate uses the routed order, suitability, caps and Pick note", () => {
	const sb = routedSandbox("routed-gate");
	const pick = (agent: string, phases: string, jobs: string[] = []): string | null => preferProblem(agent, `Work ${sb.planFile} on ${phases}.`, jobs, sb.cfg);
	harnessProviderLines(sb.cfg, [], NOW, [left("anthropic", "claude", 10), left("zai", "omp", 80)]);
	expect(pick("haiku", "P1")).toContain("glm is ahead of haiku for difficulty 2 work");
	expect(pick("glm", "P1")).toBeNull();
	// glm at its running cap no longer stands before haiku
	expect(pick("haiku", "P1", Array.from({ length: sb.cfg.ledger.max_running_per_provider }, (_, i) => `Glm${i}`))).toBeNull();
	expect(preferProblem("haiku", `Work ${sb.planFile} on P1.\nPick note: owner asked.`, [], sb.cfg)).toBeNull();
	// the hardest named phase decides; a phase without a difficulty keeps the old order and says so
	expect(pick("haiku", "P1 and P2")).toBeNull();
	expect(pick("glm", "P1-P2")).toContain("haiku is ahead of glm for difficulty 6 work");
	expect(pick("glm", "P1-P3")).toContain("quota routing not used: phase P3 has no difficulty");
	expect(preferProblem("haiku", `Work ${sb.planFile}.\nPhases: P1\nP2 comes later.`, [], sb.cfg)).toContain("glm is ahead of haiku");

	sb.cfg.spawn.profiles.haiku!.max_difficulty = 3;
	expect(pick("haiku", "P2")).toContain("haiku does not take difficulty 6 work — spawn gemini");
	recordOut(sb.cfg, "google-antigravity", NOW + 600, "test", NOW);
	recordOut(sb.cfg, "zai", NOW + 600, "test", NOW);
	expect(pick("haiku", "P2")).toContain("no free implementer does");
	expect(providerOutProblem("glm", `Work ${sb.planFile} on P2.`, sb.cfg, NOW)).toContain("no free implementer takes difficulty 6 work");
	expect(providerOutProblem("glm", `Work ${sb.planFile} on P1.`, sb.cfg, NOW)).toContain("spawn haiku (implementer)");

	sb.cfg.quota.routing_enabled = false;
	expect(pick("haiku", "P2")).toBeNull();
});

test("the automatic failover takes the next agent in the routed order", async () => {
	const sb = routedSandbox("routed-failover");
	harnessProviderLines(sb.cfg, [], NOW, [left("google-antigravity", "agy", 10), left("zai", "omp", 80)]);
	const started: string[] = [];
	const runner: AgentRunner = {
		name: "herdr",
		async start(spec: SpawnLaunchSpec): Promise<SpawnHandle> {
			started.push(spec.name);
			return { runner: "herdr", target: `pane-${spec.name}`, name: spec.name, paneId: `pane-${spec.name}`, kind: spec.kind, cwd: spec.cwd };
		},
		send: async () => ({ state: "done" }),
		wait: async () => ({ state: "done" }),
		read: async () => started.at(-1) === "haiku" ? "You've hit your limit · resets Dec 1 at 2pm (Europe/Berlin)" : "done",
		list: async () => [],
		stop: async () => {},
	};
	const code = await runSpawn(["--agent", "haiku", "--brief", `Work ${sb.planFile} on P1.`, "--json"], {
		loadConfig: () => sb.cfg, getAdapter, allAdapters, getRunner: () => runner, knownRunners: () => ["herdr"], cwd: () => sb.repoDir, out: () => {}, err: () => {},
	});
	expect(code).toBe(0);
	expect(started).toEqual(["haiku", "glm"]);
});

test.each([false, true])("a rate-limited audit never moves to another agent, its hooks were checked for the first one only (error thrown: %p)", async (thrown) => {
	const limit = "Error: quota_exhausted for current billing window";
	const sb = createRoutingSandbox(`audit-no-failover-${thrown}`);
	mkdirSync(join(sb.repoDir, ".git"), { recursive: true });
	const started: string[] = [];
	const errors: string[] = [];
	const runner: AgentRunner = {
		name: "herdr",
		async start(spec: SpawnLaunchSpec): Promise<SpawnHandle> {
			started.push(spec.name);
			return { runner: "herdr", target: `pane-${spec.name}`, name: spec.name, paneId: `pane-${spec.name}`, kind: spec.kind, cwd: spec.cwd };
		},
		async send(): Promise<{ state: "idle" }> {
			if (thrown) throw new Error(limit);
			return { state: "idle" };
		},
		async wait(): Promise<{ state: "done" }> {
			return { state: "done" };
		},
		async read(): Promise<string> {
			return limit;
		},
		async list() {
			return [];
		},
		async stop(): Promise<void> {},
	};
	const brief = `Audit role for ${join(sb.repoDir, "docs/reports/20261224_1015_audit_report.md")}\nFocus: the whole project\nNever push.\nPick note: glm reads long logs well`;
	const code = await runSpawn(["--agent", "glm", "--name", "aud", "--brief", brief, "--json"], {
		loadConfig: () => sb.cfg,
		getAdapter,
		allAdapters,
		getRunner: () => runner,
		knownRunners: () => ["herdr"],
		cwd: () => sb.repoDir,
		out: () => {},
		err: (l) => errors.push(l),
	});
	expect({ started: started.length, code, errors: started.length ? [] : errors }).toEqual({ started: 1, code: 1, errors: [] });
});
test("runSpawn detects rate limits on idle/done and blocked/error outputs, closes failed pane, and fails over to next reachable same-role agent", async () => {
	const sb = createRoutingSandbox("spawn-auto-failover");

	// Scenario 1: `haiku` returns `idle` with new pattern ("hit your limit") + Europe/Berlin reset time -> fails over to `gemini`
	const stopped1: string[] = [];
	const started1: string[] = [];
	const runner1: AgentRunner = {
		name: "herdr",
		async start(spec: SpawnLaunchSpec): Promise<SpawnHandle> {
			started1.push(spec.name);
			return { runner: "herdr", target: `pane-${spec.name}`, name: spec.name, paneId: `pane-${spec.name}`, kind: spec.kind, cwd: spec.cwd };
		},
		async send(handle): Promise<{ state: "idle" | "done" | "blocked" }> {
			const name = typeof handle === "string" ? handle : handle.name;
			return name === "haiku" ? { state: "idle" } : { state: "done" };
		},
		async wait(): Promise<{ state: "done" }> {
			return { state: "done" };
		},
		async read(handle): Promise<string> {
			const name = typeof handle === "string" ? handle : handle.name;
			if (name === "haiku") return "You've hit your limit · resets Dec 1 at 2pm (Europe/Berlin)";
			return "Implemented P1 via gemini";
		},
		async list() {
			return [];
		},
		async stop(handle): Promise<void> {
			stopped1.push(typeof handle === "string" ? handle : handle.paneId);
		},
	};

	const out1: string[] = [];
	const err1: string[] = [];
	const code1 = await runSpawn(["--agent", "haiku", "--brief", `Work ${sb.planFile} on P1.`, "--json"], {
		loadConfig: () => sb.cfg,
		getAdapter,
		allAdapters,
		getRunner: () => runner1,
		knownRunners: () => ["herdr"],
		cwd: () => sb.repoDir,
		out: (l) => out1.push(l),
		err: (l) => err1.push(l),
	});
	expect(code1).toBe(0);
	expect(started1).toEqual(["haiku", "gemini"]);
	expect(stopped1).toEqual(["pane-haiku", "pane-gemini"]);
	expect(err1.join("\n")).toContain("haiku");
	expect(err1.join("\n")).toContain("gemini");

	const payload1 = JSON.parse(out1.join("\n")) as { ok: boolean; agent: string; failoverFrom?: string; output: string };
	expect(payload1).toMatchObject({
		ok: true,
		agent: "gemini",
		failoverFrom: "haiku",
		output: "Implemented P1 via gemini",
	});
	const anthropicRec = readOut(sb.cfg).findLast((r) => r.provider === "anthropic");
	expect(anthropicRec?.source).toBe("spawn-rate-limit");
	expect(anthropicRec?.until).toBe(Date.UTC(2025, 11, 1, 13, 0, 0) / 1000);
	const ocRows = readFileSync(join(sb.cfg.paths.score_state, "oc-runs.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
	expect(ocRows.map((r) => [r.agent, r.failedOver === true])).toEqual([["haiku", true], ["gemini", false]]);

	// Scenario 2: `glm` returns `blocked` with unquoted new pattern ("quota_exhausted") -> records 30-min cooldown, closes pane, fails over to `gemini`
	writeFileSync(sb.planFile, `${PLAN_BODY}- 2026-11-29 00:15 Main: failover 1 done.\n`);
	const stopped2: string[] = [];
	const started2: string[] = [];
	const runner2: AgentRunner = {
		name: "herdr",
		async start(spec: SpawnLaunchSpec): Promise<SpawnHandle> {
			started2.push(spec.name);
			return { runner: "herdr", target: `pane-${spec.name}`, name: spec.name, paneId: `pane-${spec.name}`, kind: spec.kind, cwd: spec.cwd };
		},
		async send(handle): Promise<{ state: "blocked" | "done" }> {
			const name = typeof handle === "string" ? handle : handle.name;
			return name === "glm" ? { state: "blocked" } : { state: "done" };
		},
		async wait(): Promise<{ state: "done" }> {
			return { state: "done" };
		},
		async read(handle): Promise<string> {
			const name = typeof handle === "string" ? handle : handle.name;
			if (name === "glm") return "Error: quota_exhausted for current billing window";
			return "Completed fallback via gemini";
		},
		async list() {
			return [];
		},
		async stop(handle): Promise<void> {
			stopped2.push(typeof handle === "string" ? handle : handle.paneId);
		},
	};

	const out2: string[] = [];
	const err2: string[] = [];
	const code2 = await runSpawn(
		["--agent", "glm", "--brief", `Work ${sb.planFile} on P1.\nPick note: test glm blocked failover.`, "--json"],
		{
			loadConfig: () => sb.cfg,
			getAdapter,
			allAdapters,
			getRunner: () => runner2,
			knownRunners: () => ["herdr"],
			cwd: () => sb.repoDir,
			out: (l) => out2.push(l),
			err: (l) => err2.push(l),
		},
	);
	expect(code2).toBe(0);
	expect(started2).toEqual(["glm", "gemini"]);
	expect(stopped2).toEqual(["pane-glm", "pane-gemini"]);
	const payload2 = JSON.parse(out2.join("\n")) as { ok: boolean; agent: string; failoverFrom?: string; output: string };
	expect(payload2).toMatchObject({
		ok: true,
		agent: "gemini",
		failoverFrom: "glm",
		output: "Completed fallback via gemini",
	});
	const zaiRec = readOut(sb.cfg).findLast((r) => r.provider === "zai");
	expect(zaiRec?.source).toBe("spawn-rate-limit");
	expect(zaiRec?.until).toBe(Math.floor(NOW) + 1800);
});

test("quota advisory is display-only: toggling it never changes reachable routing", () => {
	const { cfg } = createRoutingSandbox("advisory-routing");
	const before = reachableAgentsLine(cfg, NOW);
	expect(quotaAdvisories(cfg, [], NOW)).toEqual([]);
	cfg.quota.advisory_enabled = true;
	expect(reachableAgentsLine(cfg, NOW)).toBe(before);
});
