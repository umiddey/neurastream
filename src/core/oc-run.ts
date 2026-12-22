import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import type { Config } from "./config.ts";
import { nowSec } from "./clock.ts";
import { exitText, helpDoc } from "./help.ts";
import { withFileLock, writeAtomicSync } from "./file-lock.ts";
import { PyFloat, pyDumps } from "./pyjson.ts";

function isIdent(s: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
}

/** One closed, in-code list of task categories. No config override, no second copy. */
export const TASK_CATEGORIES = ["plan", "implement", "fix", "test", "review", "research", "ops", "other"] as const;

/** True only for an exact, case-sensitive member of `TASK_CATEGORIES`. */
export function isTaskCategory(v: unknown): v is (typeof TASK_CATEGORIES)[number] {
	return typeof v === "string" && TASK_CATEGORIES.includes(v as (typeof TASK_CATEGORIES)[number]);
}

/**
 * Appends an open run row under the log lock, retaining the caller's pre-launch start
 * as both the row key and explicit launch evidence. Returns that unchanged start for sweeps.
 * A validated `category` is recorded with the row; anything else is omitted (read paths
 * re-validate and bucket missing/off-list rows as missing).
 */
export function ocRunsLog(cfg: Config): string {
	return join(cfg.paths.score_state, "oc-runs.jsonl");
}

/**
 * The comparison one run is an arm of. Start writes `base` (the common commit) and `input` (sha256
 * over all both arms were given); `judge` adds `exit` of the check at `commit` and `packet` (sha256).
 */
export interface CompareArm {
	id: string; arm: 1 | 2; base: string; input: string; check: string; trusted: string[];
	label?: "A" | "B"; commit?: string; packet?: string; exit?: number; leak?: boolean;
	result?: "win" | "loss" | "tie" | "void"; note?: string;
}

/** One parsed oc-runs row. */
export interface OcRunRow { [k: string]: unknown }
/** Every oc-runs row that parses, in file order. Recovery reconciliation reads these; no lock (callers that need one hold the log lock). */
export function readRunRows(cfg: Config): OcRunRow[] {
	try {
		return readFileSync(ocRunsLog(cfg), "utf8").split("\n").filter(l => l.trim()).flatMap(l => {
			try { return [JSON.parse(l) as OcRunRow]; } catch { return []; }
		});
	} catch { return []; }
}

export function appendRunRow(cfg: Config, row: { agent: string; model: string; plan: string; cwd: string; start: number; phase?: string; role?: string; category?: string; recoveryRoot?: number; attempt?: number; profile?: string; briefHash?: string; revision?: string; callBudget?: number; timeoutMs?: number; compare?: CompareArm }): number {
	const log = join(cfg.paths.score_state, "oc-runs.jsonl");
	mkdirSync(dirname(log), { recursive: true });
	return withFileLock(`${log}.lock`, () => {
		const start = row.start;
		const arm = row.compare;
		// Checked under the lock: of two concurrent starts only one may own an arm.
		if (arm && readRunRows(cfg).some(r => {
			const other = r?.compare as CompareArm | undefined;
			return other?.id === arm.id && (other.arm === arm.arm || other.input !== arm.input || other.base !== arm.base || other.result !== undefined);
		})) throw new Error(`comparison ${arm.id}: arm ${arm.arm} is already recorded, or the id was started with other input`);
		const rec: Record<string, unknown> = {
			agent: row.agent,
			model: row.model,
			plan: row.plan,
			cwd: row.cwd,
			start: new PyFloat(start),
			launchStart: new PyFloat(start),
			...(row.phase ? { phase: row.phase } : {}),
			...(row.role ? { role: row.role } : {}),
			...(isTaskCategory(row.category) ? { category: row.category } : {}),
		...(row.recoveryRoot !== undefined ? { recoveryRoot: row.recoveryRoot } : {}),
		...(row.attempt !== undefined ? { attempt: row.attempt } : {}),
		...(row.profile ? { profile: row.profile } : {}),
		...(row.briefHash ? { briefHash: row.briefHash } : {}),
		...(row.revision ? { revision: row.revision } : {}),
		...(row.callBudget !== undefined ? { callBudget: row.callBudget } : {}),
		...(row.timeoutMs !== undefined ? { timeoutMs: row.timeoutMs } : {}),
		...(arm ? { compare: arm } : {}),
		};
		appendFileSync(log, `${pyDumps(rec)}\n`);
		return start;
	});
}

/**
 * Stamps `end`/`exit`/`final` (plus optional `tail`) on the row `appendRunRow` wrote for `agent`
 * at `start` and rewrites the file in place; every other line is re-dumped as today, keeping the
 * original line when it does not parse. No-op when the row is missing or already has `end` —
 * two Mains' sweeps can both see a pane go.
 */
export function endRunRow(cfg: Config, agent: string, start: number, fields: { exit: number; final: boolean; tail?: string; failedOver?: boolean }): void {
	const log = join(cfg.paths.score_state, "oc-runs.jsonl");
	withFileLock(`${log}.lock`, () => {
		const lines = readFileSync(log, "utf8").split("\n").filter(l => l.trim());
		const idx = lines.findIndex(l => {
			try {
				const r = JSON.parse(l) as { agent?: unknown; start?: unknown };
				return r.agent === agent && r.start === start;
			} catch {
				return false;
			}
		});
		if (idx < 0) return;
		const rec = JSON.parse(lines[idx]!) as Record<string, unknown>;
		if (rec.end !== undefined) return;
		rec.end = new PyFloat(JSON.parse(pyDumps(new PyFloat(nowSec()))) as number);
		rec.exit = fields.exit;
		rec.final = fields.final;
		if (fields.tail !== undefined) rec.tail = fields.tail;
		if (fields.failedOver) rec.failedOver = true;
		const finished = pyDumps(rec);
		writeAtomicSync(
			log,
			lines
				.map((l, i) => {
					if (i === idx) return finished;
					try {
						return pyDumps(JSON.parse(l));
					} catch {
						return l; // keep the original line on parse failure
					}
				})
				.join("\n") + "\n",
		);
	});
}

export async function ocRun(args: string[], cfg: Config): Promise<number> {
	if (args.length < 3 || args[1] !== "--") return exitText(helpDoc("oc-run"));
	const agent = args[0]!;
	const cmd = args.slice(2);
	const env: NodeJS.ProcessEnv = { ...process.env };
	while (cmd.length && cmd[0]!.includes("=") && !cmd[0]!.startsWith("-")) {
		const [k, v] = cmd[0]!.split("=", 2) as [string, string];
		if (!isIdent(k)) break;
		cmd.shift();
		env[k] = v ?? "";
	}
	if (cmd.length === 0) return exitText("no command");

	const mi = cmd.indexOf("-m");
	let model = mi >= 0 && mi + 1 < cmd.length ? cmd[mi + 1]! : "?";
	const bare = cfg.oc.model_prefix.endsWith("/") ? cfg.oc.model_prefix.slice(0, -1) : cfg.oc.model_prefix;
	if (!model.startsWith(bare)) model = cfg.oc.model_prefix + model;

	const start = nowSec();
	const plan = env.NEURASTREAM_PLAN ?? env.PLAN ?? "";
	env.NEURASTREAM_AGENT_ID = agent;
	env.NEURASTREAM_LAUNCH_START = String(start);
	if (plan) env.NEURASTREAM_PLAN = plan;
	appendRunRow(cfg, { agent, model, plan, cwd: process.cwd(), start, phase: env.NEURASTREAM_PHASE, role: env.NEURASTREAM_ATTEMPT_ROLE });

	const tail: string[] = [];
	const code = await new Promise<number>(resolve => {
		const child = spawn(cmd[0]!, cmd.slice(1), { env, stdio: ["inherit", "pipe", "pipe"] });
		const dec = new TextDecoder("utf-8", { fatal: false });
		let pending = "";
		const pushText = (s: string) => {
			if (!s) return;
			process.stdout.write(s);
			pending += s;
			const parts = pending.split("\n");
			pending = parts.pop() ?? "";
			for (const part of parts) { tail.push(`${part}\n`); while (tail.length > cfg.oc.tail_lines) tail.shift(); }
		};
		const onData = (buf: Buffer) => pushText(dec.decode(buf, { stream: true }));
		let exitCode = 1;
		let closed = false;
		let outEnded = false;
		let errEnded = false;
		const finish = () => {
			if (!closed || !outEnded || !errEnded) return;
			pushText(dec.decode());
			if (pending) { tail.push(pending); while (tail.length > cfg.oc.tail_lines) tail.shift(); }
			resolve(exitCode);
		};
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		child.stdout?.on("end", () => {
			outEnded = true;
			finish();
		});
		child.stderr?.on("end", () => {
			errEnded = true;
			finish();
		});
		if (!child.stdout) outEnded = true;
		if (!child.stderr) errEnded = true;
		child.on("close", (c, signal) => {
			exitCode = c === null ? (signal ? 1 : 0) : c;
			closed = true;
			finish();
		});
		child.on("error", () => {
			exitCode = 1;
			closed = true;
			outEnded = true;
			errEnded = true;
			resolve(1);
		});
	});

	const text = tail.join("").trim();
	endRunRow(cfg, agent, start, {
		exit: code,
		final: Boolean(text) && code === 0,
		tail: text.slice(-cfg.oc.tail_chars),
	});
	return code;
}
