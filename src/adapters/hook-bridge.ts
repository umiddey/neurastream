// Shared helpers for per-harness hook bridges and hook-config installers under src/adapters/.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { MultiRunSource, type RunSource } from "../core/adapter.ts";
import { renderBlock } from "../core/agents-md.ts";
import { nowSec } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import { checkInject } from "../core/guards.ts";
import { providersLine, reachableAgentsLine } from "../core/provider-state.ts";
import { burdenRule, repoRules } from "../core/repo-rules.ts";
import { allAdapters, type HarnessAdapter } from "./index.ts";

/** Legacy pre-tool command replaced by `neurastream adapter hook <name> pre-tool`. */
export const LEGACY_PRE_TOOL_CMD = "neurastream guard pre-tool --json";

/** Legacy stop command replaced by `neurastream adapter hook <name> stop`. */
export const LEGACY_STOP_CMD = "neurastream guard stop --json";

interface HookLeaf {
	type?: string;
	command?: string;
}

interface HookRule {
	matcher?: string;
	command?: string;
	hooks?: HookLeaf[];
}

function asObj(v: unknown): Record<string, unknown> | null {
	return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Returns true when running inside a guarded neurastream session (`NEURASTREAM_ROLE=sub` or `NEURASTREAM_MAIN_LAUNCHER=1`).
 *
 * Args:
 *     env (NodeJS.ProcessEnv): Environment variables to inspect
 *
 * Returns:
 *     boolean: Whether neurastream hooks are active for this process
 */
export function isHookActive(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.NEURASTREAM_ROLE === "sub" || env.NEURASTREAM_MAIN_LAUNCHER === "1";
}

/**
 * Parses a JSON object from hook stdin text, returning an empty object on empty or invalid input.
 *
 * Args:
 *     stdinText (string): Raw JSON text read from stdin
 *
 * Returns:
 *     Record<string, unknown>: Parsed object payload or `{}`
 */
export function parseHookPayload(stdinText: string): Record<string, unknown> {
	if (!stdinText.trim()) return {};
	try {
		return asObj(JSON.parse(stdinText)) ?? {};
	} catch {
		return {};
	}
}

/**
 * Determines the guard agent role (`"sub"` or `"main"`) from environment variables.
 *
 * Args:
 *     env (NodeJS.ProcessEnv): Environment variables to inspect
 *
 * Returns:
 *     "main" | "sub": Active guard role
 */
export function hookAgent(env: NodeJS.ProcessEnv = process.env): "main" | "sub" {
	return env.NEURASTREAM_ROLE === "sub" ? "sub" : "main";
}

/**
 * Resolves the agent identifier from `NEURASTREAM_AGENT_ID`, falling back to session/conversation id or default.
 *
 * Args:
 *     env (NodeJS.ProcessEnv): Environment variables to inspect
 *     fallback (string | undefined): Harness-provided session or conversation identifier
 *     defaultId (string): Default identifier when neither env nor fallback is set
 *
 * Returns:
 *     string: Resolved agent identifier
 */
export function hookAgentId(env: NodeJS.ProcessEnv, fallback?: string, defaultId = "main"): string {
	return env.NEURASTREAM_AGENT_ID || (fallback && fallback.trim() ? fallback : defaultId);
}

/**
 * Resolves non-empty string path arguments relative to `cwd` into deduplicated absolute paths.
 *
 * Args:
 *     values (unknown[]): Candidate path values extracted from tool input
 *     cwd (string): Working directory used to resolve relative paths
 *
 * Returns:
 *     string[]: Deduplicated resolved paths
 */
export function resolveHookPaths(values: unknown[], cwd: string): string[] {
	const out: string[] = [];
	for (const v of values) {
		if (typeof v !== "string") continue;
		const trimmed = v.trim();
		if (!trimmed) continue;
		const abs = resolve(cwd, trimmed);
		if (!out.includes(abs)) out.push(abs);
	}
	return out;
}

/**
 * Maps a harness-native tool name onto neurastream's canonical guard tool name unless already configured directly.
 *
 * Args:
 *     rawTool (string): Native tool name emitted by the harness
 *     cfg (Config): Loaded neurastream configuration
 *     map (Record<string, string>): Harness-specific alias map to canonical tool names
 *
 * Returns:
 *     string: Canonical or configured tool name for `checkTool`
 */
export function canonicalHookTool(rawTool: string, cfg: Config, map: Record<string, string>): string {
	if (
		cfg.guards.read_tools.includes(rawTool) ||
		cfg.guards.write_tools.includes(rawTool) ||
		cfg.guards.shell_tools.includes(rawTool) ||
		cfg.guards.skip_tools.includes(rawTool)
	) {
		return rawTool;
	}
	return map[rawTool] ?? rawTool;
}

/**
 * Extracts file paths referenced in unified `apply_patch` payloads (`*** Update/Add/Delete File: <path>`).
 *
 * Args:
 *     input (Record<string, unknown>): Tool input arguments object
 *
 * Returns:
 *     string[]: Raw file path strings extracted from patch text
 */
export function extractPatchPaths(input: Record<string, unknown>): string[] {
	const text = typeof input.patch === "string" ? input.patch : typeof input.input === "string" ? input.input : "";
	if (!text) return [];
	const out: string[] = [];
	for (const m of text.matchAll(/^\*{3}\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm)) {
		const target = m[1]?.trim();
		if (target) out.push(target);
	}
	return out;
}

/**
 * Checks whether `entries` already wires `command` in either flat `{ command }` or grouped `{ hooks: [...] }` form.
 *
 * Args:
 *     entries (unknown[]): Array of hook entries from a harness config file
 *     command (string): Exact hook command string to look for
 *
 * Returns:
 *     boolean: True if `command` is wired in `entries`
 */
export function hasHookCommand(entries: unknown[], command: string): boolean {
	for (const item of entries) {
		const rule = asObj(item) as HookRule | null;
		if (!rule) continue;
		if (rule.command === command) return true;
		if (Array.isArray(rule.hooks) && rule.hooks.some((h) => asObj(h)?.command === command)) {
			return true;
		}
	}
	return false;
}

/**
 * Idempotently ensures `newCmd` is wired in `entries` while upgrading or removing any `legacyCmds`
 * and preserving all unrelated user/plugin hook entries.
 *
 * Args:
 *     entries (unknown[]): Existing hook entries array
 *     opts ({ legacyCmds: string[]; newCmd: string; grouped: boolean; matcher?: string }): Upgrade and format options
 *
 * Returns:
 *     { next: unknown[]; changed: boolean }: Updated entries array and whether a change occurred
 */
export function upgradeHookEntries(
	entries: unknown[],
	opts: { legacyCmds: string[]; newCmd: string; grouped: boolean; matcher?: string },
): { next: unknown[]; changed: boolean } {
	const hasNew = hasHookCommand(entries, opts.newCmd);
	let placedNew = hasNew;
	let changed = false;
	const next: unknown[] = [];

	const makeEntry = (): Record<string, unknown> =>
		opts.grouped
			? { ...(opts.matcher ? { matcher: opts.matcher } : {}), hooks: [{ type: "command", command: opts.newCmd }] }
			: { type: "command", command: opts.newCmd };

	for (const item of entries) {
		const rule = asObj(item) as HookRule | null;
		if (rule && typeof rule.command === "string" && opts.legacyCmds.includes(rule.command)) {
			changed = true;
			if (!placedNew) {
				placedNew = true;
				next.push(opts.grouped ? makeEntry() : { ...rule, command: opts.newCmd });
			}
			continue;
		}
		if (rule && Array.isArray(rule.hooks)) {
			let ruleChanged = false;
			const nextLeaves: unknown[] = [];
			for (const leaf of rule.hooks) {
				const leafObj = asObj(leaf) as HookLeaf | null;
				if (leafObj && typeof leafObj.command === "string" && opts.legacyCmds.includes(leafObj.command)) {
					changed = true;
					ruleChanged = true;
					if (!placedNew && opts.grouped) {
						placedNew = true;
						nextLeaves.push({ ...leafObj, command: opts.newCmd });
					}
					continue;
				}
				nextLeaves.push(leaf);
			}
			if (ruleChanged) {
				if (nextLeaves.length > 0 || rule.hooks.length === 0) {
					next.push({ ...rule, hooks: nextLeaves });
				}
				continue;
			}
		}
		next.push(item);
	}

	if (!placedNew) {
		changed = true;
		next.push(makeEntry());
	}

	return { next, changed };
}

const CONTINUITY_WINDOW_SEC = 6 * 3600;
const MAX_LIVE_PANES = 10;
const MAX_RECENT_RUNS = 10;
const MAX_RECENT_TURNS = 4;
const MAX_TURN_CHARS = 240;

/** Normalized live pane summary extracted from `herdr agent list`. */
export interface LivePaneInfo {
	name: string;
	kind: string;
	state: string;
	paneId: string;
}

/** Injectable seams for `buildContinuitySnapshot` and `buildSessionStartContext`. */
export interface ContinuitySnapshotOptions {
	nowSec?: number;
	listLivePanes?: (env: NodeJS.ProcessEnv) => LivePaneInfo[];
	adapters?: readonly Pick<HarnessAdapter, "runSource" | "ownerTurns">[];
}

function nonEmptyStr(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

export function defaultListLivePanes(env: NodeJS.ProcessEnv): LivePaneInfo[] {
	try {
		const res = spawnSync("herdr", ["agent", "list"], { timeout: 1500, encoding: "utf8", env });
		if (res.error || res.status !== 0 || typeof res.stdout !== "string" || !res.stdout.trim()) return [];
		const parsed = asObj(JSON.parse(res.stdout));
		const result = asObj(parsed?.result);
		const agentsRaw = Array.isArray(result?.agents) ? result.agents : Array.isArray(parsed?.agents) ? parsed.agents : [];
		const out: LivePaneInfo[] = [];
		for (const item of agentsRaw) {
			const row = asObj(item);
			if (!row) continue;
			const paneId = nonEmptyStr(row.pane_id) ?? nonEmptyStr(row.paneId) ?? "?";
			const name = nonEmptyStr(row.name) ?? paneId;
			const kind = nonEmptyStr(row.agent) ?? nonEmptyStr(row.display_agent) ?? nonEmptyStr(row.kind) ?? "unknown";
			const state = nonEmptyStr(row.agent_status) ?? nonEmptyStr(row.status) ?? nonEmptyStr(row.state) ?? "unknown";
			out.push({ name, kind, state, paneId });
		}
		return out;
	} catch {
		return [];
	}
}

function clipText(text: string, maxChars: number): string {
	return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/**
 * Builds a tightly capped cross-harness continuity snapshot for a starting Main session:
 * live provider availability (`providersLine`) and role-grouped reachable agents (`reachableAgentsLine`)
 * when available, live `herdr` panes (when `HERDR_ENV=1`), up to 10 recent subagent runs (last 6h
 * across all adapters), and up to 4 recent owner/Main turns (last 6h, max 240 chars each).
 * Returns `""` when all sections are empty.
 *
 * Args:
 *     cfg (Config): Loaded neurastream configuration
 *     env (NodeJS.ProcessEnv): Process environment variables
 *     opts (ContinuitySnapshotOptions): Optional clock, live-pane, and adapter overrides
 *
 * Returns:
 *     string: Compact continuity snapshot text, or `""` when idle
 */
export function buildContinuitySnapshot(
	cfg: Config,
	env: NodeJS.ProcessEnv = process.env,
	opts: ContinuitySnapshotOptions = {},
): string {
	const now = opts.nowSec ?? nowSec();
	const since = now - CONTINUITY_WINDOW_SEC;
	const adapters = opts.adapters ?? allAdapters();

	let panes: LivePaneInfo[] = [];
	if (env.HERDR_ENV === "1") {
		try {
			panes = (opts.listLivePanes ?? defaultListLivePanes)(env).slice(0, MAX_LIVE_PANES);
		} catch {
			panes = [];
		}
	}

	const safeSources: RunSource[] = adapters.map((adapter) => ({
		listRuns(s) {
			try {
				return adapter.runSource(cfg).listRuns(s);
			} catch {
				return [];
			}
		},
		mainSession() {
			return null;
		},
	}));
	const runs = new MultiRunSource(safeSources)
		.listRuns(since)
		.filter((r) => r.kind === "sub")
		.slice(0, MAX_RECENT_RUNS);

	const turns = adapters
		.flatMap((adapter) => {
			try {
				return adapter.ownerTurns(cfg, since);
			} catch {
				return [];
			}
		})
		.map((t) => ({ ...t, text: t.text.replace(/\s+/g, " ").trim() }))
		.filter((t) => t.at >= since && t.text.length > 0)
		.sort((a, b) => a.at - b.at)
		.slice(-MAX_RECENT_TURNS);

	const providers = providersLine(cfg, now);
	const reachable = reachableAgentsLine(cfg, now);

	if (panes.length === 0 && runs.length === 0 && turns.length === 0 && providers === null && reachable === null) return "";

	const sections: string[] = ["## Cross-Harness Continuity Snapshot"];
	if (providers) sections.push(providers);
	if (reachable) sections.push(reachable);
	if (panes.length > 0) {
		sections.push(`Live panes:\n${panes.map((p) => `- ${p.name} (${p.kind}, ${p.state}, pane ${p.paneId})`).join("\n")}`);
	}
	if (runs.length > 0) {
		sections.push(`Recent subagents (6h):\n${runs.map((r) => `- ${r.id} [${r.status}] ${r.model} (${r.calls} calls)`).join("\n")}`);
	}
	if (turns.length > 0) {
		sections.push(`Recent turns (6h):\n${turns.map((t) => `- [${t.role}] ${clipText(t.text, MAX_TURN_CHARS)}`).join("\n")}`);
	}
	return sections.join("\n");
}

/**
 * Builds the `SessionStart` context injected into native harnesses (`agy`, `claude`, `codex`):
 * - `NEURASTREAM_ROLE=sub` with `NEURASTREAM_PLAN`: repo rules for the plan plus the owner's burden rule (best-effort).
 * - `NEURASTREAM_MAIN_LAUNCHER=1`: Main's managed rules (`renderBlock`), initial queue summary (`checkInject`),
 *   and non-empty cross-harness continuity snapshot (`buildContinuitySnapshot`).
 * - Inactive plain sessions: `""`.
 *
 * Args:
 *     cfg (Config): Loaded neurastream configuration
 *     env (NodeJS.ProcessEnv): Process environment variables
 *     opts (ContinuitySnapshotOptions): Optional snapshot overrides for testing
 *
 * Returns:
 *     string: Context text to inject, or `""` when inactive or unavailable
 */
export function buildSessionStartContext(
	cfg: Config,
	env: NodeJS.ProcessEnv = process.env,
	opts?: ContinuitySnapshotOptions,
): string {
	if (env.NEURASTREAM_ROLE === "sub") {
		const plan = env.NEURASTREAM_PLAN?.trim();
		if (!plan) return "";
		try {
			const parts: string[] = [];
			const rules = repoRules(cfg, plan);
			if (rules) parts.push(`Repo rules (${rules.path}):\n${rules.text}`);
			const rule = burdenRule();
			if (rule) parts.push(rule);
			return parts.join("\n\n");
		} catch {
			return "";
		}
	}
	if (env.NEURASTREAM_MAIN_LAUNCHER === "1") {
		return [
			renderBlock(cfg),
			checkInject({ inject: "", agent: "main" }, cfg, env.HERDR_ENV === "1" ? "herdr" : null).inject,
			buildContinuitySnapshot(cfg, env, opts),
		]
			.filter(Boolean)
			.join("\n\n");
	}
	return "";
}
