// Planner mode (plan 20261102_1515 P1): the owner's `planner main|delegated` switch — the
// state file beside the tier file, the config default, and the `config set` door. Everything
// runs in-process against a sandbox HOME (applyQueueEnv points the queue library at it; the
// caller's QUEUE_* env is restored afterAll).

import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runConfigKeys } from "../src/cli/config-set.ts";
import { chatPlanner, currentPlanner, plannerBaselineFile, plannerFile, plannerPin, verifyPlannerMode } from "../src/core/autonomy.ts";
import { nowSec } from "../src/core/clock.ts";
import { configFile, loadConfig, type Config } from "../src/core/config.ts";
import { checkPlanEdit, checkTool, helperPlan, plannerBody, readStaffingEntries, spawnProblem, taskLaunch } from "../src/core/guards.ts";
import { recordMainReads } from "../src/core/guards/state.ts";
import { protectedHit, protectedPaths } from "../src/core/queue/lib.ts";

const roots: string[] = [];
const queueEnvBefore = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, queueEnvBefore);
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

let root: string;
let cfg: Config;

const UNLOCKED = (planner: "main" | "delegated" = "main"): string =>
	`paths:
  home: "${root}"
  queue_state: "${root}/state"
  plan_guard_log: "${root}/plan-guard.log"
guards:
  chat_unlock: true
autonomy:
  planner: ${planner}
`;

function load(text: string): Config {
	mkdirSync(join(root, ".config/neurastream"), { recursive: true });
	writeFileSync(configFile(root), text);
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("QUEUE_")));
	env.HOME = root;
	return loadConfig({ home: root, env });
}

function writePlannerFile(word: string): void {
	mkdirSync(join(root, "state"), { recursive: true });
	writeFileSync(plannerFile(cfg.paths), `${word}\n`);
}

function clearPlannerFile(): void {
	rmSync(plannerFile(cfg.paths), { force: true });
}

function plannerLogLines(): string[] {
	try {
		return readFileSync(cfg.paths.plan_guard_log, "utf8").split("\n").filter((l) => / PLANNER /.test(l));
	} catch {
		return [];
	}
}

// Runs fn with console.log/error captured; the real console is restored even when fn throws.
async function capture(fn: () => number | Promise<number>): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const log = console.log;
	const error = console.error;
	console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
	console.error = (...a: unknown[]) => void err.push(a.map(String).join(" "));
	try {
		const code = await fn();
		return { code, out: out.join("\n"), err: err.join("\n") };
	} finally {
		console.log = log;
		console.error = error;
	}
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neurastream-planner-"));
	roots.push(root);
	cfg = load(UNLOCKED());
	clearPlannerFile();
});

// --- currentPlanner ---

test("no planner file: the config default main is in force", () => {
	expect(cfg.autonomy.planner).toBe("main");
	expect(currentPlanner(cfg)).toBe("main");
	expect(existsSync(plannerFile(cfg.paths))).toBe(false);
});

// --- chatPlanner: a non-owner source changes nothing ---

test("chat unlock off: the switch refuses and writes nothing", () => {
	const locked = load(UNLOCKED().replace("chat_unlock: true", "chat_unlock: false"));
	expect(chatPlanner("planner delegated", locked, "interactive")).toEqual({ applied: false });
	expect(existsSync(plannerFile(cfg.paths))).toBe(false);
});

test("anything that is not the whole-message `planner <mode>` command is ignored", () => {
	for (const text of ["planner", "planner sideways", "please planner delegated", "planner delegated now", "delegated", ""]) {
		expect(chatPlanner(text, cfg, "interactive")).toEqual({ applied: false });
	}
	expect(existsSync(plannerFile(cfg.paths))).toBe(false);
	expect(plannerLogLines()).toEqual([]);
});

// --- chatPlanner: the owner path ---

test("planner delegated writes the file, logs PLANNER with the source, and currentPlanner reads it back", () => {
	const r = chatPlanner("planner delegated", cfg, "interactive");
	expect(r).toEqual({ applied: true, planner: "delegated" });
	expect(readFileSync(plannerFile(cfg.paths), "utf8")).toBe("delegated\n");
	expect(currentPlanner(cfg)).toBe("delegated");
	expect(plannerLogLines().join("\n")).toContain(" PLANNER delegated chat source=interactive");
});

test("matching is trimmed and case-insensitive", () => {
	expect(chatPlanner("  PLANNER Delegated  ", cfg, "interactive")).toEqual({ applied: true, planner: "delegated" });
	expect(currentPlanner(cfg)).toBe("delegated");
});

test("planner main returns to the default", () => {
	writePlannerFile("delegated");
	expect(chatPlanner("planner main", cfg, "interactive")).toEqual({ applied: true, planner: "main" });
	expect(readFileSync(plannerFile(cfg.paths), "utf8")).toBe("main\n");
	expect(currentPlanner(cfg)).toBe("main");
});

test("junk in the file falls back to the config value", () => {
	writePlannerFile("banana");
	expect(currentPlanner(cfg)).toBe("main");
});

// --- config set door ---

test("config set autonomy.planner round-trips: set, get, effective mode, back to main", async () => {
	expect(currentPlanner(cfg)).toBe("main");
	expect((await capture(() => runConfigKeys(["set", "autonomy.planner", "delegated"], root))).code).toBe(0);
	const got = await capture(() => runConfigKeys(["get", "autonomy.planner"], root));
	expect(got.code).toBe(0);
	expect(got.out).toBe("delegated");
	// No state file: the effective mode follows the config door.
	const delegated = load(UNLOCKED("delegated"));
	expect(delegated.autonomy.planner).toBe("delegated");
	expect(currentPlanner(delegated)).toBe("delegated");
	// The owner's chat switch wins over the config default.
	writePlannerFile("main");
	expect(currentPlanner(delegated)).toBe("main");
	clearPlannerFile();
	expect((await capture(() => runConfigKeys(["set", "autonomy.planner", "main"], root))).code).toBe(0);
	expect((await capture(() => runConfigKeys(["get", "autonomy.planner"], root))).out).toBe("main");
});

// --- P2 guard teeth (plan 20261102_1515 P2 a-c): the denials ---

const MAIN_REFUSAL = "planner is delegated — route the ask to the planner agent";

// Mirrors a real plan's shape: the body Main plans, then the Progress section (Status: lives
// inside it, like every plan file's tail).
const PLAN_BODY = `# Thing

## Phases
- [ ] P1 do it

## Code read by Main
- src/core/guards.ts

## Progress
Status: open
`;

function planPath(name: string): string {
	return join(root, "docs/plans", name);
}

// The real spawn path binds a delegated planner spawn's name to the plan its brief named in the
// `Planner role for` line; the `## Allowed` fixture lists the plain task agent.
function bindPlanner(name: string, plan: string): string | null {
	mkdirSync(join(root, "docs/plans"), { recursive: true });
	mkdirSync(dirname(cfg.paths.subagents), { recursive: true });
	writeFileSync(cfg.paths.subagents, "## Allowed\n\n- `task`\n");
	return taskLaunch({ context: "# Goal\nRoute the planning.\n", tasks: [{ name, agent: "task", task: `Planner role for ${plan}\n\nDraft the plan for the thing.` }] }, cfg, [], "main");
}

test("delegated: Main writing a NEW plan file is refused", () => {
	writePlannerFile("delegated");
	const d = checkPlanEdit({ path: planPath("20261102_1800_new_thing.md"), before: "", after: PLAN_BODY, agent: "main", agentId: "main" }, cfg);
	expect(d.allow).toBe(false);
	expect(d.reason).toContain(MAIN_REFUSAL);
	// before "" → the adapter deletes the file the call created.
	expect(d.restore?.text).toBeNull();
});

test("delegated: Main rewriting a plan's non-Progress body is refused", () => {
	writePlannerFile("delegated");
	const p = planPath("20261102_1500_existing.md");
	const d = checkPlanEdit({ path: p, before: PLAN_BODY, after: PLAN_BODY.replace("- [ ] P1 do it", "- [ ] P1 do something else entirely"), agent: "main", agentId: "main" }, cfg);
	expect(d.allow).toBe(false);
	expect(d.reason).toContain(MAIN_REFUSAL);
	expect(d.restore?.text).toBe(PLAN_BODY);
});

test("delegated: Main appending a Progress entry stays allowed", () => {
	writePlannerFile("delegated");
	const p = planPath("20261102_1500_existing.md");
	const after = `${PLAN_BODY}- 2026-11-02 18:00 Main: parked the plan for the planner\n  Findings: none\n`;
	const d = checkPlanEdit({ path: p, before: PLAN_BODY, after, agent: "main", agentId: "main" }, cfg);
	expect(d.allow).toBe(true);
});

test("delegated: the planner sub's brief-named NEW plan with its Planner header is allowed", () => {
	writePlannerFile("delegated");
	const plan = planPath("immediate/20261102_1801_planner_work.md");
	const content = "# Planner work\n\nPlanner: PlannerGlm\n\n## Phases\n- [ ] P1 research and draft\n\n## Progress\n";
	// The approved spawn binds the role; the create then passes the pre-tool seam (a new plan file
	// is invisible to the indexed gates) and the plan-edit seam (header + no Main-only lines).
	expect(bindPlanner("PlannerGlm", plan)).toBeNull();
	const pre = checkTool({ tool: "write", input: { path: plan, content }, cwd: root, agent: "sub", agentId: "PlannerGlm", calls: 0, paths: [], command: "" }, cfg);
	expect(pre.allow).toBe(true);
	const d = checkPlanEdit({ path: plan, before: "", after: content, agent: "sub", agentId: "PlannerGlm" }, cfg);
	expect(d.allow).toBe(true);
});

// I-20261102-27: the delegated seam refused the review spawn too, and a review spawn's only write
// is its own verdict line — so no plan could record a PASS and no implementer could ever spawn.
test("delegated: the named review spawn may write its own plan's verdict, anyone else may not", () => {
	writePlannerFile("delegated");
	const plan = planPath("immediate/20261102_1801_planner_work.md");
	writeFileSync(join(cfg.paths.queue_state, "review-spawns.json"), JSON.stringify({ revPunch: { plan, text: "", hash: "x", verdicts: 0, at: nowSec() } }));
	writeFileSync(join(cfg.paths.queue_state, "staffing.json"), JSON.stringify({ [plan]: { names: ["revPunch"], at: 1, roles: { revPunch: "review" } } }));
	const line = "- 2026-11-02 23:40 revPunch: PLAN REVIEW: PASS — redundant: none — inefficient: none — insecure: none\n";
	const pre = checkTool({ tool: "edit", input: { path: plan, old_string: "## Progress\n", new_string: `## Progress\n${line}` }, cwd: root, agent: "sub", agentId: "revPunch", calls: 0, paths: [], command: "" }, cfg);
	expect(pre.allow).toBe(true);
	// The exemption is that one spawn on that one plan: a different reviewer is still refused.
	const other = checkPlanEdit({ path: plan, before: "## Progress\n", after: "# Other\n", agent: "sub", agentId: "revOther" }, cfg);
	expect(other.allow).toBe(false);
	expect(other.reason).toContain("outside your progress entries");
});

// Punch list (plan 20261102_2315): Main keeps two zones of the plan text in delegated mode — a
// Done check command and a phase line's `verify:` command — and a planner header names the agent,
// not the spawn instance.
const PUNCH_BODY = `# Punch
Planner: glm

## Phases
- [ ] P1 the work \`verify: bun test tests/a.test.ts\`

## Done check
\`\`\`bash
git log --grep=x -1
\`\`\`

## Progress
`;

test("delegated: a Done check command and a phase verify command are not the planner's text", () => {
	writePlannerFile("delegated");
	// Identical once masked: these two zones are Main's to correct.
	expect(plannerBody(PUNCH_BODY.replace("git log --grep=x -1", "git log --grep=y -1"))).toBe(plannerBody(PUNCH_BODY));
	expect(plannerBody(PUNCH_BODY.replace("bun test tests/a.test.ts", "bun test tests/b.test.ts"))).toBe(plannerBody(PUNCH_BODY));
	// Main ticks a phase it verified; the tick is not planner text.
	expect(plannerBody(PUNCH_BODY.replace("- [ ] P1", "- [x] P1"))).toBe(plannerBody(PUNCH_BODY));
	const tick = checkPlanEdit({ path: planPath("20261102_1900_punch.md"), before: PUNCH_BODY, after: PUNCH_BODY.replace("- [ ] P1", "- [x] P1"), agent: "main", agentId: "main" }, cfg);
	expect(tick.reason ?? "").not.toContain("planner is delegated");
	// The phase text itself stays the planner's.
	expect(plannerBody(PUNCH_BODY.replace("- [ ] P1 the work", "- [x] P1 other work"))).not.toBe(plannerBody(PUNCH_BODY));
	// Anything else is still the planner's.
	expect(plannerBody(PUNCH_BODY.replace("## Phases", "## Phases\nSome new prose."))).not.toBe(plannerBody(PUNCH_BODY));
	// And the delegated refusal still fires for that prose.
	const prose = checkPlanEdit({ path: planPath("20261102_1900_punch.md"), before: PUNCH_BODY, after: PUNCH_BODY.replace("## Phases", "## Phases\nSome new prose."), agent: "main", agentId: "main" }, cfg);
	expect(prose.allow).toBe(false);
	expect(prose.reason).toContain("planner is delegated");
});

test("delegated: adding or deleting a Main-only line or a Done check line leaves the planner's text unchanged", () => {
	const waits = PUNCH_BODY.replace("Planner: glm\n", "Planner: glm\nWaits on: /x/plan.md\n");
	expect(plannerBody(waits)).toBe(plannerBody(PUNCH_BODY));
	expect(plannerBody(PUNCH_BODY.replace("git log --grep=x -1", "git log --grep=x -1\ngit status"))).toBe(plannerBody(PUNCH_BODY));
});

test("delegated: a spawn may head its plan with its agent, not only its instance id", () => {
	writePlannerFile("delegated");
	const plan = planPath("immediate/20261102_1901_family.md");
	expect(bindPlanner("glm-3", plan)).toBeNull();
	const ok = checkPlanEdit({ path: plan, before: "", after: "# Family\nPlanner: glm\n\n## Progress\n", agent: "sub", agentId: "glm-3" }, cfg);
	expect(ok.allow).toBe(true);
	// A missing or foreign header is stamped, never a reason to throw the planner's edit away.
	const foreign = checkPlanEdit({ path: plan, before: "", after: "# Family\nPlanner: opus-planner\n\n## Progress\n", agent: "sub", agentId: "glm-3" }, cfg);
	expect(foreign.allow).toBe(true);
	expect(foreign.rewrite?.text).toBe("# Family\nPlanner: glm-3\n\n## Progress\n");
	const none = checkPlanEdit({ path: plan, before: "", after: "# Family\nBody.\n\n## Progress\n", agent: "sub", agentId: "glm-3" }, cfg);
	expect(none.allow).toBe(true);
	expect(none.rewrite?.text).toBe("# Family\nPlanner: glm-3\nBody.\n\n## Progress\n");
});

test("delegated: the planner sub writing a DIFFERENT plan path is refused", () => {
	writePlannerFile("delegated");
	const named = planPath("immediate/20261102_1801_planner_work.md");
	const other = planPath("20261102_1802_someone_elses.md");
	expect(bindPlanner("PlannerGlm", named)).toBeNull();
	const pre = checkPlanEdit({ path: other, before: "", after: "# Other\n", agent: "sub", agentId: "PlannerGlm" }, cfg);
	expect(pre.allow).toBe(false);
	expect(pre.reason).toContain("outside your progress entries");
});

test("delegated: the planner sub editing a Main-only line is refused", () => {
	writePlannerFile("delegated");
	const plan = planPath("immediate/20261102_1801_planner_work.md");
	const before = "# Planner work\n\nPlanner: PlannerGlm\n\n## Phases\n- [ ] P1 research\n\n## Progress\nStatus: open\n";
	expect(bindPlanner("PlannerGlm", plan)).toBeNull();
	const d = checkPlanEdit({ path: plan, before, after: before.replace("Status: open", "Status: WAITING on owner: a reply"), agent: "sub", agentId: "PlannerGlm" }, cfg);
	expect(d.allow).toBe(false);
	expect(d.reason).toContain("Main-only lines");
	expect(d.restore?.text).toBe(before);
});

test("delegated: a sub WITHOUT a Planner-role brief writing any new plan file is refused", () => {
	writePlannerFile("delegated");
	const plan = planPath("20261102_1803_smuggled.md");
	const pre = checkPlanEdit({ path: plan, before: "", after: "# Smuggled\n", agent: "sub", agentId: "HelperOne" }, cfg);
	expect(pre.allow).toBe(false);
	expect(pre.reason).toContain("outside your progress entries");
});

test("mode main: a task brief with a Planner-role line is refused at spawn", () => {
	const plan = planPath("immediate/20261102_1804_future_plan.md");
	const why = spawnProblem({ context: "# Goal\nRoute the planning.\n", tasks: [{ name: "PlanThing", agent: "task", task: `Planner role for ${plan}\n\nDraft the plan for the thing.` }] }, cfg);
	expect(why).toContain("planner mode is main");
});

test("delegated: text after the plan path on the Planner-role line never joins the bound path", () => {
	writePlannerFile("delegated");
	const plan = planPath("20261103_1100_binding.md");
	expect(bindPlanner("PlanBound", `${plan}. Read the brief at local://x.md. MR: none open.`)).toBeNull();
	const bound = helperPlan("PlanBound", readStaffingEntries(cfg.paths));
	expect(bound?.role).toBe("planner");
	expect(bound?.plans[0]).toBe(plan);
});

test("delegated: a relative, outside-docs/plans, non-.md or missing-docs/plans path is refused at spawn", () => {
	writePlannerFile("delegated");
	for (const bad of ["docs/plans/x.md", join(root, "elsewhere/x.md"), join(root, "docs/plans/x.txt"), "/nonexistent-root/docs/plans/x.md"]) {
		expect(bindPlanner("PlanBad", bad)).toContain("must be an absolute .md path");
	}
});

test("a bad planner value is refused by config set and the file is untouched", async () => {
	const before = readFileSync(configFile(root), "utf8");
	const set = await capture(() => runConfigKeys(["set", "autonomy.planner", "sideways"], root));
	expect(set.code).toBe(1);
	expect(readFileSync(configFile(root), "utf8")).toBe(before);
	expect(currentPlanner(cfg)).toBe("main");
});

// --- P2 (d): the mode facts are owner-only and baseline-anchored ---

// The config as it now stands on disk, read the way a seam reads it (no QUEUE_* overlay masks a
// dirty line).
function reread(): Config {
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("QUEUE_")));
	env.HOME = root;
	return loadConfig({ home: root, env });
}

function editConfig(text: string): void {
	writeFileSync(configFile(root), text);
}

// The owner's clean stamp: the chat command records the state it wrote.
function ownerStamp(mode: "main" | "delegated" = "delegated"): void {
	expect(chatPlanner(`planner ${mode}`, cfg, "interactive")).toEqual({ applied: true, planner: mode });
}

test("(d1) a hand-edited config value is reverted at the next seam; the mode stays what the baseline says", () => {
	ownerStamp("delegated");
	editConfig(UNLOCKED("delegated"));
	const dirty = reread();
	expect(dirty.autonomy.planner).toBe("delegated");
	const v = verifyPlannerMode(plannerPin(dirty));
	expect(v.reverted).toBe(true);
	expect(v.hint).toContain("planner mode changes need your terminal");
	expect(reread().autonomy.planner).toBe("main");
	// The baseline's state file was never touched, so the mode in force is still delegated.
	expect(currentPlanner(reread())).toBe("delegated");
});

test("(d2) a deleted baseline reverts the mode to main and the config value to the default", () => {
	ownerStamp("delegated");
	editConfig(UNLOCKED("delegated"));
	rmSync(plannerBaselineFile(plannerPin(cfg)), { force: true });
	expect(verifyPlannerMode(plannerPin(reread())).reverted).toBe(true);
	expect(reread().autonomy.planner).toBe("main");
	expect(currentPlanner(reread())).toBe("main");
	expect(existsSync(plannerFile(cfg.paths))).toBe(false);
});

test("(d3) a hand-edited state file is reverted to the baseline bytes", () => {
	ownerStamp("delegated");
	writeFileSync(plannerFile(cfg.paths), "main\n");
	const v = verifyPlannerMode(plannerPin(cfg));
	expect(v.reverted).toBe(true);
	expect(readFileSync(plannerFile(cfg.paths), "utf8")).toBe("delegated\n");
	expect(currentPlanner(cfg)).toBe("delegated");
});

test("(d4) a clean stamp is accepted: the baseline records it and the next seam does not revert", () => {
	ownerStamp("delegated");
	const base = JSON.parse(readFileSync(plannerBaselineFile(plannerPin(cfg)), "utf8")) as { planner: { exists: boolean; bytes: string }; config: { planner: string } };
	expect(base.planner).toEqual({ exists: true, bytes: "delegated\n" });
	expect(base.config.planner).toBe("main");
	expect(verifyPlannerMode(plannerPin(reread())).reverted).toBe(false);
	expect(readFileSync(plannerFile(cfg.paths), "utf8")).toBe("delegated\n");
});

test("(d5) the baseline path is in the built-in protected set", () => {
	expect(protectedPaths(cfg.paths)).toContain(join(dirname(configFile()), "guard-baseline"));
});

test("(d6) a queue-side edit to the baseline is refused by protectedHit", () => {
	const baseline = join(dirname(configFile()), "guard-baseline");
	expect(protectedHit([baseline], cfg.paths)).toBe(baseline);
	expect(protectedHit([join(root, "docs/plans/20261102_1500_thing.md")], cfg.paths)).toBeNull();
});

test("(d7) with no baseline, a planted state file is deleted and the mode stays main", () => {
	writePlannerFile("delegated");
	expect(currentPlanner(cfg)).toBe("delegated");
	const v = verifyPlannerMode(plannerPin(cfg));
	expect(v.reverted).toBe(true);
	expect(existsSync(plannerFile(cfg.paths))).toBe(false);
	expect(currentPlanner(cfg)).toBe("main");
});

test("(d8) with no baseline, a planted config value is restored to main", () => {
	editConfig(UNLOCKED("delegated"));
	const dirty = reread();
	expect(dirty.autonomy.planner).toBe("delegated");
	expect(verifyPlannerMode(plannerPin(dirty)).reverted).toBe(true);
	expect(reread().autonomy.planner).toBe("main");
	expect(currentPlanner(reread())).toBe("main");
});

test("(d9) a non-TTY config set writes but does not stamp: the next seam reverts it with the hint", async () => {
	expect((await capture(() => runConfigKeys(["set", "autonomy.planner", "delegated"], root, false))).code).toBe(0);
	expect(existsSync(plannerBaselineFile(plannerPin(cfg)))).toBe(false);
	expect(reread().autonomy.planner).toBe("delegated");
	const v = verifyPlannerMode(plannerPin(reread()));
	expect(v.reverted).toBe(true);
	expect(v.hint).toContain("planner mode changes need your terminal");
	expect(reread().autonomy.planner).toBe("main");
});

test("(d10) a TTY config set of a mode key stamps and survives the next seam; another key never stamps", async () => {
	expect((await capture(() => runConfigKeys(["set", "autonomy.planner", "delegated"], root, true))).code).toBe(0);
	expect(existsSync(plannerBaselineFile(plannerPin(cfg)))).toBe(true);
	expect(verifyPlannerMode(plannerPin(reread())).reverted).toBe(false);
	expect(reread().autonomy.planner).toBe("delegated");
	rmSync(plannerBaselineFile(plannerPin(cfg)), { force: true });
	expect((await capture(() => runConfigKeys(["set", "workspace.port", "7788"], root, true))).code).toBe(0);
	expect(existsSync(plannerBaselineFile(plannerPin(cfg)))).toBe(false);
});

test("delegated: a bound planner name passes its plan edit; its suffixed spawn name, bound to nothing, is refused", () => {
	writePlannerFile("delegated");
	const plan = planPath("20261211_0144_suffix.md");
	const before = "# Suffix plan\n\nPlanner: gfr\n\n## Phases\n- [ ] P1 research\n\n## Progress\nStatus: open\n";
	const after = before.replace("P1 research", "P1 research and more");
	expect(bindPlanner("gfr", plan)).toBeNull();
	mkdirSync(cfg.paths.queue_state, { recursive: true });
	writeFileSync(join(cfg.paths.queue_state, "staffing.json"), JSON.stringify({ [plan]: { names: ["gfr"], at: 1, roles: { gfr: "planner" } } }));
	expect(checkPlanEdit({ path: plan, before, after, agent: "sub", agentId: "gfr" }, cfg).allow).toBe(true);
	const d = checkPlanEdit({ path: plan, before, after, agent: "sub", agentId: "gfr-7" }, cfg);
	expect(d.allow).toBe(false);
	expect(d.reason).toContain("outside your progress entries");
	expect(d.restore?.text).toBe(before);
});

// P1 (j): the binding is the exact spawn name. `gfr-7` with only `gfr` bound owns nothing here.
test("(j) delegated: a suffixed spawn name bound to nothing is refused at the tool seam (yours: none) and its plan write is restored", () => {
	writePlannerFile("delegated");
	const plan = planPath("20261211_0144_exact.md");
	const before = "# Exact plan\n\nPlanner: gfr\n\n## Phases\n- [ ] P1 research\n\n## Progress\nStatus: open\n";
	const after = before.replace("P1 research", "P1 research and more");
	mkdirSync(cfg.paths.queue_state, { recursive: true });
	writeFileSync(join(cfg.paths.queue_state, "staffing.json"), JSON.stringify({ [plan]: { names: ["gfr"], at: 1, roles: { gfr: "planner" } } }));
	const d = checkPlanEdit({ path: plan, before, after, agent: "sub", agentId: "gfr-7" }, cfg);
	expect(d.allow).toBe(false);
	expect(d.restore?.text).toBe(before);
});

// P2 own-plan write authority: staffing.json alone binds a name to its plan, and a bound name
// writes only its own plan (its Progress; its body only as the planner). planner-spawns.json and
// review-spawns.json are history and never grant or refuse a write.
const OWN_BODY = "# Own plan\n\nPlanner: someoneelse\n\n## Phases\n- [ ] P1 research\n\n## Progress\nStatus: open\n";
type ToolCall = Parameters<typeof checkTool>[0];
const editOf = (plan: string, agentId: string, oldString: string, newString: string): ToolCall => ({
	tool: "edit",
	input: { path: plan, old_string: oldString, new_string: newString },
	cwd: root,
	agent: "sub",
	agentId,
	calls: 0,
	paths: [],
	command: "",
});
function staff(plan: string, roles: Record<string, string>): void {
	mkdirSync(cfg.paths.queue_state, { recursive: true });
	writeFileSync(join(cfg.paths.queue_state, "staffing.json"), JSON.stringify({ [plan]: { names: Object.keys(roles), at: 1, roles } }));
}

test("P2 (a): a staffed reviewer writes its own verdict; a stale planner-spawns.json entry grants nothing", () => {
	writePlannerFile("delegated");
	const plan = planPath("20261211_0200_review_own.md");
	mkdirSync(cfg.paths.queue_state, { recursive: true });
	writeFileSync(join(cfg.paths.queue_state, "planner-spawns.json"), JSON.stringify({ rvw: plan }));
	staff(plan, { rvw: "review" });
	const entry = "- 2026-12-11 01:30 rvw: PLAN REVIEW: FAIL — redundant: none — inefficient: none — insecure: none\n  Findings: none\n";
	const after = OWN_BODY.replace("Status: open\n", `Status: open\n${entry}`);
	expect(checkTool(editOf(plan, "rvw", "Status: open\n", `Status: open\n${entry}`), cfg).allow).toBe(true);
	expect(checkPlanEdit({ path: plan, before: OWN_BODY, after, agent: "sub", agentId: "rvw" }, cfg).allow).toBe(true);
});

test("P2 (b): a staffed implementer writes its own Progress entry with Findings", () => {
	writePlannerFile("delegated");
	const plan = planPath("20261211_0201_impl_own.md");
	staff(plan, { imp: "implementer" });
	const entry = "- 2026-12-11 01:31 imp: built P1.\n  Findings: none\n";
	const after = OWN_BODY.replace("Status: open\n", `Status: open\n${entry}`);
	expect(checkTool(editOf(plan, "imp", "Status: open\n", `Status: open\n${entry}`), cfg).allow).toBe(true);
	expect(checkPlanEdit({ path: plan, before: OWN_BODY, after, agent: "sub", agentId: "imp" }, cfg).allow).toBe(true);
});

test("P2 (c): a staffed implementer changing its plan body is refused and restored", () => {
	writePlannerFile("delegated");
	const plan = planPath("20261211_0202_impl_body.md");
	staff(plan, { imp: "implementer" });
	const after = OWN_BODY.replace("P1 research", "P1 research and more");
	const d = checkPlanEdit({ path: plan, before: OWN_BODY, after, agent: "sub", agentId: "imp" }, cfg);
	expect(d.allow).toBe(false);
	expect(d.restore?.text).toBe(OWN_BODY);
});

test("P2 (d): Main, delegated, may change a verify command in its own plan", () => {
	writePlannerFile("delegated");
	const p = planPath("20261211_0203_verify_cmd.md");
	const before = "# Verify plan\n\n## Phases\n- [ ] P1 the work — verify: `bun test tests/a.test.ts`\n\n## Code read by Main\n- `tests/a.test.ts`\n\n## Progress\nStatus: open\n";
	const after = before.replace("bun test tests/a.test.ts", "bun test --bail tests/a.test.ts");
	const decision = checkPlanEdit({ path: p, before, after, agent: "main", agentId: "main" }, cfg);
	expect(decision.reason).toBe("");
	expect(decision.allow).toBe(true);
});

test("P2 (f): a name bound as planner on one plan and review on another is refused, one role per name", () => {
	writePlannerFile("delegated");
	const planA = planPath("20261211_0204_amb_a.md");
	const planB = planPath("20261211_0204_amb_b.md");
	mkdirSync(cfg.paths.queue_state, { recursive: true });
	writeFileSync(
		join(cfg.paths.queue_state, "staffing.json"),
		JSON.stringify({
			[planA]: { names: ["amb"], at: 1, roles: { amb: "planner" } },
			[planB]: { names: ["amb"], at: 1, roles: { amb: "review" } },
		}),
	);
	const d = checkTool(editOf(planA, "amb", "P1 research", "P1 research and more"), cfg);
	expect(d.allow).toBe(false);
	expect(d.reason).toContain("one role per name");
});

// Accepted-delta workflow (plan 20261213_0104 P2): the documented split, then the survivor edit of
// a combine, through the real write gates. Each write lands or is restored as an adapter would.
const SPLIT_SOURCE = `# Source

## Code read by Main
- \`src/decoder.ts\`

## Phases
- [x] P1 schema — verify: \`bun test tests/schema.test.ts\`
- [ ] P2 decoder and consumers — verify: \`bun test tests/decoder.test.ts tests/consumers.test.ts\`

## Progress
Status: open
- 2026-12-11 01:00 Main: P1 verified
  Findings: none
`;
const SPLIT_CHILD = `# Decoder

## Goal
- decoder split from 20261211_0300_source

## Code read by Main
- \`src/decoder.ts\`

## Phases
- [ ] P1 decoder — verify: \`bun test tests/decoder.test.ts\`

## Progress
`;
const HOLD = "WAITING on owner: ask Main to reconcile revision r1 if interrupted\n";
const onDisk = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "");

function landEdit(path: string, after: string, who = "main"): boolean {
	const d = checkPlanEdit({ path, before: onDisk(path), after, agent: who === "main" ? "main" : "sub", agentId: who }, cfg);
	const landed = d.allow ? (d.rewrite?.text ?? after) : d.restore?.text;
	if (landed === null) rmSync(path, { force: true });
	else writeFileSync(path, landed ?? after);
	return d.allow;
}

for (const mode of ["main", "delegated"] as const) {
	test(`${mode}: an accepted split and combine keep holds Main's, peer paths closed and completed work intact`, () => {
		writePlannerFile(mode);
		const source = planPath("20261211_0300_source.md");
		const child = planPath("20261211_0301_decoder.md");
		mkdirSync(dirname(source), { recursive: true });
		writeFileSync(source, SPLIT_SOURCE);
		const read = join(source.split("/docs/plans/")[0]!, "src/decoder.ts");
		mkdirSync(dirname(read), { recursive: true });
		writeFileSync(read, "export {};\n");
		recordMainReads([read], cfg.paths);
		const srcWriter = mode === "main" ? "main" : "planSource";
		const kidWriter = mode === "main" ? "main" : "planChild";

		expect(landEdit(source, onDisk(source).replace("Status: open\n", `Status: open\n${HOLD}`))).toBe(true);
		if (mode === "delegated") {
			// A held source still gets its planner; the unindexed child gets its own.
			expect(bindPlanner(srcWriter, source)).toBeNull();
			expect(bindPlanner(kidWriter, child)).toBeNull();
			expect(landEdit(child, SPLIT_CHILD)).toBe(false);
			expect(landEdit(child, `${SPLIT_CHILD}Status: open\n`, kidWriter)).toBe(false);
			expect(existsSync(child)).toBe(false);
		}
		expect(landEdit(child, SPLIT_CHILD, kidWriter)).toBe(true);
		expect(landEdit(child, `${onDisk(child)}Status: open\n${HOLD}`)).toBe(true);
		const narrowed = onDisk(source).replace("decoder and consumers", "consumers").replace("tests/decoder.test.ts ", "");
		if (mode === "delegated") {
			const held = onDisk(source);
			expect(landEdit(source, narrowed)).toBe(false);
			expect(landEdit(source, held.replace(HOLD, ""), srcWriter)).toBe(false);
			expect(landEdit(source, narrowed, kidWriter)).toBe(false);
			expect(onDisk(source)).toBe(held);
			const kept = onDisk(child);
			expect(landEdit(child, kept.replace("P1 decoder", "P1 other"), srcWriter)).toBe(false);
			expect(onDisk(child)).toBe(kept);
			const command = `neurastream queue add ${child}`;
			expect(checkTool({ ...editOf(child, srcWriter, "", ""), tool: "bash", input: { command }, command }, cfg).allow).toBe(false);
		}
		expect(landEdit(source, narrowed, srcWriter)).toBe(true);
		// Combine: only the later survivor's writer extends it; the earlier source body stays as is.
		expect(landEdit(child, onDisk(child).replace("tests/decoder.test.ts`", "tests/decoder.test.ts tests/consumers.test.ts`"), kidWriter)).toBe(true);
		for (const p of [child, source]) expect(landEdit(p, `${onDisk(p).replace(HOLD, "")}- 2026-12-11 02:00 Main: released\n  Replan released: r1\n  Findings: none\n`)).toBe(true);

		expect(onDisk(source)).toContain("- [x] P1 schema");
		expect(onDisk(source)).toContain("- 2026-12-11 01:00 Main: P1 verified\n  Findings: none");
		expect(onDisk(source)).not.toContain("tests/decoder.test.ts");
		expect(onDisk(child)).toContain("bun test tests/decoder.test.ts tests/consumers.test.ts");
		for (const p of [child, source]) expect(onDisk(p)).not.toContain("WAITING on owner");
	});
}
