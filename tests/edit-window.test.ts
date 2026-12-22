import { execFileSync } from "node:child_process";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTool, postTool, readWindow, saveCall, writeWindow } from "../src/core/guards.ts";
import type { Config } from "../src/core/config.ts";
import { loadConfig } from "../src/core/config.ts";

const roots: string[] = [];
const originalQueueEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("QUEUE_")));
afterAll(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("QUEUE_")) delete process.env[key];
  Object.assign(process.env, originalQueueEnv);
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

let root: string;
let state: string;
let agent: string;
let repo: string;
let cfg: Config;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "neurastream-edit-window-"));
  roots.push(root);
  state = join(root, "state");
  agent = join(root, "agent");
  repo = join(root, "repo");
  mkdirSync(agent, { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "src/code.ts"), "export const a = 1;\n");
  // A real worktree has a commit: with no commit, a bash-created file in an untracked dir is never seen.
  execFileSync("git", ["-C", repo, "add", "-A"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init"]);
  writeFileSync(join(agent, "INDEX.md"), "");
  const configFile = join(root, ".config/neurastream/config.yml");
  mkdirSync(join(root, ".config/neurastream"), { recursive: true });
  writeFileSync(
    configFile,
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
  writeFileSync(join(agent, "CANCELLED.md"), "");
  writeFileSync(join(agent, "subagents.md"), "## Allowed\n- `task`\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("QUEUE_")));
  Object.assign(env, { HOME: root });
  cfg = loadConfig({ home: root, env });
  writeWindow({ used: [], windowStart: 0, mainCalls: 0 }, cfg.paths);
});

const main = { agent: "main" as const, agentId: "main" };

const mainEvent = (tool: string, input: Record<string, unknown>) => ({
  tool,
  input,
  cwd: repo,
  agent: "main" as const,
  agentId: "main",
  calls: 0,
  paths: [],
  command: String(input?.command ?? ""),
});

/** One Main call as the adapter runs it: save before, change files, judge after. */
function runMainCall(id: string, tool: string, input: Record<string, unknown>, change: () => void, failed = false) {
  saveCall(state, main, id, tool, input, repo, cfg, 0);
  change();
  return postTool(state, main, id, tool, input, repo, cfg, failed);
}

test("(a) a guard-denied call does not count", () => {
  // A shell write to a plan file is refused for Main by checkTool (must use edit or write tool)
  const plans = join(repo, "docs/plans");
  mkdirSync(plans, { recursive: true });
  const plan = join(plans, "20261024_0100_test.md");
  const d = checkTool(mainEvent("bash", { command: `echo 'update' > ${plan}` }), cfg);
  expect(d.allow).toBe(false);
  expect(readWindow(cfg.paths).used.length).toBe(0);
});

test("(b) a failed edit (tool result is an error) does not count", () => {
  const target = join(repo, "src/code.ts");
  const editInput = { path: target, input: `[${target}#1234]\nPUT 1:=1:\n+broken\n` };
  const j = runMainCall("b", "edit", editInput, () => writeFileSync(target, "export const a = 2;\n"), true);
  expect(j).not.toBeNull();
  expect(readWindow(cfg.paths).used.length).toBe(0);
});

test("(c) echo '{\"input\":\"PUT >50:\"}' | bun x counts nothing", () => {
  const cmd = `echo '{"input":"PUT >50:"}' | bun x`;
  const j = runMainCall("c", "bash", { command: cmd }, () => {});
  expect(j).not.toBeNull();
  expect(readWindow(cfg.paths).used.length).toBe(0);
});

test("(d) a real echo x > file and a successful edit still count once each", () => {
  const f1 = join(repo, "src/out1.ts");
  const echoCmd = `echo "export const x = 1;" > ${f1}`;
  const j1 = runMainCall("d1", "bash", { command: echoCmd }, () => writeFileSync(f1, "export const x = 1;\n"));
  expect(j1?.reasons).toEqual([]);
  expect(readWindow(cfg.paths).used.length).toBe(1);

  const f2 = join(repo, "src/code.ts");
  const editInput = { path: f2, input: `[${f2}#1234]\nPUT 1:=1:\n+export const a = 2;\n` };
  const j2 = runMainCall("d2", "edit", editInput, () => writeFileSync(f2, "export const a = 2;\n"));
  expect(j2?.reasons).toEqual([]);
  expect(readWindow(cfg.paths).used.length).toBe(2);
});

test("(e) a change past the window limit is refused with main.edit-window and restored", () => {
  writeWindow({ used: ["edit:/x/0.ts", "edit:/x/1.ts", "edit:/x/2.ts", "edit:/x/3.ts", "edit:/x/4.ts"], windowStart: Date.now(), mainCalls: 0 }, cfg.paths);
  const target = join(repo, "src/code.ts");
  const j = runMainCall("e", "edit", { path: target, input: "" }, () => writeFileSync(target, "export const a = 9;\n"));
  expect(j?.reasons.join("\n")).toContain("[rule main.edit-window]");
  expect(readFileSync(target, "utf8")).toBe("export const a = 1;\n");
  expect(readWindow(cfg.paths).used.length).toBe(5);
});

test("(g) with the window full, a push mixed with other work is refused before the remote changes", () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  // The harness's order: the shell starts only when the guard allows the call.
  const run = (command: string) => {
    const d = checkTool(mainEvent("bash", { command }), cfg);
    if (d.allow) execFileSync("bash", ["-c", command], { cwd: repo, stdio: "ignore" });
    return d;
  };
  const bare = join(root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  git("remote", "add", "origin", bare);
  git("branch", "other");
  git("push", "-qu", "origin", "HEAD", "other");
  // Both branches are one commit ahead and a file is dirty, so every call below would move the remote.
  git("commit", "-q", "--allow-empty", "-m", "ahead");
  git("branch", "-f", "other", "HEAD");
  writeFileSync(join(repo, "src/code.ts"), "export const a = 2;\n");
  const mixed = "git commit -qam y && git push";
  expect(checkTool(mainEvent("bash", { command: mixed }), cfg).allow).toBe(true); // room in the window: today's allowance

  writeWindow({ used: ["1", "2", "3", "4", "5"], windowStart: Date.now(), mainCalls: 0 }, cfg.paths);
  const before = git("ls-remote", "origin");
  for (const command of [
    "echo 'export const a = 3;' > src/code.ts && git commit -qam x && git push",
    mixed,
    "git checkout other && git push",
    "git push &> a.ts",
    "git push 1> a.ts",
    "git push >| a.ts",
    "git push > $(echo a.ts)",
  ]) {
    const d = run(command);
    expect([command, d.allow]).toEqual([command, false]);
    expect(d.reason).toContain("[rule main.push-merge]");
    expect(git("ls-remote", "origin")).toBe(before);
  }
  expect(run("git push").allow).toBe(true);
  expect(git("ls-remote", "origin", `refs/heads/${git("branch", "--show-current")}`)).toStartWith(git("rev-parse", "HEAD"));
  expect(run("git push 2>/dev/null").allow).toBe(true);
});

test("(h) an edit window the owner tuned to tell does not hold a mixed push", () => {
  const tell = { ...cfg, tuning: { ...cfg.tuning, guards: true } };
  writeFileSync(join(state, "rule-levels.json"), JSON.stringify({ rules: { "main.edit-window": { level: "tell", date: "2026-12-22" } } }));
  writeWindow({ used: ["1", "2", "3", "4", "5"], windowStart: Date.now(), mainCalls: 0 }, cfg.paths);
  const event = mainEvent("bash", { command: "git commit -qam y && git push" });
  expect(checkTool(event, cfg).allow).toBe(false);
  expect(checkTool(event, tell).allow).toBe(true);
});

test("(f) a file a call adds to a dir an earlier call left untracked counts toward the window", () => {
  const n = join(repo, "n");
  const j1 = runMainCall("f1", "bash", { command: `echo a > ${n}/a.ts` }, () => {
    mkdirSync(n);
    writeFileSync(join(n, "a.ts"), "a\n");
  });
  expect(j1?.reasons).toEqual([]);
  expect(readWindow(cfg.paths).used.length).toBe(1);

  const j2 = runMainCall("f2", "bash", { command: `echo b > ${n}/b.ts` }, () => writeFileSync(join(n, "b.ts"), "b\n"));
  expect(j2?.reasons).toEqual([]);
  expect(readWindow(cfg.paths).used.length).toBe(2);
});
