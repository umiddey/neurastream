// Controlled model comparisons: two implementers get one task, a blind review picks one. All state
// lives in each arm's oc-runs row (`compare`); `neurastream spawn compare` is the only entry.

import path from "node:path";
import type { Config } from "./config.ts";
import { briefBudget } from "./guards.ts";
import { readRunRows, type CompareArm, type OcRunRow } from "./oc-run.ts";
import { agentProvider, agentRole, outUntil } from "./provider-state.ts";
import { activePlans, gitOut, realish } from "./queue/lib.ts";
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

/**
 * Decides which arms of a comparison may still start. A recorded arm is spent: its live plan and
 * worktree are never read, because a running arm changes both. Returns the recorded arms, every
 * problem found, and the arms to launch (only valid without problems).
 */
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
	if (a.branch && a.branch === b.branch) problems.push(`both arms use branch ${a.branch}`);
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
