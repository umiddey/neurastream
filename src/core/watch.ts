// The watcher (plan 20261027_1430 P2, replaces live_recheck P5d): one pass over the job
// heartbeats (P1), the failed user units and the gated incident detectors — with or without a
// Main session open. Every problem folds into the incident store with source "watch" and a
// fingerprint per job+state, so a still-failing job dedupes into one open incident and a new
// failure after recovery opens a fresh one; a watch incident whose problem is gone is closed
// again via dismissIncident. Each NEW incident also posts one ⚠ message (P3) through the
// injected notifier — the watcher pushes, it never restarts a service or edits plans. The
// clock, the unit lister, the detector gather and the notifier are injected: tests touch only a
// temp queue_state, never a real home, network or service manager.
// CI (P6b, ci.ts) adds four checks per repo of an active plan: a red default branch (ci-red-main),
// a red open MR past watch.ci_red_hours (ci-red-mr), M3 `ci` for every newly merged MR, and a
// `ci-flaky` metric when a commit goes red then green.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import type { Config } from "./config.ts";
import type { Run, RunSource } from "./adapter.ts";
import { rankedWorkerModels, readEvents } from "./agent-score.ts";
import { strftime } from "./clock.ts";
import { readBeats, type Heartbeat } from "./heartbeat.ts";
import { runDetectorsGated, suppressedByLevel, type GatedInputs } from "./incident-detectors.ts";
import { log, readStaffingEntries } from "./guards.ts";
import { appendMetric, ciMerges, inWindow, readBlocks, readMetricEvents, reasonKey, windows, type Window } from "./metrics.ts";
import { notifyProviders, waitingOwnerMessages } from "./notify.ts";
import { addIncident, dismissIncident, openIncidents, readIncidents, type IncidentView } from "./incidents.ts";
import { tryLock } from "./file-lock.ts";
import { m7, rowsOf, silentFailures, snap } from "./report.ts";
import { loadKnownSecrets, redactSecrets } from "./secret-redact.ts";
import { ciScan } from "./ci.ts";
import type { QueuePaths } from "./queue/lib.ts";
import type { CommandRunner } from "./mr-sweep.ts";
import type { ReleaseTag } from "./results.ts";
import { levelFor, readLevels, writeLevels, type Level, type RuleLevels } from "./rule-levels.ts";
import { decideStep, nextBar, scoreGuards, scoreKinds, TUNER } from "./rule-tuning.ts";
import { nextEligibleWorker, type StallAdvice, type WorkerStall } from "./worker-intervention.ts";

/** One failed user unit, as the lister reports it. */
export interface FailedUnit {
	/** Unit name as the service manager spells it, e.g. wip-backup.service. */
	name: string;
	/** The unit's last error line; "" or undefined when the journal cannot be read. */
	error?: string;
}

/** Reads the failed user units. Production: systemUnitLister; tests inject their own. */
export type UnitLister = () => FailedUnit[];
/** Owner-attention classes (plan 20261213_0502 P1): urgent/blocking post now, routine is
 *  budgeted into the daily digest, decisions stay owner questions (M8), recovered items only
 *  live in incident history, and unknown kinds keep today's delivery. */
export type AttentionClass = "urgent" | "blocking" | "decision" | "recovered" | "routine" | "unknown";
const URGENT_KINDS = { "beat-failed": true, "unit-failed": true, "ci-red-main": true } as const;
const BLOCKING_KINDS = { "ci-red-mr": true, "release-regression": true } as const;
const ROUTINE_KINDS = { "beat-stale": true } as const;
export function classifyAttention(kind: string): AttentionClass {
	if (Object.hasOwn(URGENT_KINDS, kind)) return "urgent";
	if (Object.hasOwn(BLOCKING_KINDS, kind)) return "blocking";
	if (Object.hasOwn(ROUTINE_KINDS, kind)) return "routine";
	return "unknown";
}
export interface AttentionReport {
	counts: { urgent: number; blocking: number; decision: number; recovered: number; routine: number; unknown: number };
	deferred: IncidentView[];
	recovered: string[];
	decisions: number;
	/** Grouped reasons this pass (plan 20261213_0502 P2/P3): common-link groups with every
	 *  incident id, exposed for the 5A UI without new storage. Empty when the budget is off. */
	groups: { key: string; ids: string[]; reason: string }[];
	/** Digest outcome this pass (P3): off, none, not-due, locked, queued (handed off, not yet
	 *  confirmed), or failed. Confirmation lands later as an attention-digest-sent metric. */
	digest: string;
}
/** Per-pass shared attention budget (P2): watch, rule and release notices charge it once per post. */
export interface AttentionBudget {
	charged: number;
}
/** The rule/release notice sender under the shared budget: off = today's direct send; on, a
 *  notice past the per-run cap is recorded as attention-deferred-notice for the P3 digest. */
export function budgetedNotify(cfg: Config, send: (text: string) => void, budget: AttentionBudget, now: number): (text: string) => void {
	return text => {
		const clean = cfg.secrets.redact ? redactSecrets(text, loadKnownSecrets(cfg), cfg.secrets.extra_patterns).text : text;
		if (!cfg.watch.attention_enabled) { send(clean); return; }
		if (notifyProviders(cfg).length === 0) return;
		if (budget.charged >= cfg.watch.max_posts_per_run) {
			appendMetric(cfg, { type: "attention-deferred-notice", text: clean, ts: now });
			return;
		}
		budget.charged++;
		send(clean);
	};
}
/** Lock file serializing digest sends across overlapping watch ticks (P3). */
export function digestLockPath(cfg: Config): string {
	return join(cfg.paths.queue_state, "watch-digest.lock");
}
/** Pending incidents grouped by their common link (P3): the same grouped reasons 5A reads. */
export function groupAttentionIncidents(views: IncidentView[]): { key: string; ids: string[]; reason: string }[] {
	const out: { key: string; ids: string[]; reason: string }[] = [];
	for (const v of views) {
		const key = v.group ?? v.fingerprint;
		const g = out.find(x => x.key === key);
		if (g) g.ids.push(v.id); else out.push({ key, ids: [v.id], reason: classifyAttention(v.kind) });
	}
	return out;
}
function digestLocal(now: number, tz: string): { date: string; minutes: number } {
	const parts = Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(now * 1000));
	const get = (t: string): string => parts.find(p => p.type === t)?.value ?? "";
	return { date: `${get("year")}-${get("month")}-${get("day")}`, minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")) };
}
/** The daily digest is due on the first pass at/after digest_time in digest_tz whose local
 *  date has no confirmed attention-digest-sent metric. Missed days collapse into this one
 *  digest (bounded catch-up); a clock moved back before the time is simply not due. */
export function digestDue(cfg: Config, now: number): { due: boolean; date: string } {
	const local = digestLocal(now, cfg.watch.digest_tz);
	const hm = cfg.watch.digest_time.split(":");
	const atOrAfter = local.minutes >= Number(hm[0] ?? 0) * 60 + Number(hm[1] ?? 0);
	const sent = readMetricEvents(cfg).some(e => (e.type === "attention-digest-sent" ? e.date === local.date : false));
	return { due: atOrAfter ? !sent : false, date: local.date };
}
/** One redacted digest of everything deferred since the last confirmed digest, sent through
 *  the same notify seam. Queued is not confirmed: only a notifier promise resolving with
 *  posted results (postReply shape) or true records attention-digest-sent; anything else is
 *  retried on the next due pass. Overlapping ticks serialize on the digest file lock. */
function maybeSendDigest(cfg: Config, notify: WatchDeps["notify"], now: number, hasProvider: boolean): string {
	if (!cfg.watch.attention_enabled) return "off";
	if (!hasProvider) return "none";
	const due = digestDue(cfg, now);
	if (!due.due) return "not-due";
	const held = tryLock(digestLockPath(cfg));
	if (!held) return "locked";
	try {
		const events = readMetricEvents(cfg);
		const sentIds: string[] = [];
		let lastSentTs = 0;
		for (const e of events) {
			if (e.type !== "attention-digest-sent") continue;
			if (Number(e.ts) > lastSentTs) lastSentTs = Number(e.ts);
			const ids = Array.isArray(e.incidents) ? e.incidents : [];
			for (const id of ids) sentIds.push(String(id));
		}
		const views = readIncidents(cfg);
		const pending: IncidentView[] = [];
		const seenIds: string[] = [];
		for (const e of events) {
			if (e.type !== "attention-deferred") continue;
			if (Number(e.ts) > lastSentTs) {
				const id = String(e.incident ?? "");
				const skip = id === "" ? true : (seenIds.includes(id) ? true : sentIds.includes(id));
				if (!skip) {
					seenIds.push(id);
					const v = views.find(x => x.id === id);
					if (v) { if (!v.resolution) pending.push(v); }
				}
			}
		}
		const notices = events.filter(e => e.type === "attention-deferred-notice").filter(e => Number(e.ts) > lastSentTs).map(e => String(e.text ?? ""));
		if (pending.length === 0) { if (notices.length === 0) return "none"; }
		const lines: string[] = [`📰 daily digest ${due.date} — attention budget`];
		for (const g of groupAttentionIncidents(pending)) lines.push(`group ${g.key} [${g.reason}]: ${g.ids.join(", ")}`);
		for (const v of pending) lines.push(`- ${v.id} [${v.kind}] ${v.summary}`);
		for (const t of notices) lines.push(`- notice: ${t}`);
		const joined = lines.join("\n");
		const clean = cfg.secrets.redact ? redactSecrets(joined, loadKnownSecrets(cfg), cfg.secrets.extra_patterns).text : joined;
		const ids = pending.map(v => v.id);
		let out: unknown;
		try {
			out = notify(clean);
		} catch (err) {
			log(cfg.paths.guard_log, `watch digest failed for ${due.date}: ${err instanceof Error ? err.message : String(err)}`);
			return "failed";
		}
		let thenable = false;
		if (out) {
			if (typeof out === "object" || typeof out === "function") {
				if ("then" in out) thenable = typeof out.then === "function";
			}
		}
		if (!thenable) {
			log(cfg.paths.guard_log, `watch digest queued (unconfirmed) for ${due.date}: ${ids.length} incident(s)`);
			return "queued";
		}
		Promise.resolve(out).then(
			rs => {
				const ok = rs === true ? true : (Array.isArray(rs) ? rs.every(r => {
					if (typeof r === "object") {
						if (r !== null) {
							if ("posted" in r) return r.posted === true;
						}
					}
					return false;
				}) : false);
				if (ok) appendMetric(cfg, { type: "attention-digest-sent", date: due.date, incidents: ids, ts: now });
				else log(cfg.paths.guard_log, `watch digest unconfirmed for ${due.date}: provider did not confirm`);
			},
			() => log(cfg.paths.guard_log, `watch digest unconfirmed for ${due.date}: send rejected`),
		);
		return "queued";
	} finally {
		held.release();
	}
}

/** The last error-looking line of a unit's user journal, or "" when none is readable. */
function lastErrorLine(unit: string): string {
	try {
		const r = spawnSync("journalctl", ["--user", "-u", unit, "-n", "200", "--no-pager", "-o", "cat"], { encoding: "utf8", timeout: 30000, env: process.env });
		if (r.status !== 0 || !r.stdout) return "";
		const lines = r.stdout.split("\n").filter(l => l.trim());
		for (let i = lines.length - 1; i >= 0; i--) {
			if (/fail|error|exit-code|exception|fatal|panic|denied|timeout/i.test(lines[i]!)) return lines[i]!.slice(0, 200);
		}
		return "";
	} catch {
		return "";
	}
}

/** Production lister: failed systemd user units, read-only. launchd keeps no failed state to
 *  list; the timer side of the service-manager seam is P4. A missing or erroring manager (no
 *  user bus, non-Linux box) lists nothing — a watcher must not crash for lack of systemd. */
export const systemUnitLister: UnitLister = () => {
	let names: string[] = [];
	try {
		const r = spawnSync("systemctl", ["--user", "list-units", "--state=failed", "--no-legend", "--no-pager"], { encoding: "utf8", timeout: 30000, env: process.env });
		if (r.status !== 0 || !r.stdout) return [];
		names = r.stdout.split("\n").map(l => l.trim().split(/\s+/)[0] ?? "").filter(n => n.includes("."));
	} catch {
		return [];
	}
	return names.map(name => ({ name, error: lastErrorLine(name) }));
};

/** Injectable seams of one watch run. */
export interface WatchDeps {
	/** Unix seconds "now"; injected so tests control the staleness windows. */
	now: () => number;
	/** The failed user units; injected so tests never touch a service manager. */
	listUnits: UnitLister;
	/** Expensive detector inputs; the same gather mainDetectors uses (src/core/main-start.ts). */
	gather: () => GatedInputs;
	/** Stalled active implementers for this pass (worker-intervention P1); absent reads as none. */
	stalls?: () => WorkerStall[];
	/** The chat notifier, e.g. a fire-and-forget postReply — injected so tests never post for
	 *  real. Called at most watch.max_posts_per_run times per run plus one overflow line, and
	 *  only when a notify provider is configured. It may return a promise (the digest awaits
	 *  its posted results to confirm delivery); a plain void return reads as queued-only. */
	notify: (text: string) => unknown;
	/** The forge CLI runner the CI check uses (mr-sweep's CommandRunner), so tests never run glab or gh. */
	runner: CommandRunner;
	/** The active plans: the CI check reads their repos and the MRs they name. */
	plans: () => { file: string; repo: string; text: string }[];
	/** Plan files held back from ci-red-mr: a running agent right now (a timer run passes timerStaffedPlans, the spawn record). `now` is this pass's clock. */
	staffed: (now: number) => string[];
	/** Run data for the release verdict (P11): Main tool calls and run costs per window. Absent — the caller has no session source — and no verdicts happen. */
	source?: RunSource;
	/** The self repo's `v*` tags (results.ts gatherTags, handed in by the CLI). Absent or empty — no verdicts. */
	tags?: ReleaseTag[];
}

export interface WatchReport {
	/** Incidents this run opened (first sighting). */
	opened: IncidentView[];
	/** Open incidents this run re-sighted (count and last seen updated, no new incident). */
	deduped: IncidentView[];
	/** Open watch incidents whose problem is gone — dismissed by this run. */
	closed: IncidentView[];
	/** Incidents the gated detectors folded themselves (their own sources and kinds). */
	detectors: IncidentView[];
	/** Owner messages that first crossed notify.answer_within_min this pass (M8, P9). */
	ownerWaits: number;
	/** Attention-budget routing of this pass (plan 20261213_0502): class counts, routine items
	 *  deferred to the digest this pass, recovered ids, and owner-decision count. */
	attention: AttentionReport;
}

/** One problem the watcher found: exactly one addIncident input plus the fields its ⚠ post
 *  needs — the job it is about, when it happened, and the first error line. */
interface WatchProblem {
	fingerprint: string;
	group?: string;
	kind: string;
	/** The job or unit the problem is about: the post's subject. */
	job: string;
	/** When it happened: the heartbeat time, or the run time when there is none. */
	at: string;
	/** The first error line (a heartbeat detail or a journal line, already cut to 200). */
	line: string;
	summary: string;
	evidence: string;
}

/** (a) heartbeats with ok:false — every job, listed in watch.expect or not. Then (b) stale
 *  heartbeats: only jobs listed in watch.expect are expected to beat at all, and only while
 *  healthy — a failed beat is already reported by (a), one incident per job and state. */
function beatProblems(cfg: Config, beats: Record<string, Heartbeat>, now: number): WatchProblem[] {
	const out: WatchProblem[] = [];
	for (const name of Object.keys(beats).toSorted()) {
		const hb = beats[name]!;
		if (hb.ok) continue;
		const detail = hb.detail || "no detail";
		out.push({
			fingerprint: `watch:beat-failed:${name}`,
			group: `watch:beat-failed:${name}`,
			kind: "beat-failed",
			job: name,
			at: hb.at,
			line: detail,
			summary: `${name} heartbeat failed: ${detail}`,
			evidence: `heartbeat at ${hb.at}: ${detail}`,
		});
	}
	for (const [name, hours] of Object.entries(cfg.watch.expect)) {
		const hb = beats[name];
		if (!hb) {
			out.push({
				fingerprint: `watch:beat-stale:${name}`,
				group: `watch:beat-stale:${name}`,
				kind: "beat-stale",
				job: name,
				at: new Date(now * 1000).toISOString(),
				line: `no heartbeat ever (watch.expect ${hours}h)`,
				summary: `${name}: no heartbeat ever (watch.expect ${hours}h)`,
				evidence: `listed in watch.expect (${hours}h), no heartbeats/${name}.json`,
			});
			continue;
		}
		if (!hb.ok) continue;
		const ageH = (now - Date.parse(hb.at) / 1000) / 3600;
		if (!(ageH > hours)) continue;
		out.push({
			fingerprint: `watch:beat-stale:${name}`,
			group: `watch:beat-stale:${name}`,
			kind: "beat-stale",
			job: name,
			at: hb.at,
			line: `last beat ${Math.round(ageH * 10) / 10}h ago, expect ${hours}h`,
			summary: `${name} heartbeat stale: last beat ${Math.round(ageH * 10) / 10}h ago, expect ${hours}h`,
			evidence: `heartbeat at ${hb.at} (watch.expect: ${hours}h)`,
		});
	}
	return out;
}

/** The one recommendation text per advice kind (P2): what Main should do, with no raw tool content. */
function stallAdviceText(advice: StallAdvice): string {
	if (advice === "missing-context") return "give it the missing context or files, then let it continue";
	if (advice === "too-broad") return "split the phase smaller or point it at the exact files";
	if (advice === "diagnostic-review") return "stop and diagnose the repeated failure before more calls";
	return "reassign the phase to another worker";
}

/** (d) stalled workers (worker-intervention P1/P2): one watch problem per stalled attempt; absent from a later pass (progress or exit) closes it via recovery. Counts only, never raw tool content. */
function stallProblems(stalls: WorkerStall[], now: number, handoff: (s: WorkerStall) => string): WatchProblem[] {
	const at = new Date(now * 1000).toISOString();
	return stalls.map(s => {
		const counts = `${s.bad} bad calls in last ${s.windowCalls}, ${s.failures} failures, ${s.refusals} refusals, ${s.calls}/${s.cap} calls (${s.remaining} left)`;
		const advice = `${s.advice}: ${stallAdviceText(s.advice)}`;
		const extra = handoff(s);
		return {
			fingerprint: `watch:worker-stall:${s.attempt}`,
			kind: "worker-stall",
			job: s.agent,
			at,
			line: `${counts}; ${advice}${extra ? `; ${extra}` : ""}`,
			summary: `${s.agent} stalled (${s.advice}): ${counts} — ${stallAdviceText(s.advice)}${extra ? `; ${extra}` : ""}`,
			evidence: `${counts}; ${advice}${extra ? `; ${extra}` : ""}; attempt ${s.attempt}${s.plan ? `; plan ${s.plan}` : ""}`,
		};
	});
}

/** (c) failed units from the injected lister, filtered by the watch.units globs. */
function unitProblems(cfg: Config, listUnits: UnitLister, now: number): WatchProblem[] {
	const globs = cfg.watch.units.map(p => new Glob(p));
	const out: WatchProblem[] = [];
	for (const unit of listUnits()) {
		if (!globs.some(g => g.match(unit.name))) continue;
		const err = unit.error || "state failed";
		out.push({
			fingerprint: `watch:unit-failed:${unit.name}`,
			group: "watch:failed-units",
			kind: "unit-failed",
			job: unit.name,
			at: new Date(now * 1000).toISOString(),
			line: err,
			summary: `${unit.name} unit failed: ${err}`,
			evidence: `failed user unit (watch.units: ${cfg.watch.units.join(", ")}); last error line: ${err}`,
		});
	}
	return out;
}

/** One watcher pass: heartbeats, failed units, CI, gated detectors, release verdicts — in that order. */
export function watchOnce(cfg: Config, deps: WatchDeps): WatchReport {
	const now = deps.now();
	const ci = ciScan(cfg, { run: deps.runner, now, plans: deps.plans(), staffed: deps.staffed(now) });
	for (const s of ci.skipped) log(cfg.paths.guard_log, `ci: skipped ${s}`);
	if (ci.recorded) log(cfg.paths.guard_log, `ci: recorded M3 for ${ci.recorded} merged MR(s)`);
	if (ci.flaky) log(cfg.paths.guard_log, `ci: recorded ${ci.flaky} flaky commit(s)`);
	const stalls = deps.stalls?.() ?? [];
	let stallRuns: Run[] = [];
	try { stallRuns = deps.source ? deps.source.listRuns(now - 172800) : []; } catch { stallRuns = []; }
	let ranked: string[] | undefined;
	try { ranked = deps.source ? rankedWorkerModels(cfg, deps.source) : undefined; } catch { ranked = undefined; }
	const handoff = (s: WorkerStall): string => s.advice === "reassignment" ? nextEligibleWorker(cfg, s, { runs: stallRuns, now, ranked, current: stalls }).text : "";
	const problems = [...beatProblems(cfg, readBeats(cfg), now), ...unitProblems(cfg, deps.listUnits, now), ...stallProblems(stalls, now, handoff), ...ci.problems];
	// A ci-red-mr a staffed plan held back is still red: it stays open, it is not dismissed as recovered.
	const current = new Set([...problems.map(p => p.fingerprint), ...ci.held]);

	// Recovery first, so a problem that recovers and re-fails between two runs opens a new
	// incident instead of sighting the old one: dedup counts open incidents only. Views are
	// re-read after the dismissals: a pushed pre-dismissal view would carry resolution null
	// (IncidentView's "open" marker) for an incident this run just closed.
	const closedIds: string[] = [];
	for (const inc of openIncidents(cfg)) {
		// A release-regression incident (P11) is a finding, not a live problem: a later run seeing
		// nothing is not a recovery — Main plans or dismisses it.
		if (inc.source !== "watch" || inc.kind === "release-regression" || current.has(inc.fingerprint)) continue;
		const subject = inc.fingerprint.split(":").slice(2).join(":") || inc.kind;
		const refusal = dismissIncident(cfg, inc.id, `watch: recovered — ${subject} healthy again (watch run ${new Date(now * 1000).toISOString()})`);
		if (refusal) {
			log(cfg.paths.guard_log, `watch recovery refused for ${inc.id}: ${refusal}`);
			continue;
		}
		log(cfg.paths.guard_log, `incident ${inc.id} [watch/${inc.kind}] closed: recovered`);
		closedIds.push(inc.id);
	}
	const closed: IncidentView[] = [];
	if (closedIds.length) {
		const views = readIncidents(cfg);
		for (const id of closedIds) {
			const v = views.find(i => i.id === id);
			if (v) closed.push(v);
		}
	}

	const opened: IncidentView[] = [];
	const deduped: IncidentView[] = [];
	const deferred: IncidentView[] = [];
	const groupsReport: { key: string; ids: string[]; reason: string }[] = [];
	const budget: AttentionBudget = { charged: 0 };
	type PostEntry = { key: string; text: string; incident: IncidentView; cls: AttentionClass };
	const entries: PostEntry[] = [];
	const counts = { urgent: 0, blocking: 0, decision: 0, recovered: closedIds.length, routine: 0, unknown: 0 };
	const hasProvider = notifyProviders(cfg).length > 0;
	const routineFrom = now - cfg.watch.routine_window_min * 60;
	let routinePosted = readMetricEvents(cfg).filter(e => e.type === "attention-routine-post").filter(e => inWindow(Number(e.ts), { from: routineFrom, to: now + 1 })).length;
	for (const p of problems) {
		if (suppressedByLevel(cfg, p.kind, p.summary)) continue;
		const { incident, deduped: seen } = addIncident(
			cfg,
			{ source: "watch", kind: p.kind, summary: p.summary, evidence: p.evidence, fingerprint: p.fingerprint, group: p.group },
			now,
		);
		log(cfg.paths.guard_log, `incident ${incident.id} [watch/${p.kind}]${seen ? ` sighting #${incident.count}` : " opened"}: ${p.summary}`);
		(seen ? deduped : opened).push(incident);
		if (!seen) counts[classifyAttention(p.kind)]++;
		// Push, not pull (P3): one ⚠ post per NEW incident only — a deduped sighting stays silent.
		// Attention budget (P1): a routine post past the window budget defers to the digest
		// (recorded on the metric ledger, read by P3) instead of interrupting now.
		if (!seen) {
			const text = `⚠ ${p.job}: ${p.kind} at ${p.at} — ${p.line} (incident ${incident.id})`;
			entries.push({ key: incident.group ?? p.fingerprint, text, incident, cls: classifyAttention(p.kind) });
		}
	}

	// Sending: budget off keeps today's shape exactly (one post per new incident, at most
	// watch.max_posts_per_run plus one overflow line). Budget on groups entries by their common
	// link (explicit group, else fingerprint), charges a grouped post once against the shared
	// per-run budget, applies the routine window budget per group, and always sends urgent
	// groups even past the cap. Nothing at all when no notify provider is configured (the
	// incidents still opened above). Every post goes through the same redactor postReply uses.
	const sendRedacted = (post: string): void => {
		deps.notify(cfg.secrets.redact ? redactSecrets(post, loadKnownSecrets(cfg), cfg.secrets.extra_patterns).text : post);
	};
	if (hasProvider) {
		if (!cfg.watch.attention_enabled) {
			const plain = entries.map(e => e.text);
			const overflow = plain.splice(cfg.watch.max_posts_per_run);
			if (overflow.length > 0) plain.push(`+${overflow.length} more, see \`neurastream incident list --open\``);
			for (const post of plain) sendRedacted(post);
		} else {
			const groupList: { key: string; arr: PostEntry[] }[] = [];
			for (const e of entries) {
				const g = groupList.find(x => x.key === e.key);
				if (g) g.arr.push(e); else groupList.push({ key: e.key, arr: [e] });
			}
			let overflowCount = 0;
			for (const { key, arr } of groupList) {
				const urgent = arr.some(e => e.cls === "urgent");
				const routine = arr.every(e => e.cls === "routine");
				groupsReport.push({ key, ids: arr.map(e => e.incident.id), reason: urgent ? "urgent" : (routine ? "routine" : "grouped") });
				let overBudget = false;
				if (!urgent) overBudget = budget.charged >= cfg.watch.max_posts_per_run;
				if (routine) {
					const overRoutine = routinePosted >= cfg.watch.routine_posts_per_window;
					if (overRoutine || overBudget) {
						for (const e of arr) {
							deferred.push(e.incident);
							appendMetric(cfg, { type: "attention-deferred", incident: e.incident.id, kind: e.incident.kind, fingerprint: e.incident.fingerprint, group: key, ts: now });
						}
						continue;
					}
					routinePosted++;
					appendMetric(cfg, { type: "attention-routine-post", incident: arr[0]?.incident.id ?? "", incidents: arr.map(e => e.incident.id), group: key, ts: now });
				} else if (overBudget) {
					overflowCount += arr.length;
					continue;
				}
				budget.charged++;
				const texts = arr.map(e => e.text);
				sendRedacted(arr.length === 1 ? texts[0] ?? "" : `⚠ grouped ${key} (${arr.length}):\n${texts.join("\n")}`);
			}
			if (overflowCount > 0) sendRedacted(`+${overflowCount} more, see \`neurastream incident list --open\``);
		}
	}

	// (d) the gated detectors fold their own incidents (D1/D3 behind incidents.scan_interval_sec).
	const detectors = runDetectorsGated(cfg, {}, deps.gather, now);
	// (e) P11: the release verdict — one judgment per tag whose after-window has closed and
	// whose tag has no `{type:"release-verdict"}` record on the metrics ledger yet.
	if (deps.source && deps.tags && deps.tags.length > 0) {
		releaseVerdicts(cfg, {
			now,
			tags: deps.tags,
			source: deps.source,
			notify: budgetedNotify(cfg, deps.notify, budget, now),
		});
	}
	// (e1) P5b: a WORSE rule-level verdict puts back the rule that change moved (before the daily step).
	if (deps.source) {
		ruleLevelVerdicts(cfg, { now, source: deps.source, notify: budgetedNotify(cfg, deps.notify, budget, now) });
	}
	// (e2) P4: the daily rule-tuning step, once per UTC day (the `checked` gate).
	tuneRules(cfg, now, budgetedNotify(cfg, deps.notify, budget, now));
	// (f) P9: an owner message that crossed notify.answer_within_min with no hand-back counts M8,
	// one metric per message — the ledger is the once-only marker, not per-pass state.
	let ownerWaits = 0;
	const m8Done = new Set(readMetricEvents(cfg).filter(e => e.type === "m8").map(e => String(e.id)));
	for (const m of waitingOwnerMessages(cfg, now)) {
		if (m8Done.has(m.id)) continue;
		appendMetric(cfg, { type: "m8", id: m.id, waited_sec: now - m.ts, ts: now });
		ownerWaits++;
	}
	if (ownerWaits > 0) log(cfg.paths.guard_log, `watch: M8 ${ownerWaits} owner wait(s) past notify.answer_within_min`);
	counts.decision = ownerWaits;
	const digest = maybeSendDigest(cfg, deps.notify, now, hasProvider);
	return { opened, deduped, closed, detectors, ownerWaits, attention: { counts, deferred, recovered: closedIds, decisions: ownerWaits, groups: groupsReport, digest } };
}

// ---- P4: the daily rule-tuning step (plan 20261110_1746): the levels move by the scores.

/** The one guard line for a corrupt levels file, true when the file is corrupt. The daily step and `neurastream rules` each call it once per run; readLevels never logs. */
export function noteCorruptLevels(cfg: Config, levels: RuleLevels): boolean {
	if (!levels.corrupt) return false;
	log(cfg.paths.guard_log, `rule-levels: ${join(cfg.paths.queue_state, "rule-levels.json")} is corrupt; every rule reads as block`);
	return true;
}

/** One tuner step per UTC day (the `checked` gate). A corrupt levels file is skipped with one
 * guard line and nothing written; each move is one ledger metric and one notify line. */
export function tuneRules(cfg: Config, now: number, notify: (text: string) => void): void {
	if (!cfg.tuning.enabled) return;
	const levels = readLevels(cfg);
	if (noteCorruptLevels(cfg, levels)) return;
	const today = new Date(now * 1000).toISOString().slice(0, 10);
	if (levels.checked === today) return;
	const logText = existsSync(cfg.paths.guard_log) ? readFileSync(cfg.paths.guard_log, "utf8") : "";
	const w = windows(now, cfg.tuning.window_days).cur;
	const scores = scoreKinds(readIncidents(cfg), logText, w, cfg.tuning, readMetricEvents(cfg));
	const guards = cfg.tuning.guards ? scoreGuards(cfg, now) : [];
	const oldBar = levels.tuner?.bar ?? cfg.tuning.min_fires;
	const bar = nextBar(oldBar, scores.find(s => s.kind === TUNER)?.undoRate ?? 0);
	const step = decideStep(levels, [...scores, ...guards], now, today, cfg.tuning, bar);
	writeLevels(cfg, bar === oldBar ? step.levels : { ...step.levels, tuner: { bar } });
	for (const m of step.moves) appendMetric(cfg, { type: m.probe ? "rule-probe" : "rule-level", rule: m.rule, from: m.from, to: m.to, ts: now });
	const parts = step.moves.map(m => `${m.rule} ${m.from}→${m.to}`);
	if (bar !== oldBar) parts.push(`tuner bar ${oldBar}->${bar}`);
	if (parts.length > 0) notify(`rule tuning: ${parts.join("; ")}`);
}

// ---- P5b: an undo on WORSE — a rule-level change that reads WORSE puts back the rule it moved.

const UNDO_DAY_SEC = 86_400;
const UNDO_CHANGE_TYPES = new Set(["rule-level", "rule-probe", "rule-undo"]);

/** One rule put back to the level it had before the change that moved it. */
export interface RuleUndo {
	rule: string;
	from: string;
	to: string;
}

/** Judges each rule-level change once, after its window closes (the `rule-undo-check` marker is the once-only record). On WORSE the rule that change moved goes back to the level it had before, held for window_days, if no later step has moved it and no hold is in force. Corrupt levels are skipped. */
export function ruleLevelVerdicts(cfg: Config, deps: Pick<ReleaseVerdictDeps, "now" | "source" | "notify">): RuleUndo[] {
	const levels = readLevels(cfg);
	if (levels.corrupt) return [];
	const { now } = deps;
	const holdSec = cfg.tuning.window_days * UNDO_DAY_SEC;
	const metrics = readMetricEvents(cfg);
	const changes = metrics
		.filter(e => UNDO_CHANGE_TYPES.has(String(e.type)))
		.map(e => ({ type: String(e.type), rule: String(e.rule), ts: Number(e.ts), from: e.from as Level, to: e.to as Level }));
	const judged = new Set(metrics.filter(e => e.type === "rule-undo-check").map(e => `${e.rule}@${e.change}`));
	const due = changes
		.filter(c => c.type === "rule-level" && !judged.has(`${c.rule}@${c.ts}`))
		.map(c => {
			const later = changes.filter(o => o.rule === c.rule && o.ts > c.ts).map(o => o.ts);
			return { c, end: Math.min(c.ts + holdSec, ...later) };
		})
		.filter(({ end }) => now >= end)
		.toSorted((a, b) => a.c.ts - b.c.ts);
	const rules: RuleLevels["rules"] = { ...levels.rules };
	const undos: RuleUndo[] = [];
	const today = new Date(now * 1000).toISOString().slice(0, 10);
	for (const { c, end } of due.slice(-VERDICT_MAX_PER_RUN)) {
		const before: Window = { from: c.ts - (end - c.ts), to: c.ts };
		const after: Window = { from: c.ts, to: end };
		// A change of the same rule inside the before-window makes the before reading mixed: no judgment.
		const contaminated = changes.some(o => o.rule === c.rule && o.ts >= before.from && o.ts < c.ts);
		const verdict = contaminated ? "no-before" : (judgeWindows(cfg, `rule ${c.rule}`, before, after, { source: deps.source })?.verdict ?? "no-data");
		appendMetric(cfg, { type: "rule-undo-check", rule: c.rule, change: c.ts, verdict, ts: now });
		if (verdict !== "WORSE") continue;
		// Only this change's own rule goes back, and only if no later step has moved it (its level is
		// still the one this change left) and no hold is in force.
		if (levelFor({ ...levels, rules }, c.rule) !== c.to) continue;
		const held = rules[c.rule]?.held_until;
		if (held !== undefined && held > now) continue;
		rules[c.rule] = { level: c.from, prev: c.to, date: today, held_until: now + holdSec };
		undos.push({ rule: c.rule, from: c.to, to: c.from });
		appendMetric(cfg, { type: "rule-undo", rule: c.rule, from: c.to, to: c.from, ts: now });
	}
	if (undos.length > 0) {
		writeLevels(cfg, { ...levels, rules });
		deps.notify(`rule undo (WORSE): ${undos.map(u => `${u.rule} ${u.from}→${u.to}`).join("; ")}`);
	}
	return undos;
}

// ---- P11: the release verdict — is the new version better or worse? ----

/** The inputs of one verdict pass. Tags and the run source are injected: core never runs git or
 * reads harness sessions itself. */
export interface ReleaseVerdictDeps {
	/** Unix seconds now; an after-window is closed once this passes its end. */
	now: number;
	/** The self repo's `v*` tags, oldest first. */
	tags: ReleaseTag[];
	/** Run data for the windows: Main tool calls and run costs. */
	source: RunSource;
	/** The chat notifier: one line per newly closable tag. */
	notify: (text: string) => void;
}

export type VerdictWord = "BETTER" | "WORSE" | "MIXED" | "watcher-off";

export interface ReleaseVerdict {
	tag: string;
	verdict: VerdictWord;
	/** The notify line, when one posted. */
	post: string | null;
}

/** An after-window runs from the tag to the next tag or 24 h, whichever is first (the heartbeat
 * is one overwritten file, so longer outages are not provable). */
const VERDICT_CAP_SEC = 86400;
/** At most the newest two judgable tags per pass — a first run after an outage or install must not dump a week of back catalogue (2026-11-03). */
const VERDICT_MAX_PER_RUN = 2;
/** Raw events per side a metric needs before its change is read at all — one question or one phase tick is noise (2026-11-03). */
const VERDICT_MIN_SIGNAL = 3;

/** The value per 100 Main tool calls in the window, so a busy night is not read as a worse version. */
const rate = (v: number | null, calls: number): number | null => (v === null ? null : (v * 100) / calls);

/** Percent change of one judged number from before to after; null reads "not comparable"
 * (nothing before — a counter new in this release — or a zero before value). Owner pain
 * appearing from zero is the exception: any positive after vetoes, reported as +100%. */
const pctOf = (n: VerdictNum): number | null => {
	if (n.before === null || n.after === null) return null;
	if (n.group === 1 && n.after > 0 && (n.before === 0 || n.beforeCount === 0)) return 100;
	if (n.beforeCount === 0 || n.before === 0) return null;
	return ((n.after - n.before) / n.before) * 100;
};

const isBetter = (n: VerdictNum, pct: number): boolean => (n.group === 5 ? pct > 0 : pct < 0);

/** Phases ticked in the window: a scored accept or validate names the plan and phase it
 * finished (the only time series the ledger holds for output). */
const phasesTicked = (cfg: Config, w: Window): number => new Set(readEvents(cfg).filter(e => (e.type === "accept" || e.type === "validate") && inWindow(Number(e.ts), w)).map(e => `${String(e.plan)}/${String(e.phase)}`)).size;

/** Dot-version compare for the launcher's version-change events: "0.2.9" < "0.2.10". */
function verCompare(a: string, b: string): number {
	const pa = a.split(".").map(p => Number.parseInt(p, 10) || 0);
	const pb = b.split(".").map(p => Number.parseInt(p, 10) || 0);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

/** Was the incident alive at some point of the window: opened before the window ended, and
 * either still open or seen again after the window began — a resolution record carries no close
 * time, so the last sighting stands in for it. */
function overlapsWindow(i: IncidentView, w: Window): boolean {
	return i.ts < w.to && (i.resolution === null || i.lastSeen > w.from);
}

const signed = (pct: number): string => `${pct >= 0 ? "+" : "-"}${Math.abs(pct).toFixed(0)}%`;
const fmtNum = (v: number): string => String(Number(v.toFixed(1)));

/** One judged number: the same value in both windows. Rates are per 100 Main tool calls. */
interface VerdictNum {
	name: string;
	/** 1 = owner pain (a floor-passing rise is one vote; WORSE needs two), 2-4 = worse when higher, 5 = output (worse when lower). */
	group: 1 | 2 | 3 | 4 | 5;
	before: number | null;
	after: number | null;
	/** The raw counts: 0 before means the counter is new in the release — "new, not compared". */
	beforeCount: number;
	afterCount: number;
	/** The daily-check metric key whose open incident this may not double, when one exists. */
	dailyKey?: string;
}

/** One verdict per tag once its after-window closes; the `{type:"release-verdict"}` metrics
 * record is the ledger marker, so no tag is ever judged twice. */
export function releaseVerdicts(cfg: Config, deps: ReleaseVerdictDeps): ReleaseVerdict[] {
	const done = new Set(readMetricEvents(cfg).filter(e => e.type === "release-verdict").map(e => String(e.tag)));
	const tags = deps.tags.toSorted((a, b) => a.ts - b.ts);
	const eligible: { name: string; before: Window; after: Window }[] = [];
	for (let i = 0; i < tags.length; i++) {
		const tag = tags[i]!;
		if (done.has(tag.name)) continue;
		const end = Math.min(tag.ts + VERDICT_CAP_SEC, tags[i + 1]?.ts ?? tag.ts + VERDICT_CAP_SEC);
		if (deps.now < end) continue;
		// Never judge a tag older than the cap; the last tag in a >24 h gap is then never judged.
		if (deps.now > tag.ts + VERDICT_CAP_SEC) continue;
		// Before window [tag.ts-(end-tag.ts), tag.ts) must hold no other release (inWindow is half-open).
		if (i > 0 && tags[i - 1]!.ts >= tag.ts - (end - tag.ts)) continue;
		eligible.push({ name: tag.name, before: { from: tag.ts - (end - tag.ts), to: tag.ts }, after: { from: tag.ts, to: end } });
	}
	const out: ReleaseVerdict[] = [];
	for (const item of eligible.slice(-VERDICT_MAX_PER_RUN)) {
		const verdict = judgeRelease(cfg, item.name, item.before, item.after, deps);
		if (verdict === null) continue; // not enough data yet: no verdict, nothing recorded, nothing posted
		appendMetric(cfg, { type: "release-verdict", tag: item.name, verdict: verdict.verdict, ts: deps.now });
		if (verdict.post !== null) deps.notify(verdict.post);
		out.push(verdict);
	}
	return out;
}

/** What one pair of windows reads: the verdict, its post, and the number a WORSE verdict rests on. */
export interface WindowJudgement {
	verdict: VerdictWord;
	post: string;
	/** The number behind a WORSE verdict (null otherwise); `dailyKey` is the daily-check metric it may fold into. */
	worst: { name: string; vals: string; dailyKey: string | null } | null;
}

/** Judges two windows: the verdict and its post, no write and no incident. Null reads "not enough data yet". */
export function judgeWindows(cfg: Config, label: string, before: Window, after: Window, deps: { source: RunSource }): WindowJudgement | null {
	const incidents = readIncidents(cfg);
	// Watcher gap: a not-running incident open at any time in either window means that window's
	// watcher-fed numbers read ~0 for want of a watcher — no verdict is possible.
	if (incidents.some(i => i.fingerprint === "watch:not-running" && (overlapsWindow(i, before) || overlapsWindow(i, after)))) {
		return { verdict: "watcher-off", post: `${label}: watcher off, no verdict`, worst: null };
	}
	const callsOf = (w: Window) => deps.source.listRuns(w.from).filter(r => r.kind === "main" && inWindow(r.lastWriteAt, w)).reduce((s, r) => s + r.calls, 0);
	const bc = callsOf(before);
	const ac = callsOf(after);
	if (bc < cfg.watch.release_min_calls || ac < cfg.watch.release_min_calls) return null;
	const metricEvents = readMetricEvents(cfg);
	const events = [...readEvents(cfg), ...metricEvents];
	const blocks = readBlocks(cfg);
	const b = snap(cfg, deps.source, events, blocks, incidents, before);
	const a = snap(cfg, deps.source, events, blocks, incidents, after);
	// The weekly report's own rows carry M2 idle calls, M3 mean tries and both M4 counts: the
	// verdict reads the same numbers the owner sees.
	const rows = new Map(rowsOf(a, b).map(r => [r.key, r]));
	const row = (key: string) => rows.get(key)!;
	const inCount = (type: string, w: Window) => metricEvents.filter(e => e.type === type && inWindow(Number(e.ts), w)).length;
	const kindIn = (kind: string, w: Window) => incidents.filter(i => i.kind === kind && inWindow(i.ts, w)).length;
	const merges = (w: Window) => ciMerges(metricEvents, w).length;
	const nums: VerdictNum[] = [
		// 1 owner pain (a floor-passing rise is one vote; WORSE needs two, or a downgrade)
		{ name: "corrections", group: 1, before: rate(row("m4_corrections").prev, bc), after: rate(row("m4_corrections").cur, ac), beforeCount: row("m4_corrections").prev ?? 0, afterCount: row("m4_corrections").cur ?? 0, dailyKey: "m4_corrections" },
		{ name: "questions", group: 1, before: rate(row("m4_questions").prev, bc), after: rate(row("m4_questions").cur, ac), beforeCount: row("m4_questions").prev ?? 0, afterCount: row("m4_questions").cur ?? 0, dailyKey: "m4_questions" },
		{ name: "m8 waits", group: 1, before: rate(inCount("m8", before), bc), after: rate(inCount("m8", after), ac), beforeCount: inCount("m8", before), afterCount: inCount("m8", after) },
		// 2 stuck
		{ name: "idle", group: 2, before: rate(row("m2").prev, bc), after: rate(row("m2").cur, ac), beforeCount: row("m2").prev ?? 0, afterCount: row("m2").cur ?? 0, dailyKey: "m2" },
		{ name: "false blocks", group: 2, before: rate(m7(incidents, b.m5.falseAlarms, before), bc), after: rate(m7(incidents, a.m5.falseAlarms, after), ac), beforeCount: m7(incidents, b.m5.falseAlarms, before), afterCount: m7(incidents, a.m5.falseAlarms, after) },
		// 3 quality
		{ name: "ci tries", group: 3, before: row("m3").prev, after: row("m3").cur, beforeCount: merges(before), afterCount: merges(after), dailyKey: "m3" },
		{ name: "silent failures", group: 3, before: rate(silentFailures(incidents, before), bc), after: rate(silentFailures(incidents, after), ac), beforeCount: silentFailures(incidents, before), afterCount: silentFailures(incidents, after) },
		{ name: "open→fix median h", group: 3, before: b.m6.medianHours, after: a.m6.medianHours, beforeCount: b.m6.fixed, afterCount: a.m6.fixed },
		{ name: "ci-flaky", group: 3, before: rate(inCount("ci-flaky", before), bc), after: rate(inCount("ci-flaky", after), ac), beforeCount: inCount("ci-flaky", before), afterCount: inCount("ci-flaky", after) },
		{ name: "ci-red-main", group: 3, before: rate(kindIn("ci-red-main", before), bc), after: rate(kindIn("ci-red-main", after), ac), beforeCount: kindIn("ci-red-main", before), afterCount: kindIn("ci-red-main", after) },
		{ name: "incidents", group: 3, before: rate(b.m6.opened, bc), after: rate(a.m6.opened, ac), beforeCount: b.m6.opened, afterCount: a.m6.opened },
		{ name: "fix plans", group: 3, before: rate(b.m6.planned, bc), after: rate(a.m6.planned, ac), beforeCount: b.m6.planned, afterCount: a.m6.planned },
		// 4 cost — merges counted from the forge merges P6b records, so a missing `agent-score accept` does not blank it
		{ name: "$/merge", group: 4, before: merges(before) > 0 ? (b.m1.worker + b.m1.main) / merges(before) : null, after: merges(after) > 0 ? (a.m1.worker + a.m1.main) / merges(after) : null, beforeCount: merges(before), afterCount: merges(after) },
		// 5 output — worse when lower
		{ name: "merges", group: 5, before: rate(merges(before), bc), after: rate(merges(after), ac), beforeCount: merges(before), afterCount: merges(after) },
		{ name: "phases", group: 5, before: rate(phasesTicked(cfg, before), bc), after: rate(phasesTicked(cfg, after), ac), beforeCount: phasesTicked(cfg, before), afterCount: phasesTicked(cfg, after) },
	];
	// M5 by reason: each refusal shape is its own number; the daily m5 total stays the fingerprint.
	const shaped = new Map<string, { b: number; a: number }>();
	for (const bl of blocks) {
		if (!inWindow(bl.ts, before) && !inWindow(bl.ts, after)) continue;
		const k = reasonKey(bl.reason);
		const e = shaped.get(k) ?? { b: 0, a: 0 };
		if (inWindow(bl.ts, before)) e.b++;
		else e.a++;
		shaped.set(k, e);
	}
	for (const [k, e] of shaped) nums.push({ name: `blocks(${k})`, group: 2, before: rate(e.b, bc), after: rate(e.a, ac), beforeCount: e.b, afterCount: e.a, dailyKey: "m5" });

	const isWorse = (n: VerdictNum, pct: number): boolean => {
		if (n.group === 1) return n.after! > n.before!;
		return n.group === 5 ? pct <= -cfg.watch.release_regress_pct : pct >= cfg.watch.release_regress_pct;
	};
	const downgrade = metricEvents
		.filter(e => e.type === "version-change" && inWindow(Number(e.ts), after))
		.map(e => ({ from: String(e.from ?? ""), to: String(e.to ?? "") }))
		.find(v => verCompare(v.to, v.from) < 0) ?? null;
	const comparable = nums.map(n => ({ n, pct: pctOf(n) })).filter((jd): jd is { n: VerdictNum; pct: number } => jd.pct !== null);
	const judged: { n: VerdictNum; pct: number }[] = [];
	const thin: string[] = [];
	for (const jd of comparable) {
		const n = jd.n;
		const passes = (n.beforeCount >= VERDICT_MIN_SIGNAL && n.afterCount >= VERDICT_MIN_SIGNAL) || (n.group === 1 && n.beforeCount === 0 && n.afterCount >= VERDICT_MIN_SIGNAL);
		if (passes) judged.push(jd);
		else thin.push(n.name);
	}
	const worseOnes = judged.filter(jd => isWorse(jd.n, jd.pct));
	const improved24 = judged.some(jd => jd.n.group >= 2 && jd.n.group <= 4 && isBetter(jd.n, jd.pct));
	let verdict: "BETTER" | "WORSE" | "MIXED";
	if (downgrade !== null || worseOnes.length >= 2) verdict = "WORSE";
	else if (worseOnes.length === 0 && judged.filter(jd => jd.n.group >= 2).every(jd => !isWorse(jd.n, jd.pct)) && improved24) verdict = "BETTER";
	else verdict = "MIXED";

	const parts: string[] = [];
	if (downgrade !== null) parts.push(`downgrade ${downgrade.from}→${downgrade.to}`);
	for (const v of judged.filter(jd => jd.n.group === 1)) parts.push(`${v.n.name} ${signed(v.pct)}`);
	for (const g of [2, 3, 4, 5] as const) {
		const top = judged.filter(jd => jd.n.group === g).toSorted((p, q) => Math.abs(q.pct) - Math.abs(p.pct))[0];
		if (top) parts.push(`${top.n.name} ${signed(top.pct)}`);
	}
	const fresh = nums.filter(n => n.beforeCount === 0 && pctOf(n) === null).map(n => n.name);
	const freshLine = fresh.length === 0 ? "" : `${(fresh.length > 4 ? [...fresh.slice(0, 4), `+${fresh.length - 4} more`] : fresh).join(", ")} new, not compared`;
	const thinLine = thin.length === 0 ? "" : `${thin.join(", ")} thin, not compared`;
	const post = `${label}: ${verdict} — ${[...parts, freshLine, thinLine].filter(p => p !== "").join(", ")}`;

	if (verdict !== "WORSE") return { verdict, post, worst: null };
	const top = worseOnes.toSorted((p, q) => Math.abs(q.pct) - Math.abs(p.pct))[0];
	const worst = top
		? { name: top.n.name, vals: `${fmtNum(top.n.before!)}→${fmtNum(top.n.after!)}`, dailyKey: top.n.dailyKey ?? null }
		: { name: "downgrade", vals: `${downgrade!.from}→${downgrade!.to}`, dailyKey: null };
	return { verdict, post, worst };
}

/** Judges one closed after-window against the same-length before window; null reads "not enough data yet". A WORSE verdict opens its one incident; the daily/weekly check's open incident on the same metric is folded into, not doubled. */
function judgeRelease(cfg: Config, tag: string, before: Window, after: Window, deps: ReleaseVerdictDeps): ReleaseVerdict | null {
	const j = judgeWindows(cfg, tag, before, after, deps);
	if (j === null) return null;
	if (j.worst !== null) {
		const fingerprint = j.worst.dailyKey !== null ? `daily:${j.worst.dailyKey}:${strftime(deps.now, "%Y-%m-%d")}` : `release:${tag}:${j.worst.name}`;
		addIncident(cfg, { source: "watch", kind: "release-regression", summary: `release ${tag} worse: ${j.worst.name} ${j.worst.vals}`, evidence: j.post, fingerprint }, deps.now);
	}
	return { tag, verdict: j.verdict, post: j.post };
}

/** The plan files a timer run treats as staffed: a plan whose newest spawn (staffing.json) names tasks and is newer than `ciRedHours` before `now`. An older spawn's agent is gone, so its red MR is not held back (I-20261031-265). A timer run has no live job list, so the spawn record is the only signal it has. */
export function timerStaffedPlans(now: number, ciRedHours: number, paths: Pick<QueuePaths, "queue_state">): string[] {
	const since = now - ciRedHours * 3600;
	return Object.entries(readStaffingEntries(paths)).filter(([, e]) => e.names.length > 0 && e.at > since).map(([file]) => file);
}

/** The watcher's unit files under one home: the systemd user service and timer on Linux, the
 *  LaunchAgent plist on macOS. `watch on|off` (src/cli/watch-setup.ts) writes and removes them. */
export function watchUnitPaths(home: string, platform: NodeJS.Platform = process.platform): string[] {
	if (platform === "darwin") return [join(home, "Library/LaunchAgents/neurastream-watch.plist")];
	return [join(home, ".config/systemd/user/neurastream-watch.service"), join(home, ".config/systemd/user/neurastream-watch.timer")];
}

/** Whether the watcher timer is installed, and when its "watch" heartbeat last beat. */
export interface WatchHealth {
	installed: boolean;
	/** ISO time of the last watch run, or null when it never beat. */
	lastRunAt: string | null;
	/** Whole minutes since lastRunAt, or null when it never beat. */
	lastRunMin: number | null;
	/** watch.interval_min: the timer's period, the basis of the stale rule. */
	intervalMin: number;
}

/** Read-only: unit files present and the "watch" heartbeat age. No service-manager call. */
export function watchHealth(cfg: Config, nowMs: number, platform: NodeJS.Platform = process.platform): WatchHealth {
	const installed = watchUnitPaths(cfg.paths.home, platform).every(p => existsSync(p));
	const lastRunAt = readBeats(cfg).watch?.at ?? null;
	const lastRunMin = lastRunAt === null ? null : Math.max(0, Math.floor((nowMs - Date.parse(lastRunAt)) / 60000));
	return { installed, lastRunAt, lastRunMin, intervalMin: cfg.watch.interval_min };
}

/** The doctor line: `watch: on, last run 5 min ago`, or `watch: off, last run never`. */
export function watchDoctorLine(h: WatchHealth): string {
	return `watch: ${h.installed ? "on" : "off"}, last run ${h.lastRunMin === null ? "never" : `${h.lastRunMin} min ago`}`;
}
