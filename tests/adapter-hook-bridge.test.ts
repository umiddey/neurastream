// Unit and CLI tests for `neurastream adapter hook <agy|claude|codex> <event>`:
// inactive fast-path no-ops, active native stdin/stdout translation, and legacy hook upgrades.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	AGY_POST_TOOL_CMD,
	AGY_PRE_TOOL_CMD,
	AGY_SESSION_START_CMD,
	AGY_STOP_CMD,
	AGY_USER_PROMPT_CMD,
	agyAdapter,
	agyHooksFile,
	doctorAgy,
	installAgy,
} from "../src/adapters/agy/adapter.ts";
import { claudeAdapter } from "../src/adapters/claude/adapter.ts";
import { codexAdapter } from "../src/adapters/codex/adapter.ts";
import { buildSessionStartContext, defaultListLivePanes } from "../src/adapters/hook-bridge.ts";
import { LIMIT_WAKE_TEXT, startPaneLimitWake } from "../src/adapters/shared.ts";
import { nowSec } from "../src/core/clock.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { readWindow, writeWindow } from "../src/core/guards.ts";
import { cancelPending } from "../src/core/queue/lib.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src/cli/main.ts");
const TMP = mkdtempSync("/tmp/neurastream-home-hook-bridge-");

test("pane listing keeps bridge aliases, top-level fallback and nested precedence", () => {
	const bin = join(TMP, "list-bin");
	mkdirSync(bin, { recursive: true });
	const executable = join(bin, "herdr");
	writeFileSync(executable, '#!/bin/sh\nprintf "%s" "$AGENTS_REPLY"\n');
	chmodSync(executable, 0o755);
	const row = { paneId: "p1", name: "worker", kind: "coder", state: "working" };
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
	expect(defaultListLivePanes({ ...env, AGENTS_REPLY: JSON.stringify({ agents: [row] }) })).toEqual([row]);
	expect(defaultListLivePanes({ ...env, AGENTS_REPLY: JSON.stringify({ result: { agents: [] }, agents: [row] }) })).toEqual([]);
	expect(defaultListLivePanes({ ...env, AGENTS_REPLY: JSON.stringify({ result: { agents: [row] }, agents: [] }) })).toEqual([row]);
});

const savedQueueEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
for (const k of Object.keys(savedQueueEnv)) delete process.env[k];

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, savedQueueEnv);
	rmSync(TMP, { recursive: true, force: true });
});

const PLAN_BODY = `# Hook Bridge Plan

Worktree: -
Branch: feat/hook-bridge

## Goal
- Verify per-harness hook translations.

## Forbidden
- Never skip tests.

## Blockers
- deny-command test\\.skip
- deny-path secret/**
- no-push

## Phases
- [ ] P1 verify hooks — verify: \`bun test\`

## Done check
\`bun test\`

## Code read by Main
- src/a.ts

## Progress
Status: open

- 2026-11-29 00:00 Main: started.
`;

interface HookSandbox {
	home: string;
	repoDir: string;
	planFile: string;
	indexFile: string;
	cfg: Config;
	baseEnv: NodeJS.ProcessEnv;
	mainEnv: NodeJS.ProcessEnv;
	subEnv: NodeJS.ProcessEnv;
}

function createHookSandbox(name: string, withOpenPlan = true): HookSandbox {
	const root = join(TMP, name);
	const home = join(root, "home");
	const repoDir = join(root, "repo");
	const agentDir = join(home, ".config/neurastream");
	const stateDir = join(home, ".local/state/queue");
	const indexFile = join(agentDir, "INDEX.md");
	const subagentsFile = join(agentDir, "notes/subagents.md");
	const planFile = join(repoDir, "docs/plans/20261129_hooks.md");

	for (const d of [
		join(repoDir, "docs/plans"),
		join(repoDir, "src"),
		join(repoDir, "secret"),
		join(agentDir, "blockers"),
		join(agentDir, "notes"),
		stateDir,
	]) {
		mkdirSync(d, { recursive: true });
	}
	writeFileSync(join(repoDir, "AGENTS.md"), "# Hook Repo Rules\n\n- Keep hooks fast.\n");
	writeFileSync(join(repoDir, "src/a.ts"), "export const a = 1;\n");
	writeFileSync(planFile, PLAN_BODY);
	writeFileSync(indexFile, withOpenPlan ? `${planFile}\n` : "");
	writeFileSync(subagentsFile, "## Allowed\n\n- `coder-gemini`\n");
	writeFileSync(join(agentDir, "MAIN.md"), "# Owner Main Rules\n\n- Always verify before answering.\n");
	writeFileSync(join(agentDir, "CANCELLED.md"), "");

	for (const b of ["deny-command", "deny-path", "deny-text", "no-push"]) {
		const text = readFileSync(join(REPO, "blockers", b), "utf8").replace(
			"../src/core/blockers.ts",
			join(REPO, "src/core/blockers.ts"),
		);
		writeFileSync(join(agentDir, "blockers", b), text);
		chmodSync(join(agentDir, "blockers", b), 0o755);
	}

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
  ledger_command: "true"
  protected: ["${indexFile}"]
review:
  agents: []
  plan: false
`,
	);
	spawnSync("git", ["init", "-q"], { cwd: repoDir });

	const cleanEnv = Object.fromEntries(
		// A worker's shell carries NEURASTREAM_* identity (ROLE/AGENT_ID/PLAN...); ambient
		// NEURASTREAM_PLAN made the no-plan sub case see a plan. The sandboxes pin their own.
		Object.entries(process.env).filter(([k]) => !k.startsWith("NEURASTREAM_") && !k.startsWith("QUEUE_")),
	);
	const baseEnv: NodeJS.ProcessEnv = { ...cleanEnv, HOME: home };
	const mainEnv: NodeJS.ProcessEnv = { ...baseEnv, NEURASTREAM_MAIN_LAUNCHER: "1" };
	const subEnv: NodeJS.ProcessEnv = { ...baseEnv, NEURASTREAM_ROLE: "sub", NEURASTREAM_AGENT_ID: "worker-1" };
	const cfg = loadConfig({ file: cfgFile, home, env: {} });
	return { home, repoDir, planFile, indexFile, cfg, baseEnv, mainEnv, subEnv };
}

function runHookCli(args: string[], env: NodeJS.ProcessEnv, input?: string) {
	return spawnSync(process.execPath, [CLI, "adapter", "hook", ...args], {
		env,
		input,
		encoding: "utf8",
	});
}

test("inactive sessions hit fast-path no-op without loading config or blocking on stdin", () => {
	const root = join(TMP, "inactive-broken-cfg");
	const home = join(root, "home");
	mkdirSync(join(home, ".config/neurastream"), { recursive: true });
	// Broken config proves the inactive fast-path never calls loadConfig()
	writeFileSync(join(home, ".config/neurastream/config.yml"), "::not: [valid yaml");

	const cleanEnv = Object.fromEntries(
		// A worker's shell carries NEURASTREAM_* identity (ROLE/AGENT_ID/PLAN...); ambient
		// NEURASTREAM_PLAN made the no-plan sub case see a plan. The sandboxes pin their own.
		Object.entries(process.env).filter(([k]) => !k.startsWith("NEURASTREAM_") && !k.startsWith("QUEUE_")),
	);
	const inactiveEnv: NodeJS.ProcessEnv = { ...cleanEnv, HOME: home };

	expect(agyAdapter.handleHook?.("session-start", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "{}" });
	expect(agyAdapter.handleHook?.("user-prompt", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "{}" });
	expect(agyAdapter.handleHook?.("pre-tool", "", undefined, inactiveEnv)).toEqual({
		code: 0,
		stdout: '{"decision":"allow"}',
	});
	expect(agyAdapter.handleHook?.("stop", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "{}" });
	expect(claudeAdapter.handleHook?.("session-start", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "" });
	expect(claudeAdapter.handleHook?.("user-prompt", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "" });
	expect(claudeAdapter.handleHook?.("pre-tool", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "" });
	expect(claudeAdapter.handleHook?.("stop", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "" });
	expect(codexAdapter.handleHook?.("session-start", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "" });
	expect(codexAdapter.handleHook?.("user-prompt", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "" });
	expect(codexAdapter.handleHook?.("pre-tool", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "" });
	expect(codexAdapter.handleHook?.("stop", "", undefined, inactiveEnv)).toEqual({ code: 0, stdout: "" });

	const agyStart = runHookCli(["agy", "session-start"], inactiveEnv);
	expect(agyStart.status).toBe(0);
	expect(JSON.parse(agyStart.stdout)).toEqual({});

	const agyPrompt = runHookCli(["agy", "user-prompt"], inactiveEnv);
	expect(agyPrompt.status).toBe(0);
	expect(JSON.parse(agyPrompt.stdout)).toEqual({});

	const claudeStart = runHookCli(["claude", "session-start"], inactiveEnv);
	expect(claudeStart.status).toBe(0);
	expect(claudeStart.stdout).toBe("");

	const claudePrompt = runHookCli(["claude", "user-prompt"], inactiveEnv);
	expect(claudePrompt.status).toBe(0);
	expect(claudePrompt.stdout).toBe("");

	const codexStart = runHookCli(["codex", "session-start"], inactiveEnv);
	expect(codexStart.status).toBe(0);
	expect(codexStart.stdout).toBe("");

	const codexPrompt = runHookCli(["codex", "user-prompt"], inactiveEnv);
	expect(codexPrompt.status).toBe(0);
	expect(codexPrompt.stdout).toBe("");

	const agyPre = runHookCli(["agy", "pre-tool"], inactiveEnv);
	expect(agyPre.status).toBe(0);
	expect(JSON.parse(agyPre.stdout)).toEqual({ decision: "allow" });

	const agyStop = runHookCli(["agy", "stop"], inactiveEnv);
	expect(agyStop.status).toBe(0);
	expect(JSON.parse(agyStop.stdout)).toEqual({});

	const claudePre = runHookCli(["claude", "pre-tool"], inactiveEnv);
	expect(claudePre.status).toBe(0);
	expect(claudePre.stdout).toBe("");

	const claudeStop = runHookCli(["claude", "stop"], inactiveEnv);
	expect(claudeStop.status).toBe(0);
	expect(claudeStop.stdout).toBe("");

	const codexPre = runHookCli(["codex", "pre-tool"], inactiveEnv);
	expect(codexPre.status).toBe(0);
	expect(codexPre.stdout).toBe("");

	const codexStop = runHookCli(["codex", "stop"], inactiveEnv);
	expect(codexStop.status).toBe(0);
	expect(codexStop.stdout).toBe("");
});

test("agy hook translates PreToolUse and Stop using Antigravity protojson schema", () => {
	const sb = createHookSandbox("agy-active");

	// Subagent read -> allowed
	const allowRead = runHookCli(
		["agy", "pre-tool"],
		sb.subEnv,
		JSON.stringify({
			conversationId: "conv-1",
			workspacePaths: [sb.repoDir],
			toolCall: { name: "view_file", args: { AbsolutePath: join(sb.repoDir, "src/a.ts") } },
		}),
	);
	expect(allowRead.status).toBe(0);
	expect(JSON.parse(allowRead.stdout)).toEqual({ decision: "allow" });

	// Subagent read-only shell -> allowed
	const allowShell = runHookCli(
		["agy", "pre-tool"],
		sb.subEnv,
		JSON.stringify({
			conversationId: "conv-1",
			workspacePaths: [sb.repoDir],
			toolCall: { name: "run_command", args: { CommandLine: "git status" } },
		}),
	);
	expect(allowShell.status).toBe(0);
	expect(JSON.parse(allowShell.stdout)).toEqual({ decision: "allow" });

	// Subagent `git push` -> denied via no-push blocker
	const denyPush = runHookCli(
		["agy", "pre-tool"],
		sb.subEnv,
		JSON.stringify({
			conversationId: "conv-1",
			workspacePaths: [sb.repoDir],
			toolCall: { name: "run_command", args: { CommandLine: "git push origin feat/hook-bridge" } },
		}),
	);
	expect(denyPush.status).toBe(0);
	const pushOut = JSON.parse(denyPush.stdout) as { decision: string; reason: string };
	expect(pushOut.decision).toBe("deny");
	expect(pushOut.reason).toContain("blocked by plan");

	// Subagent write to denied path -> denied via deny-path blocker
	const denyPath = runHookCli(
		["agy", "pre-tool"],
		sb.subEnv,
		JSON.stringify({
			conversationId: "conv-1",
			workspacePaths: [sb.repoDir],
			toolCall: { name: "write_to_file", args: { TargetFile: "secret/token.txt", CodeContent: "abc" } },
		}),
	);
	expect(denyPath.status).toBe(0);
	const pathOut = JSON.parse(denyPath.stdout) as { decision: string; reason: string };
	expect(pathOut.decision).toBe("deny");
	expect(pathOut.reason).toContain("blocked by plan");

	// Main write to protected INDEX.md -> denied
	const denyProtected = agyAdapter.handleHook?.(
		"pre-tool",
		JSON.stringify({
			conversationId: "conv-main",
			workspacePaths: [sb.repoDir],
			toolCall: { name: "write_to_file", args: { TargetFile: sb.indexFile, CodeContent: "hijack" } },
		}),
		sb.cfg,
		sb.mainEnv,
	);
	expect(denyProtected?.code).toBe(0);
	const protOut = JSON.parse(denyProtected?.stdout ?? "") as { decision: string; reason: string };
	expect(protOut.decision).toBe("deny");
	expect(protOut.reason).toContain("protected guard file");

	// Stop under Main with open plan -> continue
	const stopBlock = runHookCli(
		["agy", "stop"],
		sb.mainEnv,
		JSON.stringify({ executionNum: 1, terminationReason: "NO_TOOL_CALL", fullyIdle: true, conversationId: "conv-main" }),
	);
	expect(stopBlock.status).toBe(0);
	const stopBlockOut = JSON.parse(stopBlock.stdout) as { decision: string; reason: string };
	expect(stopBlockOut.decision).toBe("continue");
	expect(stopBlockOut.reason).toContain("open item");

	// Stop under subagent -> {}
	const stopSub = runHookCli(["agy", "stop"], sb.subEnv, JSON.stringify({ executionNum: 1 }));
	expect(stopSub.status).toBe(0);
	expect(JSON.parse(stopSub.stdout)).toEqual({});

	// Stop under Main with empty queue -> {}
	const emptySb = createHookSandbox("agy-empty", false);
	const stopEmpty = runHookCli(["agy", "stop"], emptySb.mainEnv, "{}");
	expect(stopEmpty.status).toBe(0);
	expect(JSON.parse(stopEmpty.stdout)).toEqual({});
});

test("the claude and agy hooks pass an audit's report path on as typed", () => {
	const sb = createHookSandbox("audit-lock", true);
	const report = join(sb.repoDir, "docs/reports/20261224_1015_audit_report.md");
	mkdirSync(join(sb.repoDir, "docs/reports"), { recursive: true });
	mkdirSync(join(TMP, "audit-elsewhere/deep"), { recursive: true });
	symlinkSync(join(TMP, "audit-elsewhere/deep"), join(sb.repoDir, "link"));
	writeFileSync(join(sb.home, ".local/state/queue/staffing.json"), JSON.stringify({ [report]: { names: ["worker-1"], at: 1, roles: { "worker-1": "audit" } } }));
	const claude = (file: string): string => runHookCli(["claude", "pre-tool"], sb.subEnv, JSON.stringify({ tool_name: "Write", tool_input: { file_path: file, content: "x" }, cwd: sb.repoDir, session_id: "s1" })).stdout;
	const agy = (file: string): string => runHookCli(["agy", "pre-tool"], sb.subEnv, JSON.stringify({ conversationId: "c1", workspacePaths: [sb.repoDir], toolCall: { name: "write_to_file", args: { TargetFile: file, CodeContent: "x" } } })).stdout;
	const sneaky = `${sb.repoDir}/link/../docs/reports/20261224_1015_audit_report.md`;
	for (const hook of [claude, agy]) {
		expect(hook(report)).not.toContain('"deny"');
		expect(hook(sneaky)).toContain("may write only its report");
	}
});
test("claude hook translates PreToolUse and Stop using Claude Code hook JSON", () => {
	const sb = createHookSandbox("claude-active");

	// Subagent Read -> exit 0, empty stdout
	const allowRead = runHookCli(
		["claude", "pre-tool"],
		sb.subEnv,
		JSON.stringify({
			tool_name: "Read",
			tool_input: { file_path: join(sb.repoDir, "src/a.ts") },
			cwd: sb.repoDir,
			session_id: "sess-1",
		}),
	);
	expect(allowRead.status).toBe(0);
	expect(allowRead.stdout).toBe("");

	// Subagent Bash `git push` -> hookSpecificOutput permissionDecision: deny
	const denyPush = runHookCli(
		["claude", "pre-tool"],
		sb.subEnv,
		JSON.stringify({
			tool_name: "Bash",
			tool_input: { command: "git push" },
			cwd: sb.repoDir,
			session_id: "sess-1",
		}),
	);
	expect(denyPush.status).toBe(0);
	const pushOut = JSON.parse(denyPush.stdout) as {
		hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string };
	};
	expect(pushOut.hookSpecificOutput.hookEventName).toBe("PreToolUse");
	expect(pushOut.hookSpecificOutput.permissionDecision).toBe("deny");
	expect(pushOut.hookSpecificOutput.permissionDecisionReason).toContain("blocked by plan");

	// Subagent Write to denied path -> deny
	const denyWrite = claudeAdapter.handleHook?.(
		"pre-tool",
		JSON.stringify({
			tool_name: "Write",
			tool_input: { file_path: "secret/key.txt", content: "123" },
			cwd: sb.repoDir,
			session_id: "sess-1",
		}),
		sb.cfg,
		sb.subEnv,
	);
	expect(denyWrite?.code).toBe(0);
	const writeOut = JSON.parse(denyWrite?.stdout ?? "") as {
		hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
	};
	expect(writeOut.hookSpecificOutput.permissionDecision).toBe("deny");
	expect(writeOut.hookSpecificOutput.permissionDecisionReason).toContain("blocked by plan");

	// Stop under Main with open plan -> decision: block
	const stopBlock = runHookCli(["claude", "stop"], sb.mainEnv, JSON.stringify({ session_id: "sess-main" }));
	expect(stopBlock.status).toBe(0);
	const stopOut = JSON.parse(stopBlock.stdout) as { decision: string; reason: string };
	expect(stopOut.decision).toBe("block");
	expect(stopOut.reason).toContain("open item");

	// Stop under subagent -> empty stdout
	const stopSub = runHookCli(["claude", "stop"], sb.subEnv, "{}");
	expect(stopSub.status).toBe(0);
	expect(stopSub.stdout).toBe("");
});

test("codex hook translates PreToolUse and Stop using Codex CLI hook JSON", () => {
	const sb = createHookSandbox("codex-active");

	// Subagent read_file -> exit 0, empty stdout
	const allowRead = runHookCli(
		["codex", "pre-tool"],
		sb.subEnv,
		JSON.stringify({
			tool_name: "read_file",
			tool_input: { path: "src/a.ts" },
			cwd: sb.repoDir,
		}),
	);
	expect(allowRead.status).toBe(0);
	expect(allowRead.stdout).toBe("");

	// Subagent shell_command `git push` -> decision: deny
	const denyPush = runHookCli(
		["codex", "pre-tool"],
		sb.subEnv,
		JSON.stringify({
			tool_name: "shell_command",
			tool_input: { command: "git push" },
			cwd: sb.repoDir,
		}),
	);
	expect(denyPush.status).toBe(0);
	const pushOut = JSON.parse(denyPush.stdout) as { decision: string; reason: string };
	expect(pushOut.decision).toBe("block");
	expect(pushOut.reason).toContain("blocked by plan");

	// Subagent apply_patch targeting a protected path -> no pre-tool deny (protected paths are judged post-tool only)
	const allowPatch = codexAdapter.handleHook?.(
		"pre-tool",
		JSON.stringify({
			tool_name: "apply_patch",
			tool_input: { patch: "*** Begin Patch\n*** Update File: secret/token.txt\n@@\n+x\n*** End Patch" },
			cwd: sb.repoDir,
		}),
		sb.cfg,
		sb.subEnv,
	);
	expect(allowPatch?.code).toBe(0);
	expect(allowPatch?.stdout ?? "").not.toContain('"deny"');

	// Stop under Main with open plan -> decision: block
	const stopBlock = runHookCli(["codex", "stop"], sb.mainEnv, "{}");
	expect(stopBlock.status).toBe(0);
	const stopOut = JSON.parse(stopBlock.stdout) as { decision: string; reason: string };
	expect(stopOut.decision).toBe("block");
	expect(stopOut.reason).toContain("open item");

	// Stop under subagent -> empty stdout
	const stopSub = runHookCli(["codex", "stop"], sb.subEnv, "{}");
	expect(stopSub.status).toBe(0);
	expect(stopSub.stdout).toBe("");
});

test("installAgy upgrades legacy PreToolUse hook, wires flat Stop hook, and doctorAgy checks both", () => {
	const home = join(TMP, "agy-upgrade");
	const binDir = join(TMP, "agy-bin");
	mkdirSync(binDir, { recursive: true });
	const agyBin = join(binDir, "agy");
	writeFileSync(agyBin, "#!/bin/sh\necho agy\n");
	chmodSync(agyBin, 0o755);

	const hooksPath = agyHooksFile(home);
	mkdirSync(join(home, ".gemini/config"), { recursive: true });
	writeFileSync(
		hooksPath,
		JSON.stringify(
			{
				herdr: {
					SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "herdr-agent-state.sh" }] }],
					PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "herdr hook post-tool" }] }],
				},
				hooks: {
					UserPromptSubmit: [{ hooks: [{ type: "command", command: "german-immersion.sh" }] }],
				},
				neurastream: {
					UserPromptSubmit: [{ type: "command", command: "echo custom-user-prompt" }],
					PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "neurastream guard pre-tool --json" }] }],
				},
			},
			null,
			2,
		),
	);

	// Before upgrade, doctorAgy reports SessionStart, UserPromptSubmit, PreToolUse, and Stop missing
	const beforeDoc = doctorAgy(home, { PATH: binDir });
	expect(beforeDoc.problems.some((l) => l.includes("SessionStart hook missing"))).toBe(true);
	expect(beforeDoc.problems.some((l) => l.includes("UserPromptSubmit hook missing"))).toBe(true);
	expect(beforeDoc.problems.some((l) => l.includes("PreToolUse hook missing"))).toBe(true);
	expect(beforeDoc.problems.some((l) => l.includes("Stop hook missing"))).toBe(true);

	const first = installAgy(home);
	expect(first).toEqual({ hooksFile: hooksPath, changed: true });

	const second = installAgy(home);
	expect(second).toEqual({ hooksFile: hooksPath, changed: false });

	const doc = JSON.parse(readFileSync(hooksPath, "utf8")) as {
		herdr: unknown;
		hooks: unknown;
		neurastream: {
			SessionStart: { type: string; command: string }[];
			UserPromptSubmit?: { type: string; command: string }[];
			PreInvocation: { type: string; command: string }[];
			PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[];
			PostToolUse: { matcher: string; hooks: { type: string; command: string }[] }[];
			Stop: { type: string; command: string }[];
		};
	};
	expect(doc.herdr).toEqual({
		SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "herdr-agent-state.sh" }] }],
		PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "herdr hook post-tool" }] }],
	});
	expect(doc.hooks).toEqual({
		UserPromptSubmit: [{ hooks: [{ type: "command", command: "german-immersion.sh" }] }],
	});
	expect(doc.neurastream).toEqual({
		SessionStart: [{ type: "command", command: AGY_SESSION_START_CMD }],
		UserPromptSubmit: [{ type: "command", command: "echo custom-user-prompt" }],
		PreInvocation: [{ type: "command", command: AGY_USER_PROMPT_CMD }],
		PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: AGY_PRE_TOOL_CMD }] }],
		PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: AGY_POST_TOOL_CMD }] }],
		Stop: [{ type: "command", command: AGY_STOP_CMD }],
		});

	const afterDoc = doctorAgy(home, { PATH: binDir });
	expect(afterDoc.problems).toEqual([]);
	expect(afterDoc.ok).toHaveLength(6);
});

test("SessionStart hooks inject Main rules/queue summary and subagent repo rules across agy, claude, and codex", () => {
	const sb = createHookSandbox("session-start-active");
	const subWithPlanEnv: NodeJS.ProcessEnv = {
		...sb.subEnv,
		NEURASTREAM_PLAN: sb.planFile,
		// Even if NEURASTREAM_MAIN_LAUNCHER leaked into env, NEURASTREAM_ROLE=sub must win
		NEURASTREAM_MAIN_LAUNCHER: "1",
	};

	// Main context includes templates/AGENTS.md, MAIN.md, and queue summary
	const mainCtx = buildSessionStartContext(sb.cfg, sb.mainEnv);
	expect(mainCtx).toContain("# neurastream: orchestrator rules");
	expect(mainCtx).toContain("new session without generated state");
	expect(mainCtx).toContain("a session-start main-start already runs it nested");
	expect(mainCtx).toContain("# Owner Main Rules");
	expect(mainCtx).toContain("main-guard: read");

	// Subagent with plan gets repo rules + burden rule (never Main's MAIN.md)
	const subCtx = buildSessionStartContext(sb.cfg, subWithPlanEnv);
	expect(subCtx).toContain("# Hook Repo Rules");
	expect(subCtx).not.toContain("new session without generated state");
	expect(subCtx).toContain("Code is a burden");
	expect(subCtx).not.toContain("# Owner Main Rules");

	// Subagent without NEURASTREAM_PLAN gets empty context; missing plan degrades gracefully
	expect(buildSessionStartContext(sb.cfg, sb.subEnv)).toBe("");
	const missingPlanCtx = buildSessionStartContext(sb.cfg, { ...sb.subEnv, NEURASTREAM_PLAN: join(sb.repoDir, "missing.md") });
	expect(missingPlanCtx).toContain("# Hook Repo Rules");

	// agy CLI session-start (Main) -> injectSteps.systemMessage
	const agyMain = runHookCli(["agy", "session-start"], sb.mainEnv, "{}");
	expect(agyMain.status).toBe(0);
	const agyOut = JSON.parse(agyMain.stdout) as { injectSteps: { systemMessage: { systemMessage: string } }[] };
	expect(agyOut.injectSteps[0]?.systemMessage.systemMessage).toContain("# Owner Main Rules");
	expect(agyOut.injectSteps[0]?.systemMessage.systemMessage).toContain("main-guard: read");

	// agy subagent without plan -> {}
	const agySubEmpty = runHookCli(["agy", "session-start"], sb.subEnv, "{}");
	expect(agySubEmpty.status).toBe(0);
	expect(JSON.parse(agySubEmpty.stdout)).toEqual({});

	// claude CLI session-start (Main & sub) -> hookSpecificOutput.additionalContext
	const claudeMain = runHookCli(["claude", "session-start"], sb.mainEnv, "{}");
	expect(claudeMain.status).toBe(0);
	const claudeMainOut = JSON.parse(claudeMain.stdout) as {
		hookSpecificOutput: { hookEventName: string; additionalContext: string };
	};
	expect(claudeMainOut.hookSpecificOutput.hookEventName).toBe("SessionStart");
	expect(claudeMainOut.hookSpecificOutput.additionalContext).toContain("# Owner Main Rules");

	const claudeSub = runHookCli(["claude", "session-start"], subWithPlanEnv, "{}");
	expect(claudeSub.status).toBe(0);
	const claudeSubOut = JSON.parse(claudeSub.stdout) as {
		hookSpecificOutput: { hookEventName: string; additionalContext: string };
	};
	expect(claudeSubOut.hookSpecificOutput.hookEventName).toBe("SessionStart");
	expect(claudeSubOut.hookSpecificOutput.additionalContext).toContain("# Hook Repo Rules");
	expect(claudeSubOut.hookSpecificOutput.additionalContext).not.toContain("# Owner Main Rules");

	// codex CLI session-start (Main & sub) -> hookSpecificOutput.additionalContext
	const codexMain = runHookCli(["codex", "session-start"], sb.mainEnv, "{}");
	expect(codexMain.status).toBe(0);
	const codexMainOut = JSON.parse(codexMain.stdout) as {
		hookSpecificOutput: { hookEventName: string; additionalContext: string };
	};
	expect(codexMainOut.hookSpecificOutput.hookEventName).toBe("SessionStart");
	expect(codexMainOut.hookSpecificOutput.additionalContext).toContain("# Owner Main Rules");

	const codexSubEmpty = runHookCli(["codex", "session-start"], sb.subEnv, "{}");
	expect(codexSubEmpty.status).toBe(0);
	expect(codexSubEmpty.stdout).toBe("");
});

test("neurastream adapter hook CLI validates arguments, adapter support, and events", () => {
	const sb = createHookSandbox("cli-errors");

	expect(runHookCli([], sb.baseEnv).status).toBe(2);
	expect(runHookCli(["agy"], sb.baseEnv).status).toBe(2);
	expect(runHookCli(["unknown-harness", "pre-tool"], sb.baseEnv).status).toBe(2);
	expect(runHookCli(["omp", "pre-tool"], sb.baseEnv).status).toBe(2);
	expect(runHookCli(["agy", "unknown-event"], sb.baseEnv).status).toBe(2);
});

test("UserPromptSubmit resets mainCalls from 50 to 0, injects queue/cancel context, and no-ops for subagents", () => {
	const sb = createHookSandbox("user-prompt-reset");
	const startSec = nowSec();

	// 1. agy: Main userPrompt resets mainCalls 50 -> 0 and returns injectSteps; subagent is no-op
	writeWindow({ used: ["edit:src/a.ts"], windowStart: Date.now(), mainCalls: 50, mainCallsStart: startSec }, sb.cfg.paths);
	const agySub = runHookCli(["agy", "user-prompt"], sb.subEnv, JSON.stringify({ userPrompt: "ignore me" }));
	expect(agySub.status).toBe(0);
	expect(JSON.parse(agySub.stdout)).toEqual({});
	expect(readWindow(sb.cfg.paths).mainCalls).toBe(50);

	const agyMain = runHookCli(["agy", "user-prompt"], sb.mainEnv, JSON.stringify({ userPrompt: "continue" }));
	expect(agyMain.status).toBe(0);
	const agyOut = JSON.parse(agyMain.stdout) as { injectSteps: { systemMessage: { systemMessage: string } }[] };
	expect(agyOut.injectSteps[0]?.systemMessage.systemMessage).toContain("main-guard: read");
	expect(readWindow(sb.cfg.paths).mainCalls).toBe(0);
	expect(readWindow(sb.cfg.paths).used).toEqual([]);

	// 1b. agy PreInvocation dedup: fires once per USER_INPUT step_index (lastUserInput), ignores mid-turn continuations, fires again on next USER_INPUT even with identical text
	const txFile = join(sb.home, "agy-transcript.jsonl");
	writeFileSync(txFile, `${JSON.stringify({ step_index: 10, type: "USER_INPUT", content: "go" })}\n`);
	writeWindow({ used: [], windowStart: 0, mainCalls: 50, mainCallsStart: startSec }, sb.cfg.paths);
	const agyPre1 = agyAdapter.handleHook?.(
		"user-prompt",
		JSON.stringify({ conversationId: "conv-1", transcriptPath: txFile, lastUserInput: "go" }),
		sb.cfg,
		sb.mainEnv,
	);
	expect(agyPre1?.code).toBe(0);
	expect(readWindow(sb.cfg.paths).mainCalls).toBe(0);

	// Mid-turn continuation (same step_index 10) must NOT reset mainCalls
	writeWindow({ used: [], windowStart: 0, mainCalls: 12, mainCallsStart: startSec }, sb.cfg.paths);
	const agyPreDup = agyAdapter.handleHook?.(
		"user-prompt",
		JSON.stringify({ conversationId: "conv-1", transcriptPath: txFile, lastUserInput: "go" }),
		sb.cfg,
		sb.mainEnv,
	);
	expect(agyPreDup).toEqual({ code: 0, stdout: "{}" });
	expect(readWindow(sb.cfg.paths).mainCalls).toBe(12);

	// Next user turn (new step_index 15, even with same text "go") resets mainCalls again
	writeFileSync(
		txFile,
		`${JSON.stringify({ step_index: 10, type: "USER_INPUT", content: "go" })}\n${JSON.stringify({ step_index: 15, type: "USER_INPUT", content: "go" })}\n`,
	);
	const agyPre2 = agyAdapter.handleHook?.(
		"user-prompt",
		JSON.stringify({ conversationId: "conv-1", transcriptPath: txFile, lastUserInput: "go" }),
		sb.cfg,
		sb.mainEnv,
	);
	expect(agyPre2?.code).toBe(0);
	expect(readWindow(sb.cfg.paths).mainCalls).toBe(0);

	// 2. claude: Main prompt resets mainCalls 50 -> 0 and flags cancel phrases; subagent is no-op
	writeWindow({ used: [], windowStart: 0, mainCalls: 50, mainCallsStart: startSec }, sb.cfg.paths);
	const claudeSub = runHookCli(["claude", "user-prompt"], sb.subEnv, JSON.stringify({ prompt: "subagent" }));
	expect(claudeSub.status).toBe(0);
	expect(claudeSub.stdout).toBe("");
	expect(readWindow(sb.cfg.paths).mainCalls).toBe(50);

	const claudeMain = runHookCli(
		["claude", "user-prompt"],
		sb.mainEnv,
		JSON.stringify({ prompt: "stop running the old backup job" }),
	);
	expect(claudeMain.status).toBe(0);
	const claudeOut = JSON.parse(claudeMain.stdout) as {
		hookSpecificOutput: { hookEventName: string; additionalContext: string };
	};
	expect(claudeOut.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
	expect(claudeOut.hookSpecificOutput.additionalContext).toContain("main-guard: read");
	expect(claudeOut.hookSpecificOutput.additionalContext).toContain("Flagged:");
	expect(cancelPending(sb.cfg.paths)?.words).toContain("stop running the old backup job");
	expect(readWindow(sb.cfg.paths).mainCalls).toBe(0);

	// 3. codex: Main user_prompt resets mainCalls 50 -> 0; main-guard continuation keeps counters
	writeWindow({ used: [], windowStart: 0, mainCalls: 50, mainCallsStart: startSec }, sb.cfg.paths);
	const codexWake = runHookCli(["codex", "user-prompt"], sb.mainEnv, JSON.stringify({ message: LIMIT_WAKE_TEXT }));
	expect(codexWake.status).toBe(0);
	expect(readWindow(sb.cfg.paths).mainCalls).toBe(50);

	const codexMain = runHookCli(["codex", "user-prompt"], sb.mainEnv, JSON.stringify({ user_prompt: "continue" }));
	expect(codexMain.status).toBe(0);
	const codexOut = JSON.parse(codexMain.stdout) as {
		hookSpecificOutput: { hookEventName: string; additionalContext: string };
	};
	expect(codexOut.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
	expect(codexOut.hookSpecificOutput.additionalContext).toContain("main-guard: read");
	expect(readWindow(sb.cfg.paths).mainCalls).toBe(0);
});

test("startPaneLimitWake delivers once on reset in HERDR_ENV=1, falls back to pane send-text/send-keys, and cancels on early reply", () => {
	const sb = createHookSandbox("pane-limit-wake");
	const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);
	const S = T0 / 1000;
	const WINDOW_MS = 15 * 60_000;

	// 1. Outside HERDR_ENV=1 -> no-op
	const inactiveCalls: string[][] = [];
	writeWindow({ used: [], windowStart: 0, mainCalls: 50, mainCallsStart: S }, sb.cfg.paths);
	const inactive = startPaneLimitWake({
		cfg: sb.cfg,
		env: sb.baseEnv,
		pollMs: 60_000,
		nowMs: () => T0 + WINDOW_MS,
		exec: (args) => {
			inactiveCalls.push(args);
			return { code: 0, stdout: "" };
		},
	});
	inactive.tick();
	inactive.stop();
	expect(inactiveCalls).toEqual([]);

	// 2. Inside HERDR_ENV=1 without HERDR_PANE_ID -> resolves via `herdr pane current` and fires once via `agent prompt`
	let now = T0 + 1000;
	const calls: string[][] = [];
	const wake = startPaneLimitWake({
		cfg: sb.cfg,
		env: { ...sb.mainEnv, HERDR_ENV: "1", HERDR_PANE_ID: undefined },
		pollMs: 60_000,
		nowMs: () => now,
		exec: (args) => {
			calls.push(args);
			if (args[0] === "pane" && args[1] === "current") {
				return { code: 0, stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p9" } } }) };
			}
			return { code: 0, stdout: "{}" };
		},
	});
	wake.tick();
	expect(calls).toEqual([["pane", "current"]]);

	now = T0 + WINDOW_MS - 1;
	wake.tick();
	expect(calls).toEqual([["pane", "current"]]);

	now = T0 + WINDOW_MS;
	wake.tick();
	expect(calls).toEqual([["pane", "current"], ["agent", "prompt", "w1:p9", LIMIT_WAKE_TEXT]]);

	// Repeat ticks never double-fire
	wake.tick();
	expect(calls).toHaveLength(2);
	wake.stop();

	// 3. Fallback to `pane send-text` + `pane send-keys Enter` when `agent prompt` fails
	const fbCalls: string[][] = [];
	now = T0 + 1000;
	writeWindow({ used: [], windowStart: 0, mainCalls: 50, mainCallsStart: S }, sb.cfg.paths);
	const fbWake = startPaneLimitWake({
		cfg: sb.cfg,
		env: { ...sb.mainEnv, HERDR_ENV: "1", HERDR_PANE_ID: "w2:p3" },
		pollMs: 60_000,
		nowMs: () => now,
		exec: (args) => {
			fbCalls.push(args);
			return { code: args[0] === "agent" ? 1 : 0, stdout: "" };
		},
	});
	fbWake.tick();
	now = T0 + WINDOW_MS;
	fbWake.tick();
	fbWake.stop();
	expect(fbCalls).toEqual([
		["agent", "prompt", "w2:p3", LIMIT_WAKE_TEXT],
		["pane", "send-text", "w2:p3", LIMIT_WAKE_TEXT],
		["pane", "send-keys", "w2:p3", "Enter"],
	]);

	// 4. Early reset via UserPromptSubmit cancels armed wake even if next tick happens at/after reset
	const cancelCalls: string[][] = [];
	now = T0 + 1000;
	writeWindow({ used: [], windowStart: 0, mainCalls: 50, mainCallsStart: S }, sb.cfg.paths);
	const cancelWake = startPaneLimitWake({
		cfg: sb.cfg,
		env: { ...sb.mainEnv, HERDR_ENV: "1", HERDR_PANE_ID: "w2:p4" },
		pollMs: 60_000,
		nowMs: () => now,
		exec: (args) => {
			cancelCalls.push(args);
			return { code: 0, stdout: "" };
		},
	});
	cancelWake.tick();
	agyAdapter.handleHook?.("user-prompt", JSON.stringify({ prompt: "continue" }), sb.cfg, sb.mainEnv);
	expect(readWindow(sb.cfg.paths).mainCalls).toBe(0);
	now = T0 + WINDOW_MS;
	cancelWake.tick();
	cancelWake.stop();
	expect(cancelCalls).toEqual([]);
});

test("user-prompt chat unlock/lock works in agy and claude, and Stop ignores plans waiting on a WAITING plan", () => {
	const sb = createHookSandbox("chat-unlock-waits-on");
	sb.cfg.guards.chat_unlock = true;
	const protectedCall = JSON.stringify({
		conversationId: "conv-unlock",
		workspacePaths: [sb.repoDir],
		toolCall: { name: "write_file", args: { Path: sb.indexFile, Content: "x" } },
	});

	// Initially locked: protected INDEX.md write is denied
	const locked = JSON.parse(agyAdapter.handleHook?.("pre-tool", protectedCall, sb.cfg, sb.mainEnv)?.stdout ?? "{}") as {
		decision: string;
	};
	expect(locked.decision).toBe("deny");

	// Typing `unlock 30` in agy PreInvocation unlocks guards and allows the protected edit
	const unlockRes = agyAdapter.handleHook?.(
		"user-prompt",
		JSON.stringify({ lastUserInput: "unlock 30", conversationId: "conv-unlock" }),
		sb.cfg,
		sb.mainEnv,
	);
	expect(unlockRes?.stdout).toContain("Owner unlocked the guards in chat for 30 min");
	const unlocked = JSON.parse(agyAdapter.handleHook?.("pre-tool", protectedCall, sb.cfg, sb.mainEnv)?.stdout ?? "{}") as {
		decision: string;
	};
	expect(unlocked.decision).toBe("allow");

	// Typing `lock` in claude UserPromptSubmit locks guards again
	const lockRes = claudeAdapter.handleHook?.("user-prompt", JSON.stringify({ prompt: "lock" }), sb.cfg, sb.mainEnv);
	expect(lockRes?.stdout).toContain("Owner locked the guards again in chat.");
	const relocked = JSON.parse(agyAdapter.handleHook?.("pre-tool", protectedCall, sb.cfg, sb.mainEnv)?.stdout ?? "{}") as {
		decision: string;
	};
	expect(relocked.decision).toBe("deny");

	// Stop allows exit when plan A is WAITING on owner and plan B has `Waits on: <plan A>`
	const planA = sb.planFile;
	const planB = join(sb.repoDir, "docs/plans/20261129_hook_waiter.md");
	writeFileSync(planA, `${readFileSync(planA, "utf8")}\nWAITING on owner: confirm deploy\n`);
	writeFileSync(
		planB,
		`# Waiter Plan\n\nWorktree: -\nBranch: feat/waiter\nWaits on: ${planA}\n\n## Goal\n- Wait on A.\n\n## Forbidden\n- Never skip.\n\n## Blockers\n- no-push\n\n## Phases\n- [ ] P1 go — verify: \`true\`\n\n## Done check\n\`true\`\n\n## Progress\nStatus: open\n`,
	);
	writeFileSync(sb.indexFile, `${planA}\n${planB}\n`);
	const stopAllowed = agyAdapter.handleHook?.("stop", "{}", sb.cfg, sb.mainEnv);
	expect(JSON.parse(stopAllowed?.stdout ?? "{}")).toEqual({});
});
