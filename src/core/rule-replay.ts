// Offline comparisons only: recorded firings are not historical refusals or outcome labels.
import { createHash } from "node:crypto";
import { isGuardRuleId, resolveRefusal, type RefusalExplanation } from "./guards/state.ts";
import { inWindow, type GuardBlock, type Window } from "./metrics.ts";
import type { Level, RuleLevels } from "./rule-levels.ts";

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

/** Human output uses only validated policy identifiers, fixed enums and opaque evidence IDs. */
export function replayLines(report: RecordedReport): string[] {
	return [
		"recorded firings under current versus proposed policy; outcome labels unknown",
		`${report.rule} current=${report.baseline.effective} (${report.baseline.cause}) proposed=${report.candidate.effective} (${report.candidate.cause}) ineffective=${report.ineffective}`,
		`inspected=${report.inspected} outOfWindow=${report.outOfWindow} excludedOtherRule=${report.excludedOtherRule}`,
		`scored=${report.scored} unscorable=${JSON.stringify(report.unscorable)} denominator=${report.denominator} coverage=${report.coverage ?? "unknown"}`,
		`added=${report.added} removed=${report.removed} unchanged=${report.unchanged}`,
		...report.events.map(event => `${event.id} ${event.baseline}->${event.candidate} ${event.delta}`),
	];
}
