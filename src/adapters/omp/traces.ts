// Session-file trace reader: replays one run's raw activity as TraceEvents (plan
// 20261024_0300 P1). Run-id derivation matches the ledger (src/adapters/omp/sessions.ts):
// dated depth-1 files are main runs with id `MAIN <HH-MM-SS>` from the stem, deeper files are
// subagent runs with the bare stem as id. Every line type this harness writes that carries
// trace-relevant data is mapped; anything else (session banners, custom lines, compaction
// notes, unparseable lines) is skipped.

import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../../core/config.ts";
import type { DumpRef, RelatedTrace, Run, TraceEvent, TraceRun, TraceSource, TraceUsage } from "../../core/adapter.ts";
import type { DumpParts, DumpTokens } from "../../core/trace-bloat.ts";
import type { SpawnBrief } from "../../core/trace-briefs.ts";
import { bufferHasJsonToken, fileHasJsonToken, jsonlAt, makeJsonTokenMatcher, parseTs, runIdOf, defaultRunSource } from "./sessions.ts";
import { asObj } from "../../core/pyjson.ts";
import { collectTraceRuns, createTraceSource } from "../shared.ts";
import { readEvents } from "../../core/agent-score.ts";
import { buildEpisodes, type Episode, type EpisodeScoreEvent } from "../../core/episodes.ts";

function str(v: unknown): string | undefined {
	return typeof v === "string" && v !== "" ? v : undefined;
}

function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function usageOf(u: unknown): TraceUsage | undefined {
	const o = asObj(u);
	if (!o) return undefined;
	const c = asObj(o.cost);
	return {
		input: num(o.input),
		output: num(o.output),
		cacheRead: num(o.cacheRead),
		cacheWrite: num(o.cacheWrite),
		totalTokens: num(o.totalTokens),
		cost: c && typeof c.total === "number" && Number.isFinite(c.total) ? c.total : null,
	};
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((p) => (asObj(p)?.type === "text" ? String(asObj(p)?.text ?? "") : ""))
		.filter((t) => t !== "")
		.join("\n");
}

/** Every trace event in one session file, in file order. */
export function parseTraceFile(file: string, runId: string): TraceEvent[] {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const out: TraceEvent[] = [];
	const seenMessages = new Set<string>();
	const ambiguousMessages = new Set<string>();
	let ordinal = 0;
	for (const line of text.split("\n")) {
		ordinal++;
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		const d = asObj(parsed);
		if (!d) continue;
		const ts = typeof d.timestamp === "string" ? parseTs(d.timestamp) : null;
		if (d.type === "model_change") {
			out.push({
				kind: "modelChange",
				ts,
				runId,
				model: str(d.model),
				provider: str(d.provider),
				fallback: d.resolvedModelIsFallback === true ? true : undefined,
			});
			continue;
		}
		if (d.type === "model_usage") {
			const usage = usageOf(d.usage);
			const messageKey = str(d.messageId) ? `${file}#id:${d.messageId}` : undefined;
			if (usage) out.push({ kind: "usage", ts, runId, messageKey, model: str(d.model), provider: str(d.provider), usage });
			continue;
		}
		const m = asObj(d.message) ?? (d.type === "message" || d.role ? d : null);
		if (!m) continue;
		const role = str(m.role);
		const model = str(m.model);
		const provider = str(m.provider);
		const api = str(m.api);
		const usage = usageOf(m.usage);
		const messageKey = `${file}#${str(d.id) ? `id:${d.id}` : `line:${ordinal}`}`;
		if (role === "assistant") {
			if (seenMessages.has(messageKey)) ambiguousMessages.add(messageKey);
			seenMessages.add(messageKey);
			const content = Array.isArray(m.content) ? m.content : [];
			for (const part of content) {
				const p = asObj(part);
				if (!p) continue;
				if (p.type === "text") {
					const t = String(p.text ?? "");
					if (t.trim()) out.push({ kind: "assistantText", ts, runId, messageKey, text: t, model, provider, api, usage, responseId: str(m.responseId) });
				} else if (p.type === "toolCall") {
					out.push({
						kind: "toolCall",
						messageKey,
						ts,
						runId,
						tool: str(p.name) ?? "?",
						args: asObj(p.arguments) ?? {},
						callId: str(p.id),
						model,
						provider,
						api,
						usage,
						responseId: str(m.responseId),
					});
				}
			}
			// An assistant message with no content at all would vanish (nothing to map); an empty
			// text marks it so the phantom-output rule can see billed tokens with no words. An
			// aborted or errored stream (owner interrupt, provider error) drops its partial content
			// while keeping the usage of what streamed, so it is not marked.
			if (content.length === 0 && m.stopReason !== "aborted" && m.stopReason !== "error") {
				out.push({ kind: "assistantText", ts, runId, messageKey, text: "", model, provider, api, usage, responseId: str(m.responseId) });
			}
		} else if (role === "toolResult") {
			out.push({
				kind: "toolResult",
				ts,
				runId,
				tool: str(m.toolName) ?? "?",
				callId: str(m.toolCallId),
				isError: m.isError === true,
				text: textOf(m.content),
				usage,
			});
		}
	}
	for (const event of out) if (event.messageKey && ambiguousMessages.has(event.messageKey)) delete event.messageKey;
	return out;
}

/** Every run id with a trace under the root, each mapped to its newest file. */
export function ompTraceRuns(root: string): TraceRun[] {
	return collectTraceRuns([...jsonlAt(root, 1), ...jsonlAt(root, 2)], runIdOf, false);
}

/** Read only the session banner at the start of a trace; null means it is unreadable. */
export function ompTraceStart(file: string): number | null {
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch {
		return null;
	}
	const buffer = Buffer.allocUnsafe(4096);
	try {
		const bytes = readSync(fd, buffer, 0, buffer.length, 0);
		for (const line of buffer.toString("utf8", 0, bytes).split("\n")) {
			try {
				const value = JSON.parse(line) as { type?: unknown; timestamp?: unknown };
				if (value.type === "session" && typeof value.timestamp === "string") return parseTs(value.timestamp);
			} catch {}
		}
		return null;
	} finally {
		closeSync(fd);
	}
}

/** The harness log dir holding the whole failed requests (http-4xx dumps), named by epoch ms. */
export function ompDumpDir(home: string): string {
	return join(home, ".omp", "logs", "http-400-requests");
}

/**
 * Every request dump under the harness log dir, oldest first. Dumps are named
 * `<epoch ms of the failed request>-<request id>.json`; anything else in the dir is not a dump.
 */
export function ompDumps(home: string): DumpRef[] {
	let names: string[];
	try {
		names = readdirSync(ompDumpDir(home));
	} catch {
		return [];
	}
	const out: DumpRef[] = [];
	for (const name of names) {
		const m = /^(\d+)-[A-Za-z0-9]+\.json$/.exec(name);
		if (m) out.push({ file: join(ompDumpDir(home), name), ms: Number(m[1]) });
	}
	return out.sort((a, b) => a.ms - b.ms);
}

/** Model requested by a failed request dump, if the JSON contains one. */
export function dumpModel(file: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		const o = asObj(parsed);
		const body = asObj(o?.body);
		return str(body?.model) ?? str(o?.model);
	} catch {
		return undefined;
	}
}

/**
 * What a dumped request's prompt is made of, in JSON.stringify characters: body.system,
 * body.messages and every body.tools[] entry with its name (a nameless tool keeps its bytes
 * as "?"). A dump the reader cannot open or parse breaks down to zeros — a broken dump must
 * not look like a prompt that was mostly empty.
 */
export function dumpParts(file: string): DumpParts {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return { system: 0, messages: 0, tools: [] };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { system: 0, messages: 0, tools: [] };
	}
	const o = asObj(parsed);
	const body = asObj(o?.body) ?? o ?? {};
	const tools = Array.isArray(body.tools) ? body.tools : [];
	return {
		system: body.system === undefined ? 0 : JSON.stringify(body.system).length,
		messages: body.messages === undefined ? 0 : JSON.stringify(body.messages).length,
		tools: tools.map((t) => ({ name: str(asObj(t)?.name) ?? "?", bytes: JSON.stringify(t).length })),
	};
}

/**
 * What one dumped request's error response states about its own prompt: "<N> tokens > <M>
 * maximum" (the provider's rejection line) — or, when that shape is missing, a bare
 * "<N> tokens" — plus the request's model. A dump whose error response states no count, or a
 * dump the reader cannot open or parse, states nothing: a flag must never be guessed from
 * bytes alone.
 */
export function dumpPromptTokens(file: string): DumpTokens | null {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	const o = asObj(parsed);
	const body = asObj(o?.body) ?? o ?? {};
	const message = str(asObj(o?.errorResponse)?.message);
	if (message === undefined) return null;
	const count = (v: string | undefined) => {
		const n = v === undefined ? NaN : Number(v.replaceAll(",", ""));
		return Number.isFinite(n) ? n : undefined;
	};
	const m = /(\d[\d,]*)\s*tokens?\s*>\s*([\d,]+)\s*maximum/.exec(message);
	const tokens = count(m?.[1]) ?? count(/(\d[\d,]*)\s*tokens?\b(?!\s*>)/.exec(message)?.[1]);
	if (tokens === undefined) return null;
	const out: DumpTokens = { tokens };
	const limit = count(m?.[2]);
	if (limit !== undefined) out.limit = limit;
	const model = str(body.model);
	if (model !== undefined) out.model = model;
	return out;
}

/** TraceSource over a sessions root: dated main files at depth 1, subagent files at depth 2. */
export function ompTraceSource(root: string): TraceSource {
	return createTraceSource(root, ompTraceRuns, parseTraceFile);
}

/** TraceSource for agent-score, over the config's sessions root (the traces CLI's root rule). */
export function ompScoreTraces(cfg: Config): TraceSource {
	return ompTraceSource(cfg.adapter?.sessions || join(cfg.paths.home, ".omp", "agent", "sessions"));
}

/**
 * The subagent runs of one Main run: the depth-2 session files under the Main file's session
 * dir (plan 20261024_0301 P5) — the runs Main spawned there, whose results Main's report cites.
 * Non-Main run ids have none.
 */
export function subagentTraces(root: string, mainRunId: string): RelatedTrace[] {
	if (!mainRunId.startsWith("MAIN ")) return [];
	const main = ompTraceRuns(root).find((r) => r.runId === mainRunId);
	if (!main) return [];
	return jsonlAt(dirname(main.file), 1).map((file) => {
		const name = runIdOf(file);
		let mtimeSec = 0;
		try {
			mtimeSec = statSync(file).mtimeMs / 1000;
		} catch {}
		return { name, mtimeSec, events: parseTraceFile(file, name) };
	});
}

const SPAWNED_MATCHER = makeJsonTokenMatcher("Spawned");
const TOOL_RESULT_MATCHER = makeJsonTokenMatcher("toolResult");
const TOOL_CALL_MATCHER = makeJsonTokenMatcher("toolCall");
const TASK_MATCHER = makeJsonTokenMatcher("task");

/** The spawn briefs in one session file; the CLI calls this per file so it never rescans the root. */
export function spawnBriefsIn(file: string, _runId: string): SpawnBrief[] {
	try {
		if (!fileHasJsonToken(file, SPAWNED_MATCHER)) return [];
	} catch {
		return [];
	}
	const results = new Map<string, { isError: boolean; text: string }>();
	const calls: Array<{ ts: number | null; callId: string; args: Record<string, unknown> }> = [];
	const processLine = (raw: Buffer): void => {
		const isResult = bufferHasJsonToken(raw, raw.length, TOOL_RESULT_MATCHER);
		const isTaskCall = !isResult && bufferHasJsonToken(raw, raw.length, TOOL_CALL_MATCHER) && bufferHasJsonToken(raw, raw.length, TASK_MATCHER);
		if (!isResult && !isTaskCall) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw.toString("utf8"));
		} catch {
			return;
		}
		const d = asObj(parsed);
		if (!d) return;
		const m = asObj(d.message) ?? (d.type === "message" || d.role ? d : null);
		if (!m) return;
		const role = str(m.role);
		if (role === "toolResult") {
			const callId = str(m.toolCallId);
			if (callId) results.set(callId, { isError: m.isError === true, text: textOf(m.content) });
			return;
		}
		if (role !== "assistant") return;
		const ts = typeof d.timestamp === "string" ? parseTs(d.timestamp) : null;
		const content = Array.isArray(m.content) ? m.content : [];
		for (const part of content) {
			const p = asObj(part);
			if (!p || p.type !== "toolCall" || str(p.name) !== "task") continue;
			const callId = str(p.id);
			if (callId) calls.push({ ts, callId, args: asObj(p.arguments) ?? {} });
		}
	};
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch {
		return [];
	}
	try {
		const buffer = Buffer.allocUnsafe(65536);
		const pieces: Buffer[] = [];
		let carryBytes = 0;
		for (;;) {
			const count = readSync(fd, buffer, 0, buffer.length, null);
			if (count === 0) break;
			let chunk = buffer.subarray(0, count);
			while (chunk.length > 0) {
				const nl = chunk.indexOf(0x0a);
				if (nl < 0) {
					pieces.push(Buffer.from(chunk));
					carryBytes += chunk.length;
					break;
				}
				let raw: Buffer;
				if (pieces.length === 0) {
					raw = chunk.subarray(0, nl);
				} else {
					if (nl > 0) pieces.push(chunk.subarray(0, nl));
					raw = Buffer.concat(pieces, carryBytes + nl);
					pieces.length = 0;
					carryBytes = 0;
				}
				if (raw.length) processLine(raw);
				chunk = chunk.subarray(nl + 1);
			}
		}
		if (pieces.length > 0) processLine(Buffer.concat(pieces, carryBytes));
	} finally {
		closeSync(fd);
	}
	const out: SpawnBrief[] = [];
	for (const e of calls) {
		const res = results.get(e.callId);
		if (!res || res.isError || !res.text.startsWith("Spawned")) continue;
		const named = new Set([...res.text.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? ""));
		const context = str(e.args.context) ?? "";
		const tasks = Array.isArray(e.args.tasks) ? e.args.tasks : [];
		for (const t of tasks) {
			const task = asObj(t);
			const name = str(task?.name);
			if (!task || !name || !named.has(name)) continue;
			const brief = [context, str(task.task) ?? ""].filter((s) => s !== "").join("\n\n");
			out.push({ agent: name, brief, ts: e.ts });
		}
	}
	return out;
}

/** Episodes (P1) over the config's sessions root: the runs, their score events and spawn briefs since the cutoff — the builder `labels episodes/import/update/export` and the main-start daily update share. */
export function ompEpisodes(cfg: Config, cutoff: number): Episode[] {
	const root = cfg.adapter?.sessions || join(cfg.paths.home, ".omp", "agent", "sessions");
	const briefs = ompTraceRuns(root)
		.filter(run => run.mtimeSec >= cutoff)
		.flatMap(run => spawnBriefsIn(run.file, run.runId));
	return buildEpisodes(defaultRunSource(cfg), readEvents(cfg), briefs, cutoff);
}

/** Single-pass `labels update` inputs (P2d): reads full runs, pre-window evidence stubs, and spawn briefs once at `minCutoff` so watermark and window builds share one disk pass. */
export function ompLabelUpdateInputs(cfg: Config, minCutoff: number, events: EpisodeScoreEvent[]): { runs: Run[]; episodesFor: (cutoff: number) => Episode[] } {
	const root = cfg.adapter?.sessions || join(cfg.paths.home, ".omp", "agent", "sessions");
	const source = defaultRunSource(cfg);
	const runs = source.listRuns(minCutoff, { subOnly: true });
	const evidence = source.listRunEvidence?.(minCutoff, { subOnly: true }) ?? [];
	const datedBriefs = ompTraceRuns(root)
		.filter(run => run.mtimeSec >= minCutoff)
		.map(run => ({ mtimeSec: run.mtimeSec, briefs: spawnBriefsIn(run.file, run.runId) }));
	return {
		runs,
		episodesFor(cutoff: number): Episode[] {
			const windowRuns = cutoff <= minCutoff ? runs : runs.filter(r => r.lastWriteAt >= cutoff);
			const windowEvidence = cutoff <= minCutoff ? evidence : [...runs.filter(r => r.lastWriteAt < cutoff), ...evidence];
			const briefs = datedBriefs.filter(b => b.mtimeSec >= cutoff).flatMap(b => b.briefs);
			return buildEpisodes({
				listRuns: () => windowRuns,
				listRunEvidence: () => windowEvidence,
				mainSession: () => null,
			}, events, briefs, cutoff);
		},
	};
}
