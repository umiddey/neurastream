// Live recheck: a `WAITING on owner:` line's own `— still true if: `<cmd>`` decides whether the hold
// is still real. The runner is always injected here: these tests never run a plan's command.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, type Config } from "../src/core/config.ts";
import { readIncidents } from "../src/core/incidents.ts";
import { questionRows } from "../src/core/owner-ui/data.ts";
import { ownerHolds, parsePlan, type Plan } from "../src/core/queue/lib.ts";
import { recheckHolds, spawnHoldRunner, staleHoldLines } from "../src/core/waiting-check.ts";

const TMP = mkdtempSync(join(tmpdir(), "ns-waitcheck-"));
const HOME = join(TMP, "home");
const REPO = join(TMP, "repo");
const PLANS = join(REPO, "docs/plans");
mkdirSync(PLANS, { recursive: true });
spawnSync("git", ["init", "-q", "-b", "main"], { cwd: REPO });
// Template paths are "~"-based, so a sandbox home keeps every file (incidents.jsonl included) inside TMP.
const cfg: Config = loadConfig({ home: HOME, env: {} });
const TTL = cfg.queue.waiting_check_ttl_sec;
const NOW = 1_800_000_000;

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

function plan(name: string, check: string | null): Plan {
	const line = check === null ? "hold until the owner says go" : `hold until the owner says go — still true if: \`${check}\``;
	const file = join(PLANS, name);
	writeFileSync(file, `# Toy\n\n## Progress\nStatus: open\nWAITING on owner: ${line}\n`);
	return parsePlan(REPO, file, `# Toy\n\n## Progress\nStatus: open\nWAITING on owner: ${line}\n`);
}

function recorder(code: number | null): { calls: { cmd: string; cwd: string }[]; run: (cmd: string, cwd: string) => { code: number | null } } {
	const calls: { cmd: string; cwd: string }[] = [];
	return {
		calls,
		run: (cmd, cwd) => {
			calls.push({ cmd, cwd });
			return { code };
		},
	};
}

/** Open stale-hold incidents naming this plan (the store is shared by every test). */
function staleIncidents(file: string) {
	return readIncidents(cfg).filter(i => i.kind === "stale-hold" && !i.resolution && i.summary.includes(file));
}

test("exit 0 holds: the card stays and no incident opens", () => {
	const p = plan("20261027_0001_ok.md", "gateforge obligations --blocking");
	const r = recorder(0);
	const out = recheckHolds(cfg, [p], r.run, NOW);
	expect(out).toHaveLength(1);
	expect(out[0]).toMatchObject({ plan: p.file, state: "holds", code: 0 });
	expect(out[0]!.ms).toBeGreaterThanOrEqual(0);
	expect(r.calls).toEqual([{ cmd: "gateforge obligations --blocking", cwd: REPO }]);
	expect(staleIncidents(p.file)).toHaveLength(0);
});

test("exit 1 is stale: one stale-hold incident naming the plan and the command, deduped on a second sighting", () => {
	const p = plan("20261027_0002_stale.md", "bun test tests/gone.test.ts");
	const r = recorder(1);
	const first = recheckHolds(cfg, [p], r.run, NOW);
	expect(first[0]).toMatchObject({ plan: p.file, state: "stale", code: 1 });
	const open = staleIncidents(p.file);
	expect(open).toHaveLength(1);
	expect(open[0]!.summary).toContain(p.file);
	expect(open[0]!.summary).toContain("bun test tests/gone.test.ts");
	expect(open[0]!.count).toBe(1);

	// After the TTL the command runs again and the same open incident is updated, not duplicated.
	const again = recheckHolds(cfg, [p], r.run, NOW + TTL + 1);
	expect(again[0]!.state).toBe("stale");
	expect(staleIncidents(p.file)).toHaveLength(1);
	expect(staleIncidents(p.file)[0]!.count).toBe(2);
});

test("a timeout is unknown: the card stays and no incident opens", () => {
	const p = plan("20261027_0003_slow.md", "sleep 600");
	const r = recorder(null);
	const out = recheckHolds(cfg, [p], r.run, NOW);
	expect(out[0]).toMatchObject({ plan: p.file, state: "unknown", code: null });
	expect(staleIncidents(p.file)).toHaveLength(0);
});

test("a cached result skips the runner inside the TTL, and a changed plan file or an expired TTL runs it again", () => {
	const p = plan("20261027_0004_cached.md", "bun test");
	const r = recorder(0);
	recheckHolds(cfg, [p], r.run, NOW);
	expect(r.calls).toHaveLength(1);
	const hit = recheckHolds(cfg, [p], r.run, NOW + TTL - 1);
	expect(r.calls).toHaveLength(1);
	expect(hit[0]).toMatchObject({ plan: p.file, state: "holds", code: 0 });

	// A new plan-file mtime is a new input: the command runs again even inside the TTL.
	utimesSync(p.file, new Date("2026-10-29T10:00:00Z"), new Date("2026-10-29T10:00:00Z"));
	recheckHolds(cfg, [p], r.run, NOW + TTL - 1);
	expect(r.calls).toHaveLength(2);

	recheckHolds(cfg, [p], r.run, NOW + 2 * TTL + 1);
	expect(r.calls).toHaveLength(3);
});

test("a plan without a check, or not open and waiting, is not run at all", () => {
	const noCheck = plan("20261027_0005_plain.md", null);
	const r = recorder(0);
	expect(recheckHolds(cfg, [noCheck], r.run, NOW)).toEqual([]);
	expect(r.calls).toHaveLength(0);
});

test("staleHoldLines: one STALE HOLD line per stale hold, naming the ask and the exit code", () => {
	const p = plan("20261027_0006_stale_line.md", "exit 3");
	expect(staleHoldLines([{ plan: p.file, state: "stale", code: 3, ms: 1 }, { plan: "other.md", state: "holds", code: 0, ms: 1 }], [p])).toEqual([
		`STALE HOLD: ${p.file}: hold until the owner says go — check \`exit 3\` exited 3`,
	]);
});

test("fresh runs the check inside the TTL, and a cached stale result does not re-open its incident", () => {
	const p = plan("20261027_0007_fresh.md", "exit 1 # fresh");
	const r = recorder(1);
	recheckHolds(cfg, [p], r.run, NOW);
	recheckHolds(cfg, [p], r.run, NOW + 1);
	expect(r.calls).toHaveLength(1);
	expect(staleIncidents(p.file)[0]?.count).toBe(1);
	recheckHolds(cfg, [p], r.run, NOW + 2, true);
	expect(r.calls).toHaveLength(2);
	expect(staleIncidents(p.file)[0]?.count).toBe(2);
});

// The revision hold of docs/guards.md, run with the real shell runner against sandbox files.
test("the revision hold shows the owner its parts and holds until the exact release line exists, missing file included", () => {
	const file = join(PLANS, "20261027_0008_replan.md");
	const check = `! grep -Fqx -- '  Replan released: r1' '${file}'`;
	const run = spawnHoldRunner(10);
	const hold = `WAITING on owner: ask Main to reconcile revision r1 if interrupted — blocked: implementation of the affected scope — why you: an interrupted cross-plan revision needs Main reconciliation, not new approval — still true if: \`${check}\``;
	const write = (...lines: string[]): void => writeFileSync(file, ["# Toy", "", "## Progress", "Status: open", ...lines, ""].join("\n"));

	expect(run(check, TMP).code).toBe(0);
	write(hold);
	expect(run(check, TMP).code).toBe(0);
	write(hold, "  Replan released: r2");
	expect(run(check, TMP).code).toBe(0);

	mkdirSync(dirname(cfg.paths.queue_index), { recursive: true });
	writeFileSync(cfg.paths.queue_index, `${file}\n`);
	expect(ownerHolds(cfg.paths)).toHaveLength(1);
	expect(questionRows(cfg, recorder(0).run)[0]).toMatchObject({
		waitingAsk: "ask Main to reconcile revision r1 if interrupted",
		waitingBlocked: "implementation of the affected scope",
		waitingWhy: "an interrupted cross-plan revision needs Main reconciliation, not new approval",
	});

	// A leftover hold beside its release line is stale; the normal same-edit release leaves no check to run.
	write(hold, "  Replan released: r1");
	expect(run(check, TMP).code).toBe(1);
	write("  Replan released: r1");
	expect(recheckHolds(cfg, [parsePlan(REPO, file, readFileSync(file, "utf8"))], run, NOW)).toEqual([]);
});
