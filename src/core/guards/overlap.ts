// Local-only spawn evidence. Citations are reads, never proof of an intended write.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../config.ts";
import type { RunSource } from "../adapter.ts";
import { nowSec } from "../clock.ts";
import { defaultRunner, type CommandRunner } from "../mr-sweep.ts";
import * as q from "../queue/lib.ts";
import { citedQuotes, freshGraph, parseMapLine } from "../reuse-map.ts";
import { asObj } from "../pyjson.ts";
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

export interface OverlapAssessment {
	left: OverlapCandidate;
	right: OverlapCandidate;
	confidence: "direct" | "possible";
	paths: string[];
	symbols: string[];
	history: string[];
}

interface InterfaceLink {
	from: string;
	to: string;
	symbol: string;
}

/** Optional evidence is bounded before parsing; absent or oversized evidence proves nothing. */
function boundedText(file: string, limit: number): string | null {
	try {
		return statSync(file).size <= limit ? readFileSync(file, "utf8") : null;
	} catch {
		return null;
	}
}

/** Read only a fresh Graphify map; never query, rebuild, or infer overlap from a common reader. */
function interfaceLinks(repo: string): InterfaceLink[] {
	const text = boundedText(path.join(repo, "graphify-out/graph.json"), 2_097_152);
	if (!text || freshGraph(repo, [], undefined, { build: false }).length) return [];
	try {
		const graph = asObj(JSON.parse(text));
		if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.links) || graph.nodes.length > 20_000 || graph.links.length > 40_000) return [];
		const nodes = new Map<string, { file: string; label: string }>();
		for (const raw of graph.nodes) {
			const node = asObj(raw);
			if (node && typeof node.id === "string" && typeof node.source_file === "string")
				nodes.set(node.id, { file: node.source_file, label: typeof node.label === "string" ? node.label.slice(0, 80) : node.id.slice(0, 80) });
		}
		const links: InterfaceLink[] = [];
		for (const raw of graph.links) {
			const edge = asObj(raw);
			if (!edge) continue;
			const from = typeof edge.source === "string" ? nodes.get(edge.source) : undefined;
			const to = typeof edge.target === "string" ? nodes.get(edge.target) : undefined;
			if (from && to && from.file !== to.file)
				links.push({ from: from.file, to: to.file, symbol: `${from.label} → ${to.label}` });
		}
		return links;
	} catch {
		return [];
	}
}

/** Assess at most eight incoming/live plan pairs; missing evidence never turns into a refusal. */
export function assessOverlap(candidates: OverlapCandidate[]): OverlapAssessment[] {
	const out: OverlapAssessment[] = [];
	const seen = new Set<string>();
	const graphs = new Map<string, InterfaceLink[]>();
	const histories = new Map<string, string>();
	const bounded = candidates.slice(0, MAX_CANDIDATES);
	const writes = new Map(bounded.map(c => [c, new Set(c.writes)]));
	for (let i = 0; i < bounded.length; i++) {
		const left = bounded[i]!;
		const leftWrites = writes.get(left)!;
		for (let j = i + 1; j < bounded.length; j++) {
			const right = bounded[j]!;
			const rightWrites = writes.get(right)!;
			if ((!left.incoming && !right.incoming) || left.repo !== right.repo || out.length >= 8) continue;
			const key = [left.plan, right.plan].toSorted().join("\0");
			if (seen.has(key)) continue;
			let paths = left.writes.filter(f => rightWrites.has(f)).slice(0, 4);
			const confidence = paths.length ? "direct" : "possible";
			const symbols: string[] = [];
			if (!paths.length && left.writes.length && right.writes.length) {
				if (!graphs.has(left.repo)) graphs.set(left.repo, interfaceLinks(left.repo));
				const link = graphs.get(left.repo)!.find(l =>
					(leftWrites.has(l.from) && rightWrites.has(l.to)) ||
					(rightWrites.has(l.from) && leftWrites.has(l.to)));
				if (link) {
					paths = [link.from, link.to];
					symbols.push(link.symbol);
				}
			}
			if (!paths.length) continue;
			seen.add(key);
			if (!histories.has(left.repo)) histories.set(left.repo, boundedText(path.join(left.repo, ".git/MERGE_MSG"), 65_536) ?? "");
			const conflicts = new Set([...histories.get(left.repo)!.matchAll(/^#\t(.+)$/gm)].map(m => m[1]!));
			out.push({ left, right, confidence, paths, symbols, history: paths.filter(f => conflicts.has(f)) });
		}
	}
	return out;
}

/** Deliver bounded advice separately from pending-work proof and every refusal gate. */
export function overlapAdvice(
	launches: OverlapLaunch[], cfg: Config, runningJobs: string[] | undefined,
	run: CommandRunner = defaultRunner, source?: RunSource,
): string[] {
	if (!launches.length || (launches.length === 1 && launches[0]!.plans.length === 1 && !runningJobs?.length)) return [];
	const briefs: Record<string, string> = {};
	if (runningJobs?.length && source) {
		// Older briefs are unavailable evidence; never scan the entire session archive on spawn.
		for (const r of source.listRuns(nowSec() - 86_400, { subOnly: true })) {
			if (r.kind !== "sub" || !runningJobs.includes(r.id)) continue;
			const first = r.messages.find(m => m.role === "user");
			if (first) briefs[r.id] = first.text;
		}
	}
	return assessOverlap(overlapCandidates(launches, cfg, runningJobs, run, briefs)).map(pair => {
		const first = pair.left.incoming && !pair.right.incoming ? pair.right : pair.left;
		const next = first === pair.left ? pair.right : pair.left;
		const symbols = pair.symbols.length ? `; interface ${pair.symbols.join(", ")}` : "";
		const history = pair.history.length ? `; local conflict history: ${pair.history.join(", ")}` : "";
		return `spawn overlap (${pair.confidence}): ${pair.left.plan.slice(-240)} [${pair.left.name.slice(0, 64)}] ↔ ${pair.right.plan.slice(-240)} [${pair.right.name.slice(0, 64)}]; paths: ${pair.paths.map(p => p.slice(0, 160)).join(", ")}${symbols}${history}. Suggested order: ${first.name.slice(0, 64)} then ${next.name.slice(0, 64)}; confirm the shared interface first. Add 1A Waits on only after Main confirms a dependency.`;
	});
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
			const live = runningJobs.find(job => job === name || job.startsWith(`${name}-`));
			selected.push({ plan, name, brief: briefs[name] ?? briefs[live ?? ""] ?? "", incoming: false });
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
