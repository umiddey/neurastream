// omp's own picture of which providers it can use (plan 20261103_0955 P2). Sessions and traces
// live in session files; this reader is the only one that opens agent.db, and only to read.
// A schema change throws, and the caller turns that into null — never a guess that every
// provider is gone.

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../core/config.ts";
import { percentWindow, quotaMaxAge, type ProviderStatus, type QuotaWindow } from "../../core/provider-state.ts";

const DISABLED_REASON = "disabledProviders in config.yml";

interface Cred {
	id: number;
	provider: string;
	disabled_cause: string | null;
	updated_at: number;
}

interface Block {
	credential_id: number;
	block_scope: string;
	blocked_until_ms: number;
}

function requireNumber(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`auth field ${field} has an unexpected type`);
	return value;
}

function requireString(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`auth field ${field} has an unexpected type`);
	return value;
}

function isPartialScope(scope: string): boolean {
	return scope === "spark" || scope.startsWith("tier:") || scope.startsWith("pool:") || scope.startsWith("counter:");
}

function shortCause(cause: string): string {
	const head = (cause.split(":")[0] ?? "").trim();
	return head.length <= 40 ? head : head.slice(0, 40);
}

function readCreds(db: Database): Cred[] {
	const rows = db.query("SELECT id, provider, disabled_cause, updated_at FROM auth_credentials").all();
	const out: Cred[] = [];
	for (const row of rows) {
		if (row === null || typeof row !== "object") throw new Error("auth_credentials: row is not an object");
		const record = row as Record<string, unknown>;
		const provider = requireString(record.provider, "provider");
		if (provider.startsWith("mcp_oauth:")) continue;
		if (record.disabled_cause !== null && typeof record.disabled_cause !== "string") {
			throw new Error("auth field disabled_cause has an unexpected type");
		}
		out.push({
			id: requireNumber(record.id, "id"),
			provider,
			disabled_cause: record.disabled_cause,
			updated_at: requireNumber(record.updated_at, "updated_at"),
		});
	}
	return out;
}

function readBlocks(db: Database, nowMs: number): Block[] {
	const rows = db.query("SELECT credential_id, block_scope, blocked_until_ms FROM auth_credential_blocks WHERE blocked_until_ms > ?").all(nowMs);
	const out: Block[] = [];
	for (const row of rows) {
		if (row === null || typeof row !== "object") throw new Error("auth_credential_blocks: row is not an object");
		const record = row as Record<string, unknown>;
		out.push({
			credential_id: requireNumber(record.credential_id, "credential_id"),
			block_scope: requireString(record.block_scope, "block_scope"),
			blocked_until_ms: requireNumber(record.blocked_until_ms, "blocked_until_ms"),
		});
	}
	return out;
}

function blocksFor(blocks: Block[], id: number): Block[] {
	const out: Block[] = [];
	for (const block of blocks) if (block.credential_id === id) out.push(block);
	return out;
}

function latestEnd(blocks: Block[], want: (scope: string) => boolean): number | null {
	let latest: number | null = null;
	for (const block of blocks) {
		if (!want(block.block_scope)) continue;
		if (latest === null || block.blocked_until_ms > latest) latest = block.blocked_until_ms;
	}
	return latest;
}

function statusFor(provider: string, creds: Cred[], blocks: Block[]): ProviderStatus {
	const active = creds.filter(cred => cred.disabled_cause === null);
	if (active.length === 0) {
		let newest = creds[0];
		if (newest === undefined) throw new Error(`auth_credentials: ${provider} has no rows`);
		for (const cred of creds) {
			if (cred.updated_at > newest.updated_at || (cred.updated_at === newest.updated_at && cred.id > newest.id)) newest = cred;
		}
		if (newest.disabled_cause === null) throw new Error(`auth_credentials: ${provider} has no usable cause`);
		return { provider, unusable: shortCause(newest.disabled_cause), blockedUntil: null, partial: [] };
	}
	let wholeMin: number | null = null;
	for (const cred of active) {
		const end = latestEnd(blocksFor(blocks, cred.id), scope => !isPartialScope(scope));
		if (end === null) {
			wholeMin = null;
			break;
		}
		wholeMin = wholeMin === null ? end : Math.min(wholeMin, end);
	}
	const blockedUntil = wholeMin === null ? null : Math.floor(wholeMin / 1000);
	const partial: { scope: string; until: number }[] = [];
	if (blockedUntil === null) {
		const scopes = new Set<string>();
		for (const cred of active) {
			for (const block of blocksFor(blocks, cred.id)) if (isPartialScope(block.block_scope)) scopes.add(block.block_scope);
		}
		for (const scope of [...scopes].toSorted()) {
			let min: number | null = null;
			let every = true;
			for (const cred of active) {
				const end = latestEnd(blocksFor(blocks, cred.id), candidate => candidate === scope);
				if (end === null) {
					every = false;
					break;
				}
				min = min === null ? end : Math.min(min, end);
			}
			if (every && min !== null) partial.push({ scope, until: Math.floor(min / 1000) });
		}
	}
	return { provider, unusable: null, blockedUntil, partial };
}

/** Which models a usage limit covers, by `provider:limit_id`. A limit not listed here is dropped: its scope would be a guess. */
const LIMIT_SCOPES: [RegExp, (tier: string) => string][] = [
	[/^(?:anthropic:(?:5h|7d)|openai-codex:(?:primary|secondary)|zai:tokens:.+|xai-oauth:credits:.+)$/, () => "*"],
	[/^anthropic:7d:([a-z]+)$/, tier => `model:claude-${tier}*`],
	[/^google-antigravity:google:default:gemini-(?:5h|weekly)$/, () => "model:gemini*"],
	[/^google-antigravity:anthropic:default:3p-.+$/, () => "model:claude*"],
	[/^google-antigravity:openai:default:3p-.+$/, () => "model:gpt*"],
];

/**
 * Reads the recent quota rows omp cached per provider. The account key is hashed; email and
 * account id are never selected. Only the recent rows are read, through the time index.
 *
 * Args:
 *     db (Database): Open read-only agent.db
 *     creds (Cred[]): Credentials, to prove a provider has one usable account
 *     nowMs (number): Current time in milliseconds
 *     quotaAgeSec (number): Read rows younger than this
 *
 * Returns:
 *     Map<string, QuotaWindow[]>: Newest window per provider, account and limit; empty when the table is missing or damaged
 */
function readWindows(db: Database, creds: Cred[], nowMs: number, quotaAgeSec: number): Map<string, QuotaWindow[]> {
	const out = new Map<string, QuotaWindow[]>();
	let rows: Record<string, unknown>[];
	try {
		rows = db.query("SELECT provider, account_key, limit_id, window_label, used_fraction, resets_at, recorded_at FROM usage_history WHERE recorded_at > ? ORDER BY recorded_at")
			.all(nowMs - quotaAgeSec * 1000) as Record<string, unknown>[];
	} catch {
		return out;
	}
	const newest = new Map<string, QuotaWindow[]>();
	const accounts = new Map<string, Set<string>>();
	for (const row of rows) {
		if (typeof row.provider !== "string" || typeof row.account_key !== "string" || typeof row.limit_id !== "string"
			|| typeof row.window_label !== "string" || typeof row.recorded_at !== "number") continue;
		const { provider, account_key: key, limit_id: limit } = row;
		// omp writes some limit ids with the provider in front and some without.
		const id = limit.startsWith(`${provider}:`) ? limit : `${provider}:${limit}`;
		const account = `acct-${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;
		accounts.set(provider, (accounts.get(provider) ?? new Set()).add(account));
		for (const [re, scope] of LIMIT_SCOPES) {
			const hit = re.exec(id);
			if (!hit) continue;
			newest.set(`${id}|${account}`, percentWindow(
				{ window: row.window_label, account, scope: scope(hit[1] ?? ""), source: "omp usage", observedAt: Math.floor(row.recorded_at / 1000) },
				row.used_fraction,
				typeof row.resets_at === "number" ? row.resets_at / 1000 : null,
			));
		}
	}
	for (const [key, windows] of newest) {
		const provider = key.slice(0, key.indexOf(":"));
		const oneAccount = accounts.get(provider)?.size === 1 && creds.filter(c => c.provider === provider && c.disabled_cause === null).length === 1;
		const all = out.get(provider) ?? [];
		for (const w of windows) all.push(oneAccount ? { ...w, harness: "omp" } : w);
		out.set(provider, all);
	}
	return out;
}

function readYaml(path: string): unknown {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
	return Bun.YAML.parse(text);
}

function mapping(value: unknown, where: string): Record<string, unknown> | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${where}: expected a mapping`);
	return value as Record<string, unknown>;
}

function modelProviderNames(home: string): string[] {
	const parsed = mapping(readYaml(join(home, ".omp/agent/models.yml")), "models.yml");
	if (parsed === null) return [];
	const providers = parsed.providers;
	if (providers === undefined || providers === null) return [];
	const map = mapping(providers, "models.yml providers");
	return map === null ? [] : Object.keys(map);
}

function disabledProviderNames(home: string): string[] {
	const parsed = mapping(readYaml(join(home, ".omp/agent/config.yml")), "config.yml");
	if (parsed === null) return [];
	const list = parsed.disabledProviders;
	if (list === undefined || list === null) return [];
	if (!Array.isArray(list)) throw new Error("disabledProviders: expected a list");
	return list.map(item => {
		if (typeof item !== "string") throw new Error("disabledProviders: expected strings");
		return item;
	});
}

/** Throws on any read or schema error. The secret column is never selected. Without `quotaAgeSec` no quota row is read. */
export function readOmpProviders(home: string, nowMs: number, quotaAgeSec = 0): ProviderStatus[] {
	const db = new Database(join(home, ".omp/agent/agent.db"), { readonly: true });
	try {
		const creds = readCreds(db);
		const blocks = readBlocks(db, nowMs);
		const byProvider = new Map<string, Cred[]>();
		for (const cred of creds) {
			const group = byProvider.get(cred.provider) ?? [];
			group.push(cred);
			byProvider.set(cred.provider, group);
		}
		const list: ProviderStatus[] = [];
		const quota = readWindows(db, creds, nowMs, quotaAgeSec);
		for (const [provider, group] of byProvider) {
			const windows = quota.get(provider);
			list.push({ ...statusFor(provider, group, blocks), ...(windows?.length ? { windows } : {}) });
		}
		for (const name of modelProviderNames(home)) {
			if (!list.some(status => status.provider === name)) {
				list.push({ provider: name, unusable: null, blockedUntil: null, partial: [] });
			}
		}
		for (const name of disabledProviderNames(home)) {
			const row: ProviderStatus = { provider: name, unusable: DISABLED_REASON, blockedUntil: null, partial: [] };
			const at = list.findIndex(status => status.provider === name);
			if (at >= 0) list[at] = row;
			else list.push(row);
		}
		return list.toSorted((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0));
	} finally {
		db.close();
	}
}

/** null when the store cannot be read; doctor names the error. */
export function ompProviders(cfg: Config, nowMs = Date.now()): ProviderStatus[] | null {
	try {
		return readOmpProviders(cfg.paths.home, nowMs, quotaMaxAge(cfg));
	} catch {
		return null;
	}
}
