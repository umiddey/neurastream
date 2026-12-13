// AgentRunner implementation backed by the `herdr` 0.9.1 CLI.
// All command execution flows through an injectable `HerdrExec` seam so tests never touch a live daemon.

import type {
	AgentLifecycleState,
	AgentRunner,
	RunnerAgentInfo,
	SpawnHandle,
	SpawnLaunchSpec,
	SpawnReadOptions,
	SpawnSendOptions,
	SpawnSendResult,
	SpawnWaitOptions,
	SpawnWaitResult,
} from "../../core/runner.ts";

/** Result returned by invoking the `herdr` binary. */
export interface HerdrExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Injectable command execution seam for `herdr` CLI calls. */
export type HerdrExec = (args: string[], opts?: { env?: NodeJS.ProcessEnv }) => Promise<HerdrExecResult>;

/** Configuration options for constructing a `herdr` `AgentRunner`. */
export interface HerdrRunnerOptions {
	exec?: HerdrExec;
	env?: NodeJS.ProcessEnv;
	requireHerdrEnv?: boolean;
}

const VALID_STATES = new Set<AgentLifecycleState>(["idle", "working", "blocked", "done", "unknown"]);

/**
 * Default command executor invoking `herdr` via `Bun.spawn`.
 *
 * Args:
 *     args (string[]): Subcommand and flags to pass to `herdr`
 *     opts ({ env?: NodeJS.ProcessEnv }): Optional environment override
 *
 * Returns:
 *     Promise<HerdrExecResult>: Exit code and captured stdout/stderr
 */
export async function defaultHerdrExec(args: string[], opts: { env?: NodeJS.ProcessEnv } = {}): Promise<HerdrExecResult> {
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(["herdr", ...args], {
			env: opts.env ?? process.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch (err) {
		throw new Error(`herdr ${args.join(" ")}: failed to spawn herdr (${err instanceof Error ? err.message : String(err)})`, { cause: err });
	}
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
		new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

function asObj(v: unknown): Record<string, unknown> | null {
	return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The mandatory nested list; top-level compatibility belongs only to the hook bridge. */
export function parseAgentList(parsed: unknown): unknown[] | null {
	const agents = asObj(asObj(parsed)?.result)?.agents;
	return Array.isArray(agents) ? agents : null;
}

function parseJson(text: string): Record<string, unknown> | null {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
	try {
		return asObj(JSON.parse(trimmed));
	} catch {
		return null;
	}
}

function normalizeState(v: unknown): AgentLifecycleState {
	return typeof v === "string" && VALID_STATES.has(v as AgentLifecycleState) ? (v as AgentLifecycleState) : "unknown";
}

function extractStatus(parsed: Record<string, unknown> | null): AgentLifecycleState | undefined {
	const result = asObj(parsed?.result);
	if (!result) return undefined;
	const agent = asObj(result.agent);
	if (agent && typeof agent.agent_status === "string") return normalizeState(agent.agent_status);
	const event = asObj(result.event);
	const data = asObj(event?.data);
	if (data) {
		if (typeof data.agent_status === "string") return normalizeState(data.agent_status);
		if (typeof data.final_status === "string") return normalizeState(data.final_status);
	}
	return undefined;
}

function formatHerdrError(action: string, res: HerdrExecResult): Error {
	const errJson = parseJson(res.stderr) ?? parseJson(res.stdout);
	const errBody = asObj(errJson?.error);
	const code = typeof errBody?.code === "string" ? errBody.code : undefined;
	const msg = typeof errBody?.message === "string" ? errBody.message : undefined;
	if (code && msg) return new Error(`herdr ${action} failed [${code}]: ${msg}`);
	if (msg) return new Error(`herdr ${action} failed: ${msg}`);
	const detail = (res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`).slice(0, 400);
	return new Error(`herdr ${action} failed (exit ${res.code}): ${detail}`);
}

function targetOf(handle: SpawnHandle | string): string {
	return typeof handle === "string" ? handle : handle.target;
}

function paneIdOf(handle: SpawnHandle | string): string {
	return typeof handle === "string" ? handle : handle.paneId;
}

/**
 * Creates an `AgentRunner` that manages helper agents through the `herdr 0.9.1` CLI.
 *
 * Args:
 *     opts (HerdrRunnerOptions): Optional exec seam, environment override, and HERDR_ENV check flag
 *
 * Returns:
 *     AgentRunner: Configured herdr runner instance
 */
export function createHerdrRunner(opts: HerdrRunnerOptions = {}): AgentRunner {
	const exec = opts.exec ?? defaultHerdrExec;
	const execEnv = opts.env;
	const checkEnv = opts.requireHerdrEnv ?? (!opts.exec || opts.env !== undefined);

	const run = async (action: string, args: string[]): Promise<HerdrExecResult> => {
		const res = await exec(args, execEnv ? { env: execEnv } : undefined);
		if (res.code !== 0) throw formatHerdrError(action, res);
		return res;
	};

	return {
		name: "herdr",

		async start(spec: SpawnLaunchSpec): Promise<SpawnHandle> {
			const name = spec.name.trim();
			if (!name) throw new Error("herdr start: agent name must be non-empty");
			const kind = spec.kind.trim();
			if (!kind) throw new Error("herdr start: agent kind must be non-empty");

			let paneId = spec.pane?.trim() ?? "";
			let createdPane = false;
			if (!paneId) {
				const activeEnv = execEnv ?? process.env;
				if (checkEnv && activeEnv.HERDR_ENV !== "1") {
					throw new Error("herdr start: HERDR_ENV=1 is required to split a pane inside Herdr");
				}
				const tab = spec.direction === "tab";
				const openArgs = tab
					? ["tab", "create", "--cwd", spec.cwd, "--label", name]
					: ["pane", "split", "--current", "--direction", spec.direction ?? "right", "--cwd", spec.cwd];
				for (const key of Object.keys(spec.env).sort()) {
					openArgs.push("--env", `${key}=${spec.env[key] ?? ""}`);
				}
				openArgs.push("--no-focus");

				const action = tab ? "tab create" : "pane split";
				const openRes = await run(action, openArgs);
				const result = asObj(parseJson(openRes.stdout)?.result);
				const field = tab ? "root_pane" : "pane";
				const parsedPaneId = asObj(result?.[field])?.pane_id;
				if (typeof parsedPaneId !== "string" || parsedPaneId.trim() === "") {
					throw new Error(`herdr ${action} did not return .result.${field}.pane_id: ${openRes.stdout.trim()}`);
				}
				paneId = parsedPaneId;
				createdPane = true;
			}

			const startArgs = ["agent", "start", name, "--kind", kind, "--pane", paneId];
			if (spec.startTimeoutMs !== undefined) {
				const clamped = Math.max(1, Math.min(300_000, Math.round(spec.startTimeoutMs)));
				startArgs.push("--timeout", String(clamped));
			}
			if (spec.args.length > 0) {
				startArgs.push("--", ...spec.args);
			}

			try {
				await run("agent start", startArgs);
			} catch (err) {
				if (createdPane) {
					try {
						await exec(["pane", "close", paneId], execEnv ? { env: execEnv } : undefined);
					} catch {
						// best-effort rollback when agent start fails after splitting
					}
				}
				throw err;
			}

			return {
				runner: "herdr",
				target: name,
				name,
				paneId,
				kind,
				cwd: spec.cwd,
			};
		},

		async send(handle: SpawnHandle | string, brief: string, sendOpts: SpawnSendOptions = {}): Promise<SpawnSendResult> {
			const args = ["agent", "prompt", targetOf(handle), brief];
			if (sendOpts.wait) args.push("--wait");
			for (const status of sendOpts.until ?? []) {
				args.push("--until", status);
			}
			if (sendOpts.timeoutMs !== undefined) {
				args.push("--timeout", String(Math.max(1, Math.round(sendOpts.timeoutMs))));
			}
			const res = await run("agent prompt", args);
			const state = extractStatus(parseJson(res.stdout));
			return state ? { state } : {};
		},

		async wait(handle: SpawnHandle | string, waitOpts: SpawnWaitOptions = {}): Promise<SpawnWaitResult> {
			const args = ["agent", "wait", targetOf(handle)];
			for (const status of waitOpts.until ?? []) {
				args.push("--until", status);
			}
			if (waitOpts.timeoutMs !== undefined) {
				args.push("--timeout", String(Math.max(1, Math.round(waitOpts.timeoutMs))));
			}
			const res = await run("agent wait", args);
			const state = extractStatus(parseJson(res.stdout)) ?? "unknown";
			return { state };
		},

		async read(handle: SpawnHandle | string, readOpts: SpawnReadOptions = {}): Promise<string> {
			const source = readOpts.source ?? "recent-unwrapped";
			const args = ["agent", "read", targetOf(handle), "--source", source, "--format", "text"];
			if (readOpts.lines !== undefined) {
				args.push("--lines", String(Math.max(1, Math.round(readOpts.lines))));
			}
			const res = await run("agent read", args);
			const parsed = parseJson(res.stdout);
			if (parsed) {
				const result = asObj(parsed.result);
				const readObj = asObj(result?.read);
				if (typeof readObj?.text === "string") return readObj.text;
				if (typeof result?.text === "string") return result.text;
				if (typeof parsed.text === "string") return parsed.text;
			}
			return res.stdout;
		},

		async list(): Promise<RunnerAgentInfo[]> {
			const res = await run("agent list", ["agent", "list"]);
			const parsed = parseJson(res.stdout);
			const agentsRaw = parseAgentList(parsed);
			if (agentsRaw === null) throw new Error("herdr agent list: reply has no result.agents");
			const out: RunnerAgentInfo[] = [];
			for (const item of agentsRaw) {
				const row = asObj(item);
				if (!row) continue;
				const paneId = typeof row.pane_id === "string" ? row.pane_id : "";
				const name = typeof row.name === "string" && row.name !== "" ? row.name : paneId;
				const kind =
					typeof row.agent === "string" && row.agent !== ""
						? row.agent
						: typeof row.display_agent === "string" && row.display_agent !== ""
							? row.display_agent
							: "unknown";
				out.push({
					name,
					kind,
					paneId,
					state: normalizeState(row.agent_status ?? row.status),
					...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}),
					...(typeof row.workspace_id === "string" ? { workspaceId: row.workspace_id } : {}),
					...(typeof row.tab_id === "string" ? { tabId: row.tab_id } : {}),
				});
			}
			return out;
		},

		async stop(handle: SpawnHandle | string): Promise<void> {
			const paneId = paneIdOf(handle).trim();
			if (!paneId) throw new Error("herdr stop: pane id must be non-empty");
			await run("pane close", ["pane", "close", paneId]);
		},

		async sendKeys(handle: SpawnHandle | string, keys: string): Promise<void> {
			const paneId = paneIdOf(handle).trim();
			if (!paneId) throw new Error("herdr sendKeys: pane id must be non-empty");
			await run("pane send-keys", ["pane", "send-keys", paneId, keys]);
		},
	};
}

/** Default production `herdr` runner instance. */
export const herdrRunner: AgentRunner = createHerdrRunner();
