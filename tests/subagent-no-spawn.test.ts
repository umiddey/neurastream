// End-to-end verification that subagents cannot spawn nested subagents via core guards,
// `neurastream spawn` CLI, native harness hooks (`agy`, `claude`, `codex`), or `omp` `before_subagent_spawn`.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAgyHook } from "../src/adapters/agy/adapter.ts";
import { handleClaudeHook } from "../src/adapters/claude/adapter.ts";
import { handleCodexHook } from "../src/adapters/codex/adapter.ts";
import { createOmpAdapter, type ExtensionHost } from "../src/adapters/omp/index.ts";
import { subSpawnBlockReason } from "../src/adapters/shared.ts";
import { runSpawn } from "../src/cli/spawn.ts";
import type { ToolEvent } from "../src/core/adapter.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { checkTool } from "../src/core/guards.ts";
import type { AgentRunner, RunnerAgentInfo, SpawnHandle } from "../src/core/runner.ts";

const TMP = mkdtempSync(join(tmpdir(), "neurastream-home-sub-no-spawn-"));
const HOME = join(TMP, "home");
const REPO = join(TMP, "repo");
const AGENT_DIR = join(HOME, ".config/neurastream");
const STATE = join(HOME, ".local/state/queue");
const PLAN = join(REPO, "docs/plans/20261129_no_spawn.md");

const savedQueueEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
for (const k of Object.keys(savedQueueEnv)) delete process.env[k];

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, savedQueueEnv);
	rmSync(TMP, { recursive: true, force: true });
});

/**
 * Creates a clean sandbox config with an allowed worker and open plan.
 *
 * Args:
 *     bypassSpawn (string[]): Optional bypass_spawn prefixes to configure
 *
 * Returns:
 *     Config: Loaded sandbox configuration
 */
function buildSandbox(bypassSpawn: string[] = ["opencode run"]): Config {
	rmSync(HOME, { recursive: true, force: true });
	rmSync(REPO, { recursive: true, force: true });
	mkdirSync(join(REPO, "docs/plans"), { recursive: true });
	mkdirSync(join(AGENT_DIR, "notes"), { recursive: true });
	mkdirSync(STATE, { recursive: true });
	writeFileSync(
		PLAN,
		`# No Spawn Plan\n\nWorktree: -\nBranch: feat/no-spawn\n\n## Goal\n- Keep spawning Main-only.\n\n## Phases\n- [ ] P1 verify — verify: \`bun test\`\n\n## Progress\nStatus: open\n`,
	);
	writeFileSync(join(AGENT_DIR, "INDEX.md"), `${PLAN}\n`);
	writeFileSync(join(AGENT_DIR, "notes/subagents.md"), "## Allowed\n\n- `coder-gemini`\n- `omp-coder`\n");
	writeFileSync(join(AGENT_DIR, "CANCELLED.md"), "");
	writeFileSync(
		join(AGENT_DIR, "config.yml"),
		`paths:
  home: "${HOME}"
  work_roots: ["${REPO}"]
  config_dir: "${AGENT_DIR}"
  agent_dir: "${AGENT_DIR}"
  queue_index: "${join(AGENT_DIR, "INDEX.md")}"
  queue_state: "${STATE}"
  subagents: "${join(AGENT_DIR, "notes/subagents.md")}"
  cancelled: "${join(AGENT_DIR, "CANCELLED.md")}"
  guard_log: "${join(STATE, "main-guard.log")}"
  plan_guard_log: "${join(STATE, "plan-guard.log")}"
guards:
  bypass_spawn: ${JSON.stringify(bypassSpawn)}
`,
	);
	return loadConfig({ home: HOME, env: {} });
}

/**
 * Builds a subagent `ToolEvent` for `checkTool`.
 *
 * Args:
 *     tool (string): Canonical tool name
 *     input (Record<string, unknown>): Tool input fields
 *
 * Returns:
 *     ToolEvent: Subagent tool event
 */
function subToolEvent(tool: string, input: Record<string, unknown>): ToolEvent {
	return {
		tool,
		input,
		cwd: REPO,
		agent: "sub",
		agentId: "worker-1",
		calls: 0,
		paths: [],
		writes: [],
		command: typeof input.command === "string" ? input.command : "",
	};
}

test("checkTool denies subagent task, bypass_spawn, and mutating neurastream spawn while allowing list/read", () => {
	const cfg = buildSandbox(["opencode run"]);

	const taskDecision = checkTool(
		subToolEvent("task", { tasks: [{ agent: "coder-gemini", name: "nested", task: `Work ${PLAN} on P1` }] }),
		cfg,
	);
	expect(taskDecision.allow).toBe(false);
	expect(taskDecision.reason).toContain("only Main may spawn subagents");
	expect(taskDecision.reason).toContain("[rule sub.launch]");

	const bypassDecision = checkTool(subToolEvent("bash", { command: `opencode run "Work ${PLAN} on P1"` }), cfg);
	expect(bypassDecision.allow).toBe(false);
	expect(bypassDecision.reason).toContain("only Main may spawn subagents");
	expect(bypassDecision.reason).toContain("[rule sub.launch]");

	for (const cmd of [
		`neurastream spawn --agent coder-gemini --plan ${PLAN} --brief "Work P1"`,
		`sh -c "neurastream spawn --agent coder-gemini --brief hi"`,
		`bun run src/cli/main.ts spawn --agent coder-gemini --brief hi`,
		`/usr/local/bin/neurastream spawn stop pane-1`,
		`neurastream spawn stop pane-1`,
	]) {
		const d = checkTool(subToolEvent("bash", { command: cmd }), cfg);
		expect(d.allow, cmd).toBe(false);
		expect(d.reason, cmd).toContain("only Main may spawn or stop subagents");
	}

	for (const cmd of [
		"neurastream spawn list",
		"neurastream spawn list --json",
		"neurastream spawn read pane-1 --lines 20",
		"sh -c 'neurastream spawn read pane-1 --source recent'",
	]) {
		const d = checkTool(subToolEvent("bash", { command: cmd }), cfg);
		expect(d.allow, cmd).toBe(true);
	}
});

test("runSpawn refuses launch and stop when NEURASTREAM_ROLE=sub while keeping list, read, and --help usable", async () => {
	const cfg = buildSandbox();
	const runnerCalls: string[] = [];
	const fakeRunner: AgentRunner = {
		name: "herdr",
		async start(): Promise<SpawnHandle> {
			runnerCalls.push("start");
			throw new Error("runner.start must not be called for NEURASTREAM_ROLE=sub");
		},
		async send() {
			runnerCalls.push("send");
			return { state: "done" };
		},
		async wait() {
			runnerCalls.push("wait");
			return { state: "idle" as const };
		},
		async read(target): Promise<string> {
			runnerCalls.push(`read:${typeof target === "string" ? target : target.paneId}`);
			return "pane output\n";
		},
		async list(): Promise<RunnerAgentInfo[]> {
			runnerCalls.push("list");
			return [{ name: "worker-1", kind: "codex", paneId: "p1", state: "working", cwd: REPO }];
		},
		async stop(): Promise<void> {
			runnerCalls.push("stop");
			throw new Error("runner.stop must not be called for NEURASTREAM_ROLE=sub");
		},
	};

	const subEnv: NodeJS.ProcessEnv = { NEURASTREAM_ROLE: "sub" };
	const out: string[] = [];
	const err: string[] = [];
	const deps = {
		loadConfig: () => cfg,
		getRunner: () => fakeRunner,
		cwd: () => REPO,
		env: subEnv,
		out: (line: string) => out.push(line),
		err: (line: string) => err.push(line),
	};

	// Plain launch refused with exit 2
	const launchCode = await runSpawn(["--agent", "coder-gemini", "--plan", PLAN, "--brief", "Work P1"], deps);
	expect(launchCode).toBe(2);
	expect(err.at(-1)).toBe("neurastream spawn: only Main may spawn or stop subagents (NEURASTREAM_ROLE=sub)");

	// --json launch refused with exit 2 and JSON payload
	out.length = 0;
	const launchJsonCode = await runSpawn(["--agent", "coder-gemini", "--brief", "Work P1", "--json"], deps);
	expect(launchJsonCode).toBe(2);
	expect(JSON.parse(out.at(-1)!)).toEqual({
		ok: false,
		allow: false,
		reason: "neurastream spawn: only Main may spawn or stop subagents (NEURASTREAM_ROLE=sub)",
	});

	// stop refused with exit 2 (plain and --json)
	const stopCode = await runSpawn(["stop", "p1"], deps);
	expect(stopCode).toBe(2);
	out.length = 0;
	const stopJsonCode = await runSpawn(["stop", "p1", "--json"], deps);
	expect(stopJsonCode).toBe(2);
	expect(JSON.parse(out.at(-1)!)).toEqual({
		ok: false,
		allow: false,
		reason: "neurastream spawn: only Main may spawn or stop subagents (NEURASTREAM_ROLE=sub)",
	});

	// list, read, and --help stay usable
	out.length = 0;
	expect(await runSpawn(["list"], deps)).toBe(0);
	expect(out.join("\n")).toContain("worker-1\tcodex\tworking\tp1");

	out.length = 0;
	expect(await runSpawn(["read", "p1"], deps)).toBe(0);
	expect(out.at(-1)).toBe("pane output");

	out.length = 0;
	expect(await runSpawn(["--help"], deps)).toBe(0);
	expect(out.at(-1)).toContain("usage: neurastream spawn");

	expect(runnerCalls).toEqual(["list", "read:p1"]);
});

test("handleAgyHook, handleClaudeHook, and handleCodexHook deny native subagent tools for subagents with or without HERDR_ENV=1", () => {
	const cfg = buildSandbox();
	const subBase: NodeJS.ProcessEnv = { NEURASTREAM_ROLE: "sub", NEURASTREAM_AGENT_ID: "w1" };
	const subHerdr: NodeJS.ProcessEnv = { ...subBase, HERDR_ENV: "1" };

	for (const env of [subBase, subHerdr]) {
		const agy = handleAgyHook("pre-tool", JSON.stringify({ toolCall: { name: "invoke_subagent", args: {} } }), cfg, env);
		expect(agy.code).toBe(0);
		expect(JSON.parse(agy.stdout)).toEqual({ decision: "deny", reason: subSpawnBlockReason("invoke_subagent") });

		for (const toolName of ["Agent", "Task"]) {
			const claude = handleClaudeHook("pre-tool", JSON.stringify({ tool_name: toolName, tool_input: {} }), cfg, env);
			expect(claude.code).toBe(0);
			expect(JSON.parse(claude.stdout)).toEqual({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: subSpawnBlockReason(toolName),
				},
			});
		}

		const codex = handleCodexHook("pre-tool", JSON.stringify({ tool_name: "spawn_agent", tool_input: {} }), cfg, env);
		expect(codex.code).toBe(0);
		expect(JSON.parse(codex.stdout)).toEqual({ decision: "deny", reason: subSpawnBlockReason("spawn_agent") });
	}

	// Main inside HERDR_ENV=1 also gets the native-spawn block for codex `spawn_agent`
	const codexMain = handleCodexHook(
		"pre-tool",
		JSON.stringify({ tool_name: "spawn_agent", tool_input: {} }),
		cfg,
		{ NEURASTREAM_MAIN_LAUNCHER: "1", HERDR_ENV: "1" },
	);
	expect(codexMain.code).toBe(0);
	expect(JSON.parse(codexMain.stdout).decision).toBe("deny");
	expect(JSON.parse(codexMain.stdout).reason).toContain('native subagent tool "spawn_agent" is blocked');
});

test("createOmpAdapter before_subagent_spawn blocks spawns when NEURASTREAM_ROLE=sub or ctx.agent.kind=sub", () => {
	const cfg = buildSandbox();
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const host: ExtensionHost = {
		on(event, cb) {
			handlers.set(event, cb);
		},
		registerCommand() {},
		sendUserMessage() {},
		sendMessage() {},
		appendEntry() {},
	};
	createOmpAdapter(host, cfg, () => cfg);
	const spawnHandler = handlers.get("before_subagent_spawn")!;

	// Native omp subagent context (without NEURASTREAM_ROLE=sub)
	expect(spawnHandler({ agent: "omp-coder", invocationKind: "task" }, { agent: { kind: "sub", id: "w1" } })).toEqual({
		block: true,
		reason: "plan-guard: only Main may spawn subagents.",
	});

	// herdr / env subagent role (even with empty ctx)
	const prevRole = process.env.NEURASTREAM_ROLE;
	process.env.NEURASTREAM_ROLE = "sub";
	try {
		expect(spawnHandler({ agent: "omp-coder", invocationKind: "task" }, {})).toEqual({
			block: true,
			reason: "plan-guard: only Main may spawn subagents.",
		});
	} finally {
		if (prevRole === undefined) delete process.env.NEURASTREAM_ROLE;
		else process.env.NEURASTREAM_ROLE = prevRole;
	}
});
