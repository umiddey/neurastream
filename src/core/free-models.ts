import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Row } from "./agent-score.ts";
import { nowSec } from "./clock.ts";
import type { Config } from "./config.ts";
import { isObj } from "./pyjson.ts";
import { outUntil } from "./provider-state.ts";

export interface FreeModel {
	id: string;
	contextLength: number;
	expiresOn: string | null;
}
export interface FreeCache {
	fetched_at: number;
	provider: string;
	models: FreeModel[];
}
/** Configuration plus the kept out-state is the only availability signal; never inspect keys. */
export function freeFallbackProblem(cfg: Config, now = nowSec()): string | null {
	const { enabled, provider } = cfg.free_fallback;
	if (!enabled) return "free-models: disabled (set free_fallback.enabled true to opt in)";
	if (!cfg.ledger.providers.includes(provider) && !Object.values(cfg.spawn.profiles).some(p => p.provider === provider)) {
		return `free-models: provider ${provider} is not configured`;
	}
	if (outUntil(cfg, provider, now) !== null) return `free-models: provider ${provider} is out; free models are blocked too`;
	return null;
}

export type CatalogFetch = (url: string, init: RequestInit) => Promise<Response>;
export const utcDate = (now: number): string => new Date(now * 1000).toISOString().slice(0, 10);

function validDate(value: unknown): value is string {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const ms = Date.parse(`${value}T00:00:00Z`);
	return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}
export function daysUntil(date: string, today: string): number {
	return (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000;
}
function isFreeModel(value: unknown): value is FreeModel {
	return isObj(value) && typeof value.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value.id)
		&& typeof value.contextLength === "number" && Number.isInteger(value.contextLength) && value.contextLength > 0
		&& (value.expiresOn === null || validDate(value.expiresOn));
}
export function parseFreeModels(payload: unknown, today: string): FreeModel[] {
	if (!isObj(payload) || !Array.isArray(payload.data)) return [];
	const models: FreeModel[] = [];
	const seen = new Set<string>();
	for (const item of payload.data) {
		if (!isObj(item) || !isObj(item.pricing) || item.pricing.prompt !== "0" || item.pricing.completion !== "0"
			|| !Array.isArray(item.supported_parameters) || !item.supported_parameters.includes("tools")) continue;
		const model = { id: item.id, contextLength: item.context_length, expiresOn: item.expiration_date };
		if (!isFreeModel(model) || (model.expiresOn !== null && model.expiresOn < today) || seen.has(model.id)) continue;
		seen.add(model.id);
		models.push(model);
	}
	return models;
}
export function readFreeCache(cfg: Config): FreeCache | null {
	try {
		const value: unknown = JSON.parse(readFileSync(join(cfg.paths.queue_state, "free-models.json"), "utf8"));
		if (!isObj(value) || typeof value.fetched_at !== "number" || !Number.isFinite(value.fetched_at) || value.fetched_at < 0
			|| typeof value.provider !== "string" || !Array.isArray(value.models) || !value.models.every(isFreeModel)) return null;
		return value as unknown as FreeCache;
	} catch { return null; }
}
export function writeFreeCache(cfg: Config, cache: FreeCache): void {
	try {
		mkdirSync(cfg.paths.queue_state, { recursive: true });
		writeFileSync(join(cfg.paths.queue_state, "free-models.json"), `${JSON.stringify(cache)}\n`);
	} catch {}
}
export function freshFreeCache(cache: FreeCache | null, provider: string, now: number): cache is FreeCache {
	return cache !== null && cache.provider === provider && cache.fetched_at <= now && now - cache.fetched_at < 48 * 3600;
}
export async function fetchFreeModels(url: string, fetchFn: CatalogFetch = fetch, today = utcDate(nowSec())): Promise<FreeModel[] | null> {
	try {
		const response = await fetchFn(url, { signal: AbortSignal.timeout(10_000) });
		if (!response.ok) return null;
		const payload: unknown = await response.json();
		if (!isObj(payload) || !Array.isArray(payload.data)) return null;
		return parseFreeModels(payload, today);
	} catch { return null; }
}
export interface FreeCandidate extends FreeModel {
	tier: "proven" | "tried" | "unproven";
	tokens: number;
	row: Row | null;
}
export function rankFreeCandidates(models: FreeModel[], rows: Row[], tokensByModel: ReadonlyMap<string, number>, provider: string): FreeCandidate[] {
	const candidates = models.map(model => {
		const matches = (id: string): boolean => id === model.id || id === `${provider}/${model.id}`;
		const matched = rows.filter(row => matches(row.model));
		// The scorer owns aggregation; select the alias with accepted evidence, never sum scores.
		const row = matched.toSorted((a, b) => b.acc - a.acc || (b.pph ?? -Infinity) - (a.pph ?? -Infinity))[0] ?? null;
		let tokens = 0;
		for (const [id, count] of tokensByModel) if (matches(id)) tokens += count;
		const tier: FreeCandidate["tier"] = row && row.acc > 0 ? "proven" : tokens > 0 || matched.some(r => r.runs > 0) ? "tried" : "unproven";
		return { ...model, tier, tokens, row };
	});
	const tierOrder = { proven: 0, tried: 1, unproven: 2 };
	return candidates.toSorted((a, b) => tierOrder[a.tier] - tierOrder[b.tier]
		|| (a.tier === "proven" ? (b.row?.pph ?? -Infinity) - (a.row?.pph ?? -Infinity)
			|| (b.row?.surv ?? -Infinity) - (a.row?.surv ?? -Infinity)
			|| (b.row?.fp ?? -Infinity) - (a.row?.fp ?? -Infinity) || b.tokens - a.tokens
			: a.tier === "tried" ? b.tokens - a.tokens
				: b.contextLength - a.contextLength || (b.expiresOn ?? "9999-12-31").localeCompare(a.expiresOn ?? "9999-12-31"))
		|| a.id.localeCompare(b.id));
}
