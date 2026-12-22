// P2 (plan 20261025_1700): live provider state is SHOWN where Main decides. `agent-ledger --cap`
// and main-start print one `providers:` line built from provider-out.jsonl, and the rollover note
// request stops Main from stating rate-limit state from memory — INCIDENT I-20261025-164: Main
// typed "glm out until 18:56" from a Shanghai-time 429 and skipped a free GLM all day.

import { afterAll, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentLedger } from "../src/core/agent-ledger.ts";
import { createOmpAdapter, reset as resetAdapter, type ExtensionHost } from "../src/adapters/omp/index.ts";
import type { RunSource } from "../src/core/adapter.ts";
import { nowSec, strftime } from "../src/core/clock.ts";
import { loadConfig, type Config } from "../src/core/config.ts";
import { mainStartText } from "../src/core/main-start.ts";
import { noteRequest } from "../src/core/rollover.ts";
import { harnessProviderLines, providersLine, quotaLines, recordOut, SPENT_UNTIL } from "../src/core/provider-state.ts";

const TMP = mkdtempSync(join(tmpdir(), "pstate-show-"));
// Inherited QUEUE_* (the caller's live session, or an in-process adapter in an earlier test
// file) beats the sandbox config in loadConfig; save, delete and restore them. No test here may
// touch the live state dir (INCIDENT I-20261027-129).
const queueEnvBefore = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
for (const k of Object.keys(queueEnvBefore)) delete process.env[k];

afterAll(() => {
	resetAdapter();
	for (const k of Object.keys(queueEnvBefore)) delete process.env[k];
	Object.assign(process.env, queueEnvBefore);
	rmSync(TMP, { recursive: true, force: true });
});

const STUBS: Record<string, string> = {
	"machine-guard": "#!/bin/sh\necho MG_STUB_LINE\n",
	"agent-ledger": "#!/bin/sh\nexit 0\n",
	"main-health": "#!/bin/sh\nexit 0\n",
	"queue-check": "#!/bin/sh\nexit 0\n",
};

function sandbox(stubMainStart = false): Config {
	const home = join(TMP, `home-${Math.random().toString(36).slice(2)}`);
	mkdirSync(join(home, ".config/neurastream"), { recursive: true });
	const bindir = join(home, ".local/bin");
	mkdirSync(bindir, { recursive: true });
	const stubs = stubMainStart ? STUBS : { "queue-check": STUBS["queue-check"]! };
	for (const [name, body] of Object.entries(stubs)) {
		writeFileSync(join(bindir, name), body);
		chmodSync(join(bindir, name), 0o755);
	}
	return loadConfig({ home });
}

const emptySource: RunSource = { listRuns: () => [], mainSession: () => null };

// agentLedger writes its report to stdout; capture it (tests/ledger-not-live.test.ts).
function ledger(args: string[], cfg: Config): { code: number; out: string } {
	let out = "";
	const spy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		out += String(chunk);
		return true;
	});
	try {
		const code = agentLedger(args, cfg, emptySource);
		return { code, out };
	} finally {
		spy.mockRestore();
	}
}

test("with a recorded zai out-until in the past, agent-ledger --cap prints 'providers: zai free' (I-20261025-164)", () => {
	const cfg = sandbox();
	recordOut(cfg, "zai", nowSec() - 60, "quota-reset");
	const { out } = ledger(["--cap"], cfg);
	expect(out).toContain("providers: zai free");
});

test("the providers line shows each provider free or out until its local HH:MM, configured order first", () => {
	const cfg = sandbox();
	const until = nowSec() + 3600;
	// openrouter is recorded first; the configured provider order (zai first) still leads the line.
	recordOut(cfg, "openrouter", until + 60, "task-result");
	recordOut(cfg, "zai", until, "quota-reset");
	const { out } = ledger(["--cap"], cfg);
	expect(out).toContain(
		`providers: zai out until ${strftime(until, "%H:%M")} · openrouter out until ${strftime(until + 60, "%H:%M")}`,
	);
});

test("main-start prints the providers line", async () => {
	const cfg = sandbox(true);
	recordOut(cfg, "zai", nowSec() - 60, "quota-reset");
	const text = await mainStartText([], cfg, { inheritStdin: false }, { doctor: () => "doctor: ok\n" });
	expect(text).toContain("providers: zai free");
});

test("the rollover note request points rate-limit state at agent-ledger --cap", () => {
	expect(noteRequest("/s/n.md")).toContain(
		"Do not state which agents or providers are rate-limited or free; that comes from agent-ledger --cap.",
	);
});

test("agent-ledger --cap shows a key-spent provider as out (spent) and --provider refuses slots", async () => {
	const cfg = sandbox();
	const agents = join(cfg.paths.home, ".omp/agent/agents");
	mkdirSync(agents, { recursive: true });
	writeFileSync(join(agents, "deepseek.md"), "---\nname: deepseek\nmodel: openrouter/deepseek-v3\n---\n\nBody.\n");
	writeFileSync(
		join(cfg.paths.home, ".config/neurastream/config.yml"),
		`adapter:\n  name: omp\n  sessions: "${join(cfg.paths.home, ".omp/agent/sessions")}"\n  pins: "${agents}"\n  extensions: "${join(cfg.paths.home, ".omp/agent/extensions")}"\n`,
	);
	const loaded = loadConfig({ home: cfg.paths.home, env: {} });
	mkdirSync(loaded.paths.queue_state, { recursive: true });

	const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
	const host: ExtensionHost = {
		on: (event, cb) => { handlers.set(event, [...(handlers.get(event) ?? []), cb]); },
		registerCommand: () => {},
		sendUserMessage: () => {},
		sendMessage: () => {},
		appendEntry: () => {},
	};
	createOmpAdapter(host, loaded);
	const session = join(TMP, "spent-session.jsonl");
	writeFileSync(session, "");
	const ctx = {
		agent: { kind: "main", id: "main" },
		cwd: TMP,
		sessionManager: { getSessionId: () => "spent-test", getSessionFile: () => session },
	};
	for (const cb of handlers.get("tool_result") ?? []) {
		await cb(
			{
				toolCallId: "t-spent",
				toolName: "task",
				isError: true,
				input: { tasks: [{ name: "w1", agent: "deepseek", task: "x", context: "" }] },
				content: [{ type: "text", text: '403 {"error":{"message":"Key limit exceeded ($2.70 of $2.70 used; does not reset)"}}' }],
			},
			ctx,
		);
	}

	const cap = ledger(["--cap"], loaded);
	expect(cap.out).toContain("providers: openrouter out (spent)");

	const plan = ledger(["--cap", "--provider", "openrouter", "--slots", "1"], loaded);
	expect(plan.code).not.toBe(0);
	expect(plan.out).toContain("planned provider: openrouter, current=0, slots=1, allowed=False");
});

test("quota lines show share, reset, source and age per window and account; no source means unknown; lockouts stay apart", () => {
	const cfg = sandbox();
	cfg.spawn.profiles = { a1: { provider: "zai" }, a2: { provider: "openrouter" }, a3: { provider: "zai" } };
	cfg.ledger.prefer = [];
	const now = nowSec();
	expect(quotaLines(cfg, now)).toEqual(["quota left: unknown for zai, openrouter"]);

	const window = { window: "short", account: "one", scope: "*", remaining: 20, total: 100, unit: "%", resetAt: now + 3600, source: "adapter", observedAt: now - 120 };
	const row = { provider: "zai", unusable: null, blockedUntil: null, partial: [], windows: [window, { ...window, window: "weekly", remaining: 100 }] };
	harnessProviderLines(cfg, [row], now, [{ provider: "zai", windows: [{ ...window, account: "two", remaining: 0 }] }]);
	const lines = quotaLines(cfg, now);
	expect(lines.map(l => l.replace(/resets [\d: -]+ \(/g, "resets T ("))).toEqual([
		"quota left: zai — short 20% scarce, resets T (one, *, adapter, 2m old); weekly 100%, resets T (one, *, adapter, 2m old); short 0% scarce, resets T (two, *, adapter, 2m old)",
		"quota left: unknown for openrouter",
	]);
	expect(ledger(["--cap"], cfg).out).toContain("quota left: zai — short 20% scarce");
	// a reserve counts for the label, not for the shown share
	cfg.quota.scarce_fraction = 0.1;
	expect(quotaLines(cfg, now)[0]).toContain("short 20%, resets");
	cfg.quota.reserves = { "one|short": 15 };
	expect(quotaLines(cfg, now)[0]).toContain("short 20% scarce, resets");
	expect(quotaLines(cfg, now + 1680)[0]).toBe("quota left: zai — short unknown (stale); weekly unknown (stale); short unknown (stale)");

	// quota left never frees a spent or manual block, and no quota never makes one
	expect(providersLine(cfg, now)).toBeNull();
	recordOut(cfg, "zai", SPENT_UNTIL, "manual", now, true);
	harnessProviderLines(cfg, [row], now);
	expect(providersLine(cfg, now)).toBe("providers: zai out (spent)");
});

test("providers line appends quota tightest from the harness snapshot only when advisory is enabled", () => {
	const cfg = sandbox();
	cfg.spawn.profiles = { a1: { provider: "zai" } };
	cfg.ledger.prefer = [];
	const now = nowSec();
	const row = { provider: "zai", unusable: null, blockedUntil: null, partial: [], windows: [{ window: "short", account: "shared", scope: "*", remaining: 20, total: 100, unit: "requests", resetAt: now + 3600, source: "adapter", observedAt: now }] };
	recordOut(cfg, "zai", now - 60, "quota-reset", now);
	harnessProviderLines(cfg, [row], now);
	expect(providersLine(cfg, now)).toBe("providers: zai free");
	cfg.quota.advisory_enabled = true;
	expect(providersLine(cfg, now)).toContain("providers: zai free · quota tightest: zai short headroom 20 requests");
});
