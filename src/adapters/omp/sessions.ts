import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Config } from "../../core/config.ts";
import type { MainSession, OwnerTurn, Run, RunMessage, RunSource, RunStatus, TaskResult } from "../../core/adapter.ts";
import { bootSec, nowSec } from "../../core/clock.ts";
import { canonicalPlan } from "../../core/episodes.ts";
import { readBudgets } from "../../core/guards.ts";
import { asObj, pyDumpsPrefix } from "../../core/pyjson.ts";
import { readLines } from "../../core/owner-log.ts";

function walk(dir: string, depth: number, out: string[]): void {
	if (depth < 0 || !existsSync(dir)) return;
	let names: string[] = [];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		const path = join(dir, name);
		let st;
		try {
			st = statSync(path);
		} catch {
			continue;
		}
		if (st.isDirectory()) walk(path, depth - 1, out);
		else if (depth === 0 && name.endsWith(".jsonl")) out.push(path);
	}
}

export function jsonlAt(root: string, levels: number): string[] {
	const out: string[] = [];
	walk(root, levels, out);
	return out;
}

export function parseTs(ts: string): number | null {
	const s = ts.slice(0, 19);
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(s)) return null;
	const [date, time] = s.split("T") as [string, string];
	const [Y, M, D] = date.split("-").map(Number);
	const [h, m, sec] = time.split(":").map(Number);
	const suffix = ts.slice(19);
	const zone = suffix.replace(/^\.\d+/, "");
	if (zone === "Z" || /^[+-]\d{2}:\d{2}$/.test(zone)) {
		const utc = Date.UTC(Y!, M! - 1, D, h, m, sec);
		const offset = zone === "Z" ? 0 : (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * (zone[0] === "+" ? 1 : -1);
		return (utc - offset * 60_000) / 1000;
	}
	if (zone !== "") return null;
	const local = new Date(Y!, M! - 1, D, h, m, sec);
	if (Number.isNaN(local.getTime())) return null;
	return local.getTime() / 1000;
}

/** The line's recorded cost total, or null when the line carried no price: absent stays null
 *  (never folded to 0) so a later fallback cannot mistake unpriced usage for an explicit zero
 *  (plan 20261213_0302 P3). */
function costOf(m: Record<string, unknown>): number | null {
	const u = asObj(m.usage);
	const c = u ? asObj(u.cost) : null;
	return c && typeof c.total === "number" ? c.total : null;
}

/** Custom session-entry type that names a herdr-spawned helper (plan 20261205_1947): the
 *  extension host writes `{ id: <name> }` at session_start; `build` reads it back so
 *  `agent-score`/`agent-ledger` see the run as a named sub instead of `MAIN hh-mm-ss`. */
export const SPAWN_NAME_ENTRY = "neurastream.agent";

// A candidate marker may be anywhere and any ASCII character may use a JSON unicode escape.
// Keep at most one maximally escaped token across fixed-size reads; build remains the authority.
const SPAWN_MARKER_PATTERN = new RegExp([...SPAWN_NAME_ENTRY].map(ch =>
	`(?:${ch === "." ? "\\." : ch}|\\\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")})`,
).join(""), "i");

function hasSpawnMarker(file: string): boolean {
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.allocUnsafe(65536);
		let carry = "";
		for (;;) {
			const count = readSync(fd, buffer, 0, buffer.length, null);
			if (count === 0) return false;
			const text = carry + buffer.toString("latin1", 0, count);
			if (SPAWN_MARKER_PATTERN.test(text)) return true;
			carry = text.slice(-(SPAWN_NAME_ENTRY.length * 6 - 1));
		}
	} finally {
		closeSync(fd);
	}
}

/** Bounded evidence stub for one pre-window file (P2b): the attempt fields the episode builder
 *  matches on, replicated with build()'s per-field last-marker-wins rules; no messages, tokens
 *  or costs. Nulls stay null so dedup keys and window checks match a full build exactly. A line
 *  longer than the bounded carry is skipped (its bytes still pattern-tested); an undated file
 *  whose skipped bytes could hide the first timestamp or a named entry returns null so the
 *  caller falls back to the exact full build, dated files never do (no Main builds). */
function evidenceOf(file: string, mtime: number): Run | null {
	const fd = openSync(file, "r");
	try {
		const dated = /^\d{4}/.test(basename(file).slice(0, -6));
		const buffer = Buffer.allocUnsafe(65536);
		let carry = Buffer.alloc(0);
		let skipping = false;
		let skippedLine = false;
		let skippedMarker = false;
		let first: number | null = null;
		let named = "";
		let launchStart: number | undefined;
		let plan: string | undefined;
		let phase: string | undefined;
		let role: string | undefined;
		const entryLine = (raw: Buffer): void => {
			if (!SPAWN_MARKER_PATTERN.test(raw.toString("latin1"))) return;
			let d: Record<string, unknown> | null = null;
			try {
				d = asObj(JSON.parse(raw.toString("utf8")) as unknown);
			} catch {
				return;
			}
			if (!d || d.type !== "custom" || d.customType !== SPAWN_NAME_ENTRY) return;
			const data = asObj(d.data);
			if (!data) return;
			if (typeof data.launchStart === "number" && Number.isFinite(data.launchStart)) launchStart = data.launchStart;
			if (typeof data.plan === "string" && data.plan) plan = canonicalPlan(data.plan);
			if (typeof data.phase === "string") phase = data.phase;
			if (typeof data.role === "string") role = data.role;
			if (typeof data.id === "string" && data.id) named = data.id;
		};
		const firstStamp = (raw: Buffer): void => {
			if (first !== null) return;
			let d: Record<string, unknown> | null;
			try {
				d = asObj(JSON.parse(raw.toString("utf8")) as unknown);
			} catch {
				return;
			}
			if (d && typeof d.timestamp === "string") {
				const ts = parseTs(d.timestamp);
				if (ts !== null) first = ts;
			}
		};
		for (;;) {
			const count = readSync(fd, buffer, 0, buffer.length, null);
			if (count === 0) break;
			let chunk = buffer.subarray(0, count);
			while (chunk.length > 0) {
				const nl = chunk.indexOf(0x0a);
				if (nl < 0) {
					// No complete line in this chunk.
					if (skipping) {
						if (SPAWN_MARKER_PATTERN.test(chunk.toString("latin1"))) skippedMarker = true;
					} else if (carry.length + chunk.length > 1048576) {
						// A line beyond the bounded carry: drop it; its bytes may hide a marker.
						skippedLine = true;
						skipping = true;
						if (SPAWN_MARKER_PATTERN.test(Buffer.concat([carry, chunk]).toString("latin1"))) skippedMarker = true;
						carry = Buffer.alloc(0);
					} else {
						carry = Buffer.concat([carry, chunk]);
					}
					break;
				}
				if (skipping) {
					if (SPAWN_MARKER_PATTERN.test(chunk.subarray(0, nl).toString("latin1"))) skippedMarker = true;
					skipping = false;
					carry = Buffer.alloc(0);
				} else {
					const raw = carry.length ? Buffer.concat([carry, chunk.subarray(0, nl)]) : chunk.subarray(0, nl);
					carry = Buffer.alloc(0);
					if (raw.length) {
						entryLine(raw);
						firstStamp(raw);
					}
				}
				chunk = chunk.subarray(nl + 1);
			}
		}
		if (carry.length) {
			entryLine(carry);
			firstStamp(carry);
		}
		if (!dated && skippedLine && (first === null || skippedMarker)) return null;
		const run: Run = {
			...(launchStart === undefined ? {} : { launchStart }),
			...(plan === undefined ? {} : { plan }),
			...(phase === undefined ? {} : { phase }),
			...(role === undefined ? {} : { role }),
			id: named || runIdOf(file),
			kind: dated && !named ? "main" : "sub",
			model: "unknown",
			calls: 0,
			tokens: 0,
			cacheRead: 0,
			cost: 0,
			inputTokens: 0,
			prefillTokens: 0,
			status: "done",
			statusDetail: "",
			startedAt: first,
			lastWriteAt: mtime,
			endedAt: null,
			messages: [],
			scoreModel: "",
			scoreCost: 0,
			scoreHours: 0,
			scoreRunning: false,
			scoreSurvived: false,
			scoreEnd: "",
		};
		return run;
	} finally {
		closeSync(fd);
	}
}

/** Ledger run id for a session file: `MAIN <HH-MM-SS>` for dated main files, stem otherwise. */
export function runIdOf(file: string): string {
	const stem = basename(file).slice(0, -6);
	return /^\d{4}/.test(stem) ? `MAIN ${stem.slice(11, 19)}` : stem;
}

function agentsDirOf(root: string, cfg: Config): string {
	return cfg.adapter?.pins || join(dirname(root), "agents");
}

function frontmatterModel(agent: string, dir: string): string | null {
	let text: string;
	try {
		text = readFileSync(join(dir, `${agent}.md`), "utf8");
	} catch {
		return null;
	}
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	const m = /^model:\s*(\S+)/m.exec(fm?.[1] ?? "");
	return m?.[1] ?? null;
}

function spawnedAgent(parentFile: string, stem: string): string | null {
	let text: string;
	try {
		text = readFileSync(parentFile, "utf8");
	} catch {
		return null;
	}
	for (const line of text.split("\n")) {
		if (!line.includes(stem)) continue;
		let d: Record<string, unknown> | null;
		try {
			d = asObj(JSON.parse(line) as unknown);
		} catch {
			continue;
		}
		if (!d) continue;
		const msg = asObj(d.message) ?? d;
		const content = Array.isArray(msg.content) ? msg.content : [];
		for (const part of content) {
			const call = asObj(part);
			if (!call || call.name !== "task") continue;
			const args = asObj(call.arguments);
			const tasks = args && Array.isArray(args.tasks) ? args.tasks : [];
			for (const item of tasks) {
				const task = asObj(item);
				if (task && task.name === stem && typeof task.agent === "string" && task.agent) return task.agent;
			}
		}
	}
	return null;
}
function build(file: string, cfg: Config, mtime: number, agentsDir: string): Run | null {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return null;
	}
	const stem = basename(file).slice(0, -6);
	// A herdr-spawned helper's dated file carries the spawn-name marker (plan 20261205_1947);
	// seeing it flips both below so the file builds as a named sub.
	let isMain = /^\d{4}/.test(stem);
	let id = runIdOf(file);
	const attempt: Pick<Run, "launchStart" | "plan" | "phase" | "role"> = {};
	let model = "unknown";
	let scoreModel = "unknown";
	let sawProviderModel = false;
	let sawAssistant = false;
	let parentSession = "";
	let calls = 0;
	let tokens = 0;
	let cache = 0;
	let cost = 0;
	let scoreCost = 0;
	let err = "";
	let scoreErr = "";
	let exited = false;
	let yielded = false;
	let waiting = "";
	let final = false;
	let first: number | null = null;
	let last: number | null = null;
	let inputTokens = 0;
	let prefillTokens = 0;
	const messages: RunMessage[] = [];

	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let d: Record<string, unknown>;
		try {
			const parsed = JSON.parse(line) as unknown;
			const obj = asObj(parsed);
			if (!obj) continue;
			d = obj;
		} catch {
			continue;
		}
		if (d.type === "custom" && d.customType === SPAWN_NAME_ENTRY) {
			const data = asObj(d.data);
			const named = data?.id;
			if (typeof data?.launchStart === "number" && Number.isFinite(data.launchStart)) attempt.launchStart = data.launchStart;
			if (typeof data?.plan === "string" && data.plan) attempt.plan = canonicalPlan(data.plan);
			if (typeof data?.phase === "string") attempt.phase = data.phase;
			if (typeof data?.role === "string") attempt.role = data.role;
			if (typeof named === "string" && named) {
				// The spawn --name replaces the dated file's `MAIN hh-mm-ss` id; every
				// isMain / id.startsWith("MAIN") check below now sees a sub.
				id = named;
				isMain = false;
			}
		}
		const ts = typeof d.timestamp === "string" ? parseTs(d.timestamp) : null;
		if (ts !== null) {
			first = first ?? ts;
			last = ts;
		}
		if (d.customType === "session_exit") exited = true;
		if (d.customType === "tool_execution_start") {
			const data = asObj(d.data) ?? {};
			waiting = data.toolName === "wait" ? `WAITING: ${String(data.intent ?? "").slice(0, 40)}` : "";
		}
		const m = asObj(d.message) ?? d;
		if (d.type === "session" && typeof d.parentSession === "string") parentSession = d.parentSession;
		if (m.role === "assistant") {
			sawAssistant = true;
			exited = false;
			yielded = false;
			const content = Array.isArray(m.content) ? m.content : [];
			const texts = content
				.filter((c): c is Record<string, unknown> => asObj(c) !== null && asObj(c)?.type === "text")
				.map(c => String(c.text ?? ""));
			final = (m.stopReason === "stop" || m.stopReason === "end_turn") && texts.some(t => t.trim());
		}
		if (m.role === "toolResult") waiting = "";
		if (m.role === "toolResult" && m.toolName === "yield" && !m.isError) yielded = true;
		if (m.model && m.provider) {
			model = `${m.provider}/${m.model}`;
			scoreModel = model;
			sawProviderModel = true;
		} else if (typeof m.model === "string" && m.model.includes("/")) {
			model = m.model;
		}
		const u = asObj(m.usage);
		const lineCost = costOf(m);
		scoreCost += lineCost ?? 0;
		if (u && "totalTokens" in u) {
			calls += 1;
			tokens += typeof u.totalTokens === "number" ? u.totalTokens : 0;
			cache += typeof u.cacheRead === "number" ? u.cacheRead : 0;
			const c = asObj(u.cost);
			cost += c && typeof c.total === "number" ? c.total : 0;
		}
		if (m.role === "assistant" && u) {
			const input = typeof u.input === "number" ? u.input : 0;
			const cr = typeof u.cacheRead === "number" ? u.cacheRead : 0;
			const cw = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
			inputTokens = input + cr + cw;
			prefillTokens += inputTokens;
		}
		if (typeof m.errorMessage === "string") {
			const head = m.errorMessage.split("\n")[0] ?? "";
			err = head.slice(0, 90);
			scoreErr = head.slice(0, 80);
		} else if (m.role === "assistant" && (m.stopReason === "stop" || m.stopReason === "end_turn" || m.stopReason === "toolUse")) {
			err = "";
			scoreErr = "";
		}
		if (isMain) {
			messages.push({
				role: typeof m.role === "string" ? m.role : "",
				cost: lineCost,
				text: pyDumpsPrefix(m.content ?? "", 20000),
				ts,
			});
		} else if (m.role === "user" && !messages.length) {
			// A sub keeps only its first user message: results (src/core/results.ts) price the run
			// by the plan path that message names.
			messages.push({ role: "user", cost: lineCost, text: pyDumpsPrefix(m.content ?? "", 20000), ts });
		}
	}

	if (!sawProviderModel && model === "unknown" && !isMain && parentSession) {
		const fromFile = frontmatterModel(spawnedAgent(parentSession, stem) ?? "", agentsDir);
		if (fromFile) {
			model = fromFile;
			scoreModel = fromFile;
		}
	}

	const done = yielded || final;
	const idle = Math.floor((nowSec() - mtime) / 60);
	let state: string;
	if (!id.startsWith("MAIN") && (yielded || final)) state = "done";
	else if (!exited && !err) {
		state = (waiting || "RUNNING") + (idle >= cfg.ledger.idle_show_min ? ` (idle ${idle}m)` : "");
	} else if (id.startsWith("MAIN")) state = "done";
	else state = `DIED: ${err || "exited without a result"}`;
	let neverReplied = false;
	if (!isMain && !sawAssistant && state.startsWith("RUNNING") && idle >= cfg.ledger.idle_show_min) {
		state = "DIED: never replied";
		neverReplied = true;
	}
	// A session last written before the machine's boot time cannot be alive: the reboot killed it
	// (INCIDENT I-20261103-81). Main's own rows keep the idle bound; a crash without a reboot
	// (no boot-time evidence) is out of scope.
	let bootDead = false;
	const boot = bootSec();
	if (!id.startsWith("MAIN") && !exited && !err && !done && boot !== null && mtime < boot) {
		state = "DIED: killed before the last boot";
		bootDead = true;
	}
	if ((state.startsWith("RUNNING") || state.startsWith("WAITING")) && !id.startsWith("MAIN")) {
		const cap = readBudgets(cfg.paths.queue_state)[id] ?? cfg.guards.sub_max_calls;
		if (calls > cap) state += ` OVER-BUDGET(${calls}>${cap} calls)`;
	}
	let status: RunStatus = "done";
	if (state.startsWith("WAITING")) status = "waiting";
	else if (state.startsWith("RUNNING")) status = "running";
	else if (state.startsWith("DIED")) status = "died";

	const run: Run = {
		...attempt,
		id,
		kind: isMain ? "main" : "sub",
		model,
		calls,
		tokens,
		cacheRead: cache,
		cost,
		inputTokens,
		prefillTokens,
		status,
		statusDetail: state,
		startedAt: first,
		lastWriteAt: mtime,
		endedAt: last,
		// Subs: build() above keeps only the first user message, which results.ts prices by.
		messages,
		scoreModel,
		scoreCost,
		scoreHours: ((last ?? 0) - (first ?? 0)) / 3600,
		scoreRunning: neverReplied || bootDead ? false : !exited && !scoreErr && !done,
		scoreSurvived: neverReplied ? false : done && !scoreErr,
		scoreEnd: scoreErr || (done ? "done" : "no final message"),
	};
	return run;
}

function readMain(file: string): MainSession {
	const calls: { inputPlusCache: number }[] = [];
	let lastUser: { at: string; text: string } | null = null;
	const text = readFileSync(file, "utf8");
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let d: Record<string, unknown>;
		try {
			const obj = asObj(JSON.parse(line) as unknown);
			if (!obj) continue;
			d = obj;
		} catch {
			continue;
		}
		const m = asObj(d.message);
		if (!m) continue;
		const u = asObj(m.usage);
		if (m.role === "assistant" && u) {
			const input = typeof u.input === "number" ? u.input : 0;
			const cr = typeof u.cacheRead === "number" ? u.cacheRead : 0;
			const cw = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
			calls.push({ inputPlusCache: input + cr + cw });
		}
		if (m.role === "user") {
			const c = m.content;
			const body = typeof c === "string"
				? c
				: (Array.isArray(c) ? c : [])
					.filter((p): p is Record<string, unknown> => asObj(p) !== null)
					.map(p => String(p.text ?? ""))
					.join(" ");
			if (body.trim() && !body.trimStart().startsWith("<")) {
				lastUser = {
					at: typeof d.timestamp === "string" ? d.timestamp : "?",
					text: body.trim().replaceAll("\n", " "),
				};
			}
		}
	}
	return { file, calls, lastUser };
}

export function ompRunSource(root: string, cfg: Config): RunSource {
	return {
		listRuns(since: number, opts?: { subOnly?: boolean }): Run[] {
			const files = [...jsonlAt(root, 1), ...jsonlAt(root, 2)];
			const runs: Run[] = [];
			for (const file of files) {
				let mtime: number;
				try {
					mtime = statSync(file).mtimeMs / 1000;
				} catch {
					continue;
				}
				if (mtime < since) continue;
				// Undated files are subs; dated files need full-file candidate discovery before build.
				if (opts?.subOnly && /^\d{4}/.test(basename(file).slice(0, -6))) {
					try {
						if (!hasSpawnMarker(file)) continue;
					} catch {
						continue;
					}
				}
				const run = build(file, cfg, mtime, agentsDirOf(root, cfg));
				if (run) runs.push(run);
			}
			return runs;
		},
		/** Evidence-only stubs for files last written before `since` (P2b): dated files enter only
		 *  through the bounded marker discovery, never a Main build; an undated file whose bounded
		 *  scan cannot extract its exact evidence falls back to its full build. */
		listRunEvidence(since: number, opts?: { subOnly?: boolean }): Run[] {
			const files = [...jsonlAt(root, 1), ...jsonlAt(root, 2)];
			const runs: Run[] = [];
			for (const file of files) {
				let mtime: number;
				try {
					mtime = statSync(file).mtimeMs / 1000;
				} catch {
					continue;
				}
				if (mtime >= since) continue;
				if (/^\d{4}/.test(basename(file).slice(0, -6))) {
					if (!opts?.subOnly) continue;
					try {
						if (!hasSpawnMarker(file)) continue;
					} catch {
						continue;
					}
				}
				try {
					const run = evidenceOf(file, mtime) ?? build(file, cfg, mtime, agentsDirOf(root, cfg));
					if (run) runs.push(run);
				} catch {
					continue;
				}
			}
			return runs;
		},
		mainSession(file?: string): MainSession | null {
			if (file) {
				if (!existsSync(file)) return null;
				return readMain(file);
			}
			const files = jsonlAt(root, 1);
			if (files.length === 0) return null;
			let best = files[0]!;
			let bestMt = statSync(best).mtimeMs;
			for (const f of files.slice(1)) {
				const mt = statSync(f).mtimeMs;
				if (mt > bestMt) {
					best = f;
					bestMt = mt;
				}
			}
			return readMain(best);
		},
	};
}

function ompSessionsRoot(cfg: Config): string {
	return ((!cfg.adapter?.name || cfg.adapter.name === "omp") && cfg.adapter?.sessions) || join(cfg.paths.home, ".omp", "agent", "sessions");
}

export function defaultRunSource(cfg: Config): RunSource {
	return ompRunSource(ompSessionsRoot(cfg), cfg);
}

/** The text of a user message: a string, or the text parts joined. */
function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(p => asObj(p))
		.filter((p): p is Record<string, unknown> => p !== null && typeof p.text === "string")
		.map(p => p.text as string)
		.join(" ");
}

/** A Main reply's text, or null when it is not one: no text parts, or a tool call in it. */
function replyText(message: Record<string, unknown>): string | null {
	if (!Array.isArray(message.content)) return null;
	const parts = message.content.map(p => asObj(p));
	if (parts.some(p => p?.type === "toolCall")) return null;
	const text = parts
		.filter((p): p is Record<string, unknown> => p !== null && p.type === "text" && typeof p.text === "string")
		.map(p => p.text as string)
		.join("\n")
		.trim();
	return text || null;
}

/** The owner's prompts and Main's replies in the depth-1 session files, at or after the epoch second `since` (plan 20261109_2335 P3). Each file is read newest line first, so a reply is the last text message before the next user line; a message with a tool call, or one that did not stop, is not a reply, as on the live path. Unparsable lines are skipped. */
export function ompOwnerTurns(root: string, since: number): OwnerTurn[] {
	const out: OwnerTurn[] = [];
	for (const file of jsonlAt(root, 1)) {
		let mtime: number;
		try {
			mtime = statSync(file).mtimeMs / 1000;
		} catch {
			continue;
		}
		if (mtime < since) continue;
		let reply: { at: number; text: string } | undefined;
		for (const line of readLines(file)) {
			let obj: Record<string, unknown> | null;
			try {
				obj = asObj(JSON.parse(line) as unknown);
			} catch {
				continue;
			}
			const message = obj ? asObj(obj.message) : null;
			const at = obj && typeof obj.timestamp === "string" ? parseTs(obj.timestamp) : null;
			if (!message || at === null) continue;
			if (message.role === "assistant") {
				if (reply === undefined && message.stopReason === "stop") {
					const text = replyText(message);
					if (text) reply = { at, text };
				}
				continue;
			}
			if (message.role !== "user") continue;
			const prompt = userText(message.content).trim();
			if (prompt && at >= since) out.push({ at, role: "owner", text: prompt });
			if (reply && reply.at >= since) out.push({ at: reply.at, role: "main", text: reply.text });
			reply = undefined;
		}
	}
	return out;
}

export function defaultOwnerTurns(cfg: Config, since: number): OwnerTurn[] {
	return ompOwnerTurns(ompSessionsRoot(cfg), since);
}

/**
 * Completed subagent task-results announced in one Main session file. Two carriers:
 * `custom_message` lines of `customType` "async-result" whose content carries
 * `<task-result id="X" … status="completed">` (trimmed real case:
 * tests/fixtures/incidents/async-result-line.json), and `wait` toolResults — Main's `wait`
 * returns the finished jobs' `<task-result …>` blocks in its text (trimmed real case:
 * tests/fixtures/incidents/wait-toolresult-line.json; P3 fix B: results Main receives through
 * wait were invisible here, so D1 never saw them). A line without a readable timestamp is
 * skipped — without one the contradiction grace cannot be aged.
 */
export function completedResults(text: string): TaskResult[] {
	const out: TaskResult[] = [];
	for (const line of text.split("\n")) {
		const isAsync = line.includes('"async-result"');
		const isWait = line.includes('"toolName":"wait"');
		if (!isAsync && !isWait) continue;
		let d: Record<string, unknown> | null = null;
		try {
			d = asObj(JSON.parse(line) as unknown);
		} catch {
			d = null;
		}
		if (!d) continue;
		const ts = typeof d.timestamp === "string" ? parseTs(d.timestamp) : null;
		if (ts === null) continue;
		if (isAsync) {
			if (d.type !== "custom_message" || d.customType !== "async-result") continue;
			const content = typeof d.content === "string" ? d.content : "";
			const m = /<task-result\s+id="([^"]+)"[^>]*\bstatus="completed"/.exec(content);
			if (m) out.push({ agent: m[1]!, ts });
			continue;
		}
		const m = asObj(d.message);
		if (!m || m.role !== "toolResult" || m.toolName !== "wait") continue;
		const content = Array.isArray(m.content)
			? m.content.map((p) => asObj(p)?.text).filter((t): t is string => typeof t === "string").join("\n")
			: typeof m.content === "string"
				? m.content
				: "";
		for (const hit of content.matchAll(/<task-result\s+id="([^"]+)"[^>]*\bstatus="completed"/g)) {
			out.push({ agent: hit[1]!, ts });
		}
	}
	return out;
}

/** `completedResults` of the newest Main session file (the one `mainSession()` picks). */
export function defaultCompletedResults(cfg: Config): TaskResult[] {
	try {
		const s = defaultRunSource(cfg).mainSession();
		return s ? completedResults(readFileSync(s.file, "utf8")) : [];
	} catch {
		return [];
	}
}
