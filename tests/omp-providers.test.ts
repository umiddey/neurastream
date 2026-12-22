// omp provider reader (plan 20261103_0955 P2): a temp agent.db in omp's column layout.
// The secret column is present so a query that selects it fails this file. No real home.

import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { doctorReport } from "../src/adapters/omp/doctor.ts";
import { ompProviders, readOmpProviders } from "../src/adapters/omp/providers.ts";
import { loadConfig } from "../src/core/config.ts";
import { capacityEvidence, type ProviderStatus } from "../src/core/provider-state.ts";

const roots: string[] = [];
const CANARY = "SECRET-TOKEN-x";
const NOW_MS = 1_700_000_000_000;
const HOUR = 3_600_000;
const LONG = "abcdefghijklmnopqrstuvwxyz0123456789EXTRA";

afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function sec(ms: number): number {
	return Math.floor(ms / 1000);
}

function freshHome(): string {
	const home = mkdtempSync("/tmp/neurastream-home-ompprov-");
	roots.push(home);
	mkdirSync(join(home, ".omp/agent"), { recursive: true });
	return home;
}

function openDb(home: string): Database {
	const db = new Database(join(home, ".omp/agent/agent.db"));
	db.run(`CREATE TABLE auth_credentials (
		id INTEGER PRIMARY KEY,
		provider TEXT NOT NULL,
		credential_type TEXT NOT NULL,
		data TEXT NOT NULL,
		disabled_cause TEXT,
		identity_key TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`);
	db.run(`CREATE TABLE auth_credential_blocks (
		credential_id INTEGER NOT NULL,
		provider_key TEXT NOT NULL,
		block_scope TEXT NOT NULL DEFAULT '',
		blocked_until_ms INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (credential_id, provider_key, block_scope)
	)`);
	return db;
}

function cred(db: Database, id: number, provider: string, updatedAt: number, cause: string | null): void {
	db.run(
		"INSERT INTO auth_credentials (id, provider, credential_type, data, disabled_cause, created_at, updated_at) VALUES (?, ?, 'oauth', ?, ?, 1, ?)",
		[id, provider, CANARY, cause, updatedAt],
	);
}

function block(db: Database, id: number, scope: string, untilMs: number): void {
	db.run(
		"INSERT INTO auth_credential_blocks (credential_id, provider_key, block_scope, blocked_until_ms, updated_at) VALUES (?, 'ignored', ?, ?, 1)",
		[id, scope, untilMs],
	);
}

function shapeHome(): string {
	const home = freshHome();
	const db = openDb(home);
	cred(db, 1, "zai", 10, null);
	cred(db, 2, "zai", 11, null);
	block(db, 1, "credits", NOW_MS + 2 * HOUR);
	block(db, 2, "credits", NOW_MS + 5 * HOUR);
	cred(db, 3, "openai-codex", 12, null);
	block(db, 3, "chat", NOW_MS + 4 * HOUR);
	block(db, 3, "shared", NOW_MS + HOUR);
	cred(db, 4, "cursor", 13, null);
	block(db, 4, "pool:api", NOW_MS + 3 * HOUR);
	cred(db, 5, "anthropic", 14, null);
	block(db, 5, "", NOW_MS + 9 * HOUR);
	block(db, 5, "pool:api", NOW_MS + 9 * HOUR);
	cred(db, 6, "anthropic", 15, null);
	cred(db, 7, "deadprov", 1, "deleted by user");
	cred(db, 8, "deadprov", 2, `oauth refresh failed: {"error":"invalid_grant"}`);
	cred(db, 9, "mcp_oauth:github", 20, null);
	block(db, 9, "credits", NOW_MS + 9 * HOUR);
	cred(db, 10, "openrouter", 16, null);
	block(db, 10, "credits", NOW_MS - 1);
	cred(db, 11, "sparkprov", 17, null);
	block(db, 11, "spark", NOW_MS + 6 * HOUR);
	cred(db, 12, "unknownprov", 18, null);
	block(db, 12, "future-scope", NOW_MS + 6 * HOUR);
	cred(db, 13, "longcause", 3, "stale cause: old");
	cred(db, 14, "longcause", 4, `${LONG}: the rest`);
	db.close();
	writeFileSync(join(home, ".omp/agent/models.yml"), "providers:\n  qwen-local:\n    auth: none\n  zai:\n    auth: oauth\n");
	return home;
}

function byName(list: ProviderStatus[], name: string): ProviderStatus {
	const found = list.find(status => status.provider === name);
	if (!found) throw new Error(`missing ${name}`);
	return found;
}

test("readOmpProviders reports the live store: whole blocks, partial scopes, a free sibling, and no secret", () => {
	expect(LONG.length).toBe(41);
	const home = shapeHome();
	const list = readOmpProviders(home, NOW_MS);
	expect(JSON.stringify(list)).not.toContain(CANARY);
	expect(list.map(status => status.provider)).toEqual([
		"anthropic",
		"cursor",
		"deadprov",
		"longcause",
		"openai-codex",
		"openrouter",
		"qwen-local",
		"sparkprov",
		"unknownprov",
		"zai",
	]);
	expect(list.some(status => status.provider.startsWith("mcp_oauth:"))).toBe(false);
	expect(byName(list, "zai")).toEqual({ provider: "zai", unusable: null, blockedUntil: sec(NOW_MS + 2 * HOUR), partial: [] });
	expect(byName(list, "openai-codex")).toEqual({
		provider: "openai-codex",
		unusable: null,
		blockedUntil: sec(NOW_MS + 4 * HOUR),
		partial: [],
	});
	expect(byName(list, "cursor")).toEqual({
		provider: "cursor",
		unusable: null,
		blockedUntil: null,
		partial: [{ scope: "pool:api", until: sec(NOW_MS + 3 * HOUR) }],
	});
	expect(byName(list, "anthropic")).toEqual({ provider: "anthropic", unusable: null, blockedUntil: null, partial: [] });
	expect(byName(list, "deadprov")).toEqual({ provider: "deadprov", unusable: "oauth refresh failed", blockedUntil: null, partial: [] });
	expect(byName(list, "longcause").unusable).toBe(LONG.slice(0, 40));
	expect(byName(list, "openrouter")).toEqual({ provider: "openrouter", unusable: null, blockedUntil: null, partial: [] });
	expect(byName(list, "sparkprov")).toEqual({
		provider: "sparkprov",
		unusable: null,
		blockedUntil: null,
		partial: [{ scope: "spark", until: sec(NOW_MS + 6 * HOUR) }],
	});
	expect(byName(list, "unknownprov")).toEqual({
		provider: "unknownprov",
		unusable: null,
		blockedUntil: sec(NOW_MS + 6 * HOUR),
		partial: [],
	});
	expect(byName(list, "qwen-local")).toEqual({ provider: "qwen-local", unusable: null, blockedUntil: null, partial: [] });
	expect(ompProviders(loadConfig({ home, env: {} }), NOW_MS)).toEqual(list);
});

test("disabledProviders switches a provider off, including one the models file added", () => {
	const home = shapeHome();
	writeFileSync(join(home, ".omp/agent/config.yml"), "disabledProviders:\n  - zai\n  - switched-off\n  - qwen-local\n");
	const list = readOmpProviders(home, NOW_MS);
	expect(byName(list, "zai")).toEqual({
		provider: "zai",
		unusable: "disabledProviders in config.yml",
		blockedUntil: null,
		partial: [],
	});
	expect(byName(list, "qwen-local").unusable).toBe("disabledProviders in config.yml");
	expect(byName(list, "switched-off")).toEqual({
		provider: "switched-off",
		unusable: "disabledProviders in config.yml",
		blockedUntil: null,
		partial: [],
	});
});

test("a missing store is null and a renamed column makes doctor name the problem", () => {
	const missing = freshHome();
	let missingError = "";
	try {
		readOmpProviders(missing, NOW_MS);
	} catch (err) {
		missingError = err instanceof Error ? err.message : String(err);
	}
	expect(missingError).not.toBe("");
	expect(ompProviders(loadConfig({ home: missing, env: {} }), NOW_MS)).toBeNull();
	const missingReport = doctorReport(missing, { PATH: "/nonexistent" });
	expect(missingReport.ok).toContain("providers: 0 read from ~/.omp/agent/agent.db");
	expect(missingReport.problems.some(p => p.startsWith("providers: cannot read"))).toBe(false);

	const renamed = freshHome();
	const db = new Database(join(renamed, ".omp/agent/agent.db"));
	db.run("CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, cause TEXT, updated_at INTEGER)");
	db.run("CREATE TABLE auth_credential_blocks (credential_id INTEGER, block_scope TEXT, blocked_until_ms INTEGER)");
	db.close();
	let renamedError = "";
	try {
		readOmpProviders(renamed, NOW_MS);
	} catch (err) {
		renamedError = err instanceof Error ? err.message : String(err);
	}
	expect(renamedError).not.toBe("");
	expect(ompProviders(loadConfig({ home: renamed, env: {} }), NOW_MS)).toBeNull();
	const renamedReport = doctorReport(renamed, { PATH: "/nonexistent" });
	expect(renamedReport.problems).toContain(
		`providers: cannot read ${join(renamed, ".omp/agent/agent.db")}: ${renamedError} — main-start prints "harness providers: unreadable"`,
	);
});

function usageDb(home: string): Database {
	const db = openDb(home);
	db.run(`CREATE TABLE usage_history (
		id INTEGER PRIMARY KEY, recorded_at INTEGER NOT NULL, provider TEXT NOT NULL, account_key TEXT NOT NULL, email TEXT, account_id TEXT,
		limit_id TEXT NOT NULL, label TEXT NOT NULL, window_label TEXT, used_fraction REAL, status TEXT, resets_at INTEGER
	)`);
	return db;
}

function usage(db: Database, provider: string, account: string, limit: string, used: number | null, atMs = NOW_MS - 1000, resetMs = NOW_MS + HOUR): void {
	db.run(
		"INSERT INTO usage_history (recorded_at, provider, account_key, email, limit_id, label, window_label, used_fraction, status, resets_at) VALUES (?, ?, ?, ?, ?, 'l', '5h', ?, 'ok', ?)",
		[atMs, provider, account, `${CANARY}@mail`, limit, used, resetMs],
	);
}

test("recent usage rows become windows: newest per limit, known scopes only, no account name", () => {
	const home = freshHome();
	const db = usageDb(home);
	cred(db, 1, "anthropic", 1, null);
	cred(db, 2, "zai", 1, null);
	usage(db, "anthropic", CANARY, "anthropic:5h", 0.1, NOW_MS - 5000);
	usage(db, "anthropic", CANARY, "anthropic:5h", 0.25);
	usage(db, "anthropic", CANARY, "anthropic:7d:fable", 1.2);
	usage(db, "anthropic", CANARY, "anthropic:new-thing", 0.5);
	usage(db, "zai", CANARY, "zai:features:zread:1mo", 0.5);
	usage(db, "zai", CANARY, "zai:tokens:5h", 0.5, NOW_MS - 300_000);
	usage(db, "zai", CANARY, "zai:tokens:7d", null);
	db.close();
	const list = readOmpProviders(home, NOW_MS, 300);
	const windows = byName(list, "anthropic").windows ?? [];
	expect(windows.map(w => [w.scope, w.remaining, w.total, w.unit, w.harness])).toEqual([["*", 75, 100, "%", "omp"], ["model:claude-fable*", 0, 100, "%", "omp"]]);
	expect(windows[0]).toMatchObject({ window: "5h", observedAt: sec(NOW_MS - 1000), resetAt: sec(NOW_MS + HOUR) });
	expect(windows[0]?.account).toMatch(/^acct-[0-9a-f]{8}$/);
	// Unknown scope, too old and valueless rows leave no window.
	expect(byName(list, "zai").windows).toBeUndefined();
	expect(JSON.stringify(list)).not.toContain(CANARY);
});

test("two accounts stay two windows, and neither proves which one the harness uses", () => {
	const home = freshHome();
	const db = usageDb(home);
	cred(db, 1, "xai-oauth", 1, null);
	cred(db, 2, "xai-oauth", 1, null);
	cred(db, 3, "zai", 1, null);
	cred(db, 4, "zai", 1, null);
	usage(db, "xai-oauth", "one", "xai-oauth:credits:1w", 0.25);
	usage(db, "xai-oauth", "two", "xai-oauth:credits:1w", 0.75);
	// One account seen, but a second login could be the one in use.
	usage(db, "zai", "one", "zai:tokens:5h", 0.5);
	db.close();
	const list = readOmpProviders(home, NOW_MS, 300);
	const windows = byName(list, "xai-oauth").windows ?? [];
	expect(windows.map(w => w.remaining).toSorted()).toEqual([25, 75]);
	expect(new Set(windows.map(w => w.account)).size).toBe(2);
	expect([...windows, ...(byName(list, "zai").windows ?? [])].map(w => w.harness)).toEqual([undefined, undefined, undefined]);
});

test("the usage scan reaches as far back as a share stays valid", () => {
	const home = freshHome();
	const db = usageDb(home);
	cred(db, 1, "anthropic", 1, null);
	cred(db, 2, "zai", 1, null);
	usage(db, "anthropic", "one", "anthropic:5h", 0.5, NOW_MS - 4_499_000);
	usage(db, "zai", "one", "zai:tokens:5h", 0.5, NOW_MS - 4_500_000);
	db.close();
	const cfg = loadConfig({ home, env: {} });
	cfg.watch.interval_min = 60;
	const list = ompProviders(cfg, NOW_MS) ?? [];
	expect(capacityEvidence(cfg, byName(list, "anthropic"), sec(NOW_MS))).toMatchObject([{ remaining: 50, reason: null }]);
	expect(byName(list, "zai").windows).toBeUndefined();
});

test("a changed usage table hides the quota, never the provider list", () => {
	const home = freshHome();
	const db = openDb(home);
	cred(db, 1, "zai", 1, null);
	db.run("CREATE TABLE usage_history (id INTEGER PRIMARY KEY)");
	db.close();
	expect(readOmpProviders(home, NOW_MS)).toEqual([{ provider: "zai", unusable: null, blockedUntil: null, partial: [] }]);
});

test("doctor counts a readable store", () => {
	const home = freshHome();
	const db = openDb(home);
	cred(db, 1, "alpha", 1, null);
	db.close();
	const report = doctorReport(home, { PATH: "/nonexistent" });
	expect(report.ok).toContain("providers: 1 read from ~/.omp/agent/agent.db");
	expect(report.problems.join("\n")).not.toContain(CANARY);
});
