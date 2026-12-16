import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Row } from "../src/core/agent-score.ts";
import { loadConfig } from "../src/core/config.ts";
import { daysUntil, fetchFreeModels, freshFreeCache, parseFreeModels, rankFreeCandidates, readFreeCache, writeFreeCache, type FreeModel } from "../src/core/free-models.ts";

const HOME = mkdtempSync("/tmp/neurastream-home-free-models-");
const TODAY = "2026-12-16";
const NOW = Date.parse(`${TODAY}T12:00:00Z`) / 1000;
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
const cfg = loadConfig({ home: HOME, file: join(HOME, "missing.yml"), env: {} });
const model = (id: string, expiresOn: string | null = null, contextLength = 1000): FreeModel => ({ id, expiresOn, contextLength });
const catalog = (extra = {}): Record<string, unknown> => ({ id: "vendor/model:free", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"], context_length: 1000, expiration_date: null, ...extra });
const row = (id: string, extra: Partial<Row> = {}): Row => ({ model: id, runs: 1, done: 1, running: 0, cost: 0, steer: 0, hours: 1, pts: 4, acc: 1, first: 1, pen: 0, diag: 0, val: 0, calls: 0, wasted: 0, net: 4, total: 0, ppd: null, pph: 4, surv: 1, fp: 1, ...extra });

test("catalog requires exact zero prices, tools, real dates and safe ids", () => {
	for (const bad of [
		{ pricing: { prompt: "0.0", completion: "0" } }, { pricing: { prompt: "0" } },
		{ pricing: { prompt: "0", completion: "0.0" } }, { supported_parameters: [] },
		{ expiration_date: "2026-12-15" }, { expiration_date: "2026-02-30" },
		{ expiration_date: "tomorrow" }, { expiration_date: undefined }, { id: "model;touch /tmp/x" },
	]) expect(parseFreeModels({ data: [catalog(bad)] }, TODAY)).toEqual([]);
	expect(parseFreeModels({ data: [catalog({ expiration_date: TODAY })] }, TODAY)).toEqual([model("vendor/model:free", TODAY)]);
	expect(daysUntil(TODAY, TODAY)).toBe(0);
	expect(daysUntil("2027-01-01", TODAY)).toBe(16);
	for (const bad of [null, [], {}, { data: "bad" }, { data: [null, 3] }]) expect(parseFreeModels(bad, TODAY)).toEqual([]);
});

test("cache rejects corruption and enforces provider and 48h freshness", () => {
	expect(readFreeCache(cfg)).toBeNull();
	const cache = { fetched_at: NOW, provider: "router", models: [model("v/m", TODAY)] };
	writeFreeCache(cfg, cache);
	expect(readFreeCache(cfg)).toEqual(cache);
	expect(freshFreeCache(cache, "router", NOW + 48 * 3600 - 1)).toBe(true);
	expect(freshFreeCache(cache, "router", NOW + 48 * 3600)).toBe(false);
	expect(freshFreeCache(cache, "other", NOW)).toBe(false);
	expect(freshFreeCache(cache, "router", NOW - 1)).toBe(false);
	writeFileSync(join(cfg.paths.queue_state, "free-models.json"), '{"models": [null]}');
	expect(readFreeCache(cfg)).toBeNull();
	const blocked = { ...cfg, paths: { ...cfg.paths, queue_state: join(HOME, "not-dir") } };
	writeFileSync(blocked.paths.queue_state, "blocked");
	writeFreeCache(blocked, cache);
	expect(readFreeCache(blocked)).toBeNull();
});

test("fetch failures and malformed payloads never throw; success filters models", async () => {
	expect(await fetchFreeModels("https://example.test", async () => { throw new Error("offline"); }, TODAY)).toBeNull();
	await Promise.all([new Response("no", { status: 503 }), new Response("bad json"), Response.json({})].map(async response => {
		expect(await fetchFreeModels("https://example.test", async () => response, TODAY)).toBeNull();
	}));
	expect(await fetchFreeModels("https://example.test", async (_url, init) => {
		expect(init.signal).toBeInstanceOf(AbortSignal);
		return Response.json({ data: [catalog()] });
	}, TODAY)).toEqual([model("vendor/model:free")]);
});

test("ranking uses zero-cost accepted points/hour, provider-anchored ids and honest tiers", () => {
	const models = [model("v/fast"), model("v/slow"), model("v/tried"), model("v/new", null, 2000), model("v/foreign")];
	const rows = [row("router/v/slow", { pph: 2 }), row("v/fast"), row("router/v/tried", { acc: 0 }), row("other/v/foreign", { pph: 99 })];
	const tokens = new Map<string, number>();
	tokens.set("router/v/tried", 100); tokens.set("other/v/foreign", 9999); tokens.set("router/v/fast", 20);
	const ranked = rankFreeCandidates(models, rows, tokens, "router");
	expect(ranked.map(r => [r.id, r.tier, r.tokens])).toEqual([
		["v/fast", "proven", 20], ["v/slow", "proven", 0], ["v/tried", "tried", 100], ["v/new", "unproven", 0], ["v/foreign", "unproven", 0],
	]);
	expect(ranked[0]!.row!.ppd).toBeNull();
});

test("ties use survival, first pass, tokens; unproven uses context and expiry", () => {
	const rows = [row("a", { surv: 0 }), row("b", { fp: 0 }), row("c"), row("d")];
	const tokens = new Map<string, number>(); tokens.set("d", 10);
	expect(rankFreeCandidates(["a", "b", "c", "d"].map(id => model(id)), rows, tokens, "router").map(r => r.id)).toEqual(["d", "c", "b", "a"]);
	expect(rankFreeCandidates([model("a", TODAY), model("b"), model("c", TODAY, 2000)], [], new Map(), "router").map(r => r.id)).toEqual(["c", "b", "a"]);
});
