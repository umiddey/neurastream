import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run, RunSource } from "../src/core/adapter.ts";
import { agentScore } from "../src/core/agent-score.ts";
import { nowSec } from "../src/core/clock.ts";
import { ConfigError, loadConfig, type Config } from "../src/core/config.ts";
import { appendLabel } from "../src/core/labels.ts";
import { appendRunRow, endRunRow } from "../src/core/oc-run.ts";
import { ompRunSource, SPAWN_NAME_ENTRY } from "../src/adapters/omp/sessions.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function sandbox(): string {
	const dir = mkdtempSync(join(tmpdir(), "ns-agent-score-"));
	dirs.push(dir);
	return dir;
}

function cfgOf(yaml = ""): Config {
	const home = sandbox();
	if (yaml !== "") {
		mkdirSync(join(home, ".config/neurastream"), { recursive: true });
		writeFileSync(join(home, ".config/neurastream/config.yml"), yaml);
	}
	return loadConfig({ home, env: {} });
}

function accept(cfg: Config, agent: string, weight = 4): void {
	mkdirSync(cfg.paths.score_state, { recursive: true });
	writeFileSync(join(cfg.paths.score_state, "events.jsonl"), `${JSON.stringify({
		type: "accept", agent, plan: "plan.md", phase: "P2", weight, ts: nowSec(), model: "worker-model", rework: false,
	})}\n`);
}

function goodThen(cfg: Config, party: "plan" | "implementer" | "both" | "test" | "none", extra: { party: "plan" | "implementer" | "both" | "test" | "none" }[] = []): void {
	const episode = "WorkerA:plan.md:P2";
	appendLabel(cfg.paths.score_state, { ts: 1, episode, label: "good", reason: "accepted", party: "none", evidence: "accept" });
	appendLabel(cfg.paths.score_state, { ts: 2, episode, label: "bad", reason: "flipped", party, evidence: "blame", found_by: "fixsha" });
	extra.forEach((line, i) => {
		appendLabel(cfg.paths.score_state, { ts: 3 + i, episode, label: "bad", reason: "later", party: line.party, evidence: "later", found_by: "fixsha" });
	});
}

function board(cfg: Config, source: RunSource = { listRuns: () => [], mainSession: () => null }): string {
	let out = "";
	const spy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		out += String(chunk);
		return true;
	});
	try {
		expect(agentScore(["board", "--days", "7"], cfg, source)).toBe(0);
		return out;
	} finally {
		spy.mockRestore();
	}
}

function netOf(text: string, model: string): number | null {
	const line = text.split("\n").find(l => l.includes(`| ${model} |`));
	if (!line) return null;
	return Number(line.split("|").map(s => s.trim())[7]);
}

test("an empty ledger leaves accept points unchanged", () => {
	const cfg = cfgOf();
	accept(cfg, "WorkerA");
	const text = board(cfg);
	expect(netOf(text, "worker-model")).toBe(4);
	expect(netOf(text, "MAIN")).toBeNull();
});

test("a good label that never flipped does not lose accept points", () => {
	const cfg = cfgOf();
	accept(cfg, "WorkerA");
	appendLabel(cfg.paths.score_state, { ts: 1, episode: "WorkerA:plan.md:P2", label: "good", reason: "accepted", party: "none", evidence: "accept" });
	expect(netOf(board(cfg), "worker-model")).toBe(4);
});

test("a bad label with no earlier good is not a flip", () => {
	const cfg = cfgOf();
	accept(cfg, "WorkerA");
	appendLabel(cfg.paths.score_state, { ts: 1, episode: "WorkerA:plan.md:P2", label: "bad", reason: "rework", party: "implementer", evidence: "rework" });
	expect(netOf(board(cfg), "worker-model")).toBe(4);
});

test("flip_weight 1 loses all accept points and 0.5 halves the loss", () => {
	const full = cfgOf();
	accept(full, "WorkerA");
	goodThen(full, "implementer");
	expect(netOf(board(full), "worker-model")).toBe(0);
	expect(netOf(board(full), "MAIN")).toBeNull();

	const half = cfgOf("labels:\n  flip_weight: 0.5\n");
	accept(half, "WorkerA");
	goodThen(half, "implementer");
	expect(netOf(board(half), "worker-model")).toBe(2);
});

test("a plan-party flip counts against MAIN and the episode still loses its points", () => {
	const cfg = cfgOf();
	accept(cfg, "WorkerA");
	goodThen(cfg, "plan", [{ party: "test" }]);
	const text = board(cfg);
	expect(netOf(text, "worker-model")).toBe(0);
	expect(netOf(text, "MAIN")).toBe(-4);
});

test("both counts against MAIN; an assign to implementer does not", () => {
	const both = cfgOf();
	accept(both, "WorkerA");
	goodThen(both, "both");
	expect(netOf(board(both), "MAIN")).toBe(-4);

	const assigned = cfgOf();
	accept(assigned, "WorkerA");
	goodThen(assigned, "plan", [{ party: "test" }, { party: "implementer" }]);
	const text = board(assigned);
	expect(netOf(text, "worker-model")).toBe(0);
	expect(netOf(text, "MAIN")).toBeNull();
});

test("labels.flip_weight must be >= 0 and <= 1 and defaults to 1", () => {
	expect(cfgOf().labels.flip_weight).toBe(1);
	expect(() => cfgOf("labels:\n  flip_weight: 1.5\n")).toThrow(/labels\.flip_weight must be >= 0 and <= 1/);
	expect(() => cfgOf("labels:\n  flip_weight: -0.1\n")).toThrow(ConfigError);
});

function sub(id: string, model: string): Run {
	const ts = nowSec();
	return {
		id, kind: "sub", model, calls: 1, tokens: 1, cacheRead: 0, cost: 1, inputTokens: 1, prefillTokens: 1,
		status: "done", statusDetail: "done", startedAt: ts - 100, lastWriteAt: ts - 50, endedAt: ts - 50, messages: [],
		scoreModel: model, scoreCost: 1, scoreHours: 1, scoreRunning: false, scoreSurvived: true, scoreEnd: "done",
	};
}

test("gate sees the lost points: a flipped worker ranks below an unflipped one", () => {
	const cfg = cfgOf();
	mkdirSync(cfg.paths.score_state, { recursive: true });
	const ts = nowSec();
	writeFileSync(join(cfg.paths.score_state, "events.jsonl"), [
		{ type: "accept", agent: "WorkerA", plan: "plan.md", phase: "P2", weight: 4, ts, rework: false },
		{ type: "accept", agent: "WorkerB", plan: "plan.md", phase: "P2", weight: 4, ts, rework: false },
	].map(e => JSON.stringify(e)).join("\n") + "\n");
	appendLabel(cfg.paths.score_state, { ts: 1, episode: "WorkerA:plan.md:P2", label: "good", reason: "accepted", party: "none", evidence: "accept" });
	appendLabel(cfg.paths.score_state, { ts: 2, episode: "WorkerA:plan.md:P2", label: "bad", reason: "flipped", party: "implementer", evidence: "blame", found_by: "fixsha" });
	const source: RunSource = { listRuns: () => [sub("WorkerA", "model-a"), sub("WorkerB", "model-b")], mainSession: () => null };
	let out = "";
	const spy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		out += String(chunk);
		return true;
	});
	try {
		expect(agentScore(["gate", "WorkerA"], cfg, source)).toBe(0);
	} finally {
		spy.mockRestore();
	}
	expect(out).toContain("WARN gate:");
	expect(out).toContain("model-b");
});

const namedAt = (i: number): string => `2026-12-05T10:00:0${i}.000Z`;
const NAMED_USAGE = { totalTokens: 10, input: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } };
function namedAssistant(stopReason: string, i: number): string {
	return JSON.stringify({ type: "message", timestamp: namedAt(i), message: { role: "assistant", provider: "prov", model: "m1", stopReason, content: [{ type: "text", text: "done; report follows." }], usage: { ...NAMED_USAGE } } });
}

test("a herdr-spawned helper named by its session marker scores by its spawn name (I-20261205-8)", () => {
	const cfg = cfgOf();
	const root = join(sandbox(), "sessions");
	const project = join(root, "-Work-named.wt");
	mkdirSync(project, { recursive: true });
	// A herdr spawn is a top-level omp process: its session file is dated, so without the
	// marker build() calls it `MAIN 10-00-00`, kind main, and every agent-score command
	// refuses the spawn --name.
	const lines = [
		JSON.stringify({ type: "custom", customType: SPAWN_NAME_ENTRY, data: { id: "nshelper" }, timestamp: namedAt(0) }),
		JSON.stringify({ type: "message", timestamp: namedAt(1), message: { role: "user", content: [{ type: "text", text: "plan /tmp/named.md" }] } }),
		namedAssistant("toolUse", 2),
		namedAssistant("stop", 3),
	];
	writeFileSync(join(project, "2026-12-05T10-00-00-000Z_11111111-2222-4333-8444-555555555555.jsonl"), `${lines.join("\n")}\n`);
	const source = ompRunSource(root, cfg);
	expect(agentScore(["penalty", "nshelper", "--kind", "rule-break", "--note", "n"], cfg, source)).toBe(0);
	const evs = readFileSync(join(cfg.paths.score_state, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
	expect(evs.some((e) => e.type === "penalty" && e.agent === "nshelper" && e.model === "prov/m1")).toBe(true);
	const text = board(cfg, source);
	const row = text.split("\n").find((l) => l.includes("| prov/m1 |"));
	expect(row).toBeDefined();
	expect(row!).toContain("| 1 (0) |");
	expect(row!).toContain("| 0.02 |");
});

function ocRows(cfg: Config): Record<string, unknown>[] {
	return readFileSync(join(cfg.paths.score_state, "oc-runs.jsonl"), "utf8")
		.split("\n")
		.filter(l => l.trim())
		.map(l => JSON.parse(l) as Record<string, unknown>);
}

test("an oc row never overwrites the agent's named sub run on the board", () => {
	const cfg = cfgOf();
	accept(cfg, "WorkerA");
	appendRunRow(cfg, { agent: "WorkerA", model: "oc/model", plan: "plan.md", cwd: "/tmp" });
	const source: RunSource = { listRuns: () => [sub("WorkerA", "model-a")], mainSession: () => null };
	const text = board(cfg, source);
	const row = text.split("\n").find((l) => l.includes("| model-a |"));
	expect(row).toBeDefined();
	expect(row!).toContain("| 1.00 |"); // the sub run's cost survives
	expect(text.split("\n").some((l) => l.includes("| oc/model |"))).toBe(false);
});

test("endRunRow twice keeps the first end and leaves other rows untouched", () => {
	const cfg = cfgOf();
	const start = appendRunRow(cfg, { agent: "dup", model: "m", plan: "", cwd: "/tmp" });
	appendRunRow(cfg, { agent: "other", model: "m", plan: "", cwd: "/tmp" });
	endRunRow(cfg, "dup", start, { exit: 0, final: true, tail: "first" });
	endRunRow(cfg, "dup", start, { exit: 1, final: false, tail: "second" });
	const rows = ocRows(cfg);
	expect(rows).toHaveLength(2);
	expect(rows[0]).toMatchObject({ agent: "dup", model: "m", exit: 0, final: true, tail: "first" });
	expect(typeof rows[0]!.end).toBe("number");
	expect(rows[1]).toMatchObject({ agent: "other", model: "m" });
	expect(rows[1]!.end).toBeUndefined();
});
