import path from "node:path";
import { MultiRunSource, type AttemptEvidence, type Run, type RunSource } from "./adapter.ts";
import { gitTop, realish } from "./queue/lib.ts";
import type { SpawnBrief } from "./trace-briefs.ts";

export interface Episode {
	id: string;
	agent: string;
	model: string;
	plan: string;
	phase: string;
	repo: string;
	commits: string[];
	runId: string;
	launchStart?: number;
	role?: string;
	reviewedCommit?: string;
	fixes?: string[];
	briefRef: string | null;
	acceptedAt: number | null;
	rework: boolean;
}

export type EpisodeScoreEvent = Record<string, unknown>;

/** Canonical plan path across worktrees and archive moves; never joins repos by basename. */
export function canonicalPlan(file: string): string {
	if (!file) return "";
	const absolute = realish(file);
	const plans = absolute.indexOf("/docs/plans/");
	if (plans < 0) return absolute;
	const repo = realish(gitTop(absolute)?.repo ?? absolute.slice(0, plans));
	return path.join(repo, "docs/plans", path.basename(absolute));
}

/** Resolve explicit launch evidence exactly; legacy evidence is usable only for one candidate. */
export function matchRunEvidence<T extends { id: string } & AttemptEvidence>(runs: readonly T[], evidence: EpisodeScoreEvent): T | undefined {
	const id = evidence.runId ?? evidence.agent;
	const candidates = runs.filter(run => {
		if (run.id !== id) return false;
		if (typeof evidence.launchStart === "number" && run.launchStart !== evidence.launchStart) return false;
		if (typeof evidence.plan === "string" && evidence.plan && run.plan && canonicalPlan(evidence.plan) !== canonicalPlan(run.plan)) return false;
		if (typeof evidence.phase === "string" && evidence.phase && run.phase && evidence.phase !== run.phase) return false;
		return true;
	});
	return candidates.length === 1 ? candidates[0] : undefined;
}

function failedRun(run: Run): boolean {
	return run.status === "died" || /OVER-BUDGET\(/i.test(run.statusDetail);
}

/** Build one episode per observed attempt; optional unscored attempts support cost attribution. */
export function buildEpisodes(runs: RunSource | Run[], events: EpisodeScoreEvent[], briefs: SpawnBrief[], since: number, includeUnscored = false): Episode[] {
	const source = Array.isArray(runs) ? { listRuns: () => runs, mainSession: () => null } : runs;
	// Full builds stay window-scoped; pre-window history returns as evidence-only stubs so
	// reused-name ids and ambiguity rejection keep their unfiltered outcomes. Sources without
	// the evidence reader keep the unwindowed full listing.
	const evidence = source.listRunEvidence?.(since, { subOnly: true });
	const base = new MultiRunSource([source]);
	const merged = evidence === undefined ? base : new MultiRunSource([{
		listRuns: () => [...base.listRuns(since, { subOnly: true }), ...evidence],
		mainSession: () => null,
	}]);
	const listed = merged.listRuns(0, { subOnly: true }).filter(run => run.kind === "sub");
	const eventsByRun = new Map<Run, EpisodeScoreEvent[]>();
	const briefsByRun = new Map<Run, SpawnBrief>();
	for (const event of events) {
		if (!["accept", "validate", "diagnose", "penalty"].includes(String(event.type))) continue;
		const run = matchRunEvidence(listed, event);
		if (!run) continue;
		const matched = eventsByRun.get(run) ?? [];
		matched.push(event);
		eventsByRun.set(run, matched);
	}
	for (const brief of briefs) {
		const run = matchRunEvidence(listed, { ...brief });
		if (run && (!briefsByRun.has(run) || (brief.ts ?? 0) > (briefsByRun.get(run)!.ts ?? 0))) briefsByRun.set(run, brief);
	}
	const output: Episode[] = [];
	for (const [index, run] of listed.entries()) {
		if ((run.startedAt ?? run.lastWriteAt) < since) continue;
		const runEvents = eventsByRun.get(run) ?? [];
		const acceptances = runEvents.filter(event => event.type === "accept" || event.type === "validate");
		const acceptance = acceptances[0];
		if (!includeUnscored && runEvents.length === 0 && !failedRun(run)) continue;
		const score = acceptance ?? runEvents[0];
		const plan = run.plan ? canonicalPlan(run.plan) : String(score?.plan ?? "");
		const phase = run.phase || String(score?.phase ?? "");
		const brief = briefsByRun.get(run);
		const commits = [...new Set(acceptances.flatMap(event => Array.isArray(event.commits) ? event.commits.map(String) : []))];
		const reviewedCommit = run.reviewedCommit ?? runEvents.find(event => typeof event.reviewedCommit === "string")?.reviewedCommit;
		const fixes = [...new Set([...(run.fixes ?? []), ...runEvents.flatMap(event => Array.isArray(event.fixes) ? event.fixes.map(String) : [])])];
		output.push({
			id: `${run.id}:${plan}:${phase}${run.launchStart !== undefined ? `@${run.launchStart}` : listed.filter(candidate => candidate.id === run.id).length > 1 ? `@legacy-${run.startedAt ?? `unknown-${index}`}` : ""}`,
			agent: run.id,
			model: run.model,
			plan,
			phase,
			repo: plan.includes("/docs/plans/") ? plan.slice(0, plan.indexOf("/docs/plans/")) : String(score?.repo ?? ""),
			commits,
			runId: run.id,
			...(run.launchStart === undefined ? {} : { launchStart: run.launchStart }),
			...(run.role || score?.role ? { role: run.role ?? String(score?.role) } : {}),
			...(typeof reviewedCommit === "string" ? { reviewedCommit } : {}),
			...(fixes.length ? { fixes } : {}),
			briefRef: brief ? `${brief.ts ?? ""}:${brief.agent}` : null,
			acceptedAt: typeof acceptance?.ts === "number" ? acceptance.ts : null,
			rework: acceptance?.rework === true,
		});
	}
	return output;
}
