// P1 (plan 20261207_0543, wake-main-on-stuck-helper): the pure core wake rule. A recorded helper
// pane that turns blocked/idle/done or is gone wakes Main once per state change, first sight
// included; every other state is only recorded. The produced text is a `main-guard:` machine wake —
// the trust-boundary proofs at the bottom pin every guard path that must not mistake it for owner
// prose. Every path is a sandbox under a tmp dir; no real home or queue is read.

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helperBusy } from "../src/adapters/index.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { checkInject, readWindow, writeWindow } from "../src/core/guards.ts";
import { isOwnerProse, recordOwnerMessage } from "../src/core/guards/state.ts";
import { ownerMessagesFile } from "../src/core/incidents.ts";
import { ownerLogFile } from "../src/core/owner-log.ts";
import { cancelPendingPath } from "../src/core/queue/lib.ts";
import { recoveryDecision, stuckHelperWakes, type PaneWakeState, type RecoveryEvidence, type SweepPaneEntry } from "../src/core/spawn-panes.ts";
import { ownerText } from "../src/core/rollover.ts";
import type { AgentLifecycleState, AgentRunner, RunnerAgentInfo } from "../src/core/runner.ts";

const TMP = mkdtempSync(join(tmpdir(), "wake-stuck-helpers-"));
const HOME = join(TMP, "home");
const QUEUE = join(TMP, "queue-state");
const STATE = { queue_state: QUEUE };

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

const row = (paneId: string, name: string, state: AgentLifecycleState): RunnerAgentInfo => ({
	name,
	kind: "implementer",
	paneId,
	state,
});
const pane = (name: string): SweepPaneEntry => ({ name, ts: 1 });
const list = (rows: RunnerAgentInfo[]) => async () => rows;

const WAKE_STATES = ["blocked", "idle", "done"] as const;

test("first sight: a pane already blocked, idle or done wakes Main once", async () => {
	await Promise.all(
		WAKE_STATES.map(async (state) => {
			const { wakes, next } = await stuckHelperWakes({ p1: pane("impl") }, {}, list([row("p1", "impl", state)]));
			expect(wakes.length).toBe(1);
			expect(wakes[0]).toMatchObject({ paneId: "p1", name: "impl", state });
			expect(next).toEqual({ p1: state });
		}),
	);
});

test("first sight: a vanished row and a reused paneId (name mismatch) both wake as gone", async () => {
	const vanished = await stuckHelperWakes({ p1: pane("impl") }, {}, list([row("p2", "plan", "working")]));
	expect(vanished.wakes).toHaveLength(1);
	expect(vanished.wakes[0]).toMatchObject({ paneId: "p1", name: "impl", state: "gone" });
	expect(vanished.next).toEqual({ p1: "gone" });
	const mismatched = await stuckHelperWakes({ p1: pane("impl") }, {}, list([row("p1", "someoneelse", "working")]));
	expect(mismatched.wakes).toHaveLength(1);
	expect(mismatched.wakes[0]).toMatchObject({ paneId: "p1", name: "impl", state: "gone" });
	expect(mismatched.next).toEqual({ p1: "gone" });
});

test("a repeated state does not wake again", async () => {
	const prev: Record<string, PaneWakeState> = { p1: "blocked" };
	const { wakes, next } = await stuckHelperWakes({ p1: pane("impl") }, prev, list([row("p1", "impl", "blocked")]));
	expect(wakes).toEqual([]);
	expect(next).toEqual({ p1: "blocked" });
});

test("blocked -> working -> blocked re-fires after the pane moved on", async () => {
	const first = await stuckHelperWakes({ p1: pane("impl") }, { p1: "blocked" }, list([row("p1", "impl", "working")]));
	expect(first.wakes).toEqual([]);
	const second = await stuckHelperWakes({ p1: pane("impl") }, first.next, list([row("p1", "impl", "blocked")]));
	expect(second.wakes.map(w => w.state)).toEqual(["blocked"]);
});

test("working and unknown are recorded but never wake", async () => {
	const quiet = await stuckHelperWakes({ p1: pane("impl") }, {}, list([row("p1", "impl", "working")]));
	expect(quiet.wakes).toEqual([]);
	expect(quiet.next).toEqual({ p1: "working" });
	const unknown = await stuckHelperWakes({ p1: pane("impl") }, {}, list([row("p1", "impl", "unknown")]));
	expect(unknown.wakes).toEqual([]);
	expect(unknown.next).toEqual({ p1: "unknown" });
});

test("an empty list is a no-op: no wakes, the previous states kept (no prune)", async () => {
	const prev: Record<string, PaneWakeState> = { p1: "blocked", p2: "working" };
	const { wakes, next } = await stuckHelperWakes({ p1: pane("impl") }, prev, list([]));
	expect(wakes).toEqual([]);
	expect(next).toBe(prev);
});

test("the text names the helper, the pane and the spawn read pointer under the main-guard prefix", async () => {
	const { wakes } = await stuckHelperWakes({ p9: pane("du1fiximpl5") }, {}, list([row("p9", "du1fiximpl5", "blocked")]));
	expect(wakes[0]?.text).toBe(
		"main-guard: helper du1fiximpl5 (pane p9) is blocked — read it: neurastream spawn read du1fiximpl5",
	);
});

test("next records every observed pane and drops keys no longer recorded", async () => {
	const prev: Record<string, PaneWakeState> = { p1: "working", stale: "blocked" };
	const { next } = await stuckHelperWakes(
		{ p1: pane("impl"), p2: pane("plan") },
		prev,
		list([row("p1", "impl", "done"), row("p2", "plan", "working")]),
	);
	expect(next).toEqual({ p1: "done", p2: "working" });
});

const boom = async (): Promise<never> => {
	throw new Error("runner down");
};

test("a failed list() propagates to the caller", async () => {
	await expect(stuckHelperWakes({ p1: pane("impl") }, {}, boom)).rejects.toThrow("runner down");
});

const EV: RecoveryEvidence = { state: "gone", terminalFailure: true, assignmentOpen: true, assignmentUnchanged: true, ownership: "confirmed", briefIntact: true, worktreeClean: true, expectedRevision: "abc", actualRevision: "abc" };
test("recovery: eligible base case", () => {
	expect(recoveryDecision(EV)).toMatchObject({ eligible: true, disposition: "eligible" });
});
test("recovery: ambiguous completed blocked background suppress", () => {
	expect(recoveryDecision({ ...EV, state: "unknown" }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, state: "working" }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, state: "blocked" }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, terminalFailure: false }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, terminalFailure: null }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, backgroundBusy: true }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, newProgress: true }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, ownerInput: true }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, liveReplacement: true }).eligible).toBe(false);
});
test("recovery: lost claim dirty revision changed suppress", () => {
	expect(recoveryDecision({ ...EV, claimStale: true }).disposition).toBe("suppress");
	expect(recoveryDecision({ ...EV, ownership: "unknown" }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, worktreeClean: false }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, actualRevision: "xyz" }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, assignmentUnchanged: false }).eligible).toBe(false);
	expect(recoveryDecision({ ...EV, briefIntact: false }).eligible).toBe(false);
});
test("recovery: rate limit defers", () => {
	expect(recoveryDecision({ ...EV, rateLimited: true }).disposition).toBe("defer");
	expect(recoveryDecision({ ...EV, resourcePressure: true }).disposition).toBe("defer");
});
test("recovery: eligible verdict appended to wake only via callback", async () => {
	const r = await stuckHelperWakes({ p1: pane("impl") }, {}, list([row("p2", "x", "working")]), undefined, () => recoveryDecision(EV));
	expect(r.wakes[0]?.text).toContain("bounded recovery eligible");
	const plain = await stuckHelperWakes({ p1: pane("impl") }, {}, list([row("p2", "x", "working")]));
	expect(plain.wakes[0]?.text).not.toContain("bounded recovery");
});
// ---- trust boundary: the wake text is a machine continuation, never owner prose ----

/** A clean sandbox config: queue state and HOME under TMP, no live path reachable. */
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
guards:
  ledger_command: "true"
`,
	);
	writeFileSync(join(TMP, "INDEX.md"), "");
	return loadConfig({ home: HOME, env: {} });
}

/** The wake text for a helper whose name alone would trip the cancel-word flag, so a missed
 * continuation branch cannot hide: if flagCancel ran, it would write the pending file. */
async function cancelBait(): Promise<string> {
	const { wakes } = await stuckHelperWakes({ p1: pane("abort") }, {}, list([row("p1", "abort", "blocked")]));
	return wakes[0]?.text ?? "";
}

test("isOwnerProse says the wake is not owner prose, so recordOwnerMessage stores nothing", async () => {
	const text = await cancelBait();
	const cfg = freshSandbox();
	expect(isOwnerProse(text)).toBe(false);
	recordOwnerMessage(text, cfg);
	expect(existsSync(ownerMessagesFile(STATE))).toBe(false);
	expect(existsSync(ownerLogFile(STATE))).toBe(false);
});

test("checkInject keeps the call window and counters and runs no flagCancel on a wake", async () => {
	const text = await cancelBait();
	const cfg = freshSandbox();
	writeWindow({ used: ["edit:src/x.ts"], windowStart: 7, mainCalls: 3 }, cfg.paths);
	const d = checkInject({ inject: text, agent: "main" }, cfg);
	expect(d.allow).toBe(true);
	expect(d.state).toBeUndefined(); // no counter reset — a continuation
	const w = readWindow(cfg.paths);
	expect(w.mainCalls).toBe(3); // the call window kept
	expect(w.used).toEqual(["edit:src/x.ts"]);
	expect(d.inject ?? "").not.toContain("Flagged:"); // no cancel flag on the bait name
	expect(existsSync(cancelPendingPath(cfg.paths))).toBe(false);
});

test("ownerText is undefined for a wake, so the D4 owner-correction path sees no prompt", async () => {
	expect(ownerText(await cancelBait())).toBeUndefined();
});

test("agy helper with running tasks reads working (no wake), then wakes done once idle", async () => {
	const bgPane = readFileSync(join(import.meta.dir, "fixtures/panes/agy-bg-task.txt"), "utf8");
	const idlePane = readFileSync(join(import.meta.dir, "fixtures/panes/agy-idle.txt"), "utf8");
	let paneText = bgPane;
	const fakeRunner = {
		read: async () => paneText,
	} as unknown as AgentRunner;
	const agyRow: RunnerAgentInfo = { name: "agy-coder", kind: "agy", paneId: "p1", state: "done" };
	const first = await stuckHelperWakes({ p1: pane("agy-coder") }, {}, list([agyRow]), helperBusy(fakeRunner));
	expect(first.wakes).toEqual([]);
	expect(first.next).toEqual({ p1: "working" });
	paneText = idlePane;
	const second = await stuckHelperWakes({ p1: pane("agy-coder") }, first.next, list([agyRow]), helperBusy(fakeRunner));
	expect(second.wakes.map((w) => w.state)).toEqual(["done"]);
	expect(second.next).toEqual({ p1: "done" });
});

test("claude helper with running shell reads working (no wake), then wakes done once idle", async () => {
	const bgPane = readFileSync(join(import.meta.dir, "fixtures/panes/claude-bg-task.txt"), "utf8");
	const idlePane = readFileSync(join(import.meta.dir, "fixtures/panes/claude-idle.txt"), "utf8");
	let paneText = bgPane;
	const fakeRunner = {
		read: async () => paneText,
	} as unknown as AgentRunner;
	const claudeRow: RunnerAgentInfo = { name: "claude-coder", kind: "claude", paneId: "p1", state: "done" };
	const first = await stuckHelperWakes({ p1: pane("claude-coder") }, {}, list([claudeRow]), helperBusy(fakeRunner));
	expect(first.wakes).toEqual([]);
	expect(first.next).toEqual({ p1: "working" });
	paneText = idlePane;
	const second = await stuckHelperWakes(
		{ p1: pane("claude-coder") },
		first.next,
		list([claudeRow]),
		helperBusy(fakeRunner),
	);
	expect(second.wakes.map((w) => w.state)).toEqual(["done"]);
	expect(second.next).toEqual({ p1: "done" });
});
