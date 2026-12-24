// Brief-lint rules. The shipped default config carries no team rules: a method read and a find note
// are required only when a config sets them (brief.method_marker, brief.repo_rules). The incident rule
// (plan 20261022_2330 P5) applies to every config: a plan citing
// INCIDENT <id> must have a phase whose text says "fail-before" — its regression test has to fail on
// the old code.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { briefLint } from "../src/core/brief-lint.ts";
import { loadConfig, type Config } from "../src/core/config.ts";

const TMP = mkdtempSync(join(tmpdir(), "nsar-brieflint-"));

afterAll(() => {
	rmSync(TMP, { recursive: true, force: true });
});

// A team's method file: referenced only by the config that sets brief.method_marker.
mkdirSync(join(TMP, "home/projects"), { recursive: true });
writeFileSync(join(TMP, "home/projects/team-method.md"), "method text\n");

const cfg: Config = loadConfig({ home: join(TMP, "home"), env: {} });
const team: Config = {
	...cfg,
	brief: { ...cfg.brief, method_marker: "team-method.md", method_read: "$HOME/projects/team-method.md" },
};

function brief(name: string, incidentId: string | null, failBefore: boolean, c: Config = cfg, extra: string[] = []): string {
	const p = join(TMP, name);
	mkdirSync(TMP, { recursive: true });
	const lines = [
		`# ${name.replace(/\.md$/, "")}`,
		"",
		...(c.brief.method_read ? [`Read ${c.brief.method_read} first.`, ""] : []),
		"## Goal",
		incidentId ? `Close the loop on ${incidentId}. INCIDENT ${incidentId}` : "Tighten a guard message.",
		"",
		"## Phases",
		incidentId && failBefore
			? "- [x] P1 detector gate, fail-before: the regression test fails on the old code — verify: `true`"
			: "- [x] P1 detector gate — verify: `true`",
		"",
		"## Acceptance",
		"- bun run typecheck && bun test exit 0",
		"",
		"## Forbidden",
		"- never push, never open a PR",
		"",
		"## Notes",
		"Stop and report within ~100 tool calls.",
		...extra,
		"",
	];
	writeFileSync(p, lines.join("\n"));
	return p;
}

test("a plan citing INCIDENT <id> with no fail-before phase is refused", () => {
	const rc = briefLint([brief("20261023_1200_nofailbefore.md", "I-20261023-1", false)], cfg);
	expect(rc).toBe(1);
});

test("the same plan with a fail-before phase passes; a plan without an INCIDENT id needs no fail-before", () => {
	expect(briefLint([brief("20261023_1300_withfailbefore.md", "I-20261023-1", true)], cfg)).toBe(0);
	expect(briefLint([brief("20261023_1400_noincident.md", null, false)], cfg)).toBe(0);
});

test("the shipped default config carries no team rules and names the package heavy-run", () => {
	expect(cfg.brief.method_marker).toBe("");
	expect(cfg.brief.method_read).toBe("");
	expect(cfg.brief.heavy_marker).toBe("heavy-run");
	expect(cfg.brief.heavy_path).toBe("heavy-run");
	expect(cfg.brief.repo_rules).toEqual([]);
});

test("default config: a brief with no method read and no find note passes", () => {
	const p = brief("20261023_1600_default.md", null, false, cfg, ["Run the full suite through heavy-run before reporting."]);
	expect(briefLint([p], cfg)).toBe(0);
});

test("default config: a run-raw or run-batch mention is not a heavy trigger", () => {
	const p = brief("20261023_1610_runraw.md", null, false, cfg, ["Replay the sample with run-raw.sh and run-batch.sh."]);
	expect(briefLint([p], cfg)).toBe(0);
});

test("default config: a coverage batch needs no Probe line", () => {
	const p = brief("20261023_1620_coverage.md", null, false, cfg, ["Coverage batch: test-map the 255 claims in one pass."]);
	expect(briefLint([p], cfg)).toBe(0);
});

test("a config that sets method_marker still requires the method read", () => {
	expect(briefLint([brief("20261023_1700_nomethod.md", null, false, cfg)], team)).toBe(1);
	expect(briefLint([brief("20261023_1701_method.md", null, false, team)], team)).toBe(0);
});

test("a repo_rules entry (match '.', require find.*broken) reproduces the find note", () => {
	const rules: Config["brief"]["repo_rules"] = [
		{ match: ".", require: "find.*broken", message: "missing: '`find` is broken: use grep/glob/read' note" },
	];
	const finder: Config = { ...cfg, brief: { ...cfg.brief, repo_rules: rules } };
	expect(briefLint([brief("20261023_1800_nofind.md", null, false, cfg)], finder)).toBe(1);
	expect(briefLint([brief("20261023_1801_find.md", null, false, cfg, ["`find` is broken: use grep/glob/read."])], finder)).toBe(0);
});

// The repo-specific brief rules live in config (brief.repo_rules); the shipped default list is empty,
// so the same briefs stay clean without them.
function ruledBrief(name: string, title: string, bodyLine: string): string {
	const p = join(TMP, name);
	writeFileSync(
		p,
		[
			`# ${title}`,
			"",
			"## Goal",
			"Repo-ruled work.",
			"",
			"## Phases",
			"- [x] P1 thing — verify: `true`",
			"",
			"## Acceptance",
			"- bun run typecheck && bun test exit 0",
			"",
			"## Forbidden",
			"- never push, never open a PR",
			"",
			"## Notes",
			"Stop and report within ~100 tool calls.",
			bodyLine,
			"",
		].join("\n"),
	);
	return p;
}

test("brief.repo_rules fire from config; first and unless gate on the title line", () => {
	const rules: Config["brief"]["repo_rules"] = [
		{ match: "coverage", require: "witnessed probe", message: "coverage briefs must name their witnessed probe" },
		{ match: "legacy", first: "refactor", require: "regression test", message: "legacy refactor must name its regression test" },
		{ match: "legacy", unless: "plan only", require: "regression test", message: "legacy work must name its regression test" },
	];
	const ruled: Config = { ...cfg, brief: { ...cfg.brief, repo_rules: rules } };

	const clean = ruledBrief("20261023_1500_clean.md", "Tighten a guard message", "");
	expect(briefLint([clean], ruled)).toBe(0);
	// P17 (plan 20261214_1745): the trigger is a task word on the title line or in Goal, so the
	// fixtures carry it there; the required evidence stays free to live in the Notes body.
	const cov = ruledBrief("20261023_1501_cov.md", "Tighten a guard message for the coverage batch", "");
	expect(briefLint([cov], ruled)).toBe(1); // coverage rule fires from the title; no witnessed probe
	const covOk = ruledBrief("20261023_1504_cov_ok.md", "Tighten a guard message for the coverage batch", "witnessed probe: 0/255 satisfied");
	expect(briefLint([covOk], ruled)).toBe(0); // the required evidence may live in Notes
	const refactor = ruledBrief("20261023_1502_refactor.md", "Refactor the parser for the legacy import path", "");
	expect(briefLint([refactor], ruled)).toBe(1); // first: refactor matches, no regression test
	const planOnly = ruledBrief("20261023_1503_planonly.md", "Plan only: legacy audit", "legacy import path stays");
	expect(briefLint([planOnly], ruled)).toBe(0); // unless: plan only skips the legacy rule

	// the shipped default (no repo_rules) never fires on the same briefs
	expect(briefLint([cov], cfg)).toBe(0);
	expect(briefLint([refactor], cfg)).toBe(0);
	expect(briefLint([planOnly], cfg)).toBe(0);
});

// --- P17 (plan 20261214_1745): the PM/CP trigger is bounded task words on title+Goal, evidence anywhere ---
// The original PM/CP trigger is the task-word alternation (tests/fixtures/originals/bin/brief-lint:45-49):
// `rule.match` scans the title line plus Goal (minus `- map:` lines) word-bounded, `rule.require` the whole text.
function taskBrief(name: string, goalLines: string[], notes: string[] = []): string {
	const p = join(TMP, name);
	writeFileSync(
		p,
		[
			`# ${name.replace(/\.md$/, "")}`,
			"",
			"## Goal",
			...goalLines,
			"",
			"## Phases",
			"- [x] P1 thing — verify: `true`",
			"",
			"## Acceptance",
			"- bun run typecheck && bun test exit 0",
			"",
			"## Forbidden",
			"- never push, never open a PR",
			"",
			"## Notes",
			"Stop and report within ~100 tool calls.",
			...notes,
			"",
		].join("\n"),
	);
	return p;
}

const pmcp: Config = {
	...cfg,
	brief: {
		...cfg.brief,
		repo_rules: [
			{
				match: "test-map|obligation|gateforge check|coverage",
				require: "gate before: \\d+ missing|before\\s*->\\s*after",
				message: "PM/CP coverage brief without 'Gate before: <N> missing' from `gateforge check` and a before->after report",
			},
		],
	},
};

test("P17: map-only filenames, enum_coverage and prose mentions are not task words", () => {
	// a `- map:` line in Goal naming a coverage-ish filename never fires
	expect(briefLint([taskBrief("20261214_1800_maponly.md", ["- map: src/views/ResponsibilityCoverageGapsView.jsx"])], pmcp)).toBe(0);
	// enum_coverage: the only edge before `coverage` is an underscore, not a word boundary
	expect(briefLint([taskBrief("20261214_1801_enumcov.md", ["Cover the enum_coverage helper."])], pmcp)).toBe(0);
	// a prose mention outside title and Goal is not a task word
	expect(briefLint([taskBrief("20261214_1802_prose.md", ["Ship the queue view."], ["coverage batch for the queue"])], pmcp)).toBe(0);
});

test("P17: a plan's Goal map line stays quiet through the same lint", () => {
	const plan = join(TMP, "20261214_1810_planmap.md");
	writeFileSync(
		plan,
		[
			"# map line in a plan goal",
			"",
			"## Goal",
			"- map: src/views/ResponsibilityCoverageGapsView.jsx",
			"Tighten the guard message.",
			"Stop and report within ~100 tool calls.",
			"",
			"## Phases",
			"- [ ] P1 thing — verify: `true`",
			"",
			"## Acceptance",
			"- bun test exit 0",
			"",
			"## Forbidden",
			"- never push, never open a PR",
			"",
			"## Done check",
			"- bun test exit 0",
		].join("\n"),
	);
	expect(briefLint([plan], pmcp)).toBe(0);
});

test("P17: every standalone task word on the title or Goal refuses without gate evidence", () => {
	["test-map", "obligation", "gateforge check", "coverage"].forEach((word, i) => {
		expect(briefLint([taskBrief(`20261214_182${i}_t${i}.md`, [`Run ${word} on the guards.`])], pmcp)).toBe(1);
	});
});

test("P17: the required Gate-before and before->after evidence may live outside Goal", () => {
	expect(
		briefLint(
			[
				taskBrief("20261214_1824_evidence.md", ["test-map the guard claims."], [
					"Gate before: 42 missing",
					"gate missing 42 before -> after 0",
				]),
			],
			pmcp,
		),
	).toBe(0);
});

// Plans cite worktrees removed after their phases land: the whole-file path scan then fails on
// history. For a file with a `## Phases` heading only the live parts are scanned — header lines,
// Goal, Forbidden, Blockers, unticked phase lines, Done check; ticked phase lines and the history
// sections (Code read by Main, Progress, Background) are skipped. A plain brief (no `## Phases`)
// is still checked whole.
const GONE = join(TMP, "home", "projects", "gone-wt", "src", "deep", "gone.ts");

function captureLint(files: string[], c: Config = cfg): { rc: number; out: string } {
	const chunks: string[] = [];
	const orig = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: string | Uint8Array) => {
		chunks.push(String(chunk));
		return true;
	}) as typeof process.stdout.write;
	try {
		return { rc: briefLint(files, c), out: chunks.join("") };
	} finally {
		process.stdout.write = orig;
	}
}

type Slot = "ticked" | "unticked" | "goal" | "done" | "read" | "progress" | "background";

// A valid plan skeleton (passes every other rule); GONE — a path that is never created — goes into
// exactly the one slot under test.
function planWith(name: string, slot: Slot): string {
	const phase =
		slot === "ticked" ? `- [x] P1 old work — verify: \`cat ${GONE}\``
		: slot === "unticked" ? `- [ ] P1 open work — verify: \`cat ${GONE}\``
		: "- [x] P1 landed work — verify: `true`";
	const lines = [
		`# ${name.replace(/\.md$/, "")}`,
		"",
		"## Goal",
		"Land the live-sections fix. Stop and report within ~60 calls.",
		...(slot === "goal" ? [`Read ${GONE} for context.`, ""] : [""]),
		"## Forbidden",
		"- never push",
		"",
		"## Blockers",
		"- no-push",
		"",
		"## Phases",
		phase,
		"",
		"## Done check",
		"`bun test exit 0`",
		...(slot === "done" ? [GONE, ""] : [""]),
		...(slot === "read" ? ["## Code read by Main", `- ${GONE}`, ""] : []),
		...(slot === "background" ? ["## Background", `Old worktree note citing ${GONE}.`, ""] : []),
		"## Progress",
		"Status: open",
		...(slot === "progress" ? [`- 2026-10-24 21:00: read ${GONE}. Findings: none`, ""] : [""]),
	];
	const p = join(TMP, name);
	writeFileSync(p, lines.join("\n"));
	return p;
}

test("a plan's ticked phase line is history: its missing path does not fail", () => {
	expect(captureLint([planWith("20261024_2110_ticked.md", "ticked")]).rc).toBe(0);
});

test("a plan's Code read by Main section is history: its missing path does not fail", () => {
	expect(captureLint([planWith("20261024_2111_read.md", "read")]).rc).toBe(0);
});

test("a plan's Progress section is history: its missing path does not fail", () => {
	expect(captureLint([planWith("20261024_2112_progress.md", "progress")]).rc).toBe(0);
});

test("a plan's Background section is history: its missing path does not fail", () => {
	expect(captureLint([planWith("20261024_2113_background.md", "background")]).rc).toBe(0);
});

test("a plan's unticked phase line is live: its missing path fails", () => {
	const { rc, out } = captureLint([planWith("20261024_2120_unticked.md", "unticked")]);
	expect(rc).toBe(1);
	expect(out).toContain(GONE);
});

test("a plan's Goal is live: its missing path fails", () => {
	const { rc, out } = captureLint([planWith("20261024_2121_goal.md", "goal")]);
	expect(rc).toBe(1);
	expect(out).toContain(GONE);
});

test("a plan's Done check is live: its missing path fails", () => {
	const { rc, out } = captureLint([planWith("20261024_2122_done.md", "done")]);
	expect(rc).toBe(1);
	expect(out).toContain(GONE);
});

test("a plain brief without Phases is still checked whole", () => {
	const p = join(TMP, "20261024_2130_plain.md");
	writeFileSync(
		p,
		[
			"# 20261024_2130_plain",
			"",
			"## Goal",
			"Ship a small script fix. Stop and report within ~60 calls.",
			`Read ${GONE} for context.`,
			"",
			"## Forbidden",
			"- never push",
			"",
			"## Done check",
			"`bun test exit 0`",
			"",
		].join("\n"),
	);
	const { rc, out } = captureLint([p]);
	expect(rc).toBe(1);
	expect(out).toContain(GONE);
});

// --- P4/P4b (plan 20261028_1600): MR naming, main-checkout plan paths, blocker scope ---

test("a brief naming an MR in prose is refused; the MR !N: line passes", () => {
	const prose = captureLint([
		brief("20261028_1500_mr_prose.md", null, false, cfg, ["Finish the work pushed as MR !211 first."]),
	]);
	expect(prose.rc).toBe(1);
	expect(prose.out).toContain("MR !211 is named in prose");
	const line = brief("20261028_1501_mr_line.md", null, false, cfg, [
		"MR !211: the e2 classification half — this task: only the export half",
	]);
	expect(briefLint([line], cfg)).toBe(0);
});

test("a bare #N is prose noise: #N counts only after MR or PR", () => {
	expect(briefLint([brief("20261028_1530_hash_noise.md", null, false, cfg, ["Work INDEX #2 first, then step #3."])], cfg)).toBe(0);
	const { rc, out } = captureLint([brief("20261028_1531_pr_prose.md", null, false, cfg, ["The same fix landed upstream as PR #33."])]);
	expect(rc).toBe(1);
	expect(out).toContain("MR #33 is named in prose");
	expect(briefLint([brief("20261028_1532_pr_line.md", null, false, cfg, ["MR #33: the upstream fix — this task: only our config half"])], cfg)).toBe(0);
});

test("a plan (Progress section) may mention an MR in prose", () => {
	const p = join(TMP, "20261028_1502_plan_mr.md");
	writeFileSync(
		p,
		[
			"# 20261028_1502_plan_mr",
			"",
			"## Goal",
			"- Never redo work already pushed as MR !211. Stop and report within ~60 calls.",
			"",
			"## Forbidden",
			"- never push",
			"",
			"## Phases",
			"- [ ] P1 gate — verify: `true`",
			"",
			"## Done check",
			"`true`",
			"",
			"## Progress",
			"Status: open",
			"",
		].join("\n"),
	);
	expect(briefLint([p], cfg)).toBe(0);
});

// --- P4/P4b (plan 20261028_1600): MR naming, main-checkout plan paths, blocker scope ---

const ROOT = join(TMP, "home", "projects", "toy");
const WT = join(TMP, "home", "projects", "toy-wt"); // same work root as ROOT — the live layout
const BLOCKERS = join(TMP, "home", ".omp", "agent", "blockers");
const INDEX = join(TMP, "home", ".omp", "agent", "INDEX.md");
const PLAN_BASE = "20261028_1400_scoped.md";
const SUB_BASE = "20261029_1540_sub.md";
const scopeCfg: Config = loadConfig({
	home: join(TMP, "home"),
	env: {
		MAIN_GUARD_ROOTS: join(TMP, "home", "projects"), // holds both the main checkout and the worktree
		QUEUE_INDEX: INDEX,
		QUEUE_BLOCKERS: BLOCKERS,
	},
});

function scopeFixture(): void {
	mkdirSync(join(ROOT, "docs/plans"), { recursive: true });
	mkdirSync(join(WT, "docs/plans"), { recursive: true });
	mkdirSync(join(WT, "src/core"), { recursive: true });
	mkdirSync(join(WT, "tests"), { recursive: true });
	mkdirSync(BLOCKERS, { recursive: true });
	writeFileSync(INDEX, `${join(ROOT, "docs/plans", PLAN_BASE)}\n${join(ROOT, "docs/plans/immediate", SUB_BASE)}\n`);
	const plan = [
		"# scoped plan",
		"",
		"## Goal",
		"- Stay in scope. Stop and report within ~60 calls.",
		"",
		"## Forbidden",
		"- never push",
		"",
		"## Blockers",
		"- scope.sh",
		"",
		"## Phases",
		"- [ ] P1 gate — verify: `true`",
		"",
		"## Done check",
		"`true`",
		"",
		"## Progress",
		"Status: open",
		"",
	].join("\n");
	writeFileSync(join(ROOT, "docs/plans", PLAN_BASE), plan);
	writeFileSync(join(WT, "docs/plans", PLAN_BASE), plan);
	// The same plan kept one level deeper (oi-agent and Contractor Portal keep plans in docs/plans/immediate/).
	mkdirSync(join(ROOT, "docs/plans/immediate"), { recursive: true });
	writeFileSync(join(ROOT, "docs/plans/immediate", SUB_BASE), plan);
	writeFileSync(join(WT, "src/core/guards.ts"), "export const x = 1;\n");
	writeFileSync(join(WT, "src/core/brief-lint.ts"), "export const y = 1;\n");
	writeFileSync(join(WT, "tests/one.test.ts"), "test('x', () => {});\n");
	writeFileSync(join(BLOCKERS, "scope.sh"), "#!/bin/sh\nALLOWED='^(src/core/guards\\.ts|tests/one\\.test\\.ts)$'\nexit 0\n");
}

// A brief that satisfies every other rule and names one file under the toy worktree.
function scopeBrief(name: string, body: string): string {
	const p = join(TMP, name);
	writeFileSync(
		p,
		[
			"# " + name.replace(/\.md$/, ""),
			"",
			"## Goal",
			"- Work the scoped plan. Stop and report within ~60 calls.",
			"",
			body,
			"",
			"## Forbidden",
			"- never push",
			"",
			"## Acceptance",
			"- exit 0",
			"",
		].join("\n"),
	);
	return p;
}

test("a brief naming the plan copy in a same-root worktree is refused; the indexed main checkout path passes", () => {
	scopeFixture();
	const noPlan = captureLint([scopeBrief("20261028_1510_no_plan.md", "Read more of the plan someday.")], scopeCfg);
	expect(noPlan.rc).toBe(1);
	expect(noPlan.out).toContain("no line names the plan's absolute path in its main checkout");
	const wtCopy = captureLint(
		[scopeBrief("20261028_1511_wt_copy.md", `Plan: ${join(WT, "docs/plans", PLAN_BASE)} has the phases.`)],
		scopeCfg,
	);
	expect(wtCopy.rc).toBe(1);
	expect(wtCopy.out).toContain("worktree path");
	const mainCopy = scopeBrief("20261028_1512_main_copy.md", `Plan: ${join(ROOT, "docs/plans", PLAN_BASE)} has the phases.`);
	expect(briefLint([mainCopy], scopeCfg)).toBe(0);
});

test.each(["20261215_1200_new.md", "new-subfolder/20261215_1201_new.md"])("a planner may create an absent canonical target: %s", target => {
	scopeFixture();
	const plan = join(ROOT, "docs/plans", target);
	const result = captureLint([scopeBrief("planner-create.md", `Planner role for ${plan}`)], scopeCfg);
	expect(result.out).not.toContain("no line names the plan's absolute path");
	expect(result.rc).toBe(0);
	expect(result.out).not.toContain("path does not exist");
});

test("a filled audit template lints clean, also with the word plan in its focus", () => {
	scopeFixture();
	mkdirSync(join(ROOT, ".git"), { recursive: true });
	const file = join(TMP, "audit.md");
	writeFileSync(
		file,
		readFileSync(join(import.meta.dir, "../templates/audit-brief.md"), "utf8")
			.replace("<repo>/docs/reports/<YYYYMMDD_HHMM>", join(ROOT, "docs/reports/20261224_1015"))
			.replace("<last 10 days>", "last 10 days")
			.replace(/<what this audit[^>]*>/, "the plan queue and every plan of the last days")
			.replace(/<limits[^>]*>/, "none")
			.replace("<100>", "100"),
	);
	const { rc, out } = captureLint([file], scopeCfg);
	rmSync(join(ROOT, ".git"), { recursive: true });
	expect({ rc, out: rc === 0 ? "" : out }).toEqual({ rc: 0, out: "" });
});

test("planner creation keeps ordinary briefs, existing unindexed targets, wrong copies and missing inputs strict", () => {
	scopeFixture();
	const target = join(ROOT, "docs/plans/20261215_1202_unindexed.md");
	expect(captureLint([scopeBrief("ordinary-create.md", `Plan: ${target}`)], scopeCfg).rc).toBe(1);
	writeFileSync(target, "# existing unindexed plan\n");
	expect(captureLint([scopeBrief("planner-existing.md", `Planner role for ${target}`)], scopeCfg).rc).toBe(1);
	const wrong = captureLint([scopeBrief("planner-copy.md", `Planner role for ${join(WT, "docs/plans/immediate", SUB_BASE)}`)], scopeCfg);
	expect(wrong.rc).toBe(1);
	expect(wrong.out).toContain("worktree path");
	const missing = captureLint([scopeBrief("planner-input.md", `Planner role for ${join(ROOT, "docs/plans/20261215_1203_new.md")}\nRead ${GONE}`)], scopeCfg);
	expect(missing.rc).toBe(1);
	expect(missing.out).toContain(`path does not exist: ${GONE}`);
	const otherPlan = captureLint([scopeBrief("planner-other-plan.md", `Planner role for ${join(ROOT, "docs/plans/20261215_1204_new.md")}\nRead ${target}`)], scopeCfg);
	expect(otherPlan.rc).toBe(1);
	expect(captureLint([scopeBrief("planner-indexed.md", `Planner role for ${join(ROOT, "docs/plans", PLAN_BASE)}`)], scopeCfg).rc).toBe(0);
});

test.each(["docs/plans/new.md", "not-a-plan", join(ROOT, "outside/new.md"), join(ROOT, "docs/plans/new.txt")])("invalid planner target remains refused: %s", target => {
	scopeFixture();
	expect(captureLint([scopeBrief("planner-invalid.md", `Planner role for ${target}`)], scopeCfg).rc).toBe(1);
});

test("a subdir plan (docs/plans/immediate/) passes when the brief names its indexed main-checkout path", () => {
	scopeFixture();
	const sub = scopeBrief("20261029_1545_subdir.md", `Plan: ${join(ROOT, "docs/plans/immediate", SUB_BASE)} has the phases.`);
	expect(briefLint([sub], scopeCfg)).toBe(0);
});

test("a src/tests path the plan's blocker ALLOWED regex rejects is refused", () => {
	scopeFixture();
	const inScope = scopeBrief(
		"20261028_1520_in_scope.md",
		[`Plan: ${join(ROOT, "docs/plans", PLAN_BASE)} has the phases.`, `Touch ${join(WT, "src/core/guards.ts")} only.`].join("\n"),
	);
	expect(briefLint([inScope], scopeCfg)).toBe(0);
	const outScope = captureLint(
		[
			scopeBrief(
				"20261028_1521_out_scope.md",
				[`Plan: ${join(ROOT, "docs/plans", PLAN_BASE)} has the phases.`, `Touch ${join(WT, "src/core/brief-lint.ts")} too.`].join("\n"),
			),
		],
		scopeCfg,
	);
	expect(outScope.rc).toBe(1);
	expect(outScope.out).toContain("scope.sh does not allow src/core/brief-lint.ts");
});

test("a plan file fails on the sections the queue refuses; the same text outside docs/plans does not", () => {
	const text = readFileSync(planWith("20261029_1600_sections.md", "read"), "utf8") + "\n## Design\nkeep it small\n";
	const dir = join(TMP, "sections", "docs", "plans");
	mkdirSync(dir, { recursive: true });
	const plan = join(dir, "20261029_1600_sections.md");
	writeFileSync(plan, text);
	const refused = captureLint([plan]);
	expect(refused.rc).toBe(1);
	expect(refused.out).toContain('unknown section "## design"');
	const note = join(TMP, "sections", "20261029_1600_sections.md");
	writeFileSync(note, text);
	expect(captureLint([note]).out).not.toContain("unknown section");
});

// P5e-b (plan 20261027_0915): `neurastream brief-lint --help` used to be read as a plan file and
// crashed with ENOENT; --help/-h must print the usage and exit 0, like agent-score.
test("brief-lint --help and -h print the usage and exit 0 instead of reading '--help' as a file", () => {
	expect(briefLint(["--help"], cfg)).toBe(0);
	expect(briefLint(["-h"], cfg)).toBe(0);
});

