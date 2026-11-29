// Unit and integration tests for cross-harness ownerTurns(), multi-harness `recall backfill`,
// and capped Main-only SessionStart continuity snapshots (`buildContinuitySnapshot`).

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agyAdapter } from "../src/adapters/agy/adapter.ts";
import { claudeAdapter } from "../src/adapters/claude/adapter.ts";
import { codexAdapter } from "../src/adapters/codex/adapter.ts";
import { buildContinuitySnapshot, buildSessionStartContext } from "../src/adapters/hook-bridge.ts";
import { recallCli } from "../src/cli/recall.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { ownerBackfillFile, ownerLogDir } from "../src/core/owner-log.ts";

const TMP = mkdtempSync("/tmp/neurastream-home-rollover-");
const NOW_SEC = 1_764_000_000;
const HOUR = 3600;

const savedQueueEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
const savedNow = process.env.NEURASTREAM_NOW;
for (const k of Object.keys(savedQueueEnv)) delete process.env[k];
process.env.NEURASTREAM_NOW = String(NOW_SEC);

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, savedQueueEnv);
	if (savedNow === undefined) delete process.env.NEURASTREAM_NOW;
	else process.env.NEURASTREAM_NOW = savedNow;
	rmSync(TMP, { recursive: true, force: true });
});

function isoAt(sec: number): string {
	return new Date(sec * 1000).toISOString();
}

function createSandbox(name: string): { home: string; repoDir: string; planFile: string; cfg: Config } {
	const root = join(TMP, name);
	const home = join(root, "home");
	const repoDir = join(root, "repo");
	const agentDir = join(home, ".config/neurastream");
	const queueState = join(home, ".local/state/queue");
	const indexFile = join(agentDir, "INDEX.md");
	const planFile = join(repoDir, "docs/plans/20261129_rollover.md");

	for (const dir of [
		join(repoDir, "docs/plans"),
		join(agentDir, "blockers"),
		join(agentDir, "notes"),
		queueState,
	]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(repoDir, "AGENTS.md"), "# Repo Rules\n- Stay deterministic.\n");
	writeFileSync(planFile, "# Plan\n\n## Progress\nStatus: open\n");
	writeFileSync(indexFile, "");
	writeFileSync(join(agentDir, "MAIN.md"), "# Owner Main Rules\n");
	writeFileSync(join(agentDir, "CANCELLED.md"), "");
	writeFileSync(join(agentDir, "notes/subagents.md"), "## Allowed\n- `coder`\n");

	const cfgFile = join(agentDir, "config.yml");
	writeFileSync(
		cfgFile,
		`harness: omp
paths:
  home: "${home}"
  work_roots: ["${repoDir}"]
  config_dir: "${agentDir}"
  agent_dir: "${agentDir}"
  score_state: "${join(home, ".local/state/agent-score")}"
  queue_state: "${queueState}"
  queue_index: "${indexFile}"
  blockers: "${join(agentDir, "blockers")}"
  notes: "${join(agentDir, "notes")}"
  ranking_board: "${join(agentDir, "notes/subagent-ranking.md")}"
  subagents: "${join(agentDir, "notes/subagents.md")}"
  cancelled: "${join(agentDir, "CANCELLED.md")}"
  unlock: "${join(agentDir, ".guard-unlock")}"
  guard_log: "${join(home, "main-guard.log")}"
  plan_guard_log: "${join(home, "plan-guard.log")}"
guards:
  ledger_command: "true"
rollover:
  enabled: false
`,
	);
	const cfg = loadConfig({ file: cfgFile, home, env: {} });
	spawnSync("git", ["init", "-q"], { cwd: repoDir });
	return { home, repoDir, planFile, cfg };
}

function captureConsole(fn: () => number | Promise<number>): Promise<{ code: number; out: string }> {
	const lines: string[] = [];
	const log = console.log;
	const err = console.error;
	console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
	console.error = (...args: unknown[]) => lines.push(args.map(String).join(" "));
	return Promise.resolve(fn())
		.then((code) => ({ code, out: lines.join("\n") }))
		.finally(() => {
			console.log = log;
			console.error = err;
		});
}

test("agyAdapter.ownerTurns extracts USER_INPUT and PLANNER_RESPONSE turns filtered by since", () => {
	const { home, cfg } = createSandbox("agy-turns");
	const logDir = join(home, ".gemini/antigravity/brain/conv-1/.system_generated/logs");
	mkdirSync(logDir, { recursive: true });
	writeFileSync(
		join(logDir, "transcript.jsonl"),
		[
			JSON.stringify({ type: "USER_INPUT", created_at: isoAt(NOW_SEC - 7200), content: "old agy prompt" }),
			JSON.stringify({ type: "PLANNER_RESPONSE", created_at: isoAt(NOW_SEC - 7100), content: "old agy reply" }),
			JSON.stringify({ type: "USER_INPUT", created_at: isoAt(NOW_SEC - 300), content: "new agy prompt" }),
			JSON.stringify({ type: "TOOL_RESULT", created_at: isoAt(NOW_SEC - 250), content: "ignored tool output" }),
			JSON.stringify({ type: "PLANNER_RESPONSE", created_at: isoAt(NOW_SEC - 200), content: "   " }),
			JSON.stringify({ type: "PLANNER_RESPONSE", created_at: isoAt(NOW_SEC - 100), content: "new agy reply" }),
			"{broken json",
		].join("\n") + "\n",
	);

	expect(agyAdapter.ownerTurns(cfg, NOW_SEC - 600)).toEqual([
		{ at: NOW_SEC - 300, role: "owner", text: "new agy prompt" },
		{ at: NOW_SEC - 100, role: "main", text: "new agy reply" },
	]);
});

test("claudeAdapter.ownerTurns extracts user non-tool-result text and assistant text filtered by since", () => {
	const { home, cfg } = createSandbox("claude-turns");
	const projDir = join(home, ".claude/projects/proj-a");
	mkdirSync(projDir, { recursive: true });
	writeFileSync(
		join(projDir, "sess-1.jsonl"),
		[
			JSON.stringify({
				type: "user",
				timestamp: isoAt(NOW_SEC - 7200),
				message: { role: "user", content: "old claude prompt" },
			}),
			JSON.stringify({
				type: "user",
				timestamp: isoAt(NOW_SEC - 500),
				message: {
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "t1", content: "tool output should not appear" },
						{ type: "text", text: "new claude prompt" },
					],
				},
			}),
			JSON.stringify({
				type: "user",
				timestamp: isoAt(NOW_SEC - 450),
				message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "only tool result" }] },
			}),
			JSON.stringify({
				type: "assistant",
				timestamp: isoAt(NOW_SEC - 400),
				message: { role: "assistant", content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "ls" } }] },
			}),
			JSON.stringify({
				type: "assistant",
				timestamp: isoAt(NOW_SEC - 300),
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "internal" },
						{ type: "text", text: "new claude reply" },
					],
				},
			}),
		].join("\n") + "\n",
	);

	expect(claudeAdapter.ownerTurns(cfg, NOW_SEC - 600)).toEqual([
		{ at: NOW_SEC - 500, role: "owner", text: "new claude prompt" },
		{ at: NOW_SEC - 300, role: "main", text: "new claude reply" },
	]);
});

test("codexAdapter.ownerTurns extracts response_item user/assistant messages filtered by since", () => {
	const { home, cfg } = createSandbox("codex-turns");
	const sessDir = join(home, ".codex/sessions/2026/11/29");
	mkdirSync(sessDir, { recursive: true });
	writeFileSync(
		join(sessDir, "rollout-1.jsonl"),
		[
			JSON.stringify({
				type: "session_meta",
				timestamp: isoAt(NOW_SEC - 7200),
				payload: { id: "codex-1", model: "gpt-5.4" },
			}),
			JSON.stringify({
				type: "response_item",
				timestamp: isoAt(NOW_SEC - 7000),
				payload: { type: "message", role: "user", content: [{ type: "input_text", text: "old codex prompt" }] },
			}),
			JSON.stringify({
				type: "response_item",
				timestamp: isoAt(NOW_SEC - 250),
				payload: { type: "message", role: "user", content: [{ type: "input_text", text: "new codex prompt" }] },
			}),
			JSON.stringify({
				type: "response_item",
				timestamp: isoAt(NOW_SEC - 200),
				payload: { type: "function_call", name: "shell_command", call_id: "c1", arguments: '{"command":"ls"}' },
			}),
			JSON.stringify({
				type: "response_item",
				timestamp: isoAt(NOW_SEC - 150),
				payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "new codex reply" }] },
			}),
		].join("\n") + "\n",
	);

	expect(codexAdapter.ownerTurns(cfg, NOW_SEC - 600)).toEqual([
		{ at: NOW_SEC - 250, role: "owner", text: "new codex prompt" },
		{ at: NOW_SEC - 150, role: "main", text: "new codex reply" },
	]);
});

test("recall backfill merges ownerTurns across omp, agy, claude, and codex sorted chronologically", async () => {
	const { home, cfg } = createSandbox("multi-recall-backfill");

	// 1. omp session
	const ompDir = join(home, ".omp/agent/sessions/-repo");
	mkdirSync(ompDir, { recursive: true });
	writeFileSync(
		join(ompDir, "2026-11-29T00-00-00Z_main.jsonl"),
		[
			JSON.stringify({
				type: "message",
				timestamp: isoAt(NOW_SEC - 4000),
				message: { role: "user", content: "omp alpha question" },
			}),
			JSON.stringify({
				type: "message",
				timestamp: isoAt(NOW_SEC - 3900),
				message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "omp alpha answer" }] },
			}),
		].join("\n") + "\n",
	);

	// 2. agy transcript
	const agyDir = join(home, ".gemini/antigravity/brain/conv-r/.system_generated/logs");
	mkdirSync(agyDir, { recursive: true });
	writeFileSync(
		join(agyDir, "transcript.jsonl"),
		[
			JSON.stringify({ type: "USER_INPUT", created_at: isoAt(NOW_SEC - 3000), content: "agy beta question" }),
			JSON.stringify({ type: "PLANNER_RESPONSE", created_at: isoAt(NOW_SEC - 2900), content: "agy beta answer" }),
		].join("\n") + "\n",
	);

	// 3. claude transcript
	const claudeDir = join(home, ".claude/projects/proj-r");
	mkdirSync(claudeDir, { recursive: true });
	writeFileSync(
		join(claudeDir, "sess-r.jsonl"),
		[
			JSON.stringify({ type: "user", timestamp: isoAt(NOW_SEC - 2000), message: { role: "user", content: "claude gamma question" } }),
			JSON.stringify({
				type: "assistant",
				timestamp: isoAt(NOW_SEC - 1900),
				message: { role: "assistant", content: [{ type: "text", text: "claude gamma answer" }] },
			}),
		].join("\n") + "\n",
	);

	// 4. codex rollout
	const codexDir = join(home, ".codex/sessions");
	mkdirSync(codexDir, { recursive: true });
	writeFileSync(
		join(codexDir, "rollout-r.jsonl"),
		[
			JSON.stringify({
				type: "response_item",
				timestamp: isoAt(NOW_SEC - 1000),
				payload: { type: "message", role: "user", content: "codex delta question" },
			}),
			JSON.stringify({
				type: "response_item",
				timestamp: isoAt(NOW_SEC - 900),
				payload: { type: "message", role: "assistant", content: "codex delta answer" },
			}),
		].join("\n") + "\n",
	);

	const res = await captureConsole(() => recallCli(["backfill"], cfg));
	expect(res.code).toBe(0);
	expect(res.out).toContain("backfill: 8 entries");

	const rows = readFileSync(ownerBackfillFile(cfg.paths), "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as { at: number; role: string; text: string });
	expect(rows.map((r) => r.text)).toEqual([
		"omp alpha question",
		"omp alpha answer",
		"agy beta question",
		"agy beta answer",
		"claude gamma question",
		"claude gamma answer",
		"codex delta question",
		"codex delta answer",
	]);
	expect(ownerLogDir(cfg.paths).startsWith(TMP)).toBe(true);

	const search = await captureConsole(() => recallCli(["delta", "answer"], cfg));
	expect(search.code).toBe(0);
	expect(search.out).toContain("codex delta answer");

	// Second backfill is idempotent
	const second = await captureConsole(() => recallCli(["backfill"], cfg));
	expect(second.code).toBe(0);
	expect(second.out).toContain("backfill: 0 entries");
});

test("buildContinuitySnapshot returns empty string when idle and omits snapshot from Main SessionStart", () => {
	const { cfg } = createSandbox("snapshot-idle");
	expect(buildContinuitySnapshot(cfg, { HOME: cfg.paths.home }, { nowSec: NOW_SEC })).toBe("");
	const mainCtx = buildSessionStartContext(cfg, { HOME: cfg.paths.home, NEURASTREAM_MAIN_LAUNCHER: "1" }, { nowSec: NOW_SEC });
	expect(mainCtx).toContain("# Owner Main Rules");
	expect(mainCtx).not.toContain("Cross-Harness Continuity Snapshot");
});

test("buildContinuitySnapshot caps live panes, 6h subagent runs (<=10), and 6h turns (<=4, <=240 chars) for Main only", () => {
	const { home, planFile, cfg } = createSandbox("snapshot-active");

	// Seed 6 agy runs (5 within 6h, 1 stale >6h) + 6 claude runs (all within 6h) => 11 recent runs -> capped at 10
	for (let i = 1; i <= 6; i++) {
		const dir = join(home, `.gemini/antigravity/brain/agy-run-${i}/.system_generated/logs`);
		mkdirSync(dir, { recursive: true });
		const ts = i === 1 ? NOW_SEC - 7 * HOUR : NOW_SEC - i * 100;
		writeFileSync(
			join(dir, "transcript.jsonl"),
			JSON.stringify({
				type: "PLANNER_RESPONSE",
				created_at: isoAt(ts),
				provider: "google",
				model: "gemini-2.5-pro",
				content: i === 2 ? "agy recent reply" : "",
			}) + "\n",
		);
	}
	const claudeDir = join(home, ".claude/projects/p1");
	mkdirSync(claudeDir, { recursive: true });
	for (let i = 1; i <= 6; i++) {
		const ts = NOW_SEC - i * 50;
		writeFileSync(
			join(claudeDir, `claude-run-${i}.jsonl`),
			JSON.stringify({
				sessionId: `claude-run-${i}`,
				type: "assistant",
				timestamp: isoAt(ts),
				message: { role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: `claude reply ${i}` }] },
			}) + "\n",
		);
	}
	// Seed 1 omp main run (must be excluded from subagent runs) + 1 long turn in codex (> 240 chars)
	const ompDir = join(home, ".omp/agent/sessions/-repo");
	mkdirSync(ompDir, { recursive: true });
	writeFileSync(
		join(ompDir, "2026-11-29T01-00-00Z_main.jsonl"),
		JSON.stringify({
			type: "message",
			timestamp: isoAt(NOW_SEC - 20),
			message: { role: "user", content: "omp fresh question" },
		}) + "\n",
	);
	const codexDir = join(home, ".codex/sessions");
	mkdirSync(codexDir, { recursive: true });
	const longPrompt = "X".repeat(300);
	writeFileSync(
		join(codexDir, "rollout-c.jsonl"),
		[
			JSON.stringify({
				type: "response_item",
				timestamp: isoAt(NOW_SEC - 8 * HOUR),
				payload: { type: "message", role: "user", content: "stale codex turn" },
			}),
			JSON.stringify({
				type: "response_item",
				timestamp: isoAt(NOW_SEC - 10),
				payload: { type: "message", role: "user", content: longPrompt },
			}),
		].join("\n") + "\n",
	);

	// Fake herdr binary on sandbox PATH to exercise default spawnSync("herdr", ["agent", "list"]) path too
	const binDir = join(TMP, "fake-bin");
	mkdirSync(binDir, { recursive: true });
	const herdrScript = join(binDir, "herdr");
	writeFileSync(
		herdrScript,
		`#!/bin/sh
echo '${JSON.stringify({
			result: {
				agents: [
					{ pane_id: "w1:p7", name: "coder-codex", agent: "codex", agent_status: "working" },
					{ pane_id: "w1:p8", name: "review-claude", display_agent: "claude", status: "idle" },
				],
			},
		})}'
`,
	);
	chmodSync(herdrScript, 0o755);

	const mainEnv: NodeJS.ProcessEnv = {
		HOME: home,
		PATH: `${binDir}:${process.env.PATH ?? ""}`,
		HERDR_ENV: "1",
		NEURASTREAM_MAIN_LAUNCHER: "1",
	};

	const snap = buildContinuitySnapshot(cfg, mainEnv, { nowSec: NOW_SEC });
	expect(snap).toContain("## Cross-Harness Continuity Snapshot");
	expect(snap).toContain("- coder-codex (codex, working, pane w1:p7)");
	expect(snap).toContain("- review-claude (claude, idle, pane w1:p8)");

	const runLines = snap
		.split("\n")
		.filter((l) => /^-\s+\S+\s+\[(?:running|waiting|done|died)\]/.test(l));
	expect(runLines.length).toBe(10);
	expect(snap).not.toContain("agy-run-1"); // > 6h old
	expect(snap).not.toContain("MAIN "); // Main session excluded from subagent runs

	const turnLines = snap.split("\n").filter((l) => /^- \[(?:owner|main)\] /.test(l));
	expect(turnLines.length).toBe(4);
	expect(snap).not.toContain("stale codex turn");
	const lastTurn = turnLines.at(-1)!;
	expect(lastTurn.startsWith("- [owner] ")).toBe(true);
	const clippedBody = lastTurn.slice("- [owner] ".length);
	expect(clippedBody.length).toBe(240);
	expect(clippedBody.endsWith("…")).toBe(true);
	expect(snap.length).toBeLessThan(2000);

	// Subagent SessionStart NEVER includes continuity snapshot
	const subCtx = buildSessionStartContext(
		cfg,
		{ ...mainEnv, NEURASTREAM_ROLE: "sub", NEURASTREAM_PLAN: planFile },
		{ nowSec: NOW_SEC },
	);
	expect(subCtx).toContain("# Repo Rules");
	expect(subCtx).not.toContain("Cross-Harness Continuity Snapshot");
	expect(subCtx).not.toContain("coder-codex");

	// Main SessionStart DOES include continuity snapshot
	const mainCtx = buildSessionStartContext(cfg, mainEnv, { nowSec: NOW_SEC });
	expect(mainCtx).toContain("## Cross-Harness Continuity Snapshot");
	expect(mainCtx).toContain("coder-codex");

	// Failing herdr / missing HERDR_ENV gracefully omits live panes without throwing
	const noHerdrSnap = buildContinuitySnapshot(
		cfg,
		{ HOME: home },
		{
			nowSec: NOW_SEC,
			listLivePanes: () => {
				throw new Error("should not be called when HERDR_ENV !== 1");
			},
		},
	);
	expect(noHerdrSnap).not.toContain("Live panes:");
	expect(noHerdrSnap).toContain("Recent subagents (6h):");

	const failingHerdrSnap = buildContinuitySnapshot(
		cfg,
		{ HOME: home, HERDR_ENV: "1" },
		{
			nowSec: NOW_SEC,
			listLivePanes: () => {
				throw new Error("herdr daemon down");
			},
		},
	);
	expect(failingHerdrSnap).not.toContain("Live panes:");
	expect(failingHerdrSnap).toContain("Recent subagents (6h):");
});
