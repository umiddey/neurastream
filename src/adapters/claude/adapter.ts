// Claude Code (`claude`) harness adapter: subagent launch spec, project JSONL RunSource/TraceSource,
// sandbox-safe settings.json hook installer (SessionStart + PreToolUse + Stop), and doctor checks.

import { basename, join, resolve } from "node:path";
import type { OwnerTurn, Run, RunSource, TraceEvent, TraceRun, TraceSource, TraceUsage } from "../../core/adapter.ts";
import type { Config } from "../../core/config.ts";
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
	isInsideWorkRoot,
	num,
	parseIsoSec,
	parseJsonlRecords,
	postToolHookStatus,
	readJsonConfigObject,
	runAdapterDoctorCli,
	runAdapterInstallCli,
	runHookDoctorChecks,
	skipPermissionsArgs,
	spawnHarnessMain,
	statMtimeSec,
	str,
	subagentLaunchSpecFrom,
	writeJsonConfigObject,
} from "../shared.ts";

/** Hook command wired into Claude Code's SessionStart lifecycle. */
export const CLAUDE_SESSION_START_CMD = "neurastream adapter hook claude session-start";

/** Hook command wired into Claude Code's UserPromptSubmit lifecycle. */
export const CLAUDE_USER_PROMPT_CMD = "neurastream adapter hook claude user-prompt";

/** Hook command wired into Claude Code's PreToolUse lifecycle. */
export const CLAUDE_PRE_TOOL_CMD = "neurastream adapter hook claude pre-tool";

/** Hook command wired into Claude Code's PostToolUse and PostToolUseFailure lifecycles. */
export const CLAUDE_POST_TOOL_CMD = "neurastream adapter hook claude post-tool";

/** Hook command wired into Claude Code's Stop lifecycle. */
export const CLAUDE_STOP_CMD = "neurastream adapter hook claude stop";

const CLAUDE_TOOL_MAP: Record<string, string> = {
	Bash: "bash",
	Write: "write",
	Edit: "edit",
	MultiEdit: "edit",
	Read: "read",
	Grep: "grep",
	Glob: "glob",
	Find: "find",
	Task: "task",
	Agent: "task",
};

/**
 * Returns the path to Claude Code's settings file under `home`.
 *
 * Args:
 *     home (string): Sandbox or caller HOME directory
 *
 * Returns:
 *     string: Path to `$HOME/.claude/settings.json`
 */
export function claudeSettingsFile(home: string): string {
	return join(home, ".claude", "settings.json");
}

/**
 * Returns the default Claude Code projects root containing session JSONL files.
 *
 * Args:
 *     home (string): Sandbox or caller HOME directory
 *
 * Returns:
 *     string: Path to `$HOME/.claude/projects`
 */
export function claudeProjectsRoot(home: string): string {
	return join(home, ".claude", "projects");
}

function claudeSessionsRoot(cfg: Config): string {
	return cfg.adapter?.name === "claude" && cfg.adapter.sessions ? cfg.adapter.sessions : claudeProjectsRoot(cfg.paths.home);
}

/**
 * Recursively discovers `*.jsonl` session transcripts beneath `root`.
 *
 * Args:
 *     root (string): Root directory to search
 *     maxDepth (number): Maximum recursion depth
 *
 * Returns:
 *     string[]: Sorted list of discovered JSONL transcript file paths
 */
export function findClaudeTranscripts(root: string, maxDepth = 5): string[] {
	return findFiles(root, (name) => name.endsWith(".jsonl"), maxDepth);
}

/**
 * Derives a stable run id from a Claude Code JSONL file path (falling back to the file stem).
 *
 * Args:
 *     file (string): Full path to a `.jsonl` session file
 *     _root (string): Projects root directory
 *
 * Returns:
 *     string: Session/run identifier
 */
export function claudeRunIdFromPath(file: string, _root?: string): string {
	const stem = basename(file, ".jsonl");
	return stem && stem !== "." ? stem : "claude";
}

function claudeRunId(records: Record<string, unknown>[], file: string): string {
	for (const rec of records) {
		const sid = str(rec.sessionId);
		if (sid) return sid;
	}
	return claudeRunIdFromPath(file);
}

function usageFromClaudeRecord(rec: Record<string, unknown>, msg: Record<string, unknown>): TraceUsage | undefined {
	const u = asObj(msg.usage);
	if (!u) return undefined;
	const input = num(u.input_tokens);
	const output = num(u.output_tokens);
	const cacheRead = num(u.cache_read_input_tokens);
	const cacheWrite = num(u.cache_creation_input_tokens);
	const totalTokens = num(u.total_tokens) || input + output + cacheRead + cacheWrite;
	const cost = num(u.cost ?? rec.costUSD ?? rec.cost);
	return { input, output, cacheRead, cacheWrite, totalTokens, cost };
}

function textFromToolResultContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		const obj = asObj(item);
		if (!obj) continue;
		if (obj.type === "text" && typeof obj.text === "string") parts.push(obj.text);
		else if (typeof obj.content === "string") parts.push(obj.content);
	}
	return parts.join("\n");
}

function statusFromClaudeRecords(records: Record<string, unknown>[]): { status: Run["status"]; detail: string } {
	const last = records.at(-1);
	if (!last) return { status: "done", detail: "done" };
	const rawStatus = typeof last.status === "string" ? last.status.toUpperCase() : "";
	const subtype = typeof last.subtype === "string" ? last.subtype : "";
	if (
		last.isApiErrorMessage === true ||
		last.type === "error" ||
		subtype === "error_during_execution" ||
		rawStatus === "ERROR" ||
		rawStatus === "FAILED"
	) {
		return { status: "died", detail: "DIED: error" };
	}
	if (rawStatus === "WAITING") return { status: "waiting", detail: "WAITING: input" };
	const msg = asObj(last.message);
	if (rawStatus === "RUNNING" || rawStatus === "IN_PROGRESS" || (last.type === "assistant" && msg?.stop_reason === "tool_use")) {
		return { status: "running", detail: "RUNNING" };
	}
	return { status: "done", detail: "done" };
}

function buildRunFromClaudeFile(file: string, since: number): Run | null {
	const mtimeSec = statMtimeSec(file);
	if (mtimeSec === null) return null;
	const records = parseJsonlRecords(file);
	let startedAt: number | null = null;
	let lastTs: number | null = null;
	let model = "?";
	let calls = 0;
	const totals = { tokens: 0, cacheRead: 0, cost: 0, inputTokens: 0, prefillTokens: 0 };

	for (const rec of records) {
		const ts = parseIsoSec(rec.timestamp);
		if (ts !== null) {
			if (startedAt === null) startedAt = ts;
			lastTs = ts;
		}
		if (rec.type === "assistant") {
			const msg = asObj(rec.message) ?? rec;
			const recModel = str(msg.model) ?? str(rec.model);
			if (recModel) model = recModel;
			const usage = usageFromClaudeRecord(rec, msg);
			calls++;
			if (usage) addUsageTotals(totals, usage);
		}
	}

	const lastWriteAt = lastTs ?? mtimeSec;
	if (lastWriteAt < since) return null;
	const { status, detail } = statusFromClaudeRecords(records);
	return buildRunRecord({
		id: claudeRunId(records, file),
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
 * Parses a Claude Code session JSONL file into core `TraceEvent` items.
 *
 * Args:
 *     file (string): Path to the `.jsonl` session file
 *     runId (string): Run identifier assigned to emitted events
 *
 * Returns:
 *     TraceEvent[]: Normalized trace events in file order
 */
export function parseClaudeTraceFile(file: string, runId: string): TraceEvent[] {
	const records = parseJsonlRecords(file);
	const events: TraceEvent[] = [];
	const toolByCallId = new Map<string, string>();

	for (const rec of records) {
		const ts = parseIsoSec(rec.timestamp);
		const type = typeof rec.type === "string" ? rec.type : "";
		const msg = asObj(rec.message) ?? rec;

		if (type === "assistant") {
			const model = str(msg.model) ?? str(rec.model);
			const usage = usageFromClaudeRecord(rec, msg);
			const content = msg.content;
			let emitted = false;

			if (typeof content === "string") {
				if (content.trim()) {
					events.push({ kind: "assistantText", ts, runId, text: content, model, usage });
					emitted = true;
				}
			} else if (Array.isArray(content)) {
				for (const rawBlock of content) {
					const block = asObj(rawBlock);
					if (!block) continue;
					if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
						events.push({ kind: "assistantText", ts, runId, text: block.text, model, usage });
						emitted = true;
					} else if (block.type === "tool_use") {
						const tool = str(block.name) ?? "?";
						const callId = str(block.id);
						if (callId) toolByCallId.set(callId, tool);
						const args = asObj(block.input) ?? {};
						events.push({ kind: "toolCall", ts, runId, tool, args, callId, model, usage });
						emitted = true;
					}
				}
			}

			if (!emitted && usage) events.push({ kind: "usage", ts, runId, model, usage });
			continue;
		}

		if (type === "user") {
			const content = msg.content;
			if (!Array.isArray(content)) continue;
			for (const rawBlock of content) {
				const block = asObj(rawBlock);
				if (!block || block.type !== "tool_result") continue;
				const callId = str(block.tool_use_id) ?? str(block.call_id);
				const tool = str(block.name) ?? str(block.tool_name) ?? (callId ? toolByCallId.get(callId) : undefined);
				const isError = block.is_error === true;
				const text = textFromToolResultContent(block.content);
				events.push({ kind: "toolResult", ts, runId, tool, callId, isError, text });
			}
		}
	}
	return events;
}

/**
 * Creates a `RunSource` backed by Claude Code project JSONL files under `cfg`.
 *
 * Args:
 *     cfg (Config): Loaded neurastream configuration
 *
 * Returns:
 *     RunSource: RunSource reading Claude Code project sessions
 */
export function claudeRunSource(cfg: Config): RunSource {
	const root = claudeSessionsRoot(cfg);
	return createTranscriptRunSource(() => findClaudeTranscripts(root), buildRunFromClaudeFile);
}

/**
 * Lists Claude Code trace runs discovered under `root`.
 *
 * Args:
 *     root (string): Claude projects root directory
 *
 * Returns:
 *     TraceRun[]: Discovered trace runs sorted by run id
 */
export function claudeTraceRuns(root: string): TraceRun[] {
	return collectTraceRuns(findClaudeTranscripts(root), (file) => claudeRunId(parseJsonlRecords(file), file));
}

/**
 * Creates a `TraceSource` over Claude Code project JSONL files under `root`.
 *
 * Args:
 *     root (string): Claude projects root directory
 *
 * Returns:
 *     TraceSource: TraceSource returning events for a requested run id
 */
export function claudeTraceSource(root: string): TraceSource {
	return createTraceSource(root, claudeTraceRuns, parseClaudeTraceFile);
}

function claudeMessageText(content: unknown, allowRawStrings: boolean): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (allowRawStrings && typeof item === "string") {
			if (item.trim()) parts.push(item);
			continue;
		}
		const block = asObj(item);
		if (!block || block.type === "tool_result") continue;
		if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
			parts.push(block.text);
		}
	}
	return parts.join("\n").trim();
}

/**
 * Extracts owner prompts (`type === "user"`, excluding `tool_result` blocks) and Main replies
 * (`type === "assistant"` text) from Claude Code project JSONL files at or after `since`.
 *
 * Args:
 *     cfg (Config): Loaded neurastream configuration
 *     since (number): Minimum Unix timestamp in seconds
 *
 * Returns:
 *     OwnerTurn[]: Extracted turns sorted ascending by timestamp
 */
export function claudeOwnerTurns(cfg: Config, since: number): OwnerTurn[] {
	return collectOwnerTurns(findClaudeTranscripts(claudeSessionsRoot(cfg)), since, (rec, cutoff): OwnerTurn | null => {
		const at = parseIsoSec(rec.timestamp);
		if (at === null || at < cutoff) return null;
		const type = typeof rec.type === "string" ? rec.type : "";
		if (type !== "user" && type !== "assistant") return null;
		const msg = asObj(rec.message) ?? rec;
		const text = claudeMessageText(msg.content, type === "user");
		if (!text) return null;
		return { at, role: type === "user" ? "owner" : "main", text };
	});
}

/**
 * Translates Claude Code `SessionStart`, `UserPromptSubmit`, `PreToolUse`, and `Stop` hook payloads
 * into core guard calls and Claude hook JSON.
 *
 * Args:
 *     event (string): Hook lifecycle event (`"session-start"`, `"user-prompt"`, `"pre-tool"`, or `"stop"`)
 *     stdinText (string): Raw JSON payload from Claude Code
 *     cfg (Config | undefined): Loaded config when active; undefined on inactive fast-path
 *     env (NodeJS.ProcessEnv): Process environment variables
 *
 * Returns:
 *     { code: number; stdout: string }: Exit code and Claude Code hook JSON (empty on allow/inactive)
 */
export function handleClaudeHook(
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
		defaultId: "claude",
		toolMap: CLAUDE_TOOL_MAP,
		nativeSpawnTools: ["Agent", "Task"],
		formatPreToolDeny: (reason) =>
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: reason,
				},
			}),
		formatPostToolDeny: (reason, failed) =>
			failed
				? JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: reason } })
				: JSON.stringify({ decision: "block", reason }),
	});
}

/**
 * Idempotently merges `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, and `Stop` hooks into
 * `$HOME/.claude/settings.json`, upgrading legacy `neurastream guard ...` entries while preserving
 * all existing keys and hooks.
 *
 * Args:
 *     home (string): Sandbox or caller HOME directory
 *
 * Returns:
 *     { hooksFile: string; changed: boolean }: Settings path and whether the file changed
 */
export function installClaude(home: string): { hooksFile: string; changed: boolean } {
	return installGroupedHooksJson({
		file: claudeSettingsFile(home),
		label: "claude install",
		legacyPreToolCmd: LEGACY_PRE_TOOL_CMD,
		legacyStopCmd: LEGACY_STOP_CMD,
		cmds: {
			sessionStart: CLAUDE_SESSION_START_CMD,
			userPrompt: CLAUDE_USER_PROMPT_CMD,
			preTool: CLAUDE_PRE_TOOL_CMD,
			postTool: CLAUDE_POST_TOOL_CMD,
			postToolFailure: CLAUDE_POST_TOOL_CMD,
			stop: CLAUDE_STOP_CMD,
		},
	});
}

/**
 * Checks Claude Code (`claude`) binary availability on `PATH` and hook wiring under `home`.
 *
 * Args:
 *     home (string): Sandbox or caller HOME directory
 *     env (NodeJS.ProcessEnv): Environment whose `PATH` is inspected
 *
 * Returns:
 *     { ok: string[]; problems: string[] }: Diagnostic status lines
 */
export function doctorClaude(home: string, env: NodeJS.ProcessEnv = process.env): { ok: string[]; problems: string[] } {
	return runHookDoctorChecks({
		name: "claude",
		bin: "claude",
		hooksFile: claudeSettingsFile(home),
		env,
		cmds: {
			sessionStart: CLAUDE_SESSION_START_CMD,
			userPrompt: CLAUDE_USER_PROMPT_CMD,
			preTool: CLAUDE_PRE_TOOL_CMD,
			postTool: CLAUDE_POST_TOOL_CMD,
			postToolFailure: CLAUDE_POST_TOOL_CMD,
			stop: CLAUDE_STOP_CMD,
		},
	});
}

/**
 * CLI handler for `neurastream adapter install claude`.
 *
 * Args:
 *     args (string[]): Arguments passed to `neurastream adapter`
 *
 * Returns:
 *     number: Process exit code
 */
export function runClaudeInstall(args: string[]): number {
	return runAdapterInstallCli(args, "claude", installClaude);
}

/**
 * CLI handler for `neurastream doctor` when `harness: claude`.
 *
 * Returns:
 *     number: 0 if healthy, 1 if problems were found
 */
export function runClaudeDoctor(): number {
	return runAdapterDoctorCli("claude", doctorClaude);
}

/**
 * Ensures `cwd` is marked trusted in `$HOME/.claude.json` (`projects[resolvedCwd].hasTrustDialogAccepted = true`)
 * when `cwd` sits inside `cfg.paths.work_roots`, preserving all existing keys and avoiding writes when unchanged.
 *
 * Args:
 *     cwd (string): Working directory where a `claude` subagent will be started
 *     cfg (Config): Loaded neurastream configuration providing `paths.home` and `paths.work_roots`
 *
 * Returns:
 *     void
 */
export function ensureClaudeTrustedDir(cwd: string, cfg: Config): void {
	const resolvedCwd = resolve(cwd);
	if (!cfg.paths.work_roots.some((root) => isInsideWorkRoot(resolvedCwd, root))) return;

	const file = join(cfg.paths.home, ".claude.json");
	const doc = readJsonConfigObject(file, "claude prepareSubagentCwd");
	const projects = doc.projects === undefined ? {} : asObj(doc.projects);
	if (!projects) {
		throw new Error(`claude prepareSubagentCwd: ${file} "projects" field must be an object`);
	}
	const entry = projects[resolvedCwd] === undefined ? {} : asObj(projects[resolvedCwd]);
	if (!entry) {
		throw new Error(`claude prepareSubagentCwd: ${file} "projects[${resolvedCwd}]" must be an object`);
	}
	if (entry.hasTrustDialogAccepted === true) return;

	writeJsonConfigObject(file, {
		...doc,
		projects: {
			...projects,
			[resolvedCwd]: {
				...entry,
				hasTrustDialogAccepted: true,
			},
		},
	});
}

/** Registered Claude Code (`claude`) HarnessAdapter. */
export const claudeAdapter: HarnessAdapter = {
	...defaultAdapterStubs("claude"),
	name: "claude",
	bin: "claude",
	runSource: claudeRunSource,
	ownerTurns: claudeOwnerTurns,
	scoreTraces: (cfg) => claudeTraceSource(claudeSessionsRoot(cfg)),
	traceRuns: claudeTraceRuns,
	traceSource: claudeTraceSource,
	traceStart(file: string): number | null {
		for (const rec of parseJsonlRecords(file)) {
			const sec = parseIsoSec(rec.timestamp);
			if (sec !== null) return Math.round(sec * 1000);
		}
		return null;
	},
	launchMain: (args, cfg) => spawnHarnessMain("claude", args, cfg),
	install: runClaudeInstall,
	doctor: runClaudeDoctor,
	reviewHookStatus: (cfg) => postToolHookStatus({ name: "claude", hooksFile: claudeSettingsFile(cfg.paths.home), postToolCmd: CLAUDE_POST_TOOL_CMD }),
	auditHookStatus: (cfg) =>
		postToolHookStatus({ name: "claude", hooksFile: claudeSettingsFile(cfg.paths.home), postToolCmd: CLAUDE_POST_TOOL_CMD, everyTool: { preToolCmd: CLAUDE_PRE_TOOL_CMD, matchers: ["*", "", undefined] } }),
	subagentLaunchSpec: (profile: SpawnProfile) =>
		subagentLaunchSpecFrom("claude", profile, true, skipPermissionsArgs(profile.args)),
	prepareSubagentCwd: ensureClaudeTrustedDir,
	handleHook: handleClaudeHook,
	paneBusy(paneText: string): boolean {
		const lines = paneText.split(/\r?\n/).filter((l) => l.trim() !== "");
		const footer = lines.at(-1) ?? "";
		return /(?:^|·)\s*[1-9]\d*\s+shells?\s*(?:·|$)/.test(footer);
	},
};
