// Main's limit wake (plan 20261127_1005 P2). When a counted Main call cap or edit window resets
// while plans are still open, Main gets ONE continuation at the reset instead of sitting parked
// until the owner speaks. The wake lives in memory only: a restart or reload drops it, and the
// next owner prompt or stop re-evaluates the limits anyway.

import type { Config } from "../../core/config.ts";
import { log, nextLimitResetMs, openQueue } from "../../core/guards.ts";
import { readLimitState } from "../../core/limit-probe.ts";
import { LIMIT_WAKE_TEXT } from "../shared.ts";
import { LIMIT_TICK_MS } from "./rate-limit-controller.ts";
import type { ExtensionHost, HostCtx } from "./types.ts";

export interface LimitWake {
	/** At session_stop's allow: one tick at the latest reset still holding Main, when plans are open. */
	arm(c: HostCtx): void;
	/** An owner prompt, or a reset of the adapter, drops the wake. */
	cancel(): void;
	/** Reuse Main's queue interval, bounded until genuine activity occurs. */
	idleTick(ctx: HostCtx, deps: { relaunched: boolean; liveHelpers: () => string[] }): void;
	onActivity(): void;
	onStopValve(): void;
}

/** Plans still open; none when the queue cannot be read (logged: the stop path reports that itself). */
function openPlans(cfg: Config): string[] {
	try {
		return openQueue(cfg.paths, cfg.review.agents);
	} catch (err) {
		log(cfg.paths.guard_log, `LIMIT-WAKE skipped: queue unreadable: ${err}`);
		return [];
	}
}

export function createLimitWake(pi: ExtensionHost, getCfg: () => Config): LimitWake {
	// The arm snapshots the reset time; the tick only compares the clock with it and never re-reads
	// the window, because the terminal hand-back zeroes mainCalls right after session_stop.
	let wakeAt: number | null = null;
	let tick: NodeJS.Timeout | null = null;
	let idleWakes = 0;
	let stopValveOpen = false;

	const cancel = (): void => {
		wakeAt = null;
		if (tick !== null) {
			clearInterval(tick);
			tick = null;
		}
	};

	const fire = (): void => {
		if (wakeAt === null || Date.now() < wakeAt) return;
		const cfg = getCfg();
		cancel();
		if (openPlans(cfg).length === 0) {
			log(cfg.paths.guard_log, "LIMIT-WAKE none: the limit reset with no open plan");
			return;
		}
		log(cfg.paths.guard_log, "LIMIT-WAKE sent: the limit reset with plans open");
		pi.sendUserMessage(LIMIT_WAKE_TEXT);
	};

	return {
		arm(c) {
			cancel();
			const cfg = getCfg();
			const reset = nextLimitResetMs(cfg, Date.now());
			if (reset === null || openPlans(cfg).length === 0) return;
			wakeAt = reset;
			const t: unknown = c.setInterval ? c.setInterval(fire, LIMIT_TICK_MS) : setInterval(fire, LIMIT_TICK_MS);
			if (t && typeof t === "object" && "unref" in t && typeof t.unref === "function") t.unref();
			tick = t as NodeJS.Timeout;
		},
		cancel,
		idleTick(ctx, deps) {
			const cfg = getCfg();
			if (deps.relaunched || stopValveOpen || cfg.guards.idle_stops <= 0 || idleWakes >= cfg.guards.idle_stops
				|| ctx.isIdle?.() !== true || ctx.hasPendingMessages?.() === true || (ctx.runningJobs?.().length ?? 0) > 0
				|| wakeAt !== null || readLimitState(cfg) !== null || nextLimitResetMs(cfg, Date.now()) !== null
				|| openPlans(cfg).length === 0 || deps.liveHelpers().length > 0) return;
			idleWakes++;
			log(cfg.paths.guard_log, "IDLE-WAKE sent: idle Main with open plans and no live helper");
			pi.sendUserMessage("main-guard: you are idle with open unblocked plan(s) and no live helper — check the queue and continue.");
		},
		onActivity() {
			idleWakes = 0;
			stopValveOpen = false;
		},
		onStopValve() {
			stopValveOpen = true;
		},
	};
}
