// End-to-end tests for cross-harness spawning via `neurastream spawn`, `herdr` runner shim,
// `omp` NEURASTREAM_ROLE=sub activation, `agy` adapter hook installation, and `MultiRunSource`.
// Every command runs in a sandbox HOME=/tmp/neurastream-home-herdr-e2e-* with fake binaries on PATH.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { allAdapters, getAdapter } from "../src/adapters/index.ts";
import { MultiRunSource } from "../src/core/adapter.ts";
import { loadConfig, type Config } from "../src/core/config.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src/cli/main.ts");
// The sandbox is reached through a symlink, as macOS reaches /tmp through /private/tmp: a helper's
// cwd then comes back resolved while the plan's paths keep the link, and its blockers must still fire.
const TMP_REAL = mkdtempSync("/tmp/neurastream-home-herdr-e2e-");
const TMP = `${TMP_REAL}-link`;
symlinkSync(TMP_REAL, TMP);

const savedQueueEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
for (const k of Object.keys(savedQueueEnv)) delete process.env[k];

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, savedQueueEnv);
	rmSync(TMP, { force: true });
	rmSync(TMP_REAL, { recursive: true, force: true });
});

const PLAN_BODY = `# E2E Cross-Harness Plan

Worktree: -
Branch: feat/e2e

## Goal
- Verify omp Main -> neurastream spawn -> herdr -> agy/omp helpers.

## Forbidden
- Never skip tests.

## Blockers
- deny-command test\\.skip
- deny-path secret/**
- no-push

## Phases
- [ ] P1 implement cross-harness runner — verify: \`bun test\`

## Done check
\`bun test\`

## Code read by Main
- src/a.ts

## Progress
Status: open

- 2026-11-29 00:00 Main: started.
`;

interface SandboxEnv {
	home: string;
	binDir: string;
	repoDir: string;
	planFile: string;
	callsLog: string;
	env: NodeJS.ProcessEnv;
	cfg: Config;
}

function createSandbox(name: string, opts: { herdrScript?: string; harness?: string } = {}): SandboxEnv {
	const root = join(TMP, name);
	const home = join(root, "home");
	const binDir = join(root, "bin");
	const repoDir = join(root, "repo");
	const agentDir = join(home, ".config/neurastream");
	const stateDir = join(home, ".local/state/queue");
	const indexFile = join(agentDir, "INDEX.md");
	const subagentsFile = join(agentDir, "notes/subagents.md");
	const planFile = join(repoDir, "docs/plans/20261129_e2e.md");
	const callsLog = join(root, "herdr-calls.jsonl");
	const paneStateFile = join(root, "herdr-pane-env.json");

	for (const d of [
		binDir,
		join(repoDir, "docs/plans"),
		join(repoDir, "src"),
		join(repoDir, "secret"),
		join(agentDir, "blockers"),
		join(agentDir, "notes"),
		stateDir,
	]) {
		mkdirSync(d, { recursive: true });
	}
	writeFileSync(join(repoDir, "AGENTS.md"), "# E2E Repo Rules\n\n- Always verify cleanly.\n");
	writeFileSync(join(repoDir, "src/a.ts"), "export const a = 1;\n");
	writeFileSync(planFile, PLAN_BODY);
	writeFileSync(indexFile, `${planFile}\n`);
	writeFileSync(subagentsFile, "## Allowed\n\n- `coder-gemini`\n- `omp-coder`\n- `reviewer-claude`\n- `coder-codex`\n");
	writeFileSync(join(agentDir, "CANCELLED.md"), "");
	writeFileSync(callsLog, "");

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
		`harness: ${opts.harness ?? "omp"}
spawn:
  default_runner: herdr
  direction: right
  start_timeout_ms: 30000
  timeout_ms: 600000
  profiles:
    coder-gemini:
      harness: agy
      runner: herdr
    omp-coder:
      harness: omp
      runner: herdr
    reviewer-claude:
      harness: claude
      runner: herdr
      model: claude-sonnet-4-6
      args: ["--permission-mode", "bypassPermissions"]
    coder-codex:
      harness: codex
      runner: herdr
      model: gpt-5.4
      args: ["--full-auto"]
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
review:
  agents: []
  plan: false
`,
	);
	spawnSync("git", ["init", "-q"], { cwd: repoDir });

	const defaultHerdr = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + "\\n");

function flag(name) {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
}

if (args[0] === "pane" && args[1] === "split") {
	const envs = {};
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--env" && args[i + 1]) {
			const eq = args[i + 1].indexOf("=");
			envs[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
		}
	}
	writeFileSync(${JSON.stringify(paneStateFile)}, JSON.stringify({ cwd: flag("--cwd"), env: envs }));
	console.log(JSON.stringify({ id: "1", result: { type: "pane_info", pane: { pane_id: "w1:p101" } } }));
	process.exit(0);
}
if (args[0] === "agent" && args[1] === "start") {
	console.log(JSON.stringify({ id: "2", result: { type: "agent_started", agent: { name: args[2], pane_id: flag("--pane"), agent_status: "idle" }, argv: [] } }));
	process.exit(0);
}
if (args[0] === "agent" && args[1] === "prompt") {
	console.log(JSON.stringify({ id: "3", result: { type: "wait_matched", event: { event: "pane_agent_status_changed", data: { agent_status: "idle" } } } }));
	process.exit(0);
}
if (args[0] === "agent" && args[1] === "read") {
	console.log(JSON.stringify({ id: "4", result: { type: "pane_read", read: { pane_id: "w1:p101", source: "recent_unwrapped", format: "text", text: "agy helper finished P1\\n" } } }));
	process.exit(0);
}
if (args[0] === "agent" && args[1] === "list") {
	console.log(JSON.stringify({ id: "5", result: { type: "agent_list", agents: [{ name: "coder-gemini", agent: "agy", pane_id: "w1:p101", agent_status: "working", cwd: ${JSON.stringify(repoDir)} }] } }));
	process.exit(0);
}
if (args[0] === "pane" && args[1] === "close") {
	console.log("{}");
	process.exit(0);
}
console.error("unexpected herdr args: " + JSON.stringify(args));
process.exit(1);
`;
	const herdrBin = join(binDir, "herdr");
	writeFileSync(herdrBin, opts.herdrScript ?? defaultHerdr);
	chmodSync(herdrBin, 0o755);

	const agyBin = join(binDir, "agy");
	writeFileSync(agyBin, "#!/bin/sh\necho fake-agy\n");
	chmodSync(agyBin, 0o755);

	const claudeBin = join(binDir, "claude");
	writeFileSync(claudeBin, "#!/bin/sh\necho fake-claude\n");
	chmodSync(claudeBin, 0o755);

	const codexBin = join(binDir, "codex");
	writeFileSync(codexBin, "#!/bin/sh\necho fake-codex\n");
	chmodSync(codexBin, 0o755);

	const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("QUEUE_")));
	const env: NodeJS.ProcessEnv = {
		...baseEnv,
		HOME: home,
		PATH: `${binDir}:${process.env.PATH ?? ""}`,
		HERDR_ENV: "1",
		NEURASTREAM_MAIN_LAUNCHER: "1",
	};
	const cfg = loadConfig({ file: cfgFile, home, env: {} });
	return { home, binDir, repoDir, planFile, callsLog, env, cfg };
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
	return spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });
}

test("E2E flow 1: omp Main spawns agy helper via herdr, blocks invalid spawns, and cleans up pane", () => {
	const sb = createSandbox("flow1");

	// 1. Spawn gate blocks unallowed agent before touching herdr
	const blockedAgent = runCli(
		["spawn", "--agent", "unallowed-agent", "--plan", sb.planFile, "--cwd", sb.repoDir, "--brief", "Do P1"],
		sb.env,
	);
	expect(blockedAgent.status).toBe(2);
	expect(blockedAgent.stderr).toContain('not in "## Allowed"');
	expect(readFileSync(sb.callsLog, "utf8")).toBe("");

	// 2. Spawn gate blocks missing plan before touching herdr
	const missingPlan = runCli(
		["spawn", "--agent", "coder-gemini", "--cwd", sb.repoDir, "--brief", "do random work"],
		sb.env,
	);
	expect(missingPlan.status).toBe(2);
	expect(missingPlan.stderr).toContain("an implementer needs an open plan");
	expect(readFileSync(sb.callsLog, "utf8")).toBe("");

	// 3. Valid spawn invokes full herdr lifecycle and returns agy output
	const ok = runCli(
		[
			"spawn",
			"--agent",
			"coder-gemini",
			"--plan",
			sb.planFile,
			"--cwd",
			sb.repoDir,
			"--brief",
			"Implement P1 cleanly",
			"--json",
		],
		sb.env,
	);
	expect(ok.status).toBe(0);
	const res = JSON.parse(ok.stdout) as {
		ok: boolean;
		agent: string;
		harness: string;
		runner: string;
		paneId: string;
		output: string;
	};
	expect(res).toMatchObject({
		ok: true,
		agent: "coder-gemini",
		harness: "agy",
		runner: "herdr",
		paneId: "w1:p101",
		output: "agy helper finished P1\n",
	});

	const herdrCalls = readFileSync(sb.callsLog, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as string[]);
	expect(herdrCalls).toEqual([
		[
			"pane",
			"split",
			"--current",
			"--direction",
			"right",
			"--cwd",
			sb.repoDir,
			"--env",
			"NEURASTREAM_AGENT_ID=coder-gemini",
			"--env",
			expect.stringMatching(/^NEURASTREAM_LAUNCH_START=\d+(\.\d+)?$/),
			"--env",
			`NEURASTREAM_PLAN=${sb.planFile}`,
			"--env",
			"NEURASTREAM_ROLE=sub",
			"--no-focus",
		],
		["agent", "start", "coder-gemini", "--kind", "agy", "--pane", "w1:p101", "--timeout", "30000", "--", "--dangerously-skip-permissions"],
		[
			"agent",
			"prompt",
			"coder-gemini",
			`Plan: ${sb.planFile}\n\nImplement P1 cleanly`,
			"--wait",
			"--timeout",
			"600000",
		],
		["agent", "wait", "coder-gemini", "--until", "working", "--timeout", "2000"],
		["agent", "read", "coder-gemini", "--source", "recent-unwrapped", "--format", "text"],
		["agent", "read", "w1:p101", "--source", "visible", "--format", "text"],
		["pane", "close", "w1:p101"],
	]);

	// 4. Management subcommands work through CLI
	const listRes = runCli(["spawn", "list", "--json"], sb.env);
	expect(listRes.status).toBe(0);
	expect(JSON.parse(listRes.stdout)).toEqual([
		{ name: "coder-gemini", kind: "agy", paneId: "w1:p101", state: "working", cwd: sb.repoDir },
	]);
});

test("E2E flow 2: omp Main spawns omp-coder via herdr -> ompExtension activates as sub and blocks forbidden tools", () => {
	const root = join(TMP, "flow2");
	const callsLog = join(root, "herdr-calls.jsonl");
	const stateFile = join(root, "pane-state.json");
	const subOutputFile = join(root, "sub-probe-out.json");
	const ompAdapterPath = join(REPO, "src/adapters/omp/index.ts");

	// Custom fake herdr shim: on `agent prompt` for `--kind omp`, runs a child bun process
	// with the split pane's --env vars and executes ompExtension against forbidden tool calls.
	const ompHerdrShim = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + "\\n");

function flag(name) {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
}

if (args[0] === "pane" && args[1] === "split") {
	const envs = {};
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--env" && args[i + 1]) {
			const eq = args[i + 1].indexOf("=");
			envs[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
		}
	}
	writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ cwd: flag("--cwd"), env: envs }));
	console.log(JSON.stringify({ id: "1", result: { type: "pane_info", pane: { pane_id: "w2:p202" } } }));
	process.exit(0);
}
if (args[0] === "agent" && args[1] === "start") {
	const prev = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
	writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ ...prev, kind: flag("--kind"), name: args[2] }));
	console.log(JSON.stringify({ id: "2", result: { type: "agent_started", agent: { name: args[2], pane_id: flag("--pane"), agent_status: "idle" }, argv: [] } }));
	process.exit(0);
}
if (args[0] === "agent" && args[1] === "prompt") {
	const pane = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
	const probe = \`
		const m = await import(${JSON.stringify(ompAdapterPath)});
		const handlers = new Map();
		const appended = [];
		const host = {
			on(ev, cb) { handlers.set(ev, [...(handlers.get(ev) ?? []), cb]); },
			registerCommand() {},
			sendUserMessage() {},
			sendMessage() {},
			appendEntry(customType, data) { appended.push([customType, data]); },
		};
		m.default(host);
		const ctx = { cwd: process.cwd() };
		for (const cb of handlers.get("session_start") ?? []) await cb({}, ctx);
		const startOut = [];
		for (const cb of handlers.get("before_agent_start") ?? []) startOut.push(await cb({ prompt: process.argv[1] }, ctx));
		const blockedPush = [];
		for (const cb of handlers.get("tool_call") ?? []) blockedPush.push(await cb({ toolName: "bash", input: { command: "git push" }, toolCallId: "c1" }, ctx));
		const blockedPath = [];
		for (const cb of handlers.get("tool_call") ?? []) blockedPath.push(await cb({ toolName: "write", input: { path: "secret/token.txt", content: "x" }, toolCallId: "c2" }, ctx));
		console.log(JSON.stringify({ role: process.env.NEURASTREAM_ROLE, startOut, blockedPush, blockedPath, appended }));
	\`;
	const r = spawnSync(process.execPath, ["-e", probe, args[3]], {
		cwd: pane.cwd,
		env: { ...process.env, ...pane.env },
		encoding: "utf8",
	});
	if (r.status !== 0) {
		console.error(r.stderr || r.stdout);
		process.exit(1);
	}
	writeFileSync(${JSON.stringify(subOutputFile)}, r.stdout.trim());
	console.log(JSON.stringify({ id: "3", result: { type: "wait_matched", event: { event: "pane_agent_status_changed", data: { agent_status: "idle" } } } }));
	process.exit(0);
}
if (args[0] === "agent" && args[1] === "read") {
	const text = readFileSync(${JSON.stringify(subOutputFile)}, "utf8");
	console.log(JSON.stringify({ id: "4", result: { type: "pane_read", read: { pane_id: "w2:p202", source: "recent_unwrapped", format: "text", text } } }));
	process.exit(0);
}
if (args[0] === "pane" && args[1] === "close") {
	console.log("{}");
	process.exit(0);
}
process.exit(1);
`;
	const sb = createSandbox("flow2", { herdrScript: ompHerdrShim });
	const res = runCli(
		[
			"spawn",
			"--agent",
			"omp-coder",
			"--name",
			"nsflowtwo",
			"--plan",
			sb.planFile,
			"--cwd",
			sb.repoDir,
			"--brief",
			"Run P1 inside omp helper",
			"--json",
		],
		sb.env,
	);
	expect(res.status).toBe(0);
	const outer = JSON.parse(res.stdout) as { ok: boolean; harness: string; paneId: string; output: string };
	expect(outer.ok).toBe(true);
	expect(outer.harness).toBe("omp");
	expect(outer.paneId).toBe("w2:p202");

	const inner = JSON.parse(outer.output) as {
		role: string;
		startOut: { message?: { customType: string; content: string } }[];
		blockedPush: { block?: boolean; reason?: string }[];
		blockedPath: { block?: boolean; reason?: string }[];
		appended: [string, { id: string; launchStart?: number; plan?: string }][];
	};
	expect(inner.role).toBe("sub");
	expect(inner.appended).toEqual([["neurastream.agent", { id: "nsflowtwo", launchStart: expect.any(Number), plan: sb.planFile }]]);
	expect(inner.startOut[0]?.message?.customType).toBe("main-guard.rules");
	expect(inner.startOut[0]?.message?.content).toContain("# E2E Repo Rules");
	expect(inner.blockedPush[0]?.block).toBe(true);
	expect(inner.blockedPush[0]?.reason).toContain("blocked by plan");
	expect(inner.blockedPath[0]?.block).toBe(true);
	expect(inner.blockedPath[0]?.reason).toContain("blocked by plan");
	// Confirm Main's session.lock was NOT created by the subagent omp process.
	expect(existsSync(join(sb.home, ".local/state/queue/mains/main/session.lock"))).toBe(false);
});

test("E2E flow 3: neurastream adapter install agy, doctor, and MultiRunSource merging omp + agy transcripts", () => {
	const sb = createSandbox("flow3", { harness: "agy" });
	expect(allAdapters().map((a) => a.name).sort()).toEqual(["agy", "claude", "codex", "omp", "opencode"]);

	// Pre-populate hooks.json with existing top-level groups ("herdr", "hooks") + custom key to prove safe merge
	const hooksPath = join(sb.home, ".gemini/config/hooks.json");
	mkdirSync(join(sb.home, ".gemini/config"), { recursive: true });
	writeFileSync(
		hooksPath,
		JSON.stringify(
			{
				customFlag: true,
				herdr: {
					PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "herdr hook post-tool" }] }],
				},
				hooks: {
					PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo custom" }] }],
				},
			},
			null,
			2,
		),
	);

	// 1. Install agy hooks via real CLI (twice for idempotency)
	const install1 = runCli(["adapter", "install", "agy"], sb.env);
	expect(install1.status).toBe(0);
	expect(install1.stdout).toContain("wired SessionStart + UserPromptSubmit + PreToolUse + PostToolUse + Stop hooks");

	const install2 = runCli(["adapter", "install", "agy"], sb.env);
	expect(install2.status).toBe(0);
	expect(install2.stdout).toContain("already wired");

	const hooksDoc = JSON.parse(readFileSync(hooksPath, "utf8")) as {
		customFlag: boolean;
		herdr: { PostToolUse: { matcher: string; hooks: { type: string; command: string }[] }[] };
		hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[] };
		neurastream: {
			SessionStart: { type: string; command: string }[];
			PreInvocation: { type: string; command: string }[];
			PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[];
			PostToolUse: { matcher: string; hooks: { type: string; command: string }[] }[];
			Stop: { type: string; command: string }[];
		};
	};
	expect(hooksDoc.customFlag).toBe(true);
	expect(hooksDoc.herdr).toEqual({
		PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "herdr hook post-tool" }] }],
	});
	expect(hooksDoc.hooks).toEqual({
		PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo custom" }] }],
	});
	expect(hooksDoc.neurastream).toEqual({
		SessionStart: [{ type: "command", command: "neurastream adapter hook agy session-start" }],
		PreInvocation: [{ type: "command", command: "neurastream adapter hook agy user-prompt" }],
		PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "neurastream adapter hook agy pre-tool" }] }],
		PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "neurastream adapter hook agy post-tool" }] }],
		Stop: [{ type: "command", command: "neurastream adapter hook agy stop" }],
	});

	// 2. Doctor verifies agy binary + hook wiring
	const docRes = runCli(["doctor"], sb.env);
	expect(docRes.status).toBe(0);
	expect(docRes.stdout).toContain("neurastream doctor (agy): ok");
	expect(docRes.stdout).toContain("SessionStart hook wired");
	expect(docRes.stdout).toContain("UserPromptSubmit hook wired");
	expect(docRes.stdout).toContain("PreToolUse hook wired");
	expect(docRes.stdout).toContain("Stop hook wired");

	// 3. Create fixture omp session + agy transcript.jsonl and merge via MultiRunSource
	const ompSubDir = join(sb.home, ".omp/agent/sessions/proj/2026-11-29T00-00-00Z_abc");
	mkdirSync(ompSubDir, { recursive: true });
	const ompFile = join(ompSubDir, "omp-worker-1.jsonl");
	writeFileSync(
		ompFile,
		[
			JSON.stringify({ type: "session", timestamp: "2026-11-28T10:00:00.000Z" }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-11-28T10:01:00.000Z",
				message: {
					role: "assistant",
					provider: "zai",
					model: "glm-5",
					content: [{ type: "text", text: "omp done" }],
					usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { total: 0.01 } },
				},
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2026-11-28T10:01:05.000Z",
				message: { role: "toolResult", toolName: "yield", isError: false, content: [{ type: "text", text: "ok" }] },
			}),
		].join("\n") + "\n",
	);
	const ompMtime = Date.parse("2026-11-28T10:01:05.000Z") / 1000;
	utimesSync(ompFile, ompMtime, ompMtime);

	const agyConvDir = join(sb.home, ".gemini/antigravity/brain/conv-agy-1/.system_generated/logs");
	mkdirSync(agyConvDir, { recursive: true });
	writeFileSync(
		join(agyConvDir, "transcript.jsonl"),
		[
			JSON.stringify({
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-11-28T10:02:00.000Z",
				content: "Implement P1",
			}),
			JSON.stringify({
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-11-28T10:03:00.000Z",
				provider: "google-antigravity",
				model: "gemini-2.5-pro",
				content: "Editing src/a.ts",
				tool_calls: [{ id: "tc-1", name: "edit", arguments: { path: "src/a.ts" } }],
				usage: { input: 200, output: 50, cacheRead: 100, cacheWrite: 0, totalTokens: 350, cost: 0.03 },
			}),
		].join("\n") + "\n",
	);

	const omp = getAdapter({ harness: "omp" });
	const agy = getAdapter({ harness: "agy" });
	const multi = new MultiRunSource([omp.runSource(sb.cfg), agy.runSource(sb.cfg)]);
	const merged = multi.listRuns(0);
	expect(merged.map((r) => [r.id, r.model, r.calls, r.status])).toEqual([
		["conv-agy-1", "google-antigravity/gemini-2.5-pro", 1, "done"],
		["omp-worker-1", "zai/glm-5", 1, "done"],
	]);

	// 4. agy TraceSource parses toolCall and assistantText from transcript.jsonl
	const traces = agy.scoreTraces(sb.cfg).events("conv-agy-1");
	expect(traces.map((e) => [e.kind, e.tool])).toEqual([
		["assistantText", undefined],
		["toolCall", "edit"],
	]);

	// 5. Real Antigravity top-level token fields (input_tokens, cache_read_tokens, output_tokens)
	const agyTopDir = join(sb.home, ".gemini/antigravity/brain/conv-agy-top/.system_generated/logs");
	mkdirSync(agyTopDir, { recursive: true });
	writeFileSync(
		join(agyTopDir, "transcript.jsonl"),
		[
			JSON.stringify({
				step_index: 0,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-11-28T11:00:00.000Z",
				content: "Run real agy schema",
			}),
			JSON.stringify({
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-11-28T11:01:00.000Z",
				provider: "google-antigravity",
				model: "gemini-2.5-pro",
				content: "Working on it",
				input_tokens: 400,
				cache_read_tokens: 100,
				output_tokens: 50,
			}),
		].join("\n") + "\n",
	);
	const topRun = agy
		.runSource(sb.cfg)
		.listRuns(0)
		.find((r) => r.id === "conv-agy-top");
	expect(topRun).toBeDefined();
	expect(topRun).toMatchObject({
		id: "conv-agy-top",
		calls: 1,
		tokens: 550,
		cacheRead: 100,
		inputTokens: 500,
		prefillTokens: 500,
	});
});

test("E2E flow 4: omp Main spawns claude and codex helpers via herdr with model launch specs", () => {
	const sb = createSandbox("flow4");

	const claudeRes = runCli(
		[
			"spawn",
			"--agent",
			"reviewer-claude",
			"--plan",
			sb.planFile,
			"--cwd",
			sb.repoDir,
			"--brief",
			"Review P1 changes",
			"--json",
		],
		sb.env,
	);
	expect(claudeRes.status).toBe(0);
	expect(JSON.parse(claudeRes.stdout)).toMatchObject({
		ok: true,
		agent: "reviewer-claude",
		harness: "claude",
		runner: "herdr",
		paneId: "w1:p101",
	});

	// Record progress from the first helper before spawning the next helper on the same plan
	writeFileSync(sb.planFile, `${readFileSync(sb.planFile, "utf8")}- 2026-11-29 00:01 Main: reviewer-claude completed.\n`);

	const codexRes = runCli(
		[
			"spawn",
			"--agent",
			"coder-codex",
			"--plan",
			sb.planFile,
			"--cwd",
			sb.repoDir,
			"--brief",
			"Implement P1 in codex",
			"--json",
		],
		sb.env,
	);
	expect(codexRes.status).toBe(0);
	expect(JSON.parse(codexRes.stdout)).toMatchObject({
		ok: true,
		agent: "coder-codex",
		harness: "codex",
		runner: "herdr",
		paneId: "w1:p101",
	});

	const herdrCalls = readFileSync(sb.callsLog, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as string[]);
	const startCalls = herdrCalls.filter((c) => c[0] === "agent" && c[1] === "start");
	expect(startCalls).toEqual([
		[
			"agent",
			"start",
			"reviewer-claude",
			"--kind",
			"claude",
			"--pane",
			"w1:p101",
			"--timeout",
			"30000",
			"--",
			"--model",
			"claude-sonnet-4-6",
			"--dangerously-skip-permissions",
			"--permission-mode",
			"bypassPermissions",
		],
		[
			"agent",
			"start",
			"coder-codex",
			"--kind",
			"codex",
			"--pane",
			"w1:p101",
			"--timeout",
			"30000",
			"--",
			"--model",
			"gpt-5.4",
			"-a",
			"never",
			"--dangerously-bypass-hook-trust",
			"--full-auto",
		],
	]);

	// Claude spawn inside work_roots pre-trusted the workspace in sandbox ~/.claude.json
	const claudeTrust = JSON.parse(readFileSync(join(sb.home, ".claude.json"), "utf8")) as {
		projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
	};
	expect(claudeTrust.projects?.[sb.repoDir]?.hasTrustDialogAccepted).toBe(true);
});

test("E2E flow 5: adapter install claude|codex, doctor, and 4-adapter MultiRunSource merge", () => {
	const claudeSb = createSandbox("flow5-claude", { harness: "claude" });
	const cInstall = runCli(["adapter", "install", "claude"], claudeSb.env);
	expect(cInstall.status).toBe(0);
	expect(cInstall.stdout).toContain("wired SessionStart + UserPromptSubmit + PreToolUse + PostToolUse + Stop hooks");
	const cInstall2 = runCli(["adapter", "install", "claude"], claudeSb.env);
	expect(cInstall2.status).toBe(0);
	expect(cInstall2.stdout).toContain("already wired");
	const cDoc = runCli(["doctor"], claudeSb.env);
	expect(cDoc.status).toBe(0);
	expect(cDoc.stdout).toContain("neurastream doctor (claude): ok");
	expect(cDoc.stdout).toContain("SessionStart hook wired");
	expect(cDoc.stdout).toContain("UserPromptSubmit hook wired");

	const codexSb = createSandbox("flow5-codex", { harness: "codex" });
	const xInstall = runCli(["adapter", "install", "codex"], codexSb.env);
	expect(xInstall.status).toBe(0);
	expect(xInstall.stdout).toContain("wired SessionStart + UserPromptSubmit + PreToolUse + PostToolUse + Stop hooks");
	const xInstall2 = runCli(["adapter", "install", "codex"], codexSb.env);
	expect(xInstall2.status).toBe(0);
	expect(xInstall2.stdout).toContain("already wired");
	const xDoc = runCli(["doctor"], codexSb.env);
	expect(xDoc.status).toBe(0);
	expect(xDoc.stdout).toContain("neurastream doctor (codex): ok");
	expect(xDoc.stdout).toContain("SessionStart hook wired");
	expect(xDoc.stdout).toContain("UserPromptSubmit hook wired");

	// Seed session fixtures for all 4 adapters in one sandbox HOME and merge via MultiRunSource
	const sb = createSandbox("flow5-multi");
	const ompSubDir = join(sb.home, ".omp/agent/sessions/proj/2026-11-29T00-00-00Z_abc");
	mkdirSync(ompSubDir, { recursive: true });
	const ompFile = join(ompSubDir, "omp-run-1.jsonl");
	writeFileSync(
		ompFile,
		[
			JSON.stringify({ type: "session", timestamp: "2026-11-28T10:00:00.000Z" }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-11-28T10:01:00.000Z",
				message: {
					role: "assistant",
					provider: "zai",
					model: "glm-5",
					content: [{ type: "text", text: "omp done" }],
					usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { total: 0.01 } },
				},
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2026-11-28T10:01:05.000Z",
				message: { role: "toolResult", toolName: "yield", isError: false, content: [{ type: "text", text: "ok" }] },
			}),
		].join("\n") + "\n",
	);
	const ompMtime = Date.parse("2026-11-28T10:01:05.000Z") / 1000;
	utimesSync(ompFile, ompMtime, ompMtime);

	const agyDir = join(sb.home, ".gemini/antigravity/brain/agy-run-1/.system_generated/logs");
	mkdirSync(agyDir, { recursive: true });
	writeFileSync(
		join(agyDir, "transcript.jsonl"),
		JSON.stringify({
			step_index: 0,
			source: "MODEL",
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at: "2026-11-28T10:02:00.000Z",
			provider: "google-antigravity",
			model: "gemini-2.5-pro",
			content: "agy done",
			usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: 0.01 },
		}) + "\n",
	);

	const claudeDir = join(sb.home, ".claude/projects/demo");
	mkdirSync(claudeDir, { recursive: true });
	writeFileSync(
		join(claudeDir, "claude-run-1.jsonl"),
		JSON.stringify({
			type: "assistant",
			sessionId: "claude-run-1",
			timestamp: "2026-11-28T10:03:00.000Z",
			message: {
				model: "claude-sonnet-4-6",
				stop_reason: "end_turn",
				content: [{ type: "text", text: "claude done" }],
				usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		}) + "\n",
	);

	const codexDir = join(sb.home, ".codex/sessions/2026/11/28");
	mkdirSync(codexDir, { recursive: true });
	writeFileSync(
		join(codexDir, "rollout-codex-run-1.jsonl"),
		[
			JSON.stringify({
				timestamp: "2026-11-28T10:04:00.000Z",
				type: "session_meta",
				payload: { id: "codex-run-1", model_provider: "openai" },
			}),
			JSON.stringify({
				timestamp: "2026-11-28T10:04:01.000Z",
				type: "turn_context",
				payload: { model: "gpt-5.4" },
			}),
			JSON.stringify({
				timestamp: "2026-11-28T10:04:02.000Z",
				type: "event_msg",
				payload: {
					type: "token_count",
					info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120 } },
				},
			}),
			JSON.stringify({
				timestamp: "2026-11-28T10:04:03.000Z",
				type: "event_msg",
				payload: { type: "task_complete" },
			}),
		].join("\n") + "\n",
	);

	const sources = ["omp", "agy", "claude", "codex"].map((h) => getAdapter({ harness: h }).runSource(sb.cfg));
	const merged = new MultiRunSource(sources).listRuns(0);
	expect(merged.map((r) => [r.id, r.model, r.status])).toEqual([
		["codex-run-1", "openai/gpt-5.4", "done"],
		["claude-run-1", "claude-sonnet-4-6", "done"],
		["agy-run-1", "google-antigravity/gemini-2.5-pro", "done"],
		["omp-run-1", "zai/glm-5", "done"],
	]);
});

test("E2E flow 6: neurastream main --harness overrides config.yml, forwards args, and triggers SessionStart", () => {
	const sb = createSandbox("flow6-main-harness", { harness: "omp" });
	writeFileSync(join(sb.home, ".config/neurastream/MAIN.md"), "# E2E Main Overrides\n\n- Stay strict.\n");

	const launchLog = join(sb.home, "main-launches.jsonl");
	for (const bin of ["agy", "claude", "codex"]) {
		const script = `#!/bin/sh
exec ${JSON.stringify(process.execPath)} -e 'import { appendFileSync } from "node:fs"; appendFileSync(process.argv[1], JSON.stringify({ bin: process.argv[2], launcher: process.env.NEURASTREAM_MAIN_LAUNCHER, args: process.argv.slice(3) }) + "\\n");' -- ${JSON.stringify(launchLog)} ${JSON.stringify(bin)} "$@"
`;
		const binPath = join(sb.binDir, bin);
		writeFileSync(binPath, script);
		chmodSync(binPath, 0o755);
	}

	const plainEnv = { ...sb.env };
	delete plainEnv.NEURASTREAM_MAIN_LAUNCHER;

	expect(runCli(["main", "--harness", "claude", "--model", "claude-sonnet-4-6"], plainEnv).status).toBe(0);
	expect(runCli(["main", "--harness=codex", "--", "--harness", "ignored"], plainEnv).status).toBe(0);
	expect(runCli(["main", "--harness", "agy", "hello"], plainEnv).status).toBe(0);

	const launches = readFileSync(launchLog, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as { bin: string; launcher: string; args: string[] });
	expect(launches).toEqual([
		{ bin: "claude", launcher: "1", args: ["--model", "claude-sonnet-4-6"] },
		{ bin: "codex", launcher: "1", args: ["--", "--harness", "ignored"] },
		{ bin: "agy", launcher: "1", args: ["hello"] },
	]);

	// Invalid --harness returns 2 without launching
	expect(runCli(["main", "--harness"], plainEnv).status).toBe(2);
	expect(runCli(["main", "--harness", "unknown-bin"], plainEnv).status).toBe(2);

	// Launched Main environment feeds SessionStart hook with MAIN.md + queue summary
	const claudeStart = spawnSync(process.execPath, [CLI, "adapter", "hook", "claude", "session-start"], {
		env: { ...plainEnv, NEURASTREAM_MAIN_LAUNCHER: "1" },
		input: "{}",
		encoding: "utf8",
	});
	expect(claudeStart.status).toBe(0);
	const out = JSON.parse(claudeStart.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
	expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
	expect(out.hookSpecificOutput.additionalContext).toContain("# E2E Main Overrides");
	expect(out.hookSpecificOutput.additionalContext).toContain("main-guard: read");
});
