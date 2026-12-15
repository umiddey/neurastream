// P4 (plan 20261027_1430): the main-start preflight reports the watch timer. With the watch
// installed and its "watch" heartbeat fresh it prints `watch: last run N min ago`; with the
// heartbeat older than 3 × watch.interval_min (or missing) it prints `watch: NOT RUNNING since
// <time>` and opens one watch incident. Sandbox HOME only; stub bins stand in for the helpers.

import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { strftime } from "../src/core/clock.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { openIncidents } from "../src/core/incidents.ts";
import { mainStartText, runDailyLabelsUpdate } from "../src/core/main-start.ts";
import { watchUnitPaths } from "../src/core/watch.ts";

const DIRS: string[] = [];
afterAll(() => { for (const d of DIRS) rmSync(d, { recursive: true, force: true }); });

function stubBins(home: string): void {
	const bindir = join(home, ".local/bin");
	mkdirSync(bindir, { recursive: true });
	const stubs: Record<string, string> = {
		"machine-guard": "#!/bin/sh\necho MG_STUB_LINE\n",
		"agent-ledger": "#!/bin/sh\nexit 0\n",
		"main-health": "#!/bin/sh\nexit 0\n",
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

test("a null provider list prints unreadable and leaves the recorded state alone", async () => {
	const { cfg } = sandbox("unread", false);
	const text = await mainStartText([], cfg, { inheritStdin: false }, { ...STUB_DOCTOR, providers: null });
	expect(text).toContain('harness providers: unreadable — run neurastream doctor');
	expect(text).not.toContain("provider changes");
	expect(text).not.toMatch(/^providers: /m);
});

test("no providers key prints neither harness line", async () => {
	const { cfg } = sandbox("nokey", false);
	const text = await mainStartText([], cfg, { inheritStdin: false }, STUB_DOCTOR);
	expect(text).not.toContain("harness providers:");
	expect(text).not.toContain("provider changes");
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
