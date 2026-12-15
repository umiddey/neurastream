// Local-only spawn evidence. Citations are reads, never proof of an intended write.
import path from "node:path";
import type { Config } from "../config.ts";
import { defaultRunner, type CommandRunner } from "../mr-sweep.ts";
import * as q from "../queue/lib.ts";
import { citedQuotes, parseMapLine } from "../reuse-map.ts";
import { jobHoldsName, readStaffingEntries } from "./state.ts";

const MAX_CANDIDATES = 16;
const MAX_PATHS = 128;
const MAX_TEXT = 1_048_576;

export interface OverlapLaunch {
	plans: string[];
	brief: string;
	name?: string;
}

export interface OverlapCandidate {
	plan: string;
	name: string;
	repo: string;
	incoming: boolean;
	writes: string[];
	reads: string[];
	unavailable: boolean;
}

/** Normalize a path under its checkout; a linked checkout shares its main repo's identity. */
function relativePath(file: string, plan: q.Plan): string | null {
	const top = q.gitTop(plan.file)?.top ?? plan.repo;
	const abs = path.resolve(top, file.replace(/^`|`$/g, ""));
	const tree = q.gitTop(abs);
	if (!tree || q.realish(tree.repo) !== q.realish(plan.repo)) return null;
	const rel = path.relative(tree.top, abs);
	return rel && rel !== ".." && !rel.startsWith("../") ? rel : null;
}

/** Collect at most sixteen incoming/live implementers, with bounded local diffs and no forge calls. */
export function overlapCandidates(
	launches: OverlapLaunch[], cfg: Config, runningJobs: string[] | undefined,
	run: CommandRunner = defaultRunner, briefs: Record<string, string> = {},
): OverlapCandidate[] {
	const plans = q.activePlans(cfg.paths);
	const entries = readStaffingEntries(cfg.paths);
	const selected: { plan: q.Plan; brief: string; name: string; incoming: boolean }[] = [];
	for (const launch of launches) {
		for (const file of launch.plans) {
			const plan = plans.find(p => p.file === file);
			if (plan && selected.length < MAX_CANDIDATES) selected.push({ plan, brief: launch.brief, name: launch.name ?? file, incoming: true });
		}
	}
	const repos = new Set(selected.map(c => q.realish(c.plan.repo)));
	for (const plan of plans) {
		if (!runningJobs || !repos.has(q.realish(plan.repo)) || plan.status !== "open") continue;
		const entry = entries[plan.file];
		for (const name of entry?.names ?? []) {
			if (entry?.roles?.[name] || !jobHoldsName(name, runningJobs) || selected.length >= MAX_CANDIDATES) continue;
			if (selected.some(c => c.name === name && c.plan.file === plan.file)) continue;
			selected.push({ plan, name, brief: briefs[name] ?? "", incoming: false });
		}
	}
	const bases = new Map<string, string>();
	const diffs = new Map<string, { paths: string[]; unavailable: boolean }>();
	return selected.map(({ plan, brief, name, incoming }) => {
		const repo = q.realish(plan.repo);
		const writes = new Set<string>();
		for (const m of brief.slice(0, MAX_TEXT).matchAll(/^[ \t]*(?:[-*][ \t]+)?(?:writes?|intended writes|files to (?:edit|write|change)|only edit):[ \t]*(.+)$/gim)) {
			for (const raw of m[1]!.split(/,\s*/).slice(0, MAX_PATHS)) {
				const rel = relativePath(raw.trim(), plan);
				if (rel && writes.size < MAX_PATHS) writes.add(rel);
			}
		}
		const reads = new Set<string>();
		for (const line of `${plan.text}\n${brief}`.slice(0, MAX_TEXT).split("\n")) {
			for (const file of [...citedQuotes(line).map(c => c.file), ...(parseMapLine(line)?.files ?? [])]) {
				const rel = relativePath(file, plan);
				if (rel && reads.size < MAX_PATHS) reads.add(rel);
			}
		}
		const key = `${repo}\0${plan.branch}`;
		let diff = diffs.get(key);
		if (!diff) {
			if (!bases.has(repo)) {
				const r = run(["git", "-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD"], {});
				bases.set(repo, r.code === 0 ? r.stdout.trim() : "");
			}
			const base = bases.get(repo)!;
			diff = { paths: [], unavailable: true };
			if (base && plan.branch) {
				const r = run(["git", "-C", repo, "diff", "--name-status", "-z", "--find-renames", `${base}...${plan.branch}`, "--"], {});
				if (r.code === 0 && r.stdout.length <= MAX_TEXT) {
					const fields = r.stdout.split("\0");
					const paths: string[] = [];
					for (let i = 0; i < fields.length && paths.length < MAX_PATHS;) {
						const status = fields[i++] ?? "";
						if (!status) break;
						const count = /^[RC]/.test(status) ? 2 : 1;
						for (let n = 0; n < count; n++) {
							const raw = fields[i++];
							const rel = raw ? relativePath(raw, plan) : null;
							if (rel) paths.push(rel);
						}
					}
					diff = { paths, unavailable: false };
				}
			}
			diffs.set(key, diff);
		}
		for (const file of diff.paths) if (writes.size < MAX_PATHS) writes.add(file);
		return { plan: plan.file, name, repo, incoming, writes: [...writes], reads: [...reads], unavailable: diff.unavailable };
	});
}
