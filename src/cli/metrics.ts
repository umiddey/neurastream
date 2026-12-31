// `neurastream metrics …`: records facts the owner and the CI command decide into
// metrics.jsonl (see src/core/metrics.ts). Each record* function takes the config and the
// clock as arguments so tests run against a temp home.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfig, type Config } from "../core/config.ts";
import { appendMetric, endsAsking, isCharge, readMetricEvents, replayRequest, replaySpans, replayPartition, replayMeasurements, measuredAttention, prepareReplayAttention, replayAttention, replayAlerts, replayComparison, spendEconomics, type ReplayCoverage, type ReplayMetric, type ReplayDeltas, type Window, type SpendEconomics } from "../core/metrics.ts";
import { efficiencyRules } from "../core/trace-efficiency.ts";
import { readIncidents, readOwnerAnswers, readOwnerMessages } from "../core/incidents.ts";
import { readRecoveryReservations } from "../core/recovery.ts";
import { readRunRows } from "../core/oc-run.ts";
import { readLabelHistory } from "../core/labels.ts";
import { prepareReplayRecovery, replayRecovery } from "../core/episodes.ts";
import { recordCiMr } from "../core/ci.ts";
import { nowSec } from "../core/clock.ts";
import type { RunSource, TraceEvent, TraceRun, TraceSource } from "../core/adapter.ts";
import { buildReport, type BloatSummary, type ProviderSummary } from "../core/report.ts";
import { providerFindings } from "../core/trace-provider.ts";
import { bloatRules } from "../core/trace-bloat.ts";
import { getAdapter } from "../adapters/index.ts";
import { readEvents } from "../core/agent-score.ts";
import { collectActivity, compareActivity, featuresReport, gatherTags, incompleteReasons, loadPlans, prepareLedger, prepareReplayResults, releasesReport, replayResults, stemFinder, type FeaturesReport, type ReleasesReport } from "../core/results.ts";
import { activePlans, gitTop } from "../core/queue/lib.ts";
import { recheckHolds, spawnHoldRunner, staleHoldLines, type HoldRunner } from "../core/waiting-check.ts";
import { assignDumps, bloatReport } from "./traces.ts";
import { withHeartbeat } from "../core/heartbeat.ts";

export const METRICS_USAGE = [
	"usage: neurastream metrics ci <repo-dir> <mr-id>",
	'       neurastream metrics false-alarm <log-ts> --why "<text>"',
	'       neurastream metrics rule "<text>" --approved|--rejected',
	"       neurastream metrics report [--days N]",
	"       neurastream metrics report --from <ISO-offset> --to <ISO-offset> [--compare <from>,<to>]... [--attention <file>] [--json]",
	"       neurastream metrics charge --id <id> --account <account> --amount <number> --currency <ISO> --source <evidence> [--fixed --from <epoch> --to <epoch>]",
	"       neurastream metrics features [--days N] [--json]",
	"       neurastream metrics releases [--days N] [--json]",
].join("\n");

function flagValue(args: string[], name: string): string | undefined {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
}

/** Runs the configured CI command in the repo and records how many pipelines the MR needed. */
export function recordCi(cfg: Config, repoDir: string, mr: string, now: number, run: HoldRunner = spawnHoldRunner(cfg.queue.waiting_check_timeout_sec)): number {
	if (!repoDir || !mr) {
		console.error(METRICS_USAGE);
		return 2;
	}
	if (!existsSync(repoDir)) {
		console.error(`repo-dir not found: ${repoDir}`);
		return 2;
	}
	const r = recordCiMr(cfg, repoDir, mr, now);
	if (!r.ok) {
		console.error(r.error);
		return r.code;
	}
	console.log(`ci: ${mr} needed ${r.tries} pipeline(s)`);
	for (const s of r.skipped) console.error(s);
	// A new CI record can change what a hold check sees, so every hold is re-checked now, not on its TTL.
	const plans = activePlans(cfg.paths);
	for (const line of staleHoldLines(recheckHolds(cfg, plans, run, now, true), plans)) console.log(line);
	return 0;
}

/** Marks one guard BLOCK line (by its ISO timestamp) as a false alarm. */
export function recordFalseAlarm(cfg: Config, logTs: string, why: string, now: number): number {
	if (!logTs || !why) {
		console.error(METRICS_USAGE);
		return 2;
	}
	appendMetric(cfg, { type: "false-alarm", log_ts: logTs, why, ts: now });
	console.log(`false-alarm recorded for ${logTs}`);
	return 0;
}

/** Records the owner's decision on one proposed rule change. */
export function recordRule(cfg: Config, text: string, decision: "approved" | "rejected", now: number): number {
	if (!text) {
		console.error(METRICS_USAGE);
		return 2;
	}
	appendMetric(cfg, { type: "rule", text, decision, ts: now });
	console.log(`rule ${decision}: ${text}`);
	return 0;
}

/** Provider-honesty counts over every run touched inside the window, folded from the five
 *  rules of src/core/trace-provider.ts under the config's provider rules and price table. */
function providerSummary(cfg: Config, now: number, days: number, src: TraceSource, allRuns: TraceRun[]): ProviderSummary {
	const cutoff = now - days * 86400;
	const rules = cfg.traces.provider;
	const byKind: Record<string, number> = {};
	let runs = 0;
	for (const r of allRuns) {
		if (r.mtimeSec < cutoff) continue;
		runs++;
		for (const f of providerFindings(src.events(r.runId), rules, rules.prices)) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
	}
	return { runs, byKind };
}

/** Prompt-bloat counts over every run touched inside the window, folded from the
 *  src/core/trace-bloat.ts findings the same scans build (dump flag included, since a
 *  rejected call flags only through its dump). */
function bloatSummary(cfg: Config, now: number, days: number, src: TraceSource, allRuns: TraceRun[]): BloatSummary {
	const a = getAdapter(cfg);
	const cutoff = now - days * 86400;
	const rules = bloatRules(cfg);
	const dumps = a.dumps(cfg.paths.home);
	let runs = 0;
	let flagged = 0;
	let largest: BloatSummary["largest"] = null;
	const { owners } = assignDumps(allRuns, src, dumps, a);
	for (const r of allRuns) {
		if (r.mtimeSec < cutoff) continue;
		runs++;
		const owned = dumps.filter((dump) => owners.get(dump.file) === r.runId);
		const rep = bloatReport(src, r.runId, rules, cfg.traces.bloat.tool_group, owned, r.mtimeSec, a);
		if (rep.findings.length === 0) continue;
		flagged++;
		const firstCall = Math.max(rep.firstPrompt ?? 0, rep.dumpPrompt?.tokens ?? 0);
		if (firstCall > 0 && (largest === null || firstCall > largest.firstCall)) largest = { runId: r.runId, firstCall };
	}
	return { runs, flagged, largest };
}

/** Reuses the adapter's trace parser and the existing metric ledger for every spend surface. */
export function readSpend(cfg: Config, w: Window): SpendEconomics {
	const adapter = getAdapter(cfg);
	const root = cfg.adapter?.sessions ?? "";
	const source = adapter.traceSource(root);
	function* usage() {
		for (const run of adapter.traceRuns(root)) {
			if (run.mtimeSec < w.from) continue;
			yield* source.events(run.runId);
		}
	}
	return spendEconomics(cfg, usage(), readMetricEvents(cfg), w);
}

/** Record an invoice/receipt observation, including explicit free usage, without inferring it from tokens. */
export function recordCharge(cfg: Config, args: string[], now: number): number {
	const fixed = args.includes("--fixed");
	const charge = {
		type: "charge", id: flagValue(args, "--id"), account: flagValue(args, "--account"),
		amount: Number(flagValue(args, "--amount")), currency: flagValue(args, "--currency"), source: flagValue(args, "--source"),
		ts: now, kind: fixed ? "fixed" : "marginal",
		...(fixed ? { from: Number(flagValue(args, "--from")), to: Number(flagValue(args, "--to")) } : {}),
	};
	if (!isCharge(charge)) { console.error(METRICS_USAGE); return 2; }
	appendMetric(cfg, charge);
	console.log(`charge recorded: ${charge.id}`);
	return 0;
}

/** Report coverage and its null reason use the same contract for text and JSON. */
function replayCoverage(basis: string, complete: boolean, reason: string): ReplayCoverage {
	return { basis, complete, reason: complete ? null : reason };
}

/** Explicit replay bypasses notes, heartbeat, and every legacy ancillary scan. */
function replayCmd(cfg: Config, source: RunSource, args: string[]): number {
	try {
		const request = replayRequest(args);
		const measurements = replayMeasurements(request.attention ? JSON.parse(readFileSync(request.attention, "utf8")) : [], request.windows);
		const adapter = getAdapter(cfg), root = cfg.adapter?.sessions ?? "";
		const traces = adapter.traceSource(root);
		const events = readMetricEvents(cfg), incidents = readIncidents(cfg), scores = readEvents(cfg);
		const runs = source.listRuns(0), plans = loadPlans(cfg);
		const spans = replaySpans(adapter.traceRuns(root).flatMap(r => traces.events(r.runId)), events, incidents, efficiencyRules(cfg));
		const results = prepareReplayResults(runs, plans, scores, incidents, gitTop(import.meta.dir)?.repo ?? null, readLabelHistory(cfg.paths.score_state));
		const recovery = prepareReplayRecovery(results.runs, scores, Object.values(readRecoveryReservations(cfg)), readRunRows(cfg));
		const attention = prepareReplayAttention(results.runs, readOwnerMessages(cfg.paths), readOwnerAnswers(cfg.paths));
		const patterns = cfg.metrics.correction_patterns.map(p => new RegExp(p, "i"));
		const metrics: Record<string, ReplayMetric>[] = [];
		const report = request.windows.map(w => {
			const outcomes = replayResults(results, w), seconds = replayPartition(w, spans);
			const recovered = replayRecovery(recovery, w);
			const measured = measuredAttention(measurements.get(JSON.stringify(w)), outcomes.closures);
			const proxies = replayAttention(attention, w, patterns);
			const history = outcomes.historyFrom !== null && outcomes.historyFrom <= w.from;
			const coverage = {
				duration: replayCoverage("successful paired tool spans / recorded stalls / quota waits / historical readiness", seconds.unknown === 0,
					"uncovered duration; activity is a proxy and stalls are lower bounds"),
				closure: replayCoverage("local default-reachable archive plus accepted commits", results.closures.length > 0 && outcomes.unknownClosures === 0,
					"missing or unverified local closure history"),
				cost: replayCoverage("3B launch-entry / Main hour buckets; USD", history && outcomes.costs.missingPrices === 0 && outcomes.costs.undated === 0 && outcomes.unknownBeginnings === 0,
					"incomplete retained history, pricing, or undated costs"),
				recovery: replayCoverage("exact root cohort / dated replacement judgment", history && recovered.unknown === 0 && recovered.pending === 0,
					"pending, unknown, or incomplete recovery cohort"),
				attention: replayCoverage("measured intervention plus morning review", measured.interventionsComplete && measured.reviewComplete,
					"missing or incomplete measured attention"),
				proxies: replayCoverage(proxies.basis, false, proxies.coverage),
				alerts: replayCoverage("retained deferred / confirmed sent / incident groups", false, "retained notification history only; completeness unknown"),
			};
			metrics.push({
				activitySeconds: { value: seconds.activity, coverage: coverage.duration },
				stallSeconds: { value: seconds.stall, coverage: replayCoverage("recorded stall intervals", false, "recorded stall duration is a lower bound") },
				waitSeconds: { value: seconds.wait, coverage: coverage.duration },
				unknownSeconds: { value: seconds.unknown, coverage: coverage.duration },
				closures: { value: outcomes.closures, coverage: coverage.closure },
				spend: { value: outcomes.costs.spend, coverage: coverage.cost },
				recoveryRate: { value: recovered.rate, coverage: coverage.recovery },
				ownerHours: { value: measured.hours, coverage: coverage.attention },
				closuresPerOwnerHour: { value: measured.closuresPerOwnerHour,
					coverage: coverage.closure.complete ? coverage.attention : coverage.closure },
				ownerMessages: { value: proxies.users, coverage: coverage.proxies },
			});
			return {
				from: new Date(w.from * 1000).toISOString(), to: new Date(w.to * 1000).toISOString(),
				seconds, activityBasis: "successful timed tool spans (proxy)",
				readiness: "unavailable: no historical queue snapshots",
				stallEvidence: { attempts: new Set(incidents.filter(i => i.kind === "worker-stall" &&
					i.fingerprint.startsWith("watch:worker-stall:") && i.ts < w.to && i.lastSeen >= w.from).map(i => i.fingerprint)).size, lowerBound: true },
				outcomes: { ...outcomes, costs: { ...outcomes.costs, byPlan: [...outcomes.costs.byPlan.entries()].toSorted(([a], [b]) => a.localeCompare(b)) } },
				recovery: recovered, attention: measured, proxies, alerts: replayAlerts(events, incidents, w), coverage,
				comparison: null as { direction: string; metrics: ReplayDeltas } | null,
			};
		});
		for (let i = 1; i < report.length; i++) report[i]!.comparison = {
			direction: "primary minus this window", metrics: replayComparison(metrics[0]!, metrics[i]!),
		};
		console.log(request.json ? JSON.stringify(report, null, 2) : report.map(r => [
			`${r.from} to ${r.to} (UTC; half-open)`,
			`Seconds: ${JSON.stringify(r.seconds)}`,
			`${r.activityBasis}; ${r.readiness}`,
			`Stalls (lower bound): ${JSON.stringify(r.stallEvidence)}`,
			`Verified closes (not forge merges): ${r.outcomes.closures}; validations: ${r.outcomes.validations}; unknown closures: ${r.outcomes.unknownClosures}`,
			`Closure unknown reasons: ${JSON.stringify(r.outcomes.closureUnknownReasons)}`,
			`Regressions: ${r.outcomes.regressions}; ambiguous: ${r.outcomes.ambiguousRegressions}`,
			`Costs (USD, launch-entry/hour allocation): ${JSON.stringify(r.outcomes.costs)}`,
			`Attempt costs: ${JSON.stringify(r.outcomes.outcomeCosts)}; failed-attempt cost: ${r.outcomes.failedAttemptCost}`,
			`History from: ${r.outcomes.historyFrom === null ? "unknown" : new Date(r.outcomes.historyFrom * 1000).toISOString()}; unknown beginnings: ${r.outcomes.unknownBeginnings}`,
			`Recovery cohort: ${JSON.stringify(r.recovery)}`,
			`Measured owner attention: ${JSON.stringify(r.attention)}`,
			`Attention proxies (lower bound): ${JSON.stringify(r.proxies)}`,
			`Notifications (not interventions): ${JSON.stringify(r.alerts)}`,
			`Evidence coverage: ${JSON.stringify(r.coverage)}`,
			...(r.comparison ? [`Comparison (${r.comparison.direction}): ${JSON.stringify(r.comparison.metrics)}`] : []),
		].join("\n")).join("\n\n"));
		return 0;
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 2;
	}
}

function explicitReplay(args: string[]): boolean {
	return args.some(a => /^--(?:from|to|compare|attention|json)(?:=|$)/.test(a));
}

/** Writes notes/metrics.md and prints the same report: this window against the previous one. */
export function reportCmd(cfg: Config, source: RunSource, args: string[], now: number): number {
	if (explicitReplay(args)) return replayCmd(cfg, source, args);
	const raw = flagValue(args, "--days");
	const days = raw === undefined ? cfg.metrics.report_days : Number(raw);
	if (!Number.isInteger(days) || days < 1) {
		console.error(METRICS_USAGE);
		return 2;
	}
	const adapter = getAdapter(cfg);
	const root = cfg.adapter?.sessions || join(cfg.paths.home, ".omp", "agent", "sessions");
	const traces = adapter.scoreTraces(cfg);
	// collectActivity reads every run once; spend needs the usage of all of them, so it is kept from that pass.
	const usageOf = new Map<string, TraceEvent[]>();
	const keepingUsage: TraceSource = { events(id) {
		const events = traces.events(id);
		usageOf.set(id, events.filter(e => e.kind === "usage"));
		return events;
	} };
	const traceRuns = adapter.traceRuns(root);
	// First, while little else is held: one request dump can be over 100 MB and is parsed whole.
	const provider = providerSummary(cfg, now, days, traces, traceRuns);
	const bloat = bloatSummary(cfg, now, days, traces, traceRuns);
	const plans = loadPlans(cfg);
	const stemsIn = stemFinder(plans.map(p => p.stem));
	// The report reads the owner's words; of every other message only the plans it names and whether it ends on a question.
	const text = (role: string, raw: string) => {
		if (role === "user") return raw;
		const kept = `${stemsIn(raw).join(" ")}${role === "assistant" && endsAsking(raw) ? "?" : ""}`;
		return kept && JSON.stringify([{ type: "text", text: kept }]);
	};
	const runs = source.listRuns(0, { text });
	const retained: RunSource = { listRuns: since => runs.filter(r => r.lastWriteAt >= since), mainSession: file => source.mainSession(file) };
	const ledger = prepareLedger(runs, plans, gitTop(import.meta.dir)?.repo ?? null, readEvents(cfg));
	const activity = compareActivity(collectActivity(cfg, ledger, keepingUsage, { incidents: readIncidents(cfg) }, traceRuns.map(r => r.runId)), now, days);
	function* usage() {
		for (const r of traceRuns) yield* usageOf.get(r.runId)!;
	}
	const spend = spendEconomics(cfg, usage(), readMetricEvents(cfg), { from: now - days * 86400, to: now });
	const report = buildReport(cfg, retained, days, now, provider, bloat, spend, activity);
	mkdirSync(cfg.paths.notes, { recursive: true });
	writeFileSync(join(cfg.paths.notes, "metrics.md"), report.md);
	console.log(report.text);
	return 0;
}

/** Local `YYYY-MM-DD HH:MM`, the stamp style Progress entries use. */
function localStamp(ts: number): string {
	const d = new Date(ts * 1000);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function featuresTable(r: FeaturesReport): string {
	const out = [`Results: last ${r.days} days [${localStamp(r.from)} to ${localStamp(r.to)}) (closed in window; sums retained attempts before ${localStamp(r.to)})`];
	out.push("stem                           kind        plans fix  $total  $first  closed at");
	for (const row of r.rows) {
		out.push(
			`${row.stem.padEnd(30)} ${row.kind.padEnd(11)} ${String(row.plans).padEnd(5)} ${String(row.fixPlans).padEnd(4)} ` +
				`${row.total.toFixed(2).padEnd(7)} ${row.first.toFixed(2).padEnd(7)} ${localStamp(row.closedAt)}`,
		);
	}
	for (const s of r.summaries) {
		const perFeature = s.perFeature === null ? "n/a" : `$${s.perFeature.toFixed(2)}`;
		const firstPass = s.firstPass === null ? "n/a" : `$${s.firstPass.toFixed(2)}`;
		const overhead = s.overheadPct === null ? "n/a" : `${s.overheadPct.toFixed(0)}%`;
		out.push(
			`${s.kind}: finished ${s.finished} (${s.perDay.toFixed(2)}/day), ${perFeature}/feature, first-pass ${firstPass}, ` +
				`overhead ${overhead}, open chains ${s.openChains} ($${s.openSunk.toFixed(2)} sunk)`,
		);
	}
	if (r.coverage) {
		const c = r.coverage;
		out.push(
			`totals: product $${c.totals.product.toFixed(2)}, maintenance $${c.totals.maintenance.toFixed(2)}, overhead $${c.totals.overhead.toFixed(2)} (windowed)`,
		);
		out.push(
			`coverage: history from ${c.historyFrom === null ? "none" : localStamp(c.historyFrom)}, ` +
				`direct $${c.direct.toFixed(2)}, estimated $${c.estimated.toFixed(2)}, unattributed $${c.unattributed.toFixed(2)}, ` +
				`undated $${c.undated.toFixed(2)}, missing prices ${c.missingPrices}, unknown beginnings ${c.unknownBeginnings}`,
		);
		const reasons = incompleteReasons(c);
		if (reasons.length) out.push(`incomplete history: ${reasons.join("; ")}`);
	}
	return out.join("\n");
}

/** `metrics features`: $ per finished feature over the queue's own plan chains. */
export function featuresCmd(cfg: Config, source: RunSource, args: string[], now: number): number {
	const raw = flagValue(args, "--days");
	const days = raw === undefined ? cfg.metrics.report_days : Number(raw);
	if (!Number.isInteger(days) || days < 1) {
		console.error(METRICS_USAGE);
		return 2;
	}
	const selfRepo = gitTop(import.meta.dir)?.repo ?? null;
	const runs = source.listRuns(0);
	const plans = loadPlans(cfg);
	const ledger = prepareLedger(runs, plans, selfRepo, readEvents(cfg));
	const report = featuresReport(runs, plans, selfRepo, now - days * 86400, now, ledger);
	if (args.includes("--json")) {
		console.log(JSON.stringify(report, null, 2));
		return 0;
	}
	console.log(featuresTable(report));
	return 0;
}

function releasesTable(r: ReleasesReport): string {
	const out = [
		`Releases: per release, ${r.days} days before vs after (measuring = the after window is still filling; ` +
			"calls/tokens stay windowed while chain totals sum retained attempts before side end); " +
			"columns: $/feature, features/day, main calls/feature, tokens/call, fix plans/feature, product numbers",
	];
	for (const row of r.rows) {
		// Five columns share the before→after cell shape; digits differ per column.
		const pair = (a: number | null, b: number | null, digits = 2) =>
			`${a === null ? "n/a" : a.toFixed(digits)}→${b === null ? "n/a" : b.toFixed(digits)}`;
		const products = row.before.products.map((p, i) => {
			const after = row.after.products[i]?.value ?? null;
			return `${p.name} ${p.value === null ? "-" : String(p.value)}→${after === null ? "-" : String(after)}`;
		});
		out.push(
			`${row.name.padEnd(20)} ${row.kind.padEnd(12)} ${localStamp(row.ts)}  ` +
				`${pair(row.before.perFeature, row.after.perFeature)}  ` +
				`${pair(row.before.featuresPerDay, row.after.featuresPerDay)}  ` +
				`${pair(row.before.callsPerFeature, row.after.callsPerFeature, 1)}  ` +
				`${pair(row.before.tokensPerCall, row.after.tokensPerCall, 1)}  ` +
				`${pair(row.before.fixPlansPerFeature, row.after.fixPlansPerFeature)}  ` +
				products.join("  ") +
				(row.measuring ? "  measuring" : ""),
		);
	}
	if (r.coverage) {
		const c = r.coverage;
		out.push(
			`coverage: history from ${c.historyFrom === null ? "none" : localStamp(c.historyFrom)}, ` +
				`missing prices ${c.missingPrices}, unknown beginnings ${c.unknownBeginnings}`,
		);
		const reasons = incompleteReasons(c);
		if (reasons.length) out.push(`incomplete history: ${reasons.join("; ")}`);
	}
	return out.join("\n");
}

/** `metrics releases`: per release — a self `v*` tag or another repo's `metrics ci` merge — the
 *  same ledger metrics for the N days before vs after it. */
export function releasesCmd(cfg: Config, source: RunSource, args: string[], now: number): number {
	const raw = flagValue(args, "--days");
	const days = raw === undefined ? 7 : Number(raw);
	if (!Number.isInteger(days) || days < 1) {
		console.error(METRICS_USAGE);
		return 2;
	}
	const selfRepo = gitTop(import.meta.dir)?.repo ?? null;
	const tags = gatherTags(selfRepo);
	const events = readMetricEvents(cfg);
	const runs = source.listRuns(0);
	const plans = loadPlans(cfg);
	const ledger = prepareLedger(runs, plans, selfRepo, readEvents(cfg));
	const report = releasesReport(runs, plans, selfRepo, days, now, tags, events, ledger);
	if (args.includes("--json")) {
		console.log(JSON.stringify(report, null, 2));
		return 0;
	}
	console.log(releasesTable(report));
	return 0;
}

export async function runMetrics(args: string[]): Promise<number> {
	let cfg: Config;
	try {
		cfg = loadConfig();
	} catch (err) {
		console.error(err instanceof ConfigError ? err.message : String(err));
		return 1;
	}
	const [sub = "", ...rest] = args;
	const now = nowSec();
	if (sub === "ci") return recordCi(cfg, rest[0] ?? "", rest[1] ?? "", now);
	if (sub === "charge") return recordCharge(cfg, rest, now);
	if (sub === "report") {
		if (explicitReplay(rest)) return reportCmd(cfg, getAdapter(cfg).runSource(cfg), rest, now);
		return withHeartbeat(cfg, "metrics-report", () => reportCmd(cfg, getAdapter(cfg).runSource(cfg), rest, now));
	}
	if (sub === "features") return featuresCmd(cfg, getAdapter(cfg).runSource(cfg), rest, now);
	if (sub === "releases") return releasesCmd(cfg, getAdapter(cfg).runSource(cfg), rest, now);
	if (sub === "false-alarm") return recordFalseAlarm(cfg, rest[0] ?? "", flagValue(rest, "--why") ?? "", now);
	if (sub === "rule") {
		const approved = rest.includes("--approved");
		const rejected = rest.includes("--rejected");
		if (approved === rejected) {
			console.error(METRICS_USAGE);
			return 2;
		}
		return recordRule(cfg, rest[0] ?? "", approved ? "approved" : "rejected", now);
	}
	console.error(METRICS_USAGE);
	return 2;
}
