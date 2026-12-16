// Live worker-stall assessment (plan 20261213_0103 P1): a pure pass over one active
// implementer's fresh trace — repeated failures or guard refusals with no successful
// progress in between, correlated with the calls left in its budget. Existing code cannot
// do this: runEfficiency (trace-efficiency.ts) only totals waste after a run ends, and a
// detector Finding carries no structured counts/attempt identity, so watch (P2) needs this
// assessment to fold one watch-source incident per stalled attempt and clear it when the
// worker recovers. Missing or empty trace data reads as unknown (null), never as stalled.

import type { Run, RunSource, TraceEvent, TraceSource } from "./adapter.ts";
import type { Config } from "./config.ts";
import { efficiencyRules, runEfficiency, type EfficiencyRules, type WasteRule } from "./trace-efficiency.ts";
import { nowSec } from "./clock.ts";
import { helperPlan, readStaffingEntries, subCallCap } from "./guards/state.ts";
import { agentProvider, pinModel, providerOfModel, reachableAgentsForRole } from "./provider-state.ts";

/** What Main should do about a stalled worker (P2 words these for the watch post). */
export type StallAdvice = "missing-context" | "too-broad" | "diagnostic-review" | "reassignment";

/** One active implementer to assess: identity is the attempt, never the bare name. */
export interface WorkerStallInput {
	agent: string;
	/** Attempt key (`attemptKeyOf`): distinguishes a reused name's runs. */
	attempt: string;
	plan?: string;
	/** Calls the ledger already counted for this run. */
	calls: number;
	/** The run's hard call cap (its recorded budget, else the global cap). */
	cap: number;
	/** Fresh trace events; null/undefined reads as unknown. */
	events?: TraceEvent[] | null;
}

export interface WorkerStall {
	agent: string;
	attempt: string;
	plan?: string;
	advice: StallAdvice;
	calls: number;
	cap: number;
	/** cap - calls, floored at 0. */
	remaining: number;
	/** Consecutive bad calls ending the recent window (failed, or wasted by a non-poll rule). */
	bad: number;
	failures: number;
	refusals: number;
	/** Waste-rule counts inside the bad streak only. */
	byRule: { "repeat-read": number; "repeat-fail": number; "failed-edit": number; "guard-repeat": number; poll: number };
	windowCalls: number;
}

export interface StallThresholds {
	windowCalls: number;
	minBad: number;
	nearCapRemaining: number;
}

/** The watch.stall_* thresholds (templates/config.yml), read once per assessment pass. */
export function stallThresholds(cfg: Config): StallThresholds {
	return { windowCalls: cfg.watch.stall_window_calls, minBad: cfg.watch.stall_min_bad, nearCapRemaining: cfg.watch.stall_near_cap };
}

/** Attempt identity for one run: a reused name's runs stay distinct incidents. */
export function attemptKeyOf(agent: string, launchStart?: number | null): string {
	return launchStart ? `${agent}@${launchStart}` : agent;
}

/**
 * One stalled attempt, or null. Null reads "unknown or fine": no trace/too few calls is
 * unknown; a bad streak shorter than minBad (intermittent errors, ordinary polling, a
 * recovered worker whose successful calls end the window) is fine. Poll waste alone never
 * counts bad — waiting on CI is not a loop.
 */
export function assessWorkerStall(input: WorkerStallInput, rules: EfficiencyRules, th: StallThresholds): WorkerStall | null {
	const events = input.events;
	if (!events || events.length === 0) return null;
	const callsAll = events.filter(e => e.kind === "toolCall");
	if (callsAll.length === 0) return null;
	const recent = callsAll.slice(-th.windowCalls);
	const recentEvents = events.slice(events.indexOf(recent[0]!));
	const eff = runEfficiency(recentEvents, rules);
	const resById: { [id: string]: TraceEvent } = {};
	for (const e of recentEvents) {
		if (e.kind === "toolResult" && e.callId !== undefined && !(e.callId in resById)) resById[e.callId] = e;
	}
	const wastedByIndex: { [i: number]: WasteRule } = {};
	for (const s of eff.steps) wastedByIndex[s.index] = s.rule;
	const info = recent.map((c, i) => {
		const res = c.callId !== undefined ? resById[c.callId] : undefined;
		const failed = res?.isError === true;
		const refusal = failed && rules.guard_prefixes.some(p => (res?.text ?? "").startsWith(p));
		const wasted = wastedByIndex[i];
		return { failed, refusal, wasted, bad: failed || (wasted !== undefined && wasted !== "poll") };
	});
	let bad = 0;
	while (info[info.length - 1 - bad]?.bad === true) bad++;
	if (th.minBad > bad) return null;
	const streak = info.slice(info.length - bad);
	const byRule = { "repeat-read": 0, "repeat-fail": 0, "failed-edit": 0, "guard-repeat": 0, poll: 0 };
	for (const s of streak) if (s.wasted) byRule[s.wasted] += 1;
	const failures = streak.filter(s => s.failed).length;
	const refusals = streak.filter(s => s.refusal).length;
	let successfulWrites = 0;
	recent.forEach(c => {
		const r = c.callId !== undefined ? resById[c.callId] : undefined;
		if (rules.write_tools.includes(c.tool ?? "") && r !== undefined && r.isError !== true) successfulWrites++;
	});
	const calls = Math.max(input.calls, callsAll.length);
	const cap = input.cap > 0 ? input.cap : calls;
	const remaining = Math.max(0, cap - calls);
	let advice: StallAdvice;
	if (th.nearCapRemaining >= remaining) advice = "reassignment";
	else if (refusals > 0 && refusals * 2 >= bad) advice = "missing-context";
	else if (byRule["repeat-fail"] > 0 && byRule["repeat-fail"] * 2 >= bad) advice = "diagnostic-review";
	else if (successfulWrites === 0 && cap > calls * 2) advice = "too-broad";
	else if (failures * 2 >= bad) advice = "diagnostic-review";
	else advice = "reassignment";
	return {
		agent: input.agent,
		attempt: input.attempt,
		...(input.plan ? { plan: input.plan } : {}),
		advice,
		calls,
		cap,
		remaining,
		bad,
		failures,
		refusals,
		byRule,
		windowCalls: recent.length,
	};
}

/** Every stalled input, in input order; unknown/fine inputs drop out. */
export function assessWorkerStalls(inputs: WorkerStallInput[], rules: EfficiencyRules, th: StallThresholds): WorkerStall[] {
	const out: WorkerStall[] = [];
	for (const input of inputs) {
		const stall = assessWorkerStall(input, rules, th);
		if (stall) out.push(stall);
	}
	return out;
}

export function activeWorkerStalls(cfg: Config, source: RunSource, traces: TraceSource | undefined, now = nowSec()): WorkerStall[] {
	if (!traces) return [];
	let runs: Run[];
	try { runs = source.listRuns(now - 172800); } catch { return []; }
	const entries = readStaffingEntries(cfg.paths);
	const inputs: WorkerStallInput[] = [];
	for (const run of runs) {
		if (run.kind !== "sub" || (run.status !== "running" && run.status !== "waiting")) continue;
		const bound = helperPlan(run.id, entries);
		if (bound && bound.role !== "implementer") continue;
		const plan = run.plan ?? bound?.plans[0];
		if (!plan) continue;
		let events: TraceEvent[] | undefined;
		try { events = traces.events(run.id); } catch { events = undefined; }
		inputs.push({ agent: run.id, attempt: attemptKeyOf(run.id, run.launchStart ?? run.startedAt), plan, calls: run.calls, cap: subCallCap(run.id, cfg), events });
	}
	return assessWorkerStalls(inputs, efficiencyRules(cfg), stallThresholds(cfg));
}

export interface WorkerHandoff {
	agent: string | null;
	provider: string | null;
	text: string;
}

/**
 * The next eligible worker for a stalled run (P3), through the existing checks only:
 * reachableAgentsForRole (provider out-state, prefer order), the ledger provider cap over
 * live runs, and rankedWorkerModels when a score ranking is available. Ownership and
 * progress are rechecked at handoff time: a worker no longer bound as this plan's
 * implementer, or no longer stalled in `current`, gets no offer. No candidate reads as
 * the documented fallback in `text` — Main intervenes manually; retries stay with 4D.
 */
export function nextEligibleWorker(cfg: Config, stall: WorkerStall, opts: { runs: Run[]; now: number; ranked?: string[]; current?: WorkerStall[] }): WorkerHandoff {
	const { runs, now, ranked, current } = opts;
	if (current && !current.some(s => s.attempt === stall.attempt)) {
		return { agent: null, provider: null, text: `${stall.agent} recovered or exited before handoff — no reassignment` };
	}
	const bound = helperPlan(stall.agent, readStaffingEntries(cfg.paths));
	if (bound && bound.role !== "implementer") {
		return { agent: null, provider: null, text: `${stall.agent} is bound as ${bound.role}, not an implementer — no handoff` };
	}
	if (bound && stall.plan && !bound.plans.includes(stall.plan)) {
		return { agent: null, provider: null, text: `${stall.agent} ownership moved off ${stall.plan} — no handoff` };
	}
	const liveByProvider: { [p: string]: number } = {};
	for (const r of runs) {
		if (r.status !== "running" && r.status !== "waiting") continue;
		if (now - r.lastWriteAt > cfg.ledger.idle_not_live_min * 60) continue;
		const p = providerOfModel(r.model) ?? agentProvider(cfg, r.id);
		if (p) liveByProvider[p] = (liveByProvider[p] ?? 0) + 1;
	}
	const usable = reachableAgentsForRole(cfg, "implementer", now).filter(name => {
		if (name === stall.agent) return false;
		const p = agentProvider(cfg, name);
		return !(p !== null && (liveByProvider[p] ?? 0) >= cfg.ledger.max_running_per_provider);
	});
	if (ranked && ranked.length > 0) {
		const rankOf = (name: string): number => {
			const model = cfg.spawn.profiles[name]?.model ?? pinModel(cfg, name);
			if (!model) return ranked.length;
			const i = ranked.findIndex(m => m === model || m.includes(model) || model.includes(m));
			return i >= 0 ? i : ranked.length;
		};
		usable.sort((a, b) => rankOf(a) - rankOf(b));
	}
	const pick = usable[0];
	if (!pick) {
		return { agent: null, provider: null, text: "no eligible worker: every reachable implementer is out or at its provider cap — Main intervenes manually (no auto-retry)" };
	}
	const provider = agentProvider(cfg, pick);
	return { agent: pick, provider, text: `next eligible: ${pick}${provider ? ` (provider ${provider} free, under cap)` : ""}` };
}