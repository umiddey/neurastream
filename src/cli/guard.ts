// `neurastream guard <event> --json`: one guard decision over stdin/stdout, for any harness that
// can run a hook command. Stdin is the event JSON, stdout one Decision JSON, exit 0 when allowed
// and 2 when refused (same code a blocker uses).

import { reviewHookProblemForAgent } from "../adapters/index.ts";
import { GUARD_EVENTS, type Decision, type InjectEvent, type PlanEditEvent, type SpawnEvent, type StopEvent, type ToolEvent } from "../core/adapter.ts";
import { plannerPin, verifyPlannerMode } from "../core/autonomy.ts";
import { ConfigError, loadConfig } from "../core/config.ts";
import { auditRoleReport, checkPlanEdit, checkSpawn, checkStop, checkTool, checkInject } from "../core/guards.ts";
import type { Config } from "../core/config.ts";
import { postTool, saveCall } from "../core/guards/changes.ts";

export const GUARD_USAGE =
	`usage: neurastream guard <event> --json  (events: ${GUARD_EVENTS.join(", ")}; event JSON on stdin)`;

function asObject(v: unknown): Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asString(v: unknown, fallback = ""): string {
	return typeof v === "string" ? v : fallback;
}

function asNumber(v: unknown, fallback = 0): number {
	return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function asAgent(v: unknown): "main" | "sub" {
	return v === "sub" ? "sub" : "main";
}

function asStringList(v: unknown): string[] {
	return Array.isArray(v) ? v.map(x => String(x)) : [];
}

function toolEvent(p: Record<string, unknown>): ToolEvent {
	return {
		tool: asString(p.tool),
		input: asObject(p.input),
		cwd: asString(p.cwd),
		agent: asAgent(p.agent),
		agentId: asString(p.agentId, "main"),
		calls: asNumber(p.calls),
		paths: asStringList(p.paths),
		command: asString(p.command),
		...(p.runningJobs === undefined ? {} : { runningJobs: asStringList(p.runningJobs) }),
	};
}

function decide(event: string, p: Record<string, unknown>, cfg: Config): Decision {
	switch (event) {
		case "pre-tool": {
			const e = toolEvent(p);
			const d = checkTool(e, cfg);
			// Saved before the call runs, as the omp adapter does, so post-tool judges a CLI-paired call.
			if (d.allow) saveCall(cfg.paths.queue_state, { agent: e.agent, agentId: e.agentId }, asString(p.callId) || undefined, e.tool, e.input, e.cwd, cfg, e.calls);
			return d;
		}
		case "post-tool": {
			const j = postTool(cfg.paths.queue_state, { agent: asAgent(p.agent), agentId: asString(p.agentId, "main") }, asString(p.callId) || undefined, asString(p.tool), asObject(p.input), asString(p.cwd), cfg, p.failed === true);
			if (j && j.reasons.length > 0) return { allow: false, reason: j.reasons.join("\n\n") };
			if (j && j.notes.length > 0) return { allow: true, reason: j.notes.join("\n\n") };
			return { allow: true, reason: j ? "post-tool: allowed" : "post-tool: no saved state for this call" };
		}
		case "prompt":
		case "inject": {
			// Core calls the message text "inject" (the protocol word "prompt" is a reserved token
			// in src/core); the CLI accepts both field names.
			const e: InjectEvent = { inject: asString(p.prompt ?? p.inject), agent: asAgent(p.agent) };
			return checkInject(e, cfg);
		}
		case "spawn": {
			const agent = asString(p.agent);
			const brief = asString(p.brief ?? p.context ?? p.task);
			const reviewHookProblem = reviewHookProblemForAgent(agent, cfg, { audit: auditRoleReport(brief) !== null });
			const e: SpawnEvent = {
				agent,
				invocationKind: asString(p.invocationKind, "task"),
				brief,
				...(p.runningJobs === undefined ? {} : { runningJobs: asStringList(p.runningJobs) }),
				...(p.name === undefined ? {} : { name: asString(p.name) }),
				...(reviewHookProblem === undefined ? {} : { reviewHookProblem }),
			};
			return checkSpawn(e, cfg);
		}
		case "plan-edit": {
			const e: PlanEditEvent = {
				path: asString(p.path),
				before: asString(p.before),
				after: asString(p.after),
				agent: asAgent(p.agent),
				...(p.agentId === undefined ? {} : { agentId: asString(p.agentId) }),
			};
			return checkPlanEdit(e, cfg);
		}
		case "stop": {
			const e: StopEvent = {
				agent: asAgent(p.agent),
				callsSinceStop: asNumber(p.callsSinceStop),
				idleStops: asNumber(p.idleStops),
				ledgerText: asString(p.ledgerText),
				// P5 (20261028_0900, I-20261028-67): non-omp harnesses reach the plan-offer block
				// through this CLI, so the reply text travels like the omp adapter's does.
				...(p.reply === undefined ? {} : { reply: asString(p.reply) }),
				// 20261207_0543 P3: adapter-fetched names that must not count as live (CLI parity
				// with the omp adapter's session_stop).
				...(p.notLive === undefined ? {} : { notLive: asStringList(p.notLive) }),
			};
			return checkStop(e, cfg);
		}
		default:
			return { allow: false, reason: `unknown guard event: ${event}` };
	}
}

export async function runGuard(event: string): Promise<number> {
	if (!(GUARD_EVENTS as readonly string[]).includes(event)) {
		console.error(`unknown guard event: ${event}\n${GUARD_USAGE}`);
		return 2;
	}
	let cfg: Config;
	try {
		cfg = loadConfig();
		// P2 d: hold the mode facts to the owner's baseline before any decision reads them; a
		// reverted config is re-read so this guard sees the restored values.
		const held = verifyPlannerMode(plannerPin(cfg));
		if (held.reverted) {
			if (held.hint !== null) console.error(held.hint);
			cfg = loadConfig();
		}
	} catch (err) {
		console.error(err instanceof ConfigError ? err.message : String(err));
		return 1;
	}
	let raw = "";
	try {
		raw = await Bun.stdin.text();
	} catch {}
	let payload: unknown;
	try {
		payload = JSON.parse(raw);
	} catch {
		console.error("guard: stdin must be one JSON event object");
		return 2;
	}
	const d = decide(event, asObject(payload), cfg);
	console.log(JSON.stringify(d));
	return d.allow ? 0 : 2;
}
