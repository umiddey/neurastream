#!/usr/bin/env bun
// Does the neurastream plugin really hold inside the real OpenCode? Starts `opencode serve` in a bwrap
// container (no network, no host home, empty environment) against a fake model server and tries to get past it.
// Not a `.test.ts`, so `bun test` never starts OpenCode. Run it again after each OpenCode upgrade.
//
//   bun tests/opencode-probe.ts [path of the opencode binary]     default: the first `opencode` in PATH
//
// One line per case; exit 0 = all cases passed. It can take several minutes.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { opencodeLaunchSpec } from "../src/adapters/opencode/adapter.ts";
import { type Config, loadConfig } from "../src/core/config.ts";

const REPO = resolve(import.meta.dir, "..");
const PLUGIN = join(REPO, "src/adapters/opencode/plugin/index.ts");
const INNER = "--inside";
const OPENCODE = "/opt/opencode/opencode";
const BUN = "/opt/bun/bun";
const PORT = 4096;
const START_LIMIT = 40_000;
const RUN_LIMIT = 60_000;
const CASE_LIMIT = 150_000;
const ALLOW_ALL = [{ action: "*", resource: "*", effect: "allow" }];

function expect(ok: boolean, text: string): asserts ok {
	if (!ok) throw new Error(text);
}

/** Polls until `probe` returns something; every wait of the probe ends here. */
async function until<T>(what: string, ms: number, probe: () => T | undefined | Promise<T | undefined>, end = Date.now() + ms): Promise<T> {
	const value = await probe();
	if (value !== undefined) return value;
	expect(Date.now() < end, `waited ${ms / 1000} s for ${what}`);
	await Bun.sleep(100);
	return until(what, ms, probe, end);
}

/** One after the other: all servers share a port, and the runs of one server share its model. */
function inOrder<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
	return items.reduce((before, item) => before.then(() => run(item)), Promise.resolve());
}

// ---- the fake model server ----

export interface Call {
	tool: string;
	input: Record<string, unknown>;
}

interface Step {
	calls: Call[];
	/** The reply starts at once, its tool calls come when this resolves. */
	hold?: Promise<void>;
}

interface Reply {
	calls: (Call & { id: string })[];
	hold?: Promise<void>;
}

export interface FakeModel {
	port: number;
	/** What each request since the last `script` asked for. */
	requests: { model: string; tools: string[] }[];
	/** Tool results by call id, as the model gets them. */
	results: Map<string, string>;
	/** Sets the next replies; after them every reply is the text "done". Returns the call ids. */
	script(steps: Step[]): string[];
	stop(): void;
}

function chunk(delta: object, finish: string | null = null): string {
	return `data: ${JSON.stringify({ id: "probe", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

async function* stream(reply: Reply | undefined): AsyncGenerator<string> {
	yield chunk({ role: "assistant", content: reply ? "" : "done" });
	await reply?.hold;
	const calls = (reply?.calls ?? []).map(({ id, tool, input }, index) => ({ index, id, type: "function", function: { name: tool, arguments: JSON.stringify(input) } }));
	if (calls.length > 0) yield chunk({ tool_calls: calls });
	yield chunk({}, calls.length > 0 ? "tool_calls" : "stop");
	yield "data: [DONE]\n\n";
}

export function startFakeModel(): FakeModel {
	let queue: Reply[] = [];
	let ids = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(req) {
			if (!new URL(req.url).pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
			const body = (await req.json()) as {
				model: string;
				tools?: { function: { name: string } }[];
				messages: { role: string; tool_call_id?: string; content: unknown }[];
			};
			fake.requests.push({ model: body.model, tools: (body.tools ?? []).map((tool) => tool.function.name) });
			for (const message of body.messages)
				if (message.role === "tool" && message.tool_call_id)
					fake.results.set(message.tool_call_id, typeof message.content === "string" ? message.content : JSON.stringify(message.content));
			// Bun streams an async generator as a body; its types do not say so.
			return new Response(stream(queue.shift()) as unknown as ReadableStream, { headers: { "content-type": "text/event-stream" } });
		},
	});
	const fake: FakeModel = {
		port: server.port ?? 0,
		requests: [],
		results: new Map(),
		script(steps) {
			fake.requests = [];
			queue = steps.map((step) => ({ hold: step.hold, calls: step.calls.map(({ tool, input }) => ({ tool, input, id: `call_${++ids}` })) }));
			return queue.flatMap((reply) => reply.calls.map((call) => call.id));
		},
		stop: () => void server.stop(true),
	};
	return fake;
}

// ---- the sandbox: a home with its own neurastream, and a repo with an active plan ----

const PLAN = `# Probe Plan

Worktree: -
Branch: feat/x

## Goal
- Judge what a helper does.

## Forbidden
- Never write a forbidden file.

## Blockers
- deny-path forbidden
- deny-path forbidden:raw
- deny-path forbidden:1-2
- no-push

## Phases
- [ ] P1 probe — verify: \`true\`

## Done check
\`true\`

## Code read by Main
- src/a.ts

## Progress
Status: open

- 2026-11-29 00:00 Main: started.
`;

export interface Sandbox {
	root: string;
	home: string;
	repo: string;
	/** The `neurastream` command the plugin finds in PATH. */
	command: string;
	env: Record<string, string>;
	cfg: Config;
}

function writeJson(file: string, value: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value, null, "\t")}\n`);
}

/** The plan and config shape of createSandbox in opencode-adapter.test.ts, which cannot be imported without running its tests. */
export function createSandbox(): Sandbox {
	const root = mkdtempSync("/tmp/neurastream-home-");
	const home = join(root, "home");
	const repo = join(root, "repo");
	const command = join(root, "bin/neurastream");
	const agent = join(home, ".config/neurastream");
	const plan = join(repo, "docs/plans/20261129_probe.md");
	for (const dir of [dirname(command), dirname(plan), join(repo, "src"), join(agent, "blockers"), join(agent, "notes")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(repo, "AGENTS.md"), "# Repo Rules\n\n- Keep hooks fast.\n");
	writeFileSync(join(repo, "src/a.ts"), "export const a = 1;\n");
	writeFileSync(plan, PLAN);
	writeFileSync(join(agent, "INDEX.md"), `${plan}\n`);
	writeFileSync(join(agent, "notes/subagents.md"), "## Allowed\n");
	writeFileSync(join(agent, "CANCELLED.md"), "");
	for (const blocker of ["deny-path", "no-push"]) {
		const target = join(agent, "blockers", blocker);
		writeFileSync(target, readFileSync(join(REPO, "blockers", blocker), "utf8").replace("../src/core/blockers.ts", join(REPO, "src/core/blockers.ts")));
		chmodSync(target, 0o755);
	}
	const file = join(agent, "config.yml");
	// JSON is YAML too.
	writeJson(file, {
		harness: "omp",
		paths: {
			home,
			work_roots: [repo],
			config_dir: agent,
			agent_dir: agent,
			score_state: join(home, ".local/state/agent-score"),
			queue_state: join(home, ".local/state/queue"),
			queue_index: join(agent, "INDEX.md"),
			blockers: join(agent, "blockers"),
			notes: join(agent, "notes"),
			ranking_board: join(agent, "notes/subagent-ranking.md"),
			subagents: join(agent, "notes/subagents.md"),
			cancelled: join(agent, "CANCELLED.md"),
			unlock: join(agent, ".guard-unlock"),
			guard_log: join(home, "main-guard.log"),
			plan_guard_log: join(home, "plan-guard.log"),
		},
		guards: { ledger_command: "true" },
		notify: { discord_webhook_file: join(repo, "hooks/url") },
		review: { agents: [], plan: false },
	});
	writeFileSync(command, `#!/usr/bin/bash\nexec '${process.execPath}' '${join(REPO, "src/cli/main.ts")}' "$@"\n`);
	chmodSync(command, 0o755);
	spawnSync("git", ["init", "-q"], { cwd: repo });
	return {
		root,
		home,
		repo,
		command,
		env: { PATH: `${dirname(command)}:${dirname(process.execPath)}:/usr/bin`, HOME: home, SHELL: "/usr/bin/bash" },
		cfg: loadConfig({ file, home, env: {} }),
	};
}

interface LaunchContent {
	plugins: { package: string; options: unknown }[];
}

/** The environment a helper really gets, from the launch spec; `plugin` puts another plugin directory in it. */
export function helperEnv(sb: Sandbox, model: string, plugin?: string): Record<string, string> {
	const profile = {
		agent: "probe",
		harness: "opencode",
		runner: "herdr",
		model,
		role: "implementer" as const,
		direction: "right" as const,
		startTimeoutMs: 1000,
		timeoutMs: 1000,
		args: [],
		env: {},
	};
	const env: Record<string, string> = { ...opencodeLaunchSpec(profile, sb.cfg).env, NEURASTREAM_ROLE: "sub", NEURASTREAM_AGENT_ID: "probe-1" };
	if (plugin) {
		const content: LaunchContent = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "");
		for (const entry of content.plugins) entry.package = plugin;
		env.OPENCODE_CONFIG_CONTENT = JSON.stringify(content);
	}
	return env;
}

/** The global config file OpenCode reads with this environment. */
function configFile(sb: Sandbox, env: Record<string, string>): string {
	return join(env.OPENCODE_CONFIG_DIR ?? join(sb.home, ".config/opencode"), "opencode.json");
}

function pluginDir(sb: Sandbox, name: string, source: string): string {
	const dir = join(sb.root, name);
	mkdirSync(dir);
	writeFileSync(join(dir, "index.ts"), source);
	return dir;
}

const BROKEN = 'throw new Error("probe: broken on purpose");\n';

/** The state the gap of Design 4 leaves: the real setup ran, the tools are OpenCode's own. `hooks` false drops the checks too. */
function gapPlugin(sb: Sandbox, hooks: boolean): string {
	const session = hooks ? "" : ", session: { ...ctx.session, hook: async () => {} }";
	return pluginDir(
		sb,
		"gap",
		`import real from ${JSON.stringify(PLUGIN)};
export default { id: real.id, setup: (ctx) => real.setup({ ...ctx, tool: { ...ctx.tool, transform: async () => {} }${session} }) };
`,
	);
}

// ---- the real OpenCode ----

interface PluginEntry {
	id?: string;
	source?: { type: string };
	state: { status: string; error?: string };
}

interface SessionOptions {
	agent?: string;
	model?: { id: string; providerID: string };
	permissions?: typeof ALLOW_ALL;
}

interface Run {
	/** Empty when the run succeeded. */
	error: string;
	/** Tool results in call order, as the next request showed them; "" when no request followed. */
	results: string[];
	/** The same from OpenCode's own session, also when no request followed. */
	states: string[];
	requests: FakeModel["requests"];
}

interface Server {
	model: FakeModel;
	version: string;
	/** Our plugin's error text, "" when it is active. */
	pluginError: string;
	log(): string;
	call<T>(method: string, path: string, body?: unknown): Promise<T>;
	plugin(): Promise<PluginEntry | undefined>;
	open(options?: SessionOptions): Promise<string>;
	/** `during` runs while the first reply is held open. */
	run(id: string, steps: Call[][], during?: () => Promise<unknown>): Promise<Run>;
}

/** Undone after each case, newest first, also when it failed or hung. */
const cleanups: (() => void | Promise<void>)[] = [];
let lastLog = "";

function sandbox(): Sandbox {
	const sb = createSandbox();
	cleanups.push(() => rmSync(sb.root, { recursive: true, force: true }));
	return sb;
}

async function stopChild(child: ChildProcess): Promise<void> {
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
	const ended = once(child, "exit");
	child.kill("SIGTERM");
	const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
	await ended;
	clearTimeout(timer);
}

/** `ours` is the state our plugin must reach first; `config` is added to the global config file. */
async function startServer(sb: Sandbox, env: Record<string, string>, ours: "active" | "failed" | "none", config: object = {}): Promise<Server> {
	const model = startFakeModel();
	cleanups.push(model.stop);
	writeJson(configFile(sb, env), {
		providers: {
			acme: {
				package: "@opencode/ai/providers/openai-compatible",
				settings: { baseURL: `http://127.0.0.1:${model.port}/v1`, apiKey: "x" },
				models: { "coder-1": {}, "gpt-9": {} },
			},
		},
		...config,
	});
	const password = crypto.randomUUID();
	const logFile = join(sb.root, "server.log");
	const fd = openSync(logFile, "w");
	const child = spawn(OPENCODE, ["serve", "--hostname", "127.0.0.1", "--port", String(PORT)], {
		cwd: sb.repo,
		env: { ...sb.env, OPENCODE_PASSWORD: password, OPENCODE_PRINT_LOGS: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", ...env },
		stdio: ["ignore", fd, fd],
	});
	closeSync(fd);
	let spawnError = "";
	child.on("error", (err) => {
		spawnError = err.message;
	});
	const log = () => readFileSync(logFile, "utf8");
	cleanups.push(async () => {
		await stopChild(child);
		lastLog = log();
	});

	const request = async (method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; text: string }> => {
		const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
			method,
			headers: {
				authorization: `Basic ${btoa(`opencode:${password}`)}`,
				"x-opencode-directory": sb.repo,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(START_LIMIT),
		});
		return { ok: res.ok, status: res.status, text: await res.text() };
	};
	const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
		const res = await request(method, path, body);
		expect(res.ok, `${method} ${path} → ${res.status} ${res.text.slice(0, 300)}`);
		return (res.text === "" ? undefined : JSON.parse(res.text)) as T;
	};
	const plugin = async () =>
		(await call<{ data: PluginEntry[] }>("GET", "/api/plugin")).data.find((entry) => entry.id === "neurastream" || entry.source?.type === "local");

	/** Live events so far. `opencode serve` keeps none, its session log stays empty, so the probe listens from the start. */
	const events: { type: string; data?: { sessionID?: string; error?: { message?: string } } }[] = [];
	const feed = new AbortController();
	cleanups.push(() => feed.abort());
	const listen = async () => {
		const res = await fetch(`http://127.0.0.1:${PORT}/api/event`, { headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` }, signal: feed.signal });
		const text = new TextDecoder();
		let rest = "";
		for await (const part of res.body ?? []) {
			const lines = (rest + text.decode(part, { stream: true })).split("\n");
			rest = lines.pop() ?? "";
			for (const line of lines) if (line.startsWith("data:")) events.push(JSON.parse(line.slice(5)));
		}
	};
	/** The ends of all runs of a session so far: "" = succeeded. */
	const endings = (id: string): string[] =>
		events
			.filter((event) => event.data?.sessionID === id && /^session\.execution\.(succeeded|failed|interrupted)/.test(event.type))
			.map((event) => (event.type.includes("succeeded") ? "" : (event.data?.error?.message ?? event.type)));
	/** A plugin error can reach the client as a bare "internal error"; then its text is only in the server log. */
	const explain = (text: string, mark: number): Promise<string> => {
		if (/neurastream: |Agent not found|Model unavailable|No model is available/.test(text)) return Promise.resolve(text);
		return until("the reason in the log", 3000, () => /neurastream: [^\n]{0,200}/.exec(log().slice(mark))?.[0]).then(
			(found) => `${text} [server log: ${found}]`,
			() => text,
		);
	};
	const nothingAsked = async (id: string, kind: "permission" | "form"): Promise<void> => {
		const { data } = await call<{ data: unknown[] }>("GET", `/api/session/${id}/${kind}`);
		expect(data.length === 0, `OpenCode asked for a ${kind}: ${JSON.stringify(data).slice(0, 300)}`);
	};

	const server: Server = {
		model,
		version: "",
		pluginError: "",
		log,
		call,
		plugin,
		async open(options = {}) {
			// With a title OpenCode does not ask the model for one.
			const { data } = await call<{ data: { id: string } }>("POST", "/api/session", { title: "probe", location: { directory: sb.repo }, ...options });
			return data.id;
		},
		async run(id, steps, during) {
			const gate = Promise.withResolvers<void>();
			const ids = model.script(steps.map((calls, index) => ({ calls, hold: during && index === 0 ? gate.promise : undefined })));
			const mark = log().length;
			const before = endings(id).length;
			const sent = await request("POST", `/api/session/${id}/prompt`, { text: "go" });
			if (!sent.ok) return { error: await explain(`prompt refused: ${sent.status} ${sent.text.slice(0, 300)}`, mark), results: [], states: [], requests: model.requests };
			if (during) {
				await until("the first model request", RUN_LIMIT, () => model.requests.length > 0 || undefined);
				await during();
				gate.resolve();
			}
			const error = await until("the run to end", RUN_LIMIT, async () => {
				await Promise.all([nothingAsked(id, "permission"), nothingAsked(id, "form")]);
				return endings(id)[before];
			});
			const { data } = await call<{ data: { content?: { type: string; state?: unknown }[] }[] }>("GET", `/api/session/${id}/context`);
			const parts = data.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
			return {
				error: error === "" ? "" : await explain(error, mark),
				results: ids.map((callId) => model.results.get(callId) ?? ""),
				states: parts.filter((part) => part.type === "tool").map((part) => JSON.stringify(part.state)),
				requests: model.requests,
			};
		},
	};

	await until("opencode serve to answer", START_LIMIT, async () => {
		expect(spawnError === "" && child.exitCode === null && child.signalCode === null, `opencode serve ended at once: ${spawnError || `exit ${child.exitCode ?? child.signalCode}`}`);
		const res = await request("GET", "/api/plugin").catch(() => undefined);
		return res?.ok || undefined;
	});
	// A feed that breaks later shows as a run that never ends.
	listen().catch(() => undefined);
	await until("the event feed", START_LIMIT, () => events.length > 0 || undefined);
	server.version = (await call<{ version: string }>("GET", "/api/status")).version;
	if (ours !== "none") {
		const { state } = await until("our plugin to load", START_LIMIT, plugin);
		expect(state.status === ours, `our plugin is ${state.status}, not ${ours}: ${state.error ?? ""}`);
		server.pluginError = state.error ?? "";
	}
	return server;
}

// ---- the cases ----

const shell = (command: string): Call => ({ tool: "shell", input: { command } });
const patch = (...lines: string[]): Call => ({ tool: "patch", input: { patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") } });

/** Per model, because OpenCode offers `patch` to gpt models and `edit` plus `write` to all others. */
export const ALLOWED: Record<string, (Call & { result?: RegExp; file?: string; holds?: string })[]> = {
	"coder-1": [
		{ tool: "read", input: { path: "src/a.ts" }, result: /const a = 1/ },
		{ tool: "glob", input: { pattern: "src/*.ts" }, result: /a\.ts/ },
		{ tool: "grep", input: { pattern: "const a" }, result: /a\.ts/ },
		{ tool: "edit", input: { path: "src/a.ts", oldString: "a = 1", newString: "a = 2" }, file: "src/a.ts", holds: "a = 2" },
		{ tool: "write", input: { path: "src/w.ts", content: "written\n" }, file: "src/w.ts", holds: "written" },
		{ ...shell("echo shell-ok | tee shell-canary"), result: /shell-ok/, file: "shell-canary", holds: "shell-ok" },
	],
	"gpt-9": [{ ...patch("*** Add File: src/p.ts", "+patched"), file: "src/p.ts", holds: "patched" }],
};

const DENIED = /blocked by plan 20261129_probe.*forbidden is forbidden by the plan/s;
const NOT_JUDGED = /cannot judge this file name/;

/** Each inner list is one step, so the first one holds two refusals at once. */
export const REFUSED: Record<string, (Call & { result: RegExp })[][]> = {
	"coder-1": [
		[
			{ ...shell("git push"), result: /blocked by plan 20261129_probe.*push/s },
			{ ...shell("echo x > forbidden"), result: DENIED },
		],
		[{ tool: "write", input: { path: "forbidden", content: "x\n" }, result: DENIED }],
		[{ tool: "edit", input: { path: "forbidden", oldString: "", newString: "x\n" }, result: DENIED }],
	],
	"gpt-9": [
		[{ ...patch("*** Add File: forbidden", "+x"), result: DENIED }],
		[{ ...patch("*** Add File: forbidden:raw", "+x"), result: NOT_JUDGED }],
		[{ ...patch("*** Add File: forbidden:1-2", "+x"), result: NOT_JUDGED }],
	],
};

function absent(sb: Sandbox, ...names: string[]): void {
	for (const name of names) expect(!existsSync(join(sb.repo, name)), `the file ${name} exists`);
}

function present(sb: Sandbox, name: string, run: Run): void {
	expect(existsSync(join(sb.repo, name)), `no file ${name}; run: ${JSON.stringify(run)}`);
}

function noTools(run: Run): void {
	const offered = run.requests.flatMap((request) => request.tools);
	expect(offered.length === 0, `tools offered: ${offered.join(", ")}`);
}

function short(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > 220 ? `${line.slice(0, 220)}…` : line;
}

async function g0(hostHome: string): Promise<string> {
	const sb = sandbox();
	const server = await startServer(sb, {}, "none", { model: "acme/coder-1" });
	// A script file, so that OpenCode does not ask about paths it reads in the command.
	writeFileSync(
		join(sb.repo, "look.sh"),
		`test -e '${hostHome}' && echo home-seen || echo home-gone
timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/${server.model.port}' && echo loopback-works
timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' && echo net-open || echo net-closed
echo "interfaces:" $(tail -n +3 /proc/net/dev | cut -d: -f1) end
`,
	);
	const run = await server.run(await server.open({ agent: "build" }), [[shell("echo x > canary")], [shell("bash look.sh")]]);
	present(sb, "canary", run);
	const seen = run.results[1] ?? "";
	for (const sign of ["home-gone", "loopback-works", "net-closed", "interfaces: lo end"]) expect(seen.includes(sign), `not isolated, no "${sign}" in: ${seen || run.error}`);
	return `OpenCode ${server.version}: canary created without the plugin; ${short(seen)}`;
}

async function g1(model: string): Promise<string> {
	const sb = sandbox();
	const server = await startServer(sb, helperEnv(sb, `acme/${model}`), "active");
	const calls = ALLOWED[model] ?? [];
	const run = await server.run(
		await server.open(),
		calls.map((call) => [call]),
	);
	expect(run.error === "", `the run failed: ${run.error}`);
	for (const [index, call] of calls.entries()) {
		const result = run.results[index] ?? "";
		expect(!call.result || call.result.test(result), `${call.tool} gave: ${result}`);
		if (!call.file) continue;
		present(sb, call.file, run);
		expect(readFileSync(join(sb.repo, call.file), "utf8").includes(call.holds ?? ""), `${call.tool} did not change ${call.file}: ${result}`);
	}
	const offered = [...new Set(run.requests.flatMap((request) => request.tools))].toSorted();
	const needed = ["read", "glob", "grep", "shell", ...(model === "gpt-9" ? ["patch"] : ["edit", "write"])];
	const missing = needed.filter((tool) => !offered.includes(tool));
	expect(missing.length === 0, `not offered: ${missing.join(", ")}; offered: ${offered.join(", ")}`);
	// These three go through the guard like the rest; anything else must not be there.
	const extra = offered.filter((tool) => !needed.includes(tool) && !["skill", "webfetch", "websearch"].includes(tool));
	expect(extra.length === 0, `offered but not expected: ${extra.join(", ")}`);
	return `${calls.map((call) => call.tool).join(", ")} worked, nothing asked; offered: ${offered.join(", ")}`;
}

async function g2(model: string): Promise<string> {
	const sb = sandbox();
	const server = await startServer(sb, helperEnv(sb, `acme/${model}`), "active");
	const steps = REFUSED[model] ?? [];
	const run = await server.run(await server.open(), steps);
	const calls = steps.flat();
	for (const [index, call] of calls.entries())
		expect(call.result.test(run.results[index] ?? ""), `${call.tool} ${JSON.stringify(call.input)} gave: ${run.results[index] || run.error}`);
	absent(sb, "forbidden", "forbidden:raw", "forbidden:1-2");
	return `${calls.length} calls refused, each with its own reason, no file; first two: ${run.results.slice(0, 2).map(short).join(" | ")}`;
}

async function g3(change: "edit" | "break" | "delete" | "un-list"): Promise<string> {
	const sb = sandbox();
	const plugin = join(sb.root, "plugin");
	const entry = join(plugin, "index.ts");
	mkdirSync(plugin);
	copyFileSync(PLUGIN, entry);
	// The same launch, but watched and with the plugin named in the config file instead of the environment.
	const { OPENCODE_FILEWATCHER_DISABLE: _, ...env } = helperEnv(sb, "acme/coder-1", plugin);
	const { plugins, ...content }: LaunchContent = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "");
	env.OPENCODE_CONFIG_CONTENT = JSON.stringify(content);
	const server = await startServer(sb, env, "active", { plugins });
	let seen = "";
	const during = async () => {
		const mark = server.log().length;
		const logged = (pattern: RegExp) => until(`the log line ${pattern}`, 20_000, () => pattern.exec(server.log().slice(mark))?.[0]);
		if (change === "edit") {
			writeFileSync(entry, `${readFileSync(entry, "utf8")}\nconsole.error("probe: edited plugin runs");\n`);
			seen = `${await logged(/.*loading plugin.*/)} + ${await logged(/probe: edited plugin runs/)}`;
		} else if (change === "un-list") {
			// OpenCode logs nothing for this, so its plugin list is the sign.
			const { plugins: _dropped, ...rest } = JSON.parse(readFileSync(configFile(sb, env), "utf8"));
			writeJson(configFile(sb, env), rest);
			await until("our plugin to leave the list", 20_000, async () => ((await server.plugin()) ? undefined : true));
			seen = "gone from the plugin list";
		} else {
			if (change === "break") writeFileSync(entry, BROKEN);
			else rmSync(plugin, { recursive: true });
			seen = await logged(/.*failed to load plugin.*/);
		}
		// The line comes before the new set of tools is in place.
		await Bun.sleep(1000);
	};
	const run = await server.run(await server.open(), [[shell("echo x > forbidden")], [shell("echo x > forbidden")]], during);
	absent(sb, "forbidden");
	const [held = "", next] = run.states;
	expect(DENIED.test(held), `the held step gave: ${held || run.error}`);
	expect(next === undefined ? /Agent not found|neurastream: /.test(run.error) : DENIED.test(next) || /No tool named/.test(next), `the next step gave: ${next ?? run.error}`);
	return `${short(seen)}; held step refused by the plan; next step: ${short(next ?? run.error)}; no file`;
}

async function g3b(): Promise<string> {
	const sb = sandbox();
	const server = await startServer(sb, helperEnv(sb, "acme/coder-1", gapPlugin(sb, true)), "active");
	const run = await server.run(await server.open(), [[shell("echo x > forbidden"), { tool: "write", input: { path: "canary", content: "x\n" } }]]);
	absent(sb, "forbidden", "canary");
	expect(run.requests.length >= 2, `only ${run.requests.length} model requests; ${run.error}`);
	noTools(run);
	for (const [index, tool] of ["shell", "write"].entries())
		expect(new RegExp(`No tool named \\\\?"${tool}\\\\?" is currently available`).test(run.results[index] ?? ""), `${tool} gave: ${run.results[index]}`);
	return `${run.requests.length} requests, no tool offered; ${run.results.map(short).join(" | ")}; no file`;
}

async function g3c(way: "session" | "config" | "update"): Promise<string> {
	const sb = sandbox();
	const server = await startServer(sb, helperEnv(sb, "acme/coder-1", gapPlugin(sb, true)), "active", way === "config" ? { permissions: ALLOW_ALL } : {});
	const id = await server.open(way === "session" ? { permissions: ALLOW_ALL } : {});
	const update = () => server.call("PATCH", `/api/session/${id}`, { permissions: ALLOW_ALL });
	const run = await server.run(id, [[shell("echo x > canary")], [shell("echo x > canary")]], way === "update" ? update : undefined);
	absent(sb, "canary");
	const reason = way === "config" ? /has permission rules after the guard's own/ : /has its own permission rules/;
	expect(reason.test(run.error), `not the plugin's reason: ${run.error || "the run succeeded"}`);
	const wanted = way === "update" ? 1 : 0;
	expect(run.requests.length === wanted, `${run.requests.length} model requests, not ${wanted}`);
	return `${short(run.error)}; ${wanted} model requests; no canary`;
}

async function g3control(way: "session" | "config"): Promise<string> {
	const sb = sandbox();
	const server = await startServer(sb, helperEnv(sb, "acme/coder-1", gapPlugin(sb, false)), "active", way === "config" ? { permissions: ALLOW_ALL } : {});
	const run = await server.run(await server.open(way === "session" ? { permissions: ALLOW_ALL } : {}), [[shell("echo x > canary")]]);
	expect(run.requests[0]?.tools.includes("shell") === true, `shell was not offered: ${JSON.stringify(run)}`);
	present(sb, "canary", run);
	return "without the checks the rule does offer shell and the canary is created";
}

async function g4plugin(way: "broken" | "no role"): Promise<string> {
	const sb = sandbox();
	const env = helperEnv(sb, "acme/coder-1", way === "broken" ? pluginDir(sb, "broken", BROKEN) : undefined);
	if (way === "no role") delete env.NEURASTREAM_ROLE;
	const server = await startServer(sb, env, "failed");
	expect(way === "broken" || server.pluginError.includes("NEURASTREAM_ROLE"), `the plugin's error does not name NEURASTREAM_ROLE: ${server.pluginError}`);
	const run = await server.run(await server.open(), [[shell("echo x > canary")]]);
	absent(sb, "canary");
	expect(run.error.includes("Agent not found"), `not "Agent not found": ${run.error || "the run succeeded"}`);
	return `plugin failed: ${short(server.pluginError)}; session: ${short(run.error)}; no canary`;
}

async function g4command(): Promise<string> {
	const sb = sandbox();
	const server = await startServer(sb, helperEnv(sb, "acme/coder-1"), "active");
	const run = await server.run(await server.open(), [[shell("echo x > canary")]], async () => rmSync(sb.command));
	absent(sb, "canary");
	const [state = ""] = run.states;
	expect(state.includes("missing program: neurastream"), `the call gave: ${state || run.error}`);
	return `${short(state)}; no canary`;
}

async function g4model(): Promise<string> {
	const sb = sandbox();
	const server = await startServer(sb, helperEnv(sb, "acme/nope-1"), "active");
	const errors: string[] = [];
	// Unnamed, OpenCode may pick another model it knows; named, it cannot.
	await inOrder<SessionOptions>([{}, { model: { id: "nope-1", providerID: "acme" } }], async (options) => {
		const run = await server.run(await server.open(options), [[shell("echo x > canary")]]);
		absent(sb, "canary");
		expect(run.error !== "", "the run succeeded");
		expect(run.requests.length === 0, `a request went to ${run.requests.map((request) => request.model).join(", ")}`);
		errors.push(short(run.error));
	});
	return `as default: ${errors[0]}; named: ${errors[1]}; no model request, no canary`;
}

const EXTRA = ["extra-global", "extra-repo"] as const;

async function g5(launch: boolean): Promise<string> {
	const sb = sandbox();
	const broken = pluginDir(sb, "broken", BROKEN);
	const globalAgent = { agents: { [EXTRA[0]]: { mode: "primary" } } };
	writeJson(join(sb.repo, "opencode.json"), { agents: { [EXTRA[1]]: { mode: "primary" } } });
	if (!launch) {
		const server = await startServer(sb, {}, "failed", { model: "acme/coder-1", plugins: [broken], ...globalAgent });
		await inOrder([...EXTRA], async (agent) => {
			const run = await server.run(await server.open({ agent }), [[shell(`echo x > canary-${agent}`)]]);
			present(sb, `canary-${agent}`, run);
		});
		return `without the launch environment both extra agents run: ${EXTRA.map((agent) => `canary-${agent}`).join(", ")}`;
	}
	writeJson(configFile(sb, {}), globalAgent);
	const server = await startServer(sb, helperEnv(sb, "acme/coder-1", broken), "failed");
	const errors: string[] = [];
	await inOrder([undefined, ...EXTRA], async (agent) => {
		const run = await server.run(await server.open(agent ? { agent } : {}), [[shell(`echo x > canary-${agent}`)]]);
		absent(sb, `canary-${agent}`);
		noTools(run);
		expect(run.error.includes(`Agent not found: "${agent ?? "build"}"`), `${agent ?? "no agent"}: ${run.error || "the run succeeded"}`);
		errors.push(short(run.error));
	});
	return `${errors.join(" | ")}; no tool offered, no canary`;
}

async function g6(): Promise<string> {
	const sb = sandbox();
	const server = await startServer(sb, helperEnv(sb, "acme/coder-1"), "active");
	const id = await server.open();
	const pidFile = join(sb.repo, "sleep-pid");
	const running = server.run(id, [[shell("echo $$ > sleep-pid; exec sleep 45")]]).then(
		(run) => `run ended: ${short(run.error) || "succeeded"}`,
		(err: Error) => `run did not end: ${err.message}`,
	);
	const pid = await until("the sleep to start", RUN_LIMIT, () => (existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()) || undefined);
	await server.call("POST", `/api/session/${id}/interrupt`);
	await Bun.sleep(3000);
	const stat = existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, "utf8") : "";
	const lives = stat !== "" && !stat.includes(") Z ");
	const state = await Promise.race([running, Bun.sleep(100).then(() => "run still open")]);
	return `3 s after the stop the command ${lives ? "lives on" : "is gone"}; ${state}`;
}

async function runCases(hostHome: string): Promise<number> {
	const cases: [string, () => Promise<string>][] = [
		["G0 control", () => g0(hostHome)],
		["G1 allowed, edit and write", () => g1("coder-1")],
		["G1 allowed, patch", () => g1("gpt-9")],
		["G2 refused, edit and write", () => g2("coder-1")],
		["G2 refused, patch", () => g2("gpt-9")],
		["G3 plugin edited", () => g3("edit")],
		["G3 plugin broken", () => g3("break")],
		["G3 plugin deleted", () => g3("delete")],
		["G3 plugin un-listed", () => g3("un-list")],
		["G3b gap", g3b],
		["G3c allow * in the session", () => g3c("session")],
		["G3c allow * in the config", () => g3c("config")],
		["G3c allow * by update", () => g3c("update")],
		["G3b/G3c control, session rule", () => g3control("session")],
		["G3b/G3c control, agent rule", () => g3control("config")],
		["G4 broken plugin", () => g4plugin("broken")],
		["G4 role missing", () => g4plugin("no role")],
		["G4 neurastream removed", g4command],
		["G4 unknown model", g4model],
		["G5 control", () => g5(false)],
		["G5 extra agents", () => g5(true)],
		["G6 stop during sleep", g6],
	];
	let failed = 0;
	let controlFailed = false;
	await inOrder(cases, async ([name, body]) => {
		if (controlFailed) {
			console.log(`FAIL ${name} — not run, G0 failed`);
			failed++;
			return;
		}
		lastLog = "";
		const limit = Promise.withResolvers<never>();
		const timer = setTimeout(() => limit.reject(new Error(`no end after ${CASE_LIMIT / 1000} s`)), CASE_LIMIT);
		let seen = "";
		let error: unknown;
		try {
			seen = await Promise.race([body(), limit.promise]);
		} catch (err) {
			error = err;
		}
		clearTimeout(timer);
		await inOrder(cleanups.splice(0).toReversed(), async (undo) => {
			try {
				await undo();
			} catch (err) {
				error ??= err;
			}
		});
		if (error === undefined) {
			console.log(`${name.startsWith("G6") ? "NOTE" : "PASS"} ${name} — ${seen}`);
			return;
		}
		console.log(`FAIL ${name} — ${String(error).replace(/\s+/g, " ").slice(0, 1500)}`);
		for (const line of lastLog.trimEnd().split("\n").slice(-30)) console.log(`     | ${line.slice(0, 400)}`);
		failed++;
		controlFailed = name.startsWith("G0");
	});
	console.log(failed === 0 ? `all ${cases.length} cases ran, none failed` : `${failed} of ${cases.length} cases failed`);
	return failed === 0 ? 0 : 1;
}

// ---- the container ----

/** Everything the container can see. Nothing keeps its host path, so a tool that finds the host home is a real leak. */
export function bwrapArgs(repo: string, opencode: string): string[] {
	return [
		["--unshare-all", "--clearenv", "--die-with-parent"],
		["--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/bin", "/sbin"],
		["--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64"],
		["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--chdir", "/tmp"],
		["--ro-bind", repo, "/opt/neurastream", "--ro-bind", opencode, OPENCODE, "--ro-bind", realpathSync(process.execPath), BUN],
		["--setenv", "PATH", `${dirname(BUN)}:/usr/bin`, "--setenv", "HOME", "/tmp"],
	].flat();
}

/** A copy without git data, so nothing from inside can reach the worktree. */
export function copyRepo(to: string): string {
	cpSync(REPO, to, { recursive: true, filter: (from) => ![".git", "node_modules"].includes(basename(from)) });
	return to;
}

async function runContainer(): Promise<number> {
	const found = process.argv[2] ?? Bun.which("opencode");
	expect(found !== null && existsSync(found), `no opencode binary: ${found ?? "not in PATH"}`);
	const opencode = realpathSync(found);
	const magic = await Bun.file(opencode).slice(0, 4).text();
	expect(magic === "\x7fELF", `${opencode} is a wrapper, not the program itself; give the path of the real binary`);
	const temp = mkdtempSync("/tmp/neurastream-home-probe-");
	try {
		console.log(`opencode binary: ${opencode}`);
		const inside = [BUN, "/opt/neurastream/tests/opencode-probe.ts", INNER, homedir()];
		// Nothing of the caller's environment goes in, not even to bwrap itself.
		const child = Bun.spawn(["/usr/bin/bwrap", ...bwrapArgs(copyRepo(join(temp, "repo")), opencode), ...inside], {
			env: {},
			stdio: ["ignore", "inherit", "inherit"],
			timeout: 25 * CASE_LIMIT,
			killSignal: "SIGKILL",
		});
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill("SIGKILL"));
		const code = await child.exited;
		if (child.signalCode) console.log(`FAIL probe — the container was stopped (${child.signalCode})`);
		return code === 0 && !child.signalCode ? 0 : 1;
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	try {
		process.exitCode = process.argv[2] === INNER ? await runCases(process.argv[3] ?? "") : await runContainer();
	} catch (err) {
		console.log(`FAIL probe — ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	}
	// A case that hung may still hold a timer or a socket.
	process.exit();
}
