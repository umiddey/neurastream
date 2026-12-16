// Incidents: problems the system itself finds, in one JSONL store under the queue state dir
// (<paths.queue_state>/incidents.jsonl, the directory cancel-pending.json lives in). An incident
// record starts the story; resolution records ({type:"plan"|"dismiss"|"fixed", id, ...}) end it.
// While an incident is open (no resolution yet) the guards inject it into every Main prompt and
// refuse spawns and the stop (src/core/guards.ts), so a found bug is deterministically pushed,
// not remembered. A repeat sighting of an open fingerprint updates count and lastSeen on the
// existing record instead of adding a second incident; after a resolution the same fingerprint
// opens a new incident. Sources: realtime (detectors), daily, weekly, main (`incident add`),
// findings (plan-guard: the Findings: items of a subagent's new Progress entry), watch (the
// src/core/watch.ts watcher: failed/stale heartbeats, failed units).

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { nowSec, strftime } from "./clock.ts";
import type { Config } from "./config.ts";
import { withFileLock, writeAtomicSync } from "./file-lock.ts";
import * as q from "./queue/lib.ts";

export type IncidentSource = "realtime" | "daily" | "weekly" | "main" | "findings" | "traces" | "watch";

export interface IncidentRec {
	id: string;
	fingerprint: string;
	source: IncidentSource;
	kind: string;
	summary: string;
	evidence: string;
	ts: number;
	count: number;
	lastSeen: number;
	/** The guard rule id a block-then-bypass finding refused; guard scoring reads it (P9a). */
	rule?: string;
	/** Explicit common link for attention grouping (plan 20261213_0502 P2); incidents sharing a
	 *  group post together in the digest/budget, every incident id preserved. */
	group?: string;
}

export type ResolutionRec =
	| { type: "plan"; id: string; plan: string }
	| { type: "dismiss"; id: string; why: string }
	/** `ts` is the close time; older records (written before plan P5) may lack it. */
	| { type: "fixed"; id: string; plan: string; ts?: number };

/** Main's written reason that a finding is or is not a bug (`incident propose`). Not a resolution: the incident stays open. */
export interface ProposalRec {
	type: "propose";
	id: string;
	why: string;
	ts: number;
}

export interface IncidentView extends IncidentRec {
	/** Last resolution record for the id; null while the incident is open. */
	resolution: ResolutionRec | null;
	/** Main's latest proposal for the id (`incident propose`); null when none. */
	proposal: ProposalRec | null;
}

export interface IncidentInput {
	source: IncidentSource;
	kind: string;
	summary: string;
	evidence?: string;
	/** Stable identity of the problem; detectors pass one, `incident add` derives it from the text. */
	fingerprint?: string;
	/** The guard rule id a block-then-bypass finding refused (P9a). */
	rule?: string;
	group?: string;
}

export function incidentsFile(cfg: Config): string {
	return join(cfg.paths.queue_state, "incidents.jsonl");
}

/** Default fingerprint: the finding's own text, normalized, so re-reporting the same bug dedupes. */
export function defaultFingerprint(input: Pick<IncidentInput, "source" | "kind" | "summary">): string {
	return q.sha(`${input.source}|${input.kind}|${input.summary.replace(/\s+/g, " ").trim().toLowerCase()}`);
}

function parseLine(line: string): IncidentRec | ResolutionRec | ProposalRec | null {
	let rec: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(line);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		rec = parsed as Record<string, unknown>;
	} catch {
		return null;
	}
	if (typeof rec.id !== "string") return null;
	if (rec.type === "plan" || rec.type === "fixed") {
		if (typeof rec.plan !== "string") return null;
		return rec.type === "fixed" && typeof rec.ts === "number"
			? { type: "fixed", id: rec.id, plan: rec.plan, ts: rec.ts }
			: { type: rec.type, id: rec.id, plan: rec.plan };
	}
	if (rec.type === "dismiss") {
		if (typeof rec.why !== "string") return null;
		return { type: "dismiss", id: rec.id, why: rec.why };
	}
	if (rec.type === "propose") {
		if (typeof rec.why !== "string" || typeof rec.ts !== "number") return null;
		return { type: "propose", id: rec.id, why: rec.why, ts: rec.ts };
	}
	if (rec.type !== undefined) return null;
	if (typeof rec.fingerprint !== "string" || typeof rec.kind !== "string" || typeof rec.summary !== "string" || typeof rec.ts !== "number")
		return null;
	const source = rec.source === "realtime" || rec.source === "daily" || rec.source === "weekly" || rec.source === "findings" || rec.source === "traces" || rec.source === "watch" ? rec.source : "main";
	return {
		id: rec.id,
		fingerprint: rec.fingerprint,
		source,
		kind: rec.kind,
		summary: rec.summary,
		evidence: typeof rec.evidence === "string" ? rec.evidence : "",
		ts: rec.ts,
		count: typeof rec.count === "number" && rec.count >= 1 ? rec.count : 1,
		lastSeen: typeof rec.lastSeen === "number" ? rec.lastSeen : rec.ts,
		rule: typeof rec.rule === "string" ? rec.rule : undefined,
		group: typeof rec.group === "string" ? rec.group : undefined,
	};
}

function readStore(file: string): { incidents: IncidentRec[]; resolutions: ResolutionRec[]; proposals: ProposalRec[]; lines: string[] } {
	let lines: string[] = [];
	try {
		lines = readFileSync(file, "utf8").split("\n").filter(l => l.trim());
	} catch {}
	const incidents: IncidentRec[] = [];
	const resolutions: ResolutionRec[] = [];
	const proposals: ProposalRec[] = [];
	for (const line of lines) {
		const rec = parseLine(line);
		if (!rec) continue;
		if (!("type" in rec)) incidents.push(rec);
		else if (rec.type === "propose") proposals.push(rec);
		else resolutions.push(rec);
	}
	return { incidents, resolutions, proposals, lines };
}

function writeIncidentLines(file: string, lines: string[]): void {
	writeAtomicSync(file, `${lines.join("\n")}\n`);
}

/** Every incident in file order, each folded with its last resolution record (if any). */
export function readIncidents(cfg: Config): IncidentView[] {
	const store = readStore(incidentsFile(cfg));
	const views = new Map<string, IncidentView>();
	for (const rec of store.incidents) views.set(rec.id, { ...rec, resolution: null, proposal: null });
	for (const res of store.resolutions) {
		const v = views.get(res.id);
		if (v) v.resolution = res;
	}
	// A later propose replaces an earlier one: file order, last wins.
	for (const p of store.proposals) {
		const v = views.get(p.id);
		if (v) v.proposal = p;
	}
	return [...views.values()];
}

/** Incidents with no plan, no dismissal and no fixed record: the ones the guards push on Main. */
export function openIncidents(cfg: Config): IncidentView[] {
	return readIncidents(cfg).filter(i => !i.resolution);
}

/** Records a sighting. Returns the (open) incident; `deduped` says an open one was updated. */
export function addIncident(cfg: Config, input: IncidentInput, now = nowSec()): { incident: IncidentView; deduped: boolean } {
	const file = incidentsFile(cfg);
	return withFileLock(`${file}.lock`, () => {
		const store = readStore(file);
		const fingerprint = input.fingerprint ?? defaultFingerprint(input);
		const open = store.incidents.find(
			i => i.fingerprint === fingerprint && !store.resolutions.some(r => r.id === i.id),
		);
		if (open) {
			open.count += 1;
			open.lastSeen = now;
			if (input.group !== undefined) open.group = input.group;
			const lines = store.lines.map(line => {
				const rec = parseLine(line);
				return rec && !("type" in rec) && rec.id === open.id ? JSON.stringify(open) : line;
			});
			writeIncidentLines(file, lines);
			return { incident: { ...open, resolution: null, proposal: null }, deduped: true };
		}
		// A resolved incident re-reported with the same non-empty evidence is the same sighting
		// (e.g. a block-loop over an unchanged window), not a recurrence: return it, open nothing.
		const evidence = input.evidence ?? "";
		const seen = evidence
			? store.incidents.find(i => i.fingerprint === fingerprint && i.evidence === evidence)
			: undefined;
		if (seen) {
			const resolution = store.resolutions.findLast(r => r.id === seen.id) ?? null;
			return { incident: { ...seen, resolution, proposal: null }, deduped: true };
		}
		const day = strftime(now, "%Y%m%d");
		const prefix = `I-${day}-`;
		const used = store.incidents.filter(i => i.id.startsWith(prefix)).map(i => Number(i.id.slice(prefix.length)) || 0);
		const rec: IncidentRec = {
			id: `${prefix}${(used.length ? Math.max(...used) : 0) + 1}`,
			fingerprint,
			source: input.source,
			kind: input.kind,
			summary: input.summary,
			evidence: input.evidence ?? "",
			ts: now,
			count: 1,
			lastSeen: now,
			rule: input.rule,
			group: input.group,
		};
		writeIncidentLines(file, [...store.lines, JSON.stringify(rec)]);
		return { incident: { ...rec, resolution: null, proposal: null }, deduped: false };
	});
}

/**
 * Records the plan that fixes an incident: refused unless the file exists, is listed in the main
 * index, and contains `INCIDENT <id>` (the spawn gates look for that text). Returns the
 * refusal reason, or null when recorded.
 */
export function planIncident(cfg: Config, id: string, planPath: string): string | null {
	const file = incidentsFile(cfg);
	return withFileLock(`${file}.lock`, () => {
		const store = readStore(file);
		if (!store.incidents.some(i => i.id === id)) return `unknown incident ${id}`;
		const res = store.resolutions.filter(r => r.id === id).at(-1);
		if (res) return `incident ${id} already has a ${res.type} record`;
		const abs = resolve(q.expandHome(planPath));
		if (!existsSync(abs)) return `plan file not found: ${abs}`;
		if (!q.readIndex(cfg.paths.queue_index).includes(abs)) return `${abs} is not listed in ${cfg.paths.queue_index}`;
		let text: string;
		try {
			text = readFileSync(abs, "utf8");
		} catch {
			return `cannot read ${abs}`;
		}
		if (!text.includes(`INCIDENT ${id}`)) return `${abs} must contain "INCIDENT ${id}" so the guards can see the fix names the incident`;
		writeIncidentLines(file, [...store.lines, JSON.stringify({ type: "plan", id, plan: abs })]);
		return null;
	});
}

// The owner's own words, as the inject hook saw them (<queue_state>/owner-messages.jsonl, last
// 50 messages). Guards match quotes against them (priority skip, autonomy go); incidents dismiss
// a finding only with them (20261028_0900 P3).

/** The finding kinds worker/Main notes used to be filed as (legacy stores keep them); only the owner's own words dismiss them. */
const FINDING_KINDS: Record<string, true> = { "agent-finding": true, "main-finding": true };

export function isFindingKind(kind: string): boolean {
	return Object.hasOwn(FINDING_KINDS, kind);
}

export interface OwnerMessage {
	at: number;
	text: string;
}

/** A real Main turn end, stored beside the messages (the page's lastAnswerFor shape, P5b): a message with a turn end after it is answered. */
export interface OwnerAnswer {
	at: number;
	answer: string;
}

export function ownerMessagesFile(paths: Pick<q.QueuePaths, "queue_state">): string {
	return join(paths.queue_state, "owner-messages.jsonl");
}

export function readOwnerMessages(paths: Pick<q.QueuePaths, "queue_state">): OwnerMessage[] {
	try {
		return readFileSync(ownerMessagesFile(paths), "utf8").split("\n").filter(Boolean)
			.map(line => JSON.parse(line) as OwnerMessage).filter(m => typeof m.text === "string");
	} catch {
		return [];
	}
}

export function readOwnerAnswers(paths: Pick<q.QueuePaths, "queue_state">): OwnerAnswer[] {
	try {
		return readFileSync(ownerMessagesFile(paths), "utf8").split("\n").filter(Boolean)
			.map(line => JSON.parse(line) as OwnerAnswer).filter(a => typeof a.answer === "string");
	} catch {
		return [];
	}
}

function writeOwnerStoreUnlocked(messages: OwnerMessage[], answers: OwnerAnswer[], file: string): void {
	writeAtomicSync(
		file,
		`${[...messages.slice(-50).map(m => JSON.stringify(m)), ...answers.slice(-20).map(a => JSON.stringify(a))].join("\n")}\n`,
	);
}

/**
 * Append one owner message to the owner-messages store under its file lock.
 *
 * Args:
 *     text (string): Owner message text
 *     paths (Pick<q.QueuePaths, "queue_state">): Queue state directory paths
 *     at (number): Unix timestamp in seconds (defaults to `nowSec()`)
 *
 * Returns:
 *     void
 */
export function appendOwnerMessage(text: string, paths: Pick<q.QueuePaths, "queue_state">, at = nowSec()): void {
	const file = ownerMessagesFile(paths);
	withFileLock(`${file}.lock`, () => {
		writeOwnerStoreUnlocked([...readOwnerMessages(paths), { at, text }], readOwnerAnswers(paths), file);
	});
}

/** Records a real Main turn end as an answer in the same store (P5b); throws so the caller logs the failure. */
export function appendOwnerAnswer(answer: string, paths: Pick<q.QueuePaths, "queue_state">, at = nowSec()): void {
	const file = ownerMessagesFile(paths);
	withFileLock(`${file}.lock`, () => {
		writeOwnerStoreUnlocked(readOwnerMessages(paths), [...readOwnerAnswers(paths), { at, answer }], file);
	});
}

export function ownerSaid(words: string, messages: OwnerMessage[], now: number): boolean {
	const quote = words.toLowerCase().replace(/\s+/g, " ").trim();
	if (quote.split(" ").length < 4) return false;
	return messages.some(m => now - m.at >= 0 && now - m.at <= 86400 && m.text.toLowerCase().replace(/\s+/g, " ").includes(quote));
}

/** The proof a proposal must cite: a file and a line, e.g. `src/core/guards.ts:40`. */
const PROOF_REF = /\S+:\d+/;

/** Records Main's reason that a finding is or is not a bug. A finding stays open after a proposal: the
 *  owner taps it on the phone page or a plan closes it. A newer proposal replaces the older one. */
export function proposeIncident(cfg: Config, id: string, why: string, now = nowSec()): string | null {
	const file = incidentsFile(cfg);
	return withFileLock(`${file}.lock`, () => {
		const store = readStore(file);
		const rec = store.incidents.find(i => i.id === id);
		if (!rec) return `unknown incident ${id}`;
		if (store.resolutions.some(r => r.id === id)) return `incident ${id} already has a resolution record`;
		if (!isFindingKind(rec.kind)) return `refused: propose is for finding incidents (agent-finding, main-finding); ${id} is ${rec.kind}`;
		if (!PROOF_REF.test(why)) return "refused: the why must cite the proof as file:line, e.g. src/core/guards.ts:40";
		writeIncidentLines(file, [...store.lines, JSON.stringify({ type: "propose", id, why: why.trim(), ts: now })]);
		return null;
	});
}

/** Records why an incident is not a bug (or not worth fixing); an empty why is refused. A finding
 *  incident (kind "agent-finding"/"main-finding") is dismissed only with `owner` — a quote
 *  `ownerSaid` matches against the owner's own messages of the last 24 h (20261028_0900 P3: the
 *  agent that found the bug cannot also wave it away). `tapLogin` is the owner's login from the
 *  owner page's authenticated POST /incident ("false alarm" tap); only that handler passes it. */
export function dismissIncident(cfg: Config, id: string, why: string, owner?: string, tapLogin?: string): string | null {
	const file = incidentsFile(cfg);
	return withFileLock(`${file}.lock`, () => {
		const store = readStore(file);
		const rec = store.incidents.find(i => i.id === id);
		if (!rec) return `unknown incident ${id}`;
		const res = store.resolutions.filter(r => r.id === id).at(-1);
		if (res) return `incident ${id} already has a ${res.type} record`;
		if (!why.trim()) return "refused: an empty --why would hide the incident without a recorded reason";
		if (isFindingKind(rec.kind) && tapLogin === undefined) {
			if (owner === undefined)
				return `refused: a ${rec.kind} is dismissed only with the owner's words: --owner "<quote>" (part of an owner message of the last 24 h)`;
			if (!ownerSaid(owner, readOwnerMessages(cfg.paths), nowSec()))
				return "refused: the --owner quote is not part of an owner message of the last 24 h";
		}
		writeIncidentLines(file, [...store.lines, JSON.stringify({ type: "dismiss", id, why })]);
		return null;
	});
}

/**
 * Records that an incident's fix shipped: the queue writes this when it closes a plan citing
 * `INCIDENT <id>` (plan P5), so the guards stop pushing a bug whose fix just landed. A plan record
 * (the normal path: planned, then fixed) may be closed out; a dismissed or fixed incident is final.
 * The caller logs refusals and closes anyway.
 */
export function fixedIncident(cfg: Config, id: string, plan: string, now = nowSec()): string | null {
	const file = incidentsFile(cfg);
	return withFileLock(`${file}.lock`, () => {
		const store = readStore(file);
		if (!store.incidents.some(i => i.id === id)) return `unknown incident ${id}`;
		const res = store.resolutions.filter(r => r.id === id).at(-1);
		// A plan record is the normal path (planned, then fixed); dismissed or fixed is final.
		if (res && res.type !== "plan") return `incident ${id} already has a ${res.type} record`;
		writeIncidentLines(file, [...store.lines, JSON.stringify({ type: "fixed", id, plan, ts: now })]);
		return null;
	});
}
