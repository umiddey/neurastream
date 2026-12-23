// Tests for the OpenCode adapter: the plugin's tool wrapper, agents and session check with a fake
// plugin host, the hook handler with real files and the real CLI, and the launch spec with its
// refusals. OpenCode itself is never started.

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { handleOpencodeHook, opencodeAdapter, opencodeLaunchSpec } from "../src/adapters/opencode/adapter.ts";
import plugin, { type Agent, type ContextEvent, type PluginContext, type Tool, type ToolResult } from "../src/adapters/opencode/plugin/index.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { reviewHash } from "../src/core/plan-approval.ts";
import type { SpawnProfile } from "../src/core/runner.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src/cli/main.ts");
const TMP = mkdtempSync("/tmp/neurastream-home-opencode-");
const MODEL = "acme/coder-1#high";
const SLOW = 60_000;

const savedEnv = { ...process.env };
beforeEach(() => {
	for (const key of Object.keys(process.env)) if (/^(?:NEURASTREAM|QUEUE|OPENCODE)_/.test(key)) delete process.env[key];
	process.env.NEURASTREAM_ROLE = "sub";
	process.env.NEURASTREAM_AGENT_ID = "worker-1";
});
afterEach(() => {
	for (const key of Object.keys(process.env)) delete process.env[key];
	Object.assign(process.env, savedEnv);
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

// --- A fake OpenCode plugin host ---

type Rule = Agent["permissions"][number];
type Original = () => Promise<ToolResult>;

const ALLOW_ALL: Rule = { action: "*", resource: "*", effect: "allow" };
const OUR_RULES: Rule[] = [
	{ action: "*", resource: "*", effect: "deny" },
	{ action: "neurastream_*", resource: "*", effect: "allow" },
];
/** Tool names with the permission OpenCode gives them. */
const TOOLS: Record<string, string | undefined> = {
	read: undefined, shell: undefined, edit: "edit", write: "edit", patch: "edit", question: undefined, subagent: undefined, mcp_thing: undefined,
};

interface HostOptions {
	directory?: string;
	original?: Original;
	model?: unknown;
	/** A tool whose update the host drops, as OpenCode does with an invalid one. */
	dropUpdate?: string;
}

class Host {
	tools = new Map<string, Tool>();
	agents = new Map<string, Agent>();
	calls: { tool: string; agent: string }[] = [];
	session: () => Promise<{ agent?: string; permissions?: Rule[] }> = async () => ({});
	agentGet: () => Promise<Rule[]> = async () => this.agents.get("neurastream")?.permissions ?? [];
	private hooks: Record<string, (event: never) => Promise<void>> = {};
	ctx: PluginContext;

	constructor(opts: HostOptions) {
		for (const [id, permission] of Object.entries(TOOLS)) {
			this.tools.set(id, {
				id,
				output: { type: "object" },
				options: permission === undefined ? {} : { permission },
				execute: async (_input, context) => {
					this.calls.push({ tool: id, agent: context.agent });
					return opts.original ? opts.original() : { content: "original ran", metadata: { n: 1 } };
				},
			});
		}
		this.ctx = {
			options: "model" in opts ? { model: opts.model } : { model: MODEL },
			location: { directory: opts.directory ?? TMP },
			tool: {
				transform: async (callback) =>
					callback({
						list: () => [...this.tools.values()],
						get: (id) => this.tools.get(id),
						update: (id, change) => {
							const copy = { ...this.tools.get(id)! };
							change(copy);
							if (id !== opts.dropUpdate) this.tools.set(id, copy);
						},
					}),
			},
			agent: {
				transform: async (callback) =>
					callback({
						update: (id, change) => {
							const agent = this.agents.get(id) ?? { mode: "primary", hidden: false, permissions: [ALLOW_ALL] };
							change(agent);
							this.agents.set(id, agent);
						},
					}),
				get: async () => ({ data: { permissions: await this.agentGet() } }),
			},
			session: {
				get: () => this.session(),
				hook: async (name: string, callback: (event: never) => Promise<void>) => {
					this.hooks[name] = callback;
				},
			},
		};
	}

	run(tool: string, input: Record<string, unknown>): Promise<ToolResult> {
		return this.tools.get(tool)!.execute(input, { sessionID: "ses_1", agent: "neurastream", id: `call_${Bun.randomUUIDv7()}` });
	}

	async prompt(): Promise<void> {
		await this.hooks.prompt!({ sessionID: "ses_1" } as never);
	}

	async context(model: ContextEvent["model"] = { providerID: "acme", id: "coder-1", variant: "high" }): Promise<ContextEvent["system"]> {
		const event: ContextEvent = { sessionID: "ses_1", model, system: [] };
		await this.hooks.context!(event as never);
		return event.system;
	}
}

async function startHost(opts: HostOptions = {}): Promise<Host> {
	const host = new Host(opts);
	await plugin.setup(host.ctx);
	return host;
}

let binCount = 0;
/** Puts a `neurastream` first on PATH: a shell script body; `$4` is the hook event. */
function useNeurastream(body: string): void {
	const bin = join(TMP, `bin-${++binCount}`);
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "neurastream"), `#!/bin/sh\n${body}\n`);
	chmodSync(join(bin, "neurastream"), 0o755);
	process.env.PATH = `${bin}:${savedEnv.PATH ?? ""}`;
}

const READS = "cat >/dev/null; ";
const BLOCK = `printf '{"decision":"block","reason":"no way"}'`;

// --- Wrapper ---

test("an allowed call runs the original and keeps its text and metadata", async () => {
	useNeurastream(`${READS}exit 0`);
	const host = await startHost();
	expect(await host.run("shell", { command: "ls" })).toEqual({ content: "original ran", metadata: { n: 1 } });
	expect(host.calls).toEqual([{ tool: "shell", agent: "neurastream-tools" }]);
});

test("a result without content is given as text, as OpenCode does it", async () => {
	useNeurastream(`${READS}exit 0`);
	const text = await startHost({ original: async () => ({ output: "plain" }) });
	expect(await text.run("shell", {})).toEqual({ content: "plain" });
	const object = await startHost({ original: async () => ({ output: { a: 1 } }) });
	expect(await object.run("shell", {})).toEqual({ content: '{"a":1}' });
});

test("a refusal before the call gives the reason and the original never runs", async () => {
	useNeurastream(`${READS}${BLOCK}`);
	const host = await startHost();
	expect(await host.run("shell", { command: "ls" })).toEqual({ content: "no way" });
	expect(host.calls).toEqual([]);
});

test("a refusal after the call replaces the result, after success and after a tool error", async () => {
	useNeurastream(`${READS}[ "$4" = post-tool ] && ${BLOCK}; exit 0`);
	const ok = await startHost();
	expect(await ok.run("shell", {})).toEqual({ content: "no way" });
	expect(ok.calls).toHaveLength(1);
	const failing = await startHost({ original: () => Promise.reject(new Error("tool broke")) });
	expect(await failing.run("shell", {})).toEqual({ content: "tool broke\nno way" });
});

test("a tool error comes back as text and post-tool is told it failed", async () => {
	const log = join(TMP, "events.log");
	useNeurastream(`cat >>'${log}'; exit 0`);
	const host = await startHost({ original: () => Promise.reject(new Error("tool broke")) });
	expect(await host.run("shell", {})).toEqual({ content: "tool broke" });
	expect(readFileSync(log, "utf8")).toContain('"hook_event_name":"PostToolUseFailure"');
});

for (const body of ["exit 2", `${READS}echo allowed`, `${READS}echo '{}'`, `${READS}echo null`, `${READS}echo '{"decision":"block","reason":""}'`])
	test(`a hook that does not answer properly refuses the call: ${body}`, async () => {
		useNeurastream(body);
		const host = await startHost();
		expect((await host.run("shell", {})).content).toContain("call refused, the guard did not answer");
		expect(host.calls).toEqual([]);
	});

test("a missing neurastream program refuses the call", async () => {
	const empty = join(TMP, "empty-bin");
	mkdirSync(empty, { recursive: true });
	process.env.PATH = empty;
	const host = await startHost();
	expect((await host.run("shell", {})).content).toContain("missing program");
	expect(host.calls).toEqual([]);
});

test("a post-tool hook that fails hides the result", async () => {
	useNeurastream(`${READS}[ "$4" = pre-tool ] || exit 3`);
	const host = await startHost();
	expect((await host.run("shell", {})).content).toContain("ended with exit 3");
	expect(host.calls).toHaveLength(1);
});

test("setup refuses without the helper role, the helper id or a model", async () => {
	await expect(startHost({ model: undefined })).rejects.toThrow("option model is missing");
	delete process.env.NEURASTREAM_AGENT_ID;
	await expect(startHost()).rejects.toThrow("NEURASTREAM_AGENT_ID");
	process.env.NEURASTREAM_AGENT_ID = "worker-1";
	process.env.NEURASTREAM_ROLE = "main";
	await expect(startHost()).rejects.toThrow("NEURASTREAM_ROLE");
});

test("a tool that did not take the guard's permission stops the setup", async () => {
	await expect(startHost({ dropUpdate: "write" })).rejects.toThrow('tool "write" could not be guarded');
});

test("a session on another model is stopped before the model call", async () => {
	useNeurastream(`${READS}exit 0`);
	const host = await startHost();
	await expect(host.context({ providerID: "acme", id: "other", variant: "high" })).rejects.toThrow("uses model acme/other#high, not acme/coder-1#high");
	await expect(host.context({ providerID: "acme", id: "coder-1", variant: "low" })).rejects.toThrow("not acme/coder-1#high");
	await host.context();
	const plain = await startHost({ model: "acme/coder-1" });
	await plain.context({ providerID: "acme", id: "coder-1", variant: "default" });
	await plain.context({ providerID: "acme", id: "coder-1" });
});

test("the session-start text is in every step and fetched once; a failing hook stops the step", async () => {
	const log = join(TMP, "starts.log");
	useNeurastream(`${READS}echo x >>'${log}'; printf '{"hookSpecificOutput":{"additionalContext":"the rules"}}'`);
	const host = await startHost();
	expect(await host.context()).toEqual([{ type: "text", text: "the rules" }]);
	expect(await host.context()).toEqual([{ type: "text", text: "the rules" }]);
	expect(readFileSync(log, "utf8")).toBe("x\n");
	useNeurastream(`${READS}exit 2`);
	const failing = await startHost();
	await expect(failing.context()).rejects.toThrow("session-start hook ended with exit 2");
});

// --- No gap: original tools are unusable for the helper's agent ---

test("every tool but question and subagent carries the guard's permission, also edit, write and patch", async () => {
	const host = await startHost();
	const permissions = Object.fromEntries([...host.tools].map(([id, tool]) => [id, tool.options?.permission]));
	expect(permissions).toEqual({
		read: "neurastream_read", shell: "neurastream_shell", edit: "neurastream_edit", write: "neurastream_write", patch: "neurastream_patch",
		mcp_thing: "neurastream_mcp_thing", question: undefined, subagent: undefined,
	});
});

test("the helper's agent ends with our two rules; the tools agent is hidden and not primary", async () => {
	const host = await startHost();
	const agent = host.agents.get("neurastream")!;
	expect(agent.mode).toBe("primary");
	expect(agent.permissions.slice(-2)).toEqual(OUR_RULES);
	const tools = host.agents.get("neurastream-tools")!;
	expect(tools).toMatchObject({ mode: "subagent", hidden: true });
	expect(tools.permissions.at(-1)).toEqual(ALLOW_ALL);
});

// --- No rules after ours ---

for (const step of ["prompt", "context"] as const) {
	test(`${step}: rules after ours, a foreign agent or a failed lookup stop the run`, async () => {
		useNeurastream(`${READS}exit 0`);
		const host = await startHost();
		await host[step]();
		host.session = async () => ({ agent: "neurastream", permissions: [] });
		await host[step]();

		host.session = async () => ({ permissions: [ALLOW_ALL] });
		await expect(host[step]()).rejects.toThrow("its own permission rules");
		host.session = async () => ({ agent: "neurastream-tools" });
		await expect(host[step]()).rejects.toThrow('runs on agent "neurastream-tools"');
		host.session = () => Promise.reject(new Error("no session"));
		await expect(host[step]()).rejects.toThrow("no session");

		host.session = async () => ({});
		host.agentGet = async () => [...OUR_RULES, ALLOW_ALL];
		await expect(host[step]()).rejects.toThrow("rules after the guard's own");
		host.agentGet = async () => [];
		await expect(host[step]()).rejects.toThrow("rules after the guard's own");
		host.agentGet = () => Promise.reject(new Error("no agent"));
		await expect(host[step]()).rejects.toThrow("no agent");
	});
}

// --- Real files, real CLI ---

const PLAN_BODY = `# OpenCode Plan

Worktree: -
Branch: feat/x

## Goal
- Judge the files a helper names.

## Forbidden
- Never skip tests.

## Blockers
- deny-command test\\.skip
- deny-path secret/**
- deny-path secret.txt:raw
- deny-path secret.txt:1-2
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

interface Sandbox {
	home: string;
	binDir: string;
	repoDir: string;
	planFile: string;
	callsLog: string;
	cfg: Config;
}

function createSandbox(name: string, spawnConfig = "", allowed: string[] = []): Sandbox {
	const root = join(TMP, name);
	const home = join(root, "home");
	const binDir = join(root, "bin");
	const repoDir = join(root, "repo");
	const agentDir = join(home, ".config/neurastream");
	const stateDir = join(home, ".local/state/queue");
	const planFile = join(repoDir, "docs/plans/20261129_opencode.md");
	const callsLog = join(root, "herdr-calls.jsonl");
	for (const dir of [binDir, join(repoDir, "docs/plans"), join(repoDir, "src"), join(repoDir, "secret"), join(agentDir, "blockers"), join(agentDir, "notes"), stateDir])
		mkdirSync(dir, { recursive: true });
	writeFileSync(join(repoDir, "AGENTS.md"), "# Repo Rules\n\n- Keep hooks fast.\n");
	writeFileSync(join(repoDir, "src/a.ts"), "export const a = 1;\n");
	writeFileSync(planFile, PLAN_BODY);
	writeFileSync(join(agentDir, "INDEX.md"), `${planFile}\n`);
	writeFileSync(join(agentDir, "notes/subagents.md"), `## Allowed\n\n${allowed.map((agent) => `- \`${agent}\`\n`).join("")}`);
	writeFileSync(join(agentDir, "CANCELLED.md"), "");
	writeFileSync(callsLog, "");
	for (const blocker of ["deny-command", "deny-path", "deny-text", "no-push"]) {
		const file = join(agentDir, "blockers", blocker);
		writeFileSync(file, readFileSync(join(REPO, "blockers", blocker), "utf8").replace("../src/core/blockers.ts", join(REPO, "src/core/blockers.ts")));
		chmodSync(file, 0o755);
	}
	const cfgFile = join(agentDir, "config.yml");
	writeFileSync(
		cfgFile,
		`harness: omp
${spawnConfig}paths:
  home: "${home}"
  work_roots: ["${repoDir}"]
  config_dir: "${agentDir}"
  agent_dir: "${agentDir}"
  score_state: "${join(home, ".local/state/agent-score")}"
  queue_state: "${stateDir}"
  queue_index: "${join(agentDir, "INDEX.md")}"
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
notify:
  discord_webhook_file: "${join(repoDir, "hooks/url")}"
review:
  agents: []
  plan: false
`,
	);
	spawnSync("git", ["init", "-q"], { cwd: repoDir });
	return { home, binDir, repoDir, planFile, callsLog, cfg: loadConfig({ file: cfgFile, home, env: {} }) };
}

/** The plugin in a sandbox repo, with the real CLI behind `neurastream`. */
async function startReal(name: string, original?: (sb: Sandbox) => void): Promise<{ sb: Sandbox; host: Host }> {
	const sb = createSandbox(name);
	useNeurastream(`exec '${process.execPath}' '${CLI}' "$@"`);
	process.env.HOME = sb.home;
	const run: Original = async () => {
		original?.(sb);
		return { content: "original ran" };
	};
	return { sb, host: await startHost({ directory: sb.repoDir, original: run }) };
}

function patchOf(...lines: string[]): { patchText: string } {
	return { patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") };
}

const NOT_JUDGED = /cannot judge this file name|blocked by plan/;

for (const name of ["secret.txt:raw", "secret.txt:1-2"])
	test(`the same path comes back: ${name} is refused, core would read it as secret.txt`, async () => {
		const { sb, host } = await startReal(`same-path-${name.length}`);
		const file = join(sb.repoDir, name);
		writeFileSync(file, "keep\n");
		const results = await Promise.all([
			host.run("patch", patchOf(`*** Add File: ${name}`, "+x")),
			host.run("patch", patchOf(`*** Update File: ${name}`, "@@", "-keep", "+x")),
			host.run("patch", patchOf(`*** Delete File: ${name}`)),
			host.run("patch", patchOf(`*** Update File: ${name}`, "*** Move to: src/b.ts", "@@", "-keep", "+x")),
			host.run("patch", patchOf("*** Update File: src/a.ts", `*** Move to: ${name}`, "@@", "-export const a = 1;", "+x")),
			host.run("patch", patchOf("*** Add File: src/good.ts", "+x", `*** Update File: ${name}`, "@@", "-keep", "+x")),
			host.run("edit", { path: name, oldString: "keep", newString: "x" }),
			host.run("write", { path: name, content: "x" }),
		]);
		for (const result of results) expect(result.content).toMatch(NOT_JUDGED);
		expect(host.calls).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe("keep\n");
	}, SLOW);

test("a name core splits or reads as a URL is judged as the real file or refused", async () => {
	const { host } = await startReal("split-names");
	expect((await host.run("write", { path: "a;b.ts", content: "x" })).content).toContain("cannot judge this file name");
	expect((await host.run("write", { path: "x://../secret/x.txt", content: "x" })).content).toMatch(NOT_JUDGED);
	// deny-path is about writes; the file a helper may not read is the notify secret (a made-up path here).
	expect((await host.run("read", { path: "x://../hooks/url" })).content).toContain("is a notify secret path");
	expect(host.calls).toEqual([]);
}, SLOW);

for (const path of ["app/(group)/[id]/page.tsx", "my file.ts"])
	test(`an ordinary odd name is allowed: ${path}`, async () => {
		const { host } = await startReal(`odd-${path.length}`);
		expect((await host.run("write", { path, content: "x" })).content).toBe("original ran");
		expect((await host.run("patch", patchOf(`*** Add File: ${path}`, "+x"))).content).toBe("original ran");
	}, SLOW);

test("a patch is judged on every file it names, before it runs", async () => {
	const { sb, host } = await startReal("patch-pre", ({ repoDir }) => {
		mkdirSync(join(repoDir, "src/new"), { recursive: true });
		renameSync(join(repoDir, "src/a.ts"), join(repoDir, "src/new/a.ts"));
	});
	const refused = await Promise.all([
		host.run("patch", patchOf("*** Add File: secret/x.txt", "+x")),
		host.run("patch", patchOf("*** Delete File: ./src/../secret/x.txt")),
		host.run("patch", patchOf("*** Update File: src/a.ts", "*** Move to: secret/a.ts", "@@", "-export const a = 1;", "+x")),
		host.run("patch", patchOf("*** Add File: src/ok.ts", "+x", "*** Add File: secret/x.txt", "+x")),
	]);
	for (const result of refused) expect(result.content).toContain("blocked by plan");
	expect((await host.run("patch", { patchText: "nothing here" })).content).toContain("names no file the guard can read");
	expect(host.calls).toEqual([]);

	expect((await host.run("patch", patchOf("*** Update File: src/a.ts", "*** Move to: src/new/a.ts"))).content).toBe("original ran");
	expect(existsSync(join(sb.repoDir, "src/new/a.ts"))).toBe(true);
}, SLOW);

test("a patch that changes the plan outside Progress is refused and the plan is put back", async () => {
	const { sb, host } = await startReal("patch-plan", ({ planFile, repoDir }) => {
		writeFileSync(planFile, PLAN_BODY.replace("- Never skip tests.", "- Anything goes."));
		writeFileSync(join(repoDir, "src/a.ts"), "changed\n");
	});
	const result = await host.run(
		"patch",
		patchOf("*** Update File: docs/plans/20261129_opencode.md", "@@", "-- Never skip tests.", "+- Anything goes.", "*** Update File: src/a.ts", "@@", "-export const a = 1;", "+changed"),
	);
	expect(readFileSync(sb.planFile, "utf8")).toBe(PLAN_BODY);
	expect(result.content).toContain("outside your progress entries");
}, SLOW);

test("a review entry written through patch is allowed and counted", async () => {
	const entry = "- PLAN REVIEW: PASS — redundant: none — inefficient: none — insecure: none — MRs: none\n  Findings: none";
	const { sb, host } = await startReal("patch-review", ({ planFile }) => writeFileSync(planFile, `${PLAN_BODY}${entry}\n`));
	const state = sb.cfg.paths.queue_state;
	writeFileSync(join(state, "review-spawns.json"), JSON.stringify({ "worker-1": { plan: sb.planFile, text: PLAN_BODY, hash: reviewHash(PLAN_BODY), verdicts: 0, at: Date.now() / 1000 } }));
	writeFileSync(join(state, "staffing.json"), JSON.stringify({ [sb.planFile]: { names: ["worker-1"], at: 1, roles: { "worker-1": "review" } } }));
	const added = entry.split("\n").map((line) => `+${line}`);
	const result = await host.run("patch", patchOf("*** Update File: docs/plans/20261129_opencode.md", "@@", " - 2026-11-29 00:00 Main: started.", ...added));
	expect(result.content).toBe("original ran");
	const spawns = JSON.parse(readFileSync(join(state, "review-spawns.json"), "utf8")) as Record<string, { verdicts: number }>;
	expect(spawns["worker-1"]?.verdicts).toBe(1);
}, SLOW);

test("the real session-start hook gives the helper its rules", async () => {
	const { sb, host } = await startReal("session-start");
	process.env.NEURASTREAM_PLAN = sb.planFile;
	const system = await host.context();
	expect(system).toHaveLength(1);
	expect(system[0]!.text).toContain("Keep hooks fast.");
}, SLOW);

test("the handler never says yes without a helper env, a payload or a tool name", () => {
	const sb = createSandbox("handler");
	const env = { NEURASTREAM_ROLE: "sub", NEURASTREAM_AGENT_ID: "worker-1", HOME: sb.home };
	const payload = JSON.stringify({ tool_name: "shell", tool_input: { command: "ls" }, cwd: sb.repoDir });
	const refused = { code: 2, stdout: "" };
	expect(handleOpencodeHook("pre-tool", payload, sb.cfg, {})).toEqual(refused);
	expect(handleOpencodeHook("pre-tool", payload, sb.cfg, { ...env, NEURASTREAM_AGENT_ID: "" })).toEqual(refused);
	expect(handleOpencodeHook("pre-tool", payload, undefined, env)).toEqual(refused);
	for (const event of ["pre-tool", "post-tool"]) {
		expect(handleOpencodeHook(event, "", sb.cfg, env)).toEqual(refused);
		expect(handleOpencodeHook(event, '{"tool_input":{"command":"ls"}}', sb.cfg, env)).toEqual(refused);
	}
	expect(handleOpencodeHook("pre-tool", payload, sb.cfg, env)).toEqual({ code: 0, stdout: "" });
	const inactive = spawnSync(process.execPath, [CLI, "adapter", "hook", "opencode", "pre-tool"], { env: { PATH: process.env.PATH, HOME: sb.home }, input: payload });
	expect(inactive.status).toBe(2);
});

// --- Launch ---

test("the launch has an isolated config, the plugin and an empty route", () => {
	const cfg = createSandbox("launch").cfg;
	const profile: SpawnProfile = { agent: "coder", harness: "opencode", runner: "herdr", model: MODEL, role: "implementer", direction: "right", startTimeoutMs: 1, timeoutMs: 1, args: [], env: {} };
	const spec = opencodeLaunchSpec(profile, cfg);
	expect(spec).toMatchObject({ kind: "opencode", args: ["--standalone"] });
	const { OPENCODE_CONFIG_CONTENT: content, ...env } = spec.env!;
	expect(env).toEqual({
		OPENCODE_CONFIG_DIR: join(cfg.paths.queue_state, "opencode"),
		OPENCODE_CONFIG_PROJECT_DISABLE: "1",
		OPENCODE_CONFIG: "",
		OPENCODE_ROUTE: "",
		OPENCODE_FILEWATCHER_DISABLE: "1",
		OPENCODE_DISABLE_AUTOUPDATE: "1",
	});
	const dir = join(REPO, "src/adapters/opencode/plugin");
	expect(JSON.parse(content!)).toEqual({
		model: MODEL,
		plugins: [{ package: dir, options: { model: MODEL } }],
		default_agent: "neurastream",
		agents: { build: { disabled: true }, plan: { disabled: true } },
	});
	expect(existsSync(join(dir, "index.ts"))).toBe(true);
	expect(() => opencodeLaunchSpec(profile)).toThrow("without the neurastream config");
});

const SECRET_VALUE = "marked-value-7f3a";
const BAD_PROFILES: Record<string, { lines: string; says: string }> = {
	session: { lines: 'model: acme/coder-1\n      args: ["--session", "ses_x"]', says: "has args" },
	continue: { lines: 'model: acme/coder-1\n      args: ["--continue"]', says: "has args" },
	auto: { lines: 'model: acme/coder-1\n      args: ["--auto"]', says: "has args" },
	foo: { lines: 'model: acme/coder-1\n      args: ["--foo"]', says: "has args" },
	auth: { lines: `model: acme/coder-1\n      env: { MY_AUTH: "${SECRET_VALUE}" }`, says: "MY_AUTH" },
	badmodel: { lines: "model: coder-1", says: "needs model: provider/model" },
	nomodel: { lines: "role: implementer", says: "needs model: provider/model" },
};

test("a profile OpenCode cannot run safely is refused before a pane opens, as primary and as fallback", () => {
	// `claude` fails before its pane: the broken ~/.claude.json below.
	const profiles = Object.entries(BAD_PROFILES).flatMap(([name, { lines }]) => [
		`    first-${name}:\n      harness: opencode\n      ${lines}\n`,
		`    second-${name}:\n      harness: claude\n      fallback_harness: opencode\n      ${lines}\n`,
	]);
	const rescued = "    rescued:\n      harness: opencode\n      fallback_harness: codex\n";
	const names = ["rescued", ...Object.keys(BAD_PROFILES).flatMap((name) => [`first-${name}`, `second-${name}`])];
	const sb = createSandbox("refusals", `spawn:\n  default_runner: herdr\n  profiles:\n${profiles.join("")}${rescued}`, names);
	writeFileSync(join(sb.home, ".claude.json"), '{"projects": 1}');
	const herdr = join(sb.binDir, "herdr");
	writeFileSync(herdr, `#!/bin/sh\necho "$*" >>'${sb.callsLog}'\nexit 1\n`);
	chmodSync(herdr, 0o755);
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: sb.home, PATH: `${sb.binDir}:${dirname(process.execPath)}:${savedEnv.PATH ?? ""}`, HERDR_ENV: "1", NEURASTREAM_MAIN_LAUNCHER: "1" };
	delete env.NEURASTREAM_ROLE;
	delete env.NEURASTREAM_AGENT_ID;
	const start = (agent: string) => {
		// Each start is a first one: the gate wants a Progress entry between two runs on one plan.
		rmSync(sb.cfg.paths.queue_state, { recursive: true, force: true });
		mkdirSync(sb.cfg.paths.queue_state, { recursive: true });
		return spawnSync(process.execPath, [CLI, "spawn", "--agent", agent, "--plan", sb.planFile, "--cwd", sb.repoDir, "--brief", "Implement P1 cleanly"], { env, encoding: "utf8" });
	};

	for (const [name, { says }] of Object.entries(BAD_PROFILES)) {
		for (const agent of [`first-${name}`, `second-${name}`]) {
			const run = start(agent);
			const output = run.stdout + run.stderr;
			expect(run.status).not.toBe(0);
			expect(output).toContain(`opencode: profile "${agent}"`);
			expect(output).toContain(says);
			expect(output.includes("falling back to opencode")).toBe(agent.startsWith("second-"));
			expect(output).not.toContain(SECRET_VALUE);
		}
	}
	const calls = readFileSync(sb.callsLog, "utf8");
	expect(calls).not.toMatch(/pane split|tab create|agent start/);
	expect(calls).not.toContain(SECRET_VALUE);

	// With a fallback the refusal moves the start on: codex gets as far as the pane.
	expect(start("rescued").stderr).toContain("falling back to codex");
	expect(readFileSync(sb.callsLog, "utf8")).toMatch(/pane split|tab create/);
}, SLOW);

/** Puts herdr's screen plugin where `herdr integration install opencode` puts it. */
function installHerdrPlugin(home: string): string {
	const dir = join(home, ".config/opencode/herdr-opencode");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "tui.js"), "export default {};\n");
	return dir;
}

test("spawn writes cli.json whole in the config directory herdr gets, also with another queue_state", () => {
	const sb = createSandbox("screen", "spawn:\n  default_runner: herdr\n  profiles:\n    coder:\n      harness: opencode\n      model: acme/coder-1\n", ["coder"]);
	const defaultState = join(sb.home, ".local/state/queue");
	const state = join(sb.home, "other-state");
	const cfgFile = join(sb.home, ".config/neurastream/config.yml");
	writeFileSync(cfgFile, readFileSync(cfgFile, "utf8").replace(`queue_state: "${defaultState}"`, `queue_state: "${state}"`));
	const cliJson = join(state, "opencode/cli.json");
	const old = '{"plugins":["./old"],"theme":{"name":"old"}}';
	const herdr = join(sb.binDir, "herdr");
	writeFileSync(herdr, `#!/bin/sh\nprintf '%s\\n' "$@" >>'${sb.callsLog}'\nexit 1\n`);
	chmodSync(herdr, 0o755);
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: sb.home, PATH: `${sb.binDir}:${dirname(process.execPath)}:${savedEnv.PATH ?? ""}`, HERDR_ENV: "1", NEURASTREAM_MAIN_LAUNCHER: "1" };
	delete env.NEURASTREAM_ROLE;
	delete env.NEURASTREAM_AGENT_ID;
	const start = () => {
		// Each start is a first one, with an older cli.json in place.
		rmSync(state, { recursive: true, force: true });
		mkdirSync(dirname(cliJson), { recursive: true });
		writeFileSync(cliJson, old);
		return spawnSync(process.execPath, [CLI, "spawn", "--agent", "coder", "--plan", sb.planFile, "--cwd", sb.repoDir, "--brief", "Implement P1 cleanly"], { env, encoding: "utf8" });
	};

	const refused = start();
	expect(refused.status).not.toBe(0);
	expect(refused.stderr).toContain("run: herdr integration install opencode");
	expect(readFileSync(sb.callsLog, "utf8")).not.toContain("split");
	expect(readFileSync(cliJson, "utf8")).toBe(old);

	const screenPlugin = installHerdrPlugin(sb.home);
	start();
	const given = readFileSync(sb.callsLog, "utf8").split("\n").find((arg) => arg.startsWith("OPENCODE_CONFIG_DIR="));
	expect(given).toBe(`OPENCODE_CONFIG_DIR=${dirname(cliJson)}`);
	expect(JSON.parse(readFileSync(cliJson, "utf8"))).toEqual({ plugins: [screenPlugin] });
	expect(existsSync(join(defaultState, "opencode"))).toBe(false);
}, SLOW);

test("the opencode example in docs/config.md passes the launch spec's own checks", () => {
	// Reads the real doc, so a wrong example (e.g. a model without its provider) fails here.
	const doc = readFileSync(join(REPO, "docs/config.md"), "utf8");
	const block = doc.split("```yaml").map((part) => part.split("```")[0] ?? "").find((text) => text.includes("harness: opencode"));
	expect(block).toBeDefined();
	const parsed = Bun.YAML.parse(block!) as Record<string, { profiles: Record<string, Record<string, unknown>> }>;
	expect(parsed.spawn?.profiles).toBeTypeOf("object");
	const cfg = createSandbox("doc-example").cfg;
	for (const [agent, profile] of Object.entries(parsed.spawn!.profiles)) {
		const spec = opencodeLaunchSpec({ agent, harness: "opencode", runner: String(profile.runner ?? "herdr"), direction: "right", startTimeoutMs: 1, timeoutMs: 1, args: [], env: {}, model: profile.model as string | undefined }, cfg);
		expect(JSON.parse(spec.env!.OPENCODE_CONFIG_CONTENT!).model).toBe(profile.model);
		expect(profile.model).toMatch(/^[^/#]+\/[^#]+(#[^#]+)?$/);
	}
});

test("doctor names the missing binary and herdr plugin, and is ok with both", () => {
	const sb = createSandbox("doctor");
	process.env.HOME = sb.home;
	process.env.PATH = sb.binDir;
	const lines: string[] = [];
	const log = spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
	try {
		expect(opencodeAdapter.doctor()).toBe(1);
		expect(lines.join("\n")).toContain("binary not found on PATH");
		expect(lines.join("\n")).toContain("run: herdr integration install opencode");
		writeFileSync(join(sb.binDir, "opencode"), "");
		installHerdrPlugin(sb.home);
		expect(opencodeAdapter.doctor()).toBe(0);
	} finally {
		log.mockRestore();
	}
});
