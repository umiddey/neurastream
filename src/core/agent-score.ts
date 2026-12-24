import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Config } from "./config.ts";
import { MultiRunSource, type Run, type RunSource, type TraceSource } from "./adapter.ts";
import { nowSec, strftime } from "./clock.ts";
import { canonicalPlan, matchRunEvidence } from "./episodes.ts";
import { exitText, helpDoc, printText } from "./help.ts";
import { formatG, pyFixed, pyPercent0 } from "./pyfmt.ts";
import { PyFloat, pyDumps } from "./pyjson.ts";
import { gitRaw } from "./proc.ts";
import { flippedEpisodes } from "./labels.ts";
import { hardestPhase, parsePlan, phaseLineDifficulty, planRepo, type WorkDifficulty } from "./queue/lib.ts";
import { auditRoleReport, plannerRolePlan, readPlannerSpawns, spawnNames } from "./guards/planner.ts";
import { REVIEW_LINE } from "./guards/review.ts";
import { archivedPlans } from "./queue-finished.ts";
import { closeTime } from "./results.ts";
import { efficiencyRules, runEfficiency } from "./trace-efficiency.ts";
import type { ArmRow } from "./compare.ts";
import { armWon, isTaskCategory, readRunRows, TASK_CATEGORIES, unselectedArms, type CompareArm } from "./oc-run.ts";

function opt(args: string[], name: string): string | undefined {
	const i = args.indexOf(name);
	if (i < 0) return undefined;
	if (i + 1 >= args.length) return exitText(`${name} needs a value`) as unknown as undefined;
	return args[i + 1];
}

function needOpt(args: string[], name: string): string {
	const i = args.indexOf(name);
	if (i < 0 || i + 1 >= args.length) {
		exitText(`${name} needs a value`);
		throw new Error("stop");
	}
	return args[i + 1]!;
}

import { agentProvider, agentRole, agentsForWork, outUntil, pinModel, providerOfModel } from "./provider-state.ts";

function eventsPath(cfg: Config): string {
	return join(cfg.paths.score_state, "events.jsonl");
}

export function readEvents(cfg: Config): Record<string, unknown>[] {
	const path = eventsPath(cfg);
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(l => l.trim())
		.map(l => JSON.parse(l) as Record<string, unknown>);
}

function record(ev: Record<string, unknown>, cfg: Config): void {
	ev.ts = new PyFloat(nowSec());
	const path = eventsPath(cfg);
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${pyDumps(ev)}\n`);
	printText(`recorded: ${pyDumps(ev)}`);
}

/** Append a penalty event silently: detector folds record these; the score CLI prints its own. */
export function recordPenalty(cfg: Config, p: { agent: string; kind: string; plan: string; note: string }): void {
	const ev: Record<string, unknown> = { type: "penalty", agent: p.agent, kind: p.kind, plan: p.plan, note: p.note, ts: new PyFloat(nowSec()) };
	mkdirSync(dirname(eventsPath(cfg)), { recursive: true });
	appendFileSync(eventsPath(cfg), `${pyDumps(ev)}\n`);
}

/**
 * Waste counters over one agent's trace, shaped for a score event. Undefined when the agent has
 * no trace or made no tool calls: the event then carries no waste keys at all (byte parity with
 * events written before this existed; a text-only session must not grow keys).
 */
function wasteOf(traces: TraceSource | undefined, cfg: Config, agent: string): { calls: number; wasted: number; waste_pct: number } | undefined {
	if (!traces) return undefined;
	const eff = runEfficiency(traces.events(agent), efficiencyRules(cfg));
	if (eff.calls === 0) return undefined;
	return { calls: eff.calls, wasted: eff.wasted, waste_pct: eff.wastePct };
}

function expandCommits(repo: string, spec: string): string[] {
	const out: string[] = [];
	for (const raw of spec.split(",")) {
		const part = raw.trim();
		if (!part) continue;
		if (part.includes("..")) {
			const r = gitRaw(repo, ["rev-list", "--no-merges", part]);
			if (r.code) {
				exitText(`bad range ${part}: ${r.stderr.trim()}`);
				throw new Error("stop");
			}
			out.push(...r.stdout.split(/\s+/).filter(Boolean));
		} else {
			const r = gitRaw(repo, ["rev-parse", "--verify", `${part}^{commit}`]);
			if (r.code) {
				exitText(`unknown commit ${part}`);
				throw new Error("stop");
			}
			out.push(r.stdout.trim());
		}
	}
	if (out.length === 0) {
		exitText("no commits given");
		throw new Error("stop");
	}
	return out;
}

function phaseDifficulty(plan: string, phase: string): number | null {
	if (!existsSync(plan)) {
		exitText(`plan not found: ${plan}`);
		throw new Error("stop");
	}
	const difficulty = phaseLineDifficulty(readFileSync(plan, "utf8"), phase);
	if (difficulty !== undefined) return difficulty;
	exitText(`phase ${phase} not found in ${plan}`);
	throw new Error("stop");
}

/** Difficulty for `gate --plan <file> --phase P2[,P3]`; unknown with the reason when either is missing. */
function gateDifficulty(plan: string | undefined, phase: string | undefined): WorkDifficulty {
	if (plan === undefined || phase === undefined) return { difficulty: null, why: "give --plan and --phase" };
	if (!existsSync(plan)) return { difficulty: null, why: `plan not found: ${plan}` };
	const text = readFileSync(plan, "utf8");
	return hardestPhase(phase.split(",").map(p => ({ text, phase: p.trim() })));
}

/** True when the plan's phase line exists and is ticked `- [x]`/`- [X]` (ticking = reviewed by Main). */
function phaseTicked(plan: string, phase: string): boolean {
	if (!existsSync(plan)) {
		exitText(`plan not found: ${plan}`);
		throw new Error("stop");
	}
	const re = new RegExp(`^- \\[[ xX]\\] ${phase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
	for (const line of readFileSync(plan, "utf8").split("\n")) {
		if (re.test(line)) return /^- \[[xX]\]/.test(line);
	}
	return false;
}

/**
 * Body of the first heading whose text starts with `section` and ends at end-of-line, space or `(`,
 * so `## CP` matches `## CP (P5, ...)` but not `## CPX`. The body runs to the next heading of the
 * same or higher level. Null when no heading matches.
 */
function sectionBody(text: string, section: string): string | null {
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (!/^#{1,6} /.test(line)) continue;
		if (!(line === section || line.startsWith(`${section} `) || line.startsWith(`${section}(`))) continue;
		const level = (line.match(/^#+/) ?? ["#"])[0]!.length;
		const body: string[] = [];
		for (let j = i + 1; j < lines.length; j++) {
			const next = lines[j]!;
			const m = next.match(/^#+(?= )/);
			if (m && m[0].length <= level) break;
			body.push(next);
		}
		return body.join("\n");
	}
	return null;
}

/** Labels from the heavy-run log's `END   <agent> | <label> | exit <n>` lines (START lines never match). */
function heavyEndLabels(log: string, agent: string): string[] {
	if (!existsSync(log)) return [];
	const re = new RegExp(`END\\s+${agent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\| (.*) \\| exit \\d+$`);
	const out: string[] = [];
	for (const line of readFileSync(log, "utf8").split("\n")) {
		const m = line.match(re);
		if (m) out.push(m[1]!);
	}
	return out;
}

function weightFor(args: string[], plan: string, phase: string, cfg: Config, fallback: number | null): { w: number; src: string } {
	if (args.includes("--weight")) return { w: Number(needOpt(args, "--weight")), src: "flag" };
	const d = phaseDifficulty(plan, phase);
	if (d !== null) return { w: d, src: "plan" };
	if (fallback !== null) return { w: fallback, src: "default" };
	exitText(`${phase} in ${plan} has no \`difficulty: N\`; pass --weight N (1 mechanical, 2 rules, 3 new spec, 4 root-cause, 5 product fix, 8 engine)`);
	throw new Error("stop");
}

export interface Row {
	model: string;
	runs: number;
	done: number;
	running: number;
	cost: number;
	steer: number;
	hours: number;
	pts: number;
	acc: number;
	first: number;
	pen: number;
	diag: number;
	val: number;
	/** Summed over score events that carry them (0 = no event does). */
	calls: number;
	wasted: number;
	net: number;
	total: number;
	ppd: number | null;
	pph: number | null;
	surv: number | null;
	fp: number | null;
}

function blankRow(model: string): Row {
	return {
		model, runs: 0, done: 0, running: 0, cost: 0, steer: 0, hours: 0, pts: 0, acc: 0, first: 0, pen: 0, diag: 0, val: 0, calls: 0, wasted: 0,
		net: 0, total: 0, ppd: null, pph: null, surv: null, fp: null,
	};
}
function ocRuns(cfg: Config, cut: number): { agent: string; model: string; launchStart?: number; plan?: string; phase?: string; role?: string; category?: string; cost: number; hours: number; survived: boolean; running: boolean; end: string; failedOver: boolean }[] {
	const path = join(cfg.paths.score_state, "oc-runs.jsonl");
	if (!existsSync(path)) return [];
	const out = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		const r = JSON.parse(line) as Record<string, unknown>;
		if (r.compare && !armWon(r.compare as CompareArm)) continue;
		const end = typeof r.end === "number" ? r.end : undefined;
		const start = Number(r.start);
		if ((end ?? start) < cut) continue;
		const running = !("end" in r);
		out.push({
			agent: String(r.agent),
			model: String(r.model),
			...(typeof r.launchStart === "number" ? { launchStart: r.launchStart } : {}),
			...(typeof r.plan === "string" && r.plan ? { plan: canonicalPlan(r.plan) } : {}),
			...(typeof r.phase === "string" ? { phase: r.phase } : {}),
			...(typeof r.role === "string" ? { role: r.role } : {}),
			...(isTaskCategory(r.category) ? { category: r.category } : {}),
			cost: 0,
			hours: ((end ?? nowSec()) - start) / 3600,
			survived: r.exit === 0 && r.final === true,
			running,
			end: running ? "running" : `exit ${String(r.exit)}`,
			failedOver: r.failedOver === true,
		});
	}
	return out;
}

/** Resolve one compatible attempt; a reused name alone cannot select an outcome's recipient. */
function namedRunEvidence(cfg: Config, source: RunSource, agent: string, rest: string[]): Record<string, unknown> | null {
	if (unselectedArms(cfg).has(agent)) return null;
	const cut = nowSec() - cfg.score.board_days * 86400;
	const oc = ocRuns(cfg, cut).filter(candidate => candidate.agent === agent);
	// A rate-limited attempt whose name failed over to the next agent did no work: never its recipient.
	const failedOver = new Set(oc.filter(row => row.failedOver).map(row => row.launchStart));
	const candidates = new MultiRunSource([source]).listRuns(cut, { subOnly: true })
		.filter(run => run.kind === "sub" && run.id === agent && !failedOver.has(run.launchStart))
		.map(run => ({ id: run.id, launchStart: run.launchStart, plan: run.plan, phase: run.phase, role: run.role, model: run.scoreModel }));
	for (const row of oc) {
		if (row.failedOver) continue;
		if (row.launchStart !== undefined && candidates.some(run => run.launchStart === row.launchStart)) continue;
		candidates.push({ id: row.agent, launchStart: row.launchStart, plan: row.plan, phase: row.phase, role: row.role, model: row.model });
	}
	const start = opt(rest, "--start");
	const match = matchRunEvidence(candidates, {
		agent, plan: opt(rest, "--plan"), phase: opt(rest, "--phase"),
		...(start === undefined ? {} : { launchStart: Number(start) }),
	});
	if (!match) return null;
	return {
		model: match.model, runId: agent,
		...(match.launchStart === undefined ? {} : { launchStart: match.launchStart }),
		...(match.role ? { role: match.role } : {}),
		...(match.plan ? { plan: match.plan } : {}),
		...(match.phase ? { phase: match.phase } : {}),
		...(opt(rest, "--reviewed-commit") ? { reviewedCommit: needOpt(rest, "--reviewed-commit") } : {}),
		...(opt(rest, "--fixes") ? { fixes: needOpt(rest, "--fixes").split(",").map(canonicalPlan) } : {}),
	};
}

// --- planner scoring (plan 20261209_1521): a closed plan earns each named planner one
// `type: "plan"` record in the same events.jsonl, computed only from facts already recorded. ---

function round1(x: number): number {
	return Math.round(x * 10) / 10;
}

/** A plan's identity across its close: `<repo basename>/<file basename>` — identical before and after docs/plans/archive/<YYYYMM>/. */
export function planKeyOf(file: string): string {
	return `${basename(planRepo(file))}/${basename(file)}`;
}

/** The plan's trimmed-out Progress when trimPlanProgress moved it to archive/<stem>-progress.md,
 *  beside the open plan or beside its archive month dir, else "". */
function siblingProgress(file: string): string {
	const stem = `${basename(file, ".md")}-progress.md`;
	for (const p of [join(dirname(file), "archive", stem), join(dirname(file), "..", "archive", stem)]) {
		if (!existsSync(p)) continue;
		try {
			return readFileSync(p, "utf8");
		} catch {
			return "";
		}
	}
	return "";
}

/** Every planner a closed plan names: `Planner:` headers above the first `##`, backticked/quoted
 *  `Planner: <name>` renames in ## Progress (+ its trimmed sibling, never prose like `VerbPlanner: plan`),
 *  and planner-spawns.json keys bound to this plan's basename. Headerless plans are Main's: []. */
export function extractPlanPlanners(file: string, text: string, plannerSpawns: Record<string, string>): string[] {
	const out: string[] = [];
	const push = (name: string | undefined): void => {
		if (name && !out.includes(name)) out.push(name);
	};
	for (const line of text.split("\n")) {
		if (line.startsWith("## ")) break;
		push(/^Planner:\s*`?([A-Za-z0-9_-]+)`?\s*$/.exec(line)?.[1]);
	}
	for (const body of [sectionBody(text, "## Progress") ?? "", siblingProgress(file)]) {
		for (const m of body.matchAll(/`Planner:\s*([A-Za-z0-9_-]+)`/g)) push(m[1]);
		for (const m of body.matchAll(/"Planner:\s*([A-Za-z0-9_-]+)"/g)) push(m[1]);
	}
	for (const [name, plan] of Object.entries(plannerSpawns)) {
		if (basename(plan) === basename(file)) push(name);
	}
	return out;
}

/** Deterministic plan score from recorded facts only: the `## Phases` difficulty sum (a reworked
 *  phase takes 0.5x, a plan/both flip loses flip_weight x d, floor 0), times the PLAN REVIEW
 *  multiplier (1 first-pass, max(0.4, 1 - 0.2 x fails) after FAILs, 0.8 unreviewed, 0.4 FAIL-only). */
export function computePlanScore(
	file: string,
	text: string,
	status: "complete" | "cancelled",
	events: Record<string, unknown>[],
	flips: Map<string, string>,
	flipWeight: number,
): { phasePts: number; reviewMult: number; planPts: number; passes: number; fails: number; reworkPhases: string[]; firstPass: boolean } {
	const plan = basename(file);
	const phaseLines: { id: string; d: number }[] = [];
	for (const line of (sectionBody(text, "## Phases") ?? "").split("\n")) {
		const m = /^- \[[ xX]\] (\S+)/.exec(line);
		if (!m) continue;
		phaseLines.push({ id: m[1]!, d: Number(/difficulty:\s*(\d+)/.exec(line)?.[1] ?? 1) });
	}
	let passes = 0;
	let fails = 0;
	for (const line of [sectionBody(text, "## Progress") ?? "", siblingProgress(file)].join("\n").split("\n")) {
		const review = REVIEW_LINE.exec(line);
		const legacy = review ? null : /^- \d{4}-\d{2}-\d{2}.*\bPLAN REVIEW: (PASS|FAIL)\b/.exec(line);
		const verdict = review ? (review[1] === "PLAN" ? review[2] : null) : legacy?.[1];
		if (verdict === "PASS") passes++;
		if (verdict === "FAIL") fails++;
	}
	let phasePts = 0;
	const reworkPhases: string[] = [];
	if (status === "complete") {
		for (const { id, d } of phaseLines) {
			const matched = events.filter(e => (e.type === "accept" || e.type === "validate") && basename(String(e.plan ?? "")) === plan && e.phase === id);
			const rework = matched.some(e => e.rework === true);
			let credit = rework ? 0.5 * d : d;
			for (const [episode, party] of flips) {
				if (party !== "plan" && party !== "both") continue;
				const parts = episode.split(":");
				const flipPlan = parts[parts.length - 2]!;
				if (parts.length >= 3 && parts[parts.length - 1] === id && (flipPlan === plan || flipPlan === file)) {
					credit -= flipWeight * d;
					break;
				}
			}
			phasePts += Math.max(0, credit);
			if (rework) reworkPhases.push(id);
		}
	}
	const firstPass = passes >= 1 && fails === 0;
	const reviewMult = firstPass ? 1 : passes >= 1 ? Math.max(0.4, 1 - 0.2 * fails) : fails === 0 ? 0.8 : 0.4;
	return { phasePts, reviewMult, planPts: round1(phasePts * reviewMult), passes, fails, reworkPhases, firstPass };
}

/** agent → scoreModel over sub runs in the window (Main transcripts skipped via subOnly); unknown models never enter. */
function runModelMap(source: RunSource, since: number): Map<string, string> {
	const out = new Map<string, string>();
	for (const r of source.listRuns(since, { subOnly: true })) {
		if (r.scoreModel && r.scoreModel !== "unknown" && r.scoreModel !== "?" && !out.has(r.id)) out.set(r.id, r.scoreModel);
	}
	return out;
}

/** agent → model over all oc-runs.jsonl rows; an agent's last row wins. */
function ocModelMap(cfg: Config): Map<string, string> {
	const out = new Map<string, string>();
	for (const r of ocRuns(cfg, 0)) out.set(r.agent, r.model);
	return out;
}

/** Planner name → model with zero guesses: sub runs, oc runs, spawn profile, pin (exact then -<digits>-stripped), else unknown. */
export function resolvePlannerModel(agent: string, cfg: Config, runById: Map<string, string>, ocById: Map<string, string>): string {
	const profile = cfg.spawn.profiles[agent]?.model;
	return runById.get(agent) || ocById.get(agent) || (profile || undefined) || pinModel(cfg, agent) || pinModel(cfg, spawnNames(agent)[1]) || "unknown";
}

const NO_RUN_SOURCE: RunSource = { listRuns: () => [], mainSession: () => null };

/** Score one closed plan's planners and append their `type: "plan"` records. One record per new
 *  (agent, plan_key) — the idempotency key joins them with a NUL; already-scored planners are
 *  skipped; dryRun computes and writes nothing. */
export function scorePlanOnClose(
	file: string,
	text: string,
	status: "complete" | "cancelled",
	cfg: Config,
	opts: { source?: RunSource; ts?: number; dryRun?: boolean; runById?: Map<string, string>; ocById?: Map<string, string>; existing?: Set<string>; events?: Record<string, unknown>[]; flips?: Map<string, string>; plannerSpawns?: Record<string, string> } = {},
): { planners: string[]; added: number; alreadyScored: boolean; unresolved: string[]; records: Record<string, unknown>[] } {
	const planners = extractPlanPlanners(file, text, opts.plannerSpawns ?? readPlannerSpawns(cfg.paths));
	if (planners.length === 0) return { planners, added: 0, alreadyScored: false, unresolved: [], records: [] };
	const events = opts.events ?? readEvents(cfg);
	const flips = opts.flips ?? new Map(flippedEpisodes(cfg.paths.score_state).map(f => [f.episode, f.party]));
	const planKey = planKeyOf(file);
	const existing = opts.existing
		?? new Set(events.filter(e => e.type === "plan").map(e => `${String(e.agent)}\0${String(e.plan_key ?? planKeyOf(String(e.plan ?? "")))}`));
	const runById = opts.runById ?? runModelMap(opts.source ?? NO_RUN_SOURCE, nowSec() - cfg.score.board_days * 86400);
	const ocById = opts.ocById ?? ocModelMap(cfg);
	const { phasePts, reviewMult, planPts, passes, fails, reworkPhases, firstPass } = computePlanScore(file, text, status, events, flips, cfg.labels.flip_weight);
	const weight = round1(planPts / planners.length);
	const records: Record<string, unknown>[] = [];
	const unresolved: string[] = [];
	for (const p of planners) {
		if (existing.has(`${p}\0${planKey}`)) continue;
		const model = resolvePlannerModel(p, cfg, runById, ocById);
		if (model === "unknown") unresolved.push(p);
		records.push({
			type: "plan", agent: p, plan: file, plan_key: planKey, weight, phase_pts: phasePts, review_mult: reviewMult,
			passes, fails, rework_phases: reworkPhases, planners, status, first_pass: firstPass, model,
		});
	}
	if (!opts.dryRun && records.length > 0) {
		mkdirSync(dirname(eventsPath(cfg)), { recursive: true });
		const ts = new PyFloat(opts.ts ?? nowSec());
		for (const r of records) appendFileSync(eventsPath(cfg), `${pyDumps({ ...r, ts })}\n`);
	}
	return { planners, added: records.length, alreadyScored: records.length === 0, unresolved, records };
}

function unnamedRefusal(agent: string): number {
	return exitText(`refused: no run named "${agent}" — use the task name (e.g. NsOneIndex3Glm), not the worker type`);
}

/** One observed attempt on the board (plan 20261213_0302 P3): P2's run ID + launch start pairs
 *  retries and duplicate observations, so every lookup, share and score event below keys on the
 *  attempt, never the bare name. */
interface Attempt {
	key: string;
	id: string;
	launchStart?: number;
	plan?: string;
	phase?: string;
	role?: string;
	category?: string;
	model: string;
	cost: number;
	hours: number;
	survived: boolean;
	running: boolean;
	firstText: string;
}

const attemptKey = (id: string, launchStart?: number): string => (launchStart === undefined ? id : `${id}\u0000${launchStart}`);

/** Main assistant-message $ naming an agent, split evenly over the mentioned names and again
 *  over each name's attempts: every attempt keeps its own share and one message's cost lands
 *  exactly once across the board (the same shares the ledger's text estimates use). */
function steeringShares(runs: Run[], attempts: Attempt[]): Map<string, number> {
	const byName = new Map<string, Attempt[]>();
	for (const a of attempts) byName.set(a.id, [...(byName.get(a.id) ?? []), a]);
	const ordered = [...byName.keys()].toSorted((a, b) => b.length - a.length);
	const out = new Map<string, number>();
	for (const run of runs) {
		if (run.kind !== "main") continue;
		let prev = "";
		for (const msg of run.messages) {
			if (msg.role === "assistant" && msg.cost) {
				const hit = ordered.filter(n => msg.text.includes(n) || prev.includes(n));
				for (const n of hit)
					for (const a of byName.get(n)!)
						out.set(a.key, (out.get(a.key) ?? 0) + msg.cost / hit.length / byName.get(n)!.length);
			}
			if (msg.role !== "assistant") prev = msg.text;
		}
	}
	return out;
}

function table(days: number, cfg: Config, source: RunSource): {
	rows: Row[];
	plannerRows: Row[];
	byAgent: Map<string, { model: string }>;
	plannerAgents: Set<string>;
} {
	const cut = nowSec() - days * 86400;
	const listed = source.listRuns(cut);
	// One attempt per (run ID + launch start): two same-name retries keep both rows, a duplicate
	// observation of one attempt collapses before any row grows (plan 20261213_0302 P3).
	const found: Attempt[] = [];
	const seen = new Set<string>();
	const unselected = unselectedArms(cfg);
	for (const r of listed) {
		if (r.kind !== "sub" || unselected.has(r.id)) continue;
		const key = attemptKey(r.id, r.launchStart);
		if (seen.has(key)) continue;
		seen.add(key);
		found.push({
			key,
			id: r.id,
			...(r.launchStart === undefined ? {} : { launchStart: r.launchStart }),
			...(r.plan === undefined ? {} : { plan: r.plan }),
			...(r.phase === undefined ? {} : { phase: r.phase }),
			...(typeof r.role === "string" ? { role: r.role } : {}),
			model: r.scoreModel,
			cost: r.scoreCost,
			hours: r.scoreHours,
			survived: r.scoreSurvived,
			running: r.scoreRunning,
			firstText: r.messages[0]?.text ?? "",
		});
	}
	for (const r of ocRuns(cfg, cut)) {
		// A cost-0 oc row is suppressed only when it matches a sub attempt — the exact launch
		// pair, else the name's unique sub attempt (the legacy rule). An unmatched oc row stays
		// its own zero-cost attempt.
		if (matchRunEvidence(found, { agent: r.agent, ...(r.launchStart === undefined ? {} : { launchStart: r.launchStart }) })) continue;
		const ocKey = attemptKey(r.agent, r.launchStart);
		if (seen.has(ocKey)) continue;
		seen.add(ocKey);
		found.push({
			key: ocKey,
			id: r.agent,
			...(r.launchStart === undefined ? {} : { launchStart: r.launchStart }),
			...(r.plan === undefined ? {} : { plan: r.plan }),
			...(r.phase === undefined ? {} : { phase: r.phase }),
			...(typeof r.role === "string" ? { role: r.role } : {}),
			...(isTaskCategory(r.category) ? { category: r.category } : {}),
			model: r.model,
			cost: 0,
			hours: r.hours,
			survived: r.survived,
			running: r.running,
			firstText: "",
		});
	}
	// An audit has no plan phase to accept, so its runs never enter the board.
	const attempts = found.filter(a => auditRoleReport(a.firstText) === null && !a.plan?.includes("/docs/reports/"));
	const evs = readEvents(cfg).filter(e => Number(e.ts) >= cut);
	// Planner runs and planner points never mix into the Workers table; the signals are per-run,
	// never per-model (one model may hold both roles): a scored plan, a bound planner spawn, the
	// profile's role, or the run's own "Planner role for <plan>" brief.
	const planEventAgents = new Set<string>();
	for (const e of evs) if (e.type === "plan") planEventAgents.add(String(e.agent));
	const plannerSpawns = readPlannerSpawns(cfg.paths);
	const byName = new Map<string, Attempt[]>();
	for (const a of attempts) byName.set(a.id, [...(byName.get(a.id) ?? []), a]);
	// gate resolves a bare name to the name's newest attempt (listed order is newest first).
	const byAgent = new Map<string, { model: string }>();
	for (const a of attempts) if (!byAgent.has(a.id)) byAgent.set(a.id, { model: a.model });
	const isPlanner = (name: string): boolean =>
		planEventAgents.has(name)
		|| spawnNames(name).some(n => Object.hasOwn(plannerSpawns, n))
		|| cfg.spawn.profiles[name]?.role === "planner"
		|| (byName.get(name) ?? []).some(a => plannerRolePlan(a.firstText) !== null);
	const shares = steeringShares(listed, attempts);
	const rows = new Map<string, Row>();
	const plannerRows = new Map<string, Row>();
	const tableFor = (name: string): Map<string, Row> => (isPlanner(name) ? plannerRows : rows);
	for (const a of attempts) {
		const target = tableFor(a.id);
		const m = target.get(a.model) ?? blankRow(a.model);
		m.runs += 1;
		m.running += a.running ? 1 : 0;
		m.done += a.survived ? 1 : 0;
		m.cost += a.cost;
		m.hours += Math.max(a.hours, 0);
		m.steer += shares.get(a.key) ?? 0;
		target.set(a.model, m);
	}
	const flips = new Map(flippedEpisodes(cfg.paths.score_state).map(f => [f.episode, f.party]));
	for (const e of evs) {
		const agent = String(e.agent ?? "");
		// Acceptance lands only on the attempt the event's launch evidence names; a legacy event
		// without evidence resolves only against the name's unique attempt.
		const attempt = matchRunEvidence(byName.get(agent) ?? [], e);
		const named = byName.get(agent);
		const model = (typeof e.model === "string" && e.model) || attempt?.model || (named?.length === 1 ? named[0]!.model : undefined) || "?";
		const target = tableFor(agent);
		const m = target.get(model) ?? blankRow(model);
		if (e.type === "accept" || e.type === "diagnose" || e.type === "validate") {
			m.pts += Number(e.weight);
			if (e.type === "accept") {
				const flipParty = flips.get(`${agent}:${String(e.plan ?? "")}:${String(e.phase ?? "")}`);
				const loss = flipParty === undefined ? 0 : cfg.labels.flip_weight * Number(e.weight);
				if (Number.isFinite(loss) && loss !== 0) {
					// The episode loses its accept points. plan and both also count against MAIN.
					m.pts -= loss;
					if (flipParty === "plan" || flipParty === "both") {
						const main = rows.get("MAIN") ?? blankRow("MAIN");
						main.pts -= loss;
						rows.set("MAIN", main);
					}
				}
			}
			m.acc += 1;
			m.first += e.rework ? 0 : 1;
			m.diag += e.type === "diagnose" ? 1 : 0;
			m.val += e.type === "validate" ? 1 : 0;
		} else if (e.type === "plan") {
			m.pts += Number(e.weight);
			m.acc += 1;
			m.first += e.first_pass ? 1 : 0;
		} else if (e.type === "penalty") {
			m.pen += cfg.score.penalties[String(e.kind)] ?? 0;
		}
		if (typeof e.calls === "number") m.calls += e.calls;
		if (typeof e.wasted === "number") m.wasted += e.wasted;
		target.set(model, m);
	}
	const plannerAgents = new Set<string>(planEventAgents);
	for (const n of byAgent.keys()) if (isPlanner(n)) plannerAgents.add(n);
	const finalize = (src: Map<string, Row>): Row[] => {
		const out: Row[] = [];
		for (const m of src.values()) {
			m.net = m.pts - m.pen;
			m.total = m.cost + m.steer;
			const finished = m.runs - m.running;
			m.surv = finished ? m.done / finished : null;
			m.ppd = m.total > cfg.score.min_dollars ? m.net / m.total : null;
			m.pph = m.hours > cfg.score.min_hours ? m.net / m.hours : null;
			m.fp = m.acc ? m.first / m.acc : null;
			out.push(m);
		}
		out.sort((a, b) => {
			const ap = rankPpd(a, cfg);
			const bp = rankPpd(b, cfg);
			if (bp !== ap) return bp - ap;
			return (b.pph || 0) - (a.pph || 0);
		});
		return out;
	};
	return { rows: finalize(rows), plannerRows: finalize(plannerRows), byAgent, plannerAgents };
}

/** Board-window evidence, keeping planner points separate from worker points. */
export function scoreRows(cfg: Config, source: RunSource, role: "worker" | "planner"): Row[] {
	return table(cfg.score.board_days, cfg, source)[role === "planner" ? "plannerRows" : "rows"];
}

/** Ranked worker models (best first) from the same table the gate reads; models with no accepted work drop out. For the worker-intervention handoff (P3): the score check behind the pick. */
export function rankedWorkerModels(cfg: Config, source: RunSource): string[] {
	return table(cfg.score.gate_days, cfg, source).rows.filter(r => r.acc > 0).map(r => r.model);
}

/**
 * ppd as the ranking uses it: with score.waste_weight > 0 a row's wasted-call fraction scales it
 * down, clamped at 0 (weight 0 keeps every ppd — and so the ranking — exactly as before). The
 * displayed pts/$ stays the raw ppd.
 */
function rankPpd(r: Row, cfg: Config): number {
	if (r.ppd === null) return -1e9;
	if (cfg.score.waste_weight <= 0 || r.calls === 0) return r.ppd;
	return Math.max(0, r.ppd * (1 - cfg.score.waste_weight * (r.wasted / r.calls)));
}

function fmt(v: number | null, kind: "pct" | "1f"): string {
	if (v === null) return "-";
	return kind === "pct" ? pyPercent0(v) : pyFixed(v, 1);
}

function board(days: number, cfg: Config, source: RunSource): void {
	const hidden = cfg.score.hidden_models.map(h => String(h).toLowerCase()).filter(Boolean);
	const shown = (r: Row): boolean => !hidden.some(h => r.model.toLowerCase().includes(h));
	const all = table(days, cfg, source);
	const rows = all.rows.filter(shown);
	const plannerRows = all.plannerRows.filter(shown);
	const lines = [
		`# Subagent ranking board (GENERATED by \`agent-score board --days ${formatG(days)}\`; do not hand-edit)`,
		`Updated ${strftime(nowSec(), "%Y-%m-%d %H:%M")}. Rank = net points per $ (worker list cost + Main steering cost), then points per run-hour.`,
		"Points = accepted work x plan difficulty (1 mechanical, 2 rules, 3 new spec, 4 root-cause, 5 product fix, 8 engine) minus penalties "
			+ "(false-claim 5, rule-break 2, escaped-defect 8). Survival = finished runs that ended with a final result. Steering is approximate "
			+ "(Main turns naming the agent).",
		"",
		"| # | Worker model | Runs (live) | Survival | Accepted (diag/val) | First-pass | Net pts | $ worker | $ steering | pts/$ | pts/h | Calls/acc | Waste |",
		"|---|---|---|---|---|---|---|---|---|---|---|---|---|",
	];
	rows.forEach((r, i) => {
		lines.push(
			`| ${i + 1} | ${r.model} | ${r.runs} (${r.running}) | ${fmt(r.surv, "pct")} | ${r.acc} (${r.diag}/${r.val}) | ${fmt(r.fp, "pct")} | ${Math.round(r.net * 10) / 10} | ${pyFixed(r.cost, 2)} | ${pyFixed(r.steer, 2)} | ${fmt(r.ppd, "1f")} | ${fmt(r.pph, "1f")} | ${r.acc > 0 && r.calls > 0 ? pyFixed(r.calls / r.acc, 1) : "-"} | ${r.calls > 0 ? pyPercent0(r.wasted / r.calls) : "-"} |`,
		);
	});
	if (plannerRows.length > 0) {
		lines.push(
			"",
			"## Planners",
			"",
			"| # | Planner model | Runs (live) | Survival | Plans | First-pass | Net pts | $ planner | $ steering | pts/$ | pts/h | Calls/plan | Waste |",
			"|---|---|---|---|---|---|---|---|---|---|---|---|---|",
		);
		plannerRows.forEach((r, i) => {
			lines.push(
				`| ${i + 1} | ${r.model} | ${r.runs} (${r.running}) | ${fmt(r.surv, "pct")} | ${r.acc} | ${fmt(r.fp, "pct")} | ${Math.round(r.net * 10) / 10} | ${pyFixed(r.cost, 2)} | ${pyFixed(r.steer, 2)} | ${fmt(r.ppd, "1f")} | ${fmt(r.pph, "1f")} | ${r.acc > 0 && r.calls > 0 ? pyFixed(r.calls / r.acc, 1) : "-"} | ${r.calls > 0 ? pyPercent0(r.wasted / r.calls) : "-"} |`,
			);
		});
	}
	const text = `${lines.join("\n")}\n`;
	mkdirSync(dirname(cfg.paths.ranking_board), { recursive: true });
	writeFileSync(cfg.paths.ranking_board, text);
	printText(text);
}

/** 95% Wilson score interval for a binomial proportion p = x/n. Returns [lo, hi]. */
function wilson(x: number, n: number): { lo: number; hi: number } {
	if (n === 0) return { lo: 0, hi: 0 };
	const z = 1.959963984540054;
	const p = x / n;
	const denom = 1 + z * z / n;
	const center = (p + z * z / (2 * n)) / denom;
	const half = (z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / denom;
	return { lo: Math.max(0, center - half), hi: Math.min(1, center + half) };
}

/** `pairs`: what the comparisons of the window decided, per model pair. Cost and served model come from each arm's transcript run. */
function pairsReport(days: number, cfg: Config, source: RunSource): void {
	const cut = nowSec() - days * 86400;
	const runs = new MultiRunSource([source]).listRuns(cut, { subOnly: true });
	const runOf = (arm?: ArmRow): Run | undefined => arm && matchRunEvidence(runs, { agent: arm.agent });
	const rows = (readRunRows(cfg) as ArmRow[]).filter(r => r?.compare && r.start >= cut);
	const trials = [...Map.groupBy(rows, r => r.compare.id).values()].map(t => t.toSorted((a, b) => (a.model < b.model ? -1 : 1)));
	for (const [pair, group] of Map.groupBy(trials, t => t.map(a => a.model).join(" vs "))) {
		const results = group.map(([a, b]) => {
			const served = runOf(a)?.scoreModel ?? "unknown";
			return served !== "unknown" && served === runOf(b)?.scoreModel ? "void" : a!.compare.result ?? "undecided";
		});
		const count = (result: string): number => results.filter(r => r === result).length;
		const decided = count("win") + count("loss");
		printText(`${pair}: ${group.length} trial(s), ${count("tie")} tie, ${count("void")} void, ${count("undecided")} undecided, ${group.filter(t => t[0]!.compare.leak).length} possible leak`);
		for (const [i, { model }] of group[0]!.entries()) {
			const wins = count(i ? "loss" : "win");
			const range = wilson(wins, decided);
			const cost = group.reduce((sum, t) => sum + (runOf(t[i])?.scoreCost || NaN), 0);
			printText(`  ${model}: ${wins} of ${decided} decided${decided ? ` (95% Wilson ${pyPercent0(range.lo)} to ${pyPercent0(range.hi)})` : ""}, cost ${Number.isNaN(cost) ? "unknown" : pyFixed(cost, 2)}, served ${[...new Set(group.map(t => runOf(t[i])?.scoreModel ?? "unknown"))].join(", ")}`);
		}
	}
	printText("Reviewer cost is not included.");
}

/** P2: category-filtered cohort view on the agent-score board. Aggregates all attempts in
 *  the window whose category matches, printing denominators, first-pass success, eventual
 *  acceptance, escaped defects, elapsed time, cost per success including failures, and a
 *  95% Wilson interval for success. Unpriced and zero-success cohorts stay explicit. */
function cohortReport(days: number, cfg: Config, source: RunSource, category: string): void {
	const cut = nowSec() - days * 86400;
	// Category lives only in oc-runs.jsonl rows written by spawn. Sub runs from transcripts
	// never carry category, so a category-filtered cohort is built from oc-runs rows only.
	const attempts: Attempt[] = [];
	const seen = new Set<string>();
	for (const r of ocRuns(cfg, cut)) {
		if (!isTaskCategory(r.category) || r.category !== category) continue;
		if (matchRunEvidence(attempts, { agent: r.agent, ...(r.launchStart === undefined ? {} : { launchStart: r.launchStart }) })) continue;
		const ocKey = attemptKey(r.agent, r.launchStart);
		if (seen.has(ocKey)) continue;
		seen.add(ocKey);
		attempts.push({
			key: ocKey,
			id: r.agent,
			...(r.launchStart === undefined ? {} : { launchStart: r.launchStart }),
			...(r.plan === undefined ? {} : { plan: r.plan }),
			...(r.phase === undefined ? {} : { phase: r.phase }),
			...(typeof r.role === "string" ? { role: r.role } : {}),
			model: r.model,
			cost: 0,
			hours: r.hours,
			survived: r.survived,
			running: r.running,
			firstText: "",
		});
	}
	const evs = readEvents(cfg).filter(e => Number(e.ts) >= cut);
	const byName = new Map<string, Attempt[]>();
	for (const a of attempts) byName.set(a.id, [...(byName.get(a.id) ?? []), a]);
	const flips = new Map(flippedEpisodes(cfg.paths.score_state).map(f => [f.episode, f.party]));

	let total = 0;
	let succeeded = 0;
	let firstPass = 0;
	let accepted = 0;
	let escaped = 0;
	let hours = 0;
	let cost = 0;
	let unpriced = 0;

	for (const a of attempts) {
		total += 1;
		if (a.survived) succeeded += 1;
		hours += Math.max(a.hours, 0);
		cost += a.cost;
		if (a.cost === 0) unpriced += 1;

		const named = byName.get(a.id) ?? [];
		const evForAttempt = evs.filter(e => {
			const agent = String(e.agent ?? "");
			if (agent !== a.id) return false;
			const attempt = matchRunEvidence(named, e);
			return attempt === undefined ? named.length === 1 : attempt.key === a.key;
		});
		for (const e of evForAttempt) {
			if (e.type === "accept" || e.type === "diagnose" || e.type === "validate") {
				accepted += 1;
				if (e.type === "accept" && !(e as { rework?: boolean }).rework) firstPass += 1;
				const flipParty = flips.get(`${a.id}:${String(e.plan ?? "")}:${String(e.phase ?? "")}`);
				if (flipParty !== undefined) escaped += 1;
			}
		}
	}

	const w = wilson(succeeded, total);
	const costPerSuccess = accepted > 0 ? cost / accepted : null;

	const lines: string[] = [];
	lines.push(`# Agent-score cohort: category "${category}" (last ${days} days)`);
	lines.push("");
	lines.push(`Denominators: ${total} attempt(s) total, ${succeeded} succeeded, ${total - succeeded} not`);
	lines.push(`First-pass success: ${firstPass} of ${total} (${total > 0 ? pyPercent0(firstPass / total) : "-"})`);
	lines.push(`Eventual acceptance: ${accepted} of ${total} (${total > 0 ? pyPercent0(accepted / total) : "-"})`);
	lines.push(`Escaped defects: ${escaped}`);
	lines.push(`Elapsed time: ${pyFixed(hours, 2)} h`);
	if (unpriced > 0) lines.push(`Unpriced attempts: ${unpriced} (cost recorded as 0)`);
	if (accepted === 0) lines.push(`Zero-success cohort: no accepted outcomes in this category`);
	else lines.push(`Cost per success (incl. failures): ${pyFixed(costPerSuccess!, 2)}`);
	lines.push(`95% Wilson interval for success: [${pyFixed(w.lo * 100, 1)}%, ${pyFixed(w.hi * 100, 1)}%]`);
	lines.push("");

	const text = `${lines.join("\n")}\n`;
	printText(text);
}

/** P3: For a requested task (category validated against TASK_CATEGORIES) and quality floor,
 *  show eligible models by observed cost per successful outcome only when coverage and the
 *  lower Wilson confidence bound suffice. Explain exclusions and abstain on insufficient
 *  evidence. Hidden models are preserved (never listed). */
function selectReport(days: number, cfg: Config, source: RunSource, category: string, floor: number): void {
	const cut = nowSec() - days * 86400;
	const hidden = cfg.score.hidden_models.map(h => String(h).toLowerCase()).filter(Boolean);
	const isHidden = (m: string): boolean => hidden.some(h => m.toLowerCase().includes(h));

	const attempts: Attempt[] = [];
	const seen = new Set<string>();
	for (const r of ocRuns(cfg, cut)) {
		if (!isTaskCategory(r.category) || r.category !== category) continue;
		if (matchRunEvidence(attempts, { agent: r.agent, ...(r.launchStart === undefined ? {} : { launchStart: r.launchStart }) })) continue;
		const ocKey = attemptKey(r.agent, r.launchStart);
		if (seen.has(ocKey)) continue;
		seen.add(ocKey);
		attempts.push({
			key: ocKey,
			id: r.agent,
			...(r.launchStart === undefined ? {} : { launchStart: r.launchStart }),
			...(r.plan === undefined ? {} : { plan: r.plan }),
			...(r.phase === undefined ? {} : { phase: r.phase }),
			...(typeof r.role === "string" ? { role: r.role } : {}),
			model: r.model,
			cost: 0,
			hours: r.hours,
			survived: r.survived,
			running: r.running,
			firstText: "",
		});
	}

	const evs = readEvents(cfg).filter(e => Number(e.ts) >= cut);
	const byName = new Map<string, Attempt[]>();
	for (const a of attempts) byName.set(a.id, [...(byName.get(a.id) ?? []), a]);

	// Per-model aggregation.
	type ModelStats = { model: string; attempts: number; succeeded: number; accepted: number; cost: number; hours: number };
	const perModel = new Map<string, ModelStats>();
	const modelOfAttempt = new Map<string, string>();
	for (const a of attempts) {
		modelOfAttempt.set(a.key, a.model);
		const s = perModel.get(a.model) ?? { model: a.model, attempts: 0, succeeded: 0, accepted: 0, cost: 0, hours: 0 };
		s.attempts += 1;
		if (a.survived) s.succeeded += 1;
		s.cost += a.cost;
		s.hours += Math.max(a.hours, 0);
		perModel.set(a.model, s);
	}
	for (const a of attempts) {
		const named = byName.get(a.id) ?? [];
		const evForAttempt = evs.filter(e => {
			const agent = String(e.agent ?? "");
			if (agent !== a.id) return false;
			const attempt = matchRunEvidence(named, e);
			return attempt === undefined ? named.length === 1 : attempt.key === a.key;
		});
		for (const e of evForAttempt) {
			if (e.type === "accept" || e.type === "diagnose" || e.type === "validate") {
				const s = perModel.get(modelOfAttempt.get(a.key)!)!;
				s.accepted += 1;
			}
		}
	}

	const eligible: { model: string; costPerSuccess: number; wilsonLo: number; attempts: number; succeeded: number; cost: number; reason: string }[] = [];
	const excluded: { model: string; reason: string }[] = [];

	for (const [model, s] of perModel) {
		if (isHidden(model)) {
			excluded.push({ model, reason: "hidden model" });
			continue;
		}
		if (s.attempts === 0) {
			excluded.push({ model, reason: "no attempts" });
			continue;
		}
		const w = wilson(s.succeeded, s.attempts);
		if (w.lo < floor) {
			excluded.push({ model, reason: `lower Wilson bound ${pyFixed(w.lo * 100, 1)}% below floor ${pyFixed(floor * 100, 1)}%` });
			continue;
		}
		const cps = s.accepted > 0 ? s.cost / s.accepted : null;
		if (cps === null) {
			excluded.push({ model, reason: "no successful outcomes" });
			continue;
		}
		eligible.push({ model, costPerSuccess: cps, wilsonLo: w.lo, attempts: s.attempts, succeeded: s.succeeded, cost: s.cost, reason: "" });
	}

	eligible.sort((a, b) => a.costPerSuccess - b.costPerSuccess);

	const lines: string[] = [];
	lines.push(`# Agent-score model selection: category "${category}" (last ${days} days, floor ${pyFixed(floor * 100, 1)}% Wilson lower bound)`);
	lines.push("");
	if (eligible.length === 0) {
		lines.push("No eligible model: abstaining on insufficient evidence.");
		if (excluded.length > 0) {
			lines.push("");
			lines.push("Exclusions:");
			for (const e of excluded) lines.push(`  - ${e.model}: ${e.reason}`);
		}
	} else {
		lines.push(`Eligible model(s) by cost per successful outcome:`);
		lines.push("");
		lines.push(`| # | Model | Attempts | Succeeded | Wilson lo | Cost | Cost/success |`);
		lines.push(`|---|---|---|---|---|---|---|`);
		for (let i = 0; i < eligible.length; i++) {
			const e = eligible[i]!;
			lines.push(`| ${i + 1} | ${e.model} | ${e.attempts} | ${e.succeeded} | ${pyFixed(e.wilsonLo * 100, 1)}% | ${pyFixed(e.cost, 2)} | ${pyFixed(e.costPerSuccess, 2)} |`);
		}
		if (excluded.length > 0) {
			lines.push("");
			lines.push("Excluded:");
			for (const e of excluded) lines.push(`  - ${e.model}: ${e.reason}`);
		}
	}
	lines.push("");
	lines.push("Sample limitation: eligibility is based on observed oc-runs history only; a model with no recorded attempts in the window cannot be assessed.");

	const text = `${lines.join("\n")}\n`;
	printText(text);
}

function exitUsage(cmd: string): number {
	const doc = helpDoc("agent-score");
	const line = doc.split("\n").find(l => l.trim().startsWith(`agent-score ${cmd}`));
	const usage = line ? `usage: ${line.trim()}` : `usage: agent-score ${cmd}`;
	process.stderr.write(`${usage}\n`);
	return 2;
}

const CMD_OPTS: Record<string, { val: Record<string, true>; bool: Record<string, true> }> = {
	accept: {
		val: { "--plan": true, "--phase": true, "--commits": true, "--repo": true, "--branch": true, "--weight": true, "--units": true, "--note": true, "--start": true, "--reviewed-commit": true, "--fixes": true },
		bool: { "--rework": true },
	},
	diagnose: {
		val: { "--plan": true, "--phase": true, "--evidence": true, "--weight": true, "--note": true, "--repo": true, "--branch": true, "--start": true, "--reviewed-commit": true, "--fixes": true },
		bool: {},
	},
	validate: {
		val: { "--plan": true, "--phase": true, "--evidence": true, "--section": true, "--weight": true, "--note": true, "--repo": true, "--branch": true, "--start": true, "--reviewed-commit": true, "--fixes": true },
		bool: { "--rework": true },
	},
	penalty: {
		val: { "--kind": true, "--note": true, "--plan": true, "--repo": true, "--branch": true, "--start": true, "--reviewed-commit": true, "--fixes": true },
		bool: {},
	},
	cohort: {
		val: { "--category": true, "--days": true },
		bool: {},
	},
	select: {
		val: { "--category": true, "--floor": true, "--days": true },
		bool: {},
	},
};

function parseScoreTarget(cmd: string, rest: string[]): { agent: string } | number {
	const spec = CMD_OPTS[cmd];
	if (!spec) return 0;
	if (rest.length === 0 || rest[0]!.startsWith("-")) return exitUsage(cmd);
	const agent = rest[0]!;
	let i = 1;
	while (i < rest.length) {
		const arg = rest[i]!;
		if (!arg.startsWith("-")) return exitUsage(cmd);
		if (spec.bool[arg]) {
			i++;
		} else if (spec.val[arg]) {
			i += 2;
		} else {
			return exitUsage(cmd);
		}
	}
	return { agent };
}

export function agentScore(args: string[], cfg: Config, source: RunSource, traces?: TraceSource): number {
	mkdirSync(cfg.paths.score_state, { recursive: true });
	if (args.length < 1 || args[0] === "-h" || args[0] === "--help") {
		printText(helpDoc("agent-score"));
		return 0;
	}
	const cmd = args[0]!;
	const rest = args.slice(1);
	const repo = rest.includes("--repo") ? needOpt(rest, "--repo") : cfg.score.default_repo;
	const branch = rest.includes("--branch") ? needOpt(rest, "--branch") : cfg.score.default_branch;
	try {
		if (cmd === "accept") {
			const target = parseScoreTarget(cmd, rest);
			if (typeof target === "number") return target;
			const agent = target.agent;
			const plan = opt(rest, "--plan");
			const phase = opt(rest, "--phase");
			if (!plan || !phase || !rest.includes("--commits")) return exitText("accept needs --plan, --phase, --commits");
			if (!repo) return exitText("accept needs --repo");
			const commits = expandCommits(repo, needOpt(rest, "--commits"));
			const bad = commits.filter(c => gitRaw(repo, ["merge-base", "--is-ancestor", c, branch]).code).map(c => c.slice(0, 10));
			if (bad.length) return exitText(`refused: not on ${branch} yet (merge first): ${bad.join(" ")}`);
			const { w, src } = weightFor(rest, plan, phase, cfg, null);
			const units = Number(rest.includes("--units") ? needOpt(rest, "--units") : "1");
			const attempt = namedRunEvidence(cfg, source, agent, rest);
			if (attempt === null) return unnamedRefusal(agent);
			record({
				type: "accept", agent, plan: canonicalPlan(plan), phase, weight: w * units, unit_weight: w, units, weight_src: src,
				repo, branch, commits, rework: rest.includes("--rework"), note: opt(rest, "--note") ?? "",
				...wasteOf(traces, cfg, agent),
				...attempt,
			}, cfg);
			return 0;
		}
		if (cmd === "diagnose") {
			const target = parseScoreTarget(cmd, rest);
			if (typeof target === "number") return target;
			const agent = target.agent;
			const plan = opt(rest, "--plan");
			const phase = opt(rest, "--phase");
			const ev = opt(rest, "--evidence");
			if (!plan || !phase || !ev || !existsSync(ev)) return exitText("diagnose needs --plan, --phase and an existing --evidence file");
			const weighted = rest.includes("--weight") ? weightFor(rest, plan, phase, cfg, cfg.score.diagnose_weight) : { w: cfg.score.diagnose_weight, src: "default" };
			const attempt = namedRunEvidence(cfg, source, agent, rest);
			if (attempt === null) return unnamedRefusal(agent);
			record({
				type: "diagnose", agent, plan: canonicalPlan(plan), phase, weight: weighted.w, weight_src: weighted.src, evidence: ev, note: opt(rest, "--note") ?? "",
				...wasteOf(traces, cfg, agent),
				...attempt,
			}, cfg);
			return 0;
		}
		if (cmd === "validate") {
			const target = parseScoreTarget(cmd, rest);
			if (typeof target === "number") return target;
			const agent = target.agent;
			const plan = opt(rest, "--plan");
			const phase = opt(rest, "--phase");
			const ev = opt(rest, "--evidence");
			const section = opt(rest, "--section");
			if (!plan || !phase || !ev || !section) return exitText("validate needs --plan, --phase, --evidence and --section");
			if (!phaseTicked(plan, phase)) return exitText(`refused: ${phase} not ticked in ${plan}`);
			const { w, src } = weightFor(rest, plan, phase, cfg, null);
			if (!existsSync(ev)) return exitText(`refused: evidence file not found: ${ev}`);
			const body = sectionBody(readFileSync(ev, "utf8"), section);
			if (body === null) return exitText(`refused: no heading starting with ${section} in ${ev}`);
			if (!body.split("\n").some(l => l.trim())) return exitText(`refused: section ${section} has no body in ${ev}`);
			const labels = heavyEndLabels(cfg.paths.heavy_log, agent).filter(l => body.includes(l));
			if (labels.length === 0) return exitText(`refused: section cites no heavy-run label run by ${agent}`);
			const attempt = namedRunEvidence(cfg, source, agent, rest);
			// Already-scored is decided from events before the unnamed refusal (P5): a legacy/untagged
			// event blocks regardless of the lookup; a tagged event blocks only its own launch.
			const scored = readEvents(cfg).some(e => (e.type === "accept" || e.type === "validate") && e.agent === agent && canonicalPlan(String(e.plan ?? "")) === canonicalPlan(plan) && e.phase === phase && (e.launchStart === undefined || e.launchStart === attempt?.launchStart));
			if (scored) return exitText("refused: already scored");
			if (attempt === null) return unnamedRefusal(agent);
			record({
				type: "validate", agent, plan: canonicalPlan(plan), phase, weight: w, weight_src: src, evidence: ev, section,
				labels, rework: rest.includes("--rework"), note: opt(rest, "--note") ?? "",
				...wasteOf(traces, cfg, agent),
				...attempt,
			}, cfg);
			return 0;
		}
		if (cmd === "penalty") {
			const target = parseScoreTarget(cmd, rest);
			if (typeof target === "number") return target;
			const agent = target.agent;
			const kind = opt(rest, "--kind");
			const note = opt(rest, "--note");
			const kinds = Object.keys(cfg.score.penalties);
			if (!kind || !kinds.includes(kind) || !note) return exitText(`penalty needs --kind ${kinds.join("|")} and --note`);
			const attempt = namedRunEvidence(cfg, source, agent, rest);
			if (attempt === null) return unnamedRefusal(agent);
			record({ type: "penalty", agent, kind, plan: opt(rest, "--plan") ? canonicalPlan(needOpt(rest, "--plan")) : "", note, ...attempt }, cfg);
			return 0;
		}
		if (cmd === "exempt") {
			if (!opt(rest, "--note")) return exitText("exempt needs --note");
			if (!repo) return exitText("exempt needs --repo");
			record({ type: "exempt", agent: "MAIN", repo, commits: expandCommits(repo, rest[0] ?? ""), note: needOpt(rest, "--note") }, cfg);
			return 0;
		}
		if (cmd === "base") {
			if (!repo) return exitText("base needs --repo");
			const sha = expandCommits(repo, rest[0] ?? "")[0]!;
			record({ type: "base", agent: "MAIN", repo, branch, base: sha }, cfg);
			return 0;
		}
		if (cmd === "check") {
			if (!repo) return exitText(`no base for ${repo} ${branch}: run \`agent-score base <sha> --repo ${repo} --branch ${branch}\` once`);
			const bases = readEvents(cfg).filter(e => e.type === "base" && e.repo === repo && e.branch === branch);
			if (bases.length === 0) return exitText(`no base for ${repo} ${branch}: run \`agent-score base <sha> --repo ${repo} --branch ${branch}\` once`);
			const base = String(bases[bases.length - 1]!.base);
			const r = gitRaw(repo, ["rev-list", "--no-merges", `${base}..${branch}`]);
			if (r.code) return exitText(r.stderr.trim());
			const cov = new Set<string>();
			for (const e of readEvents(cfg)) {
				if (e.repo === repo && Array.isArray(e.commits)) for (const c of e.commits) cov.add(String(c));
			}
			const all = r.stdout.split(/\s+/).filter(Boolean);
			const miss = all.filter(c => !cov.has(c));
			for (const c of miss) printText(`UNSCORED ${gitRaw(repo, ["log", "-1", "--format=%h %s", c]).stdout.trim()}`);
			printText(`${branch}: ${all.length} commits since base, ${miss.length} unscored`);
			return miss.length ? 1 : 0;
		}
		if (cmd === "board") {
			board(Number(rest.includes("--days") ? needOpt(rest, "--days") : cfg.score.board_days), cfg, source);
			return 0;
		}
		if (cmd === "pairs") {
			pairsReport(Number(opt(rest, "--days") ?? cfg.score.board_days), cfg, source);
			return 0;
		}
		if (cmd === "cohort") {
			const category = opt(rest, "--category");
			if (!category) return exitUsage("cohort");
			if (!isTaskCategory(category)) {
				process.stderr.write(`usage: agent-score cohort --category <${TASK_CATEGORIES.join("|")}>\n`);
				return 2;
			}
			const days = Number(rest.includes("--days") ? needOpt(rest, "--days") : cfg.score.board_days);
			cohortReport(days, cfg, source, category);
			return 0;
		}
		if (cmd === "select") {
			const category = opt(rest, "--category");
			if (!category) return exitUsage("select");
			if (!isTaskCategory(category)) {
				process.stderr.write(`usage: agent-score select --category <${TASK_CATEGORIES.join("|")}> [--floor <0-1>] [--days <N>]\n`);
				return 2;
			}
			const floor = rest.includes("--floor") ? Number(needOpt(rest, "--floor")) : 0;
			const days = Number(rest.includes("--days") ? needOpt(rest, "--days") : cfg.score.board_days);
			selectReport(days, cfg, source, category, floor);
			return 0;
		}
		if (cmd === "backfill-planners") {
			// P2 (plan 20261209_1521): score archived closed plans that name a Planner with the exact
			// formula and idempotency key a live close uses; dry-run prints the counts and writes nothing.
			const dryRun = rest.includes("--dry-run");
			const sinceArg = opt(rest, "--since");
			let sinceSec: number | null = null;
			if (sinceArg !== undefined) {
				const rel = /^(\d+)d$/.exec(sinceArg);
				const abs = rel ? null : /^(\d{4})-(\d{2})-(\d{2})$/.exec(sinceArg);
				if (rel) sinceSec = nowSec() - Number(rel[1]) * 86400;
				else if (abs) sinceSec = Date.UTC(Number(abs[1]), Number(abs[2]) - 1, Number(abs[3])) / 1000;
				else return exitText("--since needs YYYY-MM-DD or <N>d");
			}
			const events = readEvents(cfg);
			const flips = new Map(flippedEpisodes(cfg.paths.score_state).map(f => [f.episode, f.party]));
			const plannerSpawns = readPlannerSpawns(cfg.paths);
			const existing = new Set(events.filter(e => e.type === "plan").map(e => `${String(e.agent)}\0${String(e.plan_key ?? planKeyOf(String(e.plan ?? "")))}`));
			const runById = runModelMap(source, sinceSec ?? 0);
			const ocById = ocModelMap(cfg);
			let scanned = 0;
			let withPlanner = 0;
			let completePlans = 0;
			let cancelledPlans = 0;
			let noPlanner = 0;
			let otherStatus = 0;
			let added = 0;
			let already = 0;
			let unresolved = 0;
			let minTs: number | null = null;
			let maxTs: number | null = null;
			const seen = new Set<string>();
			for (const file of archivedPlans(cfg.paths.work_roots)) {
				if (basename(file).endsWith("-progress.md")) continue;
				let raw: string;
				try {
					raw = readFileSync(file, "utf8");
				} catch {
					continue;
				}
				const plan = parsePlan(planRepo(file), file, raw, cfg.paths.blockers, [], true, cfg.paths.agent_dir);
				const dedupe = `${plan.title}\n${basename(file)}`; // finishedKey's (title, basename) rule
				if (seen.has(dedupe)) continue;
				seen.add(dedupe);
				// Historical close: newest dated Progress line, else the queue stamp, else mtime.
				const stamp = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})/.exec(basename(file));
				const ts = closeTime(raw) ?? (stamp
					? new Date(Number(stamp[1]), Number(stamp[2]) - 1, Number(stamp[3]), Number(stamp[4]), Number(stamp[5])).getTime() / 1000
					: statSync(file).mtimeMs / 1000);
				if (sinceSec !== null && ts < sinceSec) continue;
				scanned++;
				if (minTs === null || ts < minTs) minTs = ts;
				if (maxTs === null || ts > maxTs) maxTs = ts;
				if (extractPlanPlanners(file, raw, plannerSpawns).length === 0) {
					noPlanner++;
					continue;
				}
				withPlanner++;
				if (plan.status !== "complete" && plan.status !== "cancelled") {
					otherStatus++;
					continue;
				}
				if (plan.status === "complete") completePlans++;
				else cancelledPlans++;
				const r = scorePlanOnClose(file, raw, plan.status, cfg, { ts, dryRun, source, runById, ocById, events, flips, plannerSpawns, existing });
				added += r.added;
				if (r.added === 0) already++;
				unresolved += r.unresolved.length;
			}
			const dates = `${minTs === null ? "-" : strftime(minTs, "%Y-%m-%d")}..${maxTs === null ? "-" : strftime(maxTs, "%Y-%m-%d")}`;
			printText(
				`backfill-planners${dryRun ? " (dry-run)" : ""}: scanned ${scanned} archived (${dates}), ${withPlanner} with Planner`
				+ ` (${completePlans} complete, ${cancelledPlans} cancelled), skipped ${noPlanner} without Planner (+ ${otherStatus} other status),`
				+ ` ${dryRun ? "would add" : "added"} ${added} records (${already} already scored, ${unresolved} unresolved model)`,
			);
			return 0;
		}
		if (cmd === "gate") {
			const flag = /^--(role|plan|phase)$/;
			const role = rest.includes("--role") ? rest[rest.indexOf("--role") + 1] : undefined;
			const who = rest.find((a, i) => !flag.test(a) && !flag.test(rest[i - 1] ?? "")) ?? "";
			const { rows, plannerRows, byAgent, plannerAgents } = table(cfg.score.gate_days, cfg, source);
			const target = byAgent.get(who)?.model ?? cfg.spawn.profiles[who]?.model ?? pinModel(cfg, who) ?? who;
			const matches = (m: string): boolean => m.includes(target) || target.includes(m);
			// Planner mode: --role planner, the profile's role, a scored plan or bound spawn naming
			// the agent, or a target model only planner rows hold.
			const plannerMode = role === "planner"
				|| cfg.spawn.profiles[who]?.role === "planner"
				|| plannerAgents.has(who)
				|| (plannerRows.some(r => matches(r.model)) && !rows.some(r => matches(r.model)));
			const ranked = (plannerMode ? plannerRows : rows).filter(r => r.acc).map(r => r.model);
			const suffix = plannerMode ? " (planners)" : "";
			const unrated = plannerMode
				? `gate: ${target} has no scored plans in ${cfg.score.gate_days} days (unrated)`
				: `gate: ${target} has no accepted work in ${cfg.score.gate_days} days (unrated)`;
			const printRanked = (): void => {
				const mine = ranked.findIndex(m => m.includes(target));
				if (mine < 0) printText(unrated);
				else if (mine > 0) printText(`WARN gate: ${ranked[mine]} ranks #${mine + 1}${suffix}; better-ranked: ${ranked.slice(0, mine).join(", ")}. Use one of those if available, or say why not.`);
				else printText(`gate: ${ranked[mine]} ranks #1${suffix}`);
			};
			if (cfg.ledger.prefer.length) {
				if (cfg.quota.routing_enabled) {
					const work = gateDifficulty(opt(rest, "--plan"), opt(rest, "--phase"));
					if (work.difficulty !== null) {
						const workRole = plannerMode ? "planner" : agentRole(cfg, who);
						const first = agentsForWork(cfg, workRole, work.difficulty)
							.find(a => cfg.ledger.prefer.includes(a) && agentProvider(cfg, a) !== null);
						if (first === undefined) printText(`gate: no free ${workRole} in prefer takes difficulty ${work.difficulty} work`);
						else {
							const mine = first === who || target.toLowerCase().includes(first.toLowerCase());
							printText(`gate: ${first} is first for difficulty ${work.difficulty} work → use it${mine ? "" : ` (not ${target})`}`);
						}
						return 0;
					}
					printText(`gate: quota routing not used (${work.why})`);
				}
				// The owner's pick order outranks the score (plan 20261025_1700 P3, owner 2026-10-27:
				// paid haiku spawned over free glm five times). A higher prefer agent with a free
				// provider — known from its pin, accepted work or not — is named instead of the
				// target; a later paid agent is never recommended while an earlier one is free.
				// In planner mode only planner-role prefer entries compete.
				const prefer = plannerMode ? cfg.ledger.prefer.filter(name => agentRole(cfg, name) === "planner") : cfg.ledger.prefer;
				const rankOf = (model: string): number => prefer.findIndex(p => model.toLowerCase().includes(p.toLowerCase()));
				const targetRank = rankOf(target);
				let blocked: string | null = null;
				for (let j = 0; j < (targetRank === -1 ? prefer.length : targetRank); j++) {
					const name = prefer[j]!;
					const provider = providerOfModel(pinModel(cfg, name));
					if (provider !== null && outUntil(cfg, provider) === null) {
						blocked = j === 0
							? `gate: ${name} is first in prefer and free → use it`
							: `gate: ${name} is higher in prefer and free → use it (not ${target})`;
						break;
					}
				}
				if (blocked !== null) {
					printText(blocked);
				} else if (targetRank !== -1) {
					const provider = providerOfModel(target);
					printText(provider === null || outUntil(cfg, provider) === null
						? `gate: ${target} is free and no higher prefer agent is free → use it`
						: `gate: ${target} is out and no higher prefer agent is free`);
				} else {
					printRanked();
				}
				return 0;
			}
			printRanked();
			return 0;
		}
		return exitText(`unknown command ${cmd}; see agent-score --help`);
	} catch (err) {
		if (err instanceof Error && err.message === "stop") return 1;
		throw err;
	}
}
