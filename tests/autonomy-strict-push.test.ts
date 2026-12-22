// Regression (I-20261025-177 P2, I-20261025-201): in tier strict, Main's `git push` is refused
// until the owner's approve phrase (autonomy.go_phrase, default "go push"). Deliberately
// independent of src/core/autonomy.ts — the tier file is written directly — so this exact file
// also runs against the old code (origin/main 67452db), where no reader exists and the push goes
// through: the recorded fail-before.

import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolEvent } from "../src/core/adapter.ts";
import type { Config } from "../src/core/config.ts";
import { loadConfig } from "../src/core/config.ts";
import { checkTool, writeWindow } from "../src/core/guards.ts";

const roots: string[] = [];
const queueEnvBefore = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
afterAll(() => {
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, queueEnvBefore);
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

let root: string;
let agentDir: string;
let repo: string;
let cfg: Config;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neurastream-strict-push-"));
	roots.push(root);
	agentDir = join(root, "agent");
	repo = join(root, "repo");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(root, "state"), { recursive: true });
	mkdirSync(repo, { recursive: true });
	mkdirSync(join(root, ".config/neurastream"), { recursive: true });
	writeFileSync(
		join(root, ".config/neurastream/config.yml"),
		`paths:
  home: "${root}"
  agent_dir: "${agentDir}"
  queue_index: "${agentDir}/INDEX.md"
  blockers: "${agentDir}/blockers"
  queue_state: "${root}/state"
  subagents: "${agentDir}/subagents.md"
  cancelled: "${agentDir}/CANCELLED.md"
  unlock: "${agentDir}/.guard-unlock"
  guard_log: "${root}/guard.log"
  plan_guard_log: "${root}/plan-guard.log"
  work_roots: ["${repo}"]
guards:
  chat_unlock: true
`,
	);
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("QUEUE_")));
	env.HOME = root;
	cfg = loadConfig({ home: root, env });
	writeFileSync(join(cfg.paths.queue_state, "autonomy-tier"), "strict\n");
});

function mainEvent(tool: string, input: Record<string, unknown>): ToolEvent {
	return { tool, input, cwd: repo, agent: "main", agentId: "main", calls: 0, paths: [], command: String(input?.command ?? "") };
}

test("tier strict refuses Main's git push without the approve phrase", () => {
	const d = checkTool(mainEvent("bash", { command: "git push origin feat/toy" }), cfg);
	expect(d.allow).toBe(false);
	expect(d.reason).toBe('main-guard: tier strict — type "go push" to approve one push/merge [rule main.push-merge]');
});

const goFile = () => join(cfg.paths.queue_state, "autonomy-go");
const bash = (command: string, agent: "main" | "sub" = "main") => checkTool({ ...mainEvent("bash", { command }), agent, agentId: agent === "main" ? "main" : "Impl1" }, cfg);

test("a mixed call is refused and keeps the approval; the push alone spends it once", () => {
	writeFileSync(goFile(), "");
	for (const [command, beside] of [
		["git push origin a && git push origin b", "a second external effect"],
		["git push && npm publish", "a second external effect"],
		["echo x > a.ts && git push", "a local edit ("],
		["git push &> a.ts", "a local edit (a.ts)"],
		["git push 1> a.ts", "a local edit (a.ts)"],
		["git push >| a.ts", "a local edit (a.ts)"],
		["git push > $(echo a.ts)", "an unknown effect (a redirect to a substitution)"],
		["git push > $(echo a.ts) 2> /dev/null", "an unknown effect (a redirect to a substitution)"],
		["bun run build && git push", "an unknown effect (bun run build)"],
		["for b in a b; do git push origin $b; done", "an unknown effect ("],
		["xargs git push < b", "an unknown effect (xargs git push)"],
	] as const) {
		const d = bash(command);
		expect([command, d.allow]).toEqual([command, false]);
		expect(d.reason).toContain(`mixes an external command with ${beside}`);
		expect(d.reason).toEndWith("[rule main.push-merge]");
		expect(existsSync(goFile())).toBe(true);
	}
	expect(bash("cd . && git push 2>&1 | tail -5").allow).toBe(true);
	expect(existsSync(goFile())).toBe(false);
	expect(bash("git push").reason).toContain('type "go push"');
});

test("a helper is held the same way", () => {
	expect(bash("git push", "sub").reason).toContain("[rule main.push-merge]");
	writeFileSync(goFile(), "");
	expect(bash("git commit -qm x && git push", "sub").allow).toBe(false);
	expect(existsSync(goFile())).toBe(true);
	expect(bash("git push", "sub").allow).toBe(true);
	expect(bash("git push", "sub").allow).toBe(false);
});

test("a call another rule refuses keeps the approval", () => {
	writeFileSync(goFile(), "");
	expect(bash(`git push && sort ${join(repo, "docs/plans/20261024_0100_test.md")}`).reason).toContain("[rule tool.shell-plan]");
	expect(existsSync(goFile())).toBe(true);
});

test("a rule tuned to tell does not let an unapproved push through", () => {
	cfg = { ...cfg, tuning: { ...cfg.tuning, guards: true } };
	writeFileSync(join(cfg.paths.queue_state, "rule-levels.json"), JSON.stringify({ rules: { "main.call-budget": { level: "tell", date: "2026-12-22" } } }));
	writeWindow({ used: [], windowStart: 0, mainCalls: cfg.guards.main_max_calls, mainCallsStart: Math.floor(Date.now() / 1000) }, cfg.paths);
	const told = bash("ls");
	expect(told.allow).toBe(true);
	expect(told.reason).toContain("[rule main.call-budget]");
	expect(bash("git push").reason).toContain("[rule main.push-merge]");
});
