// Reuse map core (plan 20261122_1828_reuse_map P1): the parsers on every query exit, the line
// helpers, and freshGraph's rebuild rules against a fake seam in a sandbox git repo.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { lock } from "../src/core/file-lock.ts";
import { gitOut } from "../src/core/labels.ts";

test("git stdout keeps whitespace and failures return null", () => {
	const repo = sandboxRepo();
	expect(gitOut(repo, ["rev-parse", "--show-prefix"])).toBe("\n");
	expect(gitOut(repo, ["rev-parse", "--verify", "refs/heads/missing"])).toBeNull();
});
import {
	GRAPHIFY_VERSION,
	citedQuotes,
	freshGraph,
	isMapOrNoneLine,
	mapLine,
	noneLine,
	parseMapLine,
	parseNoneLine,
	searchTerms,
	citeRoots,
	readConfined,
	type GraphifyResult,
	type ReuseGraph,
	type TermResult,
} from "../src/core/reuse-map.ts";

const FIXTURES = join(import.meta.dir, "fixtures/graphify");

function fixture(name: string): string {
	return readFileSync(join(FIXTURES, name), "utf8");
}

const roots: string[] = [];
afterAll(() => {
	for (const repo of roots) rmSync(repo, { recursive: true, force: true });
});

function git(args: string[], cwd: string): void {
	const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

/** A throwaway git repo with two code files and a README (the .md the stamp must ignore). */
function sandboxRepo(): string {
	const repo = mkdtempSync(join(tmpdir(), "neurastream-reuse-map-"));
	roots.push(repo);
	mkdirSync(join(repo, "src"), { recursive: true });
	writeFileSync(join(repo, "src/a.ts"), "export const a = 1;\n");
	writeFileSync(join(repo, "src/b.ts"), "export const b = 2;\n");
	writeFileSync(join(repo, "README.md"), "# t\n");
	git(["init", "-q"], repo);
	git(["add", "src/a.ts", "src/b.ts", "README.md"], repo);
	git(["commit", "-qm", "init"], repo);
	return repo;
}

/** A fake seam: build writes a readable graph.json (or fails with buildStatus) and counts calls. */
function fakeGraphify(opts: { buildStatus?: number | null } = {}): { graph: ReuseGraph; builds: () => number } {
	let builds = 0;
	const build = (repo: string): GraphifyResult => {
		builds++;
		if (opts.buildStatus !== undefined) return { status: opts.buildStatus, stdout: "", stderr: "boom\n" };
		mkdirSync(join(repo, "graphify-out"), { recursive: true });
		writeFileSync(join(repo, "graphify-out/graph.json"), JSON.stringify({ nodes: [{ id: "src_a_a" }] }));
		return { status: 0, stdout: "wrote graph.json", stderr: "" };
	};
	return {
		builds: () => builds,
		graph: {
			version: () => ({ status: 0, stdout: `graphify ${GRAPHIFY_VERSION}`, stderr: "" }),
			build,
			query: () => ({ status: 0, stdout: "", stderr: "" }),
		},
	};
}

describe("searchTerms parsers", () => {
	test("exit 0 is a hit with the src= files, exit 3 a hit with the candidate files, exit 4 none", () => {
		const repo = sandboxRepo();
		const outs: Record<string, GraphifyResult> = {
			loader: { status: 0, stdout: fixture("query-exit-0.stdout"), stderr: fixture("query-exit-0.stderr") },
			unique_loader: { status: 3, stdout: fixture("query-exit-3.stdout"), stderr: fixture("query-exit-3.stderr") },
			zzz_nothing: { status: 4, stdout: fixture("query-exit-4.stdout"), stderr: fixture("query-exit-4.stderr") },
		};
		const graph: ReuseGraph = { ...fakeGraphify().graph, query: (_repo, term) => outs[term]! };
		const res = searchTerms(graph, repo, ["loader", "unique_loader", "zzz_nothing"], new Map());
		expect(res[0]).toEqual({ status: "hit", files: ["src/a.py", "src/b.py"] });
		expect(res[1]).toEqual({ status: "hit", files: ["src/a.py", "src/c.py"] });
		expect(res[2]).toEqual({ status: "none", files: [] });
	});

	test("an unexpected exit and a timeout are problems naming the term, never silent passes", () => {
		const repo = sandboxRepo();
		const graph: ReuseGraph = {
			...fakeGraphify().graph,
			query: (_repo, term) =>
				term === "boom"
					? { status: 1, stdout: "", stderr: "graph.json: no such file\n" }
					: { status: null, stdout: "", stderr: "" },
		};
		const res = searchTerms(graph, repo, ["boom", "slow"], new Map());
		expect(res[0]?.problem).toMatch(/graphify query "boom" exited 1: graph\.json: no such file/);
		expect(res[1]?.problem).toMatch(/graphify query "slow" timed out/);
		expect(res[0]?.status).toBe("none");
	});

	test("results are memoised by (repo, graph mtime, term): one query spawn across calls", () => {
		const repo = sandboxRepo();
		let queries = 0;
		const graph: ReuseGraph = {
			...fakeGraphify().graph,
			query: () => {
				queries++;
				return { status: 0, stdout: "NODE x() [src=src/a.py loc=L1]", stderr: "" };
			},
		};
		const memo = new Map<string, TermResult>();
		searchTerms(graph, repo, ["t1"], memo);
		searchTerms(graph, repo, ["t1", "t1"], memo);
		expect(queries).toBe(1);
		searchTerms(graph, repo, ["t1"], new Map());
		expect(queries).toBe(2);
	});
});

describe("line helpers", () => {
	test("mapLine round-trips through parseMapLine with cite = min(min_cited, files)", () => {
		expect(parseMapLine(mapLine(["t1", "t2"], ["a.ts", "b.ts"], 2))).toEqual({ terms: ["t1", "t2"], files: ["a.ts", "b.ts"], cite: 2 });
		expect(parseMapLine(mapLine(["t1"], ["a.ts", "b.ts", "c.ts"], 2))?.cite).toBe(2);
		expect(parseMapLine(mapLine(["t1"], ["a.ts"], 2))?.cite).toBe(1);
		expect(parseMapLine("- new: gate — checked: src/a.ts:1 \"x\"")).toBeNull();
	});

	test("noneLine round-trips through parseNoneLine", () => {
		expect(parseNoneLine(noneLine(["t1", "t2", "t3"]))).toEqual({ terms: ["t1", "t2", "t3"] });
		expect(parseNoneLine("- new: none — checked: src/a.ts:1")).toBeNull();
	});

	test("isMapOrNoneLine tells the map-gate lines from plain reuse lines", () => {
		expect(isMapOrNoneLine(mapLine(["t"], ["a.ts"], 2))).toBe(true);
		expect(isMapOrNoneLine(noneLine(["t1", "t2", "t3"]))).toBe(true);
		expect(isMapOrNoneLine("- new: gate — checked: src/a.ts:1 \"x\"")).toBe(false);
	});

	test("P15: citedQuotes accepts double quotes and checked: inside the cited line without swallowing reuse prose", () => {
		expect(citedQuotes('- new: gate — checked: src/a.ts:1 "const x = "open";" — reuse: "existing a"')).toEqual([
			{ file: "src/a.ts", n: 1, quote: 'const x = "open";' },
		]);
		expect(citedQuotes('- new: meta — checked: src/a.ts:2 "const s = "checked: foo";" — reuse: "existing"')).toEqual([
			{ file: "src/a.ts", n: 2, quote: 'const s = "checked: foo";' },
		]);
		expect(
			citedQuotes(
				'- new: both — checked: src/a.ts:1 "const a = "1";" checked: src/b.ts:2 "const b = "2";" — reuse: existing',
			),
		).toEqual([
			{ file: "src/a.ts", n: 1, quote: 'const a = "1";' },
			{ file: "src/b.ts", n: 2, quote: 'const b = "2";' },
		]);
	});

});

describe("freshGraph", () => {
	test("a missing graph builds first, then a fresh stamp skips the rebuild", () => {
		const repo = sandboxRepo();
		const fake = fakeGraphify();
		expect(freshGraph(repo, [], fake.graph)).toEqual([]);
		expect(fake.builds()).toBe(1);
		expect(freshGraph(repo, [], fake.graph)).toEqual([]);
		expect(fake.builds()).toBe(1);
	});

	test("a commit rebuilds (stale by head/diff)", () => {
		const repo = sandboxRepo();
		const fake = fakeGraphify();
		freshGraph(repo, [], fake.graph);
		writeFileSync(join(repo, "src/a.ts"), "export const a = 2;\n");
		git(["add", "src/a.ts"], repo);
		git(["commit", "-qm", "change a"], repo);
		expect(freshGraph(repo, [], fake.graph)).toEqual([]);
		expect(fake.builds()).toBe(2);
	});

	test("a dirty code file rebuilds without a commit", () => {
		const repo = sandboxRepo();
		const fake = fakeGraphify();
		freshGraph(repo, [], fake.graph);
		writeFileSync(join(repo, "src/b.ts"), "export const b = 3;\n");
		freshGraph(repo, [], fake.graph);
		expect(fake.builds()).toBe(2);
	});

	test("a foreign graph.json rewrite rebuilds (the mtime is in the stamp)", () => {
		const repo = sandboxRepo();
		const fake = fakeGraphify();
		freshGraph(repo, [], fake.graph);
		writeFileSync(join(repo, "graphify-out/graph.json"), JSON.stringify({ nodes: [{ id: "foreign" }] }));
		freshGraph(repo, [], fake.graph);
		expect(fake.builds()).toBe(2);
	});

	test("an unparseable graph.json rebuilds", () => {
		const repo = sandboxRepo();
		const fake = fakeGraphify();
		freshGraph(repo, [], fake.graph);
		writeFileSync(join(repo, "graphify-out/graph.json"), "{not json");
		freshGraph(repo, [], fake.graph);
		expect(fake.builds()).toBe(2);
	});

	test("an .md-only change does not rebuild", () => {
		const repo = sandboxRepo();
		const fake = fakeGraphify();
		freshGraph(repo, [], fake.graph);
		writeFileSync(join(repo, "README.md"), "# changed\n");
		expect(freshGraph(repo, [], fake.graph)).toEqual([]);
		expect(fake.builds()).toBe(1);
	});

	test("a failed extract is a one-line problem naming the repo, never a silent pass", () => {
		const repo = sandboxRepo();
		const fake = fakeGraphify({ buildStatus: 1 });
		expect(freshGraph(repo, [], fake.graph)).toHaveLength(1);
		expect(freshGraph(repo, [], fake.graph)[0]).toMatch(/graphify extract failed in .* \(exit 1\): boom/);
		expect(freshGraph(repo, [], fake.graph)[0]).toMatch(/neurastream reuse off/);
	});

	test("a directory that is not a git repository is refused with the fix", () => {
		const repo = mkdtempSync(join(tmpdir(), "neurastream-reuse-map-nogit-"));
		roots.push(repo);
		const fake = fakeGraphify();
		expect(freshGraph(repo, [], fake.graph)[0]).toMatch(/is not a git repository — run `neurastream reuse on`/);
		expect(fake.builds()).toBe(0);
	});
});

describe("P2b: readConfined", () => {
	test("a regular committed file inside the root is read; a directory is refused", () => {
		const repo = sandboxRepo();
		expect(readConfined(join(repo, "src/a.ts"), [repo])).toBe("export const a = 1;\n");
		expect(readConfined(join(repo, "src"), [repo])).toBeNull();
	});

	test("a file outside every root is refused unread", () => {
		const repo = sandboxRepo();
		const outside = mkdtempSync(join(tmpdir(), "neurastream-reuse-out-"));
		roots.push(outside);
		writeFileSync(join(outside, "x.txt"), "x\n");
		expect(readConfined(join(outside, "x.txt"), [repo])).toBeNull();
	});

	test("an intermediate directory swapped for a symlink after the resolve is refused by the descriptor re-check", () => {
		const repo = sandboxRepo();
		mkdirSync(join(repo, "sub"));
		writeFileSync(join(repo, "sub/f.ts"), "in repo\n");
		git(["add", "sub/f.ts"], repo);
		git(["commit", "-qm", "sub"], repo);
		expect(readConfined(join(repo, "sub/f.ts"), [repo])).toBe("in repo\n");
		const outside = mkdtempSync(join(tmpdir(), "neurastream-reuse-out-"));
		roots.push(outside);
		writeFileSync(join(outside, "f.ts"), "outside\n");
		const swap = (): void => {
			renameSync(join(repo, "sub"), join(repo, "sub.bak"));
			symlinkSync(outside, join(repo, "sub"));
		};
		expect(readConfined(join(repo, "sub/f.ts"), [repo], swap)).toBeNull();
	});

	test("a tracked file in a registered worktree of the plan's repo is read: the worktree is a root", () => {
		const repo = sandboxRepo();
		mkdirSync(join(repo, "docs/plans"), { recursive: true });
		const wt = join(mkdtempSync(join(tmpdir(), "neurastream-reuse-wt-")), "wt");
		roots.push(dirname(wt));
		git(["worktree", "add", "-q", "-b", "wt-branch", wt], repo);
		const found = citeRoots(join(repo, "docs/plans"), []);
		expect(found).toContain(realpathSync(wt));
		expect(readConfined(join(wt, "src/a.ts"), found)).toBe("export const a = 1;\n");
	});

	test("a registered worktree is a root even when the plan's repo is flagged bare (no work tree to resolve)", () => {
		const repo = sandboxRepo();
		mkdirSync(join(repo, "docs/plans"), { recursive: true });
		const wt = join(mkdtempSync(join(tmpdir(), "neurastream-reuse-wt-")), "wt");
		roots.push(dirname(wt));
		git(["worktree", "add", "-q", "-b", "wt-branch", wt], repo);
		git(["config", "core.bare", "true"], repo);
		const found = citeRoots(join(repo, "docs/plans"), []);
		expect(found).toContain(realpathSync(wt));
		expect(readConfined(join(wt, "src/a.ts"), found)).toBe("export const a = 1;\n");
	});
});

describe("P2b: the query budget and the build-free freshness check", () => {
	test("each query gets min(30 s, time left); a later query gets only what is left", () => {
		const repo = sandboxRepo();
		const budget = { until: Date.now() + 40_000 };
		const seen: number[] = [];
		const graph: ReuseGraph = {
			version: () => ({ status: 0, stdout: `graphify ${GRAPHIFY_VERSION}`, stderr: "" }),
			build: () => ({ status: 0, stdout: "", stderr: "" }),
			query: (_repo, _term, timeoutMs = 0) => {
				seen.push(timeoutMs);
				if (seen.length === 1) budget.until = Date.now() + 10_000;
				return { status: 0, stdout: "NODE x() [src=src/a.ts loc=L1]", stderr: "" };
			},
		};
		searchTerms(graph, repo, ["budgetA", "budgetB"], new Map(), budget);
		expect(seen[0]).toBe(30_000);
		expect(seen[1]).toBeGreaterThan(0);
		expect(seen[1]).toBeLessThanOrEqual(10_000);
	});

	test("a query that spends the budget makes it and every later term slow, none memoised", () => {
		const repo = sandboxRepo();
		const budget = { until: Date.now() + 1_000 };
		let queries = 0;
		const graph: ReuseGraph = {
			version: () => ({ status: 0, stdout: "", stderr: "" }),
			build: () => ({ status: 0, stdout: "", stderr: "" }),
			query: () => {
				queries++;
				budget.until = Date.now();
				return { status: null, stdout: "", stderr: "" };
			},
		};
		const memo = new Map<string, TermResult>();
		const res = searchTerms(graph, repo, ["slowA", "slowB", "slowC"], memo, budget);
		expect(res.map((r) => r.status)).toEqual(["slow", "slow", "slow"]);
		expect(queries).toBe(1);
		expect(memo.size).toBe(0);
	});

	test("freshGraph with build: false on a stale map refuses the stale fix and never builds", () => {
		const repo = sandboxRepo();
		const fake = fakeGraphify();
		const problems = freshGraph(repo, [], fake.graph, { build: false });
		expect(problems.length).toBe(1);
		expect(problems[0]).toContain("is stale");
		expect(fake.builds()).toBe(0);
	});

	test("freshGraph with build: false while the graph lock is held refuses at once with the rebuilding fix", () => {
		const repo = sandboxRepo();
		mkdirSync(join(repo, "graphify-out"), { recursive: true });
		const held = lock(join(repo, "graphify-out/.neurastream.lock"));
		try {
			const fake = fakeGraphify();
			expect(freshGraph(repo, [], fake.graph, { build: false })).toEqual([`the map of ${repo} is rebuilding — retry`]);
			expect(fake.builds()).toBe(0);
		} finally {
			held.release();
		}
	});
});
