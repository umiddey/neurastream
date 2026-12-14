// Plan edit verification: subagent Progress-only / planner-body / Findings / review rules, and Main read-evidence checks.

import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { PlanEditEvent } from "../adapter.ts";
import { currentPlanner } from "../autonomy.ts";
import { heldByOther } from "../claims.ts";
import { nowSec, strftime } from "../clock.ts";
import type { Config } from "../config.ts";
import { MAIN_ONLY_LINE } from "../plan-approval.ts";
import * as q from "../queue/lib.ts";
import { claimStoreFor } from "../team-client.ts";
import {
	MAX_TERMS,
	NONE_TERMS_MIN,
	SLOW_RETRY,
	citeRoots,
	citedQuotes,
	freshGraph,
	hasBareChecked,
	isMapOrNoneLine,
	mapLine,
	normRel,
	optionTermProblems,
	parseMapLine,
	parseNoneLine,
	planTerms,
	queryBudget,
	readConfined,
	realGraphify,
	searchTerms,
	versionProblem,
	type CitedQuote,
	type QueryBudget,
	type ReuseGraph,
} from "../reuse-map.ts";
import { plannerBody, spawnNames } from "./planner.ts";
import { codeReviewProblem, recordReviews, REVIEW_LINE, REVIEW_LOOKALIKE } from "./review.ts";
import {
	ALLOW,
	findingsValue,
	helperPlan,
	heldProblem,
	log,
	MAIN_PLAN_FILE,
	mainId,
	newlyTicked,
	ownNewEntries,
	readMainReads,
	readStaffingEntries,
	restoreKeepingForeign,
	type PlanEditDecision,
} from "./state.ts";

const GREP_LINE = /^([^\s:]+):\d+:/gm;

/**
 * The pre-draft warning (I-20261025-208): when Main reads a plan file (the read tool, or a result
 * whose first `path:line:` hit is the plan), the tool result gains one note naming the plan's
 * listed files that would fail the read check right now — before Main drafts an edit the guard
 * would refuse and throw away. Silence when every listed file is fresh in some checkout.
 */
export function planReadNote(tool: string, input: Record<string, unknown>, cwd: string, text: string, cfg: Config): string | undefined {
	let planPath = "";
	if (tool === "read" && typeof input.path === "string") planPath = path.resolve(cwd, q.expandHome(input.path));
	else {
		const first = [...text.matchAll(GREP_LINE)][0];
		if (first) {
			const base = typeof input.cwd === "string" ? path.resolve(cwd, q.expandHome(input.cwd)) : cwd;
			planPath = path.resolve(q.shellCwd(String(input.command ?? input.code ?? ""), base), first[1] ?? "");
		}
	}
	if (!planPath || !MAIN_PLAN_FILE.test(planPath)) return undefined;
	let plan: string;
	try {
		plan = readFileSync(planPath, "utf8");
	} catch {
		return undefined;
	}
	const stale = planReadProblems(plan, planPath, cfg)
		.filter(p => p.includes(" was not read by Main within "))
		.map(p => p.slice(0, p.indexOf(" was not read by Main within ")));
	if (!stale.length) return undefined;
	return `plan-guard: before you edit this plan, re-read: ${stale.join(", ")}`;
}

function mainOnlyLines(text: string): string {
	return text.split("\n").filter(l => MAIN_ONLY_LINE.test(l)).join("\n");
}

// P5: a new Progress entry stamped later than the local minute of the clock is a guessed stamp
// (`date '+%F %H:%M'` is the only source); the `~` approximate marker does not exempt it.
function aheadStampProblem(e: PlanEditEvent, cfg: Config): PlanEditDecision | null {
	const now = strftime(nowSec(), "%Y-%m-%d %H:%M");
	for (const b of ownNewEntries(e.before, e.after, e.own)) {
		const m = /^- (\d{4}-\d{2}-\d{2}) ~?(\d{2}:\d{2})/.exec(b);
		const stamp = m ? `${m[1]} ${m[2]}` : "";
		if (!stamp || stamp <= now) continue;
		log(cfg.paths.plan_guard_log, `RESTORE ${e.path} (ahead stamp)`);
		return {
			allow: false,
			reason: `plan-guard: Progress stamp ${stamp} is ahead of the clock (${now}) — run \`date '+%F %H:%M'\` and use its output. The file was restored.`,
			restore: { path: e.path, text: e.before ? restoreKeepingForeign(e.before, e.after, e.own) : null },
		};
	}
	return null;
}

/**
 * plan-edit: after a subagent changed a plan, everything outside "## Progress" and every
 * Main-only line must be unchanged, and every Progress entry the edit adds must carry a
 * "Findings:" line (2026-10-24: a finding buried in a Progress note never became a plan);
 * `restore` hands back the untouched text for the caller to write (the original restored the
 * file itself before reporting).
 */
export function checkPlanEdit(e: PlanEditEvent, cfg: Config, graph: ReuseGraph = realGraphify): PlanEditDecision {
	const ahead = aheadStampProblem(e, cfg);
	if (ahead) return ahead;
	if (e.agent === "main") return checkMainPlan(e, cfg, graph);
	// P1: one staffing.json read binds this sub (helperPlan); the planner and review rules below read its role.
	const bound = helperPlan(e.agentId ?? "", readStaffingEntries(cfg.paths));
	// planner mode P2 (b): the plan bound to this sub by its approved spawn (the `Planner role for`
	// line) is the planner agent's to write — body freedom, but never the Main-only lines, and the
	// header names its agent. Only while delegated: in main mode the spawn gate refused the
	// Planner-role brief, and the plain Progress-only rule holds.
	let stamped: Pick<PlanEditDecision, "rewrite" | "note"> | undefined;
	if (currentPlanner(cfg) === "delegated" && bound?.role === "planner" && bound.plans[0] === e.path) {
		if (mainOnlyLines(e.after) !== mainOnlyLines(e.before)) {
			log(cfg.paths.plan_guard_log, `RESTORE ${e.path} (planner wrote a Main-only line)`);
			return {
				allow: false,
				reason: `plan-guard: the Main-only lines ("Status:", "WAITING on owner:", "Waits on:", "Cancelled by owner:", "False positive:") of ${e.path} are never a planner agent's. The file was restored.`,
				restore: { path: e.path, text: e.before ? restoreKeepingForeign(e.before, e.after, e.own) : null },
			};
		}
		const name = e.agentId ?? "";
		// The header records the agent the owner picked, not the spawn instance: a `glm-3` spawn
		// satisfies `Planner: glm`, and the spawn form still works for plans written before this.
		const names = new Set(spawnNames(name));
		const head = e.after.split(/^## /m)[0] ?? "";
		if (!head.split("\n").some((l) => l.trim().startsWith("Planner: ") && names.has(l.trim().slice("Planner: ".length).trim()))) {
			// The header is a record, not a test of the planner: stamp it instead of throwing the edit away.
			const lines = head.split("\n");
			const at = lines.findIndex((l) => l.trim().startsWith("Planner: "));
			if (at >= 0) lines[at] = `Planner: ${name}`;
			else lines.splice(1, 0, `Planner: ${name}`);
			const text = lines.join("\n") + e.after.slice(head.length);
			log(cfg.paths.plan_guard_log, `STAMP ${e.path} (Planner: ${name})`);
			stamped = { rewrite: { path: e.path, text }, note: `plan-guard: set "Planner: ${name}" in ${e.path}` };
		}
		// Reuse map (plan 20261122_1828_reuse_map P2): the planner's plan body carries the map
		// line or none line too — the same write-time check Main's plan text faces. Judged only when
		// this edit changed the Reuse section: a stale citation in an untouched section is not this edit's.
		const [reuseBefore, reuseAfter] = [e.before, e.after].map((t) => t.split(/^(?=## )/m).find((s) => /^## Reuse\b/.test(s)) ?? "");
		const reuse = reuseBefore !== reuseAfter ? reuseMapWriteProblems(e.after, e.path, cfg, graph) : [];
		if (reuse.length) {
			log(cfg.paths.plan_guard_log, `RESTORE ${e.path} (reuse map)`);
			return {
				allow: false,
				reason: `plan-guard: ${e.path} fails the reuse map gate:\n- ${reuse.join("\n- ")}\nThe file was restored.`,
				restore: { path: e.path, text: e.before ? restoreKeepingForeign(e.before, e.after, e.own) : null },
			};
		}
	} else if (q.outsideProgress(e.after) !== q.outsideProgress(e.before) || mainOnlyLines(e.after) !== mainOnlyLines(e.before)) {
		log(cfg.paths.plan_guard_log, `RESTORE ${e.path}`);
		return {
			allow: false,
			reason: `plan-guard: you changed ${e.path} outside your progress entries (only "## Progress" entries are yours; the "Status:", "WAITING on owner:", "Waits on:", "Cancelled by owner:" and "False positive:" lines are Main's, it marks a plan complete after reviewing your work). The file was restored.`,
			restore: { path: e.path, text: restoreKeepingForeign(e.before, e.after, e.own) },
		};
	}
	const missing = ownNewEntries(e.before, e.after, e.own).filter(b => !findingsValue(b));
	if (missing.length) {
		log(cfg.paths.plan_guard_log, `RESTORE ${e.path} (no Findings line)`);
		return {
			allow: false,
			reason: `plan-guard: ${missing.length === 1 ? "your new entry in" : `${missing.length} of your new entries in`} ${e.path} ${missing.length === 1 ? "has" : "have"} no "Findings:" line. End every new "## Progress" entry with "Findings: none", or "Findings: <one item per finding (bug, workaround, improvement — any repo), each with file:line evidence>", items separated by ";". The file was restored.`,
			restore: { path: e.path, text: restoreKeepingForeign(e.before, e.after, e.own) },
		};
	}
	const loose = ownNewEntries(e.before, e.after, e.own).filter(b => REVIEW_LOOKALIKE.test(b) && !REVIEW_LINE.test(b));
	if (loose.length) {
		log(cfg.paths.plan_guard_log, `RESTORE ${e.path} (review line)`);
		return {
			allow: false,
			reason: `plan-guard: a PLAN REVIEW or CODE REVIEW line in ${e.path} does not match "- [<date> <time> <name>: ]PLAN REVIEW|CODE REVIEW: PASS|FAIL — …". The file was restored.`,
			restore: { path: e.path, text: restoreKeepingForeign(e.before, e.after, e.own) },
		};
	}
	if (e.agent === "sub" && ownNewEntries(e.before, e.after, e.own).some(b => REVIEW_LINE.test(b)) && !(bound?.role === "review" && bound.plans[0] === e.path)) {
		log(cfg.paths.plan_guard_log, `RESTORE ${e.path} review line from a spawn that is not its named review spawn`);
		return { allow: false, reason: `plan-guard: a PLAN REVIEW or CODE REVIEW line counts only from the named review spawn of ${e.path}; the file was restored.`, restore: { path: e.path, text: restoreKeepingForeign(e.before, e.after, e.own) } };
	}
	recordReviews(e, cfg, bound);
	return stamped ? { ...ALLOW, ...stamped } : ALLOW;
}

// Main's plan text outside "## Progress" must rest on files Main read itself (planReadProblems).
// An empty `before` means the plan file did not exist yet; a refusal then deletes it.
function checkMainPlan(e: PlanEditEvent, cfg: Config, graph: ReuseGraph): PlanEditDecision {
	// planner mode P2 (a): while delegated, Main plans nothing — a new plan file or a rewrite of
	// the text outside "## Progress" is the planner agent's work. Main keeps its Progress entries,
	// the Main-only lines (Status / WAITING on owner / Waits on / Cancelled by owner / False
	// positive) and the index; running the queue stays Main's.
	if (currentPlanner(cfg) === "delegated" && e.path !== cfg.paths.queue_index && plannerBody(e.after) !== plannerBody(e.before)) {
		log(cfg.paths.plan_guard_log, `RESTORE ${e.path} (planner delegated)`);
		return {
			allow: false,
			reason: `plan-guard: planner is delegated — route the ask to the planner agent. ${e.before ? "The file was restored." : "The new file was removed."}`,
			restore: { path: e.path, text: e.before ? restoreKeepingForeign(e.before, e.after, e.own) : null },
		};
	}
	// P3 (plan 20261027_1300): another Main's live claim on this plan refuses the edit, restored
	// like any refused plan edit. No claim — or this Main's own — edits freely. The chooser gets
	// `e.before` (the file on disk already holds the edit, so a team plan stays guarded while an
	// edit removes its header; the record rule covers it too).
	const holder = claimStoreFor(e.path, cfg, e.before).holder(e.path);
	if (holder !== null && "unreachable" in holder) {
		log(cfg.paths.plan_guard_log, `RESTORE ${e.path} (team server ${holder.unreachable} unreachable)`);
		return {
			allow: false,
			reason: `plan-guard: ${heldProblem(e.path, holder)}; the file was restored.`,
			restore: { path: e.path, text: e.before ? restoreKeepingForeign(e.before, e.after, e.own) : null },
		};
	}
	if (holder && heldByOther(holder, mainId())) {
		log(cfg.paths.plan_guard_log, `RESTORE ${e.path} (held by Main ${holder.main})`);
		return {
			allow: false,
			reason: `plan-guard: ${heldProblem(e.path, holder)}; the file was restored.`,
			restore: { path: e.path, text: e.before ? restoreKeepingForeign(e.before, e.after, e.own) : null },
		};
	}
	// A PLAN REVIEW or CODE REVIEW line (P6) is a review spawn's verdict (P4k): Main writes none, so its edit is restored.
	// P1 (plan 20261214_1745): judged on the caller's own entries only — a verdict a concurrent
	// writer added between the snapshot and the judge keeps its author (and its place on disk).
	if (ownNewEntries(e.before, e.after, e.own).some(b => REVIEW_LINE.test(b))) {
		log(cfg.paths.plan_guard_log, `RESTORE ${e.path} (Main wrote a review line)`);
		return {
			allow: false,
			reason: `plan-guard: a PLAN REVIEW or CODE REVIEW line is written only by the named review spawn of ${e.path}, never by Main. The file was restored.`,
			restore: { path: e.path, text: e.before ? restoreKeepingForeign(e.before, e.after, e.own) : null },
		};
	}
	// P6 (plan 20261028_1600): with review.code on, ticking a phase needs a named review spawn's CODE REVIEW: PASS behind it — the recorded verdict counts, never Main's own line.
	if (cfg.review.code) {
		const ticks = newlyTicked(e.before, e.after);
		const problem = ticks.length ? codeReviewProblem(e.path, e.after, ticks, cfg.paths) : null;
		if (problem) {
			log(cfg.paths.plan_guard_log, `RESTORE ${e.path} (code review: ${ticks.join(", ")})`);
			return { allow: false, reason: problem, restore: { path: e.path, text: e.before || null } };
		}
	}
	if (q.outsideProgress(e.after) === q.outsideProgress(e.before)) {
		return ALLOW;
	}
	// A cited file Main did read lands in the list instead of the refusal (I-20261025-208): fix the
	// text first, then judge the fixed text like any other edit.
	const fix = autoListReads(e.after, e.path, cfg);
	const fixed = fix ? fix.text : e.after;
	// Refuse only what this edit adds: a problem the plan already had is not Main's doing now.
	// The missing-section problem is always refused: a plan with no read list has no evidence behind its text.
	// Reuse map (plan 20261122_1828_reuse_map P2b): its problems join the same refusal, likewise
	// only the ones this edit adds. Both passes share one query budget (and memoised search results), so a slow
	// check is never filtered as known: SLOW_RETRY always refuses.
	const budget = queryBudget();
	const known = new Set(e.before ? planReadProblems(e.before, e.path, cfg) : []);
	const knownReuse = new Set(e.before ? reuseMapWriteProblems(e.before, e.path, cfg, graph, budget) : []);
	const problems = [
		...planReadProblems(fixed, e.path, cfg).filter((p) => p === NO_SECTION || !known.has(p)),
		...reuseMapWriteProblems(fixed, e.path, cfg, graph, budget).filter((p) => p === SLOW_RETRY || !knownReuse.has(p)),
	];
	if (!problems.length) {
		if (!fix) return ALLOW;
		const list = fix.paths.join(", ");
		log(cfg.paths.plan_guard_log, `AUTO-LIST ${e.path}: ${list}`);
		return {
			allow: true,
			reason: "",
			rewrite: { path: e.path, text: fix.text },
			note: `plan-guard: added ${fix.paths.length} file(s) to "## Code read by Main": ${list}`,
		};
	}
	log(cfg.paths.plan_guard_log, `REFUSE-READ ${e.path}: ${problems.join("; ")}`);
	return {
		allow: false,
		reason: `plan-guard: ${e.path} cites code Main has not read for this plan:\n- ${problems.join("\n- ")}\nRead each file (read or grep it), list it under "## Code read by Main", then edit again. ${e.before ? "The file was restored." : "The new file was removed."}`,
		restore: { path: e.path, text: e.before ? restoreKeepingForeign(e.before, e.after, e.own) : null },
	};
}

/**
 * The write-time half of the reuse map gate (plan 20261122_1828_reuse_map P2b): the plan's
 * map/none line is compared against a fresh `graphify` run, and every quoted citation against
 * the cited file's actual line. Runs only at plan write (checkMainPlan and the delegated planner
 * branch) — never on the parsePlan/queue-check/stop paths, and never inside planReadProblems
 * (planReadNote runs that on every plan read, so a graphify call there would sit on the hot path).
 * Every failure refuses with a one-line fix; a disabled feature never reaches the seam.
 */
export function reuseMapWriteProblems(
	text: string,
	planPath: string,
	cfg: Config,
	graph: ReuseGraph = realGraphify,
	budget: QueryBudget = queryBudget(),
): string[] {
	if (!cfg.reuse_map.enabled) return [];
	const lines = (q.sections(text).get("reuse") ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
	const base = reuseMapBase(text, planPath, cfg, graph, lines, true);
	if (base.problems.length) return base.problems;
	return reuseMapLineProblems(lines, base.repo, cfg, graph, budget, "under ## Reuse", { planPath, text });
}

/**
 * The spawn-time half (plan 20261122_1828_reuse_map P4b): a delegated planner's brief must carry
 * its plan's map or none line, judged by the same re-run/compare as the write gate. It builds
 * nothing (`build: false`): a stale or busy map is refused with the command that fixes it, so a
 * spawn never waits on a 600 s graphify run. The brief carries no `new:` citations yet, so only
 * the line itself is judged. Off: [].
 */
export function reuseMapBriefProblems(
	brief: string,
	planPath: string,
	cfg: Config,
	graph: ReuseGraph = realGraphify,
	budget: QueryBudget = queryBudget(),
): string[] {
	if (!cfg.reuse_map.enabled) return [];
	const lines = brief.split("\n").map((l) => l.trim()).filter(Boolean);
	const base = reuseMapBase(brief, planPath, cfg, graph, lines, false);
	if (base.problems.length) return base.problems;
	return reuseMapLineProblems(lines, base.repo, cfg, graph, budget, "in the brief");
}

/** The prelude both halves share: the plan's repo must be mapped, its terms well formed, graphify at the pin, and the graph fresh (`build` false: stale is refused, never rebuilt). */
function reuseMapBase(
	text: string,
	planPath: string,
	cfg: Config,
	graph: ReuseGraph,
	lines: string[],
	build: boolean,
): { repo: string; problems: string[] } {
	const mapped = cfg.reuse_map.repos.map((r) => path.resolve(q.expandHome(r)));
	const repo = mappedPlanRepo(planPath, text, mapped);
	if (!mapped.includes(repo))
		return { repo, problems: [`reuse map: ${repo} is not mapped — run \`neurastream reuse on ${repo}\` first`] };
	// A dashed term is refused before the seam runs: graphify would read it as an option.
	const options = optionTermProblems(planTerms(lines));
	if (options.length) return { repo, problems: options };
	const vp = versionProblem(graph);
	if (vp) return { repo, problems: [`reuse map: ${vp}`] };
	return { repo, problems: freshGraph(repo, cfg.reuse_map.exclude, graph, { build }).map((p) => `reuse map: ${p}`) };
}

/** The map/none line half both checks share: the line is re-run against the fresh graph (a none line must not hit; a map line's files and cite: N must match). With `body`, the plan's own `new:` citations are judged too (each quoted, N matched files cited); the brief check passes none and stops at the line. */
function reuseMapLineProblems(
	lines: string[],
	repo: string,
	cfg: Config,
	graph: ReuseGraph,
	budget: QueryBudget,
	where: string,
	body?: { planPath: string; text: string },
): string[] {
	const map = lines.map(parseMapLine).find((m) => m !== null) ?? null;
	const none = lines.map(parseNoneLine).find((n) => n !== null) ?? null;
	if (!map && !none) return [`reuse map: no map line ${where} — run \`neurastream reuse map <plan> "<term>"...\` and paste its - map: line`];
	if (map && none) return [`reuse map: either a - map: line or a none-to-reuse line ${where}, not both`];
	if (none) {
		if (none.terms.length < NONE_TERMS_MIN)
			return [`reuse map: the none line searches ${none.terms.length} terms (search at least ${NONE_TERMS_MIN} distinct terms)`];
		if (none.terms.length > MAX_TERMS) return [`reuse map: ${none.terms.length} terms on the none line (at most ${MAX_TERMS})`];
		const res = searchTerms(graph, repo, none.terms, undefined, budget);
		if (res.some((r) => r.status === "slow")) return [SLOW_RETRY];
		const bad = res.filter((r) => r.problem);
		if (bad.length) return bad.map((r) => `reuse map: ${r.problem}`);
		const hits = none.terms.map((t, i) => ({ term: t, r: res[i]! })).filter((x) => x.r.status === "hit");
		const quote = body ? quoteProblems(lines, body.planPath, body.text, cfg) : null;
		if (hits.length) {
			const found = hits.map((x) => `"${x.term}" finds ${x.r.files.join(", ")}`).join("; ");
			return [...(quote ? [quote] : []), `reuse map: not none to reuse — ${found}; cite it under ## Reuse instead`];
		}
		return quote ? [quote] : [];
	}
	// A map line: re-run its terms; the fresh files and cite: N must match what the line wrote.
	// (Unreachable when map is null — both-null and none-only already returned — but it narrows.)
	if (!map) return [];
	if (map.terms.length > MAX_TERMS) return [`reuse map: ${map.terms.length} terms on the map line (at most ${MAX_TERMS})`];
	const res = searchTerms(graph, repo, map.terms, undefined, budget);
	if (res.some((r) => r.status === "slow")) return [SLOW_RETRY];
	const bad = res.filter((r) => r.problem);
	if (bad.length) return bad.map((r) => `reuse map: ${r.problem}`);
	const files = [...new Set(res.flatMap((r) => r.files))];
	const wantCite = Math.min(cfg.reuse_map.min_cited, files.length);
	if (map.cite !== wantCite || [...map.files].map(normRel).toSorted().join("\n") !== [...files].map(normRel).toSorted().join("\n"))
		return [`reuse map: the map moved — replace the map line ${where} with: ${mapLine(map.terms, files, cfg.reuse_map.min_cited)}`];
	if (!body) return [];
	const quote = quoteProblems(lines, body.planPath, body.text, cfg);
	if (quote) return [quote];
	const cited = new Set<string>();
	const matched = new Set(files.map(normRel));
	for (const line of lines) {
		if (isMapOrNoneLine(line) || !line.includes("new:")) continue;
		for (const c of citedQuotes(line)) if (matched.has(normRel(c.file))) cited.add(normRel(c.file));
	}
	if (cited.size < wantCite)
		return [`reuse map: ${cited.size} of ${wantCite} matched files cited — cite ${wantCite} of ${files.join(", ")} with quoted lines`];
	return [];
}

/** Every `new:` citation carries a quote equal to the cited file's line; the file is read only through readConfined. */
function quoteProblems(lines: string[], planPath: string, text: string, cfg: Config): string | null {
	const scope = {
		roots: citeRoots(path.dirname(planPath), cfg.reuse_map.repos.map((r) => q.expandHome(r))),
		repo: planRoots(planPath, text).at(-1) ?? "",
	};
	for (const line of lines) {
		if (isMapOrNoneLine(line) || !line.includes("new:")) continue;
		if (hasBareChecked(line))
			return `reuse map: citation without a quoted line ("checked: <path>:<n> \\"the file's text at that line\\""): ${line.slice(0, 80)}`;
		for (const c of citedQuotes(line)) {
			const problem = quoteMismatch(c, planPath, text, scope);
			if (problem) return problem;
		}
	}
	return null;
}

function quoteMismatch(c: CitedQuote, planPath: string, text: string, scope: { roots: string[]; repo: string }): string | null {
	const abs = planFile(c.file, planPath, text);
	if (!existsSync(abs)) return `reuse map: cited file ${c.file} does not exist — rerun \`neurastream reuse map\` and re-cite`;
	const body = readConfined(abs, scope.roots);
	if (body === null) return `reuse map: cited file ${c.file} is outside ${scope.repo} or not committed — cite a committed path inside the plan's repo`;
	const actual = (body.split("\n")[c.n - 1] ?? "").trim();
	if (!actual) return `reuse map: ${c.file} has no line ${c.n} — rerun \`neurastream reuse map\` and re-cite`;
	if (actual !== c.quote) return `reuse map: ${c.file}:${c.n} is not "${c.quote.slice(0, 60)}" — quote that line exactly as the file has it`;
	return null;
}

const READ_SECTION = /^## Code read by Main[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m;
const LISTED_PATH = /`([^`\s]+)`/g;
const CITED_PATH = /((?:~\/|\/|\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z0-9]+):\d+/g;

const NO_SECTION = `no "## Code read by Main" section lists a file (list each file you read for this plan as a backticked path)`;

/** Read evidence behind a plan edit: section present, each listed path read within the window, no unlisted cited path. */
function planReadProblems(text: string, planPath: string, cfg: Config): string[] {
	const listed = [...(READ_SECTION.exec(text)?.[1] ?? "").matchAll(LISTED_PATH)].map(m => (m[1] ?? "").replace(/:[\d,+\- ]+$/, ""));
	if (!listed.length) return [NO_SECTION];
	const reads = readMainReads(cfg.paths);
	const maxMs = cfg.guards.plan_read_max_hours * 3_600_000;
	const problems: string[] = [];
	const named = new Set<string>();
	for (const p of listed) {
		const abs = planFile(p, planPath, text);
		named.add(abs);
		if (!isFile(abs)) problems.push(`${p} does not exist`);
		else if (!readWithin(abs, planPath, text, reads, maxMs)) problems.push(`${p} was not read by Main within ${cfg.guards.plan_read_max_hours} h`);
	}
	for (const [, cited = ""] of q.outsideProgress(text).matchAll(CITED_PATH)) {
		const abs = planFile(cited, planPath, text);
		if (abs.includes("/docs/plans/") || namedOrTwin(named, abs, planPath, text) || !isFile(abs)) continue;
		problems.push(`${cited} is cited but not listed under "## Code read by Main"`);
	}
	return problems;
}

/** A plan-cited path: absolute, else under the plan's Worktree (when set) or its repo root. */
export function planFile(p: string, planPath: string, text: string): string {
	const home = q.expandHome(p);
	if (path.isAbsolute(home)) return home;
	const roots = planRoots(planPath, text);
	const root = roots.find(r => isFile(path.join(r, home))) ?? roots[roots.length - 1]!;
	return path.join(root, home);
}

/** The roots a plan-relative path resolves against: the plan's Worktree (when set), then its repo (the text before /docs/plans/, so a docs/plans/<subdir>/ plan still resolves repo-relative paths against <repo>). Exported for `neurastream reuse map`, which resolves the plan's repo exactly like the write gate. */
export function planRoots(planPath: string, text: string): string[] {
	const wt = /^Worktree:\s*(\S+)/m.exec(text)?.[1];
	const cut = planPath.indexOf("/docs/plans/");
	const repo = cut >= 0 ? planPath.slice(0, cut) : path.dirname(path.dirname(path.dirname(planPath)));
	return wt && wt !== "-" ? [wt, repo] : [repo];
}

/** The repo a plan's writes and `reuse map` resolve to: its last planRoots root, except that a linked worktree of a mapped repo resolves to that repo. Exported so `reuse map` and the write gate agree. */
export function mappedPlanRepo(planPath: string, text: string, mapped: string[]): string {
	const root = planRoots(planPath, text).at(-1)!;
	const g = q.gitTop(root);
	if (!g || g.top === g.repo) return path.resolve(root);
	return mappedWorktreeOf(g.top, mapped) ?? g.top;
}

/** The mapped repo a linked worktree at `top` belongs to, or null. Its `.git` pointer must name <R>/.git/worktrees/<name>, and that dir must point back at <R>/.git (commondir) and at top/.git (gitdir), so a forged or stale pointer stays the worktree itself. */
function mappedWorktreeOf(top: string, mapped: string[]): string | null {
	let gd: string;
	try {
		gd = path.resolve(top, (/^gitdir:\s*(.+)$/m.exec(readFileSync(path.join(top, ".git"), "utf8"))?.[1] ?? "").trim());
	} catch {
		return null;
	}
	const m = /^(.*)\/\.git\/worktrees\/[^/]+$/.exec(gd);
	if (!m) return null;
	const repo = m[1]!;
	const pointer = (file: string): string | null => {
		try {
			return q.realish(path.resolve(gd, readFileSync(path.join(gd, file), "utf8").trim()));
		} catch {
			return null;
		}
	};
	if (!statSync(path.join(repo, ".git"), { throwIfNoEntry: false })?.isDirectory()) return null;
	if (pointer("commondir") !== q.realish(path.join(repo, ".git")) || pointer("gitdir") !== q.realish(path.join(top, ".git"))) return null;
	const real = q.realish(repo);
	return mapped.find((r) => q.realish(r) === real) ?? null;
}

/** The same repo-relative file under the plan's other root (Worktree ↔ main checkout), or null when `abs` sits under neither. */
function twinFile(abs: string, planPath: string, text: string): string | null {
	const roots = planRoots(planPath, text);
	for (const root of roots) {
		const prefixed = root.endsWith("/") ? root : `${root}/`;
		if (!abs.startsWith(prefixed)) continue;
		for (const other of roots) {
			if (other === root) continue;
			return `${other.endsWith("/") ? other : `${other}/`}${abs.slice(prefixed.length)}`;
		}
	}
	return null;
}

/** Main read this file within the window — at the resolved path or at its twin under the plan's other root (I-20261025-208 evidence: the same file read in the main checkout must cover its Worktree copy). */
function readWithin(abs: string, planPath: string, text: string, reads: Record<string, string>, maxMs: number): boolean {
	const cutoff = Date.now() - maxMs;
	const fresh = (f: string) => Date.parse(reads[f] ?? "") >= cutoff;
	if (fresh(abs)) return true;
	const twin = twinFile(abs, planPath, text);
	return twin !== null && fresh(twin);
}

/** The resolved path, or its twin under the plan's other root, is already in the set (cited-vs-listed matches files, not spellings). */
function namedOrTwin(named: Set<string>, abs: string, planPath: string, text: string): boolean {
	if (named.has(abs)) return true;
	const twin = twinFile(abs, planPath, text);
	return twin !== null && named.has(twin);
}

/**
 * Cited paths (outside Progress) Main read within the window but the list omits: returns the plan
 * text with one `- \`<path as cited>\`` line appended to "## Code read by Main" (the section is
 * created before "## Progress" when missing), or null when nothing qualifies. Never-read citations
 * stay out: they are refused like today.
 */
function autoListReads(text: string, planPath: string, cfg: Config): { text: string; paths: string[] } | null {
	const reads = readMainReads(cfg.paths);
	const maxMs = cfg.guards.plan_read_max_hours * 3_600_000;
	const covered = new Set<string>();
	for (const p of [...(READ_SECTION.exec(text)?.[1] ?? "").matchAll(LISTED_PATH)].map(m => (m[1] ?? "").replace(/:[\d,+\- ]+$/, "")))
		covered.add(planFile(p, planPath, text));
	const added: string[] = [];
	const seen = new Set<string>();
	for (const [, cited = ""] of q.outsideProgress(text).matchAll(CITED_PATH)) {
		const abs = planFile(cited, planPath, text);
		if (abs.includes("/docs/plans/") || seen.has(cited) || !isFile(abs)) continue;
		if (namedOrTwin(covered, abs, planPath, text)) continue;
		if (!readWithin(abs, planPath, text, reads, maxMs)) continue;
		seen.add(cited);
		covered.add(abs);
		added.push(cited);
	}
	if (!added.length) return null;
	const lines = added.map(p => `- \`${p}\``);
	const m = READ_SECTION.exec(text);
	let out: string;
	if (m && m[1] !== undefined) {
		// Append after the section's last entry, ahead of the blank lines before the next heading.
		const bodyStart = m.index + m[0].length - m[1].length;
		const at = bodyStart + m[1].replace(/\s+$/, "").length;
		out = `${text.slice(0, at)}\n${lines.join("\n")}${text.slice(at)}`;
	} else {
		// No section yet: create it right before "## Progress" (or at the end when that is missing too).
		const at = text.search(/^## Progress\b/m);
		const block = `## Code read by Main\n${lines.join("\n")}\n\n`;
		out = at === -1 ? `${text}${block}` : `${text.slice(0, at)}${block}${text.slice(at)}`;
	}
	return { text: out, paths: added };
}

function isFile(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch {
		return false;
	}
}
