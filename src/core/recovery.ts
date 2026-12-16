// Bounded recovery reservations (plan 20261213_0404 P2): at most one replacement per
// original assignment, charged before dispatch under the oc-runs log lock. Advice only
// unless spawn.recovery_enabled is true. A reservation binds the root run, plan, phase,
// claiming Main and worktree revision, and carries the remaining call/time budget
// forward; unknown budgets are refused. Existing code cannot hold this: run rows are
// per-launch evidence and spawn-panes holds only pane state.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "./config.ts";
import { nowSec, strftime } from "./clock.ts";
import { fileClaimStore } from "./claims.ts";
import { helperPlan, readStaffingEntries } from "./guards/state.ts";
import { addIncident } from "./incidents.ts";
import { progressBody } from "./queue/lib.ts";
import { namesSince, type PaneWakeState, type RecoveryEvidence } from "./spawn-panes.ts";
import { withFileLock, writeAtomicSync } from "./file-lock.ts";
import { ocRunsLog, readRunRows } from "./oc-run.ts";

export interface RecoveryReservation {
	key: string;
	agent: string;
	rootRun: number;
	plan: string;
	phase: string;
	claimMain: string;
	revision: string;
	remainingCalls: number;
	remainingMs: number;
	attempts: number;
	state: "reserved" | "dispatched" | "ambiguous" | "exhausted";
	replacementRun?: number;
	replacementName?: string;
	createdAt: number;
	updatedAt: number;
}

export interface ReserveInput {
	agent: string;
	rootRun: number;
	plan: string;
	phase?: string;
	claimMain: string;
	revision: string;
	remainingCalls: number | null;
	remainingMs: number | null;
	now?: number;
}

export type ReserveResult =
	| { ok: true; reservation: RecoveryReservation; duplicate: boolean }
	| { ok: false; reason: string };

type ReservationMap = { [k: string]: RecoveryReservation };

export function recoveryKey(agent: string, rootRun: number): string {
	return agent + "@" + String(rootRun);
}

export function recoveryFile(cfg: Config): string {
	return join(cfg.paths.score_state, "recovery-reservations.json");
}

function readReservations(cfg: Config): ReservationMap {
	try {
		const parsed: unknown = JSON.parse(readFileSync(recoveryFile(cfg), "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as ReservationMap;
	} catch {
		return {};
	}
}

export function readRecoveryReservations(cfg: Config): ReservationMap {
	return readReservations(cfg);
}

function writeReservations(cfg: Config, map: ReservationMap): void {
	const file = recoveryFile(cfg);
	mkdirSync(dirname(file), { recursive: true });
	writeAtomicSync(file, JSON.stringify(map, null, 2) + "\n");
}

/** Reserve the single replacement for one original assignment. Charged at reservation: a failed launch spends the same allowance. */
export function reserveRecovery(cfg: Config, input: ReserveInput): ReserveResult {
	if (!cfg.spawn?.recovery_enabled) {
		return { ok: false, reason: "bounded recovery is advice only (spawn.recovery_enabled is false)" };
	}
	if (!input.revision) return { ok: false, reason: "unknown worktree revision; refusing to reserve" };
	if (input.remainingCalls === null || input.remainingCalls === undefined) return { ok: false, reason: "unknown remaining call budget; refusing to reserve" };
	if (input.remainingMs === null || input.remainingMs === undefined) return { ok: false, reason: "unknown remaining time budget; refusing to reserve" };
	if (!(input.remainingCalls > 0)) return { ok: false, reason: "call budget exhausted; refusing to reserve" };
	if (!(input.remainingMs > 0)) return { ok: false, reason: "time budget exhausted; refusing to reserve" };
	const remainingCalls = input.remainingCalls;
	const remainingMs = input.remainingMs;
	const now = input.now ?? nowSec();
	const key = recoveryKey(input.agent, input.rootRun);
	return withFileLock(ocRunsLog(cfg) + ".lock", () => {
		const map = readReservations(cfg);
		const existing = map[key];
		if (existing) {
			if (existing.claimMain !== input.claimMain) {
				return { ok: false, reason: "recovery already reserved by " + existing.claimMain + " for " + key } as ReserveResult;
			}
			if (existing.state !== "reserved") {
				return { ok: false, reason: "recovery already spent for " + key + " (state " + existing.state + ", attempts " + String(existing.attempts) + ")" } as ReserveResult;
			}
			if (existing.plan !== input.plan || existing.revision !== input.revision) {
				return { ok: false, reason: "recovery reservation for " + key + " binds a different plan or revision" } as ReserveResult;
			}
			return { ok: true, reservation: existing, duplicate: true } as ReserveResult;
		}
		const reservation: RecoveryReservation = {
			key,
			agent: input.agent,
			rootRun: input.rootRun,
			plan: input.plan,
			phase: input.phase ?? "",
			claimMain: input.claimMain,
			revision: input.revision,
			remainingCalls,
			remainingMs,
			attempts: 1,
			state: "reserved",
			createdAt: now,
			updatedAt: now,
		};
		map[key] = reservation;
		writeReservations(cfg, map);
		return { ok: true, reservation, duplicate: false } as ReserveResult;
	});
}

/** Bind the dispatched replacement run. Called by the spawn path after its run row exists. */
export function markRecoveryDispatched(cfg: Config, key: string, replacementRun: number, replacementName: string, now: number = nowSec()): boolean {
	return withFileLock(ocRunsLog(cfg) + ".lock", () => {
		const map = readReservations(cfg);
		const existing = map[key];
		if (!existing) return false;
		if (existing.state === "dispatched") return existing.replacementRun === replacementRun;
		if (existing.state === "exhausted") return false;
		existing.state = "dispatched";
		existing.replacementRun = replacementRun;
		existing.replacementName = replacementName;
		existing.updatedAt = now;
		writeReservations(cfg, map);
		return true;
	});
}

/**
 * Reconcile reservations after a restart, from run evidence: a reserved entry with a
 * replacement run row (recoveryRoot set) becomes dispatched; one without any row is
 * ambiguous (dispatch may have happened before its row was written) and is left for
 * escalation, never silently re-reservable.
 */
export function reconcileRecovery(cfg: Config, now: number = nowSec()): { dispatched: string[]; ambiguous: string[] } {
	return withFileLock(ocRunsLog(cfg) + ".lock", () => {
		const map = readReservations(cfg);
		const rows = readRunRows(cfg);
		const dispatched: string[] = [];
		const ambiguous: string[] = [];
		let changed = false;
		for (const reservation of Object.values(map)) {
			if (reservation.state !== "reserved") continue;
			const row = rows.find(r => r["recoveryRoot"] === reservation.rootRun);
			if (row) {
				reservation.state = "dispatched";
				if (typeof row["start"] === "number") reservation.replacementRun = row["start"];
				if (typeof row["agent"] === "string") reservation.replacementName = row["agent"];
				reservation.updatedAt = now;
				dispatched.push(reservation.key);
				changed = true;
			} else {
				reservation.state = "ambiguous";
				reservation.updatedAt = now;
				ambiguous.push(reservation.key);
				changed = true;
			}
		}
		if (changed) writeReservations(cfg, map);
		return { dispatched, ambiguous };
	});
}

export function briefHashOf(brief: string): string {
	return createHash("sha256").update(brief).digest("hex");
}
export function gitRevisionClean(dir: string): { revision: string | null; clean: boolean | null } {
	const head = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
	const revision = head.status === 0 ? head.stdout.trim() : null;
	if (!revision) return { revision: null, clean: null };
	const st = spawnSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" });
	if (st.status !== 0) return { revision, clean: null };
	return { revision, clean: st.stdout.trim() === "" };
}
export interface GatheredRecovery {
	evidence: RecoveryEvidence;
	rootRow: { [k: string]: unknown } | undefined;
	plan: string;
	phase: string;
	claimMain: string;
	profile: string;
}
export function findRootRunRow(cfg: Config, agent: string, rootRun: number) {
	return readRunRows(cfg).find(r => r["agent"] === agent ? r["start"] === rootRun : false);
}
export function gatherRecoveryEvidence(cfg: Config, agent: string, rootRun: number, opts: { state?: PaneWakeState; briefHash?: string; plan?: string; phase?: string; cwd?: string } = {}): GatheredRecovery {
	const rootRow = findRootRunRow(cfg, agent, rootRun);
	const profile = typeof rootRow?.["profile"] === "string" ? rootRow["profile"] : "";
	const planFromRow = typeof rootRow?.["plan"] === "string" ? rootRow["plan"] : "";
	const staffed = helperPlan(agent, readStaffingEntries(cfg.paths));
	const plan = opts.plan ?? (planFromRow || staffed?.plans[0] || "");
	const phase = opts.phase ?? (typeof rootRow?.["phase"] === "string" ? rootRow["phase"] : "");
	const ttl = cfg.queue?.claim_ttl_min ?? 30;
	const holder = plan ? fileClaimStore(cfg.paths.queue_state, () => nowSec(), ttl).holder(plan) : null;
	const claimMain = holder ? ("main" in holder ? holder.main : "") : "";
	let progress = "";
	if (plan) { try { progress = progressBody(readFileSync(plan, "utf8")); } catch { progress = ""; } }
	const sinceSec = typeof rootRow?.["start"] === "number" ? Math.floor(rootRow["start"] / 60) * 60 : 0;
	const newProgress = progress ? namesSince(progress, agent, strftime(sinceSec, "%Y-%m-%d %H:%M")) : false;
	const ended = rootRow?.["end"] !== undefined;
	let terminalFailure: boolean | null = null;
	if (rootRow) {
		if (!ended) terminalFailure = null;
		else if (rootRow["exit"] === 0) terminalFailure = false;
		else terminalFailure = true;
	}
	const recordedHash = typeof rootRow?.["briefHash"] === "string" ? rootRow["briefHash"] : "";
	let briefIntact: boolean | null = null;
	if (opts.briefHash) briefIntact = recordedHash ? recordedHash === opts.briefHash : null;
	else if (recordedHash) briefIntact = true;
	const dir = opts.cwd ?? (typeof rootRow?.["cwd"] === "string" ? rootRow["cwd"] : "");
	const rev = dir ? gitRevisionClean(dir) : { revision: null, clean: null };
	const existing = readReservations(cfg)[recoveryKey(agent, rootRun)];
	const liveReplacement = Boolean(existing) || readRunRows(cfg).some(r => r["recoveryRoot"] === rootRun);
	const tail = typeof rootRow?.["tail"] === "string" ? rootRow["tail"] : "";
	const evidence: RecoveryEvidence = {
		state: opts.state ?? (rootRow ? (ended ? "gone" : "working") : "unknown"),
		terminalFailure,
		assignmentOpen: plan ? existsSync(plan) : null,
		assignmentUnchanged: plan ? !newProgress : null,
		ownership: holder ? "confirmed" : "unknown",
		briefIntact,
		worktreeClean: rev.clean,
		expectedRevision: typeof rootRow?.["revision"] === "string" ? rootRow["revision"] : null,
		actualRevision: rev.revision,
		newProgress,
		claimStale: !holder,
		liveReplacement,
		rateLimited: /rate.?limit|429|quota/i.test(tail),
		resourcePressure: false,
	};
	return { evidence, rootRow, plan, phase, claimMain, profile };
}
export function recoveryAccepted(cfg: Config, key: string): boolean {
	const reservation = readReservations(cfg)[key];
	if (!reservation) return false;
	if (reservation.state !== "dispatched") return false;
	const row = readRunRows(cfg).find(r => r["start"] === reservation.replacementRun);
	if (!row) return false;
	if (row["end"] === undefined) return false;
	return row["exit"] === 0 ? row["final"] === true : false;
}
export function escalateRecovery(cfg: Config, kind: "exhausted" | "ambiguous" | "ci", key: string, detail: string): void {
	try {
		addIncident(cfg, { source: "realtime", kind: "bounded-recovery-" + kind, summary: "bounded recovery " + kind + " for " + key + ": " + detail, evidence: detail, fingerprint: "bounded-recovery:" + kind + ":" + key });
	} catch { }
}
export function recoveryReservationExists(cfg: Config, key: string): boolean {
	if (!existsSync(recoveryFile(cfg))) return false;
	return key in readReservations(cfg);
}
