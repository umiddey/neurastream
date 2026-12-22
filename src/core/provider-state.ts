// Provider out-until state (plan 20261025_1700 P1): who is rate-limited comes from live data,
// recorded by code from the provider's own words, never typed from memory. The state is an
// append-only JSONL file under <paths.queue_state>/provider-out.jsonl, one
// {provider, until, at, source} object per line; the newest record per provider wins. Decisions
// read it (agent-ledger --cap, the guards, the score gate); recordings come from
// `quota-reset --provider`, from task results that quote a reset time, and from rate-limited
// turn ends (the adapter wires those; this file stays harness-free). A harness status list is
// recorded here too, source `harness`, because this file already owns who is out — an adapter
// must not grow a second out-until store. Only a record this feed wrote is cleared when the
// list says that provider is ready again.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { nowSec, strftime } from "./clock.ts";
import { withFileLock, writeAtomicSync } from "./file-lock.ts";
import { isObj } from "./pyjson.ts";
import { allowedAgents } from "./queue/lib.ts";
import { parseWhen, wallToEpoch, type WallTime } from "./reset-time.ts";
import { SPAWN_ROLES, type SpawnRole } from "./runner.ts";

/** One recorded out-until: `until`/`at` are epoch seconds. */
export interface OutRecord {
	provider: string;
	until: number;
	at: number;
	source: string;
	spent?: boolean;
}

/** Far-future epoch (3000-01-01T00:00:00Z) for a spent API key with no automatic reset. */
export const SPENT_UNTIL = 32_503_680_000;

const KEY_SPENT_RE = /key limit exceeded|does not reset|\b(?:quota|credits?)\b[^.\n]*\bexhausted\b|insufficient[_ ]quota|exceeded your current quota/i;

/** True when provider error text indicates a spent key / exhausted quota that will not auto-reset. */
export function isKeySpentText(text: string): boolean {
	return KEY_SPENT_RE.test(text);
}

export function outFile(cfg: Config): string {
	return join(cfg.paths.queue_state, "provider-out.jsonl");
}

/** Every parseable record, oldest first; unparseable lines are skipped, never thrown. */
export function readOut(cfg: Config): OutRecord[] {
	let text: string;
	try {
		text = readFileSync(outFile(cfg), "utf8");
	} catch {
		return [];
	}
	const out: OutRecord[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const r = JSON.parse(line) as Partial<OutRecord>;
			if (typeof r.provider === "string" && typeof r.until === "number" && Number.isFinite(r.until)
				&& typeof r.at === "number" && Number.isFinite(r.at) && typeof r.source === "string") {
				out.push({ provider: r.provider, until: r.until, at: r.at, source: r.source, ...(r.spent === true ? { spent: true } : {}) });
			}
		} catch {}
	}
	return out;
}

/** Append one record. A failed write is swallowed like the other guard state files. */
export function recordOut(cfg: Config, provider: string, untilEpoch: number, source: string, at: number = Math.floor(Date.now() / 1000), spent = false): void {
	try {
		mkdirSync(cfg.paths.queue_state, { recursive: true });
		appendFileSync(outFile(cfg), `${JSON.stringify({ provider, until: untilEpoch, at, source, ...(spent ? { spent: true } : {}) })}\n`);
	} catch {}
}

/**
 * The provider's active out-until (epoch seconds), or null when it is free: the newest record's
 * until while it is still in the future, else null — absence of a record is free too, because
 * this file is the only source that may claim a limit.
 */
export function outUntil(cfg: Config, provider: string, now: number = nowSec()): number | null {
	let until: number | null = null;
	for (const r of readOut(cfg)) {
		if (r.provider !== provider) continue;
		until = r.until;
	}
	return until !== null && until > now ? until : null;
}

export interface ProviderOut {
	provider: string;
	/** Epoch seconds while out, null when free. */
	until: number | null;
	spent?: boolean;
}

/** Per recorded provider (configured order first, then the rest as first recorded): free or out. */
export function providerStatus(cfg: Config, now: number = nowSec()): ProviderOut[] {
	const records = readOut(cfg);
	const seen: string[] = [];
	for (const p of cfg.ledger.providers) {
		if (records.some(r => r.provider === p) && !seen.includes(p)) seen.push(p);
	}
	for (const r of records) {
		if (!seen.includes(r.provider)) seen.push(r.provider);
	}
	return seen.map(provider => {
		const until = outUntil(cfg, provider, now);
		const last = records.findLast(r => r.provider === provider);
		return { provider, until, ...(until !== null && last?.spent ? { spent: true } : {}) };
	});
}

/**
 * The one `providers:` line for Main's decision points (agent-ledger --cap, main-start): each
 * recorded provider `free`, `out (spent)`, or `out until <local HH:MM>`, configured order first. Null when
 * nothing is recorded — an empty line would invite guessing, the incident's exact mistake.
 */
export function providersLine(cfg: Config, now: number = nowSec()): string | null {
	const status = providerStatus(cfg, now);
	if (status.length === 0) return null;
	const parts = status.map(s =>
		s.until === null
			? `${s.provider} free`
			: s.spent
				? `${s.provider} out (spent)`
				: `${s.provider} out until ${strftime(s.until, "%H:%M")}`,
	);
	const base = `providers: ${parts.join(" · ")}`;
	const tightest = quotaAdvisories(cfg, savedStatuses(cfg), now).find(a => a.fraction !== null);
	return tightest === undefined ? base : `${base} · quota tightest: ${tightest.provider} ${tightest.window} headroom ${tightest.headroom} ${tightest.unit} resets ${fmtWhen(tightest.resetAt!, now)}`;
}

/** The provider half of a `provider/model` pin, or null when the model names no provider. */
export function providerOfModel(model: string | null): string | null {
	if (!model || !model.includes("/")) return null;
	const provider = model.split("/")[0] ?? "";
	return provider === "" ? null : provider;
}

/**
 * The `model:` line of an agent's pin frontmatter (the shipped pin template's format, the same
 * one the session reader resolves a run's model from), or null when the pin is missing or silent.
 */
export function pinModel(cfg: Config, agent: string): string | null {
	if (!cfg.adapter?.pins || agent === "") return null;
	let text: string;
	try {
		text = readFileSync(join(cfg.adapter.pins, `${agent}.md`), "utf8");
	} catch {
		return null;
	}
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	return /^model:\s*(\S+)/m.exec(fm?.[1] ?? "")?.[1] ?? null;
}

/**
 * Resolves an agent's provider from `spawn.profiles[agent].provider`, falling back to the
 * provider prefix of its pin file's `model:` line when unconfigured.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     agent (string): Agent or profile name
 *
 * Returns:
 *     string | null: Provider slug, or null when neither profile nor pin names one
 */
export function agentProvider(cfg: Config, agent: string): string | null {
	const explicit = cfg.spawn.profiles[agent]?.provider?.trim();
	if (explicit) return explicit;
	return providerOfModel(pinModel(cfg, agent));
}

/**
 * Resolves an agent's functional role from `spawn.profiles[agent].role`, defaulting to
 * `"reviewer"` when listed in `review.agents` and `"implementer"` otherwise.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     agent (string): Agent or profile name
 *
 * Returns:
 *     SpawnRole: Resolved role (`"implementer" | "planner" | "reviewer"`)
 */
export function agentRole(cfg: Config, agent: string): SpawnRole {
	const explicit = cfg.spawn.profiles[agent]?.role;
	if (explicit) return explicit;
	return cfg.review.agents.includes(agent) ? "reviewer" : "implementer";
}

function reachableAgentsByRole(cfg: Config, now: number): { byRole: Record<SpawnRole, string[]>; hasSignal: boolean } {
	const byRole: Record<SpawnRole, string[]> = {
		implementer: [],
		planner: [],
		reviewer: [],
	};
	const candidates = [...new Set([...cfg.ledger.prefer, ...Object.keys(cfg.spawn.profiles)])];
	if (candidates.length === 0) return { byRole, hasSignal: false };
	const allowed = allowedAgents(cfg.paths.subagents);
	let hasSignal = false;
	for (const agent of candidates) {
		if (allowed.size > 0 && !allowed.has(agent)) continue;
		const profile = cfg.spawn.profiles[agent];
		const provider = agentProvider(cfg, agent);
		const explicitRole = profile?.role;
		if (provider === null && explicitRole === undefined) continue;
		hasSignal = true;
		if (provider !== null && outUntil(cfg, provider, now) !== null) continue;
		byRole[agentRole(cfg, agent)].push(agent);
	}
	return { byRole, hasSignal };
}

/**
 * Returns currently reachable agents for a given role in `ledger.prefer` order followed by
 * remaining configured profiles, excluding agents whose provider is currently recorded out.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     role (SpawnRole): Target role (`"implementer" | "planner" | "reviewer"`)
 *     now (number): Current unix epoch seconds
 *
 * Returns:
 *     string[]: Reachable agent names for the role
 */
export function reachableAgentsForRole(cfg: Config, role: SpawnRole, now: number = nowSec()): string[] {
	return reachableAgentsByRole(cfg, now).byRole[role];
}

/**
 * The one agent order for a piece of work: the reachable order, without agents whose difficulty
 * range excludes the work. For routine work (difficulty 1..3) the agents with a known quota share
 * swap places among themselves, greatest share first; agents with unknown quota keep their place.
 * Harder work keeps the preferred order. Reads the saved snapshot at most once; no process, no write.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     role (SpawnRole): Target role
 *     difficulty (number | null): Phase difficulty 1..8; null = the plain reachable order
 *     now (number): Current unix epoch seconds
 *     keep ((agent: string) => boolean): Extra filter, e.g. the running cap; not used when difficulty is null
 *
 * Returns:
 *     string[]: Agent names, best first
 */
export function agentsForWork(cfg: Config, role: SpawnRole, difficulty: number | null, now: number = nowSec(), keep: (agent: string) => boolean = () => true): string[] {
	const reachable = reachableAgentsForRole(cfg, role, now);
	if (difficulty === null) return reachable;
	const agents = reachable.filter(a => takesDifficulty(cfg, a, difficulty) && keep(a));
	if (difficulty > ROUTINE_MAX_DIFFICULTY) return agents;
	const list = savedStatuses(cfg);
	const share = new Map<string, number>();
	for (const agent of agents) {
		const fraction = routingFraction(cfg, agent, list, now);
		if (fraction !== null) share.set(agent, fraction);
	}
	const known = [...share.keys()].toSorted((a, b) => share.get(b)! - share.get(a)!);
	let next = 0;
	return agents.map(a => share.has(a) ? known[next++]! : a);
}

/** True when the agent's profile accepts work of this difficulty (no range = 1..8). */
export function takesDifficulty(cfg: Config, agent: string, difficulty: number): boolean {
	const profile = cfg.spawn.profiles[agent];
	return difficulty >= (profile?.min_difficulty ?? 1) && difficulty <= (profile?.max_difficulty ?? 8);
}

/**
 * The quota share left for an agent, for routing. A window counts only when its account is proved
 * to be the agent's: the profile's `quota_account`, or a window the agent's harness marked as its
 * only account while the profile changes no environment.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     agent (string): Agent or profile name
 *     list (ProviderStatus[]): Provider rows with quota windows
 *     now (number): Current unix epoch seconds
 *
 * Returns:
 *     number | null: Tightest share after reserves, or null when unknown
 */
function routingFraction(cfg: Config, agent: string, list: ProviderStatus[], now: number): number | null {
	const provider = agentProvider(cfg, agent);
	const status = list.find(s => s.provider === provider);
	if (status === undefined) return null;
	const profile = cfg.spawn.profiles[agent];
	const harness = profile?.harness ?? process.env.NEURASTREAM_HARNESS ?? cfg.harness;
	const ownEnv = Object.keys(profile?.env ?? {}).length > 0;
	const windows = applicableWindows(cfg, agent, status.windows ?? [])
		.filter(w => profile?.quota_account ? w.account === profile.quota_account : w.harness === harness && !ownEnv);
	return tightestWindow(cfg, capacityEvidence(cfg, { ...status, windows }, now))?.fraction ?? null;
}

/**
 * Formats a single summary line of currently reachable agents grouped by role
 * (`implementer`, `planner`, `reviewer`) in `ledger.prefer` order followed by configured profiles.
 * Returns null when no profile or `ledger.prefer` entry defines a provider or role, or none are reachable.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     now (number): Current unix epoch seconds
 *
 * Returns:
 *     string | null: Formatted `reachable: ...` line, or null when unavailable
 */
export function reachableAgentsLine(cfg: Config, now: number = nowSec()): string | null {
	const { byRole, hasSignal } = reachableAgentsByRole(cfg, now);
	if (!hasSignal) return null;
	const parts: string[] = [];
	for (const role of SPAWN_ROLES) {
		if (byRole[role].length > 0) parts.push(`${role}: ${byRole[role].join(", ")}`);
	}
	if (parts.length === 0) return null;
	return `reachable: ${parts.join(" · ")}`;
}

const HUMAN_MONTHS: Record<string, number> = {
	jan: 1,
	january: 1,
	feb: 2,
	february: 2,
	mar: 3,
	march: 3,
	apr: 4,
	april: 4,
	may: 5,
	jun: 6,
	june: 6,
	jul: 7,
	july: 7,
	aug: 8,
	august: 8,
	sep: 9,
	sept: 9,
	september: 9,
	oct: 10,
	october: 10,
	nov: 11,
	november: 11,
	dec: 12,
	december: 12,
};

const DURATION_UNITS_SEC: Record<string, number> = {
	d: 86400,
	day: 86400,
	days: 86400,
	h: 3600,
	hr: 3600,
	hrs: 3600,
	hour: 3600,
	hours: 3600,
	m: 60,
	min: 60,
	mins: 60,
	minute: 60,
	minutes: 60,
	s: 1,
	sec: 1,
	secs: 1,
	second: 1,
	seconds: 1,
};

const ISO_RESET_RE = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})(?![A-Za-z0-9])/i;
const RELATIVE_RESET_RE =
	/(?:^|[\s(,.:;])(?:in|after)\s*~?\s*((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?=\d|\s|$|[,.;:!?)\]])(?:\s*,?\s*(?:and\s+)?|\s*)?)+)/i;
const RELATIVE_TOKEN_RE = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?=\d|\s|$|[,.;:!?)\]])/gi;
const HUMAN_RESET_RE =
	/\b(?:resets?(?:\s+(?:at|on))?|try\s+again(?:\s+(?:at|on))?|available(?:\s+(?:again\s+)?(?:at|on))?)\s+(?:(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:\s*(?:,|at)\s*|\s+))?(?:(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)\b|(\d{1,2}):(\d{2})(?::(\d{2}))?\b)(?:\s*\(\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2}|[A-Z]{2,5}|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)\s*\)|\s+(Z|UTC|GMT|[+-]\d{2}:?\d{2}|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+))?/i;

/**
 * Validates that a wall-clock tuple represents an existing calendar date and time.
 *
 * Args:
 *     wall (WallTime): Wall-clock components to validate
 *
 * Returns:
 *     boolean: True when calendar date and clock fields are in valid range
 */
function isValidWall(wall: WallTime): boolean {
	if (wall.mo < 1 || wall.mo > 12 || wall.d < 1 || wall.d > 31) return false;
	if (wall.h < 0 || wall.h > 23 || wall.mi < 0 || wall.mi > 59 || wall.s < 0 || wall.s > 59) return false;
	const check = new Date(Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s));
	return (
		check.getUTCFullYear() === wall.y &&
		check.getUTCMonth() === wall.mo - 1 &&
		check.getUTCDate() === wall.d &&
		check.getUTCHours() === wall.h &&
		check.getUTCMinutes() === wall.mi &&
		check.getUTCSeconds() === wall.s
	);
}

/**
 * Converts a wall-clock time in an explicit zone (UTC, GMT, Z, ±HH:MM offset, or IANA zone)
 * to unix epoch seconds.
 *
 * Args:
 *     wall (WallTime): Wall-clock components
 *     zone (string): Zone identifier or numeric UTC offset
 *
 * Returns:
 *     number | null: Unix epoch seconds, or null if the wall time or zone is invalid
 */
function zoneToEpoch(wall: WallTime, zone: string): number | null {
	if (!isValidWall(wall)) return null;
	const z = zone.trim();
	const upper = z.toUpperCase();
	try {
		if (upper === "Z" || upper === "UTC" || upper === "GMT") return wallToEpoch(wall, "UTC");
		const offset = /^([+-])(\d{2}):?(\d{2})$/.exec(z);
		if (offset) {
			const hh = Number(offset[2]);
			const mm = Number(offset[3]);
			if (hh > 23 || mm > 59) return null;
			const minutes = (hh * 60 + mm) * (offset[1] === "+" ? 1 : -1);
			return Math.floor((Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s) - minutes * 60_000) / 1000);
		}
		return wallToEpoch(wall, z);
	} catch {
		return null;
	}
}

/**
 * Resolves the wall-clock components at `epochSec` in the given zone or offset.
 *
 * Args:
 *     epochSec (number): Unix epoch seconds
 *     zone (string): Zone identifier or numeric UTC offset
 *
 * Returns:
 *     WallTime | null: Wall-clock components in `zone`, or null if `zone` is invalid
 */
function wallInZone(epochSec: number, zone: string): WallTime | null {
	const z = zone.trim();
	const upper = z.toUpperCase();
	try {
		const offset = /^([+-])(\d{2}):?(\d{2})$/.exec(z);
		if (offset) {
			const hh = Number(offset[2]);
			const mm = Number(offset[3]);
			if (hh > 23 || mm > 59) return null;
			const minutes = (hh * 60 + mm) * (offset[1] === "+" ? 1 : -1);
			const d = new Date(Math.floor(epochSec) * 1000 + minutes * 60_000);
			return {
				y: d.getUTCFullYear(),
				mo: d.getUTCMonth() + 1,
				d: d.getUTCDate(),
				h: d.getUTCHours(),
				mi: d.getUTCMinutes(),
				s: d.getUTCSeconds(),
			};
		}
		const targetZone = upper === "Z" || upper === "UTC" || upper === "GMT" ? "UTC" : z;
		const parts = new Intl.DateTimeFormat("en-US", {
			timeZone: targetZone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
		}).formatToParts(new Date(Math.floor(epochSec) * 1000));
		const get = (type: string): number => Number(parts.find(p => p.type === type)?.value);
		return {
			y: get("year"),
			mo: get("month"),
			d: get("day"),
			h: get("hour"),
			mi: get("minute"),
			s: get("second"),
		};
	} catch {
		return null;
	}
}

/**
 * Parses an ISO-8601 timestamp with explicit `Z` or `±HH:MM` offset into unix epoch seconds.
 *
 * Args:
 *     text (string): Error or status text
 *
 * Returns:
 *     number | null: Unix epoch seconds, or null when no valid ISO-8601 timestamp is present
 */
function parseIsoResetEpoch(text: string): number | null {
	const m = ISO_RESET_RE.exec(text);
	if (!m?.[1] || !m[2]) return null;
	const wall = parseWhen(m[1]);
	if (!wall) return null;
	return zoneToEpoch(wall, m[2]);
}

/**
 * Parses a relative reset duration (`in ~42091 min`, `in 2 hours 15 minutes`, `after 4h23m12s`,
 * `after 90 seconds`) relative to `now`.
 *
 * Args:
 *     text (string): Error or status text
 *     now (number): Reference unix epoch seconds
 *
 * Returns:
 *     number | null: Unix epoch seconds (`floor(now) + durationSeconds`), or null when none matched
 */
function parseRelativeResetEpoch(text: string, now: number): number | null {
	const m = RELATIVE_RESET_RE.exec(text);
	if (!m?.[1]) return null;
	let totalSec = 0;
	let matched = false;
	for (const tok of m[1].matchAll(RELATIVE_TOKEN_RE)) {
		const num = Number(tok[1]);
		const unit = (tok[2] ?? "").toLowerCase();
		const mult = DURATION_UNITS_SEC[unit];
		if (!Number.isFinite(num) || !mult) continue;
		totalSec += num * mult;
		matched = true;
	}
	if (!matched || totalSec <= 0) return null;
	return Math.floor(now) + Math.round(totalSec);
}

/**
 * Parses human-readable 12h/24h reset strings with optional month/day/year and optional zone,
 * defaulting to the local timezone and rolling time-only timestamps forward by one day when past `now`.
 *
 * Args:
 *     text (string): Error or status text
 *     now (number): Reference unix epoch seconds
 *
 * Returns:
 *     number | null: Unix epoch seconds, or null when no valid human reset timestamp is present
 */
function parseHumanResetEpoch(text: string, now: number): number | null {
	const m = HUMAN_RESET_RE.exec(text);
	if (!m) return null;
	const monthName = m[1];
	const dayStr = m[2];
	const yearStr = m[3];
	const h12Str = m[4];
	const mi12Str = m[5];
	const s12Str = m[6];
	const ampm = m[7];
	const h24Str = m[8];
	const mi24Str = m[9];
	const s24Str = m[10];
	const explicitZone = (m[11] ?? m[12])?.trim();

	let h: number;
	let mi: number;
	let s: number;
	if (ampm && h12Str) {
		const rawH = Number(h12Str);
		mi = mi12Str ? Number(mi12Str) : 0;
		s = s12Str ? Number(s12Str) : 0;
		if (rawH < 1 || rawH > 12 || mi > 59 || s > 59) return null;
		const lower = ampm.toLowerCase();
		h = lower === "am" ? (rawH === 12 ? 0 : rawH) : (rawH === 12 ? 12 : rawH + 12);
	} else if (h24Str && mi24Str) {
		h = Number(h24Str);
		mi = Number(mi24Str);
		s = s24Str ? Number(s24Str) : 0;
		if (h > 23 || mi > 59 || s > 59) return null;
	} else {
		return null;
	}

	const zone = explicitZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	const nowWall = wallInZone(now, zone);
	if (!nowWall) return null;

	if (monthName && dayStr) {
		const mo = HUMAN_MONTHS[monthName.toLowerCase()];
		const d = Number(dayStr);
		if (!mo) return null;
		if (yearStr) {
			return zoneToEpoch({ y: Number(yearStr), mo, d, h, mi, s }, zone);
		}
		const thisYear = zoneToEpoch({ y: nowWall.y, mo, d, h, mi, s }, zone);
		if (thisYear !== null && now - thisYear <= 180 * 86400) return thisYear;
		return zoneToEpoch({ y: nowWall.y + 1, mo, d, h, mi, s }, zone);
	}

	const todayEpoch = zoneToEpoch({ y: nowWall.y, mo: nowWall.mo, d: nowWall.d, h, mi, s }, zone);
	if (todayEpoch === null) return null;
	if (todayEpoch > now) return todayEpoch;
	const nextDay = new Date(Date.UTC(nowWall.y, nowWall.mo - 1, nowWall.d + 1));
	return zoneToEpoch(
		{ y: nextDay.getUTCFullYear(), mo: nextDay.getUTCMonth() + 1, d: nextDay.getUTCDate(), h, mi, s },
		zone,
	);
}

/**
 * Extracts the first rate-limit reset time from provider output/error text as unix epoch seconds.
 * Checks in order: configured `rule.pattern` (defaulting bare timestamps to `rule.zone`),
 * ISO-8601 timestamps with explicit `Z` or `±HH:MM` offsets, relative durations (`in`/`after`),
 * and human 12h/24h clock/date reset phrases (defaulting bare times to local zone with +24h rollover).
 *
 * Args:
 *     text (string): Provider output or error text
 *     rule ({ pattern: string; zone: string }): Configured reset pattern and default zone
 *     now (number): Reference unix epoch seconds for relative and time-only rollover calculations
 *
 * Returns:
 *     number | null: Parsed reset unix epoch seconds, or null when no valid reset time is found
 */
export function resetEpochFromText(text: string, rule: { pattern: string; zone: string }, now: number = nowSec()): number | null {
	let pattern: RegExp | null = null;
	try {
		pattern = new RegExp(rule.pattern);
	} catch {
		pattern = null;
	}
	if (pattern) {
		const m = pattern.exec(text);
		if (m) {
			const wall = m[1] ? parseWhen(m[1]) : null;
			if (wall) {
				const zone = (m[2] ?? "").trim();
				if (zone && zone !== rule.zone) return zoneToEpoch(wall, zone);
				const trailing = text.slice((m.index ?? 0) + m[0].length);
				const parenZone = /^\(\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2}|[A-Z]{2,5}|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)\s*\)/.exec(trailing)?.[1];
				if (parenZone) {
					const explicitEpoch = zoneToEpoch(wall, parenZone);
					if (explicitEpoch !== null) return explicitEpoch;
				}
				return zoneToEpoch(wall, rule.zone);
			}
		}
	}
	return parseIsoResetEpoch(text) ?? parseRelativeResetEpoch(text, now) ?? parseHumanResetEpoch(text, now);
}

/** Optional provider observations, never inferred from a lockout or reset time. Times are epoch seconds. */
export interface QuotaWindow {
	window: string;
	account?: string;
	scope?: string;
	remaining?: number;
	total?: number;
	unit?: string;
	resetAt?: number;
	source?: string;
	observedAt?: number;
	/** Set only on proof that this harness can use no other account of the provider. */
	harness?: string;
}

/** Windows one adapter read for one provider. It carries no usable/blocked claim, so it can never change a lockout. */
export interface QuotaReport {
	provider: string;
	windows: QuotaWindow[];
}

/** Seconds an observation stays valid: one watch interval, plus 15 minutes for the run itself and for late source rows. */
export function quotaMaxAge(cfg: Config): number {
	return (cfg.watch.interval_min + 15) * 60;
}

/** Work up to this difficulty is routine: it goes to the agent with the most quota left. */
const ROUTINE_MAX_DIFFICULTY = 3;

/**
 * Builds one percent window from a used fraction. A list, because a JSON snapshot cannot hold a
 * NaN: bad numbers give no window at all.
 *
 * Args:
 *     base (Omit<QuotaWindow, "remaining" | "total" | "unit" | "resetAt">): Label, account, scope, source, observation time
 *     used (unknown): Used share, 0..1 (above 1 counts as fully used)
 *     resetAt (unknown): Reset time in epoch seconds
 *
 * Returns:
 *     QuotaWindow[]: The window, or an empty list when a value is not a usable number
 */
export function percentWindow(base: Omit<QuotaWindow, "remaining" | "total" | "unit" | "resetAt">, used: unknown, resetAt: unknown): QuotaWindow[] {
	if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || typeof resetAt !== "number" || !Number.isFinite(resetAt)) return [];
	return [{ ...base, remaining: Math.round(Math.max(0, 1 - used) * 1000) / 10, total: 100, unit: "%", resetAt: Math.floor(resetAt) }];
}

/**
 * Adds adapter quota reports to the harness list. Accounts stay separate windows, never summed.
 *
 * Args:
 *     list (ProviderStatus[]): The harness's own provider list
 *     quota (QuotaReport[]): Extra windows per provider
 *
 * Returns:
 *     ProviderStatus[]: A new list; a provider only a report names gets a plain row
 */
function withQuota(list: ProviderStatus[], quota: QuotaReport[]): ProviderStatus[] {
	const out = [...list];
	for (const { provider, windows } of quota) {
		const at = out.findIndex(s => s.provider === provider);
		const row = out[at] ?? { provider, unusable: null, blockedUntil: null, partial: [] };
		const merged = { ...row, windows: [...(row.windows ?? []), ...windows] };
		if (at >= 0) out[at] = merged;
		else out.push(merged);
	}
	return out;
}

/** One checked window: `remaining` is null when it is unknown, with the reason. */
export interface CapacityEvidence {
	window: QuotaWindow;
	remaining: number | null;
	reason: string | null;
}

/** A missing or expired observation is unknown, not an empty or replenished quota. */
export function capacityEvidence(cfg: Config, status: ProviderStatus, now = nowSec()): CapacityEvidence[] {
	return (status.windows ?? []).map(window => {
		let reason: string | null = null;
		if (!window.account || !window.scope || !window.unit || !window.source ||
			window.remaining === undefined || window.total === undefined || window.observedAt === undefined || window.resetAt === undefined) reason = "incomplete";
		else if (![window.remaining, window.total, window.observedAt, window.resetAt].every(Number.isFinite) ||
			window.remaining < 0 || window.total <= 0 || window.remaining > window.total ||
			window.observedAt > now || window.resetAt <= window.observedAt) reason = "inconsistent";
		else if (now - window.observedAt >= quotaMaxAge(cfg) || window.resetAt <= now) reason = "stale";
		return { window, remaining: reason === null ? window.remaining! : null, reason };
	});
}

/** The window that limits an agent most, after its reserve. */
interface TightestWindow {
	fraction: number;
	reserve: number;
	remaining: number;
	w: QuotaWindow;
}

/** Advisory headroom for one eligible profile: the tightest applicable window after its reserve, or explicit unknown. Display only, never routing, never a dollar value. A lockout (provider-out) is separate: locked providers are not eligible here. Exported for the project-capacity view (5D) to reuse. */
export interface QuotaAdvisory {
	agent: string;
	provider: string;
	window: string | null;
	account: string | null;
	scope: string | null;
	unit: string | null;
	remaining: number | null;
	total: number | null;
	reserve: number;
	headroom: number | null;
	fraction: number | null;
	resetAt: number | null;
	resetInSec: number | null;
	source: string | null;
	unknown: string | null;
}

/**
 * Selects the windows that cover an agent's model: scope `*`, or a comma list of `model:<name>`
 * entries where a trailing `*` matches a prefix.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     agent (string): Agent or profile name
 *     windows (QuotaWindow[]): Windows of the agent's provider
 *
 * Returns:
 *     QuotaWindow[]: Applicable windows, input order
 */
function applicableWindows(cfg: Config, agent: string, windows: QuotaWindow[]): QuotaWindow[] {
	const model = cfg.spawn.profiles[agent]?.model ?? pinModel(cfg, agent);
	const bare = model === null ? null : `model:${model.slice(model.indexOf("/") + 1)}`;
	return windows.filter(w => w.scope === "*" || (bare !== null && (w.scope ?? "").split(",").some(s => s.endsWith("*") ? bare.startsWith(s.slice(0, -1)) : s === bare)));
}

/**
 * Picks the window with the smallest share left after its reserve; on a tie, the earlier reset.
 *
 * Args:
 *     cfg (Config): Loaded configuration (`quota.reserves`)
 *     evidence (CapacityEvidence[]): Checked windows
 *
 * Returns:
 *     TightestWindow | null: The tightest valid window, or null when none is valid
 */
function tightestWindow(cfg: Config, evidence: CapacityEvidence[]): TightestWindow | null {
	let chosen: TightestWindow | null = null;
	for (const { window: w, remaining } of evidence) {
		if (remaining === null) continue;
		const reserve = cfg.quota.reserves[`${w.account}|${w.window}`] ?? 0;
		const fraction = (remaining - reserve) / w.total!;
		if (chosen === null || chosen.fraction > fraction || (chosen.fraction === fraction && chosen.w.resetAt! > w.resetAt!)) {
			chosen = { fraction, reserve, remaining, w };
		}
	}
	return chosen;
}

export function quotaAdvisories(cfg: Config, list: ProviderStatus[], now: number = nowSec()): QuotaAdvisory[] {
	if (!cfg.quota.advisory_enabled) return [];
	const statusByProvider = new Map(list.map(s => [s.provider, s] as const));
	const agents: string[] = [];
	for (const role of SPAWN_ROLES) {
		for (const a of reachableAgentsForRole(cfg, role, now)) if (!agents.includes(a)) agents.push(a);
	}
	const out: QuotaAdvisory[] = [];
	for (const agent of agents) {
		const provider = agentProvider(cfg, agent);
		if (provider === null) continue;
		const status = statusByProvider.get(provider);
		const applicable = applicableWindows(cfg, agent, status?.windows ?? []);
		const evidence = status === undefined ? [] : capacityEvidence(cfg, { ...status, windows: applicable }, now);
		const chosen = tightestWindow(cfg, evidence);
		if (chosen === null) {
			const first = applicable[0];
			out.push({
				agent, provider, window: first?.window ?? null, account: first?.account ?? null, scope: first?.scope ?? null, unit: first?.unit ?? null,
				remaining: null, total: null, reserve: first?.account && first?.window ? cfg.quota.reserves[`${first.account}|${first.window}`] ?? 0 : 0,
				headroom: null, fraction: null, resetAt: null, resetInSec: null, source: first?.source ?? null,
				unknown: status === undefined ? "no provider status" : applicable.length === 0 ? "no applicable window" : evidence.map(e => `${e.window.window}: ${e.reason}`).join(", "),
			});
			continue;
		}
		const w = chosen.w;
		out.push({
			agent, provider, window: w.window, account: w.account ?? null, scope: w.scope ?? null, unit: w.unit ?? null,
			remaining: chosen.remaining, total: w.total ?? null, reserve: chosen.reserve,
			headroom: chosen.remaining - chosen.reserve, fraction: chosen.fraction,
			resetAt: w.resetAt ?? null, resetInSec: w.resetAt === undefined ? null : w.resetAt - now,
			source: w.source ?? null, unknown: null,
		});
	}
	return out.toSorted((a, b) => {
		if (a.fraction === null || b.fraction === null) {
			if (a.fraction === null && b.fraction === null) return a.agent.localeCompare(b.agent);
			return a.fraction === null ? 1 : -1;
		}
		if (a.fraction === b.fraction) return a.agent.localeCompare(b.agent);
		return a.fraction > b.fraction ? 1 : -1;
	});
}

export function quotaAdvisoryLines(cfg: Config, list: ProviderStatus[], now: number = nowSec()): string[] {
	return quotaAdvisories(cfg, list, now).map(a => a.fraction === null || a.window === null
		? `quota advisory: ${a.agent} (${a.provider}) headroom unknown (${a.unknown}) - lockout state is separate`
		: `quota advisory: ${a.agent} (${a.provider}) tightest ${a.window} (account ${a.account}, scope ${a.scope}): ${a.remaining}/${a.total} ${a.unit} left, reserve ${a.reserve}, headroom ${a.headroom} ${a.unit} (${Math.round(a.fraction * 100)}% of total), resets ${fmtWhen(a.resetAt!, now)} in ${a.resetInSec! >= 3600 ? `${Math.floor(a.resetInSec! / 3600)}h` : `${Math.floor(a.resetInSec! / 60)}m`} (source ${a.source})`);
}

/**
 * The share and reset time of every saved quota window, one line per provider the configured agents
 * use. "scarce" marks a window at or below `quota.scarce_fraction` after its reserve. Providers with
 * no window (pay-per-token, or no readable source) share one "unknown" line. Lockouts are not shown
 * here: `providersLine` owns them.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     now (number): Current unix epoch seconds
 *
 * Returns:
 *     string[]: `quota left: ...` lines; empty when no agent has a provider
 */
export function quotaLines(cfg: Config, now: number = nowSec()): string[] {
	const providers = new Set([...cfg.ledger.prefer, ...Object.keys(cfg.spawn.profiles)].map(a => agentProvider(cfg, a)));
	const list = savedStatuses(cfg);
	const lines: string[] = [];
	const unknown: string[] = [];
	for (const provider of providers) {
		if (provider === null) continue;
		const status = list.find(s => s.provider === provider);
		if (!status?.windows?.length) {
			unknown.push(provider);
			continue;
		}
		const parts = capacityEvidence(cfg, status, now).map(e => {
			const w = e.window;
			const left = tightestWindow(cfg, [e]);
			if (left === null) return `${w.window} unknown (${e.reason})`;
			const scarce = left.fraction <= cfg.quota.scarce_fraction ? " scarce" : "";
			return `${w.window} ${Math.round((left.remaining / w.total!) * 100)}%${scarce}, resets ${fmtWhen(w.resetAt!, now)} (${w.account}, ${w.scope}, ${w.source}, ${Math.floor((now - w.observedAt!) / 60)}m old)`;
		});
		lines.push(`quota left: ${provider} — ${parts.join("; ")}`);
	}
	if (unknown.length > 0) lines.push(`quota left: unknown for ${unknown.join(", ")}`);
	return lines;
}

/** What a harness reports for one provider. `partial` is display-only and never an out-until. */
export interface ProviderStatus {
	provider: string;
	/** null = the harness can use it; otherwise a short reason it cannot. */
	unusable: string | null;
	/** Epoch seconds nothing is routed here until; null = not blocked. */
	blockedUntil: number | null;
	partial: { scope: string; until: number }[];
	windows?: QuotaWindow[];
}

interface HarnessSnapshot {
	at: number;
	providers: ProviderStatus[];
	/** Kept apart from `providers`: a quota read that comes and goes is not a provider change. */
	quota: QuotaReport[];
}

function harnessSnapshotFile(cfg: Config): string {
	return join(cfg.paths.queue_state, "harness-providers.json");
}

/**
 * Record harness blocks into provider-out, and clear only the blocks this feed wrote once the
 * harness says the provider is ready. null does nothing. A failed write is swallowed by recordOut.
 */
export function syncHarnessOut(cfg: Config, list: ProviderStatus[] | null, now = nowSec()): void {
	if (list === null) return;
	for (const status of list) {
		if (status.blockedUntil !== null && status.blockedUntil > now) {
			const current = outUntil(cfg, status.provider, now);
			if (current === null || current < status.blockedUntil) {
				recordOut(cfg, status.provider, status.blockedUntil, "harness", now);
			}
			continue;
		}
		if (status.unusable !== null || status.blockedUntil !== null) continue;
		let newest: OutRecord | null = null;
		for (const row of readOut(cfg)) if (row.provider === status.provider) newest = row;
		if (newest !== null && newest.source === "harness" && newest.until > now) {
			recordOut(cfg, status.provider, now, "harness", now);
		}
	}
}

function sameLocalDay(t: number, now: number): boolean {
	const a = new Date(t * 1000);
	const b = new Date(now * 1000);
	return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function fmtWhen(t: number, now: number): string {
	return strftime(t, sameLocalDay(t, now) ? "%H:%M" : "%m-%d %H:%M");
}

type ListedKind = "ready" | "blocked" | "unusable";

function listedKind(status: ProviderStatus): ListedKind {
	if (status.unusable !== null) return "unusable";
	if (status.blockedUntil !== null) return "blocked";
	return "ready";
}

function byProvider(a: ProviderStatus, b: ProviderStatus): number {
	if (a.provider < b.provider) return -1;
	if (a.provider > b.provider) return 1;
	return 0;
}

function statusLine(list: ProviderStatus[], now: number): string | null {
	if (list.length === 0) return null;
	const sorted = list.toSorted(byProvider);
	const ready = sorted.filter(s => listedKind(s) === "ready");
	const blocked = sorted.filter(s => listedKind(s) === "blocked");
	const unusable = sorted.filter(s => listedKind(s) === "unusable");
	const partials: { provider: string; scope: string; until: number }[] = [];
	for (const status of sorted) {
		const scopes = status.partial.toSorted((a, b) => (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0));
		for (const part of scopes) partials.push({ provider: status.provider, scope: part.scope, until: part.until });
	}
	const parts: string[] = [];
	if (ready.length > 0) parts.push(`ready ${ready.length}: ${ready.map(s => s.provider).join(", ")}`);
	if (blocked.length > 0) {
		parts.push(`blocked: ${blocked.map(s => `${s.provider} until ${fmtWhen(s.blockedUntil ?? 0, now)}`).join(", ")}`);
	}
	if (partials.length > 0) {
		parts.push(`partly blocked: ${partials.map(p => `${p.provider} ${p.scope} until ${fmtWhen(p.until, now)}`).join(", ")}`);
	}
	if (unusable.length > 0) parts.push(`unusable: ${unusable.map(s => `${s.provider} (${s.unusable})`).join(", ")}`);
	return `harness providers: ${parts.join(" · ")}`;
}

function changePhrase(name: string, from: ListedKind | "absent", to: ListedKind | "absent", next: ProviderStatus | undefined, now: number): string | null {
	if (from === "absent" && to === "ready") return `${name} new`;
	if (from === "absent" && to === "blocked" && next?.blockedUntil != null) return `${name} new, blocked until ${fmtWhen(next.blockedUntil, now)}`;
	if (from === "ready" && to === "blocked" && next?.blockedUntil != null) return `${name} blocked until ${fmtWhen(next.blockedUntil, now)}`;
	if ((from === "blocked" || from === "unusable") && to === "ready") return `${name} BACK`;
	if (from === "unusable" && to === "blocked" && next?.blockedUntil != null) return `${name} BACK, blocked until ${fmtWhen(next.blockedUntil, now)}`;
	if ((from === "ready" || from === "blocked") && to === "unusable") return `${name} unusable (${next?.unusable ?? ""})`;
	if (from !== "absent" && to === "absent") return `${name} gone`;
	if (to === "unusable") return `${name} unusable (${next?.unusable ?? ""})`;
	return null;
}

function changeLine(prev: ProviderStatus[], next: ProviderStatus[], prevAt: number, now: number): string | null {
	const before = new Map<string, ProviderStatus>();
	const after = new Map<string, ProviderStatus>();
	for (const status of prev) before.set(status.provider, status);
	for (const status of next) after.set(status.provider, status);
	const names = [...new Set([...before.keys(), ...after.keys()])].toSorted();
	const parts: string[] = [];
	for (const name of names) {
		const from = before.has(name) ? listedKind(before.get(name)!) : "absent";
		const to = after.has(name) ? listedKind(after.get(name)!) : "absent";
		if (from === to) continue;
		const phrase = changePhrase(name, from, to, after.get(name), now);
		if (phrase !== null) parts.push(phrase);
	}
	if (parts.length === 0) return null;
	return `provider changes since ${fmtWhen(prevAt, now)}: ${parts.join(" · ")}`;
}

function isQuotaWindow(window: unknown): window is QuotaWindow {
	if (!isObj(window) || typeof window.window !== "string") return false;
	for (const key of ["account", "scope", "unit", "source", "harness"]) {
		if (window[key] !== undefined && typeof window[key] !== "string") return false;
	}
	for (const key of ["remaining", "total", "resetAt", "observedAt"]) {
		if (window[key] !== undefined && typeof window[key] !== "number") return false;
	}
	return true;
}

function isQuotaReport(v: unknown): v is QuotaReport {
	return isObj(v) && typeof v.provider === "string" && Array.isArray(v.windows) && v.windows.every(isQuotaWindow);
}

function isProviderStatus(v: unknown): v is ProviderStatus {
	if (v === null || typeof v !== "object") return false;
	const row = v as Record<string, unknown>;
	if (typeof row.provider !== "string") return false;
	if (row.unusable !== null && typeof row.unusable !== "string") return false;
	if (row.blockedUntil !== null && (typeof row.blockedUntil !== "number" || !Number.isFinite(row.blockedUntil))) return false;
	if (!Array.isArray(row.partial)) return false;
	for (const part of row.partial) {
		if (part === null || typeof part !== "object") return false;
		const scope = (part as Record<string, unknown>).scope;
		const until = (part as Record<string, unknown>).until;
		if (typeof scope !== "string" || typeof until !== "number" || !Number.isFinite(until)) return false;
	}
	return row.windows === undefined || (Array.isArray(row.windows) && row.windows.every(isQuotaWindow));
}

function readHarnessSnapshot(cfg: Config): HarnessSnapshot | null {
	let text: string;
	try {
		text = readFileSync(harnessSnapshotFile(cfg), "utf8");
	} catch {
		return null;
	}
	try {
		const parsed = JSON.parse(text) as Record<string, unknown>;
		if (typeof parsed.at !== "number" || !Number.isFinite(parsed.at) || !Array.isArray(parsed.providers)) return null;
		const providers: ProviderStatus[] = [];
		for (const item of parsed.providers) {
			if (!isProviderStatus(item)) return null;
			providers.push({
				provider: item.provider,
				unusable: item.unusable,
				blockedUntil: item.blockedUntil,
				partial: item.partial.map(part => ({ scope: part.scope, until: part.until })),
				...(item.windows === undefined ? {} : { windows: item.windows }),
			});
		}
		return { at: parsed.at, providers, quota: Array.isArray(parsed.quota) ? parsed.quota.filter(isQuotaReport) : [] };
	} catch {
		return null;
	}
}

/** The saved provider rows with every quota report merged in; empty when there is no readable snapshot. */
function savedStatuses(cfg: Config): ProviderStatus[] {
	const snap = readHarnessSnapshot(cfg);
	return snap === null ? [] : withQuota(snap.providers, snap.quota);
}

/**
 * Replaces the snapshot under its lock, so main-start and the watch run cannot undo each other.
 * Readers take no lock: the file is renamed into place. A failed lock or write changes nothing.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     next (function): Gets the saved snapshot and returns the new one, or null to write nothing
 *
 * Returns:
 *     HarnessSnapshot | null: The snapshot from before the write
 */
function updateSnapshot(cfg: Config, next: (prev: HarnessSnapshot | null) => HarnessSnapshot | null): HarnessSnapshot | null {
	const file = harnessSnapshotFile(cfg);
	try {
		return withFileLock(`${file}.lock`, () => {
			const prev = readHarnessSnapshot(cfg);
			const snap = next(prev);
			if (snap !== null) writeAtomicSync(file, `${JSON.stringify(snap)}\n`);
			return prev;
		});
	} catch {
		return readHarnessSnapshot(cfg);
	}
}

/**
 * Saves only new quota numbers. The provider rows and their time stay, because the next
 * main-start compares against them. Without a snapshot nothing is saved.
 *
 * Args:
 *     cfg (Config): Loaded configuration
 *     list (ProviderStatus[] | null): The harness's list; only its windows are used, null keeps the saved ones
 *     quota (QuotaReport[]): The adapters' extra windows
 */
export function saveQuota(cfg: Config, list: ProviderStatus[] | null, quota: QuotaReport[]): void {
	updateSnapshot(cfg, prev => prev && {
		...prev,
		providers: list === null ? prev.providers : prev.providers.map(row => ({ ...row, windows: list.find(s => s.provider === row.provider)?.windows })),
		quota,
	});
}

/**
 * The harness lines for a start: the current picture, then what moved since the last snapshot.
 * null means the harness store could not be read — only `quota` is saved, provider-out stays untouched.
 * `quota` holds the adapters' extra windows; it is saved with the snapshot. Never throws.
 */
export function harnessProviderLines(cfg: Config, list: ProviderStatus[] | null, now = nowSec(), quota: QuotaReport[] = []): string[] {
	try {
		if (list === null) {
			saveQuota(cfg, null, quota);
			return ["harness providers: unreadable — run neurastream doctor"];
		}
		const prev = updateSnapshot(cfg, () => ({ at: now, providers: list, quota }));
		const lines: string[] = [];
		const picture = statusLine(list, now);
		if (picture !== null) lines.push(picture);
		if (prev !== null) {
			const changes = changeLine(prev.providers, list, prev.at, now);
			if (changes !== null) lines.push(changes);
		}
		for (const line of quotaAdvisoryLines(cfg, withQuota(list, quota), now)) lines.push(line);
		return lines;
	} catch {
		return [];
	}
}
