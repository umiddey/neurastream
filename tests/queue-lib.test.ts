import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dependencyOrderProblems, expandHome, openWaits, parsePlan, queueDependencies, queueProblems, queueSummary, splitWaiting, touchedPaths, type Plan, type QueuePaths } from "../src/core/queue/lib";

function queuePaths(dir: string, index: string): QueuePaths {
	return {
		agent_dir: dir,
		queue_index: index,
		blockers: dir,
		queue_state: join(dir, "state"),
		subagents: join(dir, "subagents.md"),
		cancelled: join(dir, "CANCELLED.md"),
		unlock: join(dir, ".guard-unlock"),
	};
}

function dependencyPlan(name: string, waitsOn: string[] = [], status: Plan["status"] = "open"): Plan {
	const p = parsePlan("/repo", `/repo/${name}.md`, `# ${name}\n\n## Progress\nStatus: ${status}\n`);
	return { ...p, status, waitsOn: waitsOn.map(target => `/repo/${target}.md`) };
}

test("a diamond shares prerequisites without duplicate blockers or false cycles", () => {
	const root = dependencyPlan("Root");
	const left = dependencyPlan("Left", ["Root", "Root"]);
	const right = dependencyPlan("Right", ["Root"]);
	const tip = dependencyPlan("Tip", ["Left", "Right", "Left"]);
	const plans = [root, left, right, tip];
	const dependencies = queueDependencies(plans);
	expect(openWaits(root, dependencies)).toEqual([]);
	expect(openWaits(left, dependencies)).toEqual([1]);
	expect(openWaits(right, dependencies)).toEqual([1]);
	expect(openWaits(tip, dependencies)).toEqual([2, 3]);
	expect(dependencyOrderProblems(plans, dependencies)).toEqual([]);
	expect(dependencies.unresolved.size).toBe(0);
});

test("self and multi-plan cycles name a concrete closed path and retain order diagnostics", () => {
	const self = dependencyPlan("Self", ["Self", "Self"]);
	expect(dependencyOrderProblems([self])).toEqual([
		'#1 Self dependency cycle: #1 Self -> #1 Self; remove a "Waits on" edge to break the cycle',
	]);
	const plans = [
		dependencyPlan("A", ["B", "B"]),
		dependencyPlan("B", ["C"]),
		dependencyPlan("C", ["A"]),
	];
	expect(dependencyOrderProblems(plans)).toEqual([
		'#1 A waits on #2 B; it cannot sit above it — move #2 up first or remove the "Waits on" line',
		'#2 B waits on #3 C; it cannot sit above it — move #3 up first or remove the "Waits on" line',
		'#1 A dependency cycle: #1 A -> #2 B -> #3 C -> #1 A; remove a "Waits on" edge to break the cycle',
	]);
});

test("complete, cancelled, archived and missing targets are nonblocking; unresolved names remain visible", () => {
	const closed = dependencyPlan("Closed", ["Closed"], "complete");
	const cancelled = dependencyPlan("Cancelled", ["Cancelled"], "cancelled");
	const invalid = dependencyPlan("Invalid", [], null);
	const p = dependencyPlan("Ready", ["Closed", "Cancelled", "archive/202612/Old", "Missing", "Missing", "Invalid"]);
	const plans = [p, closed, cancelled, invalid];
	const dependencies = queueDependencies(plans);
	expect(openWaits(p, dependencies)).toEqual([]);
	expect(openWaits(closed, dependencies)).toEqual([]);
	expect(openWaits(cancelled, dependencies)).toEqual([]);
	expect(dependencyOrderProblems(plans, dependencies)).toEqual([]);
	expect(dependencies.unresolved.get(p.file)).toEqual([
		"/repo/archive/202612/Old.md", "/repo/Missing.md", "/repo/Invalid.md",
	]);
});

test("a fresh snapshot reflects completion and reopening without stale edges", () => {
	const parent = dependencyPlan("Parent");
	const child = dependencyPlan("Child", ["Parent"]);
	expect(openWaits(child, queueDependencies([parent, child]))).toEqual([1]);
	parent.status = "complete";
	expect(openWaits(child, queueDependencies([parent, child]))).toEqual([]);
	parent.status = "open";
	expect(openWaits(child, queueDependencies([parent, child]))).toEqual([1]);
});

test.each(["'", '"'])("quoted verify regex is not a filesystem operand (%s)", quote => {
	const command = `! git diff 485aa9b3f -U0 -- frontend | grep -qE ${quote}^\\+.*(eslint-disable|@ts-expect-error|@ts-ignore|@ts-nocheck)${quote}`;
	expect(touchedPaths("bash", { command }, "/tmp/repo")).toEqual(["/tmp/repo"]);
});

test("quoted patterns keep separators, spaces and escaped quotes opaque; quoted paths stay checked", () => {
	const command = String.raw`grep -e "a\".*(x|y); z" "src/file with spaces.ts" && cd 'sub dir' && cat '../secret/**'`;
	expect(touchedPaths("bash", { command }, "/tmp/repo")).toEqual([
		"/tmp/repo", "/tmp/repo/src/file with spaces.ts", "/tmp/repo/secret/**",
	]);
	expect(touchedPaths("bash", { command: "cat **/private/*" }, "/tmp/repo")).toContain("/tmp/repo/**/private/*");
});

const CHECK = " — still true if: ";

test("a one-part WAITING line is ask only; blocked, why and check are null", () => {
	expect(splitWaiting("ship the patch")).toEqual({ ask: "ship the patch", blocked: null, why: null, check: null });
});

test("a two-part line keeps the old ask and why split", () => {
	expect(splitWaiting("ship the patch — why you: Main cannot tag")).toEqual({
		ask: "ship the patch",
		blocked: null,
		why: "Main cannot tag",
		check: null,
	});
});

test("a three-part line keeps the old ask, blocked and why split", () => {
	expect(splitWaiting("ship the patch — blocked: the release stays dark — why you: Main cannot tag")).toEqual({
		ask: "ship the patch",
		blocked: "the release stays dark",
		why: "Main cannot tag",
		check: null,
	});
});

test("the check part is parsed in any position", () => {
	const last = splitWaiting(`ship the patch${CHECK}\`gateforge obligations --blocking\``);
	expect(last.ask).toBe("ship the patch");
	expect(last.check).toBe("gateforge obligations --blocking");
	expect(last.blocked).toBeNull();
	expect(last.why).toBeNull();

	const middle = splitWaiting(`ship the patch${CHECK}\`bun test\` — blocked: the release stays dark — why you: Main cannot tag`);
	expect(middle).toEqual({ ask: "ship the patch", blocked: "the release stays dark", why: "Main cannot tag", check: "bun test" });

	const first = splitWaiting(`ship the patch${CHECK}\`bun test\` — why you: Main cannot tag`);
	expect(first).toEqual({ ask: "ship the patch", blocked: null, why: "Main cannot tag", check: "bun test" });
});

test("a check part without backticks is null, and the ask stops before it", () => {
	const s = splitWaiting(`ship the patch${CHECK}bun test`);
	expect(s.check).toBeNull();
	expect(s.ask).toBe("ship the patch");
});

test("parsePlan carries the check as waitingCheck, and null when the line has none", () => {
	const withCheck = parsePlan("/repo", "a.md", `## Progress\nStatus: open\nWAITING on owner: ship it${CHECK}\`git log --oneline -1\`\n`);
	expect(withCheck.waitingCheck).toBe("git log --oneline -1");
	const without = parsePlan("/repo", "b.md", "## Progress\nStatus: open\nWAITING on owner: ship it\n");
	expect(without.waitingCheck).toBeNull();
	const none = parsePlan("/repo", "c.md", "## Progress\nStatus: open\n");
	expect(none.waitingCheck).toBeNull();
});

function planText(queue: string | null): string {
	const header = queue === null ? "" : `${queue}\n`;
	return `# t
${header}
## Goal
- g

## Forbidden
- f

## Blockers
- no-push

## Phases
- [ ] P1 x — verify: \`true\`

## Done check
\`true\`

## Code read by Main
- \`src/a.ts\`

## Progress
Status: open
`;
}

test("Queue: other than team or personal is a queue problem; team, personal and absent are not", () => {
	const dir = mkdtempSync(join(tmpdir(), "queue-hdr-"));
	try {
		const bogus = join(dir, "20261110_0600_bogus.md");
		const team = join(dir, "20261110_0601_team.md");
		const personal = join(dir, "20261110_0602_personal.md");
		const absent = join(dir, "20261110_0603_absent.md");
		writeFileSync(bogus, planText("Queue: bogus"));
		writeFileSync(team, planText("Queue: team"));
		writeFileSync(personal, planText("Queue: personal"));
		writeFileSync(absent, planText(null));
		const index = join(dir, "INDEX.md");
		writeFileSync(index, [bogus, team, personal, absent].join("\n") + "\n");
		const probs = queueProblems(queuePaths(dir, index), []);
		const of = (file: string) => probs.filter(p => p.where === file).map(p => p.problem);
		expect(of(bogus).some(p => p.includes('Queue: header must be "team" or "personal"'))).toBe(true);
		for (const file of [team, personal, absent]) expect(of(file).some(p => p.startsWith("Queue:"))).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("queueSummary labels a stale hold [STALE?] instead of WAITING on owner", () => {
	const dir = mkdtempSync(join(tmpdir(), "queue-stale-"));
	try {
		const ask = "keep the rollover paused until the owner says go";
		const file = join(dir, "20261027_0009_stale.md");
		writeFileSync(file, `# Stale\n\n## Progress\nStatus: open\nWAITING on owner: ${ask}\n`);
		const index = join(dir, "INDEX.md");
		writeFileSync(index, `${file}\n`);
		const paths = queuePaths(dir, index);
		expect(queueSummary(paths, [], new Set([file]))).toContain(`[open, [STALE?] ${ask}]`);
		expect(queueSummary(paths, [], new Set([file]))).not.toContain("WAITING on owner");
		expect(queueSummary(paths)).toContain(`WAITING on owner: ${ask}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("expandHome reads process.env.HOME dynamically at call time", () => {
	const prev = process.env.HOME;
	try {
		process.env.HOME = "/tmp/dynamic-home-alpha";
		expect(expandHome("~")).toBe("/tmp/dynamic-home-alpha");
		expect(expandHome("~/plans/p.md")).toBe("/tmp/dynamic-home-alpha/plans/p.md");
		process.env.HOME = "/tmp/dynamic-home-beta";
		expect(expandHome("~")).toBe("/tmp/dynamic-home-beta");
		expect(expandHome("~/plans/p.md")).toBe("/tmp/dynamic-home-beta/plans/p.md");
	} finally {
		if (prev === undefined) delete process.env.HOME;
		else process.env.HOME = prev;
	}
});
