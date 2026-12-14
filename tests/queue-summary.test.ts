import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cancelledFile, parsePlan, queueSummary, type QueuePaths } from "../src/core/queue/lib";

const TMP = mkdtempSync(path.join(tmpdir(), "queue-summary-"));
const REPO = path.join(TMP, "repo");
const MAIN_INDEX = path.join(TMP, "INDEX.md");
const PATHS: QueuePaths = {
	agent_dir: TMP,
	queue_index: MAIN_INDEX,
	blockers: path.join(TMP, "blockers"),
	queue_state: path.join(TMP, "state"),
	subagents: path.join(TMP, "subagents.md"),
	cancelled: path.join(TMP, "CANCELLED.md"),
	unlock: path.join(TMP, ".guard-unlock"),
};
const HOLD = "hold the rollover fix until the owner says go, then ship it as one patch release with the notes";

const PLAN_A = `# Plan A

## Progress
Status: open
WAITING on owner: ${HOLD}
`;

const PLAN_B = `# Plan B

## Progress
Status: open
`;

mkdirSync(path.join(REPO, "docs/plans"), { recursive: true });
// The plan's repo is the main checkout holding the plan file: a real git repo, so repoRoot finds it.
spawnSync("git", ["init", "-q", "-b", "main"], { cwd: REPO });
const REPO_MID = path.join(TMP, "repo-mid");
mkdirSync(path.join(REPO_MID, "docs/plans"), { recursive: true });
spawnSync("git", ["init", "-q", "-b", "main"], { cwd: REPO_MID });
const FILE_A = path.join(REPO, "docs/plans/20261021_0100_a.md");
const FILE_MID = path.join(REPO_MID, "docs/plans/20261021_0101_mid.md");
const FILE_B = path.join(REPO, "docs/plans/20261021_0102_b.md");
writeFileSync(FILE_A, PLAN_A);
writeFileSync(FILE_MID, PLAN_B);
writeFileSync(FILE_B, PLAN_B);
writeFileSync(MAIN_INDEX, `${FILE_A}\n${FILE_MID}\n${FILE_B}\n`);

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

test("parsePlan returns the WAITING on owner line text, or null without one", () => {
	const a = parsePlan(REPO, "a.md", PLAN_A);
	expect(a.waiting).toBe(true);
	expect(a.waitingLine).toBe(HOLD);
	expect(a.waitingAsk).toBe(HOLD);
	expect(a.waitingBlocked).toBeNull();
	expect(a.waitingWhy).toBeNull();
	const three = "ship the patch — blocked: the release stays dark — why you: Main cannot tag";
	const parsed = parsePlan(REPO, "c.md", `## Progress\nStatus: open\nWAITING on owner: ${three}\n`);
	expect(parsed.waitingAsk).toBe("ship the patch");
	expect(parsed.waitingBlocked).toBe("the release stays dark");
	expect(parsed.waitingWhy).toBe("Main cannot tag");
});

test("queueSummary shows the owner hold text cut to 80 characters, not just the flag", () => {
	const s = queueSummary(PATHS);
	expect(s).toContain(`20261021_0100_a.md [open, WAITING on owner: ${HOLD.slice(0, 80)}]`);
	expect(s).not.toContain(HOLD.slice(0, 81));
	expect(s).toContain("20261021_0102_b.md [open]");
});

test("queueSummary lists plans in index order as ranked lines, each carrying its repo (rank 1 = top line)", () => {
	const s = queueSummary(PATHS);
	const lines = s.split("\n").filter(l => /^\s*\d+\. /.test(l));
	expect(lines.map(l => l.replace(/\s*\[[^\n]*$/, ""))).toEqual([
		`  1. ${FILE_A}`,
		`  2. ${FILE_MID}`,
		`  3. ${FILE_B}`,
	]);
	// The repo group is gone; every line still names its plan's repo.
	expect(lines[0]).toContain(path.basename(REPO));
	expect(lines[1]).toContain(path.basename(REPO_MID));
	expect(lines[2]).toContain(path.basename(REPO));
	expect(s).not.toContain(`- ${REPO}\n`);
});

test("queueSummary moves the per-repo cancelled counts to one footer line", () => {
	writeFileSync(cancelledFile(REPO), "- ban-x | 2026-10-25 | owner: no demo spam | words: spam\n");
	writeFileSync(
		cancelledFile(REPO_MID),
		"- ban-y | 2026-10-25 | owner: no demo spam | words: spam\n- ban-z | 2026-10-25 | owner: no demo spam | words: spam\n",
	);
	const s = queueSummary(PATHS);
	expect(s).toContain("Cancelled rules: 3");
	expect(s).not.toMatch(/\(\d+ cancelled\)/);
});

test("queueSummary exposes eligible plans in index order, direct blockers, unique downstream count, longest chain, caps, and reopen recomputation", () => {
	const dir = mkdtempSync(path.join(TMP, "readiness-"));
	const repo = path.join(dir, "repo");
	mkdirSync(path.join(repo, "docs/plans"), { recursive: true });
	spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
	const idx = path.join(dir, "INDEX.md");
	const p: Record<string, string> = {};
	for (const k of ["a", "b", "c", "d", "e"]) p[k] = path.join(repo, `docs/plans/20261214_010${k}_plan_${k}.md`);
	const write = (k: string, status: string, waits: string[] = []) => {
		const waitsLines = waits.map(w => `Waits on: ${w}`).join("\n");
		writeFileSync(p[k]!, `# Plan ${k.toUpperCase()}\n\n## Goal\n- Goal ${k.toUpperCase()}\n\n## Progress\nStatus: ${status}\n${waitsLines ? `${waitsLines}\n` : ""}`);
	};
	write("a", "open");
	write("b", "open", [p.a!]);
	write("c", "open", [p.a!]);
	write("d", "open", [p.b!, p.c!]);
	write("e", "open");
	writeFileSync(idx, `${[p.a, p.b, p.c, p.d, p.e].join("\n")}\n`);
	const paths: QueuePaths = { ...PATHS, queue_index: idx };

	const s1 = queueSummary(paths);
	expect(s1).toContain("Eligible: #1, #5");
	expect(s1).toContain(`  1. ${p.a} [open] (unblocks 3, chain 3) Goal A`);
	expect(s1).toContain(`  2. ${p.b} [open, waits on #1] (unblocks 1, chain 2) Goal B`);
	expect(s1).toContain(`  3. ${p.c} [open, waits on #1] (unblocks 1, chain 2) Goal C`);
	expect(s1).toContain(`  4. ${p.d} [open, waits on #2, waits on #3] (unblocks 0, chain 1) Goal D`);
	expect(s1).toContain(`  5. ${p.e} [open] (unblocks 0, chain 1) Goal E`);

	// Cap applies to both plan lines and eligible list.
	const capped = queueSummary(paths, [], null, 1);
	expect(capped).toContain("Eligible: #1 (+1 more)");
	expect(capped).toContain("… 4 more plans");

	// Completing D shrinks upstream counts and chains; reopening D restores them.
	write("d", "complete", [p.b!, p.c!]);
	const s2 = queueSummary(paths);
	expect(s2).toContain(`  1. ${p.a} [open] (unblocks 2, chain 2) Goal A`);
	expect(s2).toContain(`  2. ${p.b} [open, waits on #1] (unblocks 0, chain 1) Goal B`);
	write("d", "open", [p.b!, p.c!]);
	const s3 = queueSummary(paths);
	expect(s3).toContain(`  1. ${p.a} [open] (unblocks 3, chain 3) Goal A`);
});
