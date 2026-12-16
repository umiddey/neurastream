import { execFileSync } from "node:child_process";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postTool, saveCall, writeWindow } from "../src/core/guards.ts";
import type { Config } from "../src/core/config.ts";
import { loadConfig } from "../src/core/config.ts";
import { PLACEHOLDER } from "../src/core/secret-redact.ts";
import { writeLevels, type RuleLevels } from "../src/core/rule-levels.ts";
import { runRules } from "../src/cli/rules.ts";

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

// P4d: a post-tool refusal follows its rule's owner level. block restores; tell keeps the change and
// notes the reason; off keeps it silently. tuning.guards off means every level is block.
const sub = { agent: "sub" as const, agentId: "SubA" };
// The write-check lint is not under test here; off, it spawns no linter per .ts write.
const quiet = (): Config => ({ ...cfg, write_check: { ...cfg.write_check, enabled: false } });
const on = (): Config => ({ ...quiet(), tuning: { ...cfg.tuning, guards: true } });
const levelOf = (level: "block" | "tell" | "off"): RuleLevels["rules"][string] => ({ level, date: "2026-12-12" });
const PLACEHOLDER_REASON = "plan-guard: this is the read tool's redaction placeholder, not the real value; re-read the file raw or keep the original line [rule sub.rule]";

function placeholderWrite(id: string, use: Config) {
	const file = join(repo, "src/code.ts");
	saveCall(state, sub, id, "write", { path: file }, repo, use, 0);
	writeFileSync(file, `export const a = "${PLACEHOLDER}generic-secret]";\n`);
	return { file, j: postTool(state, sub, id, "write", { path: file }, repo, use, false) };
}

function overEditLimit(id: string, use: Config) {
	const file = join(repo, "src/code.ts");
	writeWindow({ used: ["a", "b", "c", "d", "e"], windowStart: Date.now(), mainCalls: 0 }, cfg.paths);
	saveCall(state, main, id, "write", { path: file }, repo, use, 0);
	writeFileSync(file, "export const a = 2;\n");
	return { file, j: postTool(state, main, id, "write", { path: file }, repo, use, false) };
}

function explainOut(): string[] {
	const lines: string[] = [];
	const orig = console.log;
	console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
	try {
		runRules(["explain", "tool.unjudged"], { home: root });
	} finally {
		console.log = orig;
	}
	return lines;
}

// The post-side git-failure fixture with guard tuning on and tool.unjudged stored at `level`:
// postTool adds the refusal after judgment, bypassing tuned, so both files must stay put.
function unjudgedGitFail(level: "tell" | "off", callId: string) {
	const u = join(repo, "u");
	mkdirSync(u);
	writeFileSync(join(u, "a.txt"), "a\n");
	writeLevels(cfg, { rules: { "tool.unjudged": levelOf(level) } });
	const cfgFile = join(root, ".config/neurastream/config.yml");
	writeFileSync(cfgFile, `${readFileSync(cfgFile, "utf8")}tuning:\n  guards: true\n`);
	saveCall(state, main, callId, "bash", input, repo, on(), 0);
	writeFileSync(join(u, "b.txt"), "b\n");
	writeFileSync(join(repo, ".git/index"), "garbage");
	const j = postTool(state, main, callId, "bash", input, repo, on(), false);
	return { j, a: join(u, "a.txt"), b: join(u, "b.txt") };
}

test("tool.unjudged at tell with tuning on: postTool still refuses, both files stay, explain agrees", () => {
	const { j, a, b } = unjudgedGitFail("tell", "u-tell");
	expect(j?.reasons.join("\n")).toContain("[rule tool.unjudged]");
	expect(readFileSync(a, "utf8")).toBe("a\n");
	expect(readFileSync(b, "utf8")).toBe("b\n");
	expect(explainOut()).toEqual(["tool.unjudged configured=- effective=block cause=tuning does not apply (unconditional refusal)"]);
});

test("tool.unjudged at off with tuning on: postTool still refuses, both files stay, explain agrees", () => {
	const { j, a, b } = unjudgedGitFail("off", "u-off");
	expect(j?.reasons.join("\n")).toContain("[rule tool.unjudged]");
	expect(readFileSync(a, "utf8")).toBe("a\n");
	expect(readFileSync(b, "utf8")).toBe("b\n");
	expect(explainOut()).toEqual(["tool.unjudged configured=- effective=block cause=tuning does not apply (unconditional refusal)"]);
});

test("sub.rule at block (unset): the placeholder write is restored and the refusal carries its rule", () => {
	const { file, j } = placeholderWrite("c-block", on());
	expect(readFileSync(file, "utf8")).toBe("export const a = 1;\n");
	expect(j?.reasons).toEqual([PLACEHOLDER_REASON]);
	expect(readFileSync(join(root, "plan-guard.log"), "utf8")).toContain("rule=sub.rule");
});

test("sub.rule at tell: the placeholder write is kept and its reason is noted, not refused", () => {
	writeLevels(cfg, { rules: { "sub.rule": levelOf("tell") } });
	const { file, j } = placeholderWrite("c-tell", on());
	expect(readFileSync(file, "utf8")).toContain(PLACEHOLDER);
	expect(j?.reasons).toEqual([]);
	expect(j?.notes).toEqual([PLACEHOLDER_REASON]);
});

test("sub.rule at off: the placeholder write is kept silently", () => {
	writeLevels(cfg, { rules: { "sub.rule": levelOf("off") } });
	const { file, j } = placeholderWrite("c-off", on());
	expect(readFileSync(file, "utf8")).toContain(PLACEHOLDER);
	expect(j?.reasons).toEqual([]);
	expect(j?.notes).toEqual([]);
});

test("sub.rule at explicit block: the placeholder write is restored, and the BLOCK line is logged", () => {
	writeLevels(cfg, { rules: { "sub.rule": levelOf("block") } });
	writeFileSync(join(root, "plan-guard.log"), "");
	const { file, j } = placeholderWrite("c-explicit-block", on());
	expect(readFileSync(file, "utf8")).toBe("export const a = 1;\n");
	expect(j?.reasons).toEqual([PLACEHOLDER_REASON]);
	expect(readFileSync(join(root, "plan-guard.log"), "utf8")).toContain("rule=sub.rule");
});

// Changes log after tuned() (unlike tool's pre-tuned BLOCK): at tell the change is kept, noted,
// and no BLOCK line for the rule is written. Logged blocks and effective refusals coincide here.
test("sub.rule at tell: the placeholder write is kept and noted, with no BLOCK line logged", () => {
	writeLevels(cfg, { rules: { "sub.rule": levelOf("tell") } });
	writeFileSync(join(root, "plan-guard.log"), "");
	const { file, j } = placeholderWrite("c-tell-nolog", on());
	expect(readFileSync(file, "utf8")).toContain(PLACEHOLDER);
	expect(j?.notes).toEqual([PLACEHOLDER_REASON]);
	const logged = existsSync(join(root, "plan-guard.log")) ? readFileSync(join(root, "plan-guard.log"), "utf8") : "";
	expect(logged).not.toContain("rule=sub.rule");
});

test("sub.rule with a corrupt levels file: the placeholder write is restored and refused", () => {
	writeFileSync(join(state, "rule-levels.json"), "{ not json");
	const { file, j } = placeholderWrite("c-corrupt", on());
	expect(readFileSync(file, "utf8")).toBe("export const a = 1;\n");
	expect(j?.reasons).toEqual([PLACEHOLDER_REASON]);
});

test("tuning.guards off: a sub.rule at tell still restores the write", () => {
	writeLevels(cfg, { rules: { "sub.rule": levelOf("tell") } });
	const { file, j } = placeholderWrite("c-off-tuning", quiet());
	expect(readFileSync(file, "utf8")).toBe("export const a = 1;\n");
	expect(j?.reasons).toEqual([PLACEHOLDER_REASON]);
});

test("main.edit-window at block: the over-limit edit is restored and the refusal carries its rule", () => {
	const { file, j } = overEditLimit("e-block", on());
	expect(readFileSync(file, "utf8")).toBe("export const a = 1;\n");
	expect(j?.reasons[0]).toContain("main-guard: tier");
	expect(j?.reasons[0]?.endsWith("[rule main.edit-window]")).toBe(true);
});

test("main.edit-window at tell: the over-limit edit is kept and the window reason is noted", () => {
	writeLevels(cfg, { rules: { "main.edit-window": levelOf("tell") } });
	const { file, j } = overEditLimit("e-tell", on());
	expect(readFileSync(file, "utf8")).toBe("export const a = 2;\n");
	expect(j?.reasons).toEqual([]);
	expect(j?.notes[0]).toContain("main-guard: tier");
});

test("main.edit-window at off: the over-limit edit is kept silently", () => {
	writeLevels(cfg, { rules: { "main.edit-window": levelOf("off") } });
	const { file, j } = overEditLimit("e-off", on());
	expect(readFileSync(file, "utf8")).toBe("export const a = 2;\n");
	expect(j?.reasons).toEqual([]);
	expect(j?.notes).toEqual([]);
});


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

test("HEAD readers: the snapshot HEAD commit's object is gone after the call committed; git cannot diff from it, so the root is unjudged and its edits stay", () => {
	const h0 = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"]).toString().trim();
	saveCall(state, main, "p4c-object", "bash", input, repo, cfg, 0);
	writeFileSync(join(repo, "other.txt"), "o\n");
	execFileSync("git", ["-C", repo, "add", "other.txt"]);
	execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "call"]);
	writeFileSync(join(repo, "src/code.ts"), "export const a = 2;\n");
	writeFileSync(join(repo, "u.txt"), "u\n");
	rmSync(join(repo, ".git/objects", h0.slice(0, 2), h0.slice(2)));
	const j = postTool(state, main, "p4c-object", "bash", input, repo, cfg, false);
	expect(j?.reasons.join("\n")).toContain("[rule tool.unjudged]");
	expect(readFileSync(join(repo, "src/code.ts"), "utf8")).toBe("export const a = 2;\n");
	expect(existsSync(join(repo, "u.txt"))).toBe(true);
});

test("plain pull: HEAD moves to a commit the call did not make (old author date); the pulled file is not a change and keeps its content", () => {
	const env = { ...process.env, GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z" };
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { env }).toString().trim();
	writeFileSync(join(repo, "p.txt"), "v1\n");
	git("add", "p.txt");
	git("commit", "-qm", "base");
	const h0 = git("rev-parse", "HEAD");
	writeFileSync(join(repo, "p.txt"), "v2\n");
	git("commit", "-qam", "upstream");
	const h1 = git("rev-parse", "HEAD");
	git("reset", "-q", "--hard", h0);
	saveCall(state, main, "p4c-pull", "bash", input, repo, cfg, 0);
	git("reset", "-q", "--hard", h1);
	const j = postTool(state, main, "p4c-pull", "bash", input, repo, cfg, false);
	expect(j?.reasons ?? []).toEqual([]);
	expect(readFileSync(join(repo, "p.txt"), "utf8")).toBe("v2\n");
});
