// Codex CLI (`codex`) harness adapter: subagent launch spec, rollout JSONL RunSource/TraceSource,
// sandbox-safe hooks.json installer (SessionStart + PreToolUse + Stop), and doctor checks.

import { basename, join } from "node:path";
import type { OwnerTurn, Run, RunSource, TraceEvent, TraceRun, TraceSource, TraceUsage } from "../../core/adapter.ts";
import { nowSec } from "../../core/clock.ts";
import type { Config } from "../../core/config.ts";
import { percentWindow, quotaMaxAge, type QuotaReport } from "../../core/provider-state.ts";
import type { SpawnProfile } from "../../core/runner.ts";
import { asObj } from "../../core/pyjson.ts";
import { LEGACY_PRE_TOOL_CMD, LEGACY_STOP_CMD } from "../hook-bridge.ts";
import type { HarnessAdapter } from "../index.ts";
import {
	addUsageTotals,
	buildRunRecord,
	collectOwnerTurns,
	collectTraceRuns,
	createTraceSource,
	createTranscriptRunSource,
	defaultAdapterStubs,
	findFiles,
	handleStandardHook,
	installGroupedHooksJson,
	isNum,
	num,
	parseIsoSec,
	parseJsonlRecords,
	postToolHookStatus,
	resolveHarnessProvider,
	runAdapterDoctorCli,
	runAdapterInstallCli,
	runHookDoctorChecks,
	spawnHarnessMain,
	statMtimeSec,
	str,
	subagentLaunchSpecFrom,
} from "../shared.ts";

/** Hook command wired into Codex CLI's SessionStart lifecycle. */
export const CODEX_SESSION_START_CMD = "neurastream adapter hook codex session-start";

/** Hook command wired into Codex CLI's UserPromptSubmit lifecycle. */
export const CODEX_USER_PROMPT_CMD = "neurastream adapter hook codex user-prompt";

/** Hook command wired into Codex CLI's PreToolUse lifecycle. */
export const CODEX_PRE_TOOL_CMD = "neurastream adapter hook codex pre-tool";

/** Hook command wired into Codex CLI's PostToolUse lifecycle. */
export const CODEX_POST_TOOL_CMD = "neurastream adapter hook codex post-tool";

/** Hook command wired into Codex CLI's Stop lifecycle. */
export const CODEX_STOP_CMD = "neurastream adapter hook codex stop";

const CODEX_TOOL_MAP: Record<string, string> = {
	shell_command: "bash",
	exec_command: "bash",
	shell: "bash",
	Bash: "bash",
	write_file: "write",
	Write: "write",
	apply_patch: "edit",
	edit_file: "edit",
	Edit: "edit",
	read_file: "read",
	Read: "read",
	Grep: "grep",
	Glob: "glob",
};

/**
 * Returns the path to Codex CLI's hooks configuration file under `home`.
 *
 * Args:
 *     home (string): Sandbox or caller HOME directory
 *
 * Returns:
 *     string: Path to `$HOME/.codex/hooks.json`
 */
export function codexHooksFile(home: string): string {
	return join(home, ".codex", "hooks.json");
}

/**
 * Returns the default Codex CLI sessions root containing rollout JSONL files.
 *
 * Args:
 *     home (string): Sandbox or caller HOME directory
 *
 * Returns:
 *     string: Path to `$HOME/.codex/sessions`
 */
export function codexSessionsRoot(home: string): string {
	return join(home, ".codex", "sessions");
}

function codexRoot(cfg: Config): string {
	return cfg.adapter?.name === "codex" && cfg.adapter.sessions ? cfg.adapter.sessions : codexSessionsRoot(cfg.paths.home);
}

/**
 * Recursively discovers `*.jsonl` rollout logs beneath `root`.
 *
 * Args:
 *     root (string): Root directory to search
 *     maxDepth (number): Maximum recursion depth
 *
 * Returns:
 *     string[]: Sorted list of discovered rollout file paths
 */
export function findCodexTranscripts(root: string, maxDepth = 5): string[] {
	return findFiles(root, (name) => name.endsWith(".jsonl"), maxDepth);
}

/**
 * Derives a stable run id from a Codex rollout JSONL file path (falling back to the file stem).
 *
 * Args:
 *     file (string): Full path to a `.jsonl` rollout file
 *     _root (string): Sessions root directory
 *
 * Returns:
 *     string: Session/run identifier
 */
export function codexRunIdFromPath(file: string, _root?: string): string {
	const stem = basename(file, ".jsonl");
	return stem && stem !== "." ? stem : "codex";
}

function codexRunId(records: Record<string, unknown>[], file: string): string {
	for (const rec of records) {
		if (rec.type === "session_meta") {
			const payload = asObj(rec.payload);
			const id = str(payload?.id) ?? str(payload?.session_id);
			if (id) return id;
		}
	}
	return codexRunIdFromPath(file);
}

function formatModel(provider: string | undefined, model: string | undefined): string | undefined {
	if (provider && model) return model.includes("/") ? model : `${provider}/${model}`;
	return model;
}

function normalizeCodexUsage(u: Record<string, unknown>): TraceUsage {
	const rawInput = num(u.input_tokens ?? u.input);
	const output = num(u.output_tokens ?? u.output);
	const cacheRead = num(u.cached_input_tokens ?? u.cache_read_input_tokens ?? u.cacheRead);
	const cacheWrite = num(u.cache_creation_input_tokens ?? u.cacheWrite);
	const hasTotal = isNum(u.total_tokens) || isNum(u.totalTokens);
	const explicitTotal = num(u.total_tokens ?? u.totalTokens);
	// OpenAI/Codex `input_tokens` typically includes `cached_input_tokens` when `total_tokens === input_tokens + output_tokens`.
	const input = hasTotal && cacheRead > 0 && rawInput >= cacheRead && rawInput + output === explicitTotal ? rawInput - cacheRead : rawInput;
	const totalTokens = hasTotal ? explicitTotal : input + output + cacheRead + cacheWrite;
	const costObj = asObj(u.cost);
	const cost = costObj ? num(costObj.total) : num(u.cost);
	return { input, output, cacheRead, cacheWrite, totalTokens, cost };
}

interface CodexTokenTracker {
	lastCumulativeTotal: number | null;
	prevTotals: TraceUsage | null;
}

function extractTokenCountUsage(payload: Record<string, unknown>, tracker: CodexTokenTracker): TraceUsage | undefined {
	const info = asObj(payload.info);
	const totalObj = info ? asObj(info.total_token_usage) : null;
	const lastObj = info ? asObj(info.last_token_usage) : null;

	if (totalObj) {
		const cumTotal = num(totalObj.total_tokens);
		if (tracker.lastCumulativeTotal !== null && cumTotal === tracker.lastCumulativeTotal) return undefined;
		tracker.lastCumulativeTotal = cumTotal;
		if (lastObj) {
			tracker.prevTotals = normalizeCodexUsage(totalObj);
			return normalizeCodexUsage(lastObj);
		}
		const current = normalizeCodexUsage(totalObj);
		const prev = tracker.prevTotals;
		tracker.prevTotals = current;
		if (!prev) return current;
		return {
			input: Math.max(0, current.input - prev.input),
			output: Math.max(0, current.output - prev.output),
			cacheRead: Math.max(0, current.cacheRead - prev.cacheRead),
			cacheWrite: Math.max(0, current.cacheWrite - prev.cacheWrite),
			totalTokens: Math.max(0, current.totalTokens - prev.totalTokens),
			cost: current.cost === null || prev.cost === null ? null : Math.max(0, current.cost - prev.cost),
		};
	}

	if (lastObj) return normalizeCodexUsage(lastObj);

	const direct =
		asObj(payload.usage) ?? (isNum(payload.input_tokens) || isNum(payload.output_tokens) || isNum(payload.total_tokens) ? payload : null);
	return direct ? normalizeCodexUsage(direct) : undefined;
}

function parseCodexToolArgs(payload: Record<string, unknown>): Record<string, unknown> {
	const raw = payload.arguments ?? payload.args ?? payload.input;
	if (typeof raw === "string") {
		try {
			const parsed = asObj(JSON.parse(raw));
			if (parsed) return parsed;
		} catch {
			// keep non-JSON string under raw
		}
		return raw.trim() ? { raw } : {};
	}
	return asObj(raw) ?? {};
}

function textFromCodexContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		const obj = asObj(item);
		if (!obj) continue;
		if (typeof obj.text === "string" && obj.text) parts.push(obj.text);
		else if (typeof obj.content === "string" && obj.content) parts.push(obj.content);
	}
	return parts.join("\n");
}

function statusFromCodexRecords(records: Record<string, unknown>[]): { status: Run["status"]; detail: string } {
	let status: Run["status"] = "done";
	let detail = "done";
	for (const rec of records) {
		if (rec.type !== "event_msg") continue;
		const payload = asObj(rec.payload);
		const evType = str(payload?.type);
		if (!evType) continue;
		if (evType === "turn_aborted" || evType === "error" || evType === "task_failed") {
			status = "died";
			detail = "DIED: error";
		} else if (evType === "task_started" || evType === "turn_started") {
			status = "running";
			detail = "RUNNING";
		} else if (evType === "turn_complete" || evType === "task_complete") {
			const rawStatus = typeof payload?.status === "string" ? payload.status.toUpperCase() : "";
			if (rawStatus === "ERROR" || rawStatus === "FAILED") {
				status = "died";
				detail = "DIED: error";
			} else {
				status = "done";
				detail = "done";
			}
		}
	}
	return { status, detail };
}

function buildRunFromCodexFile(file: string, since: number): Run | null {
	const mtimeSec = statMtimeSec(file);
	if (mtimeSec === null) return null;
	const records = parseJsonlRecords(file);
	const tracker: CodexTokenTracker = { lastCumulativeTotal: null, prevTotals: null };

	let startedAt: number | null = null;
	let lastTs: number | null = null;
	let provider: string | undefined;
	let modelName: string | undefined;
	let calls = 0;
	const totals = { tokens: 0, cacheRead: 0, cost: 0, inputTokens: 0, prefillTokens: 0 };

	for (const rec of records) {
		const payload = asObj(rec.payload);
		const ts = parseIsoSec(rec.timestamp) ?? parseIsoSec(payload?.timestamp);
		if (ts !== null) {
			if (startedAt === null) startedAt = ts;
			lastTs = ts;
		}
		if ((rec.type === "session_meta" || rec.type === "turn_context") && payload) {
			provider = str(payload.model_provider) ?? provider;
			modelName = str(payload.model) ?? modelName;
		} else if (rec.type === "event_msg" && payload && payload.type === "token_count") {
			const usage = extractTokenCountUsage(payload, tracker);
			if (usage) {
				calls++;
				addUsageTotals(totals, usage);
			}
		}
	}

	const lastWriteAt = lastTs ?? mtimeSec;
	if (lastWriteAt < since) return null;
	const { status, detail } = statusFromCodexRecords(records);
	return buildRunRecord({
		id: codexRunId(records, file),
		model: formatModel(provider, modelName) ?? "?",
		calls,
		...totals,
		status,
		detail,
		startedAt,
		lastWriteAt,
	});
}

/**
 * Parses a Codex CLI rollout JSONL file into core `TraceEvent` items.
 *
 * Args:
 *     file (string): Path to the `.jsonl` rollout file
 *     runId (string): Run identifier assigned to emitted events
 *
 * Returns:
 *     TraceEvent[]: Normalized trace events in file order
 */
export function parseCodexTraceFile(file: string, runId: string): TraceEvent[] {
	const records = parseJsonlRecords(file);
	const events: TraceEvent[] = [];
	const toolByCallId = new Map<string, string>();
	const tracker: CodexTokenTracker = { lastCumulativeTotal: null, prevTotals: null };

	let provider: string | undefined;
	let modelName: string | undefined;

	for (const rec of records) {
		const payload = asObj(rec.payload);
		if (!payload) continue;
		const ts = parseIsoSec(rec.timestamp) ?? parseIsoSec(payload.timestamp);
		const type = typeof rec.type === "string" ? rec.type : "";

		if (type === "session_meta") {
			provider = str(payload.model_provider) ?? provider;
			modelName = str(payload.model) ?? modelName;
			continue;
		}

		if (type === "turn_context") {
			const nextProvider = str(payload.model_provider) ?? provider;
			const nextModel = str(payload.model);
			if (nextModel && (nextModel !== modelName || nextProvider !== provider)) {
				events.push({ kind: "modelChange", ts, runId, model: nextModel, provider: nextProvider });
			}
			provider = nextProvider;
			modelName = nextModel ?? modelName;
			continue;
		}

		if (type === "event_msg") {
			if (payload.type === "token_count") {
				const usage = extractTokenCountUsage(payload, tracker);
				if (usage) events.push({ kind: "usage", ts, runId, model: modelName, provider, usage });
			}
			continue;
		}

		if (type === "response_item") {
			const itemType = str(payload.type);
			if (itemType === "message") {
				if (payload.role !== "assistant") continue;
				const text = textFromCodexContent(payload.content);
				if (text.trim()) events.push({ kind: "assistantText", ts, runId, text, model: modelName, provider });
				continue;
			}
			if (itemType === "function_call" || itemType === "custom_tool_call") {
				const tool = str(payload.name) ?? "?";
				const callId = str(payload.call_id) ?? str(payload.id);
				if (callId) toolByCallId.set(callId, tool);
				events.push({ kind: "toolCall", ts, runId, tool, args: parseCodexToolArgs(payload), callId, model: modelName, provider });
				continue;
			}
			if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
				const callId = str(payload.call_id) ?? str(payload.id);
				const tool = str(payload.name) ?? (callId ? toolByCallId.get(callId) : undefined);
				const rawOut = payload.output ?? payload.content;
				const text = typeof rawOut === "string" ? rawOut : textFromCodexContent(rawOut);
				const isError = payload.is_error === true || payload.status === "error";
				events.push({ kind: "toolResult", ts, runId, tool, callId, isError, text });
			}
		}
	}
	return events;
}

/**
 * Creates a `RunSource` backed by Codex CLI rollout JSONL files under `cfg`.
 *
 * Args:
 *     cfg (Config): Loaded neurastream configuration
 *
 * Returns:
 *     RunSource: RunSource reading Codex CLI rollout sessions
 */
export function codexRunSource(cfg: Config): RunSource {
	const root = codexRoot(cfg);
	return createTranscriptRunSource(() => findCodexTranscripts(root), buildRunFromCodexFile);
}

/**
 * Lists Codex CLI trace runs discovered under `root`.
 *
 * Args:
 *     root (string): Codex sessions root directory
 *
 * Returns:
 *     TraceRun[]: Discovered trace runs sorted by run id
 */
export function codexTraceRuns(root: string): TraceRun[] {
	return collectTraceRuns(findCodexTranscripts(root), (file) => codexRunId(parseJsonlRecords(file), file));
}

/**
 * Creates a `TraceSource` over Codex CLI rollout JSONL files under `root`.
 *
 * Args:
 *     root (string): Codex sessions root directory
 *
 * Returns:
 *     TraceSource: TraceSource returning events for a requested run id
 */
export function codexTraceSource(root: string): TraceSource {
	return createTraceSource(root, codexTraceRuns, parseCodexTraceFile);
}

/**
 * Extracts owner prompts (`role === "user"`) and Main replies (`role === "assistant"`) from Codex
 * CLI `response_item` message records at or after `since`.
 *
 * Args:
 *     cfg (Config): Loaded neurastream configuration
 *     since (number): Minimum Unix timestamp in seconds
 *
 * Returns:
 *     OwnerTurn[]: Extracted turns sorted ascending by timestamp
 */
export function codexOwnerTurns(cfg: Config, since: number): OwnerTurn[] {
	return collectOwnerTurns(findCodexTranscripts(codexRoot(cfg)), since, (rec, cutoff): OwnerTurn | null => {
		if (rec.type !== "response_item") return null;
		const payload = asObj(rec.payload);
		if (!payload || str(payload.type) !== "message") return null;
		const at = parseIsoSec(rec.timestamp) ?? parseIsoSec(payload.timestamp);
		if (at === null || at < cutoff) return null;
		const role = payload.role === "user" ? "owner" : payload.role === "assistant" ? "main" : null;
		if (!role) return null;
		const text = textFromCodexContent(payload.content).trim();
		return text ? { at, role, text } : null;
	});
}

/**
 * Translates Codex CLI `SessionStart`, `UserPromptSubmit`, `PreToolUse`, and `Stop` hook payloads
 * into core guard calls and Codex hook JSON.
 *
 * Args:
 *     event (string): Hook lifecycle event (`"session-start"`, `"user-prompt"`, `"pre-tool"`, or `"stop"`)
 *     stdinText (string): Raw JSON payload from Codex CLI
 *     cfg (Config | undefined): Loaded config when active; undefined on inactive fast-path
 *     env (NodeJS.ProcessEnv): Process environment variables
 *
 * Returns:
 *     { code: number; stdout: string }: Exit code and Codex hook JSON (empty on allow/inactive)
 */
export function handleCodexHook(
	event: string,
	stdinText: string,
	cfg: Config | undefined,
	env: NodeJS.ProcessEnv = process.env,
): { code: number; stdout: string } {
	return handleStandardHook({
		event,
		stdinText,
		cfg,
		env,
		defaultId: "codex",
		toolMap: CODEX_TOOL_MAP,
		nativeSpawnTools: ["spawn_agent"],
		fallbackSessionId: (payload) => str(payload.session_id) ?? str(payload.thread_id),
		// Codex's PreToolUse wire decision is "approve" | "block"; "deny" is rejected as invalid hook output.
		formatPreToolDeny: (reason) => JSON.stringify({ decision: "block", reason }),
		formatPostToolDeny: (reason) => JSON.stringify({ decision: "block", reason }),
	});
}

/**
 * Idempotently merges `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, and `Stop` hooks into
 * `$HOME/.codex/hooks.json`, upgrading legacy `neurastream guard ...` entries and detecting both
 * flat `{ command }` and grouped `{ hooks: [...] }` forms while preserving all existing entries.
 *
 * Args:
 *     home (string): Sandbox or caller HOME directory
 *
 * Returns:
 *     { hooksFile: string; changed: boolean }: Hooks path and whether the file changed
 */
export function installCodex(home: string): { hooksFile: string; changed: boolean } {
	return installGroupedHooksJson({
		file: codexHooksFile(home),
		label: "codex install",
		legacyPreToolCmd: LEGACY_PRE_TOOL_CMD,
		legacyStopCmd: LEGACY_STOP_CMD,
		cmds: {
			sessionStart: CODEX_SESSION_START_CMD,
			userPrompt: CODEX_USER_PROMPT_CMD,
			preTool: CODEX_PRE_TOOL_CMD,
			postTool: CODEX_POST_TOOL_CMD,
			stop: CODEX_STOP_CMD,
		},
	});
}

/**
 * Checks Codex CLI (`codex`) binary availability on `PATH` and hook wiring under `home`.
 *
 * Args:
 *     home (string): Sandbox or caller HOME directory
 *     env (NodeJS.ProcessEnv): Environment whose `PATH` is inspected
 *
 * Returns:
 *     { ok: string[]; problems: string[] }: Diagnostic status lines
 */
export function doctorCodex(home: string, env: NodeJS.ProcessEnv = process.env): { ok: string[]; problems: string[] } {
	return runHookDoctorChecks({
		name: "codex",
		bin: "codex",
		hooksFile: codexHooksFile(home),
		env,
		cmds: {
			sessionStart: CODEX_SESSION_START_CMD,
			userPrompt: CODEX_USER_PROMPT_CMD,
			preTool: CODEX_PRE_TOOL_CMD,
			postTool: CODEX_POST_TOOL_CMD,
			stop: CODEX_STOP_CMD,
		},
	});
}

/**
 * CLI handler for `neurastream adapter install codex`.
 *
 * Args:
 *     args (string[]): Arguments passed to `neurastream adapter`
 *
 * Returns:
 *     number: Process exit code
 */
export function runCodexInstall(args: string[]): number {
	return runAdapterInstallCli(args, "codex", installCodex);
}

/**
 * CLI handler for `neurastream doctor` when `harness: codex`.
 *
 * Returns:
 *     number: 0 if healthy, 1 if problems were found
 */
export function runCodexDoctor(): number {
	return runAdapterDoctorCli("codex", doctorCodex);
}

/**
 * Builds the `herdr` subagent launch specification for `codex`, prepending `-a never` and
 * `--dangerously-bypass-hook-trust` unless equivalent flags are already present in `profile.args`.
 * With `--add-dir` and no sandbox flag it also prepends `-s workspace-write`: codex ignores extra
 * writable roots under its default read-only sandbox and exits before the pane is ready.
 *
 * Args:
 *     profile (SpawnProfile): Resolved subagent spawn profile
 *
 * Returns:
 *     { kind: string; args: string[]; env?: Record<string, string> }: Subagent launch spec
 */
export function codexSubagentLaunchSpec(profile: SpawnProfile): { kind: string; args: string[]; env?: Record<string, string> } {
	const hasApproval = profile.args.some(
		(arg) => arg === "-a" || arg.startsWith("-a=") || arg === "--ask-for-approval" || arg.startsWith("--ask-for-approval="),
	);
	const hasBypassTrust = profile.args.includes("--dangerously-bypass-hook-trust");
	const hasSandbox = profile.args.some(
		(arg) =>
			arg === "-s" ||
			arg.startsWith("--sandbox") ||
			arg === "--full-auto" ||
			arg === "--dangerously-bypass-approvals-and-sandbox",
	);
	const needsWritableSandbox = !hasSandbox && profile.args.includes("--add-dir");
	const defaultArgs = [
		...(hasApproval ? [] : ["-a", "never"]),
		...(hasBypassTrust ? [] : ["--dangerously-bypass-hook-trust"]),
		...(needsWritableSandbox ? ["-s", "workspace-write"] : []),
	];
	return subagentLaunchSpecFrom("codex", profile, true, defaultArgs);
}

/**
 * Takes the newest rate-limit event the Codex CLI logged within the quota age limit.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *
 * Returns:
 *     Promise<QuotaReport | null>: The login's windows, or null when no recent event or no single provider
 */
export async function codexQuota(cfg: Config): Promise<QuotaReport | null> {
	const provider = resolveHarnessProvider(cfg, { harness: "codex" });
	if (!provider) return null;
	const now = nowSec();
	let newest: { at: number; limits: Record<string, unknown> } | null = null;
	for (const file of findCodexTranscripts(codexRoot(cfg))) {
		if ((statMtimeSec(file) ?? 0) <= now - quotaMaxAge(cfg)) continue;
		for (const rec of parseJsonlRecords(file)) {
			const payload = asObj(rec.payload);
			if (rec.type !== "event_msg" || payload?.type !== "token_count") continue;
			const limits = asObj(payload.rate_limits);
			const at = parseIsoSec(rec.timestamp);
			// Other limit ids cover single models Codex does not name here.
			if (limits?.limit_id !== "codex" || at === null || (newest !== null && at < newest.at)) continue;
			newest = { at, limits };
		}
	}
	if (newest === null) return null;
	const { at, limits } = newest;
	const windows = ["primary", "secondary"].flatMap(key => {
		const limit = asObj(limits[key]);
		const minutes = limit?.window_minutes;
		if (!limit || !isNum(minutes) || !isNum(limit.used_percent)) return [];
		return percentWindow(
			{ window: minutes >= 1440 ? `${minutes / 1440}d` : `${minutes / 60}h`, account: "codex-login", scope: "*", source: "codex sessions", observedAt: Math.floor(at), harness: "codex" },
			limit.used_percent / 100,
			limit.resets_at,
		);
	});
	return windows.length ? { provider, windows } : null;
}

/** Registered Codex CLI (`codex`) HarnessAdapter. */
export const codexAdapter: HarnessAdapter = {
	...defaultAdapterStubs("codex"),
	name: "codex",
	bin: "codex",
	runSource: codexRunSource,
	ownerTurns: codexOwnerTurns,
	scoreTraces: (cfg) => codexTraceSource(codexRoot(cfg)),
	traceRuns: codexTraceRuns,
	traceSource: codexTraceSource,
	traceStart(file: string): number | null {
		for (const rec of parseJsonlRecords(file)) {
			const payload = asObj(rec.payload);
			const sec = parseIsoSec(rec.timestamp) ?? parseIsoSec(payload?.timestamp);
			if (sec !== null) return Math.round(sec * 1000);
		}
		return null;
	},
	launchMain: (args, cfg) => spawnHarnessMain("codex", args, cfg),
	install: runCodexInstall,
	doctor: runCodexDoctor,
	quota: codexQuota,
	reviewHookStatus: (cfg) => postToolHookStatus({ name: "codex", hooksFile: codexHooksFile(cfg.paths.home), postToolCmd: CODEX_POST_TOOL_CMD }),
	subagentLaunchSpec: codexSubagentLaunchSpec,
	handleHook: handleCodexHook,
};
