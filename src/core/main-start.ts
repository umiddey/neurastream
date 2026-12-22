import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import type { RunSource, TraceEvent } from "./adapter.ts";
import { readEvents } from "./agent-score.ts";
import type { Config } from "./config.ts";
import { nowSec, strftime } from "./clock.ts";
import type { Episode } from "./episodes.ts";
import { updateLabels } from "./label-update.ts";
import { runDetectors, runDetectorsGated, type GatedInputs, type TaskResult } from "./incident-detectors.ts";
import { addIncident, type IncidentView } from "./incidents.ts";
import { log as logGuard } from "./guards.ts";
import { dailyChecks, readBlocks, readMetricEvents, worseThanMean } from "./metrics.ts";
import { buildReport } from "./report.ts";
import { loadavgLine } from "./host.ts";
import { harnessProviderLines, providersLine, quotaLines, quotaMaxAge, syncHarnessOut, type ProviderStatus, type QuotaReport } from "./provider-state.ts";
import { WIP_EVIDENCE_ENV } from "./main-health.ts";
import { mrSweep } from "./mr-sweep.ts";
import { watchHealth } from "./watch.ts";
import { wipAlerts } from "./wip-alerts.ts";
import { freeExpiryLine, freeFallbackConfigured, refreshFreeModelsCache } from "./free-models.ts";

function bin(name: string, cfg: Config): string {
	return join(cfg.paths.home, ".local/bin", name);
}

interface RunOpts {
	stdin?: "inherit" | "ignore" | "pipe";
	/** Written to the child's stdin when stdin is "pipe". */
	input?: string;
	stderr?: "inherit" | "pipe" | "ignore";
	env?: NodeJS.ProcessEnv;
}

interface RunResult {
	stdout: string;
	stderr: string;
	/** Set when the child could not start (e.g. ENOENT). */
	error?: Error;
	code: number | null;
	signal: NodeJS.Signals | null;
}

/** Why a child did not succeed, or null on exit 0 with no start error or signal. */
function childCause(r: RunResult): string | null {
	if (r.error) {
		const code = (r.error as NodeJS.ErrnoException).code;
		return `could not start${code ? ` (${code})` : ` (${r.error.message})`}`;
	}
	if (r.signal) return `killed by ${r.signal}`;
	if (r.code !== 0) return `exited ${r.code}`;
	return null;
}

// Runs a child without blocking the caller's event loop. Resolves once the child has closed its
// streams, or immediately when it fails to start. The handoff runs inside a live agent session,
// which must keep handling events while Main's state is gathered.
function run(file: string, args: string[], opts: RunOpts = {}): Promise<RunResult> {
	const { promise, resolve } = Promise.withResolvers<RunResult>();
	const child = spawn(file, args, {
		stdio: [opts.stdin ?? "ignore", "pipe", opts.stderr ?? "pipe"],
		env: opts.env ?? process.env,
	});
	let stdout = "";
	let stderr = "";
	child.stdout?.setEncoding("utf8").on("data", chunk => {
		stdout += chunk;
	});
	child.stderr?.setEncoding("utf8").on("data", chunk => {
		stderr += chunk;
	});
	// A filter such as awk may exit before it has read all its input.
	child.stdin?.on("error", () => {});
	if (opts.stdin === "pipe") child.stdin?.end(opts.input ?? "");
	child.on("error", error => resolve({ stdout, stderr, error, code: null, signal: null }));
	child.on("close", (code, signal) => resolve({ stdout, stderr, code, signal }));
	return promise;
}

// Main's session-start preflight as one text. The CLI prints it; the session rollover handoff
// (src/core/rollover.ts) carries the same text into the new session. Children's stdout is
// collected in order, so the printed output matches the original script line for line.
// inheritStdin: the CLI passes its terminal to the children that ask the operator something;
// an agent host passes false, because its stdin is the session's input.
// stderr: the CLI lets a child's stderr reach the terminal. An agent host captures it and appends it
// after that child's stdout, because a write to the terminal would draw over the session's UI.
/** What the caller supplies for the detector run and (later phases) the daily/weekly checks. */
export interface MainStartDeps {
	/** Runs for the ledger-contradiction detector; null/absent skips what needs one. */
	source?: RunSource | null;
	/** The harness's provider report; undefined skips the harness lines and the feed. */
	providers?: ProviderStatus[] | null;
	/** Starts the adapters' quota reads; must not reject. Used only together with `providers`. */
	quota?: () => Promise<QuotaReport[]>;
	/** Episode builder (P1) for the daily labels update over labels.repos; absent skips that update. */
	episodesFor?: (cutoff: number) => Episode[];
	/** Finished task results parsed from Main's session file (the adapter's format knowledge). */
	results?: TaskResult[];
	/** Runs `neurastream doctor` and returns its combined output; absent omits the doctor body. */
	doctor?: () => Promise<string> | string;
}

// Real-time detectors at main-start (plan 20261022_2330 P3): best effort, logged, never thrown.
function runMainStartDetectors(cfg: Config, deps: MainStartDeps): void {
	if (!deps.source && !deps.results) return;
	try {
		runDetectors(cfg, { results: deps.results, runs: deps.source ? deps.source.listRuns(nowSec() - 2 * 86400) : undefined });
	} catch (err) {
		logGuard(cfg.paths.guard_log, `main-start detectors failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

export async function mainStartText(args: string[], cfg: Config, opts: { inheritStdin: boolean }, deps: MainStartDeps = {}): Promise<string> {
	const out: string[] = [];
	const say = (line: string) => out.push(`${line}\n`);
	// Started first and awaited late: a slow CLI runs beside the other checks.
	const quota = deps.quota?.();
	runMainStartDetectors(cfg, deps);
	// Config notices (legacy keys renamed or removed by loadConfig): one line each, above the sections.
	for (const n of cfg.notices) say(`notice: ${n}`);
	const h = args[0] ?? String(cfg.health.default_hours);
	const childStdin = opts.inheritStdin ? "inherit" : "ignore";
	const childStderr = opts.inheritStdin ? "inherit" : "pipe";
	// Daily metrics check and the forced weekly report (plan 20261022_2330 P4): best effort, each
	// failure logged, never thrown — the preflight must print even when a check fails.
	if (deps.source) {
		try {
			for (const i of runDailyCheck(cfg, deps.source, nowSec())) say(`incident ${i.id} [daily/${i.kind}]: ${i.summary}`);
		} catch (err) {
			logGuard(cfg.paths.guard_log, `daily check failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		try {
			for (const line of runDailyLabelsUpdate(cfg, deps, nowSec())) say(line);
		} catch (err) {
			logGuard(cfg.paths.guard_log, `daily labels update failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		try {
			const weekly = runWeeklyCheck(cfg, deps.source, nowSec());
			if (weekly) say(weekly);
		} catch (err) {
			logGuard(cfg.paths.guard_log, `weekly check failed: ${err instanceof Error ? err.message : String(err)}`);
			const due = metricsDueLine(cfg, Date.now());
			if (due) say(due);
		}
	} else {
		// Weekly self-metrics: nudge the owner's report when notes/metrics.md is missing or older than the window.
		const due = metricsDueLine(cfg, Date.now());
		if (due) say(due);
	}
	// Watcher health (plan 20261027_1430 P4): without `watch on` only quota routing gets a line. A run older
	// than 3 intervals (or never) prints NOT RUNNING and opens a watch incident; watchOnce closes it
	// again on the next successful pass.
	const watchState = watchHealth(cfg, Date.now());
	if (watchState.installed) {
		if (watchState.lastRunMin !== null && watchState.lastRunMin <= 3 * watchState.intervalMin) {
			say(`watch: last run ${watchState.lastRunMin} min ago`);
		} else {
			say(`watch: NOT RUNNING since ${watchState.lastRunAt ?? "never"}`);
			try {
				addIncident(
					cfg,
					{
						source: "watch",
						kind: "not-running",
						summary: `watcher has not run since ${watchState.lastRunAt ?? "install"} (interval ${watchState.intervalMin} min)`,
						evidence: `last watch heartbeat: ${watchState.lastRunAt ?? "none"}`,
						fingerprint: "watch:not-running",
					},
					nowSec(),
				);
			} catch (err) {
				logGuard(cfg.paths.guard_log, `watch incident failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	} else if (cfg.quota.routing_enabled) {
		say(`watch: off — quota shares go unknown ${quotaMaxAge(cfg) / 60} min after this start; run neurastream watch on`);
	}
	// WIP health (plan 20261027_1130 P5): the last snapshot and backup runs, one incident per state
	// and one post per new state; nothing prints when both are fresh and clean.
	try {
		for (const line of wipAlerts(cfg)) say(line);
	} catch (err) {
		logGuard(cfg.paths.guard_log, `wip alerts failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	say("=== machine");
	const mg = await run(bin("machine-guard", cfg), [], { stderr: "pipe" });
	const mgLines = mg.stdout.trim().split("\n");
	const mgLast = mgLines.at(-1) ?? "";
	say(mgLast);
	for (const line of mgLines) {
		if (line.startsWith("ALERT:") && line !== mgLast) say(line);
	}
	if (mg.stderr) out.push(mg.stderr.endsWith("\n") ? mg.stderr : `${mg.stderr}\n`);
	const machineCause = childCause(mg) ?? (mgLast === "OK" ? null : `no final OK${mgLast ? ` (last line: ${mgLast})` : " (empty output)"}`);
	say(loadavgLine());
	say(terminalLine(process.env));
	say("");
	say(`=== agents (last ${h}h; DIED = check its worktree, relaunch FRESH with its progress file)`);
	const ledger = await run(bin("agent-ledger", cfg), ["--hours", h], { stderr: "ignore" });
	const awk = await run(
		"awk",
		["NR==1 || /DIED/ {print; next} {ok[++n]=$0} END {for (i=1;i<=n;i++) print ok[i]}"],
		{ stdin: "pipe", input: ledger.stdout, stderr: "ignore" },
	);
	out.push(awk.stdout);
	const cap = await run(bin("agent-ledger", cfg), ["--cap"], { stderr: "ignore" });
	for (const line of cap.stdout.split("\n")) {
		if (/^(PRIORITY IDLE|FULL)/.test(line)) say(line);
	}
	// Who is rate-limited comes from live data (plan 20261025_1700 P2): printed from the running
	// code, not the installed agent-ledger bin, so a stale install cannot hide the state. The
	// harness feed (plan 20261103_0955 P3) lands first, so a block this start found is already
	// in that line, and the snapshot is saved first, so the quota lines show this start's numbers.
	// No `providers` key means a caller that has not opted in: nothing is recorded.
	if (deps.providers !== undefined) syncHarnessOut(cfg, deps.providers);
	const harnessLines = deps.providers === undefined ? [] : harnessProviderLines(cfg, deps.providers, nowSec(), await quota);
	const providers = providersLine(cfg);
	if (providers) say(providers);
	if (cfg.free_fallback.enabled && freeFallbackConfigured(cfg)) {
		const cache = await refreshFreeModelsCache(cfg); // logs a failed fetch, never throws
		const line = cache?.provider === cfg.free_fallback.provider ? freeExpiryLine(cache, cfg.free_fallback.warn_days) : null;
		if (line) say(line);
	}
	for (const line of [...quotaLines(cfg), ...harnessLines]) say(line);
	say("");
	say("=== main thread");
	const health = await run(bin("main-health", cfg), [], {
		stdin: childStdin,
		stderr: childStderr,
		env: { ...process.env, [WIP_EVIDENCE_ENV]: "1" },
	});
	out.push(health.stdout + health.stderr);
	const healthCause = childCause(health);
	const evLine = (health.stdout + health.stderr).split("\n").toReversed().find(l => l.startsWith("wip-evidence:"));
	const evStatus = evLine?.slice("wip-evidence:".length).trim().split(/\s+/, 1)[0] ?? null;
	const evDetail = evLine?.slice("wip-evidence:".length).trim().split(/\s+/).slice(1).join(" ") ?? "";
	say("");
	say("=== queue");
	const check = await run(bin("queue-check", cfg), ["--no-mr-sweep"], { stdin: childStdin, stderr: childStderr });
	out.push(check.stdout + check.stderr);
	say("");
	say("=== heavy-run lock");
	try {
		const lines = readFileSync(cfg.paths.heavy_lock, "utf8").split("\n").slice(0, 2);
		while (lines.length && lines.at(-1) === "") lines.pop();
		if (lines.length) say(lines.join("\n"));
	} catch {}
	say("=== doctor");
	if (deps.doctor) {
		try {
			const text = await deps.doctor();
			out.push(text.endsWith("\n") || text === "" ? text : `${text}\n`);
		} catch (err) {
			say(err instanceof Error ? err.message : String(err));
		}
	}
	let sweepUntracked: string[] = [];
	let sweepSkips: string[] = [];
	let sweepFail = false;
	let sweepErr: string | null = null;
	try {
		const sweep = mrSweep({ paths: cfg.paths });
		sweepFail = sweep.fail;
		sweepUntracked = sweep.mrs.filter(m => !m.tracked).map(m => m.token);
		sweepSkips = sweep.lines.filter(l => l.startsWith("mr-sweep: skipped"));
		if (sweep.lines.length) {
			say("=== mr-sweep");
			for (const line of sweep.lines) say(line);
		}
	} catch (err) {
		sweepErr = err instanceof Error ? err.message : String(err);
		say("mr-sweep: skipped (forge unreachable)");
	}
	// Separate outcomes (plan 20261213_0204 P1): only confirmed success discharges a check;
	// successful siblings stay discharged. Appended after doctor and sweep for CLI and handoff.
	say("=== check outcomes");
	say(machineCause ? `check machine: failed (${machineCause}) — run machine-guard` : "check machine: ok");
	if (healthCause) say(`check wip: unknown (main-health ${healthCause}) — run wip-check once`);
	else if (!evLine) say("check wip: unknown (main-health gave no WIP evidence) — run wip-check once");
	else if (evStatus === "ok") say("check wip: ok");
	else if (evStatus === "over-limit") say("check wip: over limit — reduce WIP before new work");
	else say(`check wip: unknown (${evDetail || "no WIP evidence"}) — run wip-check once`);
	const queueCause = childCause(check);
	say(queueCause ? `check queue: failed (${queueCause}) — run queue-check --no-mr-sweep` : "check queue: ok");
	if (sweepErr) say(`check sweep: unknown (sweep failed: ${sweepErr}) — check forge access, then rerun main-start`);
	else if (sweepFail) say(`check sweep: failed (untracked MR ${sweepUntracked.join(", ") || "listed above"}) — name the MR in an open plan or mark it ignored with a reason`);
	else if (sweepSkips.length) say(`check sweep: unknown (${sweepSkips.join("; ")}) — restore forge CLI and auth, then rerun main-start`);
	else say("check sweep: ok");
	return out.join("");
}

export async function mainStart(args: string[], cfg: Config, deps: MainStartDeps = {}): Promise<number> {
	process.stdout.write(await mainStartText(args, cfg, { inheritStdin: true }, deps));
	return 0;
}

// The terminal the session runs in, from the environment alone (TERM is "dumb" under a harness, so it is not used).
// What the terminal can do (images, links) is not claimed: only its name is.
export function terminalLine(env: NodeJS.ProcessEnv): string {
	const prog = env.TERM_PROGRAM
		? `${env.TERM_PROGRAM}${env.TERM_PROGRAM_VERSION ? ` ${env.TERM_PROGRAM_VERSION}` : ""}`
		: env.KITTY_WINDOW_ID ? "kitty"
		: env.ALACRITTY_WINDOW_ID || env.ALACRITTY_SOCKET ? "alacritty"
		: env.WT_SESSION ? "windows-terminal" : "unknown";
	return `terminal: ${prog}${env.XDG_SESSION_TYPE ? `, ${env.XDG_SESSION_TYPE}` : ""}`;
}

// Due line for the weekly self-metrics report; null when notes/metrics.md is fresh.
export function metricsDueLine(cfg: Config, nowMs: number): string | null {
	const reportFile = join(cfg.paths.notes, "metrics.md");
	const stamp = existsSync(reportFile) ? statSync(reportFile).mtime : null;
	if (stamp && nowMs - stamp.getTime() <= cfg.metrics.report_days * 86400 * 1000) return null;
	const last = stamp ? stamp.toISOString().slice(0, 10) : "never";
	return `metrics: report due (last: ${last}) — neurastream writes the report itself and the worst metric becomes an incident; plan or dismiss that incident`;
}

// ---- daily and weekly, forced (plan 20261022_2330 P4) ----

const DAY = 86400;

function dailyStateFile(cfg: Config): string {
	return join(cfg.paths.queue_state, "incidents-daily.json");
}

function fmtMetric(v: number | null): string {
	return v === null ? "n/a" : v >= 10 ? String(Math.round(v)) : v.toFixed(2);
}

/** Where the expensive detector inputs come from: the harness adapter's session readers
 *  (src/adapters/<harness>; core never imports one — the caller hands the seam in). */
export interface DetectorSeam {
	runSource(cfg: Config): RunSource;
	completedResults(cfg: Config): TaskResult[];
	/** D8 input. A seam without it gives the detectors no main events, so D8 stays silent. */
	mainEvents?(cfg: Config): TraceEvent[];
}

/**
 * The gather the prompt-time detectors and the watcher (src/core/watch.ts) share: fresh
 * completed task-results, the last two days of ledger runs and the guard-log blocks — read
 * only when runDetectorsGated's scan gate opens (incidents.scan_interval_sec).
 */
export function defaultGather(cfg: Config, seam: DetectorSeam): () => GatedInputs {
	return () => ({
		results: seam.completedResults(cfg),
		runs: seam.runSource(cfg).listRuns(nowSec() - 2 * 86400),
		blocks: readBlocks(cfg),
		mainEvents: seam.mainEvents?.(cfg) ?? [],
	});
}

/**
 * Real-time incident detectors (plan 20261022_2330 P3) at Main's prompt and after each Main bash
 * result, plus the once-per-day metrics check (P4, retried until it marks the day). The cheap
 * detectors (D2 bash, D4 prompt) run on every call; D1/D3 and their inputs — Main's session
 * file, the ledger runs, both guard logs — are gathered behind the scan interval
 * (incidents.scan_interval_sec, see runDetectorsGated). Best effort: a failed check is logged,
 * never thrown.
 */
export function mainDetectors(cfg: Config, seam: DetectorSeam, extra: { prompt?: string; bash?: { command: string; output: string } }): void {
	try {
		runDetectorsGated(cfg, extra, defaultGather(cfg, seam));
		runDailyCheck(cfg, seam.runSource(cfg), nowSec());
	} catch (err) {
		logGuard(cfg.paths.guard_log, `incident detectors failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * Once per calendar day (state file in queue_state), at the first main-start or Main
 * before_agent_start: M1-M5 for the last 24h against the mean of the 7 days before; each metric
 * worse by ≥ incidents.daily_worse_pct and above its floor opens a daily incident. Returns the
 * incidents opened; [] when today is already checked. The day is marked only after the check
 * ran, so a failed check is retried at the next event.
 */
export function runDailyCheck(cfg: Config, source: RunSource, now: number): IncidentView[] {
	const today = strftime(now, "%Y-%m-%d");
	const file = dailyStateFile(cfg);
	try {
		const st = JSON.parse(readFileSync(file, "utf8")) as { date?: string };
		if (st.date === today) return [];
	} catch {}
	const inp = {
		runs: source.listRuns(now - 8 * DAY),
		events: [...readEvents(cfg), ...readMetricEvents(cfg)],
	};
	const out: IncidentView[] = [];
	for (const c of dailyChecks(cfg, inp, readBlocks(cfg), now)) {
		if (!worseThanMean(c, cfg.incidents.daily_worse_pct)) continue;
		const { incident } = addIncident(
			cfg,
			{
				source: "daily",
				kind: "daily-regression",
				summary: `${c.label} regressed: ${fmtMetric(c.cur)} last 24h vs ${fmtMetric(c.mean)}/day over the 7 days before (floor ${fmtMetric(c.floor)})`,
				evidence: `${c.label}: last 24h ${fmtMetric(c.cur)} vs 7-day daily mean ${fmtMetric(c.mean)}`,
				fingerprint: `daily:${c.key}:${today}`,
			},
			now,
		);
		logGuard(cfg.paths.guard_log, `incident ${incident.id} [daily/${incident.kind}] opened: ${incident.summary}`);
		out.push(incident);
	}
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify({ date: today })}\n`);
	return out;
}

function labelsUpdateStateFile(cfg: Config): string {
	return join(cfg.paths.queue_state, "labels-update-daily.json");
}

/**
 * Once per calendar day, the P5 labels update for each repo in labels.repos (default []): new
 * episodes labelled, flips found and their work-turned-bad incidents opened. A repo is marked
 * done only after its update ran without throwing, so a failed repo retries at the next
 * main-start. Returns the report lines for the main-start text; [] with no repos configured.
 */
export function runDailyLabelsUpdate(cfg: Config, deps: MainStartDeps, now: number): string[] {
	if (cfg.labels.repos.length === 0 || !deps.episodesFor || !deps.source) return [];
	const today = strftime(now, "%Y-%m-%d");
	const file = labelsUpdateStateFile(cfg);
	let done = new Set<string>();
	try {
		const st = JSON.parse(readFileSync(file, "utf8")) as { date?: string; repos?: string[] };
		if (st.date === today && Array.isArray(st.repos)) done = new Set(st.repos);
	} catch {}
	const out: string[] = [];
	for (const repo of cfg.labels.repos) {
		if (done.has(repo)) continue;
		try {
			const r = updateLabels(cfg, repo, {
				episodesFor: deps.episodesFor,
				events: readEvents(cfg),
				runs: deps.source.listRuns(now - cfg.labels.episode_days * DAY, { subOnly: true }),
			}, now);
			const n = r.labels.length + r.imported.length + r.flips.length;
			out.push(n > 0
				? `labels update ${repo}: ${n} new line(s), ${r.flips.length} flip(s)`
				: `labels update ${repo}: up to date`);
			done.add(repo);
		} catch (err) {
			out.push(`labels update ${repo} failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify({ date: today, repos: [...done] })}\n`);
	return out;
}

/**
 * When the weekly report is due, the code writes notes/metrics.md itself (as `metrics report`
 * does) and the worst ranked metric becomes an incident (source "weekly"). Returns the due line
 * for the main-start text — the incident id where "propose ONE rule change" used to be — and ""
 * while the report is fresh. Best effort: a failed write returns the plain due line.
 */
export function runWeeklyCheck(cfg: Config, source: RunSource, now: number): string {
	const due = metricsDueLine(cfg, now * 1000);
	if (!due) return "";
	const last = /\(last: ([^)]+)\)/.exec(due)?.[1] ?? "never";
	try {
		const rep = buildReport(cfg, source, cfg.metrics.report_days, now);
		mkdirSync(cfg.paths.notes, { recursive: true });
		writeFileSync(join(cfg.paths.notes, "metrics.md"), rep.md);
		for (const n of rep.noisy) {
			const { incident: noisy } = addIncident(
				cfg,
				{
					source: "weekly",
					kind: n.kind,
					summary: n.summary,
					evidence: n.evidence,
					fingerprint: `noisy:${n.detector}:${strftime(now, "%Y%m%d")}`,
				},
				now,
			);
			logGuard(cfg.paths.guard_log, `incident ${noisy.id} [weekly/${noisy.kind}] opened: ${noisy.summary}`);
		}
		const w = rep.worst;
		if (!w || w.change === null) {
			return `metrics: report due (last: ${last}) — wrote ${join(cfg.paths.notes, "metrics.md")}; no ranked metric moved this window`;
		}
		const pct = `${w.change >= 0 ? "+" : ""}${w.change.toFixed(1)}%`;
		const { incident } = addIncident(
			cfg,
			{
				source: "weekly",
				kind: "weekly-regression",
				summary: `${w.name} is the worst mover this report: ${pct} (${fmtMetric(w.cur)} vs ${fmtMetric(w.prev)})`,
				evidence: `${w.name}: ${fmtMetric(w.cur)} this window vs ${fmtMetric(w.prev)} the window before (${pct})`,
				fingerprint: `weekly:${w.key}:${strftime(now, "%Y%m%d")}`,
			},
			now,
		);
		logGuard(cfg.paths.guard_log, `incident ${incident.id} [weekly/${incident.kind}] opened: ${incident.summary}`);
		return (
			`metrics: report due (last: ${last}) — wrote ${join(cfg.paths.notes, "metrics.md")}; worst metric ${w.name} is incident ${incident.id}: ` +
			`plan it (\`neurastream incident plan ${incident.id} <plan.md>\`) or dismiss it (\`neurastream incident dismiss ${incident.id} --why "<text>"\`)`
		);
	} catch (err) {
		return `metrics: report due (last: ${last}) — the report write failed: ${err instanceof Error ? err.message : String(err)}`;
	}
}
