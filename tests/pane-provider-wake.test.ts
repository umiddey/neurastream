// Unit and behavioral tests for Main pane provider-quota auto-wake across native harnesses.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	extractPaneRateLimit,
	PROVIDER_LIMIT_WAKE_TEXT,
	startPaneLimitWake,
} from "../src/adapters/shared.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { readOut, resetEpochFromText } from "../src/core/provider-state.ts";

const TMP = mkdtempSync("/tmp/neurastream-home-pane-provider-wake-");

const savedQueueEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
for (const k of Object.keys(savedQueueEnv)) delete process.env[k];

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, savedQueueEnv);
	rmSync(TMP, { recursive: true, force: true });
});

const PLAN_BODY = `# Pane Provider Wake Plan

Worktree: -
Branch: feat/pane-provider-wake

## Goal
- Resume Main automatically after provider quota reset.

## Forbidden
- Never skip tests.

## Blockers
- no-push

## Phases
- [ ] P1 verify wake — verify: \`bun test\`

## Done check
\`bun test\`

## Progress
Status: open

- 2026-11-29 20:00 Main: started.
`;

interface WakeSandbox {
	home: string;
	indexFile: string;
	cfg: Config;
	env: NodeJS.ProcessEnv;
}

function createSandbox(name: string, profilesYaml = ""): WakeSandbox {
	const root = join(TMP, name);
	const home = join(root, "home");
	const repoDir = join(root, "repo");
	const agentDir = join(home, ".config/neurastream");
	const stateDir = join(home, ".local/state/queue");
	const indexFile = join(agentDir, "INDEX.md");
	const subagentsFile = join(agentDir, "notes/subagents.md");
	const planFile = join(repoDir, "docs/plans/plan.md");

	for (const d of [join(repoDir, "docs/plans"), join(agentDir, "blockers"), join(agentDir, "notes"), stateDir]) {
		mkdirSync(d, { recursive: true });
	}
	writeFileSync(planFile, PLAN_BODY);
	writeFileSync(indexFile, `${planFile}\n`);
	writeFileSync(subagentsFile, "## Allowed\n\n- `coder-gemini`\n");
	writeFileSync(join(agentDir, "CANCELLED.md"), "");

	const cfgFile = join(agentDir, "config.yml");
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
guards:
  rate_limit:
    slack_s: 15
    probe_interval_s: 300
review:
  agents: []
  plan: false
${profilesYaml}
`,
	);

	const cfg = loadConfig({ file: cfgFile, home, env: {} });
	const cleanEnv = Object.fromEntries(
		Object.entries(process.env).filter(
			([k]) => !k.startsWith("QUEUE_") && k !== "NEURASTREAM_ROLE" && k !== "NEURASTREAM_MAIN_LAUNCHER",
		),
	);
	return {
		home,
		indexFile,
		cfg,
		env: { ...cleanEnv, HOME: home, HERDR_ENV: "1", HERDR_PANE_ID: "w5:pK" },
	};
}

function paneReadJson(paneId: string, text: string): string {
	return JSON.stringify({
		id: "1",
		result: {
			type: "pane_read",
			read: { pane_id: paneId, source: "recent", format: "text", text },
		},
	});
}

function agentListJson(paneId: string, status: string): string {
	return JSON.stringify({
		id: "2",
		result: {
			type: "agent_list",
			agents: [{ name: "main", agent: "agy", pane_id: paneId, agent_status: status }],
		},
	});
}

test("extractPaneRateLimit detects agy quota reached, Claude hit your limit, and wrapped 429 errors while ignoring main-guard and stale older lines", () => {
	const sb = createSandbox("extract");
	const esc = String.fromCharCode(27);

	const agyTail = [
		"Running tests...",
		`${esc}[33m⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h57m42s.${esc}[0m`,
		"Error ID: a16d67de-5cc3-4ff4-9a80-d4b6af599853-655",
		">",
	].join("\n");
	const agyMatch = extractPaneRateLimit(agyTail, sb.cfg);
	expect(agyMatch).not.toBeNull();
	expect(agyMatch!.snippet).toBe(
		"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h57m42s.\nError ID: a16d67de-5cc3-4ff4-9a80-d4b6af599853-655",
	);
	const t0 = Date.UTC(2026, 10, 29, 17, 0, 0) / 1000;
	expect(
		resetEpochFromText(agyMatch!.snippet, { pattern: sb.cfg.quota.reset_pattern, zone: sb.cfg.quota.reset_tz }, t0),
	).toBe(t0 + 2 * 3600 + 57 * 60 + 42);

	const claudeTail = "Thinking...\nYou've hit your limit · resets Dec 1 at 2pm (Europe/Berlin)\n❯\n";
	const claudeMatch = extractPaneRateLimit(claudeTail, sb.cfg);
	expect(claudeMatch).not.toBeNull();
	expect(claudeMatch!.snippet).toBe("You've hit your limit · resets Dec 1 at 2pm (Europe/Berlin)");

	const wrapped429 = [
		"429 old error from earlier",
		"normal output line",
		"API Error: 429 Too Many Requests",
		"retry-after-ms=45000",
	].join("\n");
	const match429 = extractPaneRateLimit(wrapped429, sb.cfg);
	expect(match429).toEqual({
		snippet: "API Error: 429 Too Many Requests\nretry-after-ms=45000",
		sig: "API Error: 429 Too Many Requests\nretry-after-ms=45000",
		retryAfterMs: 45_000,
	});

	expect(extractPaneRateLimit(`${PROVIDER_LIMIT_WAKE_TEXT}\nAll quiet\n`, sb.cfg)).toBeNull();
	expect(extractPaneRateLimit("All tests passed.\n>", sb.cfg)).toBeNull();
});

test("startPaneLimitWake detects agy quota error, records provider-out.jsonl, wakes once after reset + slack, and deduplicates stale scrollback", () => {
	const sb = createSandbox(
		"agy-wake",
		`spawn:
  profiles:
    coder-gemini:
      harness: agy
      provider: google-antigravity
`,
	);
	const T0 = Date.UTC(2026, 10, 29, 17, 0, 0);
	const durationMs = (2 * 3600 + 57 * 60 + 42) * 1000;
	const slackMs = 15_000;
	const expectedWakeAt = T0 + durationMs + slackMs;

	let now = T0;
	let status = "idle";
	let tail = [
		"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h57m42s.",
		"Error ID: a16d67de-5cc3-4ff4-9a80-d4b6af599853-655",
		">",
	].join("\n");
	const prompts: string[][] = [];

	const wake = startPaneLimitWake({
		cfg: sb.cfg,
		env: sb.env,
		harness: "agy",
		pollMs: 60_000,
		nowMs: () => now,
		exec: (args) => {
			if (args[0] === "pane" && args[1] === "read") {
				return { code: 0, stdout: paneReadJson("w5:pK", tail) };
			}
			if (args[0] === "agent" && args[1] === "list") {
				return { code: 0, stdout: agentListJson("w5:pK", status) };
			}
			if (args[0] === "agent" && args[1] === "prompt") {
				prompts.push(args);
				return { code: 0, stdout: "{}" };
			}
			return { code: 1, stdout: "" };
		},
	});

	// Tick 1: detects quota error, arms wakeAt, records google-antigravity in provider-out.jsonl
	wake.tick();
	expect(prompts).toEqual([]);
	const outRecords = readOut(sb.cfg);
	expect(outRecords).toHaveLength(1);
	expect(outRecords[0]).toMatchObject({
		provider: "google-antigravity",
		source: "main-pane-rate-limit",
		until: Math.floor(expectedWakeAt / 1000),
		at: Math.floor(T0 / 1000),
	});

	// Tick 2: 1 ms before wakeAt -> does not fire
	now = expectedWakeAt - 1;
	wake.tick();
	expect(prompts).toEqual([]);

	// Tick 3: at wakeAt -> fires PROVIDER_LIMIT_WAKE_TEXT once
	now = expectedWakeAt;
	wake.tick();
	expect(prompts).toEqual([["agent", "prompt", "w5:pK", PROVIDER_LIMIT_WAKE_TEXT]]);

	// Tick 4: same stale error still in scrollback -> does NOT re-arm or re-fire
	now = expectedWakeAt + 60_000;
	wake.tick();
	now = expectedWakeAt + durationMs + slackMs + 120_000;
	wake.tick();
	expect(prompts).toHaveLength(1);

	// Once old error scrolls out and a new error appears, it arms and wakes again
	tail = "Working on next phase...\nDone.\n>";
	now += 15_000;
	wake.tick();
	tail = [
		"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.",
		"Error ID: 99999999-0000-0000-0000-000000000001",
	].join("\n");
	now += 15_000;
	wake.tick();
	now += 75_000;
	wake.tick();
	expect(prompts).toHaveLength(2);

	wake.stop();
});

test("startPaneLimitWake handles Claude reset times, cancels when pane becomes working, and suppresses when no plans are open", () => {
	const sb = createSandbox("claude-cancel-and-no-plans");
	// 2026-11-29 12:00:00Z -> Dec 1 at 2pm Europe/Berlin (UTC+1) = 2026-12-01 13:00:00Z
	const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);
	const expectedResetMs = Date.UTC(2026, 11, 1, 13, 0, 0);
	const expectedWakeAt = expectedResetMs + 15_000;

	let now = T0;
	let status = "idle";
	const tail = "You've hit your limit · resets Dec 1 at 2pm (Europe/Berlin)\n>";
	const calls: string[][] = [];

	const wake = startPaneLimitWake({
		cfg: sb.cfg,
		env: sb.env,
		harness: "claude",
		pollMs: 60_000,
		nowMs: () => now,
		exec: (args) => {
			calls.push(args);
			if (args[0] === "pane" && args[1] === "read") {
				return { code: 0, stdout: paneReadJson("w5:pK", tail) };
			}
			if (args[0] === "agent" && args[1] === "list") {
				return { code: 0, stdout: agentListJson("w5:pK", status) };
			}
			return { code: 0, stdout: "{}" };
		},
	});

	// Arms on Claude limit error
	wake.tick();
	// Owner manually resumes Main -> pane status is working -> cancels armed wake
	status = "working";
	now += 30_000;
	wake.tick();

	// Even when pane later returns to idle and time passes past reset, stale scrollback error does NOT re-arm
	status = "idle";
	now = expectedWakeAt + 10_000;
	wake.tick();
	expect(calls.some((c) => c[0] === "agent" && c[1] === "prompt")).toBe(false);
	wake.stop();

	// No open plans -> never arms or fires
	writeFileSync(sb.indexFile, "");
	const noPlanCalls: string[][] = [];
	const noPlanWake = startPaneLimitWake({
		cfg: sb.cfg,
		env: sb.env,
		harness: "claude",
		pollMs: 60_000,
		nowMs: () => T0,
		exec: (args) => {
			noPlanCalls.push(args);
			return { code: 0, stdout: paneReadJson("w5:pK", tail) };
		},
	});
	noPlanWake.tick();
	noPlanWake.stop();
	expect(noPlanCalls).toEqual([]);
});

test("startPaneLimitWake falls back to retryAfterMs / probe_interval_s, handles pane read/agent list failures, and skips ambiguous provider-out", () => {
	const sb = createSandbox(
		"fallback-and-ambiguous",
		`spawn:
  profiles:
    coder-a:
      harness: codex
      provider: openai-codex
    coder-b:
      harness: codex
      provider: openrouter
`,
	);
	const T0 = Date.UTC(2026, 10, 29, 17, 0, 0);
	let now = T0;
	let readOk = false;
	const tail = "429 too many requests (no reset quoted)";
	const sent: string[][] = [];

	const wake = startPaneLimitWake({
		cfg: sb.cfg,
		env: sb.env,
		harness: "codex",
		pollMs: 60_000,
		nowMs: () => now,
		exec: (args) => {
			if (args[0] === "pane" && args[1] === "read") {
				return readOk ? { code: 0, stdout: tail } : { code: 1, stdout: "" };
			}
			if (args[0] === "agent" && args[1] === "list") {
				return { code: 1, stdout: "" };
			}
			if (args[0] === "agent" && args[1] === "prompt") {
				return { code: 1, stdout: "" };
			}
			if (args[0] === "pane" && (args[1] === "send-text" || args[1] === "send-keys")) {
				sent.push(args);
				return { code: 0, stdout: "" };
			}
			return { code: 1, stdout: "" };
		},
	});

	// Non-zero pane read -> graceful no-op
	wake.tick();
	expect(sent).toEqual([]);

	// Plain-text pane read + failing agent list -> still arms using probe_interval_s (300s) + slack_s (15s)
	readOk = true;
	wake.tick();
	expect(readOut(sb.cfg)).toEqual([]); // ambiguous profiles -> does not write provider-out.jsonl

	now = T0 + (300 + 15) * 1000 - 1;
	wake.tick();
	expect(sent).toEqual([]);

	now = T0 + (300 + 15) * 1000;
	wake.tick();
	expect(sent).toEqual([
		["pane", "send-text", "w5:pK", PROVIDER_LIMIT_WAKE_TEXT],
		["pane", "send-keys", "w5:pK", "Enter"],
	]);

	wake.stop();
});
