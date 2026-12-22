// P4 (plan 20261027_1430): the main-start preflight reports the watch timer. With the watch
// installed and its "watch" heartbeat fresh it prints `watch: last run N min ago`; with the
// heartbeat older than 3 × watch.interval_min (or missing) it prints `watch: NOT RUNNING since
// <time>` and opens one watch incident. Sandbox HOME only; stub bins stand in for the helpers.

import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { nowSec, strftime } from "../src/core/clock.ts";
import { utcDate, writeFreeCache } from "../src/core/free-models.ts";
import { recordOut } from "../src/core/provider-state.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { openIncidents } from "../src/core/incidents.ts";
import { mainHealth, WIP_EVIDENCE_ENV } from "../src/core/main-health.ts";
import type { RunSource } from "../src/core/adapter.ts";
import { mainStartText, runDailyLabelsUpdate } from "../src/core/main-start.ts";
import { watchUnitPaths } from "../src/core/watch.ts";

const DIRS: string[] = [];
afterAll(() => { for (const d of DIRS) rmSync(d, { recursive: true, force: true }); });

function stubBins(home: string): void {
	const bindir = join(home, ".local/bin");
	mkdirSync(bindir, { recursive: true });
	const stubs: Record<string, string> = {
		"machine-guard": "#!/bin/sh\necho MG_STUB_LINE\necho OK\n",
		"agent-ledger": "#!/bin/sh\nexit 0\n",
		"main-health": "#!/bin/sh\necho 'wip-evidence: ok'\n",
		"queue-check": "#!/bin/sh\nexit 0\n",
	};
	for (const [name, body] of Object.entries(stubs)) {
		writeFileSync(join(bindir, name), body);
		chmodSync(join(bindir, name), 0o755);
	}
}

/** A sandbox home with the stub bins and, when `installed`, the watch units on this platform. */
function sandbox(label: string, installed: boolean): { home: string; cfg: Config } {
	const home = mkdtempSync(join(tmpdir(), `mainstart-${label}-`));
	DIRS.push(home);
	stubBins(home);
	if (installed) {
		for (const p of watchUnitPaths(home)) {
			mkdirSync(dirname(p), { recursive: true });
			writeFileSync(p, "# stub unit\n");
		}
	}
	return { home, cfg: loadConfig({ home, env: {} }) };
}

function overrideStub(home: string, name: string, body: string): void {
	const file = join(home, ".local/bin", name);
	writeFileSync(file, body);
	chmodSync(file, 0o755);
}

/** Writes the "watch" heartbeat with an explicit timestamp. */
function watchBeat(cfg: Config, at: string): void {
	const dir = join(cfg.paths.queue_state, "heartbeats");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "watch.json"), JSON.stringify({ name: "watch", ok: true, detail: "", at }));
}

const STUB_DOCTOR = { doctor: () => "doctor: ok\n" };

test("a stale watch heartbeat prints NOT RUNNING and opens one watch incident", async () => {
	const { cfg } = sandbox("stale", true);
	// Default interval is 15 min, so 3 × 15 = 45 min; a 2 h old beat is stale.
	const stale = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
	watchBeat(cfg, stale);
	const lines = (await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR)).split("\n");
	expect(lines).toContain(`watch: NOT RUNNING since ${stale}`);
	const open = openIncidents(cfg).filter(i => i.fingerprint === "watch:not-running");
	expect(open).toHaveLength(1);
	expect(open[0]!.source).toBe("watch");
});

test("a fresh watch heartbeat prints the healthy last-run line and no incident", async () => {
	const { cfg } = sandbox("fresh", true);
	watchBeat(cfg, new Date().toISOString());
	const lines = (await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR)).split("\n");
	expect(lines).toContain("watch: last run 0 min ago");
	expect(lines.some(l => l.includes("NOT RUNNING"))).toBe(false);
	expect(openIncidents(cfg).some(i => i.fingerprint === "watch:not-running")).toBe(false);
});

test("with no watch installed the preflight says nothing about the watch", async () => {
	const { cfg } = sandbox("off", false);
	const text = await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR);
	// The doctor section runs `neurastream doctor`, which always prints its own watch line; only the
	// main-start health lines (last run / NOT RUNNING) must be absent when nothing is installed.
	expect(text).not.toMatch(/^watch: (last run|NOT RUNNING)/m);
	expect(text).not.toContain("quota shares go unknown");
});

test.each([[false, true], [true, false]])("quota routing with the watch installed=%p says the shares go unknown: %p", async (installed, shown) => {
	const { cfg } = sandbox("quota-watch", installed);
	cfg.quota.routing_enabled = true;
	const lines = (await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR)).split("\n");
	expect(lines.includes("watch: off — quota shares go unknown 30 min after this start; run neurastream watch on")).toBe(shown);
});

// P5 (plan 20261027_1130): the last wip run's state is printed above the sections, from wip-last.json.
test("a failed snapshot run prints its first failure", async () => {
	const { cfg } = sandbox("wip", false);
	const at = Math.floor(Date.now() / 1000) - 60;
	mkdirSync(cfg.paths.alert_state, { recursive: true });
	writeFileSync(
		join(cfg.paths.alert_state, "wip-last.json"),
		JSON.stringify({ snapshot: { kind: "snapshot", at, ok: false, failed: ["FAILED: /x: git add -u: boom"], refused: null } }),
	);
	const lines = (await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR)).split("\n");
	expect(lines).toContain(`wip: snapshot failed at ${strftime(at, "%Y-%m-%d %H:%M")}: FAILED: /x: git add -u: boom`);
});

// P3 (plan 20261103_0955): a supplied provider list is recorded and printed; a missing key is not.
test("a blocked harness provider is fed into the providers line and the harness lines", async () => {
	const { cfg } = sandbox("fed", false);
	const until = Math.floor(Date.UTC(2099, 0, 1, 12, 0, 0) / 1000);
	const text = await mainStartText([], cfg, { inheritStdin: false }, {
		...STUB_DOCTOR,
		providers: [{ provider: "alpha", unusable: null, blockedUntil: until, partial: [] }],
	});
	expect(text).toContain(`providers: alpha out until ${strftime(until, "%H:%M")}`);
	expect(text).toContain("harness providers:");
	expect(text).toContain("blocked: alpha until");
});

test("quota read at this start is shown at this start, before the harness lines", async () => {
	const { cfg } = sandbox("quota", false);
	cfg.spawn.profiles = { a: { provider: "alpha" }, b: { provider: "bravo" } };
	const now = Math.floor(Date.now() / 1000);
	const text = await mainStartText([], cfg, { inheritStdin: false }, {
		...STUB_DOCTOR,
		providers: [{ provider: "alpha", unusable: null, blockedUntil: null, partial: [] }],
		quota: async () => [{ provider: "alpha", windows: [{ window: "5h", account: "one", scope: "*", remaining: 40, total: 100, unit: "%", resetAt: now + 3600, source: "test", observedAt: now }] }],
	});
	expect(text).toContain("quota left: alpha — 5h 40%, resets ");
	expect(text).toContain("quota left: unknown for bravo\nharness providers: ready 1: alpha");
});

test("a null provider list prints unreadable and leaves the recorded state alone", async () => {
	const { cfg } = sandbox("unread", false);
	const text = await mainStartText([], cfg, { inheritStdin: false }, { ...STUB_DOCTOR, providers: null });
	expect(text).toContain('harness providers: unreadable — run neurastream doctor');
	expect(text).not.toContain("provider changes");
	expect(text).not.toMatch(/^providers: /m);
});

test("main-start places cached expiry beside providers and omits distant, disabled or unconfigured catalogs", async () => {
	const { cfg } = sandbox("free-expiry", false);
	const now = nowSec();
	cfg.free_fallback = { ...cfg.free_fallback, enabled: true, provider: "openrouter" };
	recordOut(cfg, "paid", now + 3600, "out", now);
	writeFreeCache(cfg, { provider: "openrouter", fetched_at: now, models: [{ id: "vendor/today", contextLength: 1000, expiresOn: utcDate(now) }] });
	const text = await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR);
	expect(text).toContain(`free-model expiry (openrouter, fetched ${utcDate(now)}): vendor/today expires ${utcDate(now)}`);
	expect(text.indexOf("free-model expiry")).toBeGreaterThan(text.indexOf("providers:"));
	expect(text.split("\n").filter(line => line.startsWith("free-model expiry"))).toHaveLength(1);
	writeFreeCache(cfg, { provider: "openrouter", fetched_at: now, models: [{ id: "vendor/later", contextLength: 1000, expiresOn: utcDate(now + 8 * 86400) }] });
	expect(await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR)).not.toContain("free-model expiry");
	cfg.free_fallback.enabled = false;
	expect(await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR)).not.toContain("free-model expiry");
	cfg.free_fallback.enabled = true;
	cfg.ledger.providers = [];
	expect(await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR)).not.toContain("free-model expiry");
});

test("no providers key prints neither harness line", async () => {
	const { cfg } = sandbox("nokey", false);
	const text = await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR);
	expect(text).not.toContain("harness providers:");
	expect(text).not.toContain("provider changes");
});

// P1 (plan 20261213_0204, 2D): separate check outcomes; only confirmed success discharges a check.
test("all four checks ok when every helper confirms success", async () => {
	const { cfg } = sandbox("allocc", false);
	const text = await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR);
	expect(text).toContain("=== check outcomes\ncheck machine: ok\ncheck wip: ok\ncheck queue: ok\ncheck sweep: ok\n");
});

test("machine nonzero exit with a plausible OK line still fails machine, siblings stay ok", async () => {
	const { home, cfg } = sandbox("mg-exit", false);
	overrideStub(home, "machine-guard", "#!/bin/sh\necho OK\nexit 3\n");
	const text = await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR);
	expect(text).toContain("check machine: failed (exited 3) — run machine-guard");
	expect(text).toContain("check wip: ok");
	expect(text).toContain("check queue: ok");
	expect(text).toContain("check sweep: ok");
});

test("machine empty output and missing final OK fail machine", async () => {
	const a = sandbox("mg-empty", false);
	overrideStub(a.home, "machine-guard", "#!/bin/sh\nexit 0\n");
	expect(await mainStartText([], a.cfg, { inheritStdin: false }, STUB_DOCTOR)).toContain("check machine: failed (no final OK (empty output))");
	const b = sandbox("mg-nook", false);
	overrideStub(b.home, "machine-guard", "#!/bin/sh\necho 'ALERT: load high'\nexit 0\n");
	const text = await mainStartText([], b.cfg, { inheritStdin: false }, STUB_DOCTOR);
	expect(text).toContain("check machine: failed (no final OK (last line: ALERT: load high))");
	expect(text).toContain("check wip: ok");
});

test("machine missing helper, killed helper, and stderr are reported", async () => {
	const missing = sandbox("mg-enoent", false);
	rmSync(join(missing.home, ".local/bin/machine-guard"));
	expect(await mainStartText([], missing.cfg, { inheritStdin: false }, STUB_DOCTOR)).toContain("check machine: failed (could not start (ENOENT)) — run machine-guard");
	const killed = sandbox("mg-sig", false);
	overrideStub(killed.home, "machine-guard", "#!/bin/sh\nkill -TERM $$\n");
	expect(await mainStartText([], killed.cfg, { inheritStdin: false }, STUB_DOCTOR)).toContain("check machine: failed (killed by SIGTERM)");
	const noisy = sandbox("mg-stderr", false);
	overrideStub(noisy.home, "machine-guard", "#!/bin/sh\necho 'mg boom' >&2\necho OK\n");
	const text = await mainStartText([], noisy.cfg, { inheritStdin: false }, STUB_DOCTOR);
	expect(text).toContain("mg boom");
	expect(text).toContain("check machine: ok");
});

test("wip over limit, missing evidence, and no-session evidence render their recovery actions", async () => {
	const over = sandbox("wip-over", false);
	overrideStub(over.home, "main-health", "#!/bin/sh\necho 'wip-evidence: over-limit WIP OVER LIMIT'\nexit 0\n");
	const overText = await mainStartText([], over.cfg, { inheritStdin: false }, STUB_DOCTOR);
	expect(overText).toContain("check wip: over limit — reduce WIP before new work");
	expect(overText).toContain("check machine: ok");
	const bare = sandbox("wip-bare", false);
	overrideStub(bare.home, "main-health", "#!/bin/sh\necho 'health ok'\nexit 0\n");
	expect(await mainStartText([], bare.cfg, { inheritStdin: false }, STUB_DOCTOR))
		.toContain("check wip: unknown (main-health gave no WIP evidence) — run wip-check once");
	const nosess = sandbox("wip-nosess", false);
	overrideStub(nosess.home, "main-health", "#!/bin/sh\necho 'wip-evidence: unknown no main session'\nexit 1\n");
	const nosessText = await mainStartText([], nosess.cfg, { inheritStdin: false }, STUB_DOCTOR);
	expect(nosessText).toContain("check wip: unknown (main-health exited 1) — run wip-check once");
	expect(nosessText).toContain("check machine: ok");
	expect(nosessText).toContain("check queue: ok");
});

test("queue failure is preserved even with a clean sweep", async () => {
	const { home, cfg } = sandbox("queue-fail", false);
	overrideStub(home, "queue-check", "#!/bin/sh\necho 'queue bad'\nexit 1\n");
	const text = await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR);
	expect(text).toContain("queue bad");
	expect(text).toContain("check queue: failed (exited 1) — run queue-check --no-mr-sweep");
	expect(text).toContain("check sweep: ok");
	expect(text).toContain("check machine: ok");
	expect(text).toContain("check wip: ok");
});

test("main-health emits wip evidence only under the child marker, consumes it, and keeps standalone exit", () => {
	const { home, cfg } = sandbox("health-ev", false);
	const bindir = join(home, "bin");
	mkdirSync(bindir, { recursive: true });
	const wipStub = (body: string) => {
		const f = join(bindir, "wip-check");
		writeFileSync(f, body);
		chmodSync(f, 0o755);
	};
	const source = {
		mainSession: () => ({ file: join(home, "sess.jsonl"), calls: [{ inputPlusCache: 42000 }], lastUser: null }),
	} as unknown as RunSource;
	const runHealth = (sess: RunSource) => {
		const lines: string[] = [];
		const orig = process.stdout.write;
		process.stdout.write = ((chunk: Uint8Array | string) => {
			lines.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			return { code: mainHealth([], cfg, sess), out: lines.join("") };
		} finally {
			process.stdout.write = orig;
		}
	};
	const savedPath = process.env.PATH;
	process.env.PATH = `${bindir}:${savedPath ?? ""}`;
	try {
		wipStub("#!/bin/sh\necho 'UNLANDED branches (commits on no remote): 0  limit 5'\necho 'DIRTY worktrees (uncommitted tracked changes): 0'\n");
		process.env[WIP_EVIDENCE_ENV] = "1";
		const okRun = runHealth(source);
		expect(okRun.code).toBe(0);
		expect(okRun.out).toContain("wip-evidence: ok");
		expect(process.env[WIP_EVIDENCE_ENV]).toBeUndefined();
		const plain = runHealth(source);
		expect(plain.code).toBe(0);
		expect(plain.out).not.toContain("wip-evidence:");
		wipStub("#!/bin/sh\necho 'UNLANDED branches (commits on no remote): 9  limit 5'\necho 'DIRTY worktrees (uncommitted tracked changes): 0'\necho 'WIP OVER LIMIT: land, push or close branches before starting new work.'\nexit 1\n");
		process.env[WIP_EVIDENCE_ENV] = "1";
		const overRun = runHealth(source);
		expect(overRun.code).toBe(0);
		expect(overRun.out).toContain("wip-evidence: over-limit WIP OVER LIMIT");
		const noSess = { mainSession: () => null } as unknown as RunSource;
		process.env[WIP_EVIDENCE_ENV] = "1";
		const noSessRun = runHealth(noSess);
		expect(noSessRun.code).toBe(1);
		expect(noSessRun.out).toContain("wip-evidence: unknown no main session");
		expect(process.env[WIP_EVIDENCE_ENV]).toBeUndefined();
	} finally {
		if (savedPath === undefined) delete process.env.PATH;
		else process.env.PATH = savedPath;
		delete process.env[WIP_EVIDENCE_ENV];
	}
});

test("runDailyLabelsUpdate passes { subOnly: true } to deps.source.listRuns", () => {
	const { cfg } = sandbox("daily-subonly", false);
	const testCfg: Config = { ...cfg, labels: { ...cfg.labels, repos: [join(cfg.paths.home, "repo")] } };
	const listCalls: Array<[number, { subOnly?: boolean } | undefined]> = [];
	runDailyLabelsUpdate(testCfg, {
		episodesFor: () => [],
		source: {
			listRuns: (since, opts) => { listCalls.push([since, opts]); return []; },
			mainSession: () => null,
		},
	}, 1800000000);
	expect(listCalls).toEqual([[1800000000 - testCfg.labels.episode_days * 86400, { subOnly: true }]]);
});
