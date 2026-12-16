// Background queue-close for every plan Main marked complete — and (P4, plan 20261031_0911) for
// every OPEN plan whose work has landed. Ported from the original autoClose: same filter, same
// "--- auto-close attempt" log line, detached child with stdio on the per-plan close log.
// QUEUE_CLOSE_BIN overrides the binary (tests); without it the package's own executable
// bin/queue-close runs (its `#!/usr/bin/env bun` shebang picks bun).
// Never process.execPath: inside the harness that is the harness binary itself, so the child was
// a new agent session that loaded this plugin and auto-closed again — a process fork bomb
// (2026-10-21 OOMs, ~175 processes).

import { spawn } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../core/config.ts";
import * as q from "../../core/queue/lib.ts";
import { readSweepPanes, recoveryDecision, stuckHelperWakes, type HelperBusyCheck, type PaneWakeState, type RecoveryDecision } from "../../core/spawn-panes.ts";
import { gatherRecoveryEvidence, type GatheredRecovery } from "../../core/recovery.ts";
import type { RunnerAgentInfo } from "../../core/runner.ts";
import { getRunner } from "../../runners/index.ts";
import { defaultListLivePanes, type LivePaneInfo } from "../hook-bridge.ts";
import { helperBusy } from "../index.ts";
import { log } from "../../core/guards.ts";
import type { ExtensionHost } from "./types.ts";
import { PACKAGE_ROOT } from "./package-root.ts";

export function closeChildArgs(plan: string, auto: boolean): [string, string[]] {
	const bin = process.env.QUEUE_CLOSE_BIN;
	const args = auto ? ["--auto", plan] : [plan];
	if (bin) return [bin, args];
	return [join(import.meta.dir, "..", "..", "..", "bin", "queue-close"), args];
}

/**
 * Child args for the done-pane sweep: SPAWN_SWEEP_BIN overrides the binary (tests); without it the
 * package's own `neurastream` bin (src/cli/main.ts, `#!/usr/bin/env bun`) runs `spawn sweep`, built
 * from PACKAGE_ROOT like launch.ts's doctor child instead of a third hand-rolled join (revautoc3
 * 12:19). There is no `bin/spawn` and none is added.
 */
export function sweepChildArgs(): [string, string[]] {
	const args = ["spawn", "sweep"];
	const bin = process.env.SPAWN_SWEEP_BIN;
	if (bin) return [bin, args];
	return [join(PACKAGE_ROOT, "src", "cli", "main.ts"), args];
}

/**
 * Starts the done-pane sweep as a detached child, stdio appended to <queue_state>/spawn-sweep.log
 * (the per-plan close-log pattern). The fork-bomb rule still holds — never process.execPath — and
 * is easy here: `spawn sweep` only lists and closes panes, it spawns nothing. Returns false (and
 * logs) when the child could not start; a failed sweep must never fail the tick.
 */
export function spawnSweep(cfg: Config): boolean {
	try {
		mkdirSync(cfg.paths.queue_state, { recursive: true });
	} catch {}
	try {
		const outFile = join(cfg.paths.queue_state, "spawn-sweep.log");
		const out = openSync(outFile, "a");
		const [bin, args] = sweepChildArgs();
		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			HOME: cfg.paths.home,
			QUEUE_AGENT: cfg.paths.agent_dir,
			QUEUE_INDEX: cfg.paths.queue_index,
			QUEUE_BLOCKERS: cfg.paths.blockers,
			QUEUE_STATE: cfg.paths.queue_state,
			QUEUE_SUBAGENTS: cfg.paths.subagents,
			QUEUE_CANCELLED: cfg.paths.cancelled,
			QUEUE_UNLOCK: cfg.paths.unlock,
		};
		const child = spawn(bin, args, { detached: true, stdio: ["ignore", out, out], env: childEnv });
		child.unref();
		closeSync(out);
		return true;
	} catch (err) {
		log(cfg.paths.guard_log, `spawn-sweep: could not start: ${err}`);
		return false;
	}
}

export const AUTO_CLOSE_BACKOFF_MS = 5 * 60_000;

function lastAttemptAt(outFile: string): number | null {
	try {
		const line = readFileSync(outFile, "utf8").split("\n").findLast(l => /^--- \S+ auto-close attempt$/.test(l));
		if (!line) return null;
		const ms = Date.parse(line.slice(4, line.indexOf(" auto-close attempt")));
		return Number.isFinite(ms) ? ms : null;
	} catch {
		return null;
	}
}

export function autoClose(cfg: Config, opts?: { now?: number; backoffMs?: number }): string[] {
	const started: string[] = [];
	const now = opts?.now ?? Date.now();
	const backoffMs = opts?.backoffMs ?? AUTO_CLOSE_BACKOFF_MS;
	let plans: q.Plan[];
	try {
		// P4: landed open plans auto-close too (q.autoCloseCandidate) — the child runs queue-close
		// --auto and writes "Status: complete" itself when the done check passes.
		plans = q.activePlans(cfg.paths).filter(p => (p.status === "complete" || p.status === "cancelled" || q.autoCloseCandidate(p)) && !p.errors.length);
	} catch {
		return started;
	}
	try {
		mkdirSync(cfg.paths.queue_state, { recursive: true });
	} catch {}
	for (const p of plans) {
		try {
			const outFile = q.closeLog(p.file, cfg.paths);
			const prev = lastAttemptAt(outFile);
			if (prev !== null && now - prev < backoffMs) continue;
			appendFileSync(outFile, `--- ${new Date(now).toISOString()} auto-close attempt\n`);
			const out = openSync(outFile, "a");
			const [bin, args] = closeChildArgs(p.file, p.status === "open");
			const childEnv: NodeJS.ProcessEnv = {
				...process.env,
				HOME: cfg.paths.home,
				QUEUE_AGENT: cfg.paths.agent_dir,
				QUEUE_INDEX: cfg.paths.queue_index,
				QUEUE_BLOCKERS: cfg.paths.blockers,
				QUEUE_STATE: cfg.paths.queue_state,
				QUEUE_SUBAGENTS: cfg.paths.subagents,
				QUEUE_CANCELLED: cfg.paths.cancelled,
				QUEUE_UNLOCK: cfg.paths.unlock,
			};
			const child = spawn(bin, args, { detached: true, stdio: ["ignore", out, out], env: childEnv });
			child.unref();
			closeSync(out);
			started.push(p.file);
		} catch (err) {
			log(cfg.paths.guard_log, `auto-close: could not start for ${p.file}: ${err}`);
		}
	}
	if (started.length) log(cfg.paths.guard_log, `auto-close started: ${started.join(", ")}`);
	return started;
}

/**
 * Per-Main-session wake dedupe: paneId → last observed state. In-memory on purpose (Forbidden:
 * no persistent wake-state file) — a reload drops it, so a rollover re-fires once, which is the
 * wanted behavior across the session gap that caused I-20261207-4.
 */
const wakeStates = new Map<string, PaneWakeState>();

/**
 * One tick's wake pass (plan 20261207_0543 P2): lists the runner's panes in-process (the sweep
 * child cannot deliver — it is detached and has no `pi`), computes state changes over
 * `states` with the core `stuckHelperWakes` rule, and sends Main one `main-guard:` message per
 * change on the same path as the pressure alerts. Catches everything into the adapter log —
 * never throws into the tick, so the sweep chained in `.finally` always starts. `list` and
 * `states` are the SweepSeams-style seams: tests inject a fake list and a fresh map (a fresh map
 * is a reloaded Main session) instead of a live runner or the module state.
 */
export async function wakeStuckHelpers(
	pi: ExtensionHost,
	cfg: Config,
	list: () => Promise<RunnerAgentInfo[]> = () => getRunner(cfg.spawn.default_runner).list(),
	states: Map<string, PaneWakeState> = wakeStates,
	busy: HelperBusyCheck = (row) => helperBusy(getRunner(cfg.spawn.default_runner))(row),
): Promise<void> {
	try {
		const panes = readSweepPanes(cfg);
		const gathered: { [k: string]: GatheredRecovery } = {};
		const recovery = (wake: { paneId: string; name: string; state: PaneWakeState }): RecoveryDecision => {
			try {
				const entry = panes[wake.paneId];
				if (!entry || entry.run === undefined) return recoveryDecision({ state: wake.state, terminalFailure: null, assignmentOpen: null, assignmentUnchanged: null, ownership: "unknown", briefIntact: null, worktreeClean: null });
				const g = gatherRecoveryEvidence(cfg, wake.name, entry.run, { state: wake.state });
				gathered[wake.paneId] = g;
				return recoveryDecision(g.evidence);
			} catch {
				return recoveryDecision({ state: wake.state, terminalFailure: null, assignmentOpen: null, assignmentUnchanged: null, ownership: "unknown", briefIntact: null, worktreeClean: null });
			}
		};
		const { wakes, next } = await stuckHelperWakes(panes, Object.fromEntries(states), list, busy, recovery);
		states.clear();
		for (const [paneId, state] of Object.entries(next)) states.set(paneId, state);
		for (const w of wakes) {
			const g = gathered[w.paneId];
			const extra = w.recovery?.eligible ? (g ? "; to retry, re-run your original spawn with the same brief plus --recover-root " + String(g.rootRow?.["start"]) + " (profile " + (g.profile || w.name) + ", plan " + (g.plan || "?") + (g.phase ? ", phase " + g.phase : "") + "); the spawn path rechecks eligibility and reserves before dispatch" : "") : "";
			pi.sendUserMessage(w.text + extra);
		}
		if (wakes.length > 0) log(cfg.paths.guard_log, `wake: ${wakes.map((w) => `${w.name} is ${w.state}`).join("; ")}`);
	} catch (err) {
		log(cfg.paths.guard_log, `wake: failed: ${err}`);
	}
}

/**
 * SYNC helper for the synchronous session_stop hook (plan 20261207_0543 P3): the recorded helper
 * names whose live pane row says `blocked` — a pane parked on a question cannot wake Main, so
 * checkStop must not count it as live. `defaultListLivePanes` returns per-pane state
 * (`liveHerdrSubagents` keeps only `working` staffed names — the
 * `blocked` state is exactly what it discards); it already returns `[]` on spawn/parse failure,
 * and no recorded panes means no runner call at all. `list` is the SweepSeams seam for tests.
 */
export function blockedRecordedHelpers(
	cfg: Config,
	list: (env: NodeJS.ProcessEnv) => LivePaneInfo[] = defaultListLivePanes,
): string[] {
	try {
		const panes = readSweepPanes(cfg);
		if (Object.keys(panes).length === 0) return [];
		const rows = list(process.env);
		return Object.entries(panes)
			.filter(([paneId, entry]) => rows.some((r) => r.paneId === paneId && r.name === entry.name && r.state === "blocked"))
			.map(([, entry]) => entry.name);
	} catch (err) {
		log(cfg.paths.guard_log, `stop notLive: failed: ${err}`);
		return [];
	}
}
