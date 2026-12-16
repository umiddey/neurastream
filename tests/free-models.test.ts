import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Row } from "../src/core/agent-score.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import type { Run, RunSource } from "../src/core/adapter.ts";
import { runFreeModels } from "../src/cli/free-models.ts";
import { recordOut } from "../src/core/provider-state.ts";
import { daysUntil, fetchFreeModels, freeExpiryLine, freshFreeCache, parseFreeModels, rankFreeCandidates, readFreeCache, refreshFreeModelsCache, writeFreeCache, type FreeModel } from "../src/core/free-models.ts";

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

function cliConfig(name: string) {
	const home = join(HOME, name);
	mkdirSync(home, { recursive: true });
	const file = join(home, "config.yml");
	writeFileSync(file, "free_fallback:\n  enabled: true\n  provider: router\nledger:\n  providers: [router]\n");
	return loadConfig({ home, file, env: {} });
}
const emptySource: RunSource = { listRuns: () => [], mainSession: () => null };
const failedFetch = async (): Promise<Response> => { throw new Error("offline"); };
async function captureCli(args: string[], config: Config, source = emptySource, fetchFn = async () => Response.json({ data: [catalog()] })) {
	const lines: string[] = [];
	const original = console.log;
	const originalError = console.error;
	const originalNow = process.env.NEURASTREAM_NOW;
	console.log = console.error = (...values: unknown[]) => { lines.push(values.join(" ")); };
	process.env.NEURASTREAM_NOW = String(NOW);
	try { return { code: await runFreeModels(args, config, source, fetchFn), text: lines.join("\n") }; }
	finally {
		console.log = original;
		console.error = originalError;
		if (originalNow === undefined) delete process.env.NEURASTREAM_NOW;
		else process.env.NEURASTREAM_NOW = originalNow;
	}
}
test("CLI gates disabled, unconfigured and spent providers before fetch", async () => {
	const config = cliConfig("gates");
	let calls = 0;
	const fetchFn = async () => { calls++; return Response.json({ data: [] }); };
	config.free_fallback.enabled = false;
	expect((await captureCli([], config, emptySource, fetchFn)).text).toContain("disabled");
	config.free_fallback.enabled = true;
	config.ledger.providers = [];
	expect((await captureCli([], config, emptySource, fetchFn)).text).toContain("not configured");
	config.spawn.profiles["configured"] = { provider: "router" };
	recordOut(config, "router", NOW + 86400, "spent", NOW, true);
	expect((await captureCli([], config, emptySource, fetchFn)).text).toContain("free models are blocked too");
	expect(calls).toBe(0);
});
test("CLI cache, refresh, failure and role validation keep unproven models unsuggested", async () => {
	const config = cliConfig("cache-cli");
	let calls = 0;
	const fetchFn = async () => { calls++; return Response.json({ data: [catalog()] }); };
	expect((await captureCli([], config, emptySource, fetchFn)).text).toContain("unproven (no local history)");
	expect((await captureCli([], config, emptySource, fetchFn)).text).not.toContain("suggested:");
	expect(calls).toBe(1);
	expect((await captureCli(["--refresh"], config, emptySource, fetchFn)).code).toBe(0);
	expect(calls).toBe(2);
	expect((await captureCli(["--refresh"], config, emptySource, failedFetch)).text).toContain("using fresh cache");
	writeFreeCache(config, { provider: "router", fetched_at: NOW - 48 * 3600, models: [] });
	expect((await captureCli([], config, emptySource, failedFetch)).code).toBe(1);
	expect((await captureCli(["--role", "invalid"], config)).code).toBe(2);
	expect((await captureCli(["--role"], config)).code).toBe(2);
});
test("CLI joins score events and tokens, prints exact quoted commands and never writes setup", async () => {
	const config = cliConfig("suggest");
	const run: Run = { id: "worker", kind: "sub", model: "router/vendor/model:free", scoreModel: "router/vendor/model:free", calls: 2, tokens: 123, cacheRead: 0, cost: 0, inputTokens: 60, prefillTokens: 60, status: "done", statusDetail: "done", startedAt: NOW - 3600, lastWriteAt: NOW, endedAt: NOW, messages: [], scoreCost: 0, scoreHours: 1, scoreRunning: false, scoreSurvived: true, scoreEnd: "done" };
	const source: RunSource = { listRuns: () => [run], mainSession: () => null };
	mkdirSync(config.paths.score_state, { recursive: true });
	writeFileSync(join(config.paths.score_state, "events.jsonl"), `${JSON.stringify({ ts: NOW, type: "accept", agent: "worker", model: run.scoreModel, weight: 4 })}\n`);
	recordOut(config, "paid", NOW + 3600, "quota", NOW);
	const before = readFileSync(config.file!, "utf8");
	const result = await captureCli([], config, source);
	expect(result.code).toBe(0);
	expect(result.text).toContain("suggested: vendor/model:free");
	expect(result.text).toContain("pts/hour=4, survival=1, first-pass=1, tokens=123");
	expect(result.text).toContain("neurastream agents allow 'vendor-model-free'");
	for (const [key, value] of Object.entries({ harness: config.harness, runner: config.spawn.default_runner, provider: "router", model: run.model, role: "implementer" })) {
		expect(result.text).toContain(`neurastream config set spawn.profiles.vendor-model-free.${key} '${JSON.stringify(value)}'`);
	}
	expect(result.text).toContain("Pin file: create by hand");
	expect(readFileSync(config.file!, "utf8")).toBe(before);
	expect(existsSync(config.paths.subagents)).toBe(false);
	config.spawn.profiles["vendor-model-free"] = { model: "different" };
	const collision = await captureCli([], config, source);
	expect(collision.text).toContain("slug vendor-model-free is taken");
	expect(collision.text).not.toContain("neurastream agents allow");
	expect((await captureCli(["--role", "planner"], config, source)).text).not.toContain("suggested:");
	writeFileSync(join(config.paths.score_state, "events.jsonl"), `${JSON.stringify({ ts: NOW, type: "plan", agent: "worker", model: run.scoreModel, weight: 3, first_pass: true })}\n`);
	delete config.spawn.profiles["vendor-model-free"];
	expect((await captureCli(["--role", "planner"], config, source)).text).toContain("proven local planner evidence");
});
test("daily refresh skips today's cache, refreshes once, retains old data and logs failure", async () => {
	const config = cliConfig("daily");
	const old = { provider: "router", fetched_at: NOW - 86400, models: [model("v/old", TODAY)] };
	writeFreeCache(config, old);
	expect(await refreshFreeModelsCache(config, failedFetch, NOW)).toEqual(old);
	expect(readFreeCache(config)).toEqual(old);
	expect(readFileSync(config.paths.guard_log, "utf8")).toContain("daily catalog refresh failed");
	let calls = 0;
	const fetchFn = async () => { calls++; return Response.json({ data: [catalog()] }); };
	const fresh = await refreshFreeModelsCache(config, fetchFn, NOW);
	expect(fresh?.models).toEqual([model("vendor/model:free")]);
	expect(await refreshFreeModelsCache(config, fetchFn, NOW + 1)).toEqual(fresh);
	expect(calls).toBe(1);
	recordOut(config, "router", NOW + 2 * 86400, "out", NOW);
	expect(await refreshFreeModelsCache(config, fetchFn, NOW + 86400)).toEqual(fresh);
	expect(calls).toBe(1);
	config.free_fallback.enabled = false;
	expect(await refreshFreeModelsCache(config, fetchFn, NOW + 86400)).toEqual(fresh);
	expect(calls).toBe(1);
});
test("expiry line warns at boundary, on expiry day, and expired since fetch, not before fetch", () => {
	const cache = { provider: "router", fetched_at: NOW - 86400, models: [model("v/today", TODAY), model("v/soon", "2026-12-23"), model("v/later", "2026-12-24"), model("v/expired", "2026-12-15"), model("v/pre-fetch", "2026-12-14"), model("v/no-expiry")] };
	const line = freeExpiryLine(cache, 7, NOW);
	expect(line).toContain("fetched 2026-12-15");
	expect(line).toContain("v/today expires 2026-12-16");
	expect(line).toContain("v/soon expires 2026-12-23");
	expect(line).toContain("v/expired expired 2026-12-15");
	expect(line).not.toContain("v/later");
	expect(line).not.toContain("v/pre-fetch");
	expect(line).not.toContain("v/no-expiry");
	expect(freeExpiryLine({ ...cache, models: [model("v/later", "2026-12-24")] }, 7, NOW)).toBeNull();
	expect(freeExpiryLine(null, 7, NOW)).toBeNull();
	expect(freeExpiryLine({ ...cache, fetched_at: NOW + 1 }, 7, NOW)).toBeNull();
});

test("fallback config rejects invalid slugs, days and unsafe URLs", () => {
	for (const yaml of ["provider: Bad/slug", "warn_days: -1", "warn_days: 1.5", "url: http://example.test", "url: https://user:pass@example.test", 'enabled: "true"']) {
		const file = join(HOME, "invalid.yml");
		writeFileSync(file, `free_fallback:\n  ${yaml}\n`);
		expect(() => loadConfig({ home: HOME, file, env: {} })).toThrow(/free_fallback/);
	}
});

test("ties use survival, first pass, tokens; unproven uses context and expiry", () => {
	const rows = [row("a", { surv: 0 }), row("b", { fp: 0 }), row("c"), row("d")];
	const tokens = new Map<string, number>(); tokens.set("d", 10);
	expect(rankFreeCandidates(["a", "b", "c", "d"].map(id => model(id)), rows, tokens, "router").map(r => r.id)).toEqual(["d", "c", "b", "a"]);
	expect(rankFreeCandidates([model("a", TODAY), model("b"), model("c", TODAY, 2000)], [], new Map(), "router").map(r => r.id)).toEqual(["c", "b", "a"]);
});
