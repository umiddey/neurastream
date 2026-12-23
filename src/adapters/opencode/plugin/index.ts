// The guard inside OpenCode: loaded by the OpenCode server of one helper. It wraps every tool with
// the neurastream hooks and creates the only agent the helper can run on, so without this plugin
// the helper has no agent, and if it goes away mid-run, no tools. Node builtins only: OpenCode loads
// this directory as it is.

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The agent the helper runs on. */
export const AGENT = "neurastream";
/** The hidden agent the original tools are called with; `neurastream` itself may not use them. */
export const TOOLS_AGENT = "neurastream-tools";

const PERMISSION_PREFIX = "neurastream_";
const UNWRAPPED = new Set(["question", "subagent"]);

interface Rule {
	action: string;
	resource: string;
	effect: string;
}

/** The last two rules of `neurastream`: only wrapped tools are offered. The last matching rule wins. */
const AGENT_RULES: Rule[] = [
	{ action: "*", resource: "*", effect: "deny" },
	{ action: `${PERMISSION_PREFIX}*`, resource: "*", effect: "allow" },
];

interface ToolContext {
	sessionID: string;
	agent: string;
	id: string;
}

export interface ToolResult {
	output?: unknown;
	content?: string | readonly unknown[];
	metadata?: unknown;
}

export interface Tool {
	id: string;
	output?: unknown;
	options?: { permission?: string };
	execute(input: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

export interface Agent {
	mode: string;
	hidden: boolean;
	permissions: Rule[];
}

export interface ContextEvent {
	sessionID: string;
	model: { providerID: string; id: string; variant?: string };
	system: { type: "text"; text: string }[];
}

/** The part of OpenCode's plugin context this plugin uses (v2.0.5, `packages/plugin/src/promise`). */
export interface PluginContext {
	options: Record<string, unknown>;
	location: { directory: string };
	tool: {
		transform(
			callback: (editor: { list(): Tool[]; get(id: string): Tool | undefined; update(id: string, change: (tool: Tool) => void): void }) => void,
		): Promise<unknown>;
	};
	agent: {
		transform(callback: (editor: { update(id: string, change: (agent: Agent) => void): void }) => void): Promise<unknown>;
		get(input: { agentID: string }): Promise<{ data: { permissions: Rule[] } }>;
	};
	session: {
		get(input: { sessionID: string }): Promise<{ agent?: string; permissions?: Rule[] }>;
		hook(name: "prompt", callback: (event: { sessionID: string }) => Promise<void>): Promise<unknown>;
		hook(name: "context", callback: (event: ContextEvent) => Promise<void>): Promise<unknown>;
	};
}

/** A path as OpenCode's own file tools resolve it (`core/src/file-access.ts`, `resolvePath`). */
export function openPath(directory: string, input: string): string {
	if (input === "~") return homedir();
	return resolve(directory, input.startsWith("~/") ? join(homedir(), input.slice(2)) : input);
}

/** Runs one neurastream hook; its stdout, or a rejection when it did not end with exit 0. */
function runHook(event: string, payload: Record<string, unknown>): Promise<string> {
	const ended = Promise.withResolvers<string>();
	const child = spawn("neurastream", ["adapter", "hook", "opencode", event], { stdio: ["pipe", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
	child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
	// A hook that ends before it read its input is judged by its exit code.
	child.stdin.on("error", () => {});
	child.on("error", (err) => ended.reject(new Error(`missing program: neurastream could not start (${err.message})`)));
	child.on("close", (code) => {
		if (code === 0) ended.resolve(stdout);
		else ended.reject(new Error(`the ${event} hook ended with exit ${code}: ${stderr.trim().slice(0, 300) || "no message"}`));
	});
	child.stdin.end(JSON.stringify(payload));
	return ended.promise;
}

/** The reason a tool hook refuses the call, or null. Everything but exit 0 with no output is a refusal. */
async function refusal(event: string, payload: Record<string, unknown>): Promise<string | null> {
	try {
		const out = (await runHook(event, payload)).trim();
		if (out === "") return null;
		const parsed = JSON.parse(out) as { reason?: unknown } | null;
		if (typeof parsed?.reason !== "string" || parsed.reason === "") throw new Error(`the ${event} hook gave no reason`);
		return parsed.reason;
	} catch (err) {
		return `neurastream: call refused, the guard did not answer: ${err instanceof Error ? err.message : String(err)}`;
	}
}

/** The `session-start` text for the helper; throws when the hook fails. */
async function sessionStart(sessionID: string, cwd: string): Promise<string> {
	const out = (await runHook("session-start", { hook_event_name: "SessionStart", session_id: sessionID, cwd })).trim();
	if (out === "") return "";
	const parsed = JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: unknown } } | null;
	const text = parsed?.hookSpecificOutput?.additionalContext;
	if (typeof text !== "string") throw new Error("neurastream: the session-start hook gave no text");
	return text;
}

/** Puts pre-tool and post-tool around one tool. Refusals and errors are the tool's text: a throw would end the whole step. */
function wrap(tool: Tool, directory: string): void {
	const original = tool.execute;
	const id = tool.id;
	tool.options = { ...tool.options, permission: PERMISSION_PREFIX + id };
	// With an output schema OpenCode drops a text-only result, and with it the reason of a refusal.
	tool.output = undefined;
	tool.execute = async (input, context) => {
		const payload = {
			tool_name: id,
			tool_input: input,
			tool_use_id: context.id,
			session_id: context.sessionID,
			cwd: openPath(directory, id === "shell" && typeof input.workdir === "string" ? input.workdir : "."),
		};
		const before = await refusal("pre-tool", { ...payload, hook_event_name: "PreToolUse" });
		if (before !== null) return { content: before };
		let result: ToolResult | undefined;
		let error = "";
		try {
			result = await original(input, { ...context, agent: TOOLS_AGENT });
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		}
		const after = await refusal("post-tool", { ...payload, hook_event_name: result ? "PostToolUse" : "PostToolUseFailure" });
		if (!result) return { content: after === null ? error : `${error}\n${after}` };
		if (after !== null) return { content: after };
		// As OpenCode does it: the output is the text when the tool gave no content.
		const text = typeof result.output === "string" ? result.output : (JSON.stringify(result.output) ?? "");
		return { content: result.content?.length ? result.content : text, ...(result.metadata === undefined ? {} : { metadata: result.metadata }) };
	};
}

/** Throws unless the session can only use the rules of `neurastream`: rules after ours could give the original tools back. */
async function checkSession(ctx: PluginContext, sessionID: string): Promise<void> {
	const session = await ctx.session.get({ sessionID });
	if (session.permissions?.length) throw new Error("neurastream: this session has its own permission rules; start a new helper");
	if (session.agent !== undefined && session.agent !== AGENT) throw new Error(`neurastream: this session runs on agent "${session.agent}", not "${AGENT}"`);
	const last = (await ctx.agent.get({ agentID: AGENT })).data.permissions.slice(-AGENT_RULES.length);
	const ours = AGENT_RULES.every((rule, i) => last[i]?.action === rule.action && last[i]?.resource === rule.resource && last[i]?.effect === rule.effect);
	if (!ours) throw new Error(`neurastream: agent "${AGENT}" has permission rules after the guard's own; remove "permissions" from the OpenCode config`);
}

export default {
	id: "neurastream",
	async setup(ctx: PluginContext): Promise<void> {
		if (process.env.NEURASTREAM_ROLE !== "sub" || !process.env.NEURASTREAM_AGENT_ID)
			throw new Error("neurastream: NEURASTREAM_ROLE must be sub and NEURASTREAM_AGENT_ID must be set");
		const asked = ctx.options.model;
		if (typeof asked !== "string") throw new Error("neurastream: the plugin option model is missing");
		const directory = ctx.location.directory;

		await ctx.tool.transform((editor) => {
			const ids = editor.list().map((tool) => tool.id).filter((id) => !UNWRAPPED.has(id));
			for (const id of ids) editor.update(id, (tool) => wrap(tool, directory));
			// OpenCode skips an invalid update without an error.
			for (const id of ids)
				if (editor.get(id)?.options?.permission !== PERMISSION_PREFIX + id) throw new Error(`neurastream: tool "${id}" could not be guarded`);
		});
		await ctx.agent.transform((editor) => {
			editor.update(AGENT, (agent) => {
				agent.mode = "primary";
				agent.permissions.push(...AGENT_RULES);
			});
			editor.update(TOOLS_AGENT, (agent) => {
				agent.mode = "subagent";
				agent.hidden = true;
				agent.permissions.push({ action: "*", resource: "*", effect: "allow" });
			});
		});

		await ctx.session.hook("prompt", (event) => checkSession(ctx, event.sessionID));
		let startText: string | undefined;
		await ctx.session.hook("context", async (event) => {
			await checkSession(ctx, event.sessionID);
			// OpenCode names an unset variant "default".
			const variant = event.model.variant && event.model.variant !== "default" ? `#${event.model.variant}` : "";
			const model = `${event.model.providerID}/${event.model.id}${variant}`;
			if (model !== asked) throw new Error(`neurastream: the session uses model ${model}, not ${asked}`);
			startText ??= await sessionStart(event.sessionID, directory);
			if (startText) event.system.push({ type: "text", text: startText });
		});
	},
};
