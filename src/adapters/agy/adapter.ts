// Antigravity (`agy`) harness adapter: subagent launch spec, transcript.jsonl RunSource/TraceSource,
// sandbox-safe hooks.json installer, and doctor checks.

import { execFile } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import type { OwnerTurn, Run, RunSource, TraceEvent, TraceRun, TraceSource, TraceUsage } from "../../core/adapter.ts";
import { nowSec } from "../../core/clock.ts";
import type { Config } from "../../core/config.ts";
import { checkInject, checkStop, checkTool } from "../../core/guards.ts";
import { percentWindow, type QuotaReport, type QuotaWindow } from "../../core/provider-state.ts";
import type { SpawnProfile } from "../../core/runner.ts";
import { asObj } from "../../core/pyjson.ts";
import {
	buildSessionStartContext,
	canonicalHookTool,
	hasHookCommand,
	hookAgent,
	hookAgentId,
	isHookActive,
	LEGACY_PRE_TOOL_CMD,
	LEGACY_STOP_CMD,
	parseHookPayload,
	resolveHookPaths,
	upgradeHookEntries,
} from "../hook-bridge.ts";
import type { HarnessAdapter } from "../index.ts";
import {
	addUsageTotals,
	buildRunRecord,
	collectOwnerTurns,
	collectTraceRuns,
	createTraceSource,
	createTranscriptRunSource,
	defaultAdapterStubs,
	extractHookPrompt,
	findFiles,
	isInsideWorkRoot,
	isNum,
	hookPostToolRefusal,
	saveHookCall,
	type HookCall,
	liveHerdrSubagents,
	nativeSpawnBlockReason,
	num,
	parseIsoSec,
	parseJsonlRecords,
	postToolHookStatus,
	readJsonConfigObject,
	resolveHarnessProvider,
	runAdapterDoctorCli,
	runAdapterInstallCli,
	runHookDoctorChecks,
	skipPermissionsArgs,
	spawnHarnessMain,
	statMtimeSec,
	str,
	subagentLaunchSpecFrom,
	subSpawnBlockReason,
	writeJsonConfigObject,
	applyHookChatCommand,
	type HookField,
} from "../shared.ts";

/** Hook command wired into Antigravity's SessionStart lifecycle. */
export const AGY_SESSION_START_CMD = "neurastream adapter hook agy session-start";

/** Hook command wired into Antigravity's UserPromptSubmit lifecycle. */
export const AGY_USER_PROMPT_CMD = "neurastream adapter hook agy user-prompt";

/** Hook command wired into Antigravity's PreToolUse lifecycle. */
export const AGY_PRE_TOOL_CMD = "neurastream adapter hook agy pre-tool";

/** Hook command wired into Antigravity's PostToolUse lifecycle. */
export const AGY_POST_TOOL_CMD = "neurastream adapter hook agy post-tool";

/** Hook command wired into Antigravity's Stop lifecycle. */
export const AGY_STOP_CMD = "neurastream adapter hook agy stop";

const AGY_TOOL_MAP: Record<string, string> = {
	run_command: "bash",
	write_file: "write",
	write_to_file: "write",
	edit_file: "edit",
	replace_file_content: "edit",
	multi_replace_file_content: "edit",
	read_file: "read",
	view_file: "read",
	view_file_outline: "read",
	view_code_item: "read",
	grep_search: "grep",
	find_by_name: "find",
	list_dir: "find",
};

/** Path to Antigravity's hooks configuration file under `home`. */
export function agyHooksFile(home: string): string {
	return join(home, ".gemini", "config", "hooks.json");
}

/** Default Antigravity brain root containing conversation transcript directories. */
export function agyBrainRoot(home: string): string {
	return join(home, ".gemini", "antigravity", "brain");
}

function agySessionsRoot(cfg: Config): string {
	return cfg.adapter?.name === "agy" && cfg.adapter.sessions ? cfg.adapter.sessions : agyBrainRoot(cfg.paths.home);
}

/**
 * Recursively discovers `transcript.jsonl` files beneath `root`.
 *
 * Args:
 *     root (string): Root directory to search
 *     maxDepth (number): Maximum recursion depth
 *
 * Returns:
 *     string[]: Sorted list of discovered transcript file paths
 */
export function findAgyTranscripts(root: string, maxDepth = 4): string[] {
	return findFiles(root, (name) => name === "transcript.jsonl", maxDepth);
}

/**
 * Derives a stable run id from an Antigravity `transcript.jsonl` file path.
 *
 * Args:
 *     file (string): Full path to `transcript.jsonl`
 *     root (string): Sessions root directory
 *
 * Returns:
 *     string: Conversation/run identifier
 */
export function agyRunIdFromPath(file: string, root: string): string {
	const dir = dirname(file);
	const parent = dirname(dir);
	if (basename(dir) === "logs" && basename(parent) === ".system_generated") {
		const conv = basename(dirname(parent));
		if (conv && conv !== ".") return conv;
	}
	if (dir !== root) {
		const conv = basename(dir);
		if (conv && conv !== ".") return conv;
	}
	return "agy";
}

function usageFromStep(step: Record<string, unknown>): TraceUsage | undefined {
	const u = asObj(step.usage);
	const hasTopLevel =
		isNum(step.input_tokens) ||
		isNum(step.output_tokens) ||
		isNum(step.cache_read_tokens) ||
		isNum(step.cache_write_tokens);
	if (!u && !hasTopLevel) return undefined;
	const costObj = u ? asObj(u.cost) : null;
	const cost = costObj ? num(costObj.total) : num(u?.cost ?? step.cost);
	const input = num(u?.input ?? u?.prompt_tokens ?? step.input_tokens);
	const output = num(u?.output ?? u?.completion_tokens ?? step.output_tokens);
	const cacheRead = num(u?.cacheRead ?? u?.cache_read ?? step.cache_read_tokens);
	const cacheWrite = num(u?.cacheWrite ?? u?.cache_write ?? step.cache_write_tokens);
	const totalTokens = num(u?.totalTokens ?? step.total_tokens) || input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, totalTokens, cost };
}

function modelOfStep(step: Record<string, unknown>): string | undefined {
	const provider = str(step.provider);
	const model = str(step.model);
	if (provider && model) return model.includes("/") ? model : `${provider}/${model}`;
	return model;
}

function statusFromSteps(steps: Record<string, unknown>[]): { status: Run["status"]; detail: string } {
	const last = steps.at(-1);
	const raw = typeof last?.status === "string" ? last.status.toUpperCase() : "";
	if (raw === "ERROR" || raw === "FAILED") return { status: "died", detail: "DIED: error" };
	if (raw === "WAITING") return { status: "waiting", detail: "WAITING: input" };
	if (raw === "RUNNING" || raw === "IN_PROGRESS") return { status: "running", detail: "RUNNING" };
	return { status: "done", detail: "done" };
}

function buildRunFromTranscript(file: string, root: string, since: number): Run | null {
	const mtimeSec = statMtimeSec(file);
	if (mtimeSec === null) return null;
	const steps = parseJsonlRecords(file);
	let startedAt: number | null = null;
	let lastTs: number | null = null;
	let model = "?";
	let calls = 0;
	const totals = { tokens: 0, cacheRead: 0, cost: 0, inputTokens: 0, prefillTokens: 0 };

	for (const step of steps) {
		const ts = parseIsoSec(step.created_at);
		if (ts !== null) {
			if (startedAt === null) startedAt = ts;
			lastTs = ts;
		}
		const stepModel = modelOfStep(step);
		if (stepModel) model = stepModel;
		const type = typeof step.type === "string" ? step.type : "";
		const source = typeof step.source === "string" ? step.source : "";
		const usage = usageFromStep(step);
		if (type === "PLANNER_RESPONSE" || source === "MODEL" || usage) calls++;
		if (usage) addUsageTotals(totals, usage);
	}

	const lastWriteAt = lastTs ?? mtimeSec;
	if (lastWriteAt < since) return null;
	const { status, detail } = statusFromSteps(steps);
	return buildRunRecord({
		id: agyRunIdFromPath(file, root),
		model,
		calls,
		...totals,
		status,
		detail,
		startedAt,
		lastWriteAt,
	});
}

/**
 * Parses an Antigravity `transcript.jsonl` file into core `TraceEvent` items.
 *
 * Args:
 *     file (string): Path to `transcript.jsonl`
 *     runId (string): Run identifier assigned to emitted events
 *
 * Returns:
 *     TraceEvent[]: Normalized trace events in file order
 */
export function parseAgyTraceFile(file: string, runId: string): TraceEvent[] {
	const events: TraceEvent[] = [];
	for (const step of parseJsonlRecords(file)) {
		const ts = parseIsoSec(step.created_at);
		const model = modelOfStep(step);
		const provider = str(step.provider);
		const usage = usageFromStep(step);
		const type = typeof step.type === "string" ? step.type : "";
		const source = typeof step.source === "string" ? step.source : "";
		const content = typeof step.content === "string" ? step.content : "";

		if (type === "PLANNER_RESPONSE" || source === "MODEL") {
			if (content.trim()) events.push({ kind: "assistantText", ts, runId, text: content, model, provider, usage });
			const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
			for (const rawCall of toolCalls) {
				const call = asObj(rawCall);
				if (!call) continue;
				const tool = typeof call.name === "string" ? call.name : typeof call.tool === "string" ? call.tool : "?";
				const args = asObj(call.arguments) ?? asObj(call.args) ?? asObj(call.input) ?? {};
				const callId = typeof call.id === "string" ? call.id : undefined;
				events.push({ kind: "toolCall", ts, runId, tool, args, callId, model, provider, usage });
			}
			continue;
		}

		if (type === "TOOL_RESULT" || step.role === "tool") {
			const tool = typeof step.tool_name === "string" ? step.tool_name : typeof step.tool === "string" ? step.tool : undefined;
			const callId = typeof step.call_id === "string" ? step.call_id : typeof step.toolCallId === "string" ? step.toolCallId : undefined;
			const statusRaw = typeof step.status === "string" ? step.status.toUpperCase() : "";
			const isError = step.is_error === true || statusRaw === "ERROR";
			events.push({ kind: "toolResult", ts, runId, tool, callId, isError, text: content });
			continue;
		}

		if (usage) events.push({ kind: "usage", ts, runId, model, provider, usage });
	}
	return events;
}

/**
 * Creates a `RunSource` backed by Antigravity `transcript.jsonl` files under `cfg`.
 *
 * Args:
 *     cfg (Config): Loaded neurastream configuration
 *
 * Returns:
 *     RunSource: RunSource reading Antigravity conversation transcripts
 */
export function agyRunSource(cfg: Config): RunSource {
	const root = agySessionsRoot(cfg);
	return createTranscriptRunSource(
		() => findAgyTranscripts(root),
		(file, since) => buildRunFromTranscript(file, root, since),
	);
}

/**
 * Lists Antigravity trace runs discovered under `root`.
 *
 * Args:
 *     root (string): Sessions root directory
 *
 * Returns:
 *     TraceRun[]: Discovered trace runs sorted by run id
 */
export function agyTraceRuns(root: string): TraceRun[] {
	return collectTraceRuns(findAgyTranscripts(root), (file) => agyRunIdFromPath(file, root));
}

/**
 * Creates a `TraceSource` over Antigravity `transcript.jsonl` files under `root`.
 *
 * Args:
 *     root (string): Sessions root directory
 *
 * Returns:
 *     TraceSource: TraceSource returning events for a requested run id
 */
export function agyTraceSource(root: string): TraceSource {
	return createTraceSource(root, agyTraceRuns, parseAgyTraceFile);
}

/**
 * Extracts owner prompts (`USER_INPUT`) and Main replies (`PLANNER_RESPONSE`) from Antigravity
 * `transcript.jsonl` files at or after Unix second `since`.
 *
 * Args:
 *     cfg (Config): Loaded neurastream configuration
 *     since (number): Minimum Unix timestamp in seconds
 *
 * Returns:
 *     OwnerTurn[]: Extracted turns sorted ascending by timestamp
 */
export function agyOwnerTurns(cfg: Config, since: number): OwnerTurn[] {
	return collectOwnerTurns(findAgyTranscripts(agySessionsRoot(cfg)), since, (step, cutoff): OwnerTurn | null => {
		const at = parseIsoSec(step.created_at);
		if (at === null || at < cutoff) return null;
		const type = typeof step.type === "string" ? step.type : "";
		const text = typeof step.content === "string" ? step.content.trim() : "";
		if (!text) return null;
		if (type === "USER_INPUT") return { at, role: "owner", text };
		if (type === "PLANNER_RESPONSE") return { at, role: "main", text };
		return null;
	});
}

function hasAgyHook(
	doc: Record<string, unknown>,
	field: HookField,
	command: string,
	matchers?: (string | undefined)[],
): boolean {
	const agyField = field === "UserPromptSubmit" ? "PreInvocation" : field;
	if (Array.isArray(doc[agyField]) && hasHookCommand(doc[agyField], command, matchers)) return true;
	for (const value of Object.values(doc)) {
		const group = asObj(value);
		if (group && Array.isArray(group[agyField]) && hasHookCommand(group[agyField], command, matchers)) return true;
	}
	return false;
}

/** The call an agy hook payload describes. Pre-tool and post-tool both build it here, so the saved and the finished call pair. */
function agyHookCall(payload: Record<string, unknown>, cfg: Config): HookCall {
	const toolCall = asObj(payload.toolCall) ?? {};
	const rawTool = typeof toolCall.name === "string" ? toolCall.name : typeof payload.tool === "string" ? payload.tool : "";
	const rawArgs = asObj(toolCall.args) ?? asObj(payload.args) ?? {};
	const ws = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
	const cwd = (typeof ws[0] === "string" && ws[0]) || (typeof rawArgs.Cwd === "string" && rawArgs.Cwd) || process.cwd();
	const command =
		typeof rawArgs.CommandLine === "string" ? rawArgs.CommandLine : typeof rawArgs.command === "string" ? rawArgs.command : "";
	const pathVal =
		rawArgs.TargetFile ??
		rawArgs.AbsolutePath ??
		rawArgs.Path ??
		rawArgs.DirectoryPath ??
		rawArgs.SearchPath ??
		rawArgs.SearchDirectory ??
		rawArgs.path;
	const input: Record<string, unknown> = {
		...rawArgs,
		...(command && typeof rawArgs.command !== "string" ? { command } : {}),
		...(typeof pathVal === "string" && typeof rawArgs.path !== "string" ? { path: pathVal } : {}),
	};
	const paths = resolveHookPaths(
		[
			rawArgs.Path,
			rawArgs.TargetFile,
			rawArgs.AbsolutePath,
			rawArgs.DirectoryPath,
			rawArgs.SearchPath,
			rawArgs.SearchDirectory,
			rawArgs.path,
			rawArgs.file,
			rawArgs.file_path,
		],
		cwd,
	);
	return { tool: canonicalHookTool(rawTool, cfg, AGY_TOOL_MAP), input, cwd, command, paths };
}

function agyPromptTurnKey(payload: Record<string, unknown>): { convId: string; key: string } | null {
	const convId = str(payload.conversationId);
	if (!convId) return null;
	const transcriptPath = str(payload.transcriptPath);
	if (transcriptPath) {
		let lastStep: number | null = null;
		for (const rec of parseJsonlRecords(transcriptPath)) {
			if (rec.type === "USER_INPUT" && isNum(rec.step_index)) lastStep = rec.step_index;
		}
		if (lastStep !== null) return { convId, key: `step:${lastStep}` };
	}
	const prompt = extractHookPrompt(payload);
	return prompt ? { convId, key: `prompt:${prompt}` } : null;
}

function isDuplicateAgyPrompt(payload: Record<string, unknown>, cfg: Config): boolean {
	const turn = agyPromptTurnKey(payload);
	if (!turn) return false;
	const stateFile = join(cfg.paths.queue_state, "agy-last-prompt.json");
	let prev: Record<string, unknown> = {};
	try {
		prev = readJsonConfigObject(stateFile, "agy pre-invocation");
	} catch {
		prev = {};
	}
	if (prev[turn.convId] === turn.key) return true;
	try {
		writeJsonConfigObject(stateFile, { ...prev, [turn.convId]: turn.key });
	} catch {
		// best-effort dedup state
	}
	return false;
}

/**
 * Translates Antigravity `SessionStart`, `PreInvocation` (`user-prompt`), `PreToolUse`, and `Stop`
 * hook payloads into core guard calls and native protojson JSON.
 *
 * Args:
 *     event (string): Hook lifecycle event (`"session-start"`, `"user-prompt"`, `"pre-invocation"`, `"pre-tool"`, or `"stop"`)
 *     stdinText (string): Raw JSON payload from Antigravity
 *     cfg (Config | undefined): Loaded config when active; undefined on inactive fast-path
 *     env (NodeJS.ProcessEnv): Process environment variables
 *
 * Returns:
 *     { code: number; stdout: string }: Exit code and protojson-compatible JSON stdout
 */
export function handleAgyHook(
	event: string,
	stdinText: string,
	cfg: Config | undefined,
	env: NodeJS.ProcessEnv = process.env,
): { code: number; stdout: string } {
	if (event === "session-start") {
		if (!isHookActive(env) || !cfg) return { code: 0, stdout: "{}" };
		const text = buildSessionStartContext(cfg, env);
		return {
			code: 0,
			stdout: text ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] }) : "{}",
		};
	}

	if (event === "user-prompt" || event === "pre-invocation") {
		if (!isHookActive(env) || !cfg || hookAgent(env) !== "main") return { code: 0, stdout: "{}" };
		const payload = parseHookPayload(stdinText);
		if (isDuplicateAgyPrompt(payload, cfg)) return { code: 0, stdout: "{}" };
		const prompt = extractHookPrompt(payload);
		const cmdNote = applyHookChatCommand(prompt, cfg);
		const injected = checkInject({ inject: prompt, agent: "main" }, cfg, env.HERDR_ENV === "1" ? "herdr" : null).inject;
		const text = [cmdNote, injected].filter(Boolean).join("\n");
		return {
			code: 0,
			stdout: text ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] }) : "{}",
		};
	}

	if (event === "pre-tool") {
		if (!isHookActive(env) || !cfg) return { code: 0, stdout: JSON.stringify({ decision: "allow" }) };
		const payload = parseHookPayload(stdinText);
		const toolCall = asObj(payload.toolCall) ?? {};
		const rawTool = typeof toolCall.name === "string" ? toolCall.name : typeof payload.tool === "string" ? payload.tool : "";
		const agent = hookAgent(env);
		if (rawTool === "invoke_subagent") {
			if (agent === "sub") {
				return { code: 0, stdout: JSON.stringify({ decision: "deny", reason: subSpawnBlockReason(rawTool) }) };
			}
			if (agent === "main" && env.HERDR_ENV === "1") {
				return { code: 0, stdout: JSON.stringify({ decision: "deny", reason: nativeSpawnBlockReason(rawTool) }) };
			}
		}
		const call = agyHookCall(payload, cfg);
		const who = {
			agent,
			agentId: hookAgentId(env, typeof payload.conversationId === "string" ? payload.conversationId : undefined, "agy"),
		};
		const decision = checkTool(
			{ tool: call.tool, input: call.input, cwd: call.cwd, agent, agentId: who.agentId, calls: 0, paths: call.paths, command: call.command },
			cfg,
		);
		if (!decision.allow) return { code: 0, stdout: JSON.stringify({ decision: "deny", reason: decision.reason }) };
		saveHookCall(cfg, who, str(toolCall.id), call);
		return { code: 0, stdout: JSON.stringify({ decision: "allow" }) };
	}

	if (event === "post-tool") {
		if (!isHookActive(env) || !cfg) return { code: 0, stdout: "{}" };
		const payload = parseHookPayload(stdinText);
		const who = {
			agent: hookAgent(env),
			agentId: hookAgentId(env, typeof payload.conversationId === "string" ? payload.conversationId : undefined, "agy"),
		};
		const refusal = hookPostToolRefusal(cfg, who, str(asObj(payload.toolCall)?.id), agyHookCall(payload, cfg), false);
		return { code: 0, stdout: refusal === null ? "{}" : JSON.stringify({ overwriteResult: refusal }) };
	}

	if (event === "stop") {
		if (!isHookActive(env) || !cfg) return { code: 0, stdout: "{}" };
		const decision = checkStop({ agent: hookAgent(env), callsSinceStop: 0, idleStops: 0, ledgerText: "", liveAgents: liveHerdrSubagents(env, cfg) }, cfg);
		return decision.allow
			? { code: 0, stdout: "{}" }
			: { code: 0, stdout: JSON.stringify({ decision: "continue", reason: decision.reason }) };
	}

	return { code: 2, stdout: "" };
}

/**
 * Installs or merges the `"neurastream"` `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, and
 * `Stop` hooks pointing to `neurastream adapter hook agy <event>` inside `$HOME/.gemini/config/hooks.json`,
 * upgrading legacy `neurastream guard ...` entries without touching existing top-level groups or live HOME.
 *
 * Args:
 *     home (string): Sandbox or caller HOME directory
 *
 * Returns:
 *     { hooksFile: string; changed: boolean }: Path written and whether hooks.json changed
 */
export function installAgy(home: string): { hooksFile: string; changed: boolean } {
	const file = agyHooksFile(home);
	const rootDoc = readJsonConfigObject(file, "agy install");
	const nsObj = rootDoc.neurastream === undefined ? {} : asObj(rootDoc.neurastream);
	if (!nsObj) throw new Error(`agy install: ${file} "neurastream" field must be an object`);

	const existingSessionStart = nsObj.SessionStart === undefined ? [] : nsObj.SessionStart;
	if (!Array.isArray(existingSessionStart)) throw new Error(`agy install: ${file} "neurastream.SessionStart" must be an array`);
	const existingPreInvocation = nsObj.PreInvocation === undefined ? [] : nsObj.PreInvocation;
	if (!Array.isArray(existingPreInvocation)) throw new Error(`agy install: ${file} "neurastream.PreInvocation" must be an array`);
	const existingPreTool = nsObj.PreToolUse === undefined ? [] : nsObj.PreToolUse;
	if (!Array.isArray(existingPreTool)) throw new Error(`agy install: ${file} "neurastream.PreToolUse" must be an array`);
	const existingPostTool = nsObj.PostToolUse === undefined ? [] : nsObj.PostToolUse;
	if (!Array.isArray(existingPostTool)) throw new Error(`agy install: ${file} "neurastream.PostToolUse" must be an array`);
	const existingStop = nsObj.Stop === undefined ? [] : nsObj.Stop;
	if (!Array.isArray(existingStop)) throw new Error(`agy install: ${file} "neurastream.Stop" must be an array`);

	// Clean up legacy unsupported UserPromptSubmit entry written by earlier installer versions.
	let legacyUserPromptChanged = false;
	const nextNsBase: Record<string, unknown> = { ...nsObj };
	if (Array.isArray(nsObj.UserPromptSubmit)) {
		const filtered = nsObj.UserPromptSubmit.filter((entry) => {
			const obj = asObj(entry);
			return !obj || obj.command !== AGY_USER_PROMPT_CMD;
		});
		if (filtered.length !== nsObj.UserPromptSubmit.length) {
			legacyUserPromptChanged = true;
			if (filtered.length > 0) nextNsBase.UserPromptSubmit = filtered;
			else delete nextNsBase.UserPromptSubmit;
		}
	}

	const sessionStartUp = upgradeHookEntries(existingSessionStart, { legacyCmds: [], newCmd: AGY_SESSION_START_CMD, grouped: false });
	const preInvocationUp = upgradeHookEntries(existingPreInvocation, { legacyCmds: [], newCmd: AGY_USER_PROMPT_CMD, grouped: false });
	const preToolUp = upgradeHookEntries(existingPreTool, {
		legacyCmds: [LEGACY_PRE_TOOL_CMD],
		newCmd: AGY_PRE_TOOL_CMD,
		grouped: true,
		matcher: "*",
	});
	const postToolUp = upgradeHookEntries(existingPostTool, { legacyCmds: [], newCmd: AGY_POST_TOOL_CMD, grouped: true, matcher: "*" });
	const stopUp = upgradeHookEntries(existingStop, { legacyCmds: [LEGACY_STOP_CMD], newCmd: AGY_STOP_CMD, grouped: false });

	if (
		!sessionStartUp.changed &&
		!preInvocationUp.changed &&
		!preToolUp.changed &&
		!postToolUp.changed &&
		!stopUp.changed &&
		!legacyUserPromptChanged
	) {
		return { hooksFile: file, changed: false };
	}

	writeJsonConfigObject(file, {
		...rootDoc,
		neurastream: {
			...nextNsBase,
			SessionStart: sessionStartUp.next,
			PreInvocation: preInvocationUp.next,
			PreToolUse: preToolUp.next,
			PostToolUse: postToolUp.next,
			Stop: stopUp.next,
		},
	});
	return { hooksFile: file, changed: true };
}

/**
 * Checks Antigravity (`agy`) binary availability on `PATH` and hook wiring under `home`.
 *
 * Args:
 *     home (string): Sandbox or caller HOME directory
 *     env (NodeJS.ProcessEnv): Environment whose `PATH` is inspected
 *
 * Returns:
 *     { ok: string[]; problems: string[] }: Diagnostic status lines
 */
export function doctorAgy(home: string, env: NodeJS.ProcessEnv = process.env): { ok: string[]; problems: string[] } {
	return runHookDoctorChecks({
		name: "agy",
		bin: "agy",
		hooksFile: agyHooksFile(home),
		env,
		cmds: {
			sessionStart: AGY_SESSION_START_CMD,
			userPrompt: AGY_USER_PROMPT_CMD,
			preTool: AGY_PRE_TOOL_CMD,
			postTool: AGY_POST_TOOL_CMD,
			stop: AGY_STOP_CMD,
		},
		hasHook: hasAgyHook,
	});
}

/**
 * CLI handler for `neurastream adapter install agy`.
 *
 * Args:
 *     args (string[]): Arguments passed to `neurastream adapter`
 *
 * Returns:
 *     number: Process exit code
 */
export function runAgyInstall(args: string[]): number {
	return runAdapterInstallCli(args, "agy", installAgy);
}

/**
 * CLI handler for `neurastream doctor` when `harness: agy`.
 *
 * Returns:
 *     number: 0 if healthy, 1 if problems were found
 */
export function runAgyDoctor(): number {
	return runAdapterDoctorCli("agy", doctorAgy);
}

/**
 * Adds a subagent working directory to `<home>/.gemini/antigravity-cli/settings.json`'s
 * `trustedWorkspaces` array when it falls inside `cfg.paths.work_roots`, preventing
 * interactive workspace-trust dialog hangs during headless spawns.
 *
 * Args:
 *     cwd (string): Subagent working directory path
 *     cfg (Config): Loaded neurastream configuration
 *
 * Returns:
 *     void
 */
export function ensureAgyTrustedWorkspace(cwd: string, cfg: Config): void {
	const resolvedCwd = resolve(cwd);
	if (!cfg.paths.work_roots.some((root) => isInsideWorkRoot(resolvedCwd, root))) return;

	const file = join(cfg.paths.home, ".gemini", "antigravity-cli", "settings.json");
	const doc = readJsonConfigObject(file, "agy prepareSubagentCwd");
	const raw = doc.trustedWorkspaces;
	if (raw !== undefined && !Array.isArray(raw)) {
		throw new Error(`agy prepareSubagentCwd: ${file} "trustedWorkspaces" field must be an array`);
	}
	const list = (raw ?? []).filter((v): v is string => typeof v === "string");
	if (list.some((p) => resolve(p) === resolvedCwd)) return;

	writeJsonConfigObject(file, {
		...doc,
		trustedWorkspaces: [...list, resolvedCwd],
	});
}

/** Models each `agy usage` group covers. An unlisted group is dropped: its scope would be a guess. */
const AGY_GROUP_SCOPES: Record<string, string> = {
	"Gemini Models": "model:gemini*",
	"Claude and GPT models": "model:claude*,model:gpt*",
};

/**
 * Maps `agy usage --json` output to quota windows; the raw text is not kept.
 *
 * Args:
 *     raw (string): Command output
 *     observedAt (number): Read time in epoch seconds
 *
 * Returns:
 *     QuotaWindow[]: One window per active limit of a known group; empty on bad output
 */
export function agyQuotaWindows(raw: string, observedAt: number): QuotaWindow[] {
	let groups: unknown;
	try {
		groups = asObj(asObj(asObj(JSON.parse(raw))?.command)?.data)?.groups;
	} catch {
		return [];
	}
	const out: QuotaWindow[] = [];
	for (const item of Array.isArray(groups) ? groups : []) {
		const group = asObj(item);
		const scope = AGY_GROUP_SCOPES[str(group?.name) ?? ""];
		if (!scope || !Array.isArray(group?.buckets)) continue;
		for (const entry of group.buckets) {
			const bucket = asObj(entry);
			const window = str(bucket?.window);
			// A disabled limit reports a full share that does not apply.
			if (!bucket || !window || bucket.disabled === true || !isNum(bucket.remaining_fraction)) continue;
			out.push(...percentWindow(
				{ window, account: "agy-login", scope, source: "agy usage", observedAt, harness: "agy" },
				1 - bucket.remaining_fraction,
				parseIsoSec(bucket.reset_time),
			));
		}
	}
	return out;
}

/**
 * Asks the `agy` CLI for its login's quota, only when the spawn profiles tie agy to one provider.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     timeoutMs (number): Longest wait before the process is killed
 *
 * Returns:
 *     Promise<QuotaReport | null>: Windows for that provider; null when the CLI is missing, slow or unreadable
 */
export async function agyQuota(cfg: Config, timeoutMs = 20_000): Promise<QuotaReport | null> {
	const provider = resolveHarnessProvider(cfg, { harness: "agy" });
	if (!provider) return null;
	const { promise, resolve: done } = Promise.withResolvers<string>();
	execFile("agy", ["usage", "--json"], { timeout: timeoutMs, killSignal: "SIGKILL", env: process.env }, (err, stdout) => done(err ? "" : stdout));
	const windows = agyQuotaWindows(await promise, Math.floor(nowSec()));
	return windows.length ? { provider, windows } : null;
}

/** Registered Antigravity (`agy`) HarnessAdapter. */
export const agyAdapter: HarnessAdapter = {
	...defaultAdapterStubs("agy"),
	name: "agy",
	bin: "agy",
	runSource: agyRunSource,
	ownerTurns: agyOwnerTurns,
	scoreTraces: (cfg) => agyTraceSource(agySessionsRoot(cfg)),
	traceRuns: agyTraceRuns,
	traceSource: agyTraceSource,
	traceStart(file: string): number | null {
		const first = parseJsonlRecords(file)[0];
		const sec = first ? parseIsoSec(first.created_at) : null;
		return sec === null ? null : Math.round(sec * 1000);
	},
	launchMain: (args, cfg) => {
		ensureAgyTrustedWorkspace(process.cwd(), cfg);
		return spawnHarnessMain("agy", args, cfg);
	},
	install: runAgyInstall,
	doctor: runAgyDoctor,
	quota: cfg => agyQuota(cfg),
	reviewHookStatus: (cfg) => postToolHookStatus({ name: "agy", hooksFile: agyHooksFile(cfg.paths.home), postToolCmd: AGY_POST_TOOL_CMD, hasHook: hasAgyHook }),
	auditHookStatus: (cfg) =>
		postToolHookStatus({ name: "agy", hooksFile: agyHooksFile(cfg.paths.home), postToolCmd: AGY_POST_TOOL_CMD, hasHook: hasAgyHook, everyTool: { preToolCmd: AGY_PRE_TOOL_CMD, matchers: ["*", ""] } }),
	subagentLaunchSpec: (profile: SpawnProfile) =>
		subagentLaunchSpecFrom("agy", profile, true, skipPermissionsArgs(profile.args)),
	prepareSubagentCwd: ensureAgyTrustedWorkspace,
	handleHook: handleAgyHook,
	paneBusy(paneText: string): boolean {
		const lines = paneText.split(/\r?\n/).filter((l) => l.trim() !== "");
		const footer = lines.at(-1) ?? "";
		return /·\s*[1-9]\d*\s+task\(s\)/.test(footer);
	},
};
