import path from "node:path";
import { MultiRunSource, type AttemptEvidence, type Run, type RunSource } from "./adapter.ts";
import { gitTop, realish } from "./queue/lib.ts";
import type { SpawnBrief } from "./trace-briefs.ts";
import type { RecoveryReservation } from "./recovery.ts";
import type { OcRunRow } from "./oc-run.ts";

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

export interface ReplayRecoveryRoot {
	agent: string;
	start: number;
	plan: string;
	phase: string;
	replacements: { agent: string; start: number }[];
	ambiguous: boolean;
	observed: number | null;
}
export interface ReplayRecoveryInput {
	roots: ReplayRecoveryRoot[];
	runs: Run[];
	events: EpisodeScoreEvent[];
	rows: OcRunRow[];
}

/** Read-only lineage preparation: timestamps alone never identify a root or replacement. */
export function prepareReplayRecovery(runs: Run[], events: EpisodeScoreEvent[], reservations: RecoveryReservation[], rows: OcRunRow[]): ReplayRecoveryInput {
	const roots = new Map<string, ReplayRecoveryRoot>();
	for (const r of reservations) {
		const key = JSON.stringify([r.agent, r.rootRun, canonicalPlan(r.plan), r.phase]);
		roots.set(key, { agent: r.agent, start: r.rootRun, plan: canonicalPlan(r.plan), phase: r.phase,
			replacements: r.replacementName && r.replacementRun !== undefined ? [{ agent: r.replacementName, start: r.replacementRun }] : [],
			ambiguous: r.state === "ambiguous" || r.state === "exhausted", observed: r.createdAt });
	}
	for (const row of rows) {
		if (typeof row.recoveryRoot !== "number" || typeof row.agent !== "string" || typeof row.start !== "number" || typeof row.plan !== "string") continue;
		const plan = canonicalPlan(row.plan), phase = String(row.phase ?? "");
		const candidates = rows.filter(r => r.start === row.recoveryRoot && typeof r.agent === "string" &&
			typeof r.plan === "string" && canonicalPlan(r.plan) === plan && String(r.phase ?? "") === phase);
		const matched = [...roots.values()].filter(r => r.start === row.recoveryRoot && r.plan === plan && r.phase === phase &&
			r.replacements.some(x => x.agent === row.agent && x.start === row.start));
		if (matched.length === 1) continue;
		if (candidates.length !== 1) {
			const key = JSON.stringify(["unknown", row.recoveryRoot, plan, phase]);
			if (!roots.has(key)) roots.set(key, { agent: "", start: row.recoveryRoot, plan, phase, replacements: [], ambiguous: true, observed: null });
			continue;
		}
		const root = candidates[0]!, agent = String(root.agent);
		const key = JSON.stringify([agent, row.recoveryRoot, plan, phase]);
		let r = roots.get(key);
		if (!r) { r = { agent, start: row.recoveryRoot, plan, phase, replacements: [], ambiguous: false, observed: null }; roots.set(key, r); }
		if (!r.replacements.some(x => x.agent === row.agent && x.start === row.start)) r.replacements.push({ agent: row.agent, start: row.start });
	}
	return { roots: [...roots.values()], runs, events, rows };
}

/** Cohort roots start inside the night; resolve only exact, dated evidence before its end. */
export function replayRecovery(prep: ReplayRecoveryInput, w: { from: number; to: number }) {
	const result = { cohort: 0, accepted: 0, failed: 0, pending: 0, unknown: 0, rate: null as number | null };
	for (const root of prep.roots) {
		if (root.start < w.from || root.start >= w.to) continue;
		result.cohort++;
		const terminalRoot = prep.events.some(e => e.agent === root.agent && e.launchStart === root.start &&
			typeof e.plan === "string" && canonicalPlan(e.plan) === root.plan && String(e.phase ?? "") === root.phase &&
			typeof e.ts === "number" && e.ts >= root.start && e.ts < w.to && ["reject", "failure", "exhausted"].includes(String(e.type)));
		if (!root.agent || !Number.isFinite(root.start) || root.replacements.length > 1) { result.unknown++; continue; }
		const replacement = root.replacements[0];
		if (!replacement || replacement.start >= w.to) {
			if (terminalRoot) result.failed++;
			else if (root.observed !== null && root.observed < w.to) result.pending++;
			else result.unknown++;
			continue;
		}
		const run = matchRunEvidence(prep.runs, { agent: replacement.agent, launchStart: replacement.start, plan: root.plan, phase: root.phase });
		if (!run || canonicalPlan(run.plan ?? "") !== root.plan || (run.phase ?? "") !== root.phase) { result.unknown++; continue; }
		const events = prep.events.filter(e => typeof e.ts === "number" && Number.isFinite(e.ts) && e.ts >= replacement.start && e.ts < w.to &&
			matchRunEvidence(prep.runs, e) === run);
		const accepted = events.some(e => e.type === "validate" || (e.type === "accept" && Array.isArray(e.commits) && e.commits.length > 0));
		if (accepted) { result.accepted++; continue; }
		if (terminalRoot && prep.events.some(e => e.type === "exhausted" && e.agent === root.agent &&
			e.launchStart === root.start && typeof e.plan === "string" && canonicalPlan(e.plan) === root.plan &&
			String(e.phase ?? "") === root.phase && typeof e.ts === "number" && e.ts >= root.start && e.ts < w.to)) {
			result.failed++; continue;
		}
		if (root.ambiguous) { result.unknown++; continue; }
		const row = prep.rows.find(r => r.agent === replacement.agent && r.start === replacement.start && typeof r.plan === "string" &&
			canonicalPlan(r.plan) === root.plan && String(r.phase ?? "") === root.phase);
		const terminal = events.some(e => ["reject", "failure", "exhausted"].includes(String(e.type))) ||
			(row && typeof row.end === "number" && row.end < w.to && typeof row.exit === "number" && row.exit !== 0);
		if (terminal) result.failed++;
		else if (row && typeof row.end === "number" && row.end < w.to) result.unknown++;
		else if (run.lastWriteAt >= w.to && (run.endedAt === null || run.endedAt >= w.to)) result.pending++;
		else result.unknown++;
	}
	const resolved = result.accepted + result.failed;
	result.rate = resolved ? result.accepted / resolved : null;
	return result;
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
