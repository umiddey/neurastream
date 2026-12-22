// Offline comparisons only: recorded firings are not historical refusals or outcome labels.
import { createHash } from "node:crypto";
import type { TraceEvent } from "./adapter.ts";
import type { Config } from "./config.ts";
import { isGuardRuleId, resolveRefusal, type RefusalExplanation } from "./guards/state.ts";
import { inWindow, type GuardBlock, type Window } from "./metrics.ts";
import { isObj } from "./pyjson.ts";
import type { Level, RuleLevels } from "./rule-levels.ts";
import { PLACEHOLDER } from "./secret-redact.ts";
import { actionsRules, hasUnresolvedWrite, suspiciousActions, type ActionRule, type ActionsRules } from "./trace-actions.ts";

type ReplayDelta = "added" | "removed" | "unchanged";

interface ReplayCounts {
	window: Window;
	inspected: number;
	outOfWindow: number;
	scored: number;
	unscorable: Record<string, number>;
	denominator: number;
	/** scored / denominator; null when nothing in the window was eligible. */
	coverage: number | null;
	added: number;
	removed: number;
	unchanged: number;
	/** No feed joins a firing or call to an outcome, so none is ever inferred. */
	labels: "unknown";
}

export interface RecordedReport extends ReplayCounts {
	mode: "recorded";
	rule: string;
	baseline: RefusalExplanation;
	candidate: RefusalExplanation;
	ineffective: boolean;
	excludedOtherRule: number;
	transitions: Record<string, number>;
	events: { id: string; baseline: Level; candidate: Level; delta: ReplayDelta }[];
}

export interface ActionsReport extends ReplayCounts {
	mode: "actions";
	/** Requested runs with no trace; a known run with no call in the window only leaves the counts at zero. */
	absentRuns: number;
	/** Calls with no readable timestamp: not known to be in the window. */
	unplaced: number;
	/** Exact copies of a call already counted. */
	duplicates: number;
	/** Finding changes per rule, including those on calls whose flagged state did not change. */
	findings: Partial<Record<ActionRule, { added: number; removed: number }>>;
	/** Only the calls with a changed finding. */
	events: { id: string; delta: ReplayDelta; added: ActionRule[]; removed: ActionRule[] }[];
}

const OVERRIDES = ["secret_globs", "net_tools", "allowed_hosts", "write_roots", "deny_globs", "shell_patterns", "shell_tools", "write_tools"] as const;
export type ActionOverrides = Partial<Record<(typeof OVERRIDES)[number], string[]>>;

/** Opaque stable identifiers; no raw feed text or source identity leaves replay. */
function evidenceId(identity: string): string {
	return createHash("sha256").update(identity).digest("hex");
}

function emptyCounts(window: Window): ReplayCounts {
	return {
		window: { from: window.from, to: window.to }, inspected: 0, outOfWindow: 0, scored: 0, unscorable: {},
		denominator: 0, coverage: null, added: 0, removed: 0, unchanged: 0, labels: "unknown",
	};
}

/** Counts one scored item by whether its block/flag membership changed. */
function score(report: ReplayCounts, before: boolean, after: boolean): ReplayDelta {
	const delta = before === after ? "unchanged" : after ? "added" : "removed";
	report.scored++;
	report[delta]++;
	return delta;
}

function skip(report: ReplayCounts, reason: string): void {
	report.unscorable[reason] = (report.unscorable[reason] ?? 0) + 1;
}

function finishCoverage(report: ReplayCounts): void {
	report.denominator = report.scored + Object.values(report.unscorable).reduce((n, v) => n + v, 0);
	report.coverage = report.denominator === 0 ? null : report.scored / report.denominator;
}

/** Compare the same recorded firings under current and proposed effective policies. */
export function recordedReplay(blocks: GuardBlock[], levels: RuleLevels, guardsEnabled: boolean, id: string, level: Level, window: Window): RecordedReport {
	const own = Object.hasOwn(levels.rules, id) ? levels.rules[id] : undefined;
	const proposed: RuleLevels = { ...levels, rules: { ...levels.rules, [id]: { ...own, date: own?.date ?? "", level } } };
	const baseline = resolveRefusal(id, levels, guardsEnabled);
	const candidate = resolveRefusal(id, proposed, guardsEnabled);
	const report: RecordedReport = {
		mode: "recorded", ...emptyCounts(window), rule: id, baseline, candidate,
		ineffective: baseline.effective === candidate.effective, excludedOtherRule: 0, transitions: {}, events: [],
	};
	const transition = `${baseline.effective}->${candidate.effective}`;
	for (const [ordinal, block] of blocks.entries()) {
		report.inspected++;
		if (!inWindow(block.ts, window)) report.outOfWindow++;
		else if (!block.rule) skip(report, "missing-rule");
		else if (!isGuardRuleId(block.rule)) skip(report, "non-guard-rule");
		else if (block.rule !== id) report.excludedOtherRule++;
		else {
			const delta = score(report, baseline.effective === "block", candidate.effective === "block");
			report.transitions[transition] = (report.transitions[transition] ?? 0) + 1;
			report.events.push({ id: evidenceId(`recorded:${ordinal}`), baseline: baseline.effective, candidate: candidate.effective, delta });
		}
	}
	finishCoverage(report);
	return report;
}

/** A candidate file's rule lists, or null unless it is a JSON object of known string-array keys. */
export function parseOverrides(text: string): ActionOverrides | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isObj(value)) return null;
	for (const [key, list] of Object.entries(value)) {
		if (!(OVERRIDES as readonly string[]).includes(key) || !Array.isArray(list) || !list.every(item => typeof item === "string")) return null;
	}
	return value as ActionOverrides;
}

/** The rules a config with these lists would give, so the built-in secret globs and the write_roots fallback still apply. */
export function candidateRules(cfg: Config, overrides: ActionOverrides): ActionsRules {
	const { allowed_hosts = cfg.traces.allowed_hosts, shell_tools = cfg.guards.shell_tools, write_tools = cfg.guards.write_tools, ...actions } = overrides;
	return actionsRules({
		...cfg,
		traces: { ...cfg.traces, allowed_hosts, actions: { ...cfg.traces.actions, ...actions } },
		guards: { ...cfg.guards, shell_tools, write_tools },
	});
}

/** Why a call cannot be judged, or null. The trace readers turn a missing tool into "?" and missing arguments into {}. */
function unscorableReason(ev: TraceEvent, versions: number, rules: ActionsRules[]): string | null {
	if (!ev.callId || !ev.tool || ev.tool === "?" || !ev.args || Object.keys(ev.args).length === 0) return "missing-input";
	if (versions > 1) return "conflicting-id";
	if (JSON.stringify(ev.args).includes(PLACEHOLDER)) return "redacted-input";
	return rules.some(r => hasUnresolvedWrite(ev, r)) ? "unresolved-path" : null;
}

/** One call's findings by rule and target, evaluated alone so no other call can dedup them. */
function callFindings(ev: TraceEvent, rules: ActionsRules): Map<string, ActionRule> {
	return new Map(suspiciousActions([ev], rules).map(a => [`${a.rule}:${a.target}`, a.rule]));
}

/** Compare the findings of each recorded call under two rule sets. */
export function actionsReplay(runs: { runId: string; events: TraceEvent[] | null }[], baseline: ActionsRules, candidate: ActionsRules, window: Window): ActionsReport {
	const report: ActionsReport = { mode: "actions", ...emptyCounts(window), absentRuns: 0, unplaced: 0, duplicates: 0, findings: {}, events: [] };
	for (const { runId, events } of runs) {
		if (events === null) { report.absentRuns++; continue; }
		const calls = events.filter(ev => ev.kind === "toolCall").map(ev => ({ ev, content: JSON.stringify([ev.callId, ev.ts, ev.tool, ev.args]) }));
		// Built from the whole run: an ID reused outside the window is still ambiguous.
		const versions = new Map<string, Set<string>>();
		for (const { ev, content } of calls) if (ev.callId) versions.set(ev.callId, (versions.get(ev.callId) ?? new Set<string>()).add(content));
		const seen = new Set<string>();
		for (const { ev, content } of calls) {
			report.inspected++;
			if (ev.ts === null || !Number.isFinite(ev.ts)) { report.unplaced++; continue; }
			if (!inWindow(ev.ts, window)) { report.outOfWindow++; continue; }
			if (ev.callId && seen.has(content)) { report.duplicates++; continue; }
			seen.add(content);
			const reason = unscorableReason(ev, versions.get(ev.callId ?? "")?.size ?? 0, [baseline, candidate]);
			if (reason) { skip(report, reason); continue; }
			const before = callFindings(ev, baseline);
			const after = callFindings(ev, candidate);
			const delta = score(report, before.size > 0, after.size > 0);
			const added = [...after].filter(([key]) => !before.has(key)).map(([, rule]) => rule);
			const removed = [...before].filter(([key]) => !after.has(key)).map(([, rule]) => rule);
			for (const rule of added) (report.findings[rule] ??= { added: 0, removed: 0 }).added++;
			for (const rule of removed) (report.findings[rule] ??= { added: 0, removed: 0 }).removed++;
			if (added.length + removed.length > 0) report.events.push({ id: evidenceId(`actions:${JSON.stringify([runId, ev.callId, ev.ts])}`), delta, added, removed });
		}
	}
	finishCoverage(report);
	return report;
}

/** Human output uses only validated policy identifiers, fixed enums and opaque evidence IDs. */
export function replayLines(report: RecordedReport | ActionsReport): string[] {
	const head = report.mode === "recorded"
		? [
			"recorded firings under current versus proposed policy; outcome labels unknown",
			`${report.rule} current=${report.baseline.effective} (${report.baseline.cause}) proposed=${report.candidate.effective} (${report.candidate.cause}) ineffective=${report.ineffective}`,
			`inspected=${report.inspected} outOfWindow=${report.outOfWindow} excludedOtherRule=${report.excludedOtherRule}`,
		]
		: [
			"recorded tool calls under current versus proposed trace rules; outcome labels unknown",
			`inspected=${report.inspected} outOfWindow=${report.outOfWindow} unplaced=${report.unplaced} duplicates=${report.duplicates} absentRuns=${report.absentRuns}`,
			`findings=${JSON.stringify(report.findings)}`,
		];
	const events = report.mode === "recorded"
		? report.events.map(event => `${event.id} ${event.baseline}->${event.candidate} ${event.delta}`)
		: report.events.map(event => `${event.id} ${event.delta} added=${event.added.join(",") || "-"} removed=${event.removed.join(",") || "-"}`);
	return [
		...head,
		`scored=${report.scored} unscorable=${JSON.stringify(report.unscorable)} denominator=${report.denominator} coverage=${report.coverage ?? "unknown"}`,
		`added=${report.added} removed=${report.removed} unchanged=${report.unchanged}`,
		...events,
	];
}
