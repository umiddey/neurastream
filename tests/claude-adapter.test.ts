// Unit tests for the Claude Code (`claude`) harness adapter: hook installer,
// doctor checks, subagentLaunchSpec, and project JSONL RunSource/TraceSource.

import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	CLAUDE_PRE_TOOL_CMD,
	CLAUDE_SESSION_START_CMD,
	CLAUDE_STOP_CMD,
	CLAUDE_USER_PROMPT_CMD,
	claudeAdapter,
	claudeProjectsRoot,
	claudeRunSource,
	claudeSettingsFile,
	claudeTraceRuns,
	claudeTraceSource,
	doctorClaude,
	ensureClaudeTrustedDir,
	installClaude,
} from "../src/adapters/claude/adapter.ts";
import { getAdapter } from "../src/adapters/index.ts";
import { createTranscriptRunSource } from "../src/adapters/shared.ts";
import { loadConfig } from "../src/core/config.ts";
import type { SpawnProfile } from "../src/core/runner.ts";

const TMP = mkdtempSync("/tmp/neurastream-home-claude-");

afterAll(() => {
	rmSync(TMP, { recursive: true, force: true });
});

test("a transcript last written before the window is never parsed", () => {
	const since = 1_790_000_000;
	const old = join(TMP, "old.jsonl");
	const edge = join(TMP, "edge.jsonl");
	writeFileSync(old, "");
	writeFileSync(edge, "");
	utimesSync(old, since - 1, since - 1);
	utimesSync(edge, since, since);
	const built: string[] = [];
	const source = createTranscriptRunSource(() => [old, edge], file => {
		built.push(file);
		return null;
	});
	source.listRuns(since);
	expect(built).toEqual([edge]);
	source.listRuns(0);
	expect(built).toEqual([edge, old, edge]);
});

test("claudeAdapter is registered and builds subagentLaunchSpec with optional model and env", () => {
	expect(getAdapter({ harness: "claude" })).toBe(claudeAdapter);
	expect(claudeAdapter.name).toBe("claude");
	expect(claudeAdapter.bin).toBe("claude");

	const withModel: SpawnProfile = {
		agent: "reviewer-claude",
		harness: "claude",
		runner: "herdr",
		model: "claude-sonnet-4-6",
		direction: "right",
		startTimeoutMs: 30_000,
		timeoutMs: 600_000,
		args: ["--permission-mode", "bypassPermissions"],
		env: { FOO: "bar" },
	};
	expect(claudeAdapter.subagentLaunchSpec?.(withModel)).toEqual({
		kind: "claude",
		args: ["--model", "claude-sonnet-4-6", "--dangerously-skip-permissions", "--permission-mode", "bypassPermissions"],
		env: { FOO: "bar" },
	});

	const minimal: SpawnProfile = {
		...withModel,
		model: undefined,
		args: ["--verbose"],
		env: {},
	};
	expect(claudeAdapter.subagentLaunchSpec?.(minimal)).toEqual({
		kind: "claude",
		args: ["--dangerously-skip-permissions", "--verbose"],
	});

	const alreadySkipped: SpawnProfile = {
		...minimal,
		args: ["--dangerously-skip-permissions", "--verbose"],
	};
	expect(claudeAdapter.subagentLaunchSpec?.(alreadySkipped)).toEqual({
		kind: "claude",
		args: ["--dangerously-skip-permissions", "--verbose"],
	});
});

test("ensureClaudeTrustedDir trusts directories inside work_roots idempotently and ignores outside paths", () => {
	const home = join(TMP, "trust-home");
	const workRoot = join(TMP, "trust-work");
	const worktreeDir = join(workRoot, "repo-wt-1");
	const lookalikeOutside = join(TMP, "trust-work-other", "repo");
	mkdirSync(home, { recursive: true });
	mkdirSync(worktreeDir, { recursive: true });
	mkdirSync(lookalikeOutside, { recursive: true });

	const cfg = loadConfig({ file: join(home, ".config/neurastream/missing.yml"), home, env: {} });
	cfg.paths.work_roots = [workRoot];

	// 1. Outside work_roots (including prefix-similar sibling) -> does not create ~/.claude.json
	const claudeJsonPath = join(home, ".claude.json");
	ensureClaudeTrustedDir(lookalikeOutside, cfg);
	expect(existsSync(claudeJsonPath)).toBe(false);

	// 2. Empty work_roots -> no-op
	const emptyRootsCfg = structuredClone(cfg);
	emptyRootsCfg.paths.work_roots = [];
	ensureClaudeTrustedDir(worktreeDir, emptyRootsCfg);
	expect(existsSync(claudeJsonPath)).toBe(false);

	// 3. Seed existing ~/.claude.json with unrelated top-level and project keys
	const resolvedWorktree = resolve(worktreeDir);
	writeFileSync(
		claudeJsonPath,
		JSON.stringify(
			{
				numStartups: 7,
				otherFlag: "keep",
				projects: {
					"/existing/project": { hasTrustDialogAccepted: true, allowedTools: ["Read"] },
					[resolvedWorktree]: { allowedTools: ["Bash(bun test*)"], hasTrustDialogAccepted: false },
				},
			},
			null,
			2,
		),
	);

	// Inside work_roots (via prepareSubagentCwd) -> sets hasTrustDialogAccepted: true preserving all keys
	claudeAdapter.prepareSubagentCwd?.(join(workRoot, ".", "repo-wt-1"), cfg);
	const updated = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as {
		numStartups: number;
		otherFlag: string;
		projects: Record<string, Record<string, unknown>>;
	};
	expect(updated).toEqual({
		numStartups: 7,
		otherFlag: "keep",
		projects: {
			"/existing/project": { hasTrustDialogAccepted: true, allowedTools: ["Read"] },
			[resolvedWorktree]: { allowedTools: ["Bash(bun test*)"], hasTrustDialogAccepted: true },
		},
	});

	// 4. Idempotent: calling again when already trusted does not rewrite the file
	utimesSync(claudeJsonPath, 1_700_000_000, 1_700_000_000);
	const mtimeBefore = statSync(claudeJsonPath).mtimeMs;
	ensureClaudeTrustedDir(worktreeDir, cfg);
	expect(statSync(claudeJsonPath).mtimeMs).toBe(mtimeBefore);

	// 5. Outside work_roots when ~/.claude.json already exists -> leaves file untouched
	ensureClaudeTrustedDir(lookalikeOutside, cfg);
	expect(statSync(claudeJsonPath).mtimeMs).toBe(mtimeBefore);
});

test("installClaude wires SessionStart, PreToolUse, and Stop idempotently while preserving existing settings", () => {
	const home = join(TMP, "install-preserve");
	const settingsPath = claudeSettingsFile(home);
	mkdirSync(join(home, ".claude"), { recursive: true });
	writeFileSync(
		settingsPath,
		JSON.stringify(
			{
				theme: "dark",
				permissions: { allow: ["Bash(bun test*)"] },
				hooks: {
					SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "herdr-agent-state.sh" }] }],
					UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo user-prompt" }] }],
					PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "echo pre-edit" }] }],
				},
			},
			null,
			2,
		),
	);

	const first = installClaude(home);
	expect(first).toEqual({ hooksFile: settingsPath, changed: true });

	const second = installClaude(home);
	expect(second).toEqual({ hooksFile: settingsPath, changed: false });

	const doc = JSON.parse(readFileSync(settingsPath, "utf8")) as {
		theme: string;
		permissions: { allow: string[] };
		hooks: {
			SessionStart: { matcher?: string; hooks: { type: string; command: string }[] }[];
			UserPromptSubmit: { matcher?: string; hooks: { type: string; command: string }[] }[];
			PreToolUse: { matcher?: string; hooks: { type: string; command: string }[] }[];
			Stop: { hooks: { type: string; command: string }[] }[];
		};
	};
	expect(CLAUDE_SESSION_START_CMD).toBe("neurastream adapter hook claude session-start");
	expect(CLAUDE_USER_PROMPT_CMD).toBe("neurastream adapter hook claude user-prompt");
	expect(CLAUDE_PRE_TOOL_CMD).toBe("neurastream adapter hook claude pre-tool");
	expect(CLAUDE_STOP_CMD).toBe("neurastream adapter hook claude stop");
	expect(doc.theme).toBe("dark");
	expect(doc.permissions).toEqual({ allow: ["Bash(bun test*)"] });
	expect(doc.hooks.SessionStart).toEqual([
		{ matcher: "*", hooks: [{ type: "command", command: "herdr-agent-state.sh" }] },
		{ hooks: [{ type: "command", command: CLAUDE_SESSION_START_CMD }] },
	]);
	expect(doc.hooks.UserPromptSubmit).toEqual([
		{ hooks: [{ type: "command", command: "echo user-prompt" }] },
		{ hooks: [{ type: "command", command: CLAUDE_USER_PROMPT_CMD }] },
	]);
	expect(doc.hooks.PreToolUse).toEqual([
		{ matcher: "Edit", hooks: [{ type: "command", command: "echo pre-edit" }] },
		{ matcher: "*", hooks: [{ type: "command", command: CLAUDE_PRE_TOOL_CMD }] },
	]);
	expect(doc.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: CLAUDE_STOP_CMD }] }]);

	// Legacy `neurastream guard ... --json` entries are cleanly upgraded in place
	const legacyHome = join(TMP, "install-legacy");
	const legacyPath = claudeSettingsFile(legacyHome);
	mkdirSync(join(legacyHome, ".claude"), { recursive: true });
	writeFileSync(
		legacyPath,
		JSON.stringify({
			hooks: {
				PreToolUse: [
					{ matcher: "Edit", hooks: [{ type: "command", command: "echo keep-me" }] },
					{ matcher: "*", hooks: [{ type: "command", command: "neurastream guard pre-tool --json" }] },
				],
				Stop: [{ hooks: [{ type: "command", command: "neurastream guard stop --json" }] }],
			},
		}),
	);
	expect(installClaude(legacyHome)).toEqual({ hooksFile: legacyPath, changed: true });
	expect(installClaude(legacyHome)).toEqual({ hooksFile: legacyPath, changed: false });
	const upgraded = JSON.parse(readFileSync(legacyPath, "utf8")) as typeof doc;
	expect(upgraded.hooks.PreToolUse).toEqual([
		{ matcher: "Edit", hooks: [{ type: "command", command: "echo keep-me" }] },
		{ matcher: "*", hooks: [{ type: "command", command: CLAUDE_PRE_TOOL_CMD }] },
	]);
	expect(upgraded.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: CLAUDE_STOP_CMD }] }]);
});

test("installClaude throws clear errors on invalid settings.json", () => {
	const badJsonHome = join(TMP, "bad-json");
	mkdirSync(join(badJsonHome, ".claude"), { recursive: true });
	writeFileSync(claudeSettingsFile(badJsonHome), "{not-json");
	expect(() => installClaude(badJsonHome)).toThrow(/invalid JSON/);

	const badHooksHome = join(TMP, "bad-hooks");
	mkdirSync(join(badHooksHome, ".claude"), { recursive: true });
	writeFileSync(claudeSettingsFile(badHooksHome), JSON.stringify({ hooks: { PreToolUse: "nope" } }));
	expect(() => installClaude(badHooksHome)).toThrow(/"hooks\.PreToolUse" must be an array/);
});

test("doctorClaude checks claude binary on PATH and PreToolUse + Stop hooks", () => {
	const home = join(TMP, "doctor-home");
	const binDir = join(TMP, "doctor-bin");
	mkdirSync(binDir, { recursive: true });

	// Missing binary and settings
	const emptyReport = doctorClaude(home, { PATH: "" });
	expect(emptyReport.ok).toEqual([]);
	expect(emptyReport.problems).toEqual([
		"claude: binary not found on PATH",
		`missing: ${claudeSettingsFile(home)} — run: neurastream adapter install claude`,
	]);

	// Binary present + only PreToolUse installed -> reports missing Stop
	const claudeBin = join(binDir, "claude");
	writeFileSync(claudeBin, "#!/bin/sh\necho claude\n");
	chmodSync(claudeBin, 0o755);
	mkdirSync(join(home, ".claude"), { recursive: true });
	writeFileSync(
		claudeSettingsFile(home),
		JSON.stringify({
			hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: CLAUDE_PRE_TOOL_CMD }] }] },
		}),
	);
	const partial = doctorClaude(home, { PATH: binDir });
	expect(partial.ok).toContain("claude: binary found on PATH");
	expect(partial.ok.some((l) => l.includes("PreToolUse hook wired"))).toBe(true);
	expect(partial.problems.some((l) => l.includes("SessionStart hook missing"))).toBe(true);
	expect(partial.problems.some((l) => l.includes("UserPromptSubmit hook missing"))).toBe(true);
	expect(partial.problems.some((l) => l.includes("Stop hook missing"))).toBe(true);

	// Full install -> healthy
	installClaude(home);
	const healthy = doctorClaude(home, { PATH: binDir });
	expect(healthy.problems).toEqual([]);
	expect(healthy.ok).toHaveLength(7);
});

test("claudeRunSource and claudeTraceSource parse recursive project JSONL files", () => {
	const home = join(TMP, "sessions-home");
	const projDir = join(claudeProjectsRoot(home), "-home-ukd-projects-demo");
	mkdirSync(projDir, { recursive: true });

	const sessFile = join(projDir, "sess-claude-1.jsonl");
	writeFileSync(
		sessFile,
		[
			JSON.stringify({
				type: "user",
				sessionId: "sess-claude-1",
				timestamp: "2026-11-28T12:00:00.000Z",
				message: { role: "user", content: "Check src/a.ts" },
			}),
			JSON.stringify({
				type: "assistant",
				sessionId: "sess-claude-1",
				timestamp: "2026-11-28T12:00:10.000Z",
				message: {
					model: "claude-sonnet-4-6",
					stop_reason: "tool_use",
					content: [
						{ type: "text", text: "Running bun test" },
						{ type: "tool_use", id: "toolu_01", name: "Bash", input: { command: "bun test" } },
					],
					usage: {
						input_tokens: 120,
						output_tokens: 30,
						cache_read_input_tokens: 400,
						cache_creation_input_tokens: 80,
					},
				},
			}),
			JSON.stringify({
				type: "user",
				sessionId: "sess-claude-1",
				timestamp: "2026-11-28T12:00:15.000Z",
				message: {
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_01", is_error: false, content: "5 pass, 0 fail" },
					],
				},
			}),
			JSON.stringify({
				type: "assistant",
				sessionId: "sess-claude-1",
				timestamp: "2026-11-28T12:00:25.000Z",
				message: {
					model: "claude-sonnet-4-6",
					stop_reason: "end_turn",
					content: [{ type: "text", text: "All tests passed." }],
					usage: {
						input_tokens: 50,
						output_tokens: 20,
						cache_read_input_tokens: 500,
						cache_creation_input_tokens: 0,
					},
				},
			}),
		].join("\n") + "\n",
	);

	// Second session that ended with an API error
	const errFile = join(projDir, "sess-claude-err.jsonl");
	writeFileSync(
		errFile,
		[
			JSON.stringify({
				type: "assistant",
				sessionId: "sess-claude-err",
				timestamp: "2026-11-28T11:00:00.000Z",
				isApiErrorMessage: true,
				message: {
					model: "claude-opus-4-6",
					content: [{ type: "text", text: "API Error: rate limit" }],
					usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
				},
			}),
		].join("\n") + "\n",
	);

	const cfg = loadConfig({ file: join(home, ".config/neurastream/missing.yml"), home, env: {} });
	const src = claudeRunSource(cfg);
	expect(src.mainSession()).toBeNull();

	const runs = src.listRuns(0);
	expect(runs).toHaveLength(2);
	expect(runs[0]).toMatchObject({
		id: "sess-claude-1",
		kind: "sub",
		model: "claude-sonnet-4-6",
		calls: 2,
		tokens: 630 + 570,
		cacheRead: 900,
		inputTokens: 550,
		prefillTokens: 600 + 550,
		status: "done",
		statusDetail: "done",
	});
	expect(runs[1]).toMatchObject({
		id: "sess-claude-err",
		model: "claude-opus-4-6",
		calls: 1,
		status: "died",
		statusDetail: "DIED: error",
	});

	// Filter by `since` excludes older session
	const recentOnly = src.listRuns(Date.parse("2026-11-28T11:30:00.000Z") / 1000);
	expect(recentOnly.map((r) => r.id)).toEqual(["sess-claude-1"]);

	// TraceSource and TraceRuns
	const root = claudeProjectsRoot(home);
	expect(claudeTraceRuns(root).map((r) => r.runId)).toEqual(["sess-claude-1", "sess-claude-err"]);
	const events = claudeTraceSource(root).events("sess-claude-1");
	expect(events.map((e) => [e.kind, e.tool, e.callId])).toEqual([
		["assistantText", undefined, undefined],
		["toolCall", "Bash", "toolu_01"],
		["toolResult", "Bash", "toolu_01"],
		["assistantText", undefined, undefined],
	]);
	expect(events[1]?.args).toEqual({ command: "bun test" });
	expect(events[2]?.text).toBe("5 pass, 0 fail");
	expect(events[2]?.isError).toBe(false);
	expect(claudeAdapter.traceStart(sessFile)).toBe(Date.parse("2026-11-28T12:00:00.000Z"));
});
