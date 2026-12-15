// Blocker scope: plan blockers must not leak across worktrees of one repo (the 0.2.0 one-index
// regression). Two open plans A and B live in one main checkout, each naming its own linked
// worktree; B has `deny-path tests/**`. A subagent write of tests/x.spec.js inside A's worktree
// is A's ground and must be allowed; the same write inside B's worktree, in the main checkout
// and in a worktree no plan names stays refused.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { plannerFile } from "../src/core/autonomy";
import { loadConfig, type Config } from "../src/core/config.ts";
import { notifySecretReadHit } from "../src/core/notify.ts";
import { postTool, saveCall } from "../src/core/guards.ts";

const REPO = dirname(dirname(import.meta.path));
// realpath: macOS /tmp is a symlink to /private/tmp, and git reports worktrees by real path.
const HOME = join(realpathSync("/tmp"), "neurastream-home-scope");
const AGENT = join(HOME, ".omp/agent");
const TOY = join(HOME, "projects/toy");
const WT_A = join(HOME, "projects/toy-wt-a");
const WT_B = join(HOME, "projects/toy-wt-b");
const WT_C = join(HOME, "projects/toy-wt-c");
const PLAN_A = join(TOY, "docs/plans/20261019_plan_a.md");
const PLAN_B = join(TOY, "docs/plans/20261019_plan_b.md");
const STATE = join(HOME, ".local/state/queue");
const SUBAGENTS = join(AGENT, "notes/subagents.md");
const UNLOCK = join(AGENT, ".guard-unlock");

interface Decision {
	allow: boolean;
	reason: string;
}

const planText = (goal: string, worktree: string, branch: string, blockers: string) => `# ${goal}

Worktree: ${worktree}
Branch: ${branch}

## Goal
- ${goal}.

## Forbidden
- Never skip tests.

## Blockers
${blockers}

## Phases
- [ ] P1 do the thing — verify: \`test -f src/a.ts\`

## Done check
\`test -f src/a.ts\`

## Progress
Status: open

- Started.
`;

const PLAN_A_TEXT = planText("Plan A ground", WT_A, "feat/a", "- no-push");
const PLAN_B_TEXT = planText("Plan B ground", WT_B, "feat/b", "- deny-path tests/**");

function git(args: string[], cwd: string): void {
	const r = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

function fresh(): void {
	rmSync(HOME, { recursive: true, force: true });
	for (const d of [join(TOY, "docs/plans"), join(TOY, "src"), join(AGENT, "blockers"), join(AGENT, "notes"), join(HOME, ".config/neurastream"), STATE])
		mkdirSync(d, { recursive: true });
	writeFileSync(PLAN_A, PLAN_A_TEXT);
	writeFileSync(PLAN_B, PLAN_B_TEXT);
	writeFileSync(join(AGENT, "INDEX.md"), `${PLAN_A}\n${PLAN_B}\n`);
	writeFileSync(SUBAGENTS, "## Allowed\n\n- `toy-worker`\n");
	writeFileSync(join(AGENT, "CANCELLED.md"), "");
	writeFileSync(join(TOY, "src/a.ts"), "export const a = 1;\n");
	for (const b of ["deny-path", "no-push"]) {
		// the wrapper's relative import must survive the copy: point it at the package
		const text = readFileSync(join(REPO, "blockers", b), "utf8").replace("../src/core/blockers.ts", join(REPO, "src/core/blockers.ts"));
		writeFileSync(join(AGENT, "blockers", b), text);
		chmodSync(join(AGENT, "blockers", b), 0o755);
	}
	writeFileSync(
		join(HOME, ".config/neurastream/config.yml"),
		`paths:
  home: "${HOME}"
  work_roots: ["${HOME}/projects"]
  agent_dir: "${AGENT}"
  queue_index: "${join(AGENT, "INDEX.md")}"
  blockers: "${join(AGENT, "blockers")}"
  queue_state: "${STATE}"
  subagents: "${SUBAGENTS}"
  cancelled: "${join(AGENT, "CANCELLED.md")}"
  unlock: "${UNLOCK}"
  guard_log: "${join(HOME, "main-guard.log")}"
  plan_guard_log: "${join(HOME, "plan-guard.log")}"
`,
	);
	git(["init", "-q"], TOY);
	git(["add", "-A"], TOY);
	git(["-c", "user.email=toy@local", "-c", "user.name=toy", "commit", "-qm", "init"], TOY);
	git(["worktree", "add", "-q", "-b", "feat/a", WT_A], TOY);
	git(["worktree", "add", "-q", "-b", "feat/b", WT_B], TOY);
	git(["worktree", "add", "-q", "-b", "feat/c", WT_C], TOY);
}

// Inherited QUEUE_* would override the sandbox config in the child (env beats config.yml).
function guardCli(event: string, payload: unknown): { code: number; d: Decision } {
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("QUEUE_")) env[k] = v;
	// HOME after the copy: the real HOME must not win over the sandbox home, or the child guard
	// CLI writes its BLOCK lines to the real plan-guard log (INCIDENT I-20261024-26).
	Object.assign(env, {
		HOME,
		QUEUE_AGENT: AGENT,
		QUEUE_INDEX: join(AGENT, "INDEX.md"),
		QUEUE_BLOCKERS: join(AGENT, "blockers"),
		QUEUE_STATE: STATE,
		QUEUE_SUBAGENTS: SUBAGENTS,
		QUEUE_CANCELLED: join(AGENT, "CANCELLED.md"),
		QUEUE_UNLOCK: UNLOCK,
	});
	const r = spawnSync("bun", [join(REPO, "src/cli/main.ts"), "guard", event, "--json"], {
		input: JSON.stringify(payload),
		encoding: "utf8",
		env,
	});
	if (!r.stdout.trim()) throw new Error(`guard ${event} printed nothing: ${r.stderr}`);
	return { code: r.status ?? 1, d: JSON.parse(r.stdout.trim()) as Decision };
}

function toolEvent(tool: string, input: Record<string, unknown>, agent: "main" | "sub", calls = 0) {
	return { tool, input, cwd: TOY, agent, agentId: agent === "main" ? "main" : "w1", calls, paths: [], command: String(input.command ?? "") };
}

afterAll(() => {
	rmSync(HOME, { recursive: true, force: true });
});

test("blocker scope: B's deny-path tests/** does not reach A's worktree; B's worktree, the main checkout and an unnamed worktree stay guarded", () => {
	fresh();
	const edit = (path: string) => guardCli("pre-tool", toolEvent("write", { path, content: "x" }, "sub"));
	// A's own worktree: only A covers it, and A has no tests/** blocker.
	const a = edit(join(WT_A, "tests/x.spec.js"));
	expect([a.code, a.d.reason]).toEqual([0, ""]);
	// B's own worktree: B's deny-path fires.
	const b = edit(join(WT_B, "tests/x.spec.js"));
	expect(b.code).toBe(2);
	expect(b.d.reason).toContain("deny-path tests/**");
	// The main checkout: both plans cover it, B's deny-path fires.
	const main = edit(join(TOY, "tests/x.spec.js"));
	expect(main.code).toBe(2);
	expect(main.d.reason).toContain("deny-path tests/**");
	// A worktree no plan names keeps the safe default: covered by both, B's deny-path fires.
	const unnamed = edit(join(WT_C, "tests/x.spec.js"));
	expect(unnamed.code).toBe(2);
	expect(unnamed.d.reason).toContain("deny-path tests/**");
});

// --- P5g (plan 20261027_0915): the notify-secret check reads real read targets, never prose ---

const SECRET = "/home/x/.config/neurastream/secrets/discord-webhook";
const PLAN_C = join(TOY, "docs/plans/20261101_plan_c.md");

// fresh() plus the notify secret configured and the review plan gate off (the other guard
// sandboxes' shape) plus the queue-check stub the priority gate reads.
function freshNotify(): void {
	fresh();
	const cfgPath = join(HOME, ".config/neurastream/config.yml");
	writeFileSync(
		cfgPath,
		`${readFileSync(cfgPath, "utf8")}
notify:
  discord_webhook_file: "${join(HOME, ".config/neurastream/secrets/discord-webhook")}"
review:
  plan: false
  agents: []
`,
	);
	const queueCheck = join(HOME, ".local/bin/queue-check");
	mkdirSync(dirname(queueCheck), { recursive: true });
	writeFileSync(queueCheck, "#!/bin/sh\necho P77\nexit 0\n");
	chmodSync(queueCheck, 0o755);
}

// Filesystem-free: hitsSecret runs a glob engine over configured paths, never the file system.
test("P5g: a glob refuses only when it actually matches a secret file or its directory", () => {
	fresh();
	const base = loadConfig({ home: HOME });
	const cfg: Config = { ...base, notify: { ...base.notify, discord_webhook_file: SECRET } };
	const hit = (p: string): string | null => notifySecretReadHit([p], cfg);
	// The exact file, its directory and a glob rooted at or inside it stay refused.
	expect(hit(SECRET)).toBe(SECRET);
	expect(hit("/home/x/.config/neurastream/secrets")).toBe("/home/x/.config/neurastream/secrets");
	expect(hit("/home/x/.config/neurastream/secrets/x/**")).toBe("/home/x/.config/neurastream/secrets/x/**");
	// A glob that really names them refuses: a whole-home sweep and a basename glob.
	expect(hit("/home/x/**")).toBe("/home/x/**");
	expect(hit("**/discord-webhook")).toBe("**/discord-webhook");
	// P5g: a home-wide glob hunting an unrelated folder is not a secrets read.
	expect(hit("/home/x/**/cv-editor/**")).toBe(null);
	expect(hit("/home/x/Documents/**/cv*")).toBe(null);
});

test("P5g: task brief prose and plan text are not secret reads; a read of the real secret still is", () => {
	freshNotify();
	writeFileSync(PLAN_C, planText("Plan C ground", "-", "feat/c", "- no-push"));
	writeFileSync(join(AGENT, "INDEX.md"), `${PLAN_A}\n${PLAN_B}\n${PLAN_C}\n`);
	const secret = join(HOME, ".config/neurastream/secrets/discord-webhook");
	const configGlob = `${join(HOME, ".config/neurastream")}/**`;
	// A task brief naming the user config dir with a ** glob is prose, not a read: the spawn goes through.
	const spawn = guardCli(
		"pre-tool",
		toolEvent("task", { tasks: [{ name: "w1", agent: "toy-worker", task: `Work ${PLAN_C} P1 now. The cv-editor folder is somewhere under ${configGlob}.`, context: "" }] }, "main"),
	);
	expect([spawn.code, spawn.d.reason]).toEqual([0, ""]);
	// An edit of a plan line that describes the check is plan text, not a read.
	const edit = guardCli("pre-tool", toolEvent("edit", { path: PLAN_C, old_string: "- Started.", new_string: `- Started. The old check refused any glob over ${configGlob} by prefix alone.` }, "sub"));
	expect([edit.code, edit.d.reason]).toEqual([0, ""]);
	// A read tool call on the real notify file is still refused, main or sub.
	const read = guardCli("pre-tool", toolEvent("read", { path: secret }, "sub"));
	expect(read.code).toBe(2);
	expect(read.d.reason).toContain("is a notify secret path");
});
test.each(["'", '"'])("quoted du1 P6j verify passes the real pre-tool guard (%s)", quote => {
	freshNotify();
	const command = `! git diff 485aa9b3f -U0 -- frontend | grep -qE ${quote}^\\+.*(eslint-disable|@ts-expect-error|@ts-ignore|@ts-nocheck)${quote}`;
	const result = guardCli("pre-tool", toolEvent("bash", { command }, "sub"));
	expect(result).toEqual({ code: 0, d: expect.objectContaining({ allow: true, reason: "" }) });
});

test("quoted real paths and genuine unsafe globs still refuse secret reads", () => {
	freshNotify();
	const secret = join(HOME, ".config/neurastream/secrets/discord-webhook");
	for (const command of [
		`cat "${secret}"`,
		`cat '../../.config/neurastream/secrets/discord-webhook'`,
		`grep -e'anything' '../../.config/neurastream/secrets/discord-webhook'`,
		`grep -f 'patterns.txt' '../../.config/neurastream/secrets/discord-webhook'`,
		`cat '${join(HOME, ".config/neurastream")}/**'`,
		`cat ${HOME}/**`,
	]) {
		const result = guardCli("pre-tool", toolEvent("bash", { command }, "sub"));
		expect(result.code).toBe(2);
		expect(result.d.allow).toBe(false);
		expect(result.d.reason).toContain("is a notify secret path");
	}
});

import { checkTool } from "../src/core/guards.ts";

// --- P5g (plan 20261027_0915): a bare `$` template tag from "bun" starts the owner page too ---

test("P5g: a bare `$` template tag imported from bun (static and dynamic) starts the owner page and is refused", () => {
	const base = loadConfig({ home: HOME });
	const cfg: Config = { ...base, guards: { ...base.guards, shell_tools: ["eval"] } };
	// Static import: `import { $ } from "bun"; $`neurastream workspace``
	expect(checkTool(toolEvent("eval", { code: 'import { $ } from "bun"; $`neurastream workspace`' }, "sub"), cfg).allow).toBe(false);
	// Dynamic import: `const { $ } = await import("bun"); $`neurastream workspace``
	expect(checkTool(toolEvent("eval", { code: "const { $ } = await import(\"bun\"); $`neurastream workspace`" }, "sub"), cfg).allow).toBe(false);
	// The existing Bun.$ case still refuses (no regression).
	expect(checkTool(toolEvent("eval", { code: "await Bun.$`neurastream workspace`.nothrow()" }, "sub"), cfg).allow).toBe(false);
	// Prose stays allowed: a backticked mention with no preceding `$` is not shell text.
	expect(checkTool(toolEvent("eval", { code: 'edit(plan, { old: "x", new: "the card runs `neurastream workspace` to serve the page" })' }, "sub"), cfg).allow).toBe(true);
	expect(checkTool(toolEvent("eval", { code: "const forbidden = `\nneurastream workspace stays the owner's move\n`;" }, "sub"), cfg).allow).toBe(true);
});

// --- Post-judge misattribution (plan 20261215_1355): a call is judged on the changes it could
// have made; a concurrent writer's change on a named entry (an indexed plan of another repo,
// guard code) is rebased onto the caller's stored baseline, never refused and restored as the
// caller's — Main's ticks and Status flips used to be undone by the next sub tool_result.

// PLAN_B as the tests judge it: the "Code read by Main" section the plan-edit gate wants before
// it rules on a Main body edit.
const RICH_B = PLAN_B_TEXT.replace("## Progress", "## Code read by Main\n- `src/a.ts`\n\n## Progress");

test("P2 (20261215_1355): an untargeted sub call never refuses a concurrent writer's indexed-plan change, and the plan keeps it", () => {
	fresh();
	writeFileSync(PLAN_B, RICH_B);
	writeFileSync(join(STATE, "staffing.json"), JSON.stringify({ [PLAN_A]: ["s1"] }));
	const cfg = loadConfig({ home: HOME });
	writeFileSync(plannerFile(cfg.paths), "delegated\n");
	const sub = { agent: "sub" as const, agentId: "s1" };
	const input = { code: "ls src" };
	saveCall(STATE, sub, "s1-eval", "eval", input, WT_A, cfg, 0);
	// A concurrent writer (Main's queue-close) flips PLAN_B's status while the call is in flight.
	const closed = RICH_B.replace("Status: open", "Status: complete");
	writeFileSync(PLAN_B, closed);
	const j = postTool(STATE, sub, "s1-eval", "eval", input, WT_A, cfg, false);
	expect(j?.reasons ?? []).toEqual([]);
	expect(readFileSync(PLAN_B, "utf8")).toBe(closed);
});

test("P2 (20261215_1355): a sub's own targeted plan write is still refused and restored (the sub gate survives)", () => {
	fresh();
	writeFileSync(join(STATE, "staffing.json"), JSON.stringify({ [PLAN_A]: ["s1"] }));
	const cfg = loadConfig({ home: HOME });
	writeFileSync(plannerFile(cfg.paths), "delegated\n");
	const sub = { agent: "sub" as const, agentId: "s1" };
	const input = { path: PLAN_B, content: RICH_B.replace("- [ ] P1 do the thing", "- [x] P1 do the thing") };
	saveCall(STATE, sub, "s1-planb", "write", input, WT_A, cfg, 0);
	writeFileSync(PLAN_B, input.content);
	const j = postTool(STATE, sub, "s1-planb", "write", input, WT_A, cfg, false);
	expect(j?.reasons.join("\n")).toContain("planner is delegated");
	expect(readFileSync(PLAN_B, "utf8")).toBe(PLAN_B_TEXT);
});

test("an omp edit naming the plan only inside its patch text (`[PATH#TAG]` or `@@:open PATH`) is judged as the caller's own write", () => {
	const ticked = RICH_B.replace("- [ ] P1 do the thing", "- [x] P1 do the thing");
	for (const patch of [`[${PLAN_B}#ABCD]\nPUT 5.=5:\n+- [x] P1 do the thing`, `@@:open ${PLAN_B}\n@@:find\n- [ ] P1 do the thing\n@@:replace\n- [x] P1 do the thing`]) {
		fresh();
		writeFileSync(PLAN_B, RICH_B);
		writeFileSync(join(STATE, "staffing.json"), JSON.stringify({ [PLAN_A]: ["s1"] }));
		const cfg = loadConfig({ home: HOME });
		writeFileSync(plannerFile(cfg.paths), "delegated\n");
		const sub = { agent: "sub" as const, agentId: "s1" };
		const input = { input: patch };
		saveCall(STATE, sub, "s1-patch", "edit", input, WT_A, cfg, 0);
		writeFileSync(PLAN_B, ticked);
		const j = postTool(STATE, sub, "s1-patch", "edit", input, WT_A, cfg, false);
		expect(j?.reasons.join("\n")).toContain("planner is delegated");
		expect(readFileSync(PLAN_B, "utf8")).toBe(RICH_B);
	}
});

test("P2 (20261215_1355): a Main call targeting the same plan is still judged by the plan rules", () => {
	fresh();
	writeFileSync(PLAN_B, RICH_B);
	const cfg = loadConfig({ home: HOME });
	const main = { agent: "main" as const, agentId: "main" };
	writeFileSync(plannerFile(cfg.paths), "delegated\n");
	// A body rewrite while the planner is delegated is refused and restored, as before.
	const body = { path: PLAN_B, oldText: "- [ ] P1 do the thing", newText: "- [ ] P1 main hijacked" };
	saveCall(STATE, main, "main-planb-body", "edit", body, TOY, cfg, 0);
	const hijacked = RICH_B.replace("- [ ] P1 do the thing", "- [ ] P1 main hijacked");
	writeFileSync(PLAN_B, hijacked);
	const jBody = postTool(STATE, main, "main-planb-body", "edit", body, TOY, cfg, false);
	expect(jBody?.reasons.join("\n")).toContain("route the ask to the planner agent");
	expect(readFileSync(PLAN_B, "utf8")).toBe(RICH_B);
	// Main's own Progress tick on the same plan stays allowed and keeps its write.
	const tick = { path: PLAN_B, oldText: "## Progress\n", newText: "## Progress\n- 2026-12-15 09:00 Main: tick\n  Findings: none\n" };
	saveCall(STATE, main, "main-planb-tick", "edit", tick, TOY, cfg, 0);
	const ticked = RICH_B.replace("## Progress\n", "## Progress\n- 2026-12-15 09:00 Main: tick\n  Findings: none\n");
	writeFileSync(PLAN_B, ticked);
	const jTick = postTool(STATE, main, "main-planb-tick", "edit", tick, TOY, cfg, false);
	expect(jTick?.reasons ?? []).toEqual([]);
	expect(readFileSync(PLAN_B, "utf8")).toBe(ticked);
});
