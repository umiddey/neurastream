// Self-metrics: numbers about Neurastream's own work, per time window. Pure functions over
// runs (via RunSource), the score ledger (events.jsonl) and metrics.jsonl (ci, false-alarm,
// rule). No harness names, no literals beyond the event types; every knob comes from the
// `metrics:` config section.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { Run, RunMessage, RunSource, TraceEvent } from "./adapter.ts";
import { nominalCost } from "./trace-provider.ts";
import { readEvents } from "./agent-score.ts";
import { ownerText } from "./rollover.ts";
import { queueReadiness, type QueueDependencies } from "./queue/lib.ts";
import type { EfficiencyRules } from "./trace-efficiency.ts";
import type { IncidentView, OwnerMessage, OwnerAnswer } from "./incidents.ts";

export type Ev = Record<string, unknown>;

/** Half-open window [from, to) in unix seconds. */
export interface Window {
	from: number;
	to: number;
}

export interface Inputs {
	runs: Run[];
	events: Ev[];
}

/** Explicit replay requests do not share the legacy report's write path. */
export interface ReplayRequest {
	windows: Window[];
	json: boolean;
	attention?: string;
}

/** Parse offset-bearing calendar timestamps without Date's invalid-day normalization. */
export function replayTime(value: string): number {
	const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
	if (!m) throw new Error("expected ISO timestamp with Z or numeric offset");
	const [, year, month, day, hour, minute, second, , offset] = m;
	const y = Number(year), mo = Number(month), d = Number(day);
	const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	if (mo < 1 || mo > 12 || d < 1 || d > days[mo - 1]! || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 ||
		(offset !== "Z" && (Number(offset!.slice(1, 3)) > 23 || Number(offset!.slice(4)) > 59))) throw new Error("invalid calendar timestamp");
	const ts = Date.parse(value) / 1000;
	if (!Number.isFinite(ts)) throw new Error("invalid timestamp");
	return ts;
}

/** Positive elapsed bounds shared by command and measured-attention validation. */
function replayBounds(from: string | undefined, to: string | undefined): Window {
	if (!from || !to) throw new Error("--from and --to are required");
	const w = { from: replayTime(from), to: replayTime(to) };
	if (w.to <= w.from) throw new Error("window must have positive elapsed span");
	return w;
}

/** Validate every flag before loading evidence, including malformed explicit invocations. */
export function replayRequest(args: string[]): ReplayRequest {
	const values = new Map<string, string>();
	const comparisons: string[] = [];
	let json = false;
	for (let i = 0; i < args.length; i++) {
		const key = args[i]!;
		if (key === "--json" && !json) { json = true; continue; }
		if (!["--from", "--to", "--compare", "--attention"].includes(key)) throw new Error(`invalid replay flag: ${key}`);
		const value = args[++i];
		if (!value || value.startsWith("--")) throw new Error(`missing ${key} value`);
		if (key === "--compare") comparisons.push(value);
		else {
			if (values.has(key)) throw new Error(`duplicate ${key}`);
			values.set(key, value);
		}
	}
	const requested = [replayBounds(values.get("--from"), values.get("--to"))];
	const seen = new Set([JSON.stringify(requested[0])]);
	for (const pair of comparisons) {
		const parts = pair.split(",");
		if (parts.length !== 2) throw new Error("--compare requires from,to");
		const w = replayBounds(parts[0], parts[1]);
		if (w.to - w.from !== requested[0]!.to - requested[0]!.from) throw new Error("comparison spans must be equal");
		const key = JSON.stringify(w);
		if (seen.has(key)) throw new Error("duplicate window");
		seen.add(key);
		requested.push(w);
	}
	return { windows: requested, json, attention: values.get("--attention") };
}

export type ReplayState = "activity" | "stall" | "wait" | "idle" | "unknown";
export interface ReplaySpan extends Window { state: Exclude<ReplayState, "unknown"> }
export interface ReadinessSpan extends Window { dependencies: QueueDependencies }

/** Successful paired calls are only an activity proxy, never run lifetime or delivery. */
export function replaySpans(traces: TraceEvent[], events: Ev[], incidents: IncidentView[], rules: EfficiencyRules, readiness: ReadinessSpan[] = []): ReplaySpan[] {
	const spans: ReplaySpan[] = [];
	const pairs = new Map<string, { calls: TraceEvent[]; results: TraceEvent[] }>();
	const poll = new RegExp(rules.poll_pattern);
	for (const e of traces) {
		if (!e.callId || (e.kind !== "toolCall" && e.kind !== "toolResult")) continue;
		const key = JSON.stringify([e.runId, e.callId]);
		let pair = pairs.get(key);
		if (!pair) { pair = { calls: [], results: [] }; pairs.set(key, pair); }
		(e.kind === "toolCall" ? pair.calls : pair.results).push(e);
	}
	for (const { calls, results } of pairs.values()) {
		if (calls.length !== 1 || results.length !== 1) continue;
		const c = calls[0]!, r = results[0]!;
		if (c.ts === null || r.ts === null || !Number.isFinite(c.ts) || !Number.isFinite(r.ts) || r.ts <= c.ts || r.isError ||
			rules.guard_prefixes.some(p => (r.text ?? "").startsWith(p)) ||
			(rules.shell_tools.includes(c.tool ?? "") && poll.test(String(c.args?.command ?? "")))) continue;
		spans.push({ from: c.ts, to: r.ts, state: "activity" });
	}
	const seen = new Set<string>();
	for (const i of incidents) {
		if (i.kind !== "worker-stall" || !i.fingerprint.startsWith("watch:worker-stall:") || seen.has(i.id)) continue;
		seen.add(i.id);
		if (Number.isFinite(i.ts) && Number.isFinite(i.lastSeen) && i.lastSeen > i.ts) spans.push({ from: i.ts, to: i.lastSeen, state: "stall" });
	}
	for (const e of events) {
		if (e.type !== "limit" || typeof e.since !== "number") continue;
		const from = e.since / 1000;
		const to = typeof e.back_at === "number" ? e.back_at / 1000 : typeof e.minutes === "number" ? from + e.minutes * 60 : from;
		if (Number.isFinite(from) && Number.isFinite(to) && to > from) spans.push({ from, to, state: "wait" });
	}
	for (const s of readiness) {
		if (queueReadiness(s.dependencies).eligible.length === 0) spans.push({ from: s.from, to: s.to, state: "idle" });
	}
	return spans;
}

/** Sweep clipped boundaries; concurrent workers count once, in evidence precedence order. */
export function replayPartition(w: Window, spans: ReplaySpan[]): Record<ReplayState, number> {
	const order = ["activity", "stall", "wait", "idle"] as const;
	const edges: { at: number; state: typeof order[number]; delta: number }[] = [];
	for (const s of spans) {
		const from = Math.max(w.from, s.from), to = Math.min(w.to, s.to);
		if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue;
		edges.push({ at: from, state: s.state, delta: 1 }, { at: to, state: s.state, delta: -1 });
	}
	edges.sort((a, b) => a.at - b.at);
	const seconds = { activity: 0, stall: 0, wait: 0, idle: 0, unknown: 0 };
	const active = { activity: 0, stall: 0, wait: 0, idle: 0 };
	let last = w.from;
	for (const e of edges) {
		const state = order.find(k => active[k] > 0) ?? "unknown";
		seconds[state] += e.at - last;
		active[e.state] += e.delta;
		last = e.at;
	}
	seconds[order.find(k => active[k] > 0) ?? "unknown"] += w.to - last;
	return seconds;
}

export interface MeasuredAttention extends Window {
	interventionsComplete: boolean;
	reviewComplete: boolean;
	intervals: (Window & { kind: "intervention" | "morning-review"; source: string })[];
}

/** Validate read-only measurements once; missing completeness is unknown, never zero effort. */
export function replayMeasurements(value: unknown, requested: Window[]): Map<string, MeasuredAttention> {
	if (!Array.isArray(value)) throw new Error("attention must be a JSON array");
	const result = new Map<string, MeasuredAttention>(), owners = new Map<string, string>();
	for (const row of value) {
		if (!row || typeof row !== "object" || typeof row.from !== "string" || typeof row.to !== "string" || !Array.isArray(row.intervals)) throw new Error("invalid attention parent");
		const w = replayBounds(row.from, row.to), key = JSON.stringify(w);
		if (!requested.some(r => r.from === w.from && r.to === w.to) || result.has(key)) throw new Error("duplicate or unmatched attention parent");
		for (const field of ["interventionsComplete", "reviewComplete"]) {
			if (row[field] !== undefined && typeof row[field] !== "boolean") throw new Error("attention completeness must be boolean");
		}
		const intervals: MeasuredAttention["intervals"] = [], seen = new Set<string>();
		for (const interval of row.intervals) {
			if (!interval || typeof interval.from !== "string" || typeof interval.to !== "string" ||
				!["intervention", "morning-review"].includes(interval.kind) || typeof interval.source !== "string" || !interval.source.trim()) throw new Error("invalid attention interval");
			const span = replayBounds(interval.from, interval.to);
			if (interval.kind === "intervention" ? span.from < w.from || span.to > w.to : span.from < w.to) throw new Error("attention interval outside its permitted window");
			const owner = owners.get(interval.source);
			if (owner !== undefined && owner !== key) throw new Error("measurement source assigned across windows");
			owners.set(interval.source, key);
			const identity = JSON.stringify([span.from, span.to, interval.kind, interval.source]);
			if (seen.has(identity)) continue;
			seen.add(identity);
			intervals.push({ ...span, kind: interval.kind, source: interval.source });
		}
		result.set(key, { ...w, interventionsComplete: row.interventionsComplete === true, reviewComplete: row.reviewComplete === true, intervals });
	}
	return result;
}

/** Union real measured spans, including morning review after the unattended window. */
export function measuredAttention(measurement: MeasuredAttention | undefined, closures: number) {
	const intervals = measurement?.intervals ?? [];
	const union = (kind?: string): number => {
		const spans = intervals.filter(i => kind === undefined || i.kind === kind);
		if (!spans.length) return 0;
		return replayPartition({ from: Math.min(...spans.map(i => i.from)), to: Math.max(...spans.map(i => i.to)) },
			spans.map(i => ({ from: i.from, to: i.to, state: "activity" }))).activity;
	};
	const interventionsComplete = measurement?.interventionsComplete === true, reviewComplete = measurement?.reviewComplete === true;
	const recordedSeconds = union();
	const hours = interventionsComplete && reviewComplete && recordedSeconds > 0 ? recordedSeconds / 3600 : null;
	return {
		interventions: interventionsComplete ? new Set(intervals.filter(i => i.kind === "intervention").map(i => i.source)).size : null,
		interventionSeconds: interventionsComplete ? union("intervention") : null,
		reviewSeconds: reviewComplete ? union("morning-review") : null,
		recordedSeconds, hours, closuresPerOwnerHour: hours === null ? null : closures / hours,
		interventionsComplete, reviewComplete,
		reason: hours !== null ? null : !interventionsComplete || !reviewComplete ? "missing or incomplete measured attention" : "zero measured owner hours",
	};
}

export interface ReplayAttentionInput {
	messages: RunMessage[];
	basis: "transcript" | "cache-fallback";
	retainedFrom: number | null;
	retainedTo: number | null;
	undated: number;
}

/** Retained Main messages win; the capped cache is fallback, not additive history. */
export function prepareReplayAttention(runs: Run[], cache: OwnerMessage[], answers: OwnerAnswer[]): ReplayAttentionInput {
	const transcript = runs.filter(r => r.kind === "main").flatMap(r => r.messages);
	const basis = transcript.length ? "transcript" : "cache-fallback";
	const raw = transcript.length ? transcript : [
		...cache.map(m => ({ role: "user", cost: null, text: m.text, ts: typeof m.at === "number" ? m.at : null })),
		...answers.map(m => ({ role: "assistant", cost: null, text: m.answer, ts: typeof m.at === "number" ? m.at : null })),
	];
	const messages: RunMessage[] = [], seen = new Set<string>();
	let retainedFrom: number | null = null, retainedTo: number | null = null, undated = 0;
	for (const m of raw) {
		const text = blocks(m.text).map(b => b.text).join("\n").replace(/\s+/g, " ").trim();
		if (m.ts === null || !Number.isFinite(m.ts)) { undated++; continue; }
		const key = JSON.stringify([m.ts, m.role, text]);
		if (seen.has(key)) continue;
		seen.add(key);
		messages.push(m);
		retainedFrom = retainedFrom === null ? m.ts : Math.min(retainedFrom, m.ts);
		retainedTo = retainedTo === null ? m.ts : Math.max(retainedTo, m.ts);
	}
	return { messages, basis, retainedFrom, retainedTo, undated };
}

/** Message counts are lower-bound proxies, never measured interventions or human minutes. */
export function replayAttention(prep: ReplayAttentionInput, w: Window, patterns: RegExp[]) {
	const counts: M4 = { users: 0, corrections: 0, questions: 0 };
	for (const m of prep.messages) {
		if (m.ts === null || !inWindow(m.ts, w)) continue;
		if (m.role === "user") {
			const own = ownerText(blocks(m.text).map(b => b.text).join("\n"));
			if (own === undefined) continue;
			counts.users++;
			if (patterns.some(p => p.test(own))) counts.corrections++;
		} else if (m.role === "assistant" && endsAsking(m.text)) counts.questions++;
	}
	return { ...counts, basis: prep.basis, retainedFrom: prep.retainedFrom, retainedTo: prep.retainedTo, undated: prep.undated,
		coverage: prep.basis === "cache-fallback" ? "truncated/unknown (last 50 messages, 20 answers)" : "retained transcript only; completeness unknown",
		lowerBound: true };
}

/** Notification evidence is distinct from owner attention, deduplicated by recorded identity. */
export function replayAlerts(events: Ev[], incidents: IncidentView[], w: Window) {
	const deferred = new Set<string>(), sent = new Set<string>(), groups = new Set<string>();
	for (const e of events) {
		if (typeof e.ts !== "number" || !inWindow(e.ts, w)) continue;
		if (e.type === "attention-deferred") deferred.add(String(e.incident ?? e.id ?? JSON.stringify(e)));
		if (e.type === "attention-deferred-notice") deferred.add(String(e.id ?? e.text ?? JSON.stringify(e)));
		if (e.type === "attention-digest-sent") sent.add(String(e.date ?? e.id ?? e.ts));
	}
	for (const i of incidents) if (inWindow(i.ts, w)) groups.add(i.group ?? i.fingerprint ?? i.id);
	return { deferred: deferred.size, digestDeliveries: sent.size, incidentGroups: groups.size };
}

export interface ReplayCoverage {
	basis: string;
	complete: boolean;
	reason: string | null;
}

export interface ReplayMetric {
	value: number | null;
	coverage: ReplayCoverage;
}

export type ReplayDeltas = Record<string, { absolute: number | null; percent: number | null; reason: string | null }>;

/** Compare only equal evidence bases with complete coverage; zero is not a percentage base. */
export function replayComparison(current: Record<string, ReplayMetric>, baseline: Record<string, ReplayMetric>): ReplayDeltas {
	const deltas: ReplayDeltas = {};
	for (const [name, metric] of Object.entries(current)) {
		const prior = baseline[name];
		const reason = !prior ? "baseline unavailable" :
			metric.coverage.basis !== prior.coverage.basis ? "incompatible evidence basis" :
			!metric.coverage.complete || !prior.coverage.complete ? metric.coverage.reason ?? prior.coverage.reason ?? "incomplete coverage" :
			metric.value === null || prior.value === null ? "null value or denominator" : null;
		const absolute = reason === null ? metric.value! - prior!.value! : null;
		deltas[name] = { absolute, percent: absolute === null || prior!.value === 0 ? null : absolute / prior!.value! * 100,
			reason: reason ?? (prior!.value === 0 ? "zero baseline; percentage unavailable" : null) };
	}
	return deltas;
}

const DAY = 86400;

/** Current window [now-N, now) and the one before it [now-2N, now-N). */
export function windows(now: number, days: number): { cur: Window; prev: Window } {
	const span = days * DAY;
	return {
		cur: { from: now - span, to: now },
		prev: { from: now - 2 * span, to: now - span },
	};
}

export function inWindow(t: number, w: Window): boolean {
	return t >= w.from && t < w.to;
}

/** Loads every run touched in the last two windows plus the full event ledger. */
export function loadInputs(cfg: Config, source: RunSource, now: number, days: number): Inputs {
	return {
		runs: source.listRuns(now - 2 * days * DAY),
		events: readEvents(cfg),
	};
}

// ---- metrics.jsonl: the facts the owner and the CI command record ----

export function metricsPath(cfg: Config): string {
	return join(cfg.paths.score_state, "metrics.jsonl");
}

/** Appends one JSON line; the state directory is created on first use. */
export function appendMetric(cfg: Config, rec: Ev): void {
	mkdirSync(cfg.paths.score_state, { recursive: true });
	appendFileSync(metricsPath(cfg), `${JSON.stringify(rec)}\n`);
}

export function readMetricEvents(cfg: Config): Ev[] {
	const path = metricsPath(cfg);
	if (!existsSync(path)) return [];
	const out: Ev[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as Ev);
		} catch {
			// A torn line from an interrupted append is skipped, not fatal.
		}
	}
	return out;
}

/** Explicit money evidence lives in metrics.jsonl alongside the other recorded facts. */
export interface Charge {
	type: "charge";
	id: string;
	account: string;
	amount: number;
	currency: string;
	source: string;
	ts: number;
	kind: "marginal" | "fixed";
	from?: number;
	to?: number;
}

export interface SpendEconomics {
	nominal: { amount: number | null; currency: string; priced: number; missing: number; undated: number; source: string };
	charges: Charge[];
	fixed: { account: string; from: number; to: number; amount: number; currency: string; source: string; partial: boolean }[];
	coverage: string;
}

/** No recorded charge is synthesized from token usage; zero is evidence only when explicitly recorded. */
export function isCharge(e: Ev): e is Ev & Charge {
	return e.type === "charge" && typeof e.id === "string" && !!e.id.trim() &&
		typeof e.account === "string" && !!e.account.trim() && typeof e.source === "string" && !!e.source.trim() &&
		typeof e.currency === "string" && /^[A-Z]{3}$/.test(e.currency) &&
		typeof e.amount === "number" && Number.isFinite(e.amount) && e.amount >= 0 &&
		typeof e.ts === "number" && Number.isFinite(e.ts) &&
		(e.kind === "marginal" || (e.kind === "fixed" && typeof e.from === "number" && Number.isFinite(e.from) &&
			typeof e.to === "number" && Number.isFinite(e.to) && e.from < e.to));
}

/** Fixed expense belongs to the period's start, never prorated or multiplied by models using an account. */
export function spendEconomics(cfg: Config, usage: Iterable<TraceEvent>, events: Ev[], w: Window): SpendEconomics {
	let amount = 0;
	let priced = 0;
	let missing = 0;
	let undated = 0;
	for (const e of usage) {
		if (e.kind !== "usage" || !e.usage) continue;
		if (e.ts === null) { undated++; continue; }
		if (!inWindow(e.ts, w)) continue;
		const cost = e.model ? nominalCost(e.model, e.usage, cfg.traces.provider.prices) : null;
		if (cost === null) missing++;
		else { amount += cost; priced++; }
	}
	const latest = new Map<string, Charge>();
	for (const e of events) if (isCharge(e)) latest.set(e.id, e);
	const all = [...latest.values()];
	// A fixed charge belongs to its billing period: any window overlapping that period shows it
	// (once, in full — never prorated); marginal charges land on their recorded time.
	const charges = all.filter(e => e.kind === "fixed" ? w.to - e.from! > 0 && e.to! - w.from > 0 : inWindow(e.ts, w));
	const fixed: SpendEconomics["fixed"] = [];
	for (const [account, terms] of Object.entries(cfg.quota.accounts)) {
		for (const period of terms.periods) {
			if (period.to <= w.from || period.from >= w.to) continue;
			const recorded = all.some(e => e.kind === "fixed" && e.account === account && e.from === period.from && e.to === period.to);
			if (!recorded) fixed.push({
				account, ...period, amount: inWindow(period.from, w) ? terms.fixed_fee : 0, currency: terms.currency,
				source: "quota.accounts", partial: period.from < w.from || period.to > w.to,
			});
		}
	}
	return {
		nominal: { amount: priced ? amount : null, currency: cfg.quota.nominal_currency, priced, missing, undated, source: "traces.provider.prices" },
		charges, fixed, coverage: "Recorded charges only; invoice coverage unknown. Configured fees are not proof of payment.",
	};
}

/** Shared text for metrics and Spend; currencies and evidence remain separate, never summed across currencies. */
export function spendLines(view: SpendEconomics): string[] {
	const n = view.nominal;
	return [
		`Nominal usage: ${n.amount === null ? "unknown" : `${n.currency} ${n.amount.toFixed(6)}`} (${n.source}; priced ${n.priced}, missing prices ${n.missing}, undated ${n.undated})`,
		...view.charges.map(e => `Recorded ${e.kind === "marginal" ? "marginal spend" : "fixed expense"}: ${e.currency} ${e.amount.toFixed(2)} account ${e.account} (${e.source}; id ${e.id})`),
		...view.fixed.map(e => `Configured fixed expense: ${e.currency} ${e.amount.toFixed(2)} account ${e.account} period [${e.from}, ${e.to})${e.partial ? " partial period; no proration" : ""} (${e.source})`),
		view.coverage,
	];
}

// ---- M1, M2: cost and idle calls per merge ----

export interface M1 {
	accepts: number;
	worker: number;
	main: number;
	/** null when nothing was merged in the window. */
	perMerge: number | null;
}

/** M1: cost of sub and main runs written in the window, per accepted merge in the window. */
export function m1(inp: Inputs, w: Window): M1 {
	let worker = 0;
	let main = 0;
	for (const r of inp.runs) {
		if (!inWindow(r.lastWriteAt, w)) continue;
		if (r.kind === "sub") worker += r.cost;
		else if (r.kind === "main") main += r.cost;
	}
	const accepts = inp.events.filter((e) => e.type === "accept" && inWindow(Number(e.ts), w)).length;
	return {
		accepts,
		worker,
		main,
		perMerge: accepts > 0 ? (worker + main) / accepts : null,
	};
}

/** Event types that mean a worker's output was judged at some point. */
const JUDGED: Record<string, true> = { accept: true, diagnose: true, validate: true };

export interface M2 {
	calls: number;
	top: { id: string; calls: number }[];
}

/**
 * M2: calls spent by finished-or-died sub runs written in the window that never got an
 * accept, diagnose or validate event (checked over the whole ledger, not just the window).
 */
export function m2(inp: Inputs, w: Window): M2 {
	const judged = new Set(inp.events.filter((e) => JUDGED[String(e.type)] === true).map((e) => String(e.agent)));
	const idle = inp.runs.filter(
		(r) =>
			r.kind === "sub" &&
			inWindow(r.lastWriteAt, w) &&
			(r.status === "done" || r.status === "died") &&
			!judged.has(r.id),
	);
	const top = idle
		.map((r) => ({ id: r.id, calls: r.calls }))
		.toSorted((a, b) => b.calls - a.calls || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.slice(0, 3);
	return { calls: idle.reduce((s, r) => s + r.calls, 0), top };
}

// ---- M3: CI tries ----

export interface M3 {
	n: number;
	/** null when no ci events fall in the window. */
	mean: number | null;
	/** MRs that needed 3 or more pipelines. */
	big: string[];
}

/** The merges whose first `ci` event falls in the window. Each local clone of a project records its own event, so a merge counts once per project; events without a project fall back to their repo path. */
export function ciMerges(events: Ev[], w: Window): Ev[] {
	const first = new Map<string, Ev>();
	for (const e of events) {
		if (e.type !== "ci") continue;
		const key = `${e.project ?? e.repo}#${e.mr}`;
		const seen = first.get(key);
		if (!seen || Number(e.ts) < Number(seen.ts)) first.set(key, e);
	}
	return [...first.values()].filter((e) => inWindow(Number(e.ts), w));
}

/** M3: mean `tries` of the merges in the window, and the MRs that needed 3 or more. */
export function m3(events: Ev[], w: Window): M3 {
	const ci = ciMerges(events, w);
	const sum = ci.reduce((s, e) => s + Number(e.tries), 0);
	return {
		n: ci.length,
		mean: ci.length > 0 ? sum / ci.length : null,
		big: ci.filter((e) => Number(e.tries) >= 3).map((e) => String(e.mr)),
	};
}

// ---- M4: owner corrections and Main's questions ----

interface Block {
	type: string;
	text: string;
}

/**
 * Content blocks from RunMessage.text, which is a JSON dump of the message content. A plain
 * string content counts as one text block; a dump that is not JSON is taken as plain text.
 * The reader cuts long dumps, so one cut inside its last text is closed and read as far as it goes.
 * A block without text (a tool call, an image) keeps its place with an empty text.
 */
function blocks(raw: string): Block[] {
	const v = parseDump(raw) ?? raw;
	if (typeof v === "string") return [{ type: "text", text: v }];
	if (!Array.isArray(v)) return [];
	const out: Block[] = [];
	for (const b of v) {
		if (typeof b !== "object" || b === null) continue;
		const o = b as Record<string, unknown>;
		out.push({ type: String(o.type ?? ""), text: typeof o.text === "string" ? o.text : "" });
	}
	return out;
}

/** True when a message stops on a question; one that goes on with a tool call is a working note. */
export function endsAsking(raw: string): boolean {
	const last = blocks(raw).at(-1);
	return last?.type === "text" && last.text.trimEnd().endsWith("?");
}

function parseDump(raw: string): unknown {
	const cut = raw.replace(/(?<!\\)((?:\\\\)*)\\(?:u[0-9a-fA-F]{0,3})?$/, "$1");
	for (const dump of [raw, `${cut}"}]`, `${cut}"`]) {
		try {
			return JSON.parse(dump);
		} catch {
			// Not this shape: try the next closing.
		}
	}
	return undefined;
}

export interface M4 {
	users: number;
	corrections: number;
	questions: number;
}

/**
 * M4: user messages in main runs, how many match a correction pattern, and assistant messages
 * that stop on a text ending in "?". Each message counts in the window it was written in; one
 * without a timestamp counts by its run's lastWriteAt.
 */
export function m4(runs: Run[], w: Window, patterns: RegExp[]): M4 {
	const out: M4 = { users: 0, corrections: 0, questions: 0 };
	for (const r of runs) {
		if (r.kind !== "main") continue;
		for (const m of r.messages) {
			if (!inWindow(m.ts ?? r.lastWriteAt, w)) continue;
			if (m.role === "user") {
				out.users++;
				const text = blocks(m.text)
					.map((b) => b.text)
					.join("\n");
				// Machine-written messages (rollover note request, handoff note text) are not owner corrections.
				const own = ownerText(text);
				if (own !== undefined && patterns.some((p) => p.test(own))) out.corrections++;
			} else if (m.role === "assistant" && endsAsking(m.text)) out.questions++;
		}
	}
	return out;
}

// ---- M5: guard BLOCK lines and false alarms ----

export interface GuardBlock {
	ts: number;
	reason: string;
	/** The guard rule id from the line's ` rule=<id>` tail; undefined for lines written before P8a. */
	rule?: string;
}

/** Groups reasons by shape: paths cut to 40 chars, digit runs collapsed to N, and every
 * `open: <plan list>` tail collapsed to one key: the lists differ per plan set, the reason is one.
 * Exported for the release verdict, which compares M5 blocks per reason (P11). */
export function reasonKey(text: string): string {
	const shaped = text.replace(/\S*\/\S*/g, (p) => (p.length > 40 ? `${p.slice(0, 40)}…` : p)).replace(/\d+/g, "N");
	const at = shaped.indexOf("open: ");
	return at === -1 ? shaped : `${shaped.slice(0, at)}open: <list>`;
}

/** BLOCK lines of one guard log, with an optional Main id before BLOCK. Other lines are ignored. */
export function parseBlocks(text: string): GuardBlock[] {
	const out: GuardBlock[] = [];
	for (const line of text.split("\n")) {
		const m = /^(\S+) (?:\[[^\]]+\] )?BLOCK (.*)$/.exec(line);
		if (!m) continue;
		const ts = Date.parse(m[1] ?? "") / 1000;
		if (Number.isNaN(ts)) continue;
		const rule = /\srule=(\S+)$/.exec(m[2] ?? "")?.[1];
		out.push({ ts, reason: reasonKey(m[2] ?? ""), rule });
	}
	return out;
}

/** BLOCK lines from both guard logs named in config. A missing log counts as none. */
export function readBlocks(cfg: Config): GuardBlock[] {
	return [cfg.paths.guard_log, cfg.paths.plan_guard_log].flatMap((p) =>
		existsSync(p) ? parseBlocks(readFileSync(p, "utf8")) : [],
	);
}

export interface M5 {
	blocks: number;
	falseAlarms: number;
	top: { reason: string; count: number }[];
}

/** M5: BLOCK lines in the window, false-alarm events in the window, and the 3 most common reasons. */
export function m5(allBlocks: GuardBlock[], events: Ev[], w: Window): M5 {
	const inBlocks = allBlocks.filter((b) => inWindow(b.ts, w));
	const counts = new Map<string, number>();
	for (const b of inBlocks) counts.set(b.reason, (counts.get(b.reason) ?? 0) + 1);
	const top = [...counts]
		.map(([reason, count]) => ({ reason, count }))
		.toSorted((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0))
		.slice(0, 3);
	return {
		blocks: inBlocks.length,
		falseAlarms: events.filter((e) => e.type === "false-alarm" && inWindow(Number(e.ts), w)).length,
		top,
	};
}

// ---- daily check: last 24h against the mean of the 7 days before (plan 20261022_2330 P4) ----

export interface DailyCheck {
	/** Stable metric key; names the daily incident's fingerprint. */
	key: string;
	/** Human name, as the report spells it. */
	label: string;
	/** Last-24h value; null when undefined in this window (no merges, no CI runs). */
	cur: number | null;
	/** Daily mean over the 7 days before; null likewise. */
	mean: number | null;
	/** A regression below this floor is noise (incidents.daily_floor per metric). */
	floor: number;
}

/**
 * The ranked daily numbers: M1-M5 for the last 24h against the 7 days before. Count metrics
 * become daily means (÷7); M1 per merge and M3 mean tries are averages already.
 */
export function dailyChecks(cfg: Config, inp: Inputs, allBlocks: GuardBlock[], now: number): DailyCheck[] {
	const cur = windows(now, 1).cur;
	const before = { from: now - 8 * DAY, to: now - DAY };
	const patterns = cfg.metrics.correction_patterns.map(p => new RegExp(p, "i"));
	const a = {
		m1: m1(inp, cur),
		m2: m2(inp, cur),
		m3: m3(inp.events, cur),
		m4: m4(inp.runs, cur, patterns),
		m5: m5(allBlocks, inp.events, cur),
	};
	const b = {
		m1: m1(inp, before),
		m2: m2(inp, before),
		m3: m3(inp.events, before),
		m4: m4(inp.runs, before, patterns),
		m5: m5(allBlocks, inp.events, before),
	};
	const floor = (key: string) => cfg.incidents.daily_floor[key] ?? 0;
	return [
		{ key: "m1", label: "M1 cost per merge", cur: a.m1.perMerge, mean: b.m1.perMerge, floor: floor("m1") },
		{ key: "m2", label: "M2 idle calls", cur: a.m2.calls, mean: b.m2.calls / 7, floor: floor("m2") },
		{ key: "m3", label: "M3 mean CI tries", cur: a.m3.mean, mean: b.m3.mean, floor: floor("m3") },
		{ key: "m4_corrections", label: "M4 owner corrections", cur: a.m4.corrections, mean: b.m4.corrections / 7, floor: floor("m4_corrections") },
		{ key: "m4_questions", label: "M4 Main questions", cur: a.m4.questions, mean: b.m4.questions / 7, floor: floor("m4_questions") },
		{ key: "m5", label: "M5 guard blocks", cur: a.m5.blocks, mean: b.m5.blocks / 7, floor: floor("m5") },
	];
}

/**
 * A daily incident: the value is above its floor and worse than the 7-day mean by at least
 * `worsePct` percent. Null on either side (no merges, no CI runs) never fires.
 */
export function worseThanMean(c: DailyCheck, worsePct: number): boolean {
	if (c.cur === null || c.mean === null) return false;
	return c.cur > c.floor && c.cur - c.mean >= (c.mean * worsePct) / 100;
}
