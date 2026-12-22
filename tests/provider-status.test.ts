// Harness provider status (plan 20261103_0955 P1): the harness feed into provider-out, and the
// two lines main-start prints from a ProviderStatus list. No harness files, no real home.

import { afterAll, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strftime } from "../src/core/clock.ts";
import type { Config } from "../src/core/config.ts";
import { loadConfig } from "../src/core/config.ts";
import { lock, writeAtomicSync } from "../src/core/file-lock.ts";
import {
	harnessProviderLines,
	capacityEvidence,
	outUntil,
	readOut,
	recordOut,
	syncHarnessOut,
	quotaAdvisories,
	quotaAdvisoryLines,
	quotaLines,
	percentWindow,
	reachableAgentsLine,
	saveQuota,
	type ProviderStatus,
	type QuotaWindow,
} from "../src/core/provider-state.ts";

const roots: string[] = [];

afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function sandbox(): Config {
	const home = mkdtempSync("/tmp/neurastream-home-pstatus-");
	roots.push(home);
	const agents = join(home, ".omp/agent/agents");
	mkdirSync(join(home, ".config/neurastream"), { recursive: true });
	mkdirSync(agents, { recursive: true });
	writeFileSync(
		join(home, ".config/neurastream/config.yml"),
		`adapter:\n  name: omp\n  sessions: "${join(home, ".omp/agent/sessions")}"\n  pins: "${agents}"\n  extensions: "${join(home, ".omp/agent/extensions")}"\n`,
	);
	return loadConfig({ home, env: {} });
}

function status(
	provider: string,
	opts: { unusable?: string | null; blockedUntil?: number | null; partial?: { scope: string; until: number }[] } = {},
): ProviderStatus {
	return {
		provider,
		unusable: opts.unusable ?? null,
		blockedUntil: opts.blockedUntil ?? null,
		partial: opts.partial ?? [],
	};
}

function snapPath(cfg: Config): string {
	return join(cfg.paths.queue_state, "harness-providers.json");
}

function lastFor(cfg: Config, provider: string) {
	const rows = readOut(cfg);
	let found: (typeof rows)[number] | undefined;
	for (const row of rows) if (row.provider === provider) found = row;
	return found;
}

/** Local wall time as epoch seconds, so T assertions match strftime on this machine. */
function localEpoch(y: number, mo: number, d: number, h: number, mi: number): number {
	return Math.floor(new Date(y, mo - 1, d, h, mi, 0).getTime() / 1000);
}

const NOW = localEpoch(2026, 11, 4, 9, 27);
const SAME_DAY = localEpoch(2026, 11, 4, 10, 2);
const OTHER_DAY = localEpoch(2026, 11, 22, 23, 59);

test("syncHarnessOut records a block only when it is new or later, and appends nothing when unchanged", () => {
	const cfg = sandbox();
	syncHarnessOut(cfg, null, NOW);
	expect(readOut(cfg)).toEqual([]);

	syncHarnessOut(cfg, [status("alpha", { blockedUntil: NOW })], NOW);
	syncHarnessOut(cfg, [status("alpha", { blockedUntil: NOW - 1 })], NOW);
	expect(readOut(cfg)).toEqual([]);

	syncHarnessOut(cfg, [status("alpha", { blockedUntil: NOW + 3600 })], NOW);
	expect(readOut(cfg)).toEqual([{ provider: "alpha", until: NOW + 3600, at: NOW, source: "harness" }]);
	const once = readFileSync(join(cfg.paths.queue_state, "provider-out.jsonl"), "utf8");

	syncHarnessOut(cfg, [status("alpha", { blockedUntil: NOW + 3600 })], NOW);
	expect(readFileSync(join(cfg.paths.queue_state, "provider-out.jsonl"), "utf8")).toBe(once);

	recordOut(cfg, "bravo", NOW + 9000, "quota-reset", NOW - 5);
	syncHarnessOut(cfg, [status("bravo", { blockedUntil: NOW + 1000 })], NOW);
	expect(lastFor(cfg, "bravo")).toEqual({ provider: "bravo", until: NOW + 9000, at: NOW - 5, source: "quota-reset" });

	syncHarnessOut(cfg, [status("bravo", { blockedUntil: NOW + 10000 })], NOW);
	expect(lastFor(cfg, "bravo")).toEqual({ provider: "bravo", until: NOW + 10000, at: NOW, source: "harness" });
	expect(outUntil(cfg, "alpha", NOW)).toBe(NOW + 3600);
});

test("syncHarnessOut clears only a live harness record, never quota-reset, rate-limit or task-result", () => {
	const cfg = sandbox();
	recordOut(cfg, "alpha", NOW + 5000, "quota-reset", NOW - 10);
	recordOut(cfg, "bravo", NOW + 5000, "rate-limit", NOW - 10);
	recordOut(cfg, "charlie", NOW + 5000, "task-result", NOW - 10);
	recordOut(cfg, "delta", NOW + 5000, "harness", NOW - 10);
	recordOut(cfg, "echo", NOW + 5000, "harness", NOW - 10);
	recordOut(cfg, "foxtrot", NOW, "harness", NOW - 10);

	syncHarnessOut(
		cfg,
		[
			status("alpha"),
			status("bravo"),
			status("charlie"),
			status("delta"),
			status("echo", { unusable: "logged out" }),
			status("foxtrot"),
		],
		NOW,
	);

	expect(lastFor(cfg, "alpha")?.source).toBe("quota-reset");
	expect(lastFor(cfg, "bravo")?.source).toBe("rate-limit");
	expect(lastFor(cfg, "charlie")?.source).toBe("task-result");
	expect(readOut(cfg).filter(r => r.provider === "alpha")).toHaveLength(1);
	expect(readOut(cfg).filter(r => r.provider === "bravo")).toHaveLength(1);
	expect(readOut(cfg).filter(r => r.provider === "charlie")).toHaveLength(1);
	expect(lastFor(cfg, "delta")).toEqual({ provider: "delta", until: NOW, at: NOW, source: "harness" });
	expect(outUntil(cfg, "delta", NOW)).toBeNull();
	expect(outUntil(cfg, "alpha", NOW)).toBe(NOW + 5000);
	expect(readOut(cfg).filter(r => r.provider === "echo")).toHaveLength(1);
	expect(readOut(cfg).filter(r => r.provider === "foxtrot")).toHaveLength(1);

	const after = readFileSync(join(cfg.paths.queue_state, "provider-out.jsonl"), "utf8");
	syncHarnessOut(cfg, [status("delta")], NOW);
	expect(readFileSync(join(cfg.paths.queue_state, "provider-out.jsonl"), "utf8")).toBe(after);
});

test("first harnessProviderLines writes the snapshot and prints no change line", () => {
	const cfg = sandbox();
	expect(strftime(SAME_DAY, "%H:%M")).toBe("10:02");
	expect(strftime(OTHER_DAY, "%m-%d %H:%M")).toBe("11-22 23:59");
	const list = [
		status("delta", { unusable: "refresh failed" }),
		status("yankee", { blockedUntil: OTHER_DAY }),
		status("charlie", { partial: [{ scope: "pool:api", until: SAME_DAY }] }),
		status("bravo"),
		status("xray", { blockedUntil: SAME_DAY }),
		status("alpha"),
	];
	const lines = harnessProviderLines(cfg, list, NOW);
	expect(lines).toEqual([
		"harness providers: ready 3: alpha, bravo, charlie · blocked: xray until 10:02, yankee until 11-22 23:59 · partly blocked: charlie pool:api until 10:02 · unusable: delta (refresh failed)",
	]);
	expect(lines.join("\n")).not.toContain("provider changes");
	const snap = JSON.parse(readFileSync(snapPath(cfg), "utf8")) as { at: number; providers: ProviderStatus[] };
	expect(snap.at).toBe(NOW);
	expect(snap.providers).toEqual(list);
});

test("harnessProviderLines reports each provider-state change, and partial never counts", () => {
	const cfg = sandbox();
	expect(harnessProviderLines(cfg, [status("alpha"), status("bravo", { blockedUntil: SAME_DAY }), status("charlie", { unusable: "logged out" })], NOW)).toEqual([
		"harness providers: ready 1: alpha · blocked: bravo until 10:02 · unusable: charlie (logged out)",
	]);

	expect(harnessProviderLines(cfg, [status("alpha"), status("bravo", { blockedUntil: SAME_DAY }), status("charlie", { unusable: "logged out" }), status("delta")], NOW + 60)).toEqual([
		"harness providers: ready 2: alpha, delta · blocked: bravo until 10:02 · unusable: charlie (logged out)",
		"provider changes since 09:27: delta new",
	]);

	const fresh = sandbox();
	expect(harnessProviderLines(fresh, [], NOW)).toEqual([]);
	expect(harnessProviderLines(fresh, [status("echo", { blockedUntil: OTHER_DAY })], NOW + 60)).toEqual([
		"harness providers: blocked: echo until 11-22 23:59",
		"provider changes since 09:27: echo new, blocked until 11-22 23:59",
	]);

	expect(harnessProviderLines(cfg, [status("alpha", { blockedUntil: OTHER_DAY }), status("bravo"), status("charlie", { unusable: "logged out" })], NOW + 120)).toEqual([
		"harness providers: ready 1: bravo · blocked: alpha until 11-22 23:59 · unusable: charlie (logged out)",
		"provider changes since 09:28: alpha blocked until 11-22 23:59 · bravo BACK · delta gone",
	]);

	expect(harnessProviderLines(cfg, [status("alpha"), status("charlie", { blockedUntil: SAME_DAY })], NOW + 180)).toEqual([
		"harness providers: ready 1: alpha · blocked: charlie until 10:02",
		"provider changes since 09:29: alpha BACK · bravo gone · charlie BACK, blocked until 10:02",
	]);

	expect(harnessProviderLines(cfg, [status("alpha", { unusable: "logged out" }), status("charlie", { unusable: "refresh failed" })], NOW + 240)).toEqual([
		"harness providers: unusable: alpha (logged out), charlie (refresh failed)",
		"provider changes since 09:30: alpha unusable (logged out) · charlie unusable (refresh failed)",
	]);

	expect(harnessProviderLines(cfg, [status("alpha")], NOW + 300)).toEqual([
		"harness providers: ready 1: alpha",
		"provider changes since 09:31: alpha BACK · charlie gone",
	]);

	const partialOnly = sandbox();
	harnessProviderLines(partialOnly, [status("charlie")], NOW);
	expect(harnessProviderLines(partialOnly, [status("charlie", { partial: [{ scope: "pool:api", until: SAME_DAY }] })], NOW + 60)).toEqual([
		"harness providers: ready 1: charlie · partly blocked: charlie pool:api until 10:02",
	]);
});

test("quota windows survive snapshots without changing partial blocks or manual lockouts", () => {
	const cfg = sandbox();
	const resetAt = Date.parse("2026-11-05T00:00:00+08:00") / 1000;
	const windows: QuotaWindow[] = [
		{ window: "short", account: "shared", scope: "*", remaining: 20, total: 100, unit: "requests", resetAt, source: "adapter", observedAt: NOW },
		{ window: "weekly", account: "shared", scope: "model:small", remaining: 500, total: 1000, unit: "tokens", resetAt: resetAt + 86400, source: "adapter", observedAt: NOW },
	];
	const row = { ...status("alpha", { partial: [{ scope: "pool:api", until: SAME_DAY }] }), windows };
	recordOut(cfg, "alpha", OTHER_DAY, "quota-reset", NOW);
	syncHarnessOut(cfg, [row], NOW);
	harnessProviderLines(cfg, [row], NOW);
	expect(JSON.parse(readFileSync(snapPath(cfg), "utf8")).providers[0].windows).toEqual(windows);
	expect(capacityEvidence(cfg, row, NOW).map(e => e.remaining)).toEqual([20, 500]);
	expect(outUntil(cfg, "alpha", NOW)).toBe(OTHER_DAY);
	expect(harnessProviderLines(cfg, [row], NOW + 1)).toEqual([
		"harness providers: ready 1: alpha · partly blocked: alpha pool:api until 10:02",
	]);
	// A partial feed outage cannot erase either store.
	syncHarnessOut(cfg, null, NOW + 2);
	harnessProviderLines(cfg, null, NOW + 2);
	expect(JSON.parse(readFileSync(snapPath(cfg), "utf8")).providers[0].windows).toEqual(windows);
	expect(outUntil(cfg, "alpha", NOW + 2)).toBe(OTHER_DAY);
});

test("capacity is unknown for legacy, stale, absent or inconsistent observations", () => {
	const cfg = sandbox();
	const window: QuotaWindow = {
		window: "short", account: "shared", scope: "*", remaining: 0, total: 100,
		unit: "requests", resetAt: NOW + 3600, source: "adapter", observedAt: NOW,
	};
	expect(capacityEvidence(cfg, status("legacy"), NOW)).toEqual([]);
	expect(capacityEvidence(cfg, { ...status("alpha"), windows: [window] }, NOW)[0]?.remaining).toBe(0);
	const cases: [Partial<QuotaWindow>, number, string][] = [
		[{}, NOW + 1800, "stale"],
		[{ resetAt: NOW + 10 }, NOW + 10, "stale"],
		[{ remaining: undefined }, NOW, "incomplete"],
		[{ total: undefined }, NOW, "incomplete"],
		[{ source: undefined }, NOW, "incomplete"],
		[{ remaining: 101 }, NOW, "inconsistent"],
		[{ remaining: -1 }, NOW, "inconsistent"],
		[{ observedAt: NOW + 1 }, NOW, "inconsistent"],
		[{ resetAt: NOW - 1 }, NOW, "inconsistent"],
	];
	for (const [patch, at, reason] of cases) {
		const row = { ...status("alpha"), windows: [{ ...window, ...patch }] };
		expect(capacityEvidence(cfg, row, at)[0]).toMatchObject({ remaining: null, reason });
	}
	// Legacy snapshots remain readable for change detection.
	harnessProviderLines(cfg, [status("legacy")], NOW);
	expect(harnessProviderLines(cfg, [status("legacy", { blockedUntil: SAME_DAY })], NOW + 1)[1]).toContain("legacy blocked");
});

test("percentWindow turns a used share into a remaining percent and drops bad numbers", () => {
	const base = { window: "5h", account: "a", scope: "*", source: "s", observedAt: NOW };
	expect(percentWindow(base, 0.255, NOW + 9.7)).toEqual([{ ...base, remaining: 74.5, total: 100, unit: "%", resetAt: NOW + 9 }]);
	expect(percentWindow(base, 1.3, NOW)[0]?.remaining).toBe(0);
	for (const [used, reset] of [[Number.NaN, NOW], [-0.1, NOW], [undefined, NOW], ["0.5", NOW], [0.5, null], [0.5, Number.NaN]]) {
		expect(percentWindow(base, used, reset)).toEqual([]);
	}
});

test("adapter quota is saved and advised, but never reads as a provider change or clears a block", () => {
	const cfg = advisoryCfg();
	recordOut(cfg, "bravo", OTHER_DAY, "harness", NOW);
	const quota = [{ provider: "alpha", windows: [win({ remaining: 40 })] }, { provider: "charlie", windows: [win({})] }];
	const first = harnessProviderLines(cfg, [{ ...status("alpha"), windows: [win({ window: "weekly", remaining: 60 })] }], NOW, quota);
	expect(first[0]).toBe("harness providers: ready 1: alpha");
	expect(first.some(l => l.includes("a1 (alpha) tightest short") && l.includes("40/100"))).toBe(true);
	const saved = JSON.parse(readFileSync(snapPath(cfg), "utf8"));
	expect(saved.quota).toEqual(quota);
	expect(saved.providers).toHaveLength(1);
	expect(harnessProviderLines(cfg, [status("alpha")], NOW + 1).some(l => l.startsWith("provider changes"))).toBe(false);
	expect(outUntil(cfg, "bravo", NOW + 1)).toBe(OTHER_DAY);
});

test("a window scope may list several model prefixes", () => {
	const cfg = advisoryCfg();
	cfg.spawn.profiles = { a1: { provider: "alpha", model: "alpha/claude-x-1" }, a2: { provider: "alpha", model: "gemini-9" } };
	const row = { ...status("alpha"), windows: [win({ scope: "model:gpt*,model:claude*" })] };
	const byAgent = new Map(quotaAdvisories(cfg, [row], NOW).map(a => [a.agent, a] as const));
	expect(byAgent.get("a1")?.fraction).toBe(0.2);
	expect(byAgent.get("a2")?.unknown).toBe("no applicable window");
});

test("a null list prints unreadable and leaves the snapshot untouched", () => {
	const cfg = sandbox();
	harnessProviderLines(cfg, [status("alpha")], NOW);
	const before = readFileSync(snapPath(cfg), "utf8");
	expect(harnessProviderLines(cfg, null, NOW + 60)).toEqual(["harness providers: unreadable — run neurastream doctor"]);
	expect(readFileSync(snapPath(cfg), "utf8")).toBe(before);
	expect(existsSync(snapPath(cfg))).toBe(true);
});

test("a quota-only save keeps the rows and time the next start compares with", () => {
	const cfg = sandbox();
	saveQuota(cfg, [status("alpha")], []);
	expect(existsSync(snapPath(cfg))).toBe(false);

	const windows = [win({ remaining: 70 })];
	harnessProviderLines(cfg, [{ ...status("alpha"), windows: [win({})] }], NOW);
	const blocked = { ...status("alpha", { blockedUntil: SAME_DAY }), windows };
	saveQuota(cfg, [blocked], []);
	expect(JSON.parse(readFileSync(snapPath(cfg), "utf8"))).toEqual({ at: NOW, providers: [{ ...status("alpha"), windows }], quota: [] });

	const quota = [{ provider: "bravo", windows: [win({})] }];
	expect(harnessProviderLines(cfg, null, NOW + 30, quota)).toEqual(["harness providers: unreadable — run neurastream doctor"]);
	expect(JSON.parse(readFileSync(snapPath(cfg), "utf8"))).toEqual({ at: NOW, providers: [{ ...status("alpha"), windows }], quota });
	expect(harnessProviderLines(cfg, [blocked], NOW + 60)).toContain("provider changes since 09:27: alpha blocked until 10:02");
});

test("a quota save waits for main-start's save and keeps its newer rows; readers never wait", async () => {
	const cfg = advisoryCfg();
	const file = snapPath(cfg);
	const quota = [{ provider: "alpha", windows: [win({ remaining: 90 })] }];
	harnessProviderLines(cfg, [status("alpha")], NOW);
	const first = readFileSync(file, "utf8");
	const held = lock(`${file}.lock`);
	const src = join(import.meta.dir, "../src/core");
	const child = Bun.spawn([process.execPath, "-e", `
import { writeSync } from "node:fs";
import { loadConfig } from "${src}/config.ts";
import { saveQuota } from "${src}/provider-state.ts";
const cfg = loadConfig({ home: "${cfg.paths.home}", env: {} });
writeSync(1, "go");
saveQuota(cfg, null, ${JSON.stringify(quota)});
`], { stdout: "pipe", stderr: "inherit" });
	const newer = `${JSON.stringify({ at: NOW + 60, providers: [status("alpha", { blockedUntil: SAME_DAY })], quota: [] })}\n`;
	let fd: number;
	try {
		await child.stdout.getReader().read();
		await Bun.sleep(300); // a child blocked in flock sends no signal to wait for
		expect(child.exitCode).toBeNull();
		expect(readFileSync(file, "utf8")).toBe(first);
		expect(quotaLines(cfg, NOW)).toEqual(["quota left: unknown for alpha, bravo"]);
		writeAtomicSync(file, newer);
		fd = openSync(file, "r");
	} finally {
		held.release();
	}
	expect(await child.exited).toBe(0);
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...JSON.parse(newer), quota });
	expect(readFileSync(fd, "utf8")).toBe(newer);
	closeSync(fd);
});

function advisoryCfg(enabled = true): Config {
	const cfg = sandbox();
	cfg.spawn.profiles = { a1: { provider: "alpha" }, a2: { provider: "bravo" } };
	cfg.ledger.prefer = [];
	cfg.quota.advisory_enabled = enabled;
	return cfg;
}

function win(over: { window?: string; scope?: string; remaining?: number; total?: number; resetAt?: number; observedAt?: number }): QuotaWindow {
	return { window: "short", account: "shared", scope: "*", remaining: 20, total: 100, unit: "requests", resetAt: NOW + 3600, source: "adapter", observedAt: NOW, ...over };
}

test("quota advisory picks the tightest applicable window after reserves, with evidence and no fabricated dollars", () => {
	const cfg = advisoryCfg();
	cfg.quota.reserves = { "shared|short": 5 };
	const row = { ...status("alpha"), windows: [win({}), win({ window: "weekly", remaining: 500, total: 1000, resetAt: NOW + 86400 })] };
	const advisories = quotaAdvisories(cfg, [row], NOW);
	expect(advisories).toHaveLength(2);
	expect(advisories[1]).toMatchObject({ agent: "a2", fraction: null });
	expect(advisories[0]).toMatchObject({ agent: "a1", provider: "alpha", window: "short", remaining: 20, total: 100, reserve: 5, headroom: 15, fraction: 0.15, resetInSec: 3600, source: "adapter", unknown: null });
	const lines = quotaAdvisoryLines(cfg, [row], NOW);
	expect(lines[0]).toContain("a1 (alpha) tightest short (account shared, scope *)");
	expect(lines[0]).toContain("headroom 15 requests (15% of total)");
	expect(lines[0]).toContain("resets ");
	expect(lines[0]).not.toMatch(/\$\d|\bUSD\b|\bEUR\b/);
	cfg.quota.reserves = { "shared|weekly": 450 };
	expect(quotaAdvisories(cfg, [row], NOW)[0]).toMatchObject({ window: "weekly", headroom: 50, fraction: 0.05 });
});

test("quota advisory is unknown for expired, stale, absent and non-applicable windows", () => {
	const cfg = advisoryCfg();
	const stale = { ...status("alpha"), windows: [win({ observedAt: NOW - 1801 })] };
	const legacy = status("bravo");
	const byAgent = new Map(quotaAdvisories(cfg, [stale, legacy], NOW).map(a => [a.agent, a] as const));
	expect(byAgent.get("a1")).toMatchObject({ fraction: null, unknown: "short: stale" });
	expect(byAgent.get("a2")).toMatchObject({ fraction: null, unknown: "no applicable window" });
	const lines = quotaAdvisoryLines(cfg, [stale, legacy], NOW);
	expect(lines.some(l => l.includes("a1 (alpha) headroom unknown (short: stale)"))).toBe(true);
	expect(lines.some(l => l.includes("lockout state is separate"))).toBe(true);
	const expired = { ...status("alpha"), windows: [win({ resetAt: NOW + 10 })] };
	expect(quotaAdvisories(cfg, [expired], NOW + 10)[0]).toMatchObject({ fraction: null, unknown: "short: stale" });
	const scoped = { ...status("alpha"), windows: [win({ scope: "model:other" })] };
	expect(quotaAdvisories(cfg, [scoped], NOW)[0]).toMatchObject({ fraction: null, unknown: "no applicable window" });
});

test("quota advisory defaults off and never changes routing or the harness picture", () => {
	const cfg = advisoryCfg(false);
	const row = { ...status("alpha"), windows: [win({})] };
	expect(quotaAdvisories(cfg, [row], NOW)).toEqual([]);
	expect(quotaAdvisoryLines(cfg, [row], NOW)).toEqual([]);
	expect(harnessProviderLines(cfg, [row], NOW)).toEqual(["harness providers: ready 1: alpha"]);
	const reachableOff = reachableAgentsLine(cfg, NOW);
	cfg.quota.advisory_enabled = true;
	expect(reachableAgentsLine(cfg, NOW)).toBe(reachableOff);
	const lines = harnessProviderLines(cfg, [row], NOW);
	expect(lines.some(l => l.startsWith("quota advisory: a1 (alpha)"))).toBe(true);
});

test("a provider lockout is not quota headroom: locked profiles get no advisory", () => {
	const cfg = advisoryCfg();
	const row = { ...status("alpha"), windows: [win({})] };
	recordOut(cfg, "alpha", NOW + 3600, "test", NOW);
	expect(quotaAdvisories(cfg, [row], NOW).map(a => a.agent)).not.toContain("a1");
	expect(outUntil(cfg, "alpha", NOW)).toBe(NOW + 3600);
});
