// Unit tests for `neurastream spawn` CLI, `ompAdapter.subagentLaunchSpec`, and `omp` NEURASTREAM_ROLE=sub mode.
// All tests run in an isolated sandbox HOME with mock runners / extension hosts — never touching live HOME or herdr.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter, type HarnessAdapter } from "../src/adapters/index.ts";
import ompExtension, { createOmpAdapter, type ExtensionHost } from "../src/adapters/omp/index.ts";
import { asCtx, isMain } from "../src/adapters/omp/types.ts";
import { parseMainArgs, runMain } from "../src/cli/commands.ts";
import { helpText } from "../src/cli/dispatch.ts";
import { runSpawn } from "../src/cli/spawn.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { helperPlan, readStaffingEntries, writeWindow } from "../src/core/guards.ts";
import { readSweepPanes } from "../src/core/spawn-panes.ts";
import { nowSec, strftime } from "../src/core/clock.ts";
import { defaultRunSource } from "../src/adapters/omp/sessions.ts";
import type { AgentRunner, RunnerAgentInfo, SpawnHandle, SpawnLaunchSpec } from "../src/core/runner.ts";

const REPO = join(import.meta.dir, "..");

// These tests act as Main against fake runners; a suite started by a helper must not inherit its role.
const savedRole = process.env.NEURASTREAM_ROLE;
delete process.env.NEURASTREAM_ROLE;
afterAll(() => {
	if (savedRole !== undefined) process.env.NEURASTREAM_ROLE = savedRole;
});
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "neurastream-home-spawn-cli-")));
const HOME = join(TMP, "home");
const TOY = join(TMP, "repo");
const PLAN = join(TOY, "docs/plans/20261129_toy.md");
const AGENT_DIR = join(HOME, ".config/neurastream");
const STATE = join(HOME, ".local/state/queue");
const INDEX = join(AGENT_DIR, "INDEX.md");
const SUBAGENTS = join(AGENT_DIR, "notes/subagents.md");

const savedQueueEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
for (const k of Object.keys(savedQueueEnv)) delete process.env[k];

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, savedQueueEnv);
	rmSync(TMP, { recursive: true, force: true });
});

const PLAN_TEXT = `# Toy Spawn Plan

Worktree: -
Branch: feat/toy

## Goal
- Exercise spawn CLI and subagent env mode.

## Forbidden
- Never skip tests.

## Blockers
- deny-command test\\.skip
- no-push

## Phases
- [ ] P1 implement helper flow — verify: \`bun test\`

## Done check
\`bun test\`

## Code read by Main
- src/a.ts

## Progress
Status: open

- 2026-11-29 00:00 Main: started.
`;

function setupSandbox(extraYaml = ""): Config {
	rmSync(HOME, { recursive: true, force: true });
	rmSync(TOY, { recursive: true, force: true });
	mkdirSync(join(TOY, "docs/plans"), { recursive: true });
	mkdirSync(join(TOY, "src"), { recursive: true });
	mkdirSync(join(AGENT_DIR, "blockers"), { recursive: true });
	mkdirSync(join(AGENT_DIR, "notes"), { recursive: true });
	mkdirSync(STATE, { recursive: true });
	writeFileSync(join(STATE, "incidents-daily.json"), `${JSON.stringify({ date: strftime(nowSec(), "%Y-%m-%d") })}\n`);
	writeFileSync(join(STATE, "incident-scan.json"), `${JSON.stringify({ lastScan: nowSec() + 86400, mainTs: 0 })}\n`);
	writeFileSync(join(TOY, "AGENTS.md"), "# Repo Rules\n\n- Stay deterministic.\n");
	writeFileSync(join(TOY, "src/a.ts"), "export const a = 1;\n");
	writeFileSync(PLAN, PLAN_TEXT);
	writeFileSync(INDEX, `${PLAN}\n`);
	writeFileSync(SUBAGENTS, "## Allowed\n\n- `omp-coder`\n");
	writeFileSync(join(AGENT_DIR, "CANCELLED.md"), "");
	for (const b of ["deny-command", "deny-path", "deny-text", "no-push"]) {
		const text = readFileSync(join(REPO, "blockers", b), "utf8").replace(
			"../src/core/blockers.ts",
			join(REPO, "src/core/blockers.ts"),
		);
		writeFileSync(join(AGENT_DIR, "blockers", b), text);
		chmodSync(join(AGENT_DIR, "blockers", b), 0o755);
	}
	const cfgPath = join(AGENT_DIR, "config.yml");
	const defaultSpawn = /^\s*spawn:/m.test(extraYaml)
		? ""
		: `spawn:\n  profiles:\n    omp-coder:\n      harness: omp\n`;
	writeFileSync(
		cfgPath,
		`paths:
  home: "${HOME}"
  work_roots: ["${TOY}"]
  config_dir: "${AGENT_DIR}"
  agent_dir: "${AGENT_DIR}"
  score_state: "${join(HOME, ".local/state/agent-score")}"
  queue_state: "${STATE}"
  queue_index: "${INDEX}"
  blockers: "${join(AGENT_DIR, "blockers")}"
  notes: "${join(AGENT_DIR, "notes")}"
  ranking_board: "${join(AGENT_DIR, "notes/subagent-ranking.md")}"
  subagents: "${SUBAGENTS}"
  cancelled: "${join(AGENT_DIR, "CANCELLED.md")}"
  unlock: "${join(AGENT_DIR, ".guard-unlock")}"
  guard_log: "${join(HOME, "main-guard.log")}"
  plan_guard_log: "${join(HOME, "plan-guard.log")}"
guards:
  ledger_command: "true"
review:
  agents: []
  plan: false
${defaultSpawn}${extraYaml}
`,
	);
	spawnSync("git", ["init", "-q"], { cwd: TOY });
	return loadConfig({ file: cfgPath, home: HOME, env: {} });
}

type Handler = (event: unknown, ctx: unknown) => unknown;

function recordingHost(): {
	events: Map<string, Handler[]>;
	commands: Map<string, unknown>;
	emit(event: string, payload: unknown, ctx: unknown): Promise<unknown[]>;
} & ExtensionHost {
	const events = new Map<string, Handler[]>();
	const commands = new Map<string, unknown>();
	return {
		events,
		commands,
		on(event: string, cb: Handler): void {
			events.set(event, [...(events.get(event) ?? []), cb]);
		},
		registerCommand(name: string, opts: { description?: string; handler: (args: unknown, ctx: unknown) => unknown }): void {
			commands.set(name, opts);
		},
		sendUserMessage(): void {},
		sendMessage(): void {},
		appendEntry(): void {},
		async emit(event: string, payload: unknown, ctx: unknown): Promise<unknown[]> {
			const out: unknown[] = [];
			for (const cb of events.get(event) ?? []) {
				const r = await cb(payload, ctx);
				if (r !== undefined) out.push(r);
			}
			return out;
		},
	};
}

function fakeRunner(opts: { sendState?: "idle" | "done" | "blocked"; sendError?: string; readOutput?: string; agents?: RunnerAgentInfo[]; waitStates?: ("idle" | "working" | "done" | "blocked")[]; withKeys?: boolean } = {}): {
	runner: AgentRunner;
	calls: { op: string; arg?: unknown }[];
	preLists: number;
} {
	// `calls` holds the pane lifecycle; the live-name query `runSpawn` makes before `start` is counted in `preLists`.
	const calls: { op: string; arg?: unknown }[] = [];
	let preLists = 0;
	let started = false;
	let waitIndex = 0;
	const handle: SpawnHandle = {
		runner: "herdr",
		target: "omp-coder",
		name: "omp-coder",
		paneId: "w1:p42",
		kind: "omp",
		cwd: TOY,
	};
	return {
		calls,
		get preLists() {
			return preLists;
		},
		runner: {
			name: "herdr",
			async start(spec: SpawnLaunchSpec) {
				started = true;
				calls.push({ op: "start", arg: spec });
				return { ...handle, name: spec.name, target: spec.name, kind: spec.kind, cwd: spec.cwd };
			},
			async send(target, brief, sendOpts) {
				calls.push({ op: "send", arg: { target, brief, sendOpts } });
				if (opts.sendError) throw new Error(opts.sendError);
				return opts.sendState ? { state: opts.sendState } : { state: "idle" };
			},
			async wait(target, waitOpts) {
				calls.push({ op: "wait", arg: { target, waitOpts } });
				const states = opts.waitStates ?? ["idle"];
				return { state: states[Math.min(waitIndex++, states.length - 1)]! };
			},
			...(opts.withKeys
				? {
						async sendKeys(target, keys: string) {
							calls.push({ op: "sendKeys", arg: { target, keys } });
						},
					}
				: {}),
			async read(target, readOpts) {
				calls.push({ op: "read", arg: { target, readOpts } });
				return opts.readOutput ?? "finished P1 cleanly";
			},
			async list() {
				if (started) calls.push({ op: "list" });
				else preLists++;
				return opts.agents ?? [{ name: "omp-coder", kind: "omp", paneId: "w1:p42", state: "working", cwd: TOY }];
			},
			async stop(target) {
				calls.push({ op: "stop", arg: target });
			},
		},
	};
}

for (const json of [false, true]) test(`named CLI shows overlap advice and exits zero (json=${json})`, async () => {
	const cfg = setupSandbox();
	const git = (args: string[]) => {
		const r = spawnSync("git", ["-C", TOY, ...args], { encoding: "utf8" });
		expect(r.status).toBe(0);
	};
	git(["add", "src/a.ts"]);
	git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base"]);
	git(["update-ref", "refs/remotes/origin/trunk", "HEAD"]);
	git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
	git(["checkout", "-qb", "feat/live"]);
	writeFileSync(join(TOY, "src/a.ts"), "export const a = 2;\n");
	git(["add", "src/a.ts"]);
	git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "live edit"]);
	const live = join(TOY, "docs/plans/live.md");
	writeFileSync(live, PLAN_TEXT.replace("feat/toy", "feat/live"));
	writeFileSync(INDEX, `${PLAN}\n${live}\n`);
	writeFileSync(join(STATE, "staffing.json"), JSON.stringify({ [live]: { names: ["keeper"] } }));
	const fake = fakeRunner({ agents: [{ name: "keeper", kind: "omp", paneId: "w1:p1", state: "working", cwd: TOY }], waitStates: ["working"] });
	const err: string[] = [];
	const out: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--name", "next", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1\nWrites: src/a.ts", "--no-wait", ...(json ? ["--json"] : [])], {
		loadConfig: () => cfg, getRunner: () => fake.runner, out: l => out.push(l), err: l => err.push(l),
	});
	expect(code).toBe(0);
	expect(err.join("\n")).toContain("spawn overlap (direct)");
	expect(err.join("\n")).toContain(PLAN);
	expect(err.join("\n")).toContain(live);
	expect(err.join("\n")).toContain("src/a.ts");
	if (json) expect(JSON.parse(out[0]!).ok).toBe(true);
	else expect(out.join("\n")).toContain("spawned next");
});

test("ompAdapter.subagentLaunchSpec builds omp args with optional model and env", () => {
	const adapter = getAdapter({ harness: "omp" });
	expect(
		adapter.subagentLaunchSpec?.({
			agent: "omp-coder",
			harness: "omp",
			runner: "herdr",
			model: "zai/glm-5",
			direction: "right",
			startTimeoutMs: 30000,
			timeoutMs: 600000,
			args: ["--no-skills"],
			env: { EXTRA: "1" },
		}),
	).toEqual({
		kind: "omp",
		args: ["--model", "zai/glm-5", "--no-skills"],
		env: { EXTRA: "1" },
	});
});

test("omp types: NEURASTREAM_ROLE=sub forces isMain=false and populates subagent context", () => {
	const prevRole = process.env.NEURASTREAM_ROLE;
	const prevId = process.env.NEURASTREAM_AGENT_ID;
	process.env.NEURASTREAM_ROLE = "sub";
	process.env.NEURASTREAM_AGENT_ID = "omp-coder";
	try {
		expect(isMain({})).toBe(false);
		expect(isMain({ agent: { kind: "main", id: "main" } })).toBe(false);
		expect(asCtx({ cwd: TOY })).toEqual({
			hasAgent: true,
			kind: "sub",
			id: "omp-coder",
			cwd: TOY,
		});
		expect(asCtx({ agent: { kind: "main", id: "main" }, cwd: TOY })).toEqual({
			hasAgent: true,
			kind: "sub",
			id: "omp-coder",
			cwd: TOY,
		});
	} finally {
		if (prevRole === undefined) delete process.env.NEURASTREAM_ROLE;
		else process.env.NEURASTREAM_ROLE = prevRole;
		if (prevId === undefined) delete process.env.NEURASTREAM_AGENT_ID;
		else process.env.NEURASTREAM_AGENT_ID = prevId;
	}
});

test("ompExtension activates on NEURASTREAM_ROLE=sub, enforces sub guards, and skips Main-only hooks", async () => {
	const cfg = setupSandbox();
	const adapterFile = join(REPO, "src/adapters/omp/index.ts");
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME,
		QUEUE_AGENT: AGENT_DIR,
		QUEUE_STATE: STATE,
		QUEUE_INDEX: INDEX,
		QUEUE_BLOCKERS: cfg.paths.blockers,
		QUEUE_SUBAGENTS: SUBAGENTS,
		QUEUE_CANCELLED: cfg.paths.cancelled,
		QUEUE_UNLOCK: cfg.paths.unlock,
		MAIN_GUARD_LOG: cfg.paths.guard_log,
		PLAN_GUARD_LOG: cfg.paths.plan_guard_log,
		MAIN_GUARD_LEDGER: "true",
		NEURASTREAM_ROLE: "sub",
		NEURASTREAM_AGENT_ID: "omp-coder",
		NEURASTREAM_PLAN: PLAN,
	};
	delete env.NEURASTREAM_MAIN_LAUNCHER;

	// Prove activation in a clean child process without NEURASTREAM_MAIN_LAUNCHER.
	const probeScript = `
		const m = await import(${JSON.stringify(adapterFile)});
		const handlers = new Map();
		const host = {
			on(ev, cb) { handlers.set(ev, [...(handlers.get(ev) ?? []), cb]); },
			registerCommand() {},
			sendUserMessage() {},
			sendMessage() {},
			appendEntry() {},
		};
		m.default(host);
		const ctx = { cwd: ${JSON.stringify(TOY)} };
		for (const cb of handlers.get("session_start") ?? []) await cb({}, ctx);
		const startOut = [];
		for (const cb of handlers.get("before_agent_start") ?? []) startOut.push(await cb({ prompt: "Do P1", systemPrompt: ["base"] }, ctx));
		const badCall = [];
		for (const cb of handlers.get("tool_call") ?? []) badCall.push(await cb({ toolName: "bash", input: { command: "git push origin main" }, toolCallId: "t1" }, ctx));
		const goodCall = [];
		for (const cb of handlers.get("tool_call") ?? []) goodCall.push(await cb({ toolName: "bash", input: { command: "bun test" }, toolCallId: "t2" }, ctx));
		const stopOut = [];
		for (const cb of handlers.get("session_stop") ?? []) stopOut.push(await cb({}, ctx));
		console.log(JSON.stringify({
			hookCount: handlers.size,
			startOut,
			badCall,
			goodCall,
			stopOut,
		}));
	`;
	const res = spawnSync(process.execPath, ["-e", probeScript], { env, encoding: "utf8" });
	expect(res.status).toBe(0);
	const out = JSON.parse(res.stdout.trim()) as {
		hookCount: number;
		startOut: { systemPrompt?: string[]; message?: { customType: string; content: string } }[];
		badCall: { block?: boolean; reason?: string }[];
		goodCall: unknown[];
		stopOut: unknown[];
	};
	expect(out.hookCount).toBeGreaterThanOrEqual(4);
	// Subagent gets Repo rules + burden rule, NOT Main's systemPrompt or Main's queue summary.
	expect(out.startOut[0]?.systemPrompt).toBeUndefined();
	expect(out.startOut[0]?.message?.customType).toBe("main-guard.rules");
	expect(out.startOut[0]?.message?.content).toContain("# Repo Rules");
	// Subagent tool call is blocked by plan blocker (`no-push`).
	expect(out.badCall[0]?.block).toBe(true);
	expect(out.badCall[0]?.reason).toContain("blocked by plan");
	// Benign command is allowed.
	expect(out.goodCall.filter((x) => x !== null && x !== undefined)).toEqual([]);
	// Main session_stop does not block a subagent.
	expect(out.stopOut.filter((x) => x !== null && x !== undefined)).toEqual([]);
	// Main's session.lock was never acquired by subagent session_start.
	expect(existsSync(join(STATE, "mains/main/session.lock"))).toBe(false);

	// Also ensure in-process reference imports don't go unused and recordingHost works cleanly.
	expect(typeof ompExtension).toBe("function");
	expect(recordingHost().events.size).toBe(0);
});

test("neurastream spawn: refuses unallowed agent or missing plan with exit 2 before invoking runner", async () => {
	const cfg = setupSandbox();
	const { runner, calls } = fakeRunner();
	const out: string[] = [];
	const err: string[] = [];

	const badAgent = await runSpawn(["--agent", "rogue-agent", "--plan", PLAN, "--brief", "Do P1"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: (l) => err.push(l),
	});
	expect(badAgent).toBe(2);
	expect(err.join("\n")).toContain('not in "## Allowed"');
	expect(calls).toHaveLength(0);

	err.length = 0;
	const noPlan = await runSpawn(["--agent", "omp-coder", "--brief", "just hack something", "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: (l) => err.push(l),
	});
	expect(noPlan).toBe(2);
	const blockedJson = JSON.parse(out.at(-1)!) as { ok: boolean; allow: boolean; reason: string };
	expect(blockedJson.ok).toBe(false);
	expect(blockedJson.allow).toBe(false);
	expect(blockedJson.reason).toContain("an implementer needs an open plan");
	expect(calls).toHaveLength(0);
});

test("neurastream spawn: refuses an allowed agent with no spawn profile (exit 2, no runner call)", async () => {
	const cfg = setupSandbox();
	writeFileSync(SUBAGENTS, "## Allowed\n\n- `omp-coder`\n- `unprofiled`\n");
	const { runner, calls } = fakeRunner();
	const out: string[] = [];
	const err: string[] = [];

	const code = await runSpawn(["--agent", "unprofiled", "--plan", PLAN, "--brief", "Do P1"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: (l) => err.push(l),
	});
	expect(code).toBe(2);
	expect(err.join("\n")).toContain("unprofiled");
	expect(err.join("\n")).toContain("spawn.profiles");
	expect(calls).toHaveLength(0);

	const cfgJson = setupSandbox();
	writeFileSync(SUBAGENTS, "## Allowed\n\n- `omp-coder`\n- `unprofiled`\n");
	const jsonCode = await runSpawn(["--agent", "unprofiled", "--plan", PLAN, "--brief", "Do P1", "--json"], {
		loadConfig: () => cfgJson,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: (l) => err.push(l),
	});
	expect(jsonCode).toBe(2);
	const refusedJson = JSON.parse(out.at(-1)!) as { ok: boolean; allow: boolean; reason: string };
	expect(refusedJson.ok).toBe(false);
	expect(refusedJson.allow).toBe(false);
	expect(refusedJson.reason).toContain("unprofiled");
	expect(refusedJson.reason).toContain("spawn.profiles");
	expect(calls).toHaveLength(0);
});

test("neurastream spawn: happy path runs start -> send(wait) -> read -> stop with subagent env", async () => {
	const cfg = setupSandbox(`spawn:
  profiles:
    omp-coder:
      harness: omp
      runner: herdr
      model: zai/glm-5
      direction: down
      args: ["--no-skills"]
      env:
        PROFILE_VAR: "yes"
`);
	const { runner, calls } = fakeRunner({ readOutput: "P1 complete: all tests pass" });
	const out: string[] = [];
	const err: string[] = [];
	const briefFile = join(TMP, "brief.txt");
	writeFileSync(briefFile, "Implement P1 for the toy plan.");

	const code = await runSpawn(
		["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief-file", briefFile, "--json"],
		{
			loadConfig: () => cfg,
			getRunner: () => runner,
			out: (l) => out.push(l),
			err: (l) => err.push(l),
		},
	);
	expect(code).toBe(0);
	expect(err).toEqual([]);
	expect(calls.map((c) => c.op)).toEqual(["start", "send", "wait", "read", "stop"]);

	const startSpec = calls[0]!.arg as SpawnLaunchSpec;
	expect(startSpec).toEqual({
		name: "omp-coder",
		kind: "omp",
		cwd: TOY,
		direction: "down",
		startTimeoutMs: 30000,
		args: ["--model", "zai/glm-5", "--no-skills"],
		env: {
			NEURASTREAM_LAUNCH_START: expect.any(String),
			PROFILE_VAR: "yes",
			NEURASTREAM_ROLE: "sub",
			NEURASTREAM_AGENT_ID: "omp-coder",
			NEURASTREAM_PLAN: PLAN,
		},
	});

	const payload = JSON.parse(out[0]!) as {
		ok: boolean;
		name: string;
		paneId: string;
		keptPane: boolean;
		output: string;
	};
	expect(payload).toMatchObject({
		ok: true,
		name: "omp-coder",
		paneId: "w1:p42",
		keptPane: false,
		output: "P1 complete: all tests pass",
	});
});

test("neurastream spawn: a planner name no running pane holds spawns again; a live one is refused", async () => {
	const staff = JSON.stringify({ [PLAN]: { names: ["plan-a"], at: 1, roles: { "plan-a": "planner" } } });
	const args = ["--agent", "omp-coder", "--name", "plan-a", "--plan", PLAN, "--cwd", TOY, "--brief", "Implement P1 for the toy plan.", "--no-wait"];
	let cfg = setupSandbox();
	writeFileSync(join(STATE, "staffing.json"), staff);
	const live = fakeRunner({ agents: [{ name: "plan-a", kind: "omp", paneId: "w1:p7", state: "working", cwd: TOY }] });
	const err: string[] = [];
	expect(await runSpawn(args, { loadConfig: () => cfg, getRunner: () => live.runner, out: () => {}, err: (l) => err.push(l) })).toBe(2);
	expect(err.join("\n")).toContain('"plan-a" is a live planner');
	expect(live.calls).toHaveLength(0);

	cfg = setupSandbox();
	writeFileSync(join(STATE, "staffing.json"), staff);
	const ended = fakeRunner({ agents: [] });
	expect(await runSpawn(args, { loadConfig: () => cfg, getRunner: () => ended.runner, out: () => {}, err: () => {} })).toBe(0);
	expect(ended.preLists).toBe(1);
	expect(ended.calls.map((c) => c.op)).toContain("start");
});

test("neurastream spawn: --keep-pane is refused as an unknown argument", async () => {
	const cfg = setupSandbox();
	const { runner } = fakeRunner();
	const err: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--keep-pane"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: (l) => err.push(l),
	});
	expect(code).not.toBe(0);
	expect(err.some((l) => l.includes("unknown argument: --keep-pane"))).toBe(true);
});

test("neurastream spawn: a send wait timeout keeps the still-working helper's pane and records it for the sweep", async () => {
	const cfg = setupSandbox();
	const { runner, calls } = fakeRunner({ sendError: "herdr agent prompt failed [timeout]: timed out waiting for agent status" });
	const err: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: (l) => err.push(l),
	});
	expect(code).toBe(1);
	expect(calls.map((c) => c.op)).not.toContain("stop");
	expect(readSweepPanes(cfg)).toEqual({ "w1:p42": { name: "omp-coder", ts: expect.any(Number), run: expect.any(Number) } });
	expect(err.some((l) => l.includes("still running in pane w1:p42"))).toBe(true);

	// any other send failure still closes the pane
	const other = fakeRunner({ sendError: "herdr agent prompt failed [no_agent]: gone" });
	const cfg2 = setupSandbox();
	expect(
		await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1"], {
			loadConfig: () => cfg2,
			getRunner: () => other.runner,
			out: () => {},
			err: () => {},
		}),
	).toBe(1);
	expect(other.calls.map((c) => c.op)).toContain("stop");
	expect(readSweepPanes(cfg2)).toEqual({});
});

test("neurastream spawn: waited agy helper ending its turn with tasks running hands off to sweep instead of closing", async () => {
	const cfg = setupSandbox(`spawn:\n  profiles:\n    agy-coder:\n      harness: agy\n`);
	writeFileSync(SUBAGENTS, "## Allowed\n\n- `omp-coder`\n- `agy-coder`\n");
	const bgPane = readFileSync(join(REPO, "tests/fixtures/panes/agy-bg-task.txt"), "utf8");
	const { runner, calls } = fakeRunner({ sendState: "done", readOutput: bgPane });
	const out: string[] = [];
	const err: string[] = [];
	const code = await runSpawn(["--agent", "agy-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: (l) => err.push(l),
	});
	expect(code).toBe(0);
	expect(calls.some((c) => c.op === "stop")).toBe(false);
	expect(readSweepPanes(cfg)).toEqual({ "w1:p42": { name: "agy-coder", ts: expect.any(Number), run: expect.any(Number) } });
	expect(JSON.parse(out.at(-1)!)).toMatchObject({ ok: true, status: "working", keptPane: true, paneId: "w1:p42" });
	expect(err.some((l) => l.includes("still running a background task in pane w1:p42"))).toBe(true);
});

test("neurastream spawn: --no-wait leaves pane open; blocked state exits 1", async () => {
	// --no-wait keeps pane open and skips read/stop
	const cfgAsync = setupSandbox();
	const asyncRun = fakeRunner();
	const asyncOut: string[] = [];
	const asyncCode = await runSpawn(
		["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--no-wait", "--json"],
		{
			loadConfig: () => cfgAsync,
			getRunner: () => asyncRun.runner,
			out: (l) => asyncOut.push(l),
			err: () => {},
		},
	);
	expect(asyncCode).toBe(0);
	// Two SUBMIT_WAIT_MS waits follow every --no-wait send; the mock has no sendKeys and never
	// picks up. The pane was recorded the moment it existed and the no-pickup removal takes the
	// entry back out: the end state is an empty sweep file, and only a hand can stop the pane.
	expect(asyncRun.calls.map((c) => c.op)).toEqual(["start", "send", "wait", "wait"]);
	expect(readSweepPanes(cfgAsync)).toEqual({});

	// blocked state exits 1 and keeps pane open for inspection/unblocking
	const cfgBlocked = setupSandbox();
	const blockedRun = fakeRunner({ sendState: "blocked", readOutput: "Allow command? [y/N]" });
	const blockedOut: string[] = [];
	const blockedCode = await runSpawn(
		["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--json"],
		{
			loadConfig: () => cfgBlocked,
			getRunner: () => blockedRun.runner,
			out: (l) => blockedOut.push(l),
			err: () => {},
		},
	);
	expect(blockedCode).toBe(1);
	expect(blockedRun.calls.map((c) => c.op)).toEqual(["start", "send", "read"]);
	expect(JSON.parse(blockedOut[0]!)).toMatchObject({ ok: false, blocked: true, status: "blocked", keptPane: true });
});

test("neurastream spawn: a herdr agent_prompt_stalled send waits for the late pick-up instead of failing", async () => {
	const stalled = "herdr agent prompt failed [agent_prompt_stalled]: agent prompt produced no observed working or blocked state within 5000 ms; current status is idle";
	const cfg = setupSandbox();
	const late = fakeRunner({ sendError: stalled, waitStates: ["working", "done"], readOutput: "P1 complete" });
	const out: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--json"], {
		loadConfig: () => cfg,
		getRunner: () => late.runner,
		out: (l) => out.push(l),
		err: () => {},
	});
	expect(code).toBe(0);
	expect(late.calls.map((c) => c.op).slice(0, 4)).toEqual(["start", "send", "wait", "wait"]);
	expect(JSON.parse(out.at(-1)!)).toMatchObject({ ok: true, status: "done", output: "P1 complete" });

	// never picked up: the stall still fails the spawn
	const cfgLost = setupSandbox();
	const lost = fakeRunner({ sendError: stalled, waitStates: ["idle"] });
	const lostErr: string[] = [];
	const lostCode = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1"], {
		loadConfig: () => cfgLost,
		getRunner: () => lost.runner,
		out: () => {},
		err: (l) => lostErr.push(l),
	});
	expect(lostCode).toBe(1);
	expect(lostErr.join("\n")).toContain("agent_prompt_stalled");
});

test("neurastream spawn: an end that turns back to working is not the end, the pane stays until the real one", async () => {
	const cfg = setupSandbox();
	const flicker = fakeRunner({ sendState: "done", waitStates: ["working", "done"], readOutput: "P1 complete" });
	const code = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1"], {
		loadConfig: () => cfg,
		getRunner: () => flicker.runner,
		out: () => {},
		err: () => {},
	});
	expect(code).toBe(0);
	// back to working, the real end, and that end holds: only then the pane is read and closed
	expect(flicker.calls.map((c) => c.op)).toEqual(["start", "send", "wait", "wait", "wait", "read", "stop"]);
});

test("neurastream spawn: --no-wait records the pane after pick-up and `spawn sweep` closes it when done", async () => {
	const cfg = setupSandbox();
	const { runner, calls } = fakeRunner({
		waitStates: ["working"],
		agents: [{ name: "omp-coder", kind: "omp", paneId: "w1:p42", state: "done", cwd: TOY }],
	});
	const out: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--no-wait", "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: () => {},
	});
	expect(code).toBe(0);
	expect(calls.map((c) => c.op)).toEqual(["start", "send", "wait"]);
	expect(calls[2]!.arg).toEqual({ target: expect.anything(), waitOpts: { until: ["working", "done", "blocked"], timeoutMs: 10_000 } });
	expect(readSweepPanes(cfg)).toEqual({ "w1:p42": { name: "omp-coder", ts: expect.any(Number), run: expect.any(Number) } });
	expect(existsSync(join(STATE, "spawn-sweep-panes.json"))).toBe(true);

	// The first sweep that sees the pane done only stamps `ended`; it closes once that reading is older than the grace.
	out.length = 0;
	const sweep = () => runSpawn(["sweep", "--json"], { loadConfig: () => cfg, getRunner: () => runner, out: (l) => out.push(l), err: () => {} });
	expect(await sweep()).toBe(0);
	expect(JSON.parse(out.at(-1)!)).toEqual({ ok: true, closed: [], kept: ["w1:p42"] });
	expect(calls.map((c) => c.op)).toEqual(["start", "send", "wait", "list"]);
	writeFileSync(join(STATE, "spawn-sweep-panes.json"), JSON.stringify({ "w1:p42": { name: "omp-coder", ts: 1, ended: 0 } }));
	expect(await sweep()).toBe(0);
	expect(JSON.parse(out.at(-1)!)).toEqual({ ok: true, closed: ["w1:p42"], kept: [] });
	expect(calls.map((c) => c.op)).toEqual(["start", "send", "wait", "list", "list", "stop"]);
	expect(calls.at(-1)!.arg).toBe("w1:p42");
	expect(readSweepPanes(cfg)).toEqual({});
});

test("neurastream spawn: a recorded pane still blocked is kept by the sweep", async () => {
	const cfg = setupSandbox();
	const { runner, calls } = fakeRunner({
		waitStates: ["blocked"],
		agents: [{ name: "omp-coder", kind: "omp", paneId: "w1:p42", state: "blocked", cwd: TOY }],
	});
	const out: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--no-wait", "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: () => {},
	});
	expect(code).toBe(0);
	expect(readSweepPanes(cfg)).toEqual({ "w1:p42": { name: "omp-coder", ts: expect.any(Number), run: expect.any(Number) } });
	out.length = 0;
	const sweepCode = await runSpawn(["sweep", "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: () => {},
	});
	expect(sweepCode).toBe(0);
	expect(JSON.parse(out.at(-1)!)).toEqual({ ok: true, closed: [], kept: ["w1:p42"] });
	expect(calls.map((c) => c.op)).toEqual(["start", "send", "wait", "list"]);
	expect(readSweepPanes(cfg)).toEqual({ "w1:p42": { name: "omp-coder", ts: expect.any(Number), run: expect.any(Number) } });
});

test("neurastream spawn: sweep keeps an agy helper whose pane shows running tasks and clears ended", async () => {
	const cfg = setupSandbox();
	const bgPane = readFileSync(join(REPO, "tests/fixtures/panes/agy-bg-task.txt"), "utf8");
	writeFileSync(join(STATE, "spawn-sweep-panes.json"), JSON.stringify({ "w1:p42": { name: "agy-coder", ts: 1, ended: 0 } }));
	const { runner, calls } = fakeRunner({
		agents: [{ name: "agy-coder", kind: "agy", paneId: "w1:p42", state: "done", cwd: TOY }],
		readOutput: bgPane,
	});
	const out: string[] = [];
	const sweepCode = await runSpawn(["sweep", "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: () => {},
	});
	expect(sweepCode).toBe(0);
	expect(JSON.parse(out.at(-1)!)).toEqual({ ok: true, closed: [], kept: ["w1:p42"] });
	expect(calls.some((c) => c.op === "stop")).toBe(false);
	expect(readSweepPanes(cfg)).toEqual({ "w1:p42": { name: "agy-coder", ts: 1 } });
});

test("neurastream spawn: an unsent --no-wait brief gets exactly one Enter and then records", async () => {
	const cfg = setupSandbox();
	const { runner, calls } = fakeRunner({ waitStates: ["idle", "working"], withKeys: true });
	const out: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--no-wait", "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: () => {},
	});
	expect(code).toBe(0);
	// First wait reads idle (the paste never submitted), one Enter wakes the helper, the second
	// wait confirms pick-up — then the pane is recorded for the sweep.
	expect(calls.map((c) => c.op)).toEqual(["start", "send", "wait", "sendKeys", "wait"]);
	expect(calls[3]!.arg).toEqual({ target: expect.anything(), keys: "Enter" });
	expect(readSweepPanes(cfg)).toEqual({ "w1:p42": { name: "omp-coder", ts: expect.any(Number), run: expect.any(Number) } });
});

test("neurastream spawn: --no-wait records the pane as soon as it exists, before pick-up confirm", async () => {
	const cfg = setupSandbox();
	const base = fakeRunner({ waitStates: ["idle"] });
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let first = true;
	const runner: AgentRunner = {
		...base.runner,
		async wait(target, waitOpts) {
			if (first) {
				first = false;
				entered.resolve(); // the pick-up confirm is now hanging, like a dead herdr
				await release.promise;
			}
			return base.runner.wait(target, waitOpts);
		},
	};
	const pending = runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--no-wait", "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: () => {},
	});
	await entered.promise;
	// While the pick-up confirm still hangs, the sweep file already carries the pane: a spawner
	// killed here leaves a record the sweep can close, never an orphan pane.
	expect(readSweepPanes(cfg)).toEqual({ "w1:p42": { name: "omp-coder", ts: expect.any(Number), run: expect.any(Number) } });
	release.resolve();
	expect(await pending).toBe(0);
	// never picked up: the record is removed again, the end state stays an empty allow-list
	expect(readSweepPanes(cfg)).toEqual({});
});

test("neurastream spawn: a helper that never picks up gets one Enter, records nothing, still exits 0", async () => {
	const cfg = setupSandbox();
	const { runner, calls } = fakeRunner({ waitStates: ["idle"], withKeys: true });
	const out: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--no-wait", "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: (l) => out.push(l),
		err: () => {},
	});
	expect(code).toBe(0);
	expect(JSON.parse(out[0]!)).toMatchObject({ ok: true });
	expect(calls.map((c) => c.op)).toEqual(["start", "send", "wait", "sendKeys", "wait"]);
	expect(readSweepPanes(cfg)).toEqual({});
});

const OC_PROFILE = `spawn:
  profiles:
    omp-coder:
      harness: omp
      runner: herdr
      model: zai/glm-5
`;

function ocRows(cfg: Config): Record<string, unknown>[] {
	return readFileSync(join(cfg.paths.score_state, "oc-runs.jsonl"), "utf8")
		.split("\n")
		.filter(l => l.trim())
		.map(l => JSON.parse(l) as Record<string, unknown>);
}

test("an audit spawned without --name is bound under the agent's name and its run row names the report", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	const report = join(TOY, "docs/reports/20261224_1015_audit_report.md");
	const { runner } = fakeRunner({ readOutput: "Report written" });
	const errors: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--cwd", TOY, "--brief", `Audit role for ${report}\nFocus: ${PLAN}\nNever push.`], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: (l) => errors.push(l),
	});
	expect({ code, errors: code === 0 ? [] : errors }).toEqual({ code: 0, errors: [] });
	expect(helperPlan("omp-coder", readStaffingEntries(cfg.paths))).toEqual({ plans: [report], role: "audit" });
	expect(ocRows(cfg).map(r => r.plan)).toEqual([report]);
});

test("neurastream spawn writes one oc-runs row per attempt: ended on wait, open on --no-wait", async () => {
	// wait spawn --name x: row agent x with the profile model, plan, cwd; ended exit 0 final true
	const cfg = setupSandbox(OC_PROFILE);
	const { runner } = fakeRunner({ readOutput: "P1 complete: all tests pass" });
	const code = await runSpawn(["--agent", "omp-coder", "--name", "x", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: () => {},
	});
	expect(code).toBe(0);
	const rows = ocRows(cfg);
	expect(rows).toHaveLength(1);
	expect(rows[0]).toMatchObject({ agent: "x", model: "zai/glm-5", plan: PLAN, cwd: TOY, exit: 0, final: true });
	expect(typeof rows[0]!.start).toBe("number");
	expect(typeof rows[0]!.end).toBe("number");

	// blocked: the pane is kept for inspection with no sweep entry, so the spawn ends the row itself
	const cfgBlocked = setupSandbox(OC_PROFILE);
	const blockedRun = fakeRunner({ sendState: "blocked", readOutput: "Allow command? [y/N]" });
	const blockedCode = await runSpawn(["--agent", "omp-coder", "--name", "xb", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1"], {
		loadConfig: () => cfgBlocked,
		getRunner: () => blockedRun.runner,
		out: () => {},
		err: () => {},
	});
	expect(blockedCode).toBe(1);
	const blockedRows = ocRows(cfgBlocked);
	expect(blockedRows).toHaveLength(1);
	expect(blockedRows[0]).toMatchObject({ agent: "xb", model: "zai/glm-5", exit: 1, final: false });
	expect(typeof blockedRows[0]!.end).toBe("number");

	// --no-wait: the row stays open and the sweep entry carries the row's start;
	// without a profile model the row falls back to harness:agent so unrelated profiles never lump
	const cfgKeep = setupSandbox();
	const keepRun = fakeRunner({
		waitStates: ["working"],
		agents: [{ name: "omp-coder", kind: "omp", paneId: "w1:p42", state: "done", cwd: TOY }],
	});
	const keepCode = await runSpawn(
		["--agent", "omp-coder", "--name", "xk", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--no-wait"],
		{ loadConfig: () => cfgKeep, getRunner: () => keepRun.runner, out: () => {}, err: () => {} },
	);
	expect(keepCode).toBe(0);
	const keepRows = ocRows(cfgKeep);
	expect(keepRows).toHaveLength(1);
	expect(keepRows[0]).toMatchObject({ agent: "xk", model: "omp:omp-coder", plan: PLAN, cwd: TOY });
	expect(keepRows[0]!.end).toBeUndefined();
	expect(readSweepPanes(cfgKeep)).toEqual({
		"w1:p42": { name: "xk", ts: expect.any(Number), run: keepRows[0]!.start as number },
	});

	// a --no-wait helper that never picks up has its row ended exit 1 final false at once
	const cfgLost = setupSandbox(OC_PROFILE);
	const lostRun = fakeRunner({ waitStates: ["idle"], withKeys: true });
	const lostCode = await runSpawn(
		["--agent", "omp-coder", "--name", "xl", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--no-wait", "--json"],
		{ loadConfig: () => cfgLost, getRunner: () => lostRun.runner, out: () => {}, err: () => {} },
	);
	expect(lostCode).toBe(0);
	const lostRows = ocRows(cfgLost);
	expect(lostRows).toHaveLength(1);
	expect(lostRows[0]).toMatchObject({ agent: "xl", exit: 1, final: false });
	expect(typeof lostRows[0]!.end).toBe("number");
	expect(readSweepPanes(cfgLost)).toEqual({});
});

test("neurastream spawn: --category records a valid category in the oc-runs row", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	const { runner } = fakeRunner({ readOutput: "done" });
	const err: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--name", "cat1", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--category", "plan"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: (l) => err.push(l),
	});
	expect(code).toBe(0);
	const rows = ocRows(cfg);
	expect(rows).toHaveLength(1);
	expect(rows[0]).toMatchObject({ agent: "cat1", category: "plan" });
});

test("neurastream spawn: --category other is accepted", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	const { runner } = fakeRunner({ readOutput: "done" });
	const code = await runSpawn(["--agent", "omp-coder", "--name", "cat2", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--category", "other"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: () => {},
	});
	expect(code).toBe(0);
	const rows = ocRows(cfg);
	expect(rows).toHaveLength(1);
	expect(rows[0]).toMatchObject({ agent: "cat2", category: "other" });
});

test("neurastream spawn: absent --category omits the field", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	const { runner } = fakeRunner({ readOutput: "done" });
	const code = await runSpawn(["--agent", "omp-coder", "--name", "cat3", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: () => {},
	});
	expect(code).toBe(0);
	const rows = ocRows(cfg);
	expect(rows).toHaveLength(1);
	expect(rows[0]!.category).toBeUndefined();
});

test("neurastream spawn: hostile category bogus is refused pre-launch with exit 2 and no run row", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	const { runner, calls } = fakeRunner();
	const err: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--name", "badcat", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--category", "bogus"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: (l) => err.push(l),
	});
	expect(code).toBe(2);
	expect(err.join("\n")).toContain("allowed values are");
	expect(err.join("\n")).not.toContain("bogus");
	expect(calls).toHaveLength(0);
	const ocPath = join(cfg.paths.score_state, "oc-runs.jsonl");
	expect(existsSync(ocPath)).toBe(false);
});

test("neurastream spawn: hostile category FIX (uppercase) is refused pre-launch with exit 2 and no run row", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	const { runner, calls } = fakeRunner();
	const err: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--name", "badcat", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--category", "FIX"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: (l) => err.push(l),
	});
	expect(code).toBe(2);
	expect(err.join("\n")).toContain("allowed values are");
	expect(err.join("\n")).not.toContain("FIX");
	expect(calls).toHaveLength(0);
	const ocPath = join(cfg.paths.score_state, "oc-runs.jsonl");
	expect(existsSync(ocPath)).toBe(false);
});

test("neurastream spawn: hostile category fix;rm (punctuation) is refused pre-launch with exit 2 and no run row", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	const { runner, calls } = fakeRunner();
	const err: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--name", "badcat", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--category", "fix;rm"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: (l) => err.push(l),
	});
	expect(code).toBe(2);
	expect(err.join("\n")).toContain("allowed values are");
	expect(err.join("\n")).not.toContain("fix;rm");
	expect(calls).toHaveLength(0);
	const ocPath = join(cfg.paths.score_state, "oc-runs.jsonl");
	expect(existsSync(ocPath)).toBe(false);
});

test("neurastream spawn: hostile category ../x is refused pre-launch with exit 2 and no run row", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	const { runner, calls } = fakeRunner();
	const err: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--name", "badcat", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--category", "../x"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: (l) => err.push(l),
	});
	expect(code).toBe(2);
	expect(err.join("\n")).toContain("allowed values are");
	expect(err.join("\n")).not.toContain("../x");
	expect(calls).toHaveLength(0);
	const ocPath = join(cfg.paths.score_state, "oc-runs.jsonl");
	expect(existsSync(ocPath)).toBe(false);
});

test("neurastream spawn: hostile category with newline is refused pre-launch with exit 2 and no run row", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	const { runner, calls } = fakeRunner();
	const err: string[] = [];
	const code = await runSpawn(["--agent", "omp-coder", "--name", "badcat", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--category", "plan\nimplement"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: (l) => err.push(l),
	});
	expect(code).toBe(2);
	expect(err.join("\n")).toContain("allowed values are");
	expect(err.join("\n")).not.toContain("plan\nimplement");
	expect(calls).toHaveLength(0);
	const ocPath = join(cfg.paths.score_state, "oc-runs.jsonl");
	expect(existsSync(ocPath)).toBe(false);
});

test("neurastream spawn: hostile category 100 chars is refused pre-launch with exit 2 and no run row", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	const { runner, calls } = fakeRunner();
	const err: string[] = [];
	const bad = "a".repeat(100);
	const code = await runSpawn(["--agent", "omp-coder", "--name", "badcat", "--plan", PLAN, "--cwd", TOY, "--brief", "Do P1", "--category", bad], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: (l) => err.push(l),
	});
	expect(code).toBe(2);
	expect(err.join("\n")).toContain("allowed values are");
	expect(err.join("\n")).not.toContain(bad);
	expect(calls).toHaveLength(0);
	const ocPath = join(cfg.paths.score_state, "oc-runs.jsonl");
	expect(existsSync(ocPath)).toBe(false);
});

test("launch identity survives a delayed row write and a later transcript timestamp", async () => {
	const cfg = setupSandbox(OC_PROFILE);
	writeFileSync(PLAN, PLAN_TEXT.replaceAll("P1", "P2"));
	const fake = fakeRunner({ readOutput: "P2 complete" });
	const startRunner = fake.runner.start;
	let launch: SpawnLaunchSpec | undefined;
	let rowClock = 0;
	fake.runner.start = async spec => {
		launch = spec;
		const handle = await startRunner(spec);
		const start = Number(spec.env?.NEURASTREAM_LAUNCH_START);
		rowClock = start + 11;
		const dir = join(HOME, ".omp/agent/sessions/identity-test");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "retry.jsonl"), [
			{ type: "custom", customType: "neurastream.agent", data: {
				id: spec.env?.NEURASTREAM_AGENT_ID, launchStart: start,
				plan: spec.env?.NEURASTREAM_PLAN, phase: spec.env?.NEURASTREAM_PHASE,
				role: spec.env?.NEURASTREAM_ATTEMPT_ROLE,
			} },
			{ timestamp: new Date((start + 17) * 1000).toISOString(), message: { role: "assistant", provider: "test", model: "model", stopReason: "end_turn", content: [{ type: "text", text: "done" }] } },
		].map(record => JSON.stringify(record)).join("\n") + "\n");
		Date.now = () => rowClock * 1000;
		return handle;
	};
	const clock = Date.now;
	try {
		expect(await runSpawn(["--agent", "omp-coder", "--name", "retry", "--plan", PLAN, "--phase", "P2", "--cwd", TOY, "--brief", "Do P2"], {
			loadConfig: () => cfg, getRunner: () => fake.runner, out: () => {}, err: () => {},
		})).toBe(0);
	} finally {
		Date.now = clock;
	}
	const start = Number(launch!.env?.NEURASTREAM_LAUNCH_START);
	expect(start).not.toBe(rowClock);
	expect(ocRows(cfg)[0]).toMatchObject({ agent: "retry", start, launchStart: start, phase: "P2" });
	const observed = defaultRunSource(cfg).listRuns(0).find(run => run.id === "retry");
	expect(observed).toMatchObject({ launchStart: start, phase: "P2", startedAt: Math.floor(start + 17) });
});

test("neurastream spawn list, read, and stop management subcommands", async () => {
	const cfg = setupSandbox();
	const fake = fakeRunner({ readOutput: "line 1\nline 2\n" });
	const { runner, calls } = fake;
	const out: string[] = [];

	expect(await runSpawn(["list", "--json"], { loadConfig: () => cfg, getRunner: () => runner, out: (l) => out.push(l), err: () => {} })).toBe(0);
	expect(JSON.parse(out.at(-1)!)).toEqual([{ name: "omp-coder", kind: "omp", paneId: "w1:p42", state: "working", cwd: TOY }]);

	out.length = 0;
	expect(
		await runSpawn(["read", "omp-coder", "--lines", "40"], {
			loadConfig: () => cfg,
			getRunner: () => runner,
			out: (l) => out.push(l),
			err: () => {},
		}),
	).toBe(0);
	expect(out).toEqual(["line 1\nline 2"]);

	out.length = 0;
	expect(await runSpawn(["stop", "w1:p42"], { loadConfig: () => cfg, getRunner: () => runner, out: (l) => out.push(l), err: () => {} })).toBe(0);
	expect(out).toEqual(["stopped w1:p42"]);

	expect(fake.preLists).toBe(1);
	expect(calls).toEqual([
		{ op: "read", arg: { target: "omp-coder", readOpts: { lines: 40 } } },
		{ op: "stop", arg: "w1:p42" },
	]);
});

test("omp before_subagent_spawn blocks native task tool under HERDR_ENV=1 unless profile uses runner: native", () => {
	const cfg = setupSandbox();
	cfg.spawn.profiles["native-scout"] = { harness: "omp", runner: "native" };
	writeFileSync(cfg.paths.subagents, "## Allowed\n- `omp-coder`\n- `native-scout`\n");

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

	const prevHerdr = process.env.HERDR_ENV;
	process.env.HERDR_ENV = "1";
	try {
		const blocked = spawnHandler({ agent: "omp-coder", invocationKind: "task" }, {}) as { block?: boolean; reason?: string } | undefined;
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("neurastream spawn --agent omp-coder");

		const allowedNative = spawnHandler({ agent: "native-scout", invocationKind: "task" }, {});
		expect(allowedNative).toBeUndefined();
	} finally {
		if (prevHerdr === undefined) delete process.env.HERDR_ENV;
		else process.env.HERDR_ENV = prevHerdr;
	}
});

test("parseMainArgs parses --harness forms, stops at --, and rejects missing values", () => {
	expect(parseMainArgs([])).toEqual({ rest: [] });
	expect(parseMainArgs(["--model", "sonnet", "hello"])).toEqual({ rest: ["--model", "sonnet", "hello"] });
	expect(parseMainArgs(["--harness", "claude", "--model", "sonnet"])).toEqual({
		harness: "claude",
		rest: ["--model", "sonnet"],
	});
	expect(parseMainArgs(["--harness=codex", "--full-auto"])).toEqual({
		harness: "codex",
		rest: ["--full-auto"],
	});
	// Last --harness before `--` wins, and `--` stops option scanning verbatim
	expect(parseMainArgs(["--harness", "agy", "--harness=claude", "--", "--harness", "omp", "--flag"])).toEqual({
		harness: "claude",
		rest: ["--", "--harness", "omp", "--flag"],
	});
	expect(parseMainArgs(["--harness"])).toEqual({ error: "--harness requires a value" });
	expect(parseMainArgs(["--harness="])).toEqual({ error: "--harness requires a value" });
	expect(parseMainArgs(["--harness", "--model"])).toEqual({ error: "--harness requires a value" });
});

test("runMain selects adapter from --harness or cfg.harness, forwards args, and returns 2 on invalid input", async () => {
	const cfg = setupSandbox("harness: omp\n");
	const launched: { name: string; args: string[]; cfgHarness: string }[] = [];
	const errors: string[] = [];

	const fakeGetAdapter = (c?: Pick<Config, "harness">): HarnessAdapter => {
		const real = getAdapter(c);
		return {
			...real,
			async launchMain(args: string[], effectiveCfg: Config): Promise<number> {
				launched.push({ name: real.name, args, cfgHarness: effectiveCfg.harness });
				return 0;
			},
		};
	};

	expect(
		await runMain(["--harness", "claude", "--model", "claude-sonnet-4-6", "--", "--harness", "ignored"], {
			loadConfig: () => cfg,
			getAdapter: fakeGetAdapter,
			err: (l) => errors.push(l),
		}),
	).toBe(0);
	expect(launched).toEqual([
		{ name: "claude", args: ["--model", "claude-sonnet-4-6", "--", "--harness", "ignored"], cfgHarness: "claude" },
	]);
	expect(errors).toEqual([]);

	// Without --harness, falls back to cfg.harness
	launched.length = 0;
	expect(
		await runMain(["--continue"], {
			loadConfig: () => ({ ...cfg, harness: "codex" }),
			getAdapter: fakeGetAdapter,
			err: (l) => errors.push(l),
		}),
	).toBe(0);
	expect(launched).toEqual([{ name: "codex", args: ["--continue"], cfgHarness: "codex" }]);

	// Missing --harness value -> exit 2
	errors.length = 0;
	expect(await runMain(["--harness"], { loadConfig: () => cfg, getAdapter: fakeGetAdapter, err: (l) => errors.push(l) })).toBe(2);
	expect(errors[0]).toContain("--harness requires a value");

	// Unknown harness -> exit 2
	errors.length = 0;
	expect(
		await runMain(["--harness", "nope"], { loadConfig: () => cfg, getAdapter: fakeGetAdapter, err: (l) => errors.push(l) }),
	).toBe(2);
	expect(errors[0]).toContain('unknown harness "nope"');

	expect(helpText()).toContain("neurastream main [--harness <omp|agy|claude|codex>] [args]");
});

test("P18: omp tool_result keeps original spawn result alongside post-tool refusal and passes clean concurrent planner edit", async () => {
	const cfg = setupSandbox(`spawn:
  profiles:
    omp-coder:
      harness: omp
      runner: herdr
      model: zai/glm-5
`);
	const { runner, calls } = fakeRunner({ readOutput: "P1 complete" });
	const briefFile = join(TMP, "p18-brief.txt");
	writeFileSync(briefFile, "Implement P1 for the toy plan.");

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
	const toolCall = handlers.get("tool_call")!;
	const toolResult = handlers.get("tool_result")!;
	const mainCtx = { cwd: TOY, hasUI: false };

	// 1) Successful spawn + real post-tool violation preserves original spawn result alongside refusal, runner starts once
	writeWindow({ windowStart: Date.now(), used: ["w:1", "w:2", "w:3", "w:4", "w:5"], mainCalls: 0 }, cfg.paths);
	const evalInput = { code: "spawn()" };
	await toolCall({ toolName: "eval", toolCallId: "ev-refuse", input: evalInput }, mainCtx);
	const code = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief-file", briefFile, "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: () => {},
	});
	expect(code).toBe(0);
	writeFileSync(join(TOY, "dirty.ts"), "export const x = 1;\n");
	const refused = (await toolResult(
		{
			toolName: "eval",
			toolCallId: "ev-refuse",
			input: evalInput,
			content: [{ type: "text", text: "Spawned omp-coder (w1:p42)" }],
			isError: false,
		},
		mainCtx,
	)) as { isError?: boolean; content?: { text?: string }[] } | undefined;
	expect(refused?.isError).toBe(true);
	const joined = (refused?.content ?? []).map((c) => c.text ?? "").join("\n");
	expect(joined).toContain("Spawned omp-coder (w1:p42)");
	expect(joined).toContain("post-tool refusal");
	expect(joined).toContain("[rule main.edit-window]");
	expect(calls.filter((c) => c.op === "start")).toHaveLength(1);

	// 2) Clean concurrent delegated planner edit during Main eval: no error, planner edit survives
	const cfg2 = setupSandbox(`review:
  agents: []
autonomy:
  planner: delegated
`);
	const handlers2 = new Map<string, (...args: unknown[]) => unknown>();
	const host2: ExtensionHost = {
		on(event, cb) {
			handlers2.set(event, cb);
		},
		registerCommand() {},
		sendUserMessage() {},
		sendMessage() {},
		appendEntry() {},
	};
	createOmpAdapter(host2, cfg2, () => cfg2);
	const toolCall2 = handlers2.get("tool_call")!;
	const toolResult2 = handlers2.get("tool_result")!;
	const planText = readFileSync(PLAN, "utf8");
	const withPlanner = planText
		.replace("Worktree: -", "Planner: PlannerGlm\nWorktree: -")
		.replace("- [ ] P1 implement helper flow — verify: `bun test`", "- [ ] P1 implement helper flow — verify: `bun test`\n- [ ] P2 planner — verify: `bun test`");
	writeFileSync(join(cfg2.paths.queue_state, "staffing.json"), JSON.stringify({ [PLAN]: { names: ["PlannerGlm"], at: 1, roles: { PlannerGlm: "planner" } } }));
	await toolCall2({ toolName: "eval", toolCallId: "ev-clean", input: evalInput }, mainCtx);
	const prevRole = process.env.NEURASTREAM_ROLE;
	const prevId = process.env.NEURASTREAM_AGENT_ID;
	process.env.NEURASTREAM_ROLE = "sub";
	process.env.NEURASTREAM_AGENT_ID = "PlannerGlm";
	try {
		const plCall = (await toolCall2({ toolName: "write", toolCallId: "pl-1", input: { path: PLAN, content: withPlanner } }, { cwd: TOY, hasUI: false })) as { block?: boolean; reason?: string } | undefined;
		expect(plCall?.block).toBeUndefined();
		writeFileSync(PLAN, withPlanner);
		const plRes = (await toolResult2({ toolName: "write", toolCallId: "pl-1", input: { path: PLAN, content: withPlanner }, content: [], isError: false }, { cwd: TOY, hasUI: false })) as { isError?: boolean; content?: { text?: string }[] } | undefined;
		expect(plRes).toBeUndefined();
	} finally {
		if (prevRole === undefined) delete process.env.NEURASTREAM_ROLE;
		else process.env.NEURASTREAM_ROLE = prevRole;
		if (prevId === undefined) delete process.env.NEURASTREAM_AGENT_ID;
		else process.env.NEURASTREAM_AGENT_ID = prevId;
	}
	const clean = (await toolResult2(
		{
			toolName: "eval",
			toolCallId: "ev-clean",
			input: evalInput,
			content: [{ type: "text", text: "Spawned omp-coder (w1:p43)" }],
			isError: false,
		},
		mainCtx,
	)) as { isError?: boolean } | undefined;
	expect(clean?.isError).toBeUndefined();
	expect(readFileSync(PLAN, "utf8")).toBe(withPlanner);
});

test("P19: spawn refusal advice lints the actual brief, not the named plan (--brief and --brief-file)", async () => {
	const cfg = setupSandbox(`spawn:
  profiles:
    omp-coder:
      harness: omp
      runner: herdr
      model: zai/glm-5
`);
	const { runner } = fakeRunner({ readOutput: "ok" });
	const validBrief = `Implement ${PLAN} without naming a phase.\nNever push.\nStop and report within ~100 calls.\n`;
	const briefFile = join(TMP, "p19-valid-brief.txt");
	writeFileSync(briefFile, validBrief);

	// 1) Valid brief with both markers + primary phase refusal -> no plan-path never-push / call-budget advice
	for (const argv of [
		["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief-file", briefFile],
		["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", validBrief],
	]) {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSpawn(argv, { loadConfig: () => cfg, getRunner: () => runner, out: l => out.push(l), err: l => err.push(l) });
		expect(code).toBe(2);
		const msg = [...out, ...err].join("\n");
		expect(msg).toContain("unticked phase");
		expect(msg).not.toContain(`${PLAN}: missing`);
		expect(msg).not.toContain("never push");
		expect(msg).not.toContain("call budget");
	}

	// 2) Brief missing both markers + primary refusal -> advice identifies "brief:", not the plan path
	const badBrief = `Implement ${PLAN} without markers or phase.\n`;
	const errBad: string[] = [];
	const codeBad = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", badBrief], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: l => errBad.push(l),
	});
	expect(codeBad).toBe(2);
	const msgBad = errBad.join("\n");
	expect(msgBad).toContain("brief: missing: 'never push' line");
	expect(msgBad).toContain("brief: missing: call budget line");
	expect(msgBad).not.toContain(`${PLAN}: missing`);

	// 3) Allowed spawn with lint nits (markers omitted, valid P1 phase named) still passes (advice-only)
	const nitBrief = `Implement P1 on ${PLAN}.\n`;
	const codeOk = await runSpawn(["--agent", "omp-coder", "--plan", PLAN, "--cwd", TOY, "--brief", nitBrief, "--json"], {
		loadConfig: () => cfg,
		getRunner: () => runner,
		out: () => {},
		err: () => {},
	});
	expect(codeOk).toBe(0);
});
