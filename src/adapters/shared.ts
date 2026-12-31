// Shared utilities, JSONL/file discovery, run builders, hook CLI wrappers, and default
// HarnessAdapter stubs reused across native harness adapters (`agy`, `claude`, `codex`).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { OwnerTurn, Run, RunSource, TraceRun, TraceSource, TraceUsage } from "../core/adapter.ts";
import { chatGo, chatPlanner, chatTier, currentTier } from "../core/autonomy.ts";
import { strftime } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import {
	checkInject,
	checkStop,
	checkTool,
	mainCallsCapOn,
	readStaffing,
	mainEditLimit,
	nextLimitResetMs,
	openQueue,
	readWindow,
} from "../core/guards.ts";
import { postTool, saveCall, type Judgement, type Who } from "../core/guards/changes.ts";
import { chatApprove } from "../core/plan-approval.ts";
import { recordOut, resetEpochFromText } from "../core/provider-state.ts";
import * as q from "../core/queue/lib.ts";
import { rateLimited } from "../core/rate-limit.ts";
import type { SpawnProfile } from "../core/runner.ts";
import {
	buildSessionStartContext,
	canonicalHookTool,
	hasHookCommand,
	hookAgent,
	hookAgentId,
	isHookActive,
	parseHookPayload,
	resolveHookPaths,
	upgradeHookEntries,
} from "./hook-bridge.ts";
import type { HarnessAdapter } from "./index.ts";
import { parseAgentList } from "../runners/herdr/index.ts";
import { asObj } from "../core/pyjson.ts";
import { currentHome } from "../core/queue/lib.ts";
import { binOnPath } from "../core/setup-detect.ts";

/**
 * Returns `v` when it is a non-empty trimmed string, otherwise `undefined`.
 *
 * Args:
 *     v (unknown): Candidate string value
 *
 * Returns:
 *     string | undefined: Non-empty string or undefined
 */
export function str(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/**
 * Type guard verifying `v` is a finite number.
 *
 * Args:
 *     v (unknown): Candidate numeric value
 *
 * Returns:
 *     boolean: True when `v` is a finite number
 */
export function isNum(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v);
}

/**
 * Converts a finite number to itself or defaults non-numeric values to `0`.
 *
 * Args:
 *     v (unknown): Candidate numeric value
 *
 * Returns:
 *     number: Finite number or `0`
 */
export function num(v: unknown): number {
	return isNum(v) ? v : 0;
}

/**
 * Parses an ISO-8601 timestamp string into Unix epoch seconds, or `null` when invalid.
 *
 * Args:
 *     raw (unknown): Raw timestamp value
 *
 * Returns:
 *     number | null: Unix timestamp in seconds, or null
 */
export function parseIsoSec(raw: unknown): number | null {
	if (typeof raw !== "string" || !raw.trim()) return null;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms / 1000 : null;
}

/**
 * Recursively discovers files beneath `root` whose filename satisfies `predicate`, skipping
 * `.git` and `node_modules` up to `maxDepth`.
 *
 * Args:
 *     root (string): Root directory to walk
 *     predicate ((name: string) => boolean): Filename matcher
 *     maxDepth (number): Maximum recursion depth
 *
 * Returns:
 *     string[]: Sorted list of matching file paths
 */
export function findFiles(root: string, predicate: (name: string) => boolean, maxDepth = 5): string[] {
	if (!existsSync(root)) return [];
	const out: string[] = [];
	const walk = (dir: string, depth: number): void => {
		if (depth > maxDepth) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full, depth + 1);
			else if (entry.isFile() && predicate(entry.name)) out.push(full);
		}
	};
	walk(root, 0);
	return out.toSorted();
}

/**
 * Reads a JSONL file into parsed object records, silently skipping missing files and malformed lines.
 *
 * Args:
 *     file (string): Path to the `.jsonl` file
 *
 * Returns:
 *     Record<string, unknown>[]: Parsed JSON object lines in file order
 */
export function parseJsonlRecords(file: string): Record<string, unknown>[] {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const records: Record<string, unknown>[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const obj = asObj(JSON.parse(line));
			if (obj) records.push(obj);
		} catch {
			// skip malformed jsonl lines gracefully
		}
	}
	return records;
}

/**
 * Reads a file's modification time in Unix seconds, returning `null` if the file cannot be stat'd.
 *
 * Args:
 *     file (string): File path to stat
 *
 * Returns:
 *     number | null: Modification time in seconds, or null
 */
export function statMtimeSec(file: string): number | null {
	try {
		return statSync(file).mtimeMs / 1000;
	} catch {
		return null;
	}
}

/**
 * Aggregates accumulated token, cost, timing, and status metrics into a core `Run` record.
 *
 * Args:
 *     params (object): Aggregated run metrics and status fields
 *
 * Returns:
 *     Run: Normalized core `Run` object
 */
export function buildRunRecord(params: {
	id: string;
	model: string;
	calls: number;
	tokens: number;
	cacheRead: number;
	cost: number;
	inputTokens: number;
	prefillTokens: number;
	status: Run["status"];
	detail: string;
	startedAt: number | null;
	lastWriteAt: number;
}): Run {
	const ended = params.status === "done" || params.status === "died";
	const durationHours =
		params.startedAt !== null && params.lastWriteAt >= params.startedAt ? (params.lastWriteAt - params.startedAt) / 3600 : 0;
	return {
		id: params.id,
		kind: "sub",
		model: params.model,
		calls: params.calls,
		tokens: params.tokens,
		cacheRead: params.cacheRead,
		cost: params.cost,
		inputTokens: params.inputTokens,
		prefillTokens: params.prefillTokens,
		status: params.status,
		statusDetail: params.detail,
		startedAt: params.startedAt,
		lastWriteAt: params.lastWriteAt,
		endedAt: ended ? params.lastWriteAt : null,
		messages: [],
		scoreModel: params.model,
		scoreCost: params.cost,
		scoreHours: durationHours,
		scoreRunning: params.status === "running" || params.status === "waiting",
		scoreSurvived: params.status !== "died",
		scoreEnd: params.detail,
	};
}

/**
 * Accumulates token and cost totals from a single `TraceUsage` entry into mutable run counters.
 *
 * Args:
 *     totals (object): Mutable run token and cost totals
 *     usage (TraceUsage): Usage record from one model call
 */
export function addUsageTotals(
	totals: { tokens: number; cacheRead: number; cost: number; inputTokens: number; prefillTokens: number },
	usage: TraceUsage,
): void {
	totals.tokens += usage.totalTokens;
	totals.cacheRead += usage.cacheRead;
	totals.cost += usage.cost ?? 0;
	const prefill = usage.input + usage.cacheRead + usage.cacheWrite;
	totals.inputTokens = prefill;
	totals.prefillTokens += prefill;
}

/**
 * Deduplicates candidate trace files by `runId` (keeping the newest mtime), optionally sorting.
 *
 * Args:
 *     files (string[]): Discovered transcript file paths
 *     idForFile ((file: string) => string): Function resolving the run id for a file
 *     sortById (boolean): Sort by run id; false preserves discovery order
 *
 * Returns:
 *     TraceRun[]: Deduplicated trace runs
 */
export function collectTraceRuns(files: string[], idForFile: (file: string) => string, sortById = true): TraceRun[] {
	const byId = new Map<string, TraceRun>();
	for (const file of files) {
		const mtimeSec = statMtimeSec(file);
		if (mtimeSec === null) continue;
		const runId = idForFile(file);
		const prev = byId.get(runId);
		if (!prev || mtimeSec > prev.mtimeSec) {
			byId.set(runId, { runId, file, mtimeSec });
		}
	}
	const runs = [...byId.values()];
	return sortById ? runs.toSorted((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0)) : runs;
}

/**
 * Creates a `TraceSource` backed by `traceRuns(root)` and a per-file trace parser. The root is
 * listed once, on the first `events()` call: a caller that must see newer files builds a new source.
 *
 * Args:
 *     root (string): Sessions root directory
 *     traceRunsFn ((root: string) => TraceRun[]): Function listing trace runs under `root`
 *     parseFileFn ((file: string, runId: string) => ReturnType<TraceSource["events"]>): Trace parser
 *
 * Returns:
 *     TraceSource: TraceSource returning parsed events for a requested run id
 */
export function createTraceSource(
	root: string,
	traceRunsFn: (root: string) => TraceRun[],
	parseFileFn: (file: string, runId: string) => ReturnType<TraceSource["events"]>,
): TraceSource {
	let files: Map<string, string> | undefined;
	return {
		events(runId: string) {
			files ??= new Map(traceRunsFn(root).map((r) => [r.runId, r.file]));
			const file = files.get(runId);
			return file === undefined ? [] : parseFileFn(file, runId);
		},
	};
}

/**
 * Reads an existing JSON config file into a plain object, returning `{}` when missing.
 *
 * Args:
 *     file (string): Path to the JSON file
 *     label (string): Prefix used in descriptive validation errors
 *
 * Returns:
 *     Record<string, unknown>: Parsed root JSON object
 */
export function readJsonConfigObject(file: string, label: string): Record<string, unknown> {
	if (!existsSync(file)) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (err) {
		throw new Error(`${label}: invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`, {
			cause: err,
		});
	}
	const obj = asObj(parsed);
	if (!obj) throw new Error(`${label}: ${file} must contain a JSON object`);
	return { ...obj };
}

/**
 * Returns true when `target` is equal to or nested inside `root`.
 *
 * Args:
 *     target (string): Resolved target directory path
 *     root (string): Configured work root directory path
 *
 * Returns:
 *     boolean: True when `target` is inside `root`
 */
export function isInsideWorkRoot(target: string, root: string): boolean {
	if (!root.trim()) return false;
	const rel = relative(resolve(root), target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Writes a JSON document with 2-space indentation and trailing newline, creating parent directories.
 *
 * Args:
 *     file (string): Target JSON file path
 *     doc (Record<string, unknown>): JSON-serializable root object
 */
export function writeJsonConfigObject(file: string, doc: Record<string, unknown>): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
}

/** A grouped hook field the installer and doctor manage. */
export type HookField = "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "PostToolUseFailure" | "Stop";

/** Hook commands one harness wires. `postToolFailure` is set only where the harness has a PostToolUseFailure event. */
export interface HookCmds {
	sessionStart: string;
	userPrompt: string;
	preTool: string;
	postTool: string;
	postToolFailure?: string;
	stop: string;
}

/** The PostToolUse-family hook fields a harness wires, each with its command. */
function postToolFields(cmds: HookCmds): [HookField, string][] {
	const fields: [HookField, string][] = [["PostToolUse", cmds.postTool]];
	if (cmds.postToolFailure !== undefined) fields.push(["PostToolUseFailure", cmds.postToolFailure]);
	return fields;
}

/**
 * Idempotently merges grouped `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse` (and
 * `PostToolUseFailure` where wired), and `Stop` hooks under `rootDoc.hooks` while upgrading legacy
 * `neurastream guard ...` entries and preserving unrelated keys/hooks.
 *
 * Args:
 *     opts (object): Target file path, error label, legacy command strings, and new command strings
 *
 * Returns:
 *     { hooksFile: string; changed: boolean }: Target path and whether the file changed
 */
export function installGroupedHooksJson(opts: {
	file: string;
	label: string;
	legacyPreToolCmd: string;
	legacyStopCmd: string;
	cmds: HookCmds;
}): { hooksFile: string; changed: boolean } {
	const rootDoc = readJsonConfigObject(opts.file, opts.label);
	const hooksObj = rootDoc.hooks === undefined ? {} : asObj(rootDoc.hooks);
	if (!hooksObj) throw new Error(`${opts.label}: ${opts.file} "hooks" field must be an object`);

	const sessionStartArr = hooksObj.SessionStart === undefined ? [] : hooksObj.SessionStart;
	if (!Array.isArray(sessionStartArr)) throw new Error(`${opts.label}: ${opts.file} "hooks.SessionStart" must be an array`);
	const userPromptArr = hooksObj.UserPromptSubmit === undefined ? [] : hooksObj.UserPromptSubmit;
	if (!Array.isArray(userPromptArr)) throw new Error(`${opts.label}: ${opts.file} "hooks.UserPromptSubmit" must be an array`);
	const preToolArr = hooksObj.PreToolUse === undefined ? [] : hooksObj.PreToolUse;
	if (!Array.isArray(preToolArr)) throw new Error(`${opts.label}: ${opts.file} "hooks.PreToolUse" must be an array`);
	const stopArr = hooksObj.Stop === undefined ? [] : hooksObj.Stop;
	if (!Array.isArray(stopArr)) throw new Error(`${opts.label}: ${opts.file} "hooks.Stop" must be an array`);

	const sessionStartUp = upgradeHookEntries(sessionStartArr, { legacyCmds: [], newCmd: opts.cmds.sessionStart, grouped: true });
	const userPromptUp = upgradeHookEntries(userPromptArr, { legacyCmds: [], newCmd: opts.cmds.userPrompt, grouped: true });
	const preToolUp = upgradeHookEntries(preToolArr, {
		legacyCmds: [opts.legacyPreToolCmd],
		newCmd: opts.cmds.preTool,
		grouped: true,
		matcher: "*",
	});
	const stopUp = upgradeHookEntries(stopArr, { legacyCmds: [opts.legacyStopCmd], newCmd: opts.cmds.stop, grouped: true });
	const postToolUps = postToolFields(opts.cmds).map(([field, cmd]) => {
		const arr = hooksObj[field] === undefined ? [] : hooksObj[field];
		if (!Array.isArray(arr)) throw new Error(`${opts.label}: ${opts.file} "hooks.${field}" must be an array`);
		return [field, upgradeHookEntries(arr, { legacyCmds: [], newCmd: cmd, grouped: true, matcher: "*" })] as const;
	});

	if (!sessionStartUp.changed && !userPromptUp.changed && !preToolUp.changed && !stopUp.changed && !postToolUps.some(([, up]) => up.changed)) {
		return { hooksFile: opts.file, changed: false };
	}

	writeJsonConfigObject(opts.file, {
		...rootDoc,
		hooks: {
			...hooksObj,
			SessionStart: sessionStartUp.next,
			UserPromptSubmit: userPromptUp.next,
			PreToolUse: preToolUp.next,
			Stop: stopUp.next,
			...Object.fromEntries(postToolUps.map(([field, up]) => [field, up.next])),
		},
	});
	return { hooksFile: opts.file, changed: true };
}

/**
 * Runs standard doctor diagnostics checking binary availability and
 * `SessionStart`/`UserPromptSubmit`/`PreToolUse`/`Stop` hook wiring for a native harness adapter.
 *
 * Args:
 *     opts (object): Harness name, binary, hooks file path, environment, commands, and hook detector
 *
 * Returns:
 *     { ok: string[]; problems: string[] }: Diagnostic status lines
 */
/**
 * Checks whether a harness's PostToolUse hook is installed and active in `hooksFile` (P5).
 *
 * Args:
 *     opts (object): Harness name, hooks file path, expected PostToolUse command, and optional custom matcher;
 *         `everyTool` also asks that PreToolUse and PostToolUse each run our command for every tool (audits)
 *
 * Returns:
 *     { ok: boolean; reason?: string }: Hook readiness status
 */
export function postToolHookStatus(opts: {
	name: string;
	hooksFile: string;
	postToolCmd: string;
	hasHook?: (doc: Record<string, unknown>, field: HookField, command: string, matchers?: (string | undefined)[]) => boolean;
	everyTool?: { preToolCmd: string; matchers: (string | undefined)[] };
}): { ok: boolean; reason?: string } {
	if (!existsSync(opts.hooksFile)) {
		return { ok: false, reason: `${opts.name}: missing PostToolUse hook (${opts.hooksFile} absent) — run: neurastream adapter install ${opts.name}` };
	}
	const checkField =
		opts.hasHook ??
		((doc: Record<string, unknown>, field: HookField, command: string, matchers?: (string | undefined)[]): boolean => {
			const hooks = asObj(doc.hooks);
			const arr = hooks && Array.isArray(hooks[field]) ? hooks[field] : [];
			return hasHookCommand(arr, command, matchers);
		});
	try {
		const doc = asObj(JSON.parse(readFileSync(opts.hooksFile, "utf8")));
		if (opts.everyTool) {
			for (const [field, command] of [["PreToolUse", opts.everyTool.preToolCmd], ["PostToolUse", opts.postToolCmd]] as const) {
				if (!doc || !checkField(doc, field, command, opts.everyTool.matchers))
					return { ok: false, reason: `${opts.name}: the ${field} hook in ${opts.hooksFile} does not run for every tool — run: neurastream adapter install ${opts.name}, and set its matcher to "*"` };
			}
			return { ok: true };
		}
		if (doc && checkField(doc, "PostToolUse", opts.postToolCmd)) return { ok: true };
		return { ok: false, reason: `${opts.name}: PostToolUse hook missing in ${opts.hooksFile} — run: neurastream adapter install ${opts.name}` };
	} catch (err) {
		return { ok: false, reason: `${opts.name}: unreadable ${opts.hooksFile} (${err instanceof Error ? err.message : String(err)})` };
	}
}

export function runHookDoctorChecks(opts: {
	name: string;
	bin: string;
	hooksFile: string;
	env: NodeJS.ProcessEnv;
	cmds: HookCmds;
	hasHook?: (doc: Record<string, unknown>, field: HookField, command: string) => boolean;
}): { ok: string[]; problems: string[] } {
	const ok: string[] = [];
	const problems: string[] = [];

	if (binOnPath(opts.bin, opts.env)) ok.push(`${opts.name}: binary found on PATH`);
	else problems.push(`${opts.name}: binary not found on PATH`);

	if (!existsSync(opts.hooksFile)) {
		problems.push(`missing: ${opts.hooksFile} — run: neurastream adapter install ${opts.name}`);
		return { ok, problems };
	}

	const checkField =
		opts.hasHook ??
		((doc: Record<string, unknown>, field: HookField, command: string): boolean => {
			const hooks = asObj(doc.hooks);
			const arr = hooks && Array.isArray(hooks[field]) ? hooks[field] : [];
			return hasHookCommand(arr, command);
		});

	try {
		const doc = asObj(JSON.parse(readFileSync(opts.hooksFile, "utf8")));
		const checks: [HookField, string][] = [
			["SessionStart", opts.cmds.sessionStart],
			["UserPromptSubmit", opts.cmds.userPrompt],
			["PreToolUse", opts.cmds.preTool],
			...postToolFields(opts.cmds),
			["Stop", opts.cmds.stop],
		];
		for (const [field, cmd] of checks) {
			if (doc && checkField(doc, field, cmd)) ok.push(`${opts.name}: ${field} hook wired in ${opts.hooksFile}`);
			else problems.push(`${opts.name}: ${field} hook missing in ${opts.hooksFile} — run: neurastream adapter install ${opts.name}`);
		}
	} catch (err) {
		problems.push(`${opts.name}: unreadable ${opts.hooksFile}: ${err instanceof Error ? err.message : String(err)}`);
	}
	return { ok, problems };
}

/**
 * Shared CLI handler for `neurastream adapter install <name>`.
 *
 * Args:
 *     args (string[]): Arguments passed to `neurastream adapter`
 *     name (string): Adapter name
 *     installFn ((home: string) => { hooksFile: string; changed: boolean }): Installer function
 *
 * Returns:
 *     number: Process exit code
 */
export function runAdapterInstallCli(
	args: string[],
	name: string,
	installFn: (home: string) => { hooksFile: string; changed: boolean },
): number {
	if (args[0] !== "install" || (args.length !== 1 && (args.length !== 2 || args[1] !== name))) {
		console.error(`usage: neurastream adapter install ${name}`);
		return 2;
	}
	try {
		const res = installFn(currentHome());
		console.log(
			`neurastream adapter install ${name}: ${res.changed ? "wired" : "already wired"} SessionStart + UserPromptSubmit + PreToolUse + PostToolUse + Stop hooks in ${res.hooksFile}`,
		);
		return 0;
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 1;
	}
}

/**
 * Shared CLI handler for `neurastream doctor` on a native harness adapter.
 *
 * Args:
 *     name (string): Adapter name
 *     doctorFn ((home: string, env: NodeJS.ProcessEnv) => { ok: string[]; problems: string[] }): Doctor check function
 *
 * Returns:
 *     number: 0 if healthy, 1 if problems were found
 */
export function runAdapterDoctorCli(
	name: string,
	doctorFn: (home: string, env: NodeJS.ProcessEnv) => { ok: string[]; problems: string[] },
): number {
	const report = doctorFn(currentHome(), process.env);
	if (report.problems.length === 0) console.log(`neurastream doctor (${name}): ok`);
	else console.log(`neurastream doctor (${name}): ${report.problems.length} problem(s)`);
	for (const line of report.ok) console.log(line);
	for (const line of report.problems) console.log(line);
	return report.problems.length === 0 ? 0 : 1;
}

/** Wake prompt delivered when Main's per-turn call or edit-window cap resets with plans open. */
export const LIMIT_WAKE_TEXT = "main-guard: the call/edit limit has reset — continue the queue where you stopped.";

/** Wake prompt delivered when Main's provider quota or rate limit resets with plans open. */
export const PROVIDER_LIMIT_WAKE_TEXT =
	"main-guard: the provider cooldown has reset — continue the queue where you stopped.";

/** Rate-limit snippet extracted from Main's `herdr` pane scrollback tail. */
export interface PaneRateLimitMatch {
	snippet: string;
	sig: string;
	retryAfterMs: number | null;
}

/** Injectable dependencies and options for `startPaneLimitWake`. */
export interface PaneLimitWakeOptions {
	cfg: Config | (() => Config);
	env?: NodeJS.ProcessEnv;
	pollMs?: number;
	nowMs?: () => number;
	exec?: (args: string[], env: NodeJS.ProcessEnv) => { code: number; stdout: string };
	harness?: string;
	provider?: string;
}

/** Handle returned by `startPaneLimitWake` to stop polling or drive a synchronous tick in tests. */
export interface PaneLimitWake {
	stop(): void;
	tick(): void;
}

const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const BARE_PROMPT_RE = /^[>$%❯#]+$/;

function defaultHerdrSyncExec(args: string[], env: NodeJS.ProcessEnv): { code: number; stdout: string } {
	try {
		const res = spawnSync("herdr", args, { timeout: 3000, encoding: "utf8", env });
		return {
			code: res.error ? 1 : (res.status ?? 1),
			stdout: typeof res.stdout === "string" ? res.stdout : "",
		};
	} catch {
		return { code: 1, stdout: "" };
	}
}

function parseHerdrPaneId(stdout: string): string | undefined {
	const trimmed = stdout.trim();
	if (!trimmed) return undefined;
	if (!trimmed.startsWith("{")) return str(trimmed);
	try {
		const parsed = asObj(JSON.parse(trimmed));
		const result = asObj(parsed?.result);
		const resultPane = asObj(result?.pane);
		const topPane = asObj(parsed?.pane);
		return (
			str(resultPane?.pane_id) ??
			str(resultPane?.paneId) ??
			str(result?.pane_id) ??
			str(result?.paneId) ??
			str(topPane?.pane_id) ??
			str(topPane?.paneId) ??
			str(parsed?.pane_id) ??
			str(parsed?.paneId)
		);
	} catch {
		return undefined;
	}
}

/**
 * Extracts terminal output text from `herdr pane read` stdout (JSON envelope or plain text).
 *
 * Args:
 *     stdout (string): Raw stdout returned by `herdr pane read`
 *
 * Returns:
 *     string: Extracted terminal tail text
 */
function parseHerdrPaneReadText(stdout: string): string {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{")) return stdout;
	try {
		const parsed = asObj(JSON.parse(trimmed));
		const result = asObj(parsed?.result);
		const readObj = asObj(result?.read);
		if (typeof readObj?.text === "string") return readObj.text;
		if (typeof result?.text === "string") return result.text;
		if (typeof parsed?.text === "string") return parsed.text;
	} catch {
		return stdout;
	}
	return stdout;
}

/**
 * Extracts the current `agent_status` for `paneId` from `herdr agent list` JSON stdout,
 * returning `"unknown"` when absent or unparseable.
 *
 * Args:
 *     stdout (string): Raw stdout returned by `herdr agent list`
 *     paneId (string): Target pane identifier
 *
 * Returns:
 *     string: Agent lifecycle status (`"working"`, `"idle"`, etc.) or `"unknown"`
 */
function parseHerdrPaneStatus(stdout: string, paneId: string): string {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{")) return "unknown";
	try {
		const parsed = asObj(JSON.parse(trimmed));
		const agents = parseAgentList(parsed);
		if (agents === null) return "unknown";
		for (const item of agents) {
			const row = asObj(item);
			if (!row || str(row.pane_id) !== paneId) continue;
			return str(row.agent_status) ?? str(row.status) ?? "unknown";
		}
		return "unknown";
	} catch {
		return "unknown";
	}
}

/**
 * Resolves a single unambiguous provider slug from `opts.provider` or `cfg.spawn.profiles`
 * entries matching `opts.harness`.
 *
 * Args:
 *     cfg (Config): Loaded neurastream configuration
 *     opts (Pick<PaneLimitWakeOptions, "provider" | "harness">): Optional `provider` and `harness`
 *
 * Returns:
 *     string | undefined: Unambiguous provider slug, or undefined when none/ambiguous
 */
export function resolveHarnessProvider(cfg: Config, opts: Pick<PaneLimitWakeOptions, "provider" | "harness">): string | undefined {
	const explicit = str(opts.provider)?.trim();
	if (explicit) return explicit;
	const harness = str(opts.harness)?.trim();
	if (!harness) return undefined;
	const providers = new Set<string>();
	for (const profile of Object.values(cfg.spawn.profiles)) {
		if (profile.harness?.trim() !== harness) continue;
		const p = profile.provider?.trim();
		if (p) providers.add(p);
	}
	return providers.size === 1 ? [...providers][0] : undefined;
}

/**
 * Scans Main's recent pane tail from bottom to top for the newest line matching
 * `cfg.guards.rate_limit`, collecting that line and up to two following context lines.
 *
 * Args:
 *     tail (string): Terminal output tail from `herdr pane read`
 *     cfg (Config): Loaded neurastream configuration
 *
 * Returns:
 *     PaneRateLimitMatch | null: Matched snippet, dedup signature, and optional `retryAfterMs`, or null
 */
export function extractPaneRateLimit(tail: string, cfg: Config): PaneRateLimitMatch | null {
	const lines = tail.split(/\r?\n/).map((line) => line.replace(ANSI_CSI_RE, "").trim());
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (!line || line.includes("main-guard:")) continue;
		if (!rateLimited("error", line, cfg.guards.rate_limit)) continue;
		const collected = [line];
		for (let offset = 1; offset <= 2 && i + offset < lines.length; offset++) {
			const next = lines[i + offset];
			if (!next || BARE_PROMPT_RE.test(next) || next.includes("main-guard:")) continue;
			collected.push(next);
		}
		const snippet = collected.join("\n");
		const hit = rateLimited("error", snippet, cfg.guards.rate_limit);
		return {
			snippet,
			sig: snippet,
			retryAfterMs: hit?.retryAfterMs ?? null,
		};
	}
	return null;
}

function hasOpenQueuePlans(cfg: Config): boolean {
	try {
		return openQueue(cfg.paths, cfg.review.agents).length > 0;
	} catch {
		return false;
	}
}

function stillLimitCapped(cfg: Config): boolean {
	const w = readWindow(cfg.paths);
	const tier = currentTier(cfg);
	return (mainCallsCapOn(cfg, tier) && w.mainCalls >= cfg.guards.main_max_calls) || w.used.length >= mainEditLimit(cfg, tier);
}

/**
 * Starts a lightweight unref'd limit-wake poller for `HERDR_ENV=1` Main sessions so that when
 * Main hits its per-turn call/edit-window cap or a provider quota/rate limit with open plans,
 * one continuation prompt is delivered into Main's `herdr` pane upon reset (and cancelled
 * automatically on early reset or manual resume).
 *
 * Args:
 *     opts (PaneLimitWakeOptions): Config provider, environment, poll interval, clock, exec seam, and harness/provider metadata
 *
 * Returns:
 *     PaneLimitWake: Handle with `stop()` and `tick()`
 */
export function startPaneLimitWake(opts: PaneLimitWakeOptions): PaneLimitWake {
	const env = opts.env ?? process.env;
	if (env.HERDR_ENV !== "1") {
		return { stop: () => {}, tick: () => {} };
	}

	const getCfg = typeof opts.cfg === "function" ? opts.cfg : () => opts.cfg as Config;
	const nowMs = opts.nowMs ?? Date.now;
	const exec = opts.exec ?? defaultHerdrSyncExec;
	const pollMs = opts.pollMs ?? 15_000;
	const providerWakeEnabled = Boolean(str(opts.harness) || str(opts.provider));

	let cachedPaneId = str(env.HERDR_PANE_ID);
	const resolvePaneId = (): string | undefined => {
		if (cachedPaneId) return cachedPaneId;
		const res = exec(["pane", "current"], env);
		if (res.code === 0) cachedPaneId = parseHerdrPaneId(res.stdout);
		return cachedPaneId;
	};

	const deliverWakeText = (paneId: string, text: string): void => {
		const promptRes = exec(["agent", "prompt", paneId, text], env);
		if (promptRes.code !== 0) {
			exec(["pane", "send-text", paneId, text], env);
			exec(["pane", "send-keys", paneId, "Enter"], env);
		}
	};

	const queryPaneStatus = (paneId: string): string => {
		const res = exec(["agent", "list"], env);
		return res.code === 0 ? parseHerdrPaneStatus(res.stdout, paneId) : "unknown";
	};

	const readPaneTail = (paneId: string): string | null => {
		const res = exec(["pane", "read", paneId, "--source", "recent", "--lines", "15"], env);
		return res.code === 0 ? parseHerdrPaneReadText(res.stdout) : null;
	};

	let wakeAt: number | null = null;
	let providerWakeAt: number | null = null;
	let handledRateLimitSig: string | null = null;
	let stopped = false;

	const tick = (): void => {
		if (stopped) return;
		const now = nowMs();
		const cfg = getCfg();
		const reset = nextLimitResetMs(cfg, now);
		if (reset !== null) {
			if (hasOpenQueuePlans(cfg)) {
				wakeAt = wakeAt === null ? reset : Math.max(wakeAt, reset);
				resolvePaneId();
			} else {
				wakeAt = null;
			}
			return;
		}
		if (wakeAt !== null) {
			if (!stillLimitCapped(cfg) || now < wakeAt) {
				wakeAt = null;
				return;
			}
			wakeAt = null;
			if (!hasOpenQueuePlans(cfg)) return;
			const paneId = resolvePaneId();
			if (!paneId) return;
			deliverWakeText(paneId, LIMIT_WAKE_TEXT);
			return;
		}

		if (!providerWakeEnabled) return;
		if (!hasOpenQueuePlans(cfg)) {
			providerWakeAt = null;
			return;
		}
		const paneId = resolvePaneId();
		if (!paneId) return;

		if (providerWakeAt !== null) {
			if (queryPaneStatus(paneId) === "working") {
				providerWakeAt = null;
				return;
			}
			if (now < providerWakeAt) return;
			providerWakeAt = null;
			if (!hasOpenQueuePlans(cfg)) return;
			deliverWakeText(paneId, PROVIDER_LIMIT_WAKE_TEXT);
			return;
		}

		const tail = readPaneTail(paneId);
		if (tail === null) return;
		const match = extractPaneRateLimit(tail, cfg);
		if (!match) {
			handledRateLimitSig = null;
			return;
		}
		if (match.sig === handledRateLimitSig) return;
		if (queryPaneStatus(paneId) === "working") return;

		const parsedEpoch = resetEpochFromText(
			match.snippet,
			{ pattern: cfg.quota.reset_pattern, zone: cfg.quota.reset_tz },
			Math.floor(now / 1000),
		);
		const slackMs = cfg.guards.rate_limit.slack_s * 1000;
		const candidateWakeAt =
			parsedEpoch !== null && parsedEpoch * 1000 > now
				? parsedEpoch * 1000 + slackMs
				: now + (match.retryAfterMs ?? cfg.guards.rate_limit.probe_interval_s * 1000) + slackMs;

		providerWakeAt = candidateWakeAt;
		handledRateLimitSig = match.sig;

		const provider = resolveHarnessProvider(cfg, opts);
		if (provider) {
			recordOut(cfg, provider, Math.floor(providerWakeAt / 1000), "main-pane-rate-limit", Math.floor(now / 1000));
		}
	};

	const timer = setInterval(tick, pollMs);
	if (typeof timer.unref === "function") timer.unref();

	return {
		tick,
		stop() {
			if (stopped) return;
			stopped = true;
			wakeAt = null;
			providerWakeAt = null;
			handledRateLimitSig = null;
			clearInterval(timer);
		},
	};
}

/**
 * Spawns a native harness binary as Main with `NEURASTREAM_MAIN_LAUNCHER=1`, arming
 * `startPaneLimitWake` for `HERDR_ENV=1` sessions until the child exits.
 *
 * Args:
 *     bin (string): Harness executable name
 *     args (string[]): CLI arguments forwarded to the harness binary
 *     cfg (Config | undefined): Loaded neurastream configuration enabling pane limit-wake
 *
 * Returns:
 *     Promise<number>: Process exit code (127 when spawning fails)
 */
export async function spawnHarnessMain(bin: string, args: string[], cfg?: Config): Promise<number> {
	const env: NodeJS.ProcessEnv = { ...process.env, NEURASTREAM_MAIN_LAUNCHER: "1", NEURASTREAM_HARNESS: bin };
	const wake = cfg ? startPaneLimitWake({ cfg, env, harness: bin }) : null;
	const { promise, resolve: settle } = Promise.withResolvers<number>();
	let settled = false;
	const finish = (code: number): void => {
		if (settled) return;
		settled = true;
		wake?.stop();
		settle(code);
	};
	const child = spawn(bin, args, { stdio: "inherit", env });
	child.on("error", (err) => {
		console.error(`neurastream main (${bin}): cannot start ${bin}: ${err.message}`);
		finish(127);
	});
	child.on("close", (code) => finish(code ?? 1));
	return promise;
}

/**
 * Returns default no-op method implementations shared by harness adapters that do not support
 * omp-specific trace/dump/provider features.
 *
 * Args:
 *     name (string): Harness adapter name used in unsupported `complete()` error messages
 *
 * Returns:
 *     object: Default stub methods compatible with `HarnessAdapter`
 */
export function defaultAdapterStubs(
	name: string,
): Pick<
	HarnessAdapter,
	| "ownerTurns"
	| "completedResults"
	| "episodes"
	| "dumps"
	| "dumpModel"
	| "dumpParts"
	| "dumpPromptTokens"
	| "spawnBriefsIn"
	| "subagentTraces"
	| "providers"
	| "complete"
> {
	return {
		ownerTurns: () => [],
		completedResults: () => [],
		episodes: () => [],
		dumps: () => [],
		dumpModel: () => undefined,
		dumpParts: () => ({ system: 0, messages: 0, tools: [] }),
		dumpPromptTokens: () => null,
		spawnBriefsIn: () => [],
		subagentTraces: () => [],
		providers: () => [],
		complete: () => Promise.reject(new Error(`${name} adapter does not support stateless complete()`)),
	};
}

/**
 * Returns `["--dangerously-skip-permissions"]` unless already present in `args`.
 *
 * Args:
 *     args (readonly string[]): Existing profile CLI arguments
 *
 * Returns:
 *     string[]: Default permission flag array or empty array
 */
export function skipPermissionsArgs(args: readonly string[]): string[] {
	return args.includes("--dangerously-skip-permissions") ? [] : ["--dangerously-skip-permissions"];
}

/**
 * Builds a runner launch specification from a `SpawnProfile`, optionally prepending `--model`
 * and adapter-default CLI flags before `profile.args`.
 *
 * Args:
 *     kind (string): Runner agent kind (e.g. `"agy"`, `"claude"`, `"codex"`)
 *     profile (SpawnProfile): Resolved subagent spawn profile
 *     includeModelFlag (boolean): Whether to prepend `--model <model>` when `profile.model` is set
 *     defaultArgs (readonly string[]): Adapter-default CLI flags prepended before `profile.args`
 *
 * Returns:
 *     { kind: string; args: string[]; env?: Record<string, string> }: Subagent launch spec
 */
export function subagentLaunchSpecFrom(
	kind: string,
	profile: SpawnProfile,
	includeModelFlag = true,
	defaultArgs: readonly string[] = [],
): { kind: string; args: string[]; env?: Record<string, string> } {
	return {
		kind,
		args: [...(includeModelFlag && profile.model ? ["--model", profile.model] : []), ...defaultArgs, ...profile.args],
		...(Object.keys(profile.env).length > 0 ? { env: { ...profile.env } } : {}),
	};
}

/**
 * Collects and sorts `OwnerTurn` entries at or after `since` across JSONL transcript `files`.
 *
 * Args:
 *     files (string[]): Discovered JSONL transcript paths
 *     since (number): Minimum Unix timestamp (seconds)
 *     extract ((rec: Record<string, unknown>, since: number) => OwnerTurn | null): Per-record extractor
 *
 * Returns:
 *     OwnerTurn[]: Extracted turns sorted ascending by `at`
 */
export function collectOwnerTurns(
	files: string[],
	since: number,
	extract: (rec: Record<string, unknown>, since: number) => OwnerTurn | null,
): OwnerTurn[] {
	const out: OwnerTurn[] = [];
	for (const file of files) {
		for (const rec of parseJsonlRecords(file)) {
			const turn = extract(rec, since);
			if (turn) out.push(turn);
		}
	}
	return out.toSorted((a, b) => a.at - b.at);
}

/**
 * Creates a `RunSource` from a transcript file finder and per-file `Run` builder, sorted newest-first.
 *
 * Args:
 *     findFilesFn (() => string[]): Function returning transcript paths
 *     buildRunFn ((file: string, since: number) => Run | null): Per-file run builder
 *
 * Returns:
 *     RunSource: RunSource returning sorted runs with `mainSession` returning `null`
 */
export function createTranscriptRunSource(
	findFilesFn: () => string[],
	buildRunFn: (file: string, since: number) => Run | null,
): RunSource {
	return {
		listRuns(since: number): Run[] {
			const runs: Run[] = [];
			for (const file of findFilesFn()) {
				// No record is newer than its file's last write, so an older file is never parsed.
				if ((statMtimeSec(file) ?? since) < since) continue;
				const run = buildRunFn(file, since);
				if (run) runs.push(run);
			}
			return runs.toSorted((a, b) => b.lastWriteAt - a.lastWriteAt);
		},
		mainSession: () => null,
	};
}

/**
 * Builds the refusal reason when Main invokes a harness-native subagent tool inside a managed
 * `herdr` terminal session (`HERDR_ENV=1`).
 *
 * Args:
 *     rawTool (string): Native subagent tool name blocked by the hook
 *
 * Returns:
 *     string: Actionable refusal message pointing to `neurastream spawn`
 */
export function nativeSpawnBlockReason(rawTool: string): string {
	return `neurastream: native subagent tool "${rawTool}" is blocked inside a managed terminal session (HERDR_ENV=1). Spawn helpers via: neurastream spawn --agent <profile> --plan <plan.md> --cwd <worktree> --brief "<brief>"`;
}

/**
 * Builds the refusal reason when a subagent invokes a harness-native subagent tool.
 *
 * Args:
 *     rawTool (string): Native subagent tool name blocked by the hook
 *
 * Returns:
 *     string: Actionable refusal message enforcing Main-only subagent spawning
 */
export function subSpawnBlockReason(rawTool: string): string {
	return `plan-guard: subagents may not spawn subagents ("${rawTool}" is Main-only). Report what is needed in your plan's "## Progress" instead.`;
}

/**
 * Extracts owner prompt text from a `UserPromptSubmit` hook payload (`prompt`, `userPrompt`,
 * `user_prompt`, or `message`).
 *
 * Args:
 *     payload (Record<string, unknown>): Parsed hook stdin JSON object
 *
 * Returns:
 *     string: Extracted prompt text, or `""` when absent
 */
export function extractHookPrompt(payload: Record<string, unknown>): string {
	const direct =
		str(payload.lastUserInput) ??
		str(payload.prompt) ??
		str(payload.userPrompt) ??
		str(payload.user_prompt) ??
		str(payload.message);
	if (direct) return direct;
	const msg = asObj(payload.message);
	return msg ? (str(msg.content) ?? str(msg.text) ?? "") : "";
}

/**
 * Applies interactive owner chat commands (`unlock`, `unlock N`, `lock`, `tier`, `planner`,
 * `go_phrase`, `approve`) for native harness `user-prompt` / `PreInvocation` hooks when
 * `cfg.guards.chat_unlock` is enabled.
 *
 * Args:
 *     prompt (string): Raw owner prompt text from the hook payload
 *     cfg (Config): Active NeuraStream config
 *
 * Returns:
 *     string | null: Confirmation note to inject into context if a command matched, else `null`
 */
export function applyHookChatCommand(prompt: string, cfg: Config): string | null {
	if (!cfg.guards.chat_unlock) return null;
	const t = chatTier(prompt, cfg, "interactive");
	if (t.applied && t.tier !== undefined) return `Owner set autonomy tier to ${t.tier} in chat.`;
	const p = chatPlanner(prompt, cfg, "interactive");
	if (p.applied && p.planner !== undefined) return `Owner set planner mode to ${p.planner} in chat.`;
	const g = chatGo(prompt, cfg, "interactive");
	if (g.applied && g.minutes !== undefined) {
		return `Owner approved ${cfg.autonomy.go_phrase} in chat for ${g.minutes} min.`;
	}
	const a = chatApprove(prompt, cfg, "interactive");
	if (a.applied) return `Owner approved ${basename(a.plan)} in chat.`;
	if (a.problem !== undefined) return a.problem;
	const u = q.chatUnlock(prompt, cfg, "interactive");
	if (u.applied) {
		if (u.command === "unlock" && u.minutes !== undefined && u.until !== undefined) {
			return `Owner unlocked the guards in chat for ${u.minutes} min (until ${strftime(u.until, "%H:%M")}).`;
		}
		if (u.command === "lock") return "Owner locked the guards again in chat.";
	}
	return null;
}

/**
 * Evaluates `session-start`, `user-prompt`, `pre-tool`, or `stop` hooks for Claude/Codex-style
 * payloads, delegating only the `pre-tool` deny JSON formatting to the caller.
 *
 * Args:
 *     opts (object): Event name, stdin payload, config, env, tool alias map, extra path extractor, and deny formatter
 *
 * Returns:
 *     { code: number; stdout: string }: Exit code and JSON stdout
 */
export function handleStandardHook(opts: {
	event: string;
	stdinText: string;
	cfg: Config | undefined;
	env: NodeJS.ProcessEnv;
	defaultId: string;
	toolMap: Record<string, string>;
	nativeSpawnTools?: readonly string[];
	fallbackSessionId?: (payload: Record<string, unknown>) => string | undefined;
	formatPreToolDeny: (reason: string) => string;
	formatPostToolDeny: (reason: string, failed: boolean) => string;
}): { code: number; stdout: string } {
	const { event, stdinText, cfg, env } = opts;
	if (event === "session-start") {
		if (!isHookActive(env) || !cfg) return { code: 0, stdout: "" };
		const text = buildSessionStartContext(cfg, env);
		if (!text) return { code: 0, stdout: "" };
		return {
			code: 0,
			stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }),
		};
	}

	if (event === "user-prompt") {
		if (!isHookActive(env) || !cfg || hookAgent(env) !== "main") return { code: 0, stdout: "" };
		const prompt = extractHookPrompt(parseHookPayload(stdinText));
		const cmdNote = applyHookChatCommand(prompt, cfg);
		const injected = checkInject({ inject: prompt, agent: "main" }, cfg, env.HERDR_ENV === "1" ? "herdr" : null).inject;
		const text = [cmdNote, injected].filter(Boolean).join("\n");
		if (!text) return { code: 0, stdout: "" };
		return {
			code: 0,
			stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } }),
		};
	}

	if (event === "pre-tool") {
		if (!isHookActive(env) || !cfg) return { code: 0, stdout: "" };
		const payload = parseHookPayload(stdinText);
		const rawTool = str(payload.tool_name) ?? str(payload.tool) ?? "";
		const agent = hookAgent(env);
		if (opts.nativeSpawnTools?.includes(rawTool)) {
			if (agent === "sub") {
				return { code: 0, stdout: opts.formatPreToolDeny(subSpawnBlockReason(rawTool)) };
			}
			if (agent === "main" && env.HERDR_ENV === "1") {
				return { code: 0, stdout: opts.formatPreToolDeny(nativeSpawnBlockReason(rawTool)) };
			}
		}
		const call = hookCallOf(payload, cfg, opts.toolMap);
		const who: Who = {
			agent,
			agentId: hookAgentId(env, opts.fallbackSessionId ? opts.fallbackSessionId(payload) : str(payload.session_id), opts.defaultId),
		};
		const decision = checkTool(
			{ tool: call.tool, input: call.input, cwd: call.cwd, agent, agentId: who.agentId, calls: 0, paths: call.paths, command: call.command },
			cfg,
		);
		if (!decision.allow) return { code: 0, stdout: opts.formatPreToolDeny(decision.reason) };
		saveHookCall(cfg, who, str(payload.tool_use_id), call);
		return { code: 0, stdout: "" };
	}

	if (event === "post-tool") {
		if (!isHookActive(env) || !cfg) return { code: 0, stdout: "" };
		const payload = parseHookPayload(stdinText);
		const failed = str(payload.hook_event_name) === "PostToolUseFailure";
		const who: Who = {
			agent: hookAgent(env),
			agentId: hookAgentId(env, opts.fallbackSessionId ? opts.fallbackSessionId(payload) : str(payload.session_id), opts.defaultId),
		};
		const refusal = hookPostToolRefusal(cfg, who, str(payload.tool_use_id), hookCallOf(payload, cfg, opts.toolMap), failed);
		return refusal === null ? { code: 0, stdout: "" } : { code: 0, stdout: opts.formatPostToolDeny(refusal, failed) };
	}

	if (event === "stop") {
		if (!isHookActive(env) || !cfg) return { code: 0, stdout: "" };
		const decision = checkStop({ agent: hookAgent(env), callsSinceStop: 0, idleStops: 0, ledgerText: "", liveAgents: liveHerdrSubagents(env, cfg) }, cfg);
		return decision.allow ? { code: 0, stdout: "" } : { code: 0, stdout: JSON.stringify({ decision: "block", reason: decision.reason }) };
	}

	return { code: 2, stdout: "" };
}

/** A hook call as the guard reads it: canonical tool, input, cwd, command and the paths it touches. */
export interface HookCall {
	tool: string;
	input: Record<string, unknown>;
	cwd: string;
	command: string;
	paths: string[];
}

/** Builds the call a hook payload describes. Pre-tool and post-tool build it the same way, so the saved call and the finished one pair. */
export function hookCallOf(payload: Record<string, unknown>, cfg: Config, toolMap: Record<string, string>): HookCall {
	const rawTool = str(payload.tool_name) ?? str(payload.tool) ?? "";
	const toolInput = asObj(payload.tool_input) ?? asObj(payload.input) ?? {};
	const cwd = str(payload.cwd) ?? process.cwd();
	const command =
		typeof toolInput.command === "string" ? toolInput.command : typeof toolInput.cmd === "string" ? toolInput.cmd : "";
	const pathVal = toolInput.file_path ?? toolInput.path ?? toolInput.file;
	const input: Record<string, unknown> = {
		...toolInput,
		...(command && typeof toolInput.command !== "string" ? { command } : {}),
		...(typeof pathVal === "string" && typeof toolInput.path !== "string" ? { path: pathVal } : {}),
	};
	return {
		tool: canonicalHookTool(rawTool, cfg, toolMap),
		input,
		cwd,
		command,
		paths: resolveHookPaths([toolInput.file_path, toolInput.path, toolInput.file], cwd),
	};
}

/** Saves an allowed hook call so its PostToolUse event can judge what the call really changed. */
export function saveHookCall(cfg: Config, who: Who, callId: string | undefined, call: HookCall): void {
	saveCall(cfg.paths.queue_state, who, callId, call.tool, call.input, call.cwd, cfg, 0);
}

/** The refusal text for a finished hook call the guard judged, or null when it is allowed or was never saved. */
export function hookPostToolRefusal(cfg: Config, who: Who, callId: string | undefined, call: HookCall, failed: boolean): string | null {
	const judged: Judgement | null = postTool(cfg.paths.queue_state, who, callId, call.tool, call.input, call.cwd, cfg, failed);
	return judged && judged.reasons.length > 0 ? judged.reasons.join("\n") : null;
}

function activeHeavyOwner(cfg: Config): string | null {
	try {
		const raw = readFileSync(cfg.paths.heavy_owner, "utf8").trim();
		const m = raw.match(/^([^|\n]+)\|.*\|\s*pid\s+(\d+)\b/);
		if (!m) return null;
		const owner = m[1]!.trim().toLowerCase();
		const pid = Number(m[2]);
		if (!owner || !Number.isInteger(pid) || pid <= 0) return null;
		process.kill(pid, 0);
		return owner;
	} catch {
		return null;
	}
}

/**
 * Returns the names of live `herdr` panes that were spawned by `neurastream spawn` (intersected
 * against `staffing.json`, excluding Main's own pane) and are either actively `working` or holding
 * a live `heavy-run` lock, so native-harness Stop hooks (`agy`, `claude`, `codex`) pass structured
 * live helper names to `checkStop`.
 *
 * Args:
 *     env (Record<string, string | undefined>): Process environment map
 *     cfg (Config): Loaded neurastream configuration
 *
 * Returns:
 *     string[]: Live staffed subagent names, or `[]` outside `herdr`
 */
export function liveHerdrSubagents(env: Record<string, string | undefined>, cfg: Config): string[] {
	if (env.HERDR_ENV !== "1") return [];
	const staffed = new Set(Object.values(readStaffing(cfg.paths)).flat());
	if (staffed.size === 0) return [];
	const heavyOwner = activeHeavyOwner(cfg);
	const bin = env.HERDR_BIN_PATH || "herdr";
	const r = spawnSync(bin, ["agent", "list"], { encoding: "utf8", timeout: 2000, env });
	if (r.status !== 0 || !r.stdout) return [];
	try {
		const agents = parseAgentList(JSON.parse(r.stdout));
		if (agents === null) return [];
		const selfPane = env.HERDR_PANE_ID;
		const live: string[] = [];
		for (const raw of agents) {
			const item = raw as Record<string, unknown>;
			const paneId = typeof item.pane_id === "string" ? item.pane_id : "";
			if (selfPane && paneId === selfPane) continue;
			const name = typeof item.name === "string" ? item.name : "";
			if (!name || !staffed.has(name)) continue;
			const working = item.agent_status === "working";
			const holdingHeavy = heavyOwner !== null && name.toLowerCase() === heavyOwner;
			if (!working && !holdingHeavy) continue;
			if (!live.includes(name)) live.push(name);
		}
		return live;
	} catch {
		return [];
	}
}
