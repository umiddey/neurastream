// Unit tests for the Codex CLI (`codex`) harness adapter: hook installer,
// doctor checks, subagentLaunchSpec, and rollout JSONL RunSource/TraceSource.

import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	CODEX_PRE_TOOL_CMD,
	CODEX_SESSION_START_CMD,
	CODEX_STOP_CMD,
	CODEX_USER_PROMPT_CMD,
	codexAdapter,
	codexHooksFile,
	codexRunSource,
	codexSessionsRoot,
	codexTraceRuns,
	codexTraceSource,
	doctorCodex,
	installCodex,
} from "../src/adapters/codex/adapter.ts";
import { getAdapter } from "../src/adapters/index.ts";
import { loadConfig } from "../src/core/config.ts";
import type { SpawnProfile } from "../src/core/runner.ts";

const TMP = mkdtempSync("/tmp/neurastream-home-codex-");

afterAll(() => {
	rmSync(TMP, { recursive: true, force: true });
});

test("codexAdapter is registered and builds subagentLaunchSpec with optional model and env", () => {
	expect(getAdapter({ harness: "codex" })).toBe(codexAdapter);
	expect(codexAdapter.name).toBe("codex");
	expect(codexAdapter.bin).toBe("codex");

	const withModel: SpawnProfile = {
		agent: "coder-codex",
		harness: "codex",
		runner: "herdr",
		model: "gpt-5.4",
		direction: "right",
		startTimeoutMs: 30_000,
		timeoutMs: 600_000,
		args: ["--full-auto"],
		env: { CODEX_SANDBOX: "workspace-write" },
	};
	expect(codexAdapter.subagentLaunchSpec?.(withModel)).toEqual({
		kind: "codex",
		args: ["--model", "gpt-5.4", "-a", "never", "--dangerously-bypass-hook-trust", "--full-auto"],
		env: { CODEX_SANDBOX: "workspace-write" },
	});

	const minimal: SpawnProfile = {
		...withModel,
		model: undefined,
		args: ["--quiet"],
		env: {},
	};
	expect(codexAdapter.subagentLaunchSpec?.(minimal)).toEqual({
		kind: "codex",
		args: ["-a", "never", "--dangerously-bypass-hook-trust", "--quiet"],
	});

	const withExplicitApproval: SpawnProfile = {
		...minimal,
		args: ["--ask-for-approval", "on-request"],
	};
	expect(codexAdapter.subagentLaunchSpec?.(withExplicitApproval)).toEqual({
		kind: "codex",
		args: ["--dangerously-bypass-hook-trust", "--ask-for-approval", "on-request"],
	});

	const withAllFlags: SpawnProfile = {
		...minimal,
		args: ["-a", "never", "--dangerously-bypass-hook-trust", "--quiet"],
	};
	expect(codexAdapter.subagentLaunchSpec?.(withAllFlags)).toEqual({
		kind: "codex",
		args: ["-a", "never", "--dangerously-bypass-hook-trust", "--quiet"],
	});

	const withAddDir: SpawnProfile = { ...minimal, args: ["--add-dir", "/plans"] };
	expect(codexAdapter.subagentLaunchSpec?.(withAddDir)).toEqual({
		kind: "codex",
		args: ["-a", "never", "--dangerously-bypass-hook-trust", "-s", "workspace-write", "--add-dir", "/plans"],
	});

	const withAddDirAndSandbox: SpawnProfile = { ...minimal, args: ["--sandbox", "danger-full-access", "--add-dir", "/plans"] };
	expect(codexAdapter.subagentLaunchSpec?.(withAddDirAndSandbox)).toEqual({
		kind: "codex",
		args: ["-a", "never", "--dangerously-bypass-hook-trust", "--sandbox", "danger-full-access", "--add-dir", "/plans"],
	});
});

test("installCodex wires SessionStart, PreToolUse, and Stop idempotently while preserving flat and grouped hooks", () => {
	const home = join(TMP, "install-preserve");
	const hooksPath = codexHooksFile(home);
	mkdirSync(join(home, ".codex"), { recursive: true });
	writeFileSync(
		hooksPath,
		JSON.stringify(
			{
				customKey: "keep-me",
				hooks: {
					SessionStart: [{ command: "herdr-agent-state.sh" }],
					UserPromptSubmit: [{ command: "echo user-prompt" }],
					PreToolUse: [
						{ command: "echo flat-hook" },
						{ matcher: "Bash", hooks: [{ type: "command", command: "echo grouped-hook" }] },
					],
				},
			},
			null,
			2,
		),
	);

	const first = installCodex(home);
	expect(first).toEqual({ hooksFile: hooksPath, changed: true });

	const second = installCodex(home);
	expect(second).toEqual({ hooksFile: hooksPath, changed: false });

	const doc = JSON.parse(readFileSync(hooksPath, "utf8")) as {
		customKey: string;
		hooks: {
			SessionStart: unknown[];
			UserPromptSubmit: unknown[];
			PreToolUse: unknown[];
			Stop: unknown[];
		};
	};
	expect(CODEX_SESSION_START_CMD).toBe("neurastream adapter hook codex session-start");
	expect(CODEX_USER_PROMPT_CMD).toBe("neurastream adapter hook codex user-prompt");
	expect(CODEX_PRE_TOOL_CMD).toBe("neurastream adapter hook codex pre-tool");
	expect(CODEX_STOP_CMD).toBe("neurastream adapter hook codex stop");
	expect(doc.customKey).toBe("keep-me");
	expect(doc.hooks.SessionStart).toEqual([
		{ command: "herdr-agent-state.sh" },
		{ hooks: [{ type: "command", command: CODEX_SESSION_START_CMD }] },
	]);
	expect(doc.hooks.UserPromptSubmit).toEqual([
		{ command: "echo user-prompt" },
		{ hooks: [{ type: "command", command: CODEX_USER_PROMPT_CMD }] },
	]);
	expect(doc.hooks.PreToolUse).toEqual([
		{ command: "echo flat-hook" },
		{ matcher: "Bash", hooks: [{ type: "command", command: "echo grouped-hook" }] },
		{ matcher: "*", hooks: [{ type: "command", command: CODEX_PRE_TOOL_CMD }] },
	]);
	expect(doc.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: CODEX_STOP_CMD }] }]);

	// Flat existing neurastream hooks are also detected as already wired (no duplicate added)
	const flatHome = join(TMP, "install-flat-existing");
	mkdirSync(join(flatHome, ".codex"), { recursive: true });
	writeFileSync(
		codexHooksFile(flatHome),
		JSON.stringify({
			hooks: {
				SessionStart: [{ command: CODEX_SESSION_START_CMD }],
				UserPromptSubmit: [{ command: CODEX_USER_PROMPT_CMD }],
				PreToolUse: [{ command: CODEX_PRE_TOOL_CMD }],
				Stop: [{ command: CODEX_STOP_CMD }],
			},
		}),
	);
	expect(installCodex(flatHome)).toEqual({ hooksFile: codexHooksFile(flatHome), changed: true });

	// Legacy `neurastream guard ... --json` entries (grouped or flat) are cleanly upgraded
	const legacyHome = join(TMP, "install-legacy");
	const legacyPath = codexHooksFile(legacyHome);
	mkdirSync(join(legacyHome, ".codex"), { recursive: true });
	writeFileSync(
		legacyPath,
		JSON.stringify({
			hooks: {
				PreToolUse: [{ command: "neurastream guard pre-tool --json" }],
				Stop: [{ hooks: [{ type: "command", command: "neurastream guard stop --json" }] }],
			},
		}),
	);
	expect(installCodex(legacyHome)).toEqual({ hooksFile: legacyPath, changed: true });
	expect(installCodex(legacyHome)).toEqual({ hooksFile: legacyPath, changed: false });
	const upgraded = JSON.parse(readFileSync(legacyPath, "utf8")) as typeof doc;
	expect(upgraded.hooks.PreToolUse).toEqual([
		{ matcher: "*", hooks: [{ type: "command", command: CODEX_PRE_TOOL_CMD }] },
	]);
	expect(upgraded.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: CODEX_STOP_CMD }] }]);
});

test("installCodex throws clear errors on invalid hooks.json", () => {
	const badJsonHome = join(TMP, "bad-json");
	mkdirSync(join(badJsonHome, ".codex"), { recursive: true });
	writeFileSync(codexHooksFile(badJsonHome), "{broken");
	expect(() => installCodex(badJsonHome)).toThrow(/invalid JSON/);

	const badHooksHome = join(TMP, "bad-hooks");
	mkdirSync(join(badHooksHome, ".codex"), { recursive: true });
	writeFileSync(codexHooksFile(badHooksHome), JSON.stringify({ hooks: { Stop: {} } }));
	expect(() => installCodex(badHooksHome)).toThrow(/"hooks\.Stop" must be an array/);
});

test("doctorCodex checks codex binary on PATH and PreToolUse + Stop hooks", () => {
	const home = join(TMP, "doctor-home");
	const binDir = join(TMP, "doctor-bin");
	mkdirSync(binDir, { recursive: true });

	const emptyReport = doctorCodex(home, { PATH: "" });
	expect(emptyReport.ok).toEqual([]);
	expect(emptyReport.problems).toEqual([
		"codex: binary not found on PATH",
		`missing: ${codexHooksFile(home)} — run: neurastream adapter install codex`,
	]);

	const codexBin = join(binDir, "codex");
	writeFileSync(codexBin, "#!/bin/sh\necho codex\n");
	chmodSync(codexBin, 0o755);
	mkdirSync(join(home, ".codex"), { recursive: true });
	writeFileSync(
		codexHooksFile(home),
		JSON.stringify({ hooks: { PreToolUse: [{ command: CODEX_PRE_TOOL_CMD }] } }),
	);
	const partial = doctorCodex(home, { PATH: binDir });
	expect(partial.ok).toContain("codex: binary found on PATH");
	expect(partial.ok.some((l) => l.includes("PreToolUse hook wired"))).toBe(true);
	expect(partial.problems.some((l) => l.includes("SessionStart hook missing"))).toBe(true);
	expect(partial.problems.some((l) => l.includes("UserPromptSubmit hook missing"))).toBe(true);
	expect(partial.problems.some((l) => l.includes("Stop hook missing"))).toBe(true);

	installCodex(home);
	const healthy = doctorCodex(home, { PATH: binDir });
	expect(healthy.problems).toEqual([]);
	expect(healthy.ok).toHaveLength(6);
});

test("codexRunSource and codexTraceSource parse recursive rollout JSONL files", () => {
	const home = join(TMP, "sessions-home");
	const dayDir = join(codexSessionsRoot(home), "2026", "11", "28");
	mkdirSync(dayDir, { recursive: true });

	const rolloutFile = join(dayDir, "rollout-2026-11-28T13-00-00-codex-1.jsonl");
	writeFileSync(
		rolloutFile,
		[
			JSON.stringify({
				timestamp: "2026-11-28T13:00:00.000Z",
				type: "session_meta",
				payload: { id: "codex-run-1", model_provider: "openai" },
			}),
			JSON.stringify({
				timestamp: "2026-11-28T13:00:01.000Z",
				type: "turn_context",
				payload: { model: "gpt-5.4" },
			}),
			JSON.stringify({
				timestamp: "2026-11-28T13:00:02.000Z",
				type: "response_item",
				payload: {
					type: "function_call",
					name: "shell_command",
					arguments: JSON.stringify({ command: "bun test" }),
					call_id: "call_abc",
				},
			}),
			JSON.stringify({
				timestamp: "2026-11-28T13:00:04.000Z",
				type: "response_item",
				payload: {
					type: "function_call_output",
					call_id: "call_abc",
					output: "10 pass, 0 fail",
				},
			}),
			JSON.stringify({
				timestamp: "2026-11-28T13:00:05.000Z",
				type: "event_msg",
				payload: {
					type: "token_count",
					info: {
						last_token_usage: {
							input_tokens: 1000,
							cached_input_tokens: 400,
							output_tokens: 50,
							total_tokens: 1050,
						},
						total_token_usage: {
							input_tokens: 1000,
							cached_input_tokens: 400,
							output_tokens: 50,
							total_tokens: 1050,
						},
					},
				},
			}),
			// Duplicate snapshot with identical total_token_usage should not double-count
			JSON.stringify({
				timestamp: "2026-11-28T13:00:05.500Z",
				type: "event_msg",
				payload: {
					type: "token_count",
					info: {
						last_token_usage: {
							input_tokens: 1000,
							cached_input_tokens: 400,
							output_tokens: 50,
							total_tokens: 1050,
						},
						total_token_usage: {
							input_tokens: 1000,
							cached_input_tokens: 400,
							output_tokens: 50,
							total_tokens: 1050,
						},
					},
				},
			}),
			JSON.stringify({
				timestamp: "2026-11-28T13:00:06.000Z",
				type: "response_item",
				payload: {
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Tests passed cleanly." }],
				},
			}),
			JSON.stringify({
				timestamp: "2026-11-28T13:00:07.000Z",
				type: "event_msg",
				payload: { type: "task_complete", turn_id: "t1" },
			}),
		].join("\n") + "\n",
	);

	// Aborted session using session_id fallback
	const errFile = join(dayDir, "rollout-2026-11-28T12-00-00-codex-err.jsonl");
	writeFileSync(
		errFile,
		[
			JSON.stringify({
				timestamp: "2026-11-28T12:00:00.000Z",
				type: "session_meta",
				payload: { session_id: "codex-run-err", model_provider: "openai" },
			}),
			JSON.stringify({
				timestamp: "2026-11-28T12:00:01.000Z",
				type: "turn_context",
				payload: { model: "gpt-5.4" },
			}),
			JSON.stringify({
				timestamp: "2026-11-28T12:00:02.000Z",
				type: "event_msg",
				payload: { type: "turn_aborted", reason: "interrupted" },
			}),
		].join("\n") + "\n",
	);

	const cfg = loadConfig({ file: join(home, ".config/neurastream/missing.yml"), home, env: {} });
	const src = codexRunSource(cfg);
	expect(src.mainSession()).toBeNull();

	const runs = src.listRuns(0);
	expect(runs).toHaveLength(2);
	expect(runs[0]).toMatchObject({
		id: "codex-run-1",
		kind: "sub",
		model: "openai/gpt-5.4",
		calls: 1,
		tokens: 1050,
		cacheRead: 400,
		inputTokens: 1000,
		prefillTokens: 1000,
		status: "done",
		statusDetail: "done",
	});
	expect(runs[1]).toMatchObject({
		id: "codex-run-err",
		model: "openai/gpt-5.4",
		calls: 0,
		status: "died",
		statusDetail: "DIED: error",
	});

	const root = codexSessionsRoot(home);
	expect(codexTraceRuns(root).map((r) => r.runId)).toEqual(["codex-run-1", "codex-run-err"]);
	const events = codexTraceSource(root).events("codex-run-1");
	expect(events.map((e) => [e.kind, e.tool, e.callId])).toEqual([
		["modelChange", undefined, undefined],
		["toolCall", "shell_command", "call_abc"],
		["toolResult", "shell_command", "call_abc"],
		["usage", undefined, undefined],
		["assistantText", undefined, undefined],
	]);
	expect(events[1]?.args).toEqual({ command: "bun test" });
	expect(events[2]?.text).toBe("10 pass, 0 fail");
	expect(events[3]?.usage).toEqual({
		input: 600,
		output: 50,
		cacheRead: 400,
		cacheWrite: 0,
		totalTokens: 1050,
		cost: 0,
	});
	expect(events[4]?.text).toBe("Tests passed cleanly.");
	expect(codexAdapter.traceStart(rolloutFile)).toBe(Date.parse("2026-11-28T13:00:00.000Z"));
});
