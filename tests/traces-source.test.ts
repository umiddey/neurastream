// Trace reader (src/adapters/omp/traces.ts, plan 20261024_0300 P1): fixtures are synthetic JSONL
// in the documented session shape (one main + one subagent run); the test copies them into a
// sandbox sessions root under real-looking file names so run-id derivation (MAIN <HH-MM-SS> for
// dated depth-1 files, bare stem for depth-2 subagent files) is exercised end to end.

import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ompTraceRuns, ompTraceSource, parseTraceFile } from "../src/adapters/omp/traces.ts";
import { ompRunSource } from "../src/adapters/omp/sessions.ts";
import { loadConfig } from "../src/core/config.ts";
import { collectTraceRuns, createTraceSource } from "../src/adapters/shared.ts";

const REPO = dirname(dirname(import.meta.path));
const FIX = join(REPO, "tests", "fixtures", "traces");
const TMP = mkdtempSync(join(tmpdir(), "ns-traces-"));
const ROOT = join(TMP, "sessions");
// Real layout: sessions/<project>/<main>.jsonl and sessions/<project>/<session-dir>/<sub>.jsonl.
const PROJ = join(ROOT, "fix-project");
const SUBDIR = join(PROJ, "2026-10-24T10-04-00-000Z_fix-parent");

afterAll(() => {
	rmSync(TMP, { recursive: true, force: true });
});

mkdirSync(SUBDIR, { recursive: true });
writeFileSync(
	join(PROJ, "2026-10-24T10-00-00-000Z_fix-main.jsonl"),
	readFileSync(join(FIX, "main-session.jsonl"), "utf8"),
);
writeFileSync(join(SUBDIR, "fix-subagent.jsonl"), readFileSync(join(FIX, "sub-session.jsonl"), "utf8"));

const src = ompTraceSource(ROOT);

test("activity identity: raw ids and physical ordinals join ledger messages and all parts without response/time guesses", () => {
	const file = join(PROJ, "2026-10-24T12-00-00-000Z_identity.jsonl");
	const usage = { totalTokens: 2, input: 1, output: 1, cost: { total: 3 } };
	const message = { role: "assistant", responseId: "same", usage, content: [{ type: "text", text: "x" }, { type: "toolCall", name: "read", arguments: { path: "x" } }, { type: "toolCall", name: "edit", arguments: {} }] };
	writeFileSync(file, [
		JSON.stringify({ type: "message", id: "raw", timestamp: "2026-10-24T12:00:00Z", message }),
		"", "not-json",
		JSON.stringify({ type: "message", timestamp: "2026-10-24T12:00:00Z", message }),
		JSON.stringify({ type: "message", message: { role: "assistant", usage, content: [] } }),
		JSON.stringify({ type: "model_usage", usage }),
		JSON.stringify({ type: "model_usage", messageId: "raw", usage }),
	].join("\n"));
	const events = parseTraceFile(file, "MAIN 12-00-00");
	const run = ompRunSource(ROOT, loadConfig({ home: TMP, env: {} })).listRuns(0).find(r => r.id === "MAIN 12-00-00")!;
	expect(events.slice(0, 3).map(e => e.messageKey)).toEqual(Array(3).fill(run.messages[0]!.messageKey));
	expect(events.slice(3, 6).map(e => e.messageKey)).toEqual(Array(3).fill(run.messages[1]!.messageKey));
	expect(run.messages[0]!.messageKey).toBe(`${file}#id:raw`);
	expect(run.messages[1]!.messageKey).toBe(`${file}#line:4`);
	expect(events[6]!.messageKey).toBe(run.messages[2]!.messageKey);
	expect(events[7]!.messageKey).toBeUndefined();
	expect(events[8]!.messageKey).toBe(run.messages[0]!.messageKey);
	expect(run.messages.filter(m => m.role === "assistant").reduce((sum, m) => sum + (m.cost ?? 0), 0)).toBe(9);
	const duplicate = JSON.stringify({ type: "message", id: "duplicate", message: { role: "assistant", content: [], usage: { totalTokens: 1 } } });
	writeFileSync(file, `${duplicate}\n${duplicate}`);
	expect(parseTraceFile(file, run.id).map(e => e.messageKey)).toEqual([undefined, undefined]);
	expect(parseTraceFile(file, run.id)[0]!.usage!.cost).toBeNull();
	const ambiguous = ompRunSource(ROOT, loadConfig({ home: TMP, env: {} })).listRuns(0).find(r => r.id === run.id)!;
	expect(ambiguous.messages.map(m => m.messageKey)).toEqual([undefined, undefined]);
	rmSync(file);
});


test("main run: events in file order with parsed payloads", () => {
	const ev = src.events("MAIN 10-00-00");
	expect(ev.map((e) => e.kind)).toEqual(["modelChange", "assistantText", "toolCall", "toolResult", "usage"]);
	const mc = ev[0]!;
	expect(mc.model).toBe("test-model");
	expect(mc.provider).toBe("test-provider");
	expect(typeof mc.ts).toBe("number");
	const at = ev[1]!;
	expect(at.text).toBe("running the suite now");
	expect(at.model).toBe("test-model");
	expect(at.usage?.totalTokens).toBe(170);
	expect(at.usage?.cost).toBeCloseTo(0.001);
	const tc = ev[2]!;
	expect(tc.tool).toBe("bash");
	expect(tc.args).toEqual({ command: "bun test" });
	expect(tc.callId).toBe("tc-1");
	const tr = ev[3]!;
	expect(tr.tool).toBe("bash");
	expect(tr.callId).toBe("tc-1");
	expect(tr.isError).toBe(false);
	expect(tr.text).toBe("12 pass, 0 fail");
	const us = ev[4]!;
	expect(us.usage?.totalTokens).toBe(15);
	expect(us.usage?.input).toBe(10);
	expect(us.usage?.cost).toBeCloseTo(0.0001);
});

test("subagent run one level deeper: found by stem, isError flag carried", () => {
	const ev = src.events("fix-subagent");
	expect(ev.map((e) => e.kind)).toEqual(["toolCall", "toolResult", "assistantText"]);
	expect(ev[0]!.tool).toBe("edit");
	expect(ev[0]!.args).toEqual({ path: "src/demo.ts" });
	expect(ev[1]!.isError).toBe(true);
	expect(ev[1]!.text).toBe("edit refused");
	expect(ev[2]!.text).toContain("12 passed");
});

test("unknown run id: empty list, no throw", () => {
	expect(src.events("nope-never")).toEqual([]);
});

test("many ids cost one listing, unknown ids none, and a new source finds a file added later", () => {
	const files = ["a", "b", "c"];
	let listings = 0;
	const source = () => createTraceSource("root", () => {
		listings++;
		return files.map(id => ({ runId: id, file: `${id}.jsonl`, mtimeSec: 1 }));
	}, (file, runId) => [{ kind: "assistantText", ts: 1, runId, text: file }]);
	const first = source();
	expect(listings).toBe(0);
	expect(["a", "b", "c", "a"].map(id => first.events(id)[0]!.text)).toEqual(["a.jsonl", "b.jsonl", "c.jsonl", "a.jsonl"]);
	expect(listings).toBe(1);
	expect([first.events("nope"), first.events("nope"), first.events("other")]).toEqual([[], [], []]);
	expect(listings).toBe(1);
	files.push("later");
	expect(source().events("later")[0]!.text).toBe("later.jsonl");
	expect(listings).toBe(2);
});

test("single-run lookup keeps newest files across depths, first on ties, without sorting", () => {
	const root = join(TMP, "duplicates");
	const project = join(root, "project");
	const sub = join(project, "parent");
	mkdirSync(sub, { recursive: true });
	const first = join(project, "z-run.jsonl");
	const newer = join(sub, "z-run.jsonl");
	const last = join(sub, "a-run.jsonl");
	for (const [file, text] of [[first, "old"], [newer, "new"], [last, "last"]]) {
		writeFileSync(file!, JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n");
		utimesSync(file!, 100, 100);
	}
	utimesSync(newer, 200, 200);
	const sort = spyOn(Array.prototype, "sort");
	const toSorted = spyOn(Array.prototype, "toSorted");
	let runs;
	let events;
	try {
		runs = ompTraceRuns(root);
		events = ompTraceSource(root).events("z-run");
		expect(sort).not.toHaveBeenCalled();
		expect(toSorted).not.toHaveBeenCalled();
	} finally {
		sort.mockRestore();
		toSorted.mockRestore();
	}
	expect(runs!.map(r => r.runId)).toEqual(["z-run", "a-run"]);
	expect(runs![0]!.file).toBe(newer);
	expect(events![0]!.text).toBe("new");
	utimesSync(first, 200, 200);
	expect(ompTraceRuns(root)[0]!.file).toBe(first);
	expect(ompTraceSource(root).events("z-run")[0]!.text).toBe("old");
	expect(collectTraceRuns([first, last], f => f === first ? "z" : "a").map(r => r.runId)).toEqual(["a", "z"]);
});
