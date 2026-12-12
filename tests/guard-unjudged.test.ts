import { execFileSync } from "node:child_process";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postTool, saveCall, writeWindow } from "../src/core/guards.ts";
import type { Config } from "../src/core/config.ts";
import { loadConfig } from "../src/core/config.ts";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

let root: string;
let state: string;
let repo: string;
let cfg: Config;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neurastream-unjudged-"));
	roots.push(root);
	state = join(root, "state");
	const agent = join(root, "agent");
	repo = join(root, "repo");
	mkdirSync(state, { recursive: true });
	mkdirSync(agent, { recursive: true });
	mkdirSync(join(repo, "src"), { recursive: true });
	execFileSync("git", ["init", "-q", repo]);
	writeFileSync(join(repo, "src/code.ts"), "export const a = 1;\n");
	execFileSync("git", ["-C", repo, "add", "-A"]);
	execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init"]);
	writeFileSync(join(agent, "INDEX.md"), "");
	writeFileSync(join(agent, "CANCELLED.md"), "");
	writeFileSync(join(agent, "subagents.md"), "## Allowed\n- `task`\n");
	const configDir = join(root, ".config/neurastream");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(
		join(configDir, "config.yml"),
		`paths:
  home: "${root}"
  agent_dir: "${agent}"
  queue_index: "${join(agent, "INDEX.md")}"
  blockers: "${join(agent, "blockers")}"
  queue_state: "${state}"
  subagents: "${join(agent, "subagents.md")}"
  cancelled: "${join(agent, "CANCELLED.md")}"
  unlock: "${join(agent, ".guard-unlock")}"
  guard_log: "${join(root, "guard.log")}"
  plan_guard_log: "${join(root, "plan-guard.log")}"
  work_roots: ["${repo}"]
guards:
  main_edit_limit: 5
  main_window_min: 15
`,
	);
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("QUEUE_")));
	cfg = loadConfig({ home: root, env: { ...env, HOME: root } });
	writeWindow({ used: [], windowStart: 0, mainCalls: 0 }, cfg.paths);
});

const main = { agent: "main" as const, agentId: "main" };
const input = { command: "touch u/b.txt" };

test("post side: git cannot list the root after the snapshot; the call's new file stays and the refusal names tool.unjudged", () => {
	const u = join(repo, "u");
	mkdirSync(u);
	writeFileSync(join(u, "a.txt"), "a\n");
	saveCall(state, main, "p3c-post", "bash", input, repo, cfg, 0);
	writeFileSync(join(u, "b.txt"), "b\n");
	writeFileSync(join(repo, ".git/index"), "garbage");
	const j = postTool(state, main, "p3c-post", "bash", input, repo, cfg, false);
	expect(j?.reasons.join("\n")).toContain("[rule tool.unjudged]");
	expect(readFileSync(cfg.paths.guard_log, "utf8")).toContain(`BLOCK tool=bash unjudged: ${repo} git failed rule=tool.unjudged`);
	expect(existsSync(join(u, "b.txt"))).toBe(true);
});

test("snapshot side: git cannot list the root at snapshot time; an untracked file that existed before the call is not removed", () => {
	const v = join(repo, "v.txt");
	writeFileSync(v, "v\n");
	const index = join(repo, ".git/index");
	const good = readFileSync(index);
	writeFileSync(index, "garbage");
	saveCall(state, main, "p3c-snap", "bash", input, repo, cfg, 0);
	writeFileSync(index, good);
	const j = postTool(state, main, "p3c-snap", "bash", input, repo, cfg, false);
	expect(j?.reasons.join("\n")).toContain("[rule tool.unjudged]");
	expect(existsSync(v)).toBe(true);
});

test("per change: a refused untracked code edit and a refused tracked edit are both put back through postTool", () => {
	const u = join(repo, "u");
	mkdirSync(u);
	writeFileSync(join(u, "a.ts"), "a\n");
	writeWindow({ used: ["edit:x", "edit:y", "edit:z", "edit:w", "edit:v"], windowStart: Date.now(), mainCalls: 0 }, cfg.paths);
	const tracked = join(repo, "src/code.ts");
	const editInput = { file_path: join(u, "a.ts") };
	saveCall(state, main, "p3c-change", "edit", editInput, repo, cfg, 0);
	writeFileSync(join(u, "a.ts"), "changed\n");
	writeFileSync(tracked, "export const a = 2;\n");
	const j = postTool(state, main, "p3c-change", "edit", editInput, repo, cfg, false);
	expect(j?.reasons.join("\n")).toContain("[rule main.edit-window]");
	expect(readFileSync(tracked, "utf8")).toBe("export const a = 1;\n");
	expect(readFileSync(join(u, "a.ts"), "utf8")).toBe("a\n");
	expect((j?.reasons ?? []).filter((r) => r.includes("could not be put back"))).toEqual([]);
});
