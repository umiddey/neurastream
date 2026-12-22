import path from "node:path";
import type { Run, RunSource } from "./adapter.ts";
import { heldByOther, type ClaimStore } from "./claims.ts";
import { nowSec } from "./clock.ts";
import type { Config } from "./config.ts";
import { canonicalPlan } from "./episodes.ts";
import { activePlans, allowedAgents, expandHome, gitTop, holdWarnings, queueDependencies, queueProblems, queueSummary, realish, reviewAgentsProblem, type Plan } from "./queue/lib.ts";
import { defaultRunner, mrSweep } from "./mr-sweep.ts";
import { routeTeam, summaryHolder, teamSummaryLines, teamViews } from "./team-client.ts";
import { mainId, priorityProblem, readStaffing, readyPlans, staffedPlans } from "./guards.ts";
import { recheckHolds, staleHoldLines } from "./waiting-check.ts";

/** The main checkout a plan path belongs to; "" when it is not a plan path. */
function repoOf(plan: string): string {
	const file = canonicalPlan(plan);
	return file.slice(0, Math.max(0, file.indexOf("/docs/plans/")));
}

/**
 * Advice for `queue.shares`: each configured repository's part of the window's calls against its
 * target, then the first ready plan of the repository furthest under target. A run counts whole
 * in the window it starts in. The spawn gates still decide.
 */
export function shareLines(cfg: Config, plans: Plan[], claims: Pick<ClaimStore, "holder">, runs: RunSource, now: number): string[] {
	const weights = new Map<string, number>();
	let total = 0;
	for (const [key, weight] of Object.entries(cfg.queue.shares)) {
		const top = gitTop(expandHome(key));
		const repo = top ? realish(top.repo) : "";
		if (!repo || weights.has(repo)) return [`warning: queue.shares: ${key} ${repo ? "names a repository twice" : "is not a git checkout"}; no recommendation`];
		weights.set(repo, weight);
		total += weight;
	}
	if (!weights.size) return [];
	const from = now - cfg.ledger.default_hours * 3600;
	let listed: Run[] = [];
	try {
		listed = runs.listRuns(from, { subOnly: true });
	} catch {} // unreadable history reads as no history: usage unknown
	const calls = new Map<string, number>();
	let used = 0, other = 0, noPlan = 0;
	for (const run of listed) {
		if ((run.startedAt ?? run.lastWriteAt) < from) continue;
		// Without a launch record: the first plan path in the brief that is not on a `Priority skip:`
		// line. The brief is a JSON dump, so a line ends at a literal \n.
		const brief = (run.messages[0]?.text ?? "").replace(/priority skip:.*?(?:\\n|$)/gi, "");
		const repo = repoOf(run.plan || (/\/[^\s"'`\\]*\/docs\/plans\/[^\s"'`\\]+\.md/.exec(brief)?.[0] ?? ""));
		if (weights.has(repo)) {
			calls.set(repo, (calls.get(repo) ?? 0) + run.calls);
			used += run.calls;
		} else if (repo) other += run.calls;
		else noPlan += run.calls;
	}
	if (!used) return ["Shares: usage unknown, index order applies"];
	const gaps = new Map<string, number>();
	const parts: string[] = [];
	for (const [repo, weight] of weights) {
		const share = (calls.get(repo) ?? 0) / used;
		gaps.set(repo, weight / total - share);
		parts.push(`${path.basename(repo)} ${Math.round(share * 100)}% of ${Math.round((weight / total) * 100)}%`);
	}
	const lines = [`Shares (${cfg.ledger.default_hours}h calls): ${parts.join(", ")}; other repositories ${other}, no plan ${noPlan}`];

	const live = listed.filter(r => (r.status === "running" || r.status === "waiting") && now - r.lastWriteAt < cfg.ledger.idle_not_live_min * 60);
	const staffed = staffedPlans(readStaffing(cfg.paths), live.map(r => r.id));
	const firstReady = new Map<string, Plan>();
	let pick = "";
	for (const p of readyPlans(plans, queueDependencies(plans), staffed, now, cfg)) {
		const repo = repoOf(p.file);
		if (!gaps.has(repo) || firstReady.has(repo)) continue;
		if (routeTeam(p.file, cfg, p.text, defaultRunner) || heldByOther(claims.holder(p.file), mainId())) continue;
		firstReady.set(repo, p);
		// Plans come in index order, so a tie keeps the better-ranked one.
		if (!pick || gaps.get(repo)! > gaps.get(pick)! + 1e-9) pick = repo;
	}
	if (!pick) return lines;
	const plan = firstReady.get(pick)!;
	lines.push(`Next by share: ${plan.file} (#${plans.indexOf(plan) + 1}, ${path.basename(pick)})`);
	for (const [repo, gap] of gaps) if (!firstReady.has(repo) && gap > gaps.get(pick)! + 1e-9) lines.push(`borrowed: ${path.basename(repo)} has no ready plan`);
	const needs = priorityProblem(plans, [plan.file], staffed, "", [], now, cfg)?.problem;
	if (needs) lines.push(`needs: ${needs}`);
	return lines;
}

// One index (20261024_1400_one_index): the main index lists plan files directly, so there are no
// repo INDEX.md files to git-check and no work_roots scan; the queue problems carry the
// worktree-placement and one-plan-one-worktree rules instead.
export function queueCheck(args: string[], cfg: Config, runs: RunSource): number {
	if (args.includes("--priority-ids")) {
		for (const p of activePlans(cfg.paths)) if (p.priorityId && !p.waiting && p.status === "open") console.log(p.priorityId);
		return 0;
	}
	// P4 (20261027_1305): one GET /view per team, read once for the holder and the team lines.
	const views = teamViews(cfg);
	const claims = summaryHolder(cfg, {}, views);
	const plans = activePlans(cfg.paths);
	const holds = recheckHolds(cfg, plans);
	console.log(queueSummary(cfg.paths, cfg.review.agents, claims, Infinity));
	for (const line of shareLines(cfg, plans, claims, runs, nowSec())) console.log(line);
	for (const line of teamSummaryLines(cfg, views, Infinity)) console.log(line);
	for (const line of staleHoldLines(holds, plans)) console.log(line);
	// main-start prints the sweep itself and passes this so the child bin does not print it twice.
	let fail = queueProblems(cfg.paths, cfg.review.agents).length > 0;
	// P4d (plan 20261028_1600): a review spawn needs a review.agents entry that Main may spawn.
	const review = reviewAgentsProblem(cfg, allowedAgents(cfg.paths.subagents));
	if (review.problem) {
		console.log(`review gate: ${review.problem}`);
		fail = true;
	}
	for (const w of review.warnings) console.log(`warning: ${w}`);
	// P4 (plan 20261027_0915): a hold dated DONE_CLAIM_SINCE or later without its own check warns; the exit code stays.
	for (const w of holdWarnings(plans)) console.log(`warning: ${w}`);
	if (!args.includes("--no-mr-sweep")) {
		try {
			const sweep = mrSweep({ paths: cfg.paths });
			for (const line of sweep.lines) console.log(line);
			if (sweep.fail) fail = true;
		} catch {
			console.log("mr-sweep: skipped (forge unreachable)");
		}
	}
	return fail ? 1 : 0;
}
