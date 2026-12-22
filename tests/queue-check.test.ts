// A "False positive:" line must name the whole ban, including hyphens. The old lazy capture stopped
// at the first hyphen, so "ban-blocks-guard-noted-recorded-be9d" was read as "ban" and never cleared.
// Whitespace is required before the separator; a different name does not clear this ban.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/core/config.ts";
import { activePlans, cancelledMatches, DONE_CLAIM_SINCE, holdWarnings, queueDependencies, queueProblems, queueReadiness, queueSummary, readPlans, type Plan } from "../src/core/queue/lib.ts";

const BAN = "ban-blocks-guard-noted-recorded-be9d";
const OTHER = "ban-other-name-not-this-one";
const WHY = "why it differs from that ban";
const TMP = mkdtempSync(join(tmpdir(), "ns-qcheck-fp-"));
const HOME = join(TMP, "home");
const AGENT = join(HOME, "agent");
const REPO = join(TMP, "repo");
const PLAN = join(REPO, "docs/plans/20261001_1200_fp.md");

const queueEnvBefore = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));

let cfg!: Config;

function boot(): void {
	mkdirSync(join(REPO, "docs/plans"), { recursive: true });
	mkdirSync(join(HOME, ".config/neurastream"), { recursive: true });
	mkdirSync(AGENT, { recursive: true });
	mkdirSync(join(AGENT, "blockers"), { recursive: true });
	writeFileSync(join(AGENT, "blockers/no-push"), "#!/bin/sh\nexit 0\n");
	chmodSync(join(AGENT, "blockers/no-push"), 0o755);
	spawnSync("git", ["-C", REPO, "init", "-q"]);
	writeFileSync(join(AGENT, "CANCELLED.md"), "");
	writeFileSync(
		join(REPO, "docs/plans/CANCELLED.md"),
		[
			`- ${BAN} | 2026-10-27 | owner: owner | words: blocks guard noted recorded`,
			`- ${OTHER} | 2026-10-27 | owner: owner | words: blocks guard noted recorded`,
			"",
		].join("\n"),
	);
	writeFileSync(
		join(HOME, ".config/neurastream/config.yml"),
		`paths:
  home: "${HOME}"
  work_roots: ["${REPO}"]
  agent_dir: "${AGENT}"
  queue_index: "${join(AGENT, "INDEX.md")}"
  blockers: "${join(AGENT, "blockers")}"
  queue_state: "${join(HOME, "state")}"
  subagents: "${join(AGENT, "notes/subagents.md")}"
  cancelled: "${join(AGENT, "CANCELLED.md")}"
  unlock: "${join(AGENT, ".guard-unlock")}"
  guard_log: "${join(HOME, "main-guard.log")}"
  plan_guard_log: "${join(HOME, "plan-guard.log")}"
`,
	);
	cfg = loadConfig({ home: HOME, env: {} });
}

function plan(line: string): Plan {
	return {
		repo: REPO,
		file: PLAN,
		text: ["# Blocks guard noted recorded", "", "## Goal", "- blocks guard noted recorded stay visible", "", "## Progress", "Status: open", line, ""].join("\n"),
		status: "open",
	} as Plan;
}

function names(line: string): string[] {
	return cancelledMatches(plan(line), cfg.paths).map(c => c.name);
}

test("the hyphenated false-positive line clears that ban and not a different one", () => {
	boot();
	expect(names(`False positive: ${BAN} — ${WHY}`)).toEqual([OTHER]);
	expect(names(`False positive: ${OTHER} — ${WHY}`)).toEqual([BAN]);
	expect(names(`False positive: ${BAN}—${WHY}`)).toEqual([BAN, OTHER]);
	expect(names(`- False positive: \`${BAN}\` — ${WHY}`)).toEqual([OTHER]);

	writeFileSync(PLAN, plan(`False positive: ${BAN} — ${WHY}`).text);
	writeFileSync(join(AGENT, "INDEX.md"), `${PLAN}\n`);
	const problems = queueProblems(cfg.paths).map(p => p.problem);
	expect(problems.some(p => p.includes(BAN))).toBe(false);
	expect(problems.some(p => p.includes(OTHER))).toBe(true);
});

const DONE_PLAN = join(REPO, "docs/plans/20261101_0900_done_claims.md");
const VERIFY_P1 = "bun test tests/parse.test.ts";

function donePlanText(progress: string, hold = ""): string {
	return [
		"# Done claims", "",
		"## Goal", "- done claims carry their proof", "",
		"## Forbidden", "- never push, tag, publish or install", "",
		"## Blockers", "- no-push", "",
		"## Phases",
		`- [x] P1 Parse. split — difficulty: 1 — verify: \`${VERIFY_P1}\``,
		"- [ ] P2 Run. run — difficulty: 2 — verify: `bun test tests/run.test.ts`", "",
		"## Code read by Main", "- `src/core/queue/lib.ts`", "",
		"## Done check", "`echo done-check`", "",
		"## Progress", "Status: open",
		...(hold ? [hold] : []),
		progress, "",
	].join("\n");
}

function doneProblems(progress: string): string[] {
	writeFileSync(DONE_PLAN, donePlanText(progress));
	writeFileSync(join(AGENT, "INDEX.md"), `${DONE_PLAN}\n`);
	return queueProblems(cfg.paths).filter(p => p.where === DONE_PLAN).map(p => p.problem);
}

function holdPlan(hold: string): Plan[] {
	writeFileSync(DONE_PLAN, donePlanText(`- ${DONE_CLAIM_SINCE} Main: started P2\n  Findings: none`, hold));
	return readPlans([DONE_PLAN], cfg.paths.blockers);
}

test("a dated done claim must quote its phase verify (or the done check) with its result", () => {
	boot();
	// backed: the entry quotes the phase's verify command and its result.
	expect(doneProblems(`- ${DONE_CLAIM_SINCE} Main: P1 done\n  verify: \`${VERIFY_P1}\` 5 pass, 0 fail, exit 0\n  Findings: none`)).toEqual([]);
	// backed via the Done check when the claimed phase has no phase line of its own.
	expect(doneProblems(`- ${DONE_CLAIM_SINCE} Main: P9 finished\n  done check: \`echo done-check\` exit 0\n  Findings: none`)).toEqual([]);
	// unbacked: says done about P1, quotes nothing.
	const probs = doneProblems(`- ${DONE_CLAIM_SINCE} Main: P1 done, nothing left\n  Findings: none`);
	expect(probs.length).toBe(1);
	expect(probs[0]).toContain("unbacked done claim");
	expect(probs[0]).toContain(DONE_PLAN);
	// quoted command without its result is still unbacked.
	expect(doneProblems(`- ${DONE_CLAIM_SINCE} Main: P1 done\n  verify: \`${VERIFY_P1}\`\n  Findings: none`).length).toBe(1);
});

test("only an entry that says a phase is done is judged: reviews, section names and unrelated done words are not claims", () => {
	boot();
	// reviewer critique that names P1 and the "Done check" section.
	expect(doneProblems(`- ${DONE_CLAIM_SINCE} 10:02 RevX: PLAN REVIEW: FAIL — P1 lacks a Done check\n  Findings: none`)).toEqual([]);
	// "Done check" alone is a section name, even beside a phase id.
	expect(doneProblems(`- ${DONE_CLAIM_SINCE} Planner: P1 verify fixed; Done check unchanged\n  Findings: none`)).toEqual([]);
	expect(doneProblems(`- ${DONE_CLAIM_SINCE} Planner: P1 verifies use the Done-check command; P2 Done line unchanged\n  Findings: none`)).toEqual([]);
	// a done word in another sentence than the phase id is not a claim about it.
	expect(doneProblems(`- ${DONE_CLAIM_SINCE} Main: owner repin done. Next P1 starts\n  Findings: none`)).toEqual([]);
	// a real claim stays judged, also with a second phase named first.
	expect(doneProblems(`- ${DONE_CLAIM_SINCE} Main: P2 and P1 done on branch x\n  Findings: none`).length).toBe(1);
});

test("done-claim problems ignore old and undated entries", () => {
	boot();
	expect(doneProblems(`- 2026-10-31 Main: P1 done, nothing left\n  Findings: none`)).toEqual([]);
	expect(doneProblems(`- Main: P1 done, nothing left\n  Findings: none`)).toEqual([]);
});

test("a new hold without still true if warns only and never fails queue-check", () => {
	boot();
	// dated hold, no check: one warning naming the plan.
	expect(holdWarnings(holdPlan(`WAITING on owner: ${DONE_CLAIM_SINCE} unlock gateforge — blocked: P2 stuck — why you: guard file`)).join("\n")).toContain('no "still true if"');
	// undated hold without a check: no warning (only holds dated DONE_CLAIM_SINCE or later warn).
	expect(holdWarnings(holdPlan(`WAITING on owner: unlock gateforge — blocked: P2 stuck — why you: guard file`))).toEqual([]);
	// a check present: no warning.
	expect(holdWarnings(holdPlan(`WAITING on owner: ${DONE_CLAIM_SINCE} unlock gateforge — still true if: \`echo hi\``))).toEqual([]);
	// the warning rides queue-check's output while the exit code stays clean.
	writeFileSync(DONE_PLAN, donePlanText(`- ${DONE_CLAIM_SINCE} Main: started P2\n  Findings: none`, `WAITING on owner: ${DONE_CLAIM_SINCE} unlock gateforge — blocked: P2 stuck — why you: guard file`));
	writeFileSync(join(AGENT, "INDEX.md"), `${DONE_PLAN}\n`);
	expect(queueProblems(cfg.paths).filter(p => p.where === DONE_PLAN)).toEqual([]);
});

test("queue problems and summary report cycles once with their plan paths", () => {
	boot();
	const a = join(REPO, "docs/plans/20261101_0901_a.md");
	const b = join(REPO, "docs/plans/20261101_0902_b.md");
	writeFileSync(a, donePlanText("").replace("# Done claims", "# A") + `Waits on: ${b}\nWaits on: ${b}\n`);
	writeFileSync(b, donePlanText("").replace("# Done claims", "# B") + `Waits on: ${a}\n`);
	writeFileSync(join(AGENT, "INDEX.md"), `${a}\n${b}\n`);
	const problems = queueProblems(cfg.paths).filter(p => /waits on|dependency cycle/.test(p.problem));
	expect(problems).toHaveLength(2);
	expect(problems.every(p => p.where === a)).toBe(true);
	expect(problems[0]!.problem).toContain("#1 A waits on #2 B");
	expect(problems[1]!.problem).toContain("#1 A -> #2 B -> #1 A");
	const summary = queueSummary(cfg.paths);
	expect(summary.match(/waits on #2/g)).toHaveLength(2); // one flag, one order problem
	expect(summary).toContain(`${a}: ${problems[1]!.problem}`);
});

test("an archived dependency and an unresolved name warn without failing queue problems", () => {
	boot();
	const archive = join(REPO, "docs/plans/archive/202612");
	mkdirSync(archive, { recursive: true });
	const old = join(archive, "20261101_0903_old.md");
	const missing = join(REPO, "docs/plans/missing.md");
	writeFileSync(old, donePlanText("").replace("Status: open", "Status: complete"));
	writeFileSync(DONE_PLAN, donePlanText("") + `Waits on: ${old}\nWaits on: ${missing}\nWaits on: ${missing}\n`);
	writeFileSync(join(AGENT, "INDEX.md"), `${DONE_PLAN}\n`);
	expect(queueProblems(cfg.paths)).toEqual([]);
	const summary = queueSummary(cfg.paths);
	expect(summary).not.toContain("waits on #");
	expect(summary).toContain(`warning: unresolved Waits on: ${old}`);
	expect(summary.split(`warning: unresolved Waits on: ${missing}`)).toHaveLength(2);
	expect(summary).toContain("Main: verify this target; nonblocking");
});

afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	for (const [k, v] of Object.entries(queueEnvBefore)) if (v !== undefined) process.env[k] = v;
	rmSync(TMP, { recursive: true, force: true });
});

// Cross-plan revision (plan 20261213_0104 P3): each snapshot re-reads disk, as a restarted Main does.
const CLI = join(import.meta.dir, "../src/cli/main.ts");
const INDEX = join(AGENT, "INDEX.md");

function revisionPlan(name: string, hold: boolean, ...extra: string[]): string {
	const file = join(REPO, "docs/plans", `${name}.md`);
	const lines = hold ? [`WAITING on owner: ask Main to reconcile revision r1 if interrupted — still true if: \`! grep -Fqx -- '  Replan released: r1' '${file}'\``] : [`- ${DONE_CLAIM_SINCE} Main: released`, "  Replan released: r1", "  Findings: none"];
	writeFileSync(file, donePlanText("").replace("# Done claims", `# ${name}\nWorktree: ${join(TMP, "wt", name)}`).replace("Status: open\n", `${["Status: open", ...lines, ...extra].join("\n")}\n`));
	return file;
}

const eligible = (): number[] => queueReadiness(queueDependencies(activePlans(cfg.paths))).eligible;
const problems = (): string[] => queueProblems(cfg.paths).map(p => p.problem);
const queueAdd = (file: string): number | null => spawnSync(process.execPath, [CLI, "queue", "add", file, "--rank", "1"], { env: { HOME, PATH: process.env.PATH } }).status;

test("an interrupted split exposes nothing before release, only disjoint work between releases, and queue add replays safely", () => {
	const source = revisionPlan("20261101_1000_source", true);
	writeFileSync(INDEX, `${source}\n`);
	expect(eligible()).toEqual([]);
	const child = revisionPlan("20261101_1001_child", true);
	expect(eligible()).toEqual([]);

	expect(queueAdd(child)).toBe(0);
	expect(queueAdd(child)).toBe(1);
	expect(readFileSync(INDEX, "utf8")).toBe(`${child}\n${source}\n`);
	expect(eligible()).toEqual([]);

	revisionPlan("20261101_1000_source", true, `Waits on: ${child}`);
	expect(problems()).toEqual([]);
	expect(eligible()).toEqual([]);
	revisionPlan("20261101_1001_child", false);
	expect(eligible()).toEqual([1]);
	revisionPlan("20261101_1000_source", false, `Waits on: ${child}`);
	expect(problems()).toEqual([]);
	expect(eligible()).toEqual([1]);
});

test("a combine or retire releases only the survivor while the unproven source stays held and open", () => {
	const source = revisionPlan("20261101_1100_source", true);
	const survivor = revisionPlan("20261101_1101_survivor", false);
	chmodSync(INDEX, 0o644);
	writeFileSync(INDEX, `${source}\n${survivor}\n`);
	expect(problems()).toEqual([]);
	expect(eligible()).toEqual([2]);
	expect(activePlans(cfg.paths)[0]).toMatchObject({ status: "open", waiting: true });
});
