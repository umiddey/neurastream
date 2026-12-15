// agent-ledger reads only the sessions inside its window: a session file whose mtime is older than
// `since` is skipped by its mtime, unread. A large old session must not cost the ledger its parse
// time (on the owner's machine: 3721 session files, 12 GB, agent-ledger --hours 12 took 45 s).

import { afterAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import * as pyjson from "../src/core/pyjson.ts";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ompRunSource } from "../src/adapters/omp/sessions.ts";
import { loadConfig } from "../src/core/config.ts";

const TMP = mkdtempSync(join(tmpdir(), "ledger-window-"));
// Inherited QUEUE_* (the caller's live session, or an in-process adapter in an earlier test
// file) beats the sandbox config in loadConfig below; save and delete them before it runs;
// afterAll restores them.
const queueEnvBefore = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("QUEUE_")));
afterAll(() => {
	for (const k of Object.keys(queueEnvBefore)) delete process.env[k];
	Object.assign(process.env, queueEnvBefore);
	rmSync(TMP, { recursive: true, force: true });
});

// A throwaway home, as in tests/rollover-omp.test.ts: the live config must not be read here.
for (const k of Object.keys(queueEnvBefore)) delete process.env[k];
const cfg = loadConfig({ home: join(TMP, "home") });
const SESSIONS = join(TMP, "sessions");
const PROJECT = join(SESSIONS, "-projects");
const TURN = JSON.stringify({
	type: "message",
	timestamp: "2026-10-21T10:00:00",
	message: {
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: "done" }],
		usage: { totalTokens: 10, input: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
	},
});
// Large enough that reading and parsing it costs more than the 1 s budget below on a dev machine.
const LARGE_BYTES = 200 * 1024 * 1024;
const LARGE_BLOCK = Buffer.from(`${TURN}\n`.repeat(1000));

test("listRuns skips a session older than the window without reading it", () => {
	mkdirSync(PROJECT, { recursive: true });
	writeFileSync(join(PROJECT, "recent.jsonl"), `${TURN}\n`);
	const old = join(PROJECT, "old.jsonl");
	const fd = openSync(old, "w");
	for (let written = 0; written < LARGE_BYTES; written += LARGE_BLOCK.length) writeSync(fd, LARGE_BLOCK);
	closeSync(fd);
	const twoDaysAgo = Date.now() / 1000 - 2 * 24 * 3600;
	utimesSync(old, twoDaysAgo, twoDaysAgo);
	const since = Date.now() / 1000 - 12 * 3600;

	const started = performance.now();
	const runs = ompRunSource(SESSIONS, cfg).listRuns(since);
	const elapsedMs = performance.now() - started;

	expect(runs.map(r => r.id)).toEqual(["recent"]);
	expect(elapsedMs).toBeLessThan(1000);
});

const prefix = pyjson.pyDumpsPrefix;

test("prefix preserves Python JSON code units at every escape and nesting boundary", () => {
	for (const value of ['é😀\ud800\udfff\n\t"\\\0', { 'é"': [true, null, new pyjson.PyFloat(-0), { nested: "😀" }] }, Array(3), [1, undefined, false]]) {
		const full = pyjson.pyDumps(value);
		for (let limit = 0; limit <= full.length + 1; limit++) expect(prefix(value, limit)).toBe(full.slice(0, limit));
	}
});

test("discarded N/2N nested tails have fixed traversal work", () => {
	const visits: number[] = [];
	for (const size of [40000, 80000]) {
		let reads = 0;
		const values = new Proxy(Array(size).fill("x"), {
			get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) reads++;
				return Reflect.get(target, key, receiver);
			},
		});
		const value = { head: values, get discarded() { reads++; return "never needed"; } };
		expect(prefix(value, 20000)).toBe(pyjson.pyDumps({ head: Array(5000).fill("x") }).slice(0, 20000));
		visits.push(reads);
	}
	console.log("prefix traversal N/2N", visits);
	expect(visits[0]).toBeLessThanOrEqual(4000);
	expect(visits[1]).toBe(visits[0]);
});

test("Main and sub message prefixes preserve the old Python JSON output", () => {
	const root = join(TMP, "messages");
	mkdirSync(join(root, "-project"), { recursive: true });
	const content = [{ type: "text", text: 'é😀\n"\\'.repeat(5000) }];
	const line = JSON.stringify({ message: { role: "user", content } }) + "\n";
	writeFileSync(join(root, "-project", "2026-12-15-main.jsonl"), line);
	writeFileSync(join(root, "-project", "helper.jsonl"), line);
	const rows = ompRunSource(root, cfg).listRuns(0);
	expect(rows.map(row => row.kind).toSorted()).toEqual(["main", "sub"]);
	for (const row of rows) expect(row.messages[0]?.text).toBe(pyjson.pyDumps(content).slice(0, 20000));
});

// The capped child runs under systemd-run (Linux only).
test.skipIf(process.platform !== "linux")("large first user messages retain bounded prefixes in capped children", () => {
	const root = join(TMP, "allocation");
	mkdirSync(join(root, "-project"), { recursive: true });
	const file = join(root, "-project", "helper.jsonl");
	const measurements: { mib: number; heap: number; rss: number; prefix: boolean }[] = [];
	for (const mib of [1, 4, 8]) {
		writeFileSync(file, JSON.stringify({ message: { role: "user", content: "x".repeat(mib * 1024 * 1024) } }) + "\n");
		const code = `
			import { ompRunSource } from ${JSON.stringify(join(import.meta.dir, "../src/adapters/omp/sessions.ts"))};
			import { loadConfig } from ${JSON.stringify(join(import.meta.dir, "../src/core/config.ts"))};
			const runs = ompRunSource(${JSON.stringify(root)}, loadConfig({home: process.env.HOME})).listRuns(0);
			Bun.gc(true);
			console.log(JSON.stringify({mib:${mib},heap:process.memoryUsage().heapUsed,rss:process.memoryUsage().rss,prefix:runs[0].messages[0].text === '"' + 'x'.repeat(19999)}));
		`;
		const child = spawnSync("systemd-run", ["--user", "--scope", "-p", "MemoryMax=3G", "-p", "MemorySwapMax=0", "timeout", "20", process.execPath, "-e", code], { encoding: "utf8", env: process.env });
		expect(child.status).toBe(0);
		measurements.push(JSON.parse(child.stdout.trim()));
	}
	console.log("prefix allocation", JSON.stringify(measurements));
	expect(measurements.every(row => row.prefix)).toBe(true);
	expect(measurements[2]!.heap - measurements[0]!.heap).toBeLessThan(32 * 1024 * 1024);
}, 60000);

test("sub discovery scans marker-free N/2N files with fixed read buffers", () => {
	const root = join(TMP, "discovery");
	mkdirSync(join(root, "-project"), { recursive: true });
	const file = join(root, "-project", "2026-12-15-main.jsonl");
	for (const size of [128 * 1024, 256 * 1024]) {
		writeFileSync(file, JSON.stringify({ message: { role: "user", content: "x".repeat(size) } }) + "\n");
		const original = fs.readSync;
		let bytes = 0;
		let largest = 0;
		const read = spyOn(fs, "readSync").mockImplementation(((
			fd: number,
			buffer: NodeJS.ArrayBufferView,
			offsetOrOpts?: number | fs.ReadOptions,
			length?: number,
			position?: fs.ReadPosition | null,
		): number => {
			largest = Math.max(largest, buffer.byteLength);
			const count = typeof offsetOrOpts === "number"
				? original(fd, buffer, offsetOrOpts, length!, position ?? null)
				: original(fd, buffer, offsetOrOpts);
			bytes += count;
			return count;
		}) as typeof fs.readSync);
		try {
			expect(ompRunSource(root, cfg).listRuns(0, { subOnly: true })).toEqual([]);
		} finally { read.mockRestore(); }
		console.log("discovery scan", JSON.stringify({ size, bytes, largest }));
		expect(bytes).toBeGreaterThanOrEqual(size);
		expect(largest).toBeLessThanOrEqual(65536);
	}
});
