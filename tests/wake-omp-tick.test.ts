// P2 (plan 20261207_0543, wake-main-on-stuck-helper): the tick wiring in the omp adapter. The
// in-process deliverer `wakeStuckHelpers` sends Main one `main-guard:` message per recorded-pane
// state change over a per-session in-memory dedupe map, and the tick chains the sweep child in
// `.finally` so the wake's list and sends always finish first. The trust-boundary proofs here pin
// the delivered turn: a wake turn records no owner message, so the answer steer and the D4
// detector never fire from it. Every path is a sandbox under a tmp dir; no real home or queue is
// read. The tick line itself (src/adapters/omp/index.ts) is three pinned lines — review keeps it
// in lockstep with the chained expression mirrored below, since the real handler cannot take a
// fake runner list without a live `herdr`.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSweep, wakeStuckHelpers } from "../src/adapters/omp/auto-close.ts";
import type { ExtensionHost } from "../src/adapters/omp/types.ts";
import type { RunSource, TaskResult } from "../src/core/adapter.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { nowSec } from "../src/core/clock.ts";
import { isOwnerProse, openIncidentList, recordOwnerMessage } from "../src/core/guards/state.ts";
import { mainDetectors } from "../src/core/main-start.ts";
import { ownerAnswerSteer } from "../src/core/notify.ts";
import { ownerText } from "../src/core/rollover.ts";
import type { AgentLifecycleState, RunnerAgentInfo } from "../src/core/runner.ts";
import { recordSweepPane, type PaneWakeState } from "../src/core/spawn-panes.ts";
import { appendRunRow, endRunRow } from "../src/core/oc-run.ts";
import { briefHashOf } from "../src/core/recovery.ts";
import { fileClaimStore } from "../src/core/claims.ts";

const TMP = mkdtempSync(join(tmpdir(), "wake-omp-tick-"));
const HOME = join(TMP, "home");
const QUEUE = join(TMP, "queue-state");

const homeBefore = process.env["HOME"];
const queueEnvBefore = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
process.env["HOME"] = HOME;
for (const k of Object.keys(queueEnvBefore)) delete process.env[k];

afterAll(() => {
	rmSync(TMP, { recursive: true, force: true });
	for (const k of Object.keys(process.env)) if (k.startsWith("QUEUE_")) delete process.env[k];
	Object.assign(process.env, queueEnvBefore);
	if (homeBefore === undefined) delete process.env["HOME"];
	else process.env["HOME"] = homeBefore;
});

const row = (paneId: string, name: string, state: AgentLifecycleState): RunnerAgentInfo => ({ name, kind: "implementer", paneId, state });
const list = (rows: RunnerAgentInfo[]) => async () => rows;
const boom = async (): Promise<never> => {
	throw new Error("runner down");
};

/** A fake ExtensionHost that only collects the user messages the adapter sends. */
function fakePi(sent: string[]): ExtensionHost {
	return {
		on: () => {},
		registerCommand: () => {},
		sendUserMessage: (content) => sent.push(typeof content === "string" ? content : JSON.stringify(content)),
		sendMessage: () => {},
		appendEntry: () => {},
	};
}

/** A clean sandbox config: queue state and HOME under TMP, the answer steer on so its off-case cannot mask the proofs. */
function freshSandbox(): Config {
	rmSync(QUEUE, { recursive: true, force: true });
	mkdirSync(QUEUE, { recursive: true });
	mkdirSync(join(HOME, ".config/neurastream"), { recursive: true });
	writeFileSync(
		join(HOME, ".config/neurastream/config.yml"),
		`paths:
  home: "${HOME}"
  queue_index: "${join(TMP, "INDEX.md")}"
  queue_state: "${QUEUE}"
  guard_log: "${join(TMP, "guard.log")}"
  plan_guard_log: "${join(TMP, "plan-guard.log")}"
notify:
  answer_within_min: 3
guards:
  ledger_command: "true"
`,
	);
	writeFileSync(join(TMP, "INDEX.md"), "");
	return loadConfig({ home: HOME, env: {} });
}

/** One recorded pane in the sandbox's allow-list (the real write path, lock included). */
function record(cfg: Config, paneId: string, name: string): void {
	recordSweepPane(cfg, paneId, name, 1);
}

/** A wake text exactly as the tick delivers it (same core rule, so the wording cannot drift). */
async function wakeText(): Promise<string> {
	const cfg = freshSandbox();
	record(cfg, "p1", "abort");
	const sent: string[] = [];
	await wakeStuckHelpers(fakePi(sent), cfg, list([row("p1", "abort", "blocked")]), new Map());
	return sent[0] ?? "";
}

test("first sight wakes once and the next tick with an unchanged state is silent", async () => {
	const cfg = freshSandbox();
	record(cfg, "p1", "impl");
	const states = new Map<string, PaneWakeState>();
	const sent: string[] = [];
	const pi = fakePi(sent);
	await wakeStuckHelpers(pi, cfg, list([row("p1", "impl", "blocked")]), states);
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain("main-guard: helper impl (pane p1) is blocked");
	await wakeStuckHelpers(pi, cfg, list([row("p1", "impl", "blocked")]), states);
	expect(sent).toHaveLength(1); // dedupe: the unchanged state never re-nags
});

test("a fresh map — a reloaded Main session — re-fires the same stuck pane once", async () => {
	const cfg = freshSandbox();
	record(cfg, "p1", "impl");
	const sent: string[] = [];
	const pi = fakePi(sent);
	await wakeStuckHelpers(pi, cfg, list([row("p1", "impl", "blocked")]), new Map<string, PaneWakeState>());
	await wakeStuckHelpers(pi, cfg, list([row("p1", "impl", "blocked")]), new Map<string, PaneWakeState>()); // reload wiped the map
	expect(sent).toHaveLength(2);
});

test("the map prunes keys for panes no longer recorded", async () => {
	const cfg = freshSandbox();
	record(cfg, "p1", "impl");
	const states = new Map<string, PaneWakeState>([["stale", "blocked"]]);
	await wakeStuckHelpers(fakePi([]), cfg, list([row("p1", "impl", "working")]), states);
	expect([...states.keys()]).toEqual(["p1"]);
});

test("the wake's list resolves and its sends run before the chained sweep starts", () => {
	const cfg = freshSandbox();
	record(cfg, "p1", "impl");
	const stub = join(TMP, "sweep-stub");
	writeFileSync(stub, "#!/bin/sh\necho swept\n");
	chmodSync(stub, 0o755);
	const prevBin = process.env.SPAWN_SWEEP_BIN;
	process.env.SPAWN_SWEEP_BIN = stub;
	const events: string[] = [];
	const gate = Promise.withResolvers<void>();
	const slowList = async () => {
		events.push("list");
		await gate.promise;
		return [row("p1", "impl", "blocked")];
	};
	const pi = fakePi(events);
	try {
		// The tick's exact expression (src/adapters/omp/index.ts): chained, never concurrent.
		const chain = wakeStuckHelpers(pi, cfg, slowList).finally(() => spawnSweep(cfg));
		// Still inside the unresolved list: nothing sent, no sweep child started. A concurrent
		// `wakeStuckHelpers(); spawnSweep();` would have created the sweep log right here.
		expect(events).toEqual(["list"]);
		expect(existsSync(join(QUEUE, "spawn-sweep.log"))).toBe(false);
		gate.resolve();
		return chain.then(() => {
			expect(events[1]).toContain("main-guard: helper impl (pane p1) is blocked");
			expect(events).toHaveLength(2); // only the list and the send ran in-process; the sweep is the child
			expect(existsSync(join(QUEUE, "spawn-sweep.log"))).toBe(true); // .finally started it
		});
	} finally {
		if (prevBin === undefined) delete process.env.SPAWN_SWEEP_BIN;
		else process.env.SPAWN_SWEEP_BIN = prevBin;
	}
});

test("a failed list is swallowed: the tick keeps going and the chained sweep still runs", async () => {
	const cfg = freshSandbox();
	let swept = false;
	await expect(
		wakeStuckHelpers(fakePi([]), cfg, boom).finally(() => {
			swept = true;
		}),
	).resolves.toBeUndefined();
	expect(swept).toBe(true);
});

// ---- trust boundary on the delivered turn: a wake is machine prose, never an owner message ----

test("a wake turn records no owner message, so ownerAnswerSteer sends nothing on the next tool_result", async () => {
	const cfg = freshSandbox();
	const now = nowSec();
	const text = await wakeText();
	expect(isOwnerProse(text)).toBe(false);
	recordOwnerMessage(text, cfg); // what before_agent_start does with the wake prompt
	expect(ownerAnswerSteer(cfg, now)).toBeNull(); // nothing waiting: no steer sent
	// Contrast: a real phone-page owner message (the store ownerAnswerSteer actually reads,
	// <queue_state>/owner-messages/<ts>-<id>/message.json) steers — so the null above is the
	// wake's doing, not an off-by-default config.
	const page = join(QUEUE, "owner-messages", `${now - 600}-contrast`);
	mkdirSync(page, { recursive: true });
	writeFileSync(join(page, "message.json"), `${JSON.stringify({ ts: now - 600, text: "what about the queue?", login: "owner", to: "", images: [] })}\n`);
	expect(ownerAnswerSteer(cfg, now)).not.toBeNull();
});

test("mainDetectors sees no prompt from a wake text, so no D4 owner-correction incident opens", async () => {
	const cfg = freshSandbox();
	const text = await wakeText();
	const prompt = ownerText(text); // what index.ts feeds D4
	expect(prompt).toBeUndefined();
	const seam = {
		runSource: (): RunSource => ({ listRuns: () => [] }) as unknown as RunSource,
		completedResults: (): TaskResult[] => [],
		mainEvents: () => [],
	};
	mainDetectors(cfg, seam, { prompt });
	expect(openIncidentList(cfg)).toEqual([]);
});

test("bounded recovery: a failed helper on a claimed clean tree wakes with the retry pointer", async () => {
	const cfg = freshSandbox();
	const repo = join(TMP, "rec-repo");
	mkdirSync(join(repo, "docs/plans"), { recursive: true });
	const plan = join(repo, "docs/plans/p.md");
	writeFileSync(plan, "# P\n\n## Progress\nStatus: open\n");
	spawnSync("git", ["init", "-q"], { cwd: repo });
	spawnSync("git", ["add", "-A"], { cwd: repo });
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: repo });
	const head = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
	writeFileSync(join(QUEUE, "staffing.json"), JSON.stringify({ [plan]: { names: ["impl"], at: 1 } }));
	fileClaimStore(QUEUE, () => nowSec(), cfg.queue.claim_ttl_min).claim(plan, "main-a");
	const start = appendRunRow(cfg, { agent: "impl", model: "m", plan, cwd: repo, start: 555, profile: "worker", briefHash: briefHashOf("brief"), revision: head, callBudget: 40, timeoutMs: 600000 });
	endRunRow(cfg, "impl", start, { exit: 1, final: false, tail: "boom" });
	recordSweepPane(cfg, "p9", "impl", 1, start);
	const sent: string[] = [];
	await wakeStuckHelpers(fakePi(sent), cfg, list([row("p2", "other", "working")]), new Map());
	expect(sent[0]).toContain("bounded recovery eligible");
	expect(sent[0]).toContain("--recover-root 555");
});
