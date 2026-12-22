// Controlled model comparisons: two implementers get one task, a blind review picks one. All state
// lives in each arm's oc-runs row (`compare`); `neurastream spawn compare` is the only entry.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { canonicalPlan } from "./episodes.ts";
import { writeAtomicSync } from "./file-lock.ts";
import { briefBudget } from "./guards.ts";
import { heavyRunAt } from "./heavy-run.ts";
import { armWon, readRunRows, rewriteRunRows, type CompareArm, type OcRunRow } from "./oc-run.ts";
import { agentProvider, agentRole, outUntil } from "./provider-state.ts";
import { activePlans, gitOut, planRepo, realish, type Plan } from "./queue/lib.ts";
import { briefHashOf, gitRevisionClean } from "./recovery.ts";

/** An oc-runs row that is one arm of a comparison. */
export interface ArmRow extends OcRunRow { agent: string; profile: string; model: string; plan: string; cwd: string; start: number; end?: number; exit?: number; compare: CompareArm }

/** What the caller asks for; `agents` and `plans` are in arm order. */
export interface CompareSpec { id: string; agents: string[]; plans: string[]; phase: string; brief: string; calls: number; trusted: string[] }

/** One arm that may still be launched. */
export interface ArmLaunch { name: string; agent: string; plan: string; cwd: string; calls: number; compare: CompareArm }

/** The arm rows of comparison `id` (every comparison when omitted), in file order. */
export function armRows(cfg: Config, id?: string): ArmRow[] {
	return (readRunRows(cfg) as ArmRow[]).filter(r => r?.compare && (id === undefined || r.compare.id === id));
}

/** Every spelling that tells who an arm is: profile, model, and the model without provider and variant. */
function identities(arms: { agent: string; model: string }[]): string[] {
	return [...new Set(arms.flatMap(a => [a.agent, a.model, a.model.replace(/^.*\//, "").replace(/:.*$/, "")]))].filter(Boolean);
}

/** The first of `names` that `text` contains in any letter case. */
function named(text: string, names: string[]): string | undefined {
	return names.find(n => text.toLowerCase().includes(n.toLowerCase()));
}

/** The task part of a plan: from its first section up to Progress. */
function taskText(plan: string): string {
	return plan.slice(plan.search(/^## /m), plan.search(/^## Progress/m));
}

/** The arms to launch (only valid without problems). A recorded arm is spent: its live plan and worktree are never read, because a running arm changes both. */
export function checkPair(cfg: Config, spec: CompareSpec): { spent: ArmRow[]; problems: string[]; launch: ArmLaunch[] } {
	const spent = armRows(cfg, spec.id);
	const problems: string[] = [];
	if (spent.length > 1) return { spent, problems, launch: [] };
	if (!/^[a-z0-9-]{1,20}$/.test(spec.id)) problems.push(`id "${spec.id}" must match [a-z0-9-]{1,20}`);
	if (spec.agents.length !== 2 || spec.plans.length !== 2) return { spent, problems: [...problems, "give exactly two agents and two plans"], launch: [] };
	if (spent[0]?.compare.result) problems.push(`comparison ${spec.id} is already ${spent[0].compare.result}; use a new id`);
	if (spent[0]?.exit) problems.push(`${spent[0].agent} ended without a result; void ${spec.id} and use a new id`);
	const calls = Math.floor(spec.calls / 2);
	const cap = cfg.guards.sub_max_calls_cap;
	if (!(calls >= 10 && calls <= cap)) problems.push(`--calls gives ${calls} per arm; it must be 10 to ${cap}`);
	if (!/^\w+$/.test(spec.phase)) problems.push(`phase "${spec.phase}" is not a phase name`);

	const indexed = activePlans(cfg.paths);
	const sides = spec.agents.map((agent, i) => {
		const side = { arm: i === 0 ? 1 as const : 2 as const, agent, file: spec.plans[i]!, model: "", cwd: "", branch: "", head: "", task: "", check: "", spent: false };
		const row = spent.find(r => r.compare.arm === side.arm);
		if (row) return { ...side, model: row.model, cwd: realish(row.cwd), head: row.compare.base, spent: true };
		const say = (text: string): void => void problems.push(`arm ${side.arm}: ${text}`);
		side.model = cfg.spawn.profiles[agent]?.model ?? "";
		if (!side.model || agentRole(cfg, agent) !== "implementer") say(`"${agent}" is not an implementer in spawn.profiles with a model`);
		const provider = agentProvider(cfg, agent);
		if (provider && outUntil(cfg, provider) !== null) say(`provider ${provider} is out`);
		const plan = indexed.find(p => p.file === side.file);
		if (!plan?.worktree || !plan.branch || !plan.doneCheck || plan.status !== "open") {
			say(`${side.file} is not an open indexed plan with a Worktree, a Branch and a Done check`);
			return side;
		}
		const { revision, clean } = gitRevisionClean(plan.worktree);
		if (!clean) say(`worktree ${plan.worktree} is not a clean checkout`);
		if (gitOut(plan.worktree, "branch", "--show-current").out !== plan.branch) say(`worktree ${plan.worktree} is not on ${plan.branch}`);
		if (!new RegExp(`^- \\[ \\] ${spec.phase}\\b`, "m").test(plan.text)) say(`${spec.phase} is not an open phase of ${side.file}`);
		return { ...side, cwd: realish(plan.worktree), branch: plan.branch, head: revision ?? "", task: taskText(plan.text), check: plan.doneCheck };
	});

	const [a, b] = sides as [(typeof sides)[0], (typeof sides)[0]];
	const fresh = sides.filter(s => !s.spent);
	if (a.model && a.model === b.model) problems.push(`both arms use ${a.model}`);
	if (a.cwd && a.cwd === b.cwd) problems.push(`both arms use worktree ${a.cwd}`);
	if (a.head && b.head && a.head !== b.head) problems.push(`the arms start from different commits: ${a.head} and ${b.head}`);
	if (!spent.length && a.task !== b.task) problems.push("the two plans differ between the first section and Progress");
	const places = sides.flatMap(s => [s.cwd, s.branch]).filter(Boolean);
	const place = fresh.map(s => named(s.task, places)).find(Boolean);
	if (place) problems.push(`the plan text names ${place}`);
	const own = named(spec.brief, [...places, ...spec.plans.map(p => path.basename(p))]);
	if (own) problems.push(`the brief names ${own}`);
	if (!spec.brief.trim() || briefBudget(spec.brief) !== null) problems.push("the brief must have text and no Call budget line");
	const names = identities(sides);
	for (const s of fresh) {
		const who = named([s.file, s.branch, s.cwd].join("\n"), names);
		if (who) problems.push(`arm ${s.arm}: its plan path, branch or worktree names "${who}"`);
	}

	const { head: base, cwd, task } = fresh[0]!;
	if (!spec.trusted.length) problems.push("--trust must list the files that decide the check");
	for (const p of spec.trusted) if (base && !gitOut(cwd, "cat-file", "-e", `${base}:${p}`).ok) problems.push(`trusted path ${p} does not exist at ${base}`);
	const input = briefHashOf(JSON.stringify([spec.brief, task, spec.phase, spec.agents, spec.plans, spec.calls, spec.trusted]));
	if (spent[0] && spent[0].compare.input !== input) problems.push("the brief, plan text, phase, agents, plans, calls or trusted paths differ from the recorded start");
	return {
		spent,
		problems,
		launch: fresh.map(s => ({ name: `cmp-${spec.id}-${s.arm}`, agent: s.agent, plan: s.file, cwd: s.cwd, calls, compare: { id: spec.id, arm: s.arm, base, input, check: s.check, trusted: spec.trusted } })),
	};
}

function refuse(reason: string): never {
	throw new Error(reason);
}

/** Lets `stamp` edit the arms of an undecided comparison in one locked rewrite. */
function stampArms(cfg: Config, id: string, stamp: (arms: CompareArm[]) => void): void {
	rewriteRunRows(cfg, rows => {
		const arms = (rows as ArmRow[]).filter(r => r?.compare?.id === id).map(r => r.compare);
		if (!arms.length || arms.some(a => a.result)) refuse(`comparison ${id} is ${arms.length ? "already decided" : "not recorded"}`);
		stamp(arms);
		return true;
	});
}

const packetFile = (cfg: Config, id: string): string => path.join(cfg.paths.score_state, "compare", `${id}.md`);

/** Freezes both arms: runs the check on each commit in a clean clone and writes the blind packet. The returned lines never tell who is A. */
export function judgePair(cfg: Config, id: string): string[] {
	const rows = armRows(cfg, id);
	if (rows.length !== 2 || rows.some(r => r.end === undefined || r.compare.packet)) refuse("both arms must be recorded, ended and not yet judged; a lost arm makes the trial void");
	const since = Math.min(...rows.map(r => r.start));
	const plans = new Set(rows.map(r => canonicalPlan(r.plan)));
	const other = readRunRows(cfg).find(r => r.role === "implementer" && Number(r.start) >= since && (r as ArmRow).compare?.id !== id && plans.has(canonicalPlan(String(r.plan))));
	if (other) refuse(`${String(other.agent)} also worked on an arm's plan`);
	const sides = rows.map(({ agent, plan, cwd, compare: { arm, base, check, trusted } }) => {
		const { revision, clean } = gitRevisionClean(cwd);
		const commit = revision ?? "";
		const diff = gitOut(cwd, "diff", "--no-ext-diff", "--no-color", base, commit);
		if (!clean) refuse(`${agent}: worktree ${cwd} is not clean`);
		if (!gitOut(cwd, "merge-base", "--is-ancestor", base, commit).ok) refuse(`${agent}: ${commit} does not descend from ${base}`);
		if (!diff.ok || !diff.out) refuse(`${agent}: its patch is empty or unreadable`);
		if (!gitOut(cwd, "diff", "--quiet", base, commit, "--", ...trusted).ok) refuse(`${agent}: it changed a trusted path`);
		return { arm, plan, check, commit, diff: diff.out };
	});
	if (Math.random() < 0.5) sides.reverse();
	const exits = sides.map((s, i) => heavyRunAt(planRepo(s.plan), s.commit, [`compare-${id}`, `check-${"AB"[i]}`, "--", "bash", "-lc", s.check], cfg, refuse));
	const packet = [
		`# Blind comparison ${id}, phase ${String(rows[0]!.phase)}`,
		"Answer `<sha256 of this file>: A | B | tie`, or say that you saw who wrote a patch.",
		taskText(readFileSync(rows[0]!.plan, "utf8")),
		...sides.map((s, i) => `# Patch ${"AB"[i]}: check exit ${exits[i]}\n\n${s.diff}`),
	].join("\n\n");
	const leak = named(packet, identities(rows.map(r => ({ agent: r.profile, model: r.model }))));
	const digest = briefHashOf(packet);
	stampArms(cfg, id, arms => {
		if (arms.some(a => a.packet)) refuse(`comparison ${id} is already judged`);
		writeAtomicSync(packetFile(cfg, id), packet);
		for (const [i, s] of sides.entries())
			Object.assign(arms.find(a => a.arm === s.arm)!, { label: "AB"[i], commit: s.commit, packet: digest, exit: exits[i], ...(leak ? { leak: true } : {}) });
	});
	return [`packet ${packetFile(cfg, id)}`, `sha256 ${digest}`, ...(leak ? [`WARNING: the packet contains "${leak}"; the reviewer may see who wrote a patch`] : [])];
}

/** Records the choice once and only then tells who wrote what and which commit to merge. `void` takes a note, no sha256, and selects no arm. */
export function decidePair(cfg: Config, id: string, pick: string, packet?: string, note?: string): string[] {
	if (!/^(A|B|tie|void)$/.test(pick)) refuse("--pick must be A, B, tie or void");
	if (pick === "void" && !note) refuse("--pick void needs --note");
	const judged = pick === "void" || armRows(cfg, id).every(({ cwd, compare }) => {
		const { revision, clean } = gitRevisionClean(cwd);
		return packet && compare.packet === packet && compare.commit === revision && clean && briefHashOf(readFileSync(packetFile(cfg, id), "utf8")) === packet;
	});
	if (!judged) refuse("the sha256, the packet, a commit or a worktree is not what was judged; restore it or void the trial");
	stampArms(cfg, id, arms => {
		for (const arm of arms) Object.assign(arm, pick === "void" ? { result: pick, note } : { result: pick === "tie" ? pick : arm.label === pick ? "win" : "loss" });
	});
	const done = armRows(cfg, id);
	const won = done.find(r => armWon(r.compare));
	const lines = done.map(r => `${r.compare.result}: ${r.agent} (${r.profile}, ${r.model})`);
	if (won) lines.push(`merge only ${gitOut(won.cwd, "branch", "--show-current").out} at ${won.compare.commit}`);
	return lines;
}

/** Why an arm's plan may not close as complete: its latest comparison did not select it, or its branch lost the selected commit. */
export function armCloseProblem(cfg: Config, { file, repo, branch }: Plan): string | undefined {
	const arm = armRows(cfg).findLast(r => canonicalPlan(r.plan) === canonicalPlan(file))?.compare;
	if (!arm) return undefined;
	if (!armWon(arm)) return `comparison ${arm.id} did not select this plan (${arm.result ?? "undecided"}); only the selected arm may close as complete`;
	if (gitOut(repo, "merge-base", "--is-ancestor", arm.commit!, `refs/heads/${branch}`).ok) return undefined;
	return `branch ${branch} does not contain ${arm.commit}, the commit that comparison ${arm.id} selected`;
}
