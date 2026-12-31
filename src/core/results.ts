// Feature results (plan 20261025_2148 P2): a feature is a plan plus every later plan whose
// ## Goal names its file stem; finished chains are priced from the runs' message costs. Plan
// discovery reuses the queue's walkers (no new path config); all functions here are pure over
// their arguments — the CLI passes the run source, the window and the self repo.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Run, TraceEvent, TraceSource } from "./adapter.ts";
import { splitShell } from "./blockers.ts";
import { efficiencyRules, runEfficiency } from "./trace-efficiency.ts";
import { nominalCost } from "./trace-provider.ts";
import type { Config } from "./config.ts";
import { buildEpisodes, canonicalPlan, matchRunEvidence, type Episode, type EpisodeScoreEvent } from "./episodes.ts";
import { MultiRunSource } from "./adapter.ts";
import { windows, type Ev } from "./metrics.ts";
import type { IncidentView } from "./incidents.ts";
import type { EpisodeLabel } from "./labels.ts";
import { gitTop, gitOut, parsePlan, realish } from "./queue/lib.ts";
import { repoRoots, walkMd } from "./queue-finished.ts";

const HOUR = 3600;
const DAY = 86400;
const STEM = /^\d{8}_\d{4}_/;

/** One dated or undated `## Progress` bullet: the recorded text, kept verbatim for the timeline join. */
export interface PlanProgressEntry {
	ts: number | null;
	text: string;
}

export interface PlanNode {
	stem: string;
	file: string;
	repo: string;
	/** Dated/undated Progress bullets in file order; absent only on hand-built nodes (timeline unknown). */
	progress?: PlanProgressEntry[];
	/** Earlier stems this plan's Goal names that exist in the same repo. */
	parents: string[];
	/** Goal stems only other repos hold: real links loadPlans cannot resolve locally, flagged rather than followed. */
	ambiguous: string[];
	archived: boolean;
	cancelled?: boolean;
	closed: boolean;
	/** Newest dated Progress entry, unix seconds; null when none parses. */
	closedAt: number | null;
}

export interface Chain {
	stem: string;
	kind: "product" | "neurastream";
	repo: string;
	stems: string[];
	fixPlans: number;
	closed: boolean;
	closedAt: number | null;
}

/** One dated Progress entry: `- 2026-10-26 12:00 CEST Main: ...`; time and zone are optional and a bare stamp is local time. */
const DATED = /^- (\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?(?: \(?(CEST|CET)\)?)?/gm;
const ZONE_OFFSET: Record<string, number> = { CEST: 120, CET: 60 };

/** Unix seconds for one dated Progress line, or null when the line has no readable stamp. */
function entryTime(line: string): number | null {
	const m = /^- (\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?(?: \(?(CEST|CET)\)?)?/.exec(line);
	if (!m) return null;
	const [, Y, M, D, h = "0", min = "0", zone] = m as RegExpExecArray & string[];
	const utc = Date.UTC(Number(Y), Number(M) - 1, Number(D), Number(h), Number(min)) / 1000;
	return zone ? utc - ZONE_OFFSET[zone]! * 60 : new Date(Number(Y), Number(M) - 1, Number(D), Number(h), Number(min)).getTime() / 1000;
}

/** The `## Progress` bullets (dated or not) in file order, each with its parsed stamp or null. */
function progressEntries(text: string): PlanProgressEntry[] {
	const start = text.search(/^## Progress[ \t]*$/m);
	if (start === -1) return [];
	const rest = text.slice(start);
	const body = rest.slice(rest.indexOf("\n"));
	const end = body.search(/^## /m);
	const section = end === -1 ? body : body.slice(0, end);
	return section.split("\n").filter(l => l.startsWith("- ")).map(l => ({ ts: entryTime(l), text: l.trim() }));
}

/** Newest dated Progress entry as unix seconds; null when the text has none. */
export function closeTime(text: string): number | null {
	let best: number | null = null;
	for (const m of text.matchAll(DATED)) {
		const [, Y, M, D, h = "0", min = "0", zone] = m as RegExpExecArray & string[];
		const utc = Date.UTC(Number(Y), Number(M) - 1, Number(D), Number(h), Number(min)) / 1000;
		const ts = zone ? utc - ZONE_OFFSET[zone]! * 60 : new Date(Number(Y), Number(M) - 1, Number(D), Number(h), Number(min)).getTime() / 1000;
		if (best === null || ts > best) best = ts;
	}
	return best;
}

/** Every dated plan under docs/plans/** of each repo the queue knows (work_roots plus one level of children). A git worktree carries a copy of docs/plans and gitTop maps it to the main checkout, so one node per (canonical repo, stem) survives: an archived or closed copy beats an open one, else the newest mtime wins. */
export function loadPlans(cfg: Config): PlanNode[] {
	const best = new Map<string, { node: PlanNode; mtime: number }>();
	for (const repo of repoRoots(cfg.paths.work_roots)) {
		const files: string[] = [];
		walkMd(path.join(repo, "docs/plans"), files);
		for (const file of files) {
			const base = path.basename(file);
			// Progress archives (<stem>-progress.md) and unstamped lists (CANCELLED.md) are not plans.
			if (!STEM.test(base) || base.endsWith("-progress.md")) continue;
			let text: string;
			try {
				text = readFileSync(file, "utf8");
			} catch {
				continue;
			}
			let mtime = 0;
			try {
				mtime = statSync(file).mtimeMs;
			} catch {}
			const archived = file.split(path.sep).includes("archive");
			const status = parsePlan(repo, file, text).status;
			const node: PlanNode = {
				stem: base.slice(0, -3),
				file,
				repo: realish(gitTop(file)?.repo ?? repo),
				parents: [],
				ambiguous: [],
				archived,
				cancelled: status === "cancelled",
				closed: archived || status === "complete" || status === "cancelled",
				closedAt: closeTime(text),
				progress: progressEntries(text),
			};
			const key = `${node.repo}/${node.stem}`;
			const cur = best.get(key);
			if (!cur || (node.closed !== cur.node.closed ? node.closed : mtime > cur.mtime)) best.set(key, { node, mtime });
		}
	}
	const nodes = [...best.values()].map(b => b.node);
	// A Goal parent resolves inside the plan's own repo: the same stem in another repo is a
	// different plan, and joining it by basename alone would merge unrelated products. A stem
	// no local node holds is flagged instead of followed.
	const byStem = new Map<string, PlanNode[]>();
	for (const n of nodes) byStem.set(n.stem, [...(byStem.get(n.stem) ?? []), n]);
	for (const n of nodes) {
		n.parents = [];
		n.ambiguous = [];
		let text = "";
		try {
			text = readFileSync(n.file, "utf8");
		} catch {
			continue;
		}
		const goal = parsePlan(n.repo, n.file, text).goal.join("\n");
		for (const [s, copies] of byStem) {
			if (s !== n.stem && goal.includes(s)) {
				if (copies.some(m => m.repo === n.repo)) n.parents.push(s);
				else n.ambiguous.push(s);
			}
		}
	}
	return nodes;
}

/** Connected chains: B joins A when B's Goal names A's stem and both live in one repo; the root is the oldest member. Nodes are keyed by canonical repo + stem, so the same stem in two repos is never a join; an edge whose parent the caller dropped, or one that would close a cycle, is not followed. */
export function chains(plans: PlanNode[], selfRepo: string | null): Chain[] {
	if (selfRepo !== null) selfRepo = realish(selfRepo);
	const key = (p: PlanNode): string => `${p.repo}/${p.stem}`;
	const up = new Map<string, string>();
	const find = (k: string): string => {
		let root = k;
		while (up.get(root) !== root) root = up.get(root)!;
		return root;
	};
	for (const p of plans) up.set(key(p), key(p));
	for (const p of plans)
		for (const parent of p.parents) {
			const pk = `${p.repo}/${parent}`;
			if (!up.has(pk) || find(pk) === key(p)) continue;
			up.set(key(p), pk);
		}
	const members = new Map<string, PlanNode[]>();
	for (const p of plans) {
		const root = find(key(p));
		members.set(root, [...(members.get(root) ?? []), p]);
	}
	const out: Chain[] = [];
	for (let group of members.values()) {
		group = group.toSorted((a, b) => (a.stem < b.stem ? -1 : 1));
		const closed = group.every(p => p.closed);
		const closedAt = group.reduce<number | null>((best, p) => (p.closedAt !== null && (best === null || p.closedAt > best) ? p.closedAt : best), null);
		out.push({
			stem: group[0]!.stem,
			kind: selfRepo !== null && group[0]!.repo === selfRepo ? "neurastream" : "product",
			repo: group[0]!.repo,
			stems: group.map(p => p.stem),
			fixPlans: group.length - 1,
			closed,
			closedAt,
		});
	}
	return out;
}

export interface Attribution {
	byPlan: Map<string, number>;
	/** Main hours naming no plan key: a subset of `unattributed` (unnamed sub $ is the rest). */
	overhead: number;
	/** Every bucketed Main $ in the window: the denominator of overhead %. */
	mainTotal: number;
	/** $ priced through explicit evidence: a matched episode's or the run's own plan link. */
	direct: number;
	/** $ priced by naming a stem in text (Main hour buckets, a sub's first message). */
	estimated: number;
	/** Every dated $ in the window: direct + estimated + unattributed; unpriced lines add 0. */
	spend: number;
	/** Main $ whose lines carried no readable timestamp: outside every window, kept separate. */
	undated: number;
	/** spend − direct − estimated: bare Main hours (`overhead`) plus subs naming nothing. */
	unattributed: number;
	/** Dated assistant messages in the window whose price was absent (null). */
	missingPrices: number;
}

/** Matches (P2 links), charge keys (P1 repo+stem) and dated Main charges built once over all
 *  runs (plan 20261213_0302 P3); `attributeWindow` applies each [from, to) to them separately. */
export interface PreparedCosts {
	/** Retained, deduplicated attempts shared by every partition. */
	runs: Run[];
	/** Earliest timestamp across retained runs; null when no run history is available. */
	historyFrom: number | null;
	/** Matched episodes (P2 launch evidence), built once. */
	episodes: { id: string; launchStart?: number; plan: string; phase: string; repo: string }[];
	/** Each sub run once: where it enters a window and its charge key — explicit (`direct`) or text-named (`estimated`), else null. */
	subs: { run: Run; enteredAt: number; key: string | null; direct: boolean }[];
	/** Every Main message once; dated ones bucket per hour at window time. */
	main: { ts: number | null; cost: number | null; text: string; unpriced: boolean }[];
	/** Bare stem → cost key, resolved once for Main hour splitting. */
	keyOf: Map<string, string>;
}

/** Earliest timestamp across retained runs and dated messages; null when none exists. */
function historyStart(runs: Run[]): number | null {
	let min: number | null = null;
	const take = (t: number | null | undefined): void => {
		if (typeof t === "number" && Number.isFinite(t) && (min === null || t < min)) min = t;
	};
	for (const r of runs) {
		take(r.startedAt);
		take(r.lastWriteAt);
		for (const m of r.messages) take(m.ts);
	}
	return min;
}

/** Parse a plan stem's `YYYYMMDD_HHMM_` prefix as local unix seconds, or null if unparseable. */
function stemTime(stem: string): number | null {
	const m = stem.match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})_/);
	if (!m) return null;
	return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime() / 1000;
}

/** Finds the stems a text names, in order of first mention. Dated stems are looked up at each date stamp: one pass per text, not one per stem. */
export function stemFinder(stems: Iterable<string>): (text: string) => string[] {
	const dated = new Map<string, string[]>();
	const undated: string[] = [];
	for (const s of stems) {
		const stamp = /^\d{8}_\d{4}_/.exec(s)?.[0];
		if (stamp === undefined) undated.push(s);
		else dated.set(stamp, [...(dated.get(stamp) ?? []), s]);
	}
	return text => {
		const hits = new Map<string, number>();
		for (const m of text.matchAll(/(?=(\d{8}_\d{4}_))/g))
			for (const s of dated.get(m[1]!) ?? []) if (!hits.has(s) && text.startsWith(s, m.index)) hits.set(s, m.index);
		for (const s of undated) {
			const at = text.indexOf(s);
			if (at >= 0) hits.set(s, at);
		}
		return [...hits].toSorted((a, b) => a[1] - b[1]).map(([s]) => s);
	};
}

/**
 * A Main hour's cost splits evenly over the plan keys that hour's messages name (none →
 * overhead). A sub run's cost follows its matched episode's explicit plan (direct), falling
 * back to its first user message's stems (estimated) when no plan evidence exists. A Main
 * message without ts is not bucketable and counts nowhere but `undated`.
 * Keys are `repo/stem` and must carry unique stems: which repo a bare mention belongs to is
 * the caller's resolution, not a text match.
 */
export function prepareCosts(runs: Run[], keys: string[], events: EpisodeScoreEvent[] = [], sharedEpisodes?: Episode[]): PreparedCosts {
	const listed = new MultiRunSource([{ listRuns: () => runs, mainSession: () => null }]).listRuns(0);
	const episodes = (sharedEpisodes ?? buildEpisodes(listed, events, [], 0, true)).map(episode => ({
		id: episode.runId, launchStart: episode.launchStart, plan: episode.plan, phase: episode.phase, repo: episode.repo,
	}));
	const keyOf = new Map<string, string>();
	for (const k of keys) keyOf.set(k.slice(k.lastIndexOf("/") + 1), k);
	const stemsIn = stemFinder(keyOf.keys());
	const main: PreparedCosts["main"] = [];
	const subs: PreparedCosts["subs"] = [];
	for (const run of listed) {
		if (run.kind === "main") {
			for (const m of run.messages) main.push({ ts: m.ts, cost: m.cost, text: m.text, unpriced: m.role === "assistant" && m.cost === null });
			continue;
		}
		const first = run.messages.find(m => m.role === "user");
		const episode = matchRunEvidence(episodes, { agent: run.id, launchStart: run.launchStart, plan: run.plan, phase: run.phase });
		const explicit = episode?.plan ? `${episode.repo}/${path.basename(episode.plan, ".md")}` : undefined;
		const named = !explicit && first ? stemsIn(first.text)[0] : undefined;
		const key = explicit ? (keys.includes(explicit) ? explicit : undefined) : named ? keyOf.get(named) : undefined;
		subs.push({ run, enteredAt: first?.ts ?? run.startedAt ?? run.lastWriteAt, key: key ?? null, direct: key !== undefined && explicit !== undefined });
	}
	return { runs: listed, historyFrom: historyStart(listed), episodes, subs, main, keyOf };
}

/** Apply one window to charges prepared once: direct + estimated + unattributed === spend, with
 *  bare Main hours (`overhead`) a subset of unattributed and undated Main $ kept separate. */
export function attributeWindow(prep: PreparedCosts, from: number, to: number): Attribution {
	const inWindow = (t: number) => t >= from && t < to;
	const byPlan = new Map<string, number>();
	const add = (key: string, v: number): void => { byPlan.set(key, (byPlan.get(key) ?? 0) + v); };
	const hours = new Map<number, { cost: number; text: string }>();
	let overhead = 0;
	let unnamedSubs = 0;
	let mainTotal = 0;
	let direct = 0;
	let estimated = 0;
	let spend = 0;
	let undated = 0;
	let missingPrices = 0;
	for (const m of prep.main) {
		const cost = m.cost ?? 0;
		if (m.ts === null) {
			undated += cost;
			continue;
		}
		if (!inWindow(m.ts)) continue;
		if (m.unpriced) missingPrices += 1;
		spend += cost;
		mainTotal += cost;
		const bucket = Math.floor(m.ts / HOUR) * HOUR;
		const h = hours.get(bucket) ?? { cost: 0, text: "" };
		h.cost += cost;
		h.text += `\n${m.text}`;
		hours.set(bucket, h);
	}
	for (const s of prep.subs) {
		if (!inWindow(s.enteredAt)) continue;
		spend += s.run.cost;
		if (s.key === null) unnamedSubs += s.run.cost;
		else {
			add(s.key, s.run.cost);
			if (s.direct) direct += s.run.cost;
			else estimated += s.run.cost;
		}
	}
	const stemsIn = stemFinder(prep.keyOf.keys());
	for (const h of hours.values()) {
		const named = stemsIn(h.text);
		if (!named.length) overhead += h.cost;
		else
			for (const s of named) {
				add(prep.keyOf.get(s)!, h.cost / named.length);
				estimated += h.cost / named.length;
			}
	}
	return { byPlan, overhead, mainTotal, direct, estimated, spend, undated, unattributed: overhead + unnamedSubs, missingPrices };
}

/** The ledger attribution for one [from, to) window over charges built for these runs and keys. */
export function attributeCosts(runs: Run[], keys: string[], from: number, to: number, events: EpisodeScoreEvent[] = []): Attribution {
	return attributeWindow(prepareCosts(runs, keys, events), from, to);
}

export interface ChainRow {
	stem: string;
	kind: "product" | "neurastream";
	plans: number;
	fixPlans: number;
	total: number;
	first: number;
	closedAt: number;
}

export interface KindSummary {
	kind: "product" | "neurastream";
	finished: number;
	perDay: number;
	perFeature: number | null;
	firstPass: number | null;
	overheadPct: number | null;
	openChains: number;
	openSunk: number;
}

/** Why a cost report's history is incomplete, one phrase per gap; the CLI and Results tab both print these. */
export function incompleteReasons(c: { historyFrom: number | null; missingPrices: number; unknownBeginnings: number }): string[] {
	const reasons: string[] = [];
	if (c.historyFrom === null) reasons.push("no retained run history");
	if (c.missingPrices > 0) reasons.push(`${c.missingPrices} unpriced message(s)`);
	if (c.unknownBeginnings > 0) reasons.push(`${c.unknownBeginnings} chain(s) with unknown beginning`);
	return reasons;
}

export interface CostCoverage {
	/** Earliest timestamp across retained runs; null when no run history is available. */
	historyFrom: number | null;
	/** Finished chains in [from, to) whose root stem predates retained run history (or when historyFrom is null). */
	unknownBeginnings: number;
	/** Dated assistant messages before `to` whose price was absent (null). */
	missingPrices: number;
	/** Windowed [from, to) attribution breakdown. */
	direct: number;
	estimated: number;
	unattributed: number;
	overhead: number;
	spend: number;
	undated: number;
	/** Separate totals: finished product chains (< to), finished maintenance chains (< to), and windowed overhead. */
	totals: {
		product: number;
		maintenance: number;
		overhead: number;
	};
}

export interface FeaturesReport {
	days: number;
	from: number;
	to: number;
	rows: ChainRow[];
	summaries: KindSummary[];
	coverage?: CostCoverage;
}

const KINDS = ["product", "neurastream"] as const;

/** Chains, cost keys and dated charges prepared once for every window a report sums
 *  (plan 20261213_0302 P3): the release loop builds this one, not per before/after side. */
export interface PreparedLedger {
	plans: PlanNode[];
	chains: Chain[];
	stemKey: Map<string, string>;
	costs: PreparedCosts;
}

/** Chains and charges once: `featuresReport` sums each window over the same prepared ledger. */
export function prepareLedger(runs: Run[], plans: PlanNode[], selfRepo: string | null, events: EpisodeScoreEvent[] = [], sharedEpisodes?: Episode[]): PreparedLedger {
	if (selfRepo !== null) selfRepo = realish(selfRepo);
	const all = chains(plans, selfRepo);
	// One cost key per stem: a stem several repos hold prices the self repo's copy, else the
	// lexicographically first repo's; the other copies stay unpriced so costs never merge
	// across repos by basename alone.
	const stemKey = new Map<string, string>();
	for (const c of all)
		for (const s of c.stems) {
			const k = `${c.repo}/${s}`;
			const cur = stemKey.get(s);
			const curRepo = cur === undefined ? "" : cur.slice(0, cur.lastIndexOf("/"));
			if (cur === undefined || (selfRepo !== null && c.repo === selfRepo && curRepo !== selfRepo) || (curRepo !== selfRepo && c.repo < curRepo)) stemKey.set(s, k);
		}
	return { plans, chains: all, stemKey, costs: prepareCosts(runs, [...stemKey.values()], events, sharedEpisodes) };
}

/** One row per finished chain closed in [from, to), summing retained attempts before `to` (including pre-window work), plus a per-kind summary with windowed overhead. A closed chain with no dated Progress entry has no place in a window and is left out. `ledger` reuses chains and charges prepared once. */
export function featuresReport(runs: Run[], plans: PlanNode[], selfRepo: string | null, from: number, to: number, ledger?: PreparedLedger): FeaturesReport {
	const days = (to - from) / DAY;
	const prep = ledger ?? prepareLedger(runs, plans, selfRepo);
	const attWindow = attributeWindow(prep.costs, from, to);
	const attTo = attributeWindow(prep.costs, -Infinity, to);
	const all = prep.chains;
	const chainCost = (c: Chain) => c.stems.reduce((sum, s) => sum + (attTo.byPlan.get(`${c.repo}/${s}`) ?? 0), 0);
	const rows: ChainRow[] = all
		.filter(c => c.closed && c.closedAt !== null && c.closedAt >= from && c.closedAt < to)
		.map(c => ({
			stem: c.stem,
			kind: c.kind,
			plans: c.stems.length,
			fixPlans: c.fixPlans,
			total: chainCost(c),
			first: attTo.byPlan.get(`${c.repo}/${c.stem}`) ?? 0,
			closedAt: c.closedAt!,
		}))
		.toSorted((a, b) => a.closedAt - b.closedAt);
	const summaries = KINDS.map(kind => {
		const mine = rows.filter(r => r.kind === kind);
		const finished = mine.length;
		const total = mine.reduce((s, r) => s + r.total, 0);
		const first = mine.reduce((s, r) => s + r.first, 0);
		const open = all.filter(c => !c.closed && c.kind === kind && chainCost(c) > 0);
		return {
			kind,
			finished,
			perDay: finished / days,
			perFeature: finished > 0 ? total / finished : null,
			firstPass: finished > 0 ? first / finished : null,
			overheadPct: attWindow.mainTotal > 0 ? (attWindow.overhead / attWindow.mainTotal) * 100 : null,
			openChains: open.length,
			openSunk: open.reduce((s, c) => s + chainCost(c), 0),
		};
	});
	const historyFrom = prep.costs.historyFrom;
	const unknownBeginnings = rows.filter(r => {
		if (historyFrom === null) return true;
		const t = stemTime(r.stem);
		return t !== null && t < historyFrom;
	}).length;
	const coverage: CostCoverage = {
		historyFrom,
		unknownBeginnings,
		missingPrices: attTo.missingPrices,
		direct: attWindow.direct,
		estimated: attWindow.estimated,
		unattributed: attWindow.unattributed,
		overhead: attWindow.overhead,
		spend: attWindow.spend,
		undated: attWindow.undated,
		totals: {
			product: rows.filter(r => r.kind === "product").reduce((s, r) => s + r.total, 0),
			maintenance: rows.filter(r => r.kind === "neurastream").reduce((s, r) => s + r.total, 0),
			overhead: attWindow.overhead,
		},
	};
	return { days, from, to, rows, summaries, coverage };
}

/** A closure's time is archive-commit time, not a mutable Progress stamp or forge merge. */
export interface VerifiedClose {
	key: string;
	ts: number | null;
	reason: string | null;
	commits: string[];
}

/** Read local proof once per canonical repo/plan; no fetch, worktree mutation, or squash guess. */
export function verifiedCloses(plans: PlanNode[], events: EpisodeScoreEvent[]): VerifiedClose[] {
	const repos = new Map<string, { base: string | null; rows: string[][]; reason: string | null }>();
	const proof = new Map<string, VerifiedClose>();
	for (const plan of plans) {
		const repo = realish(plan.repo), key = `${repo}/${plan.stem}`;
		if (proof.has(key)) continue;
		let history = repos.get(repo);
		if (!history) {
			const shallow = gitOut(repo, "rev-parse", "--is-shallow-repository");
			const heads = gitOut(repo, "for-each-ref", "--format=%(symref)", "refs/remotes");
			const defaults = [...new Set(heads.out.split("\n").filter(s => s.startsWith("refs/remotes/")))];
			const base = heads.ok && defaults.length === 1 ? defaults[0]! : null;
			const log = base ? gitOut(repo, "log", base, "--format=%H%x09%ct%x09%s") : null;
			const reason = !shallow.ok || shallow.out !== "false" ? "missing or shallow local history" :
				!base ? "unknown or conflicting remote-default ref" : !log?.ok ? "local default history unavailable" : null;
			history = { base, rows: reason ? [] : log!.out.split("\n").map(l => l.split("\t")), reason };
			repos.set(repo, history);
		}
		let close: VerifiedClose = { key, ts: null, reason: history.reason ?? "no qualifying archive/accepted commit proof", commits: [] };
		const subject = `chore(plans): archive ${plan.stem}.md (done check passed)`;
		for (const [sha, stamp, title] of history.rows) {
			if (title !== subject || !sha || !Number.isFinite(Number(stamp))) continue;
			const files = gitOut(repo, "diff-tree", "--no-commit-id", "--name-only", "-r", sha);
			const archives = files.out.split("\n").filter(f => f.startsWith("docs/plans/archive/") && path.basename(f) === `${plan.stem}.md`);
			if (!files.ok || archives.length !== 1 || !files.out.split("\n").includes(`docs/plans/${plan.stem}.md`) ||
				!gitOut(repo, "cat-file", "-e", `${sha}^:docs/plans/${plan.stem}.md`).ok ||
				gitOut(repo, "cat-file", "-e", `${sha}^:${archives[0]}`).ok) continue;
			const content = gitOut(repo, "show", `${sha}:${archives[0]}`);
			if (!content.ok || !/^Status:\s*complete\s*$/m.test(content.out) || /^Status:\s*cancelled\s*$/m.test(content.out)) continue;
			const phaseText = content.out.split(/^## Phases\s*$/m)[1]?.split(/^## /m)[0] ?? "";
			const phases = [...phaseText.matchAll(/^- \[([ xX])\]/gm)];
			if (phases.length === 0 || phases.some(p => p[1] === " ")) continue;
			const ts = Number(stamp);
			const accepted = events.filter(e => e.type === "accept" && typeof e.plan === "string" &&
				canonicalPlan(e.plan) === canonicalPlan(plan.file) && typeof e.ts === "number" && e.ts <= ts &&
				Array.isArray(e.commits) && e.commits.length > 0);
			const declared = accepted.flatMap(e => e.commits as unknown[]);
			if (declared.some(s => typeof s !== "string" || !/^[0-9a-f]{7,40}$/.test(s))) continue;
			const commits = [...new Set(declared as string[])].toSorted();
			if (!commits.length || commits.some(c => !gitOut(repo, "merge-base", "--is-ancestor", c, sha).ok ||
				!gitOut(repo, "merge-base", "--is-ancestor", c, history.base!).ok)) continue;
			if (close.ts === null || ts < close.ts) close = { key, ts, reason: null, commits };
		}
		proof.set(key, close);
	}
	return [...proof.values()].toSorted((a, b) => a.key.localeCompare(b.key));
}

export interface ReplayResultsInput {
	runs: Run[];
	episodes: Episode[];
	ledger: PreparedLedger;
	timelines: ChainTimeline[];
	byRun: Map<Run, EpisodeScoreEvent[]>;
	runPlans: Map<Run, string>;
	byEpisode: Map<string, EpisodeScoreEvent[]>;
	closures: VerifiedClose[];
	labels: EpisodeLabel[];
}

/** Replay shares retained runs, attempts, cost preparation, timelines and local proof across nights. */
export function prepareReplayResults(runs: Run[], plans: PlanNode[], events: EpisodeScoreEvent[], incidents: IncidentView[], selfRepo: string | null, labels: EpisodeLabel[] = []): ReplayResultsInput {
	const retained = new MultiRunSource([{ listRuns: () => runs, mainSession: () => null }]).listRuns(0);
	const episodes = buildEpisodes(retained, events, [], 0, true);
	const ledger = prepareLedger(retained, plans, selfRepo, events, episodes);
	const timelines = ledger.chains.map(c => chainTimeline(c, plans, { runs: retained, episodes, scoreEvents: events, incidents }));
	const byRun = new Map<Run, EpisodeScoreEvent[]>();
	const subs = retained.filter(r => r.kind === "sub");
	for (const event of events) {
		const run = matchRunEvidence(subs, event);
		if (!run) continue;
		const list = byRun.get(run) ?? [];
		list.push({ ...event, ...(Array.isArray(event.fixes) ? {
			fixes: event.fixes.filter((p): p is string => typeof p === "string").map(canonicalPlan),
		} : {}) });
		byRun.set(run, list);
	}
	const runPlans = new Map(retained.map(run => [run, canonicalPlan(run.plan ?? "")]));
	const byEpisode = new Map<string, EpisodeScoreEvent[]>(episodes.map(ep => {
		const run = matchRunEvidence(subs, { agent: ep.runId, launchStart: ep.launchStart, plan: ep.plan, phase: ep.phase });
		return [ep.id, run ? byRun.get(run) ?? [] : []];
	}));
	return { runs: retained, episodes, ledger, timelines, byRun, runPlans, byEpisode, closures: verifiedCloses(plans, events), labels };
}

/** Apply a half-open night, keeping historical outcomes separate from current worker status. */
export function replayResults(prep: ReplayResultsInput, w: { from: number; to: number }) {
	const delivered = prep.closures.filter(c => c.ts !== null && c.ts < w.to);
	const keys = new Set(delivered.map(c => c.key));
	const inNight = (ts: number | null): boolean => ts !== null && ts >= w.from && ts < w.to;
	const validations = new Set<string>();
	for (const [run, events] of prep.byRun) for (const e of events) {
		if (e.type === "validate" && typeof e.ts === "number" && inNight(e.ts)) validations.add(JSON.stringify([run.id, run.launchStart ?? run.startedAt]));
	}
	const regressions = new Set<string>(), ambiguous = new Set<string>();
	for (const timeline of prep.timelines) for (const e of timeline.events) {
		if (!inNight(e.ts)) continue;
		const close = delivered.find(c => c.key === `${realish(e.repo)}/${e.stem}`);
		if (!close || close.ts! > e.ts!) continue;
		if (e.source === "fix" && e.confidence === "recorded") regressions.add(`${e.source}:${e.id}`);
		else if (e.source === "incident" && e.confidence === "ambiguous") ambiguous.add(`${e.source}:${e.id}`);
	}
	for (const [run, events] of prep.byRun) for (const e of events) {
		if (typeof e.ts !== "number" || !inNight(e.ts) || !Array.isArray(e.fixes)) continue;
		const at = e.ts;
		for (const fixed of e.fixes) {
			if (typeof fixed !== "string") continue;
			const plan = fixed, slash = plan.indexOf("/docs/plans/");
			const key = slash < 0 ? "" : `${plan.slice(0, slash)}/${path.basename(plan, ".md")}`;
			if (keys.has(key) && delivered.some(c => c.key === key && c.ts! <= at)) regressions.add(`fixes:${run.id}@${run.launchStart}:${key}:${at}`);
		}
	}
	const good = new Set<string>();
	for (const label of prep.labels.toSorted((a, b) => a.ts - b.ts)) {
		if (label.ts >= w.to) continue;
		if (label.label === "good") { good.add(label.episode); continue; }
		if (label.label !== "bad") continue;
		if (good.has(label.episode) && inNight(label.ts) && delivered.some(c => c.ts! <= label.ts &&
			(prep.byEpisode.get(label.episode) ?? []).some(e => e.type === "accept" && typeof e.ts === "number" &&
				e.ts <= label.ts && Array.isArray(e.commits) && e.commits.some((commit: unknown) => typeof commit === "string" && c.commits.includes(commit))))) {
			regressions.add(`label:${label.episode}:${label.ts}`);
		}
		good.delete(label.episode);
	}
	const costs = attributeWindow(prep.ledger.costs, w.from, w.to);
	const outcomeCosts = { accepted: 0, abandoned: 0, failed: 0, pending: 0, unknown: 0 };
	const acceptedPlanPhases = new Set<string>();
	for (const [run, evidence] of prep.byRun) {
		if (evidence.some(e => e.type === "accept" && typeof e.ts === "number" && e.ts < w.to &&
			Array.isArray(e.commits) && e.commits.length > 0)) {
			acceptedPlanPhases.add(JSON.stringify([prep.runPlans.get(run), run.phase ?? ""]));
		}
	}
	let failedAttemptCost = 0;
	for (const sub of prep.ledger.costs.subs) {
		if (!inNight(sub.enteredAt)) continue;
		const events = (prep.byRun.get(sub.run) ?? []).filter(e => typeof e.ts === "number" && Number.isFinite(e.ts) && e.ts < w.to);
		const accepted = events.some(e => e.type === "validate" || (e.type === "accept" && Array.isArray(e.commits) && e.commits.length > 0));
		const failed = events.some(e => e.type === "reject" || e.type === "failure" || e.type === "exhausted") ||
			(sub.run.status === "died" && typeof sub.run.endedAt === "number" && sub.run.endedAt < w.to);
		if (failed) failedAttemptCost += sub.run.cost;
		const plan = prep.runPlans.get(sub.run);
		const replacement = plan && acceptedPlanPhases.has(JSON.stringify([plan, sub.run.phase ?? ""]));
		const abandoned = !replacement && events.some(e => e.type === "discard" || e.type === "cancel");
		const pending = typeof sub.run.startedAt === "number" && sub.run.startedAt < w.to && sub.run.lastWriteAt >= w.to &&
			(sub.run.endedAt === null || sub.run.endedAt >= w.to);
		outcomeCosts[accepted ? "accepted" : abandoned ? "abandoned" : failed ? "failed" : pending ? "pending" : "unknown"] += sub.run.cost;
	}
	return {
		closures: prep.closures.filter(c => inNight(c.ts)).length, validations: validations.size,
		unknownClosures: prep.closures.filter(c => c.ts === null).length,
		closureUnknownReasons: [...new Set(prep.closures.flatMap(c => c.reason ? [c.reason] : []))].toSorted(),
		regressions: regressions.size, ambiguousRegressions: ambiguous.size, costs, outcomeCosts, failedAttemptCost,
		historyFrom: prep.ledger.costs.historyFrom,
		unknownBeginnings: prep.ledger.chains.filter(c => {
			const start = stemTime(c.stem);
			return start === null || prep.ledger.costs.historyFrom === null || start < prep.ledger.costs.historyFrom;
		}).length,
	};
}


// Activity is a partition of the existing ledger, not a second billing model.
export const ACTIVITY_CATEGORIES = ["routine-compliance", "verification", "implementation", "investigation", "steering", "unknown"] as const;
export type ActivityCategory = typeof ACTIVITY_CATEGORIES[number];
export type ActivityConfidence = "recorded" | "estimated" | "unknown";
export interface ActivityShare {
	category: ActivityCategory;
	share: number;
	confidence: ActivityConfidence;
}
export interface ActivityUnit {
	ts: number | null;
	cost: number | null;
	shares: ActivityShare[];
	assistant: boolean;
	wasteShare: number;
}
export interface ActivityCall {
	ts: number | null;
	category: ActivityCategory;
	wasted: boolean;
}
export interface ActivityAttempt {
	run: Run;
	enteredAt: number | null;
	key: string | null;
	/** The run's trace holds events; the events themselves are never kept. */
	traced: boolean;
	calls: ActivityCall[];
	units: ActivityUnit[];
	reasons: string[];
}
export interface PreparedActivity {
	ledger: PreparedLedger;
	attempts: ActivityAttempt[];
	nominal: { ts: number | null; cost: number | null; shares: ActivityShare[] }[];
	nominalCurrency: string;
	recoveryKeys: Set<string>;
}
const UNKNOWN_ACTIVITY: ActivityShare[] = [{ category: "unknown", share: 1, confidence: "unknown" }];

/** Classify one structural operation; prose, outcomes and opaque shell code are not evidence. */
export function toolActivity(cfg: Config, event: TraceEvent, role?: string): ActivityCategory {
	const tool = event.tool ?? "";
	let operation: string[] = [tool];
	if (cfg.guards.shell_tools.includes(tool)) {
		const command = event.args?.command;
		if (typeof command !== "string") return "unknown";
		let redirected = false;
		const segments = splitShell(command, () => { redirected = true; });
		if (redirected || segments.length !== 1 || segments[0]!.bodies.length) return "unknown";
		const words = segments[0]!.words;
		if (words.some(w => /[$`]/.test(w.raw))) return "unknown";
		operation = words.map(w => w.text);
		if (path.basename(operation[0] ?? "") === path.basename(cfg.brief.heavy_path)) {
			if (operation[3] !== "--" || operation.length < 5) return "unknown";
			operation = operation.slice(4);
		}
	}
	const bin = path.basename(operation[0] ?? "");
	const command = bin === "neurastream" ? operation[1] ?? "" : bin;
	if (["main-start", "brief-lint", "queue-check", "wip-check", "machine-guard"].includes(command) ||
		(bin === "neurastream" && command === "guard")) return "routine-compliance";
	if (bin === "bun" && (operation[1] === "test" || (operation[1] === "run" && ["typecheck", "lint"].includes(operation[2] ?? "")))) return "verification";
	if (cfg.guards.write_tools.includes(tool)) return "implementation";
	if (cfg.guards.read_tools.includes(tool)) return "investigation";
	if (role === "planner" || role === "reviewer") return "investigation";
	if (["task", "wait"].includes(tool) || ["agent-score", "agent-ledger", "queue-close", "queue-cancel", "queue-finished", "queue-trim"].includes(command)) return "steering";
	return "unknown";
}

/** Prepare charge units and original full-trace waste ordinals once, using exact message identities. `traces` is asked once per run, so a caller can read each run's events on demand. */
export function prepareActivity(cfg: Config, ledger: PreparedLedger, traces: { get(run: Run): readonly TraceEvent[] | undefined }, inputs: TimelineInputs = {}, unlinkedUsage: readonly TraceEvent[] = []): PreparedActivity {
	const attempts: ActivityAttempt[] = [];
	const nominal: PreparedActivity["nominal"] = [];
	const subs = new Map(ledger.costs.subs.map(s => [s.run, s]));
	for (const run of ledger.costs.runs) {
		const trace = traces.get(run) ?? [];
		const reasons: string[] = [];
		if (!trace.length) reasons.push("missing trace");
		const waste = new Set(runEfficiency(trace, efficiencyRules(cfg)).steps.map(s => s.index));
		const calls: ActivityCall[] = [];
		const groups = new Map<string, TraceEvent[]>();
		const ordinals = new Map<TraceEvent, number>();
		for (const event of trace) {
			if (event.kind === "toolCall") {
				ordinals.set(event, calls.length);
				calls.push({ ts: run.kind === "sub" ? subs.get(run)!.enteredAt : event.ts, category: toolActivity(cfg, event, run.role), wasted: waste.has(calls.length) });
			}
			if ((event.kind === "toolCall" || event.kind === "assistantText") && event.messageKey) {
				const group = groups.get(event.messageKey) ?? [];
				group.push(event);
				groups.set(event.messageKey, group);
			}
		}
		const messages = new Map<string, ActivityShare[]>();
		const wasteShares = new Map<string, number>();
		for (const [key, group] of groups) {
			const tools = group.filter(e => e.kind === "toolCall");
			const shares = new Map<ActivityCategory, number>();
			for (const e of tools) {
				const category = calls[ordinals.get(e)!]!.category;
				shares.set(category, (shares.get(category) ?? 0) + 1 / tools.length);
			}
			const fallback: ActivityCategory = run.role === "planner" || run.role === "reviewer" ? "investigation" : "unknown";
			messages.set(key, tools.length ? [...shares].map(([category, share]) => ({
				category, share, confidence: category === "unknown" ? "unknown" : tools.length > 1 ? "estimated" : "recorded",
			})) : [{ category: fallback, share: 1, confidence: fallback === "unknown" ? "unknown" : "recorded" }]);
			wasteShares.set(key, tools.length ? tools.filter(e => waste.has(ordinals.get(e)!)).length / tools.length : 0);
		}
		const units: ActivityUnit[] = [];
		if (run.kind === "main") {
			const counts = new Map<string, number>();
			for (const m of run.messages) if (m.role === "assistant" && m.messageKey) counts.set(m.messageKey, (counts.get(m.messageKey) ?? 0) + 1);
			for (const m of run.messages) {
				if (m.role !== "assistant" && m.cost === null) continue;
				const exact = m.role === "assistant" && m.messageKey && counts.get(m.messageKey) === 1 && messages.has(m.messageKey);
				if (m.role === "assistant" && !exact) reasons.push("missing or ambiguous message identity");
				units.push({ ts: m.ts, cost: m.cost, shares: exact ? messages.get(m.messageKey!)! : UNKNOWN_ACTIVITY, assistant: m.role === "assistant", wasteShare: exact ? wasteShares.get(m.messageKey!)! : 0 });
				if (m.messageKey && !exact) messages.delete(m.messageKey);
			}
		} else {
			let sum = 0;
			let conflict = false;
			for (const [key, group] of groups) {
				const usages = group.flatMap(e => e.usage ? [e.usage] : []);
				const first = usages[0];
				if (usages.some(u => JSON.stringify(u) !== JSON.stringify(first))) conflict = true;
				const cost = first?.cost ?? null;
				if (cost !== null) sum += cost;
				units.push({ ts: subs.get(run)!.enteredAt, cost, shares: messages.get(key)!, assistant: true, wasteShare: wasteShares.get(key)! });
			}
			if (conflict || sum > run.cost + 1e-9) {
				reasons.push(conflict ? "conflicting group usage" : "trace valuation exceeds ledger");
				units.length = 0;
				units.push({ ts: subs.get(run)!.enteredAt, cost: run.cost, shares: UNKNOWN_ACTIVITY, assistant: false, wasteShare: 0 });
			} else {
				const residual = Math.max(0, run.cost - sum);
				if (residual > 0) {
					reasons.push("unjoined residual valuation");
					units.push({ ts: subs.get(run)!.enteredAt, cost: residual, shares: UNKNOWN_ACTIVITY, assistant: false, wasteShare: 0 });
				}
			}
		}
		// After the units: ambiguous keys have left `messages` by now, so their usage stays unknown.
		for (const e of trace) {
			if (e.kind !== "usage" || !e.usage) continue;
			nominal.push({
				ts: e.ts, cost: e.model ? nominalCost(e.model, e.usage, cfg.traces.provider.prices) : null,
				shares: e.messageKey ? messages.get(e.messageKey) ?? UNKNOWN_ACTIVITY : UNKNOWN_ACTIVITY,
			});
		}
		attempts.push({ run, enteredAt: subs.get(run)?.enteredAt ?? null, key: subs.get(run)?.key ?? null, traced: trace.length > 0, calls, units, reasons: [...new Set(reasons)] });
	}
	for (const e of unlinkedUsage) if (e.kind === "usage" && e.usage) nominal.push({
		ts: e.ts, cost: e.model ? nominalCost(e.model, e.usage, cfg.traces.provider.prices) : null, shares: UNKNOWN_ACTIVITY,
	});
	const recoveryKeys = new Set<string>();
	for (const incident of inputs.incidents ?? []) {
		const res = incident.resolution;
		if (res && (res.type === "plan" || res.type === "fixed")) {
			const repo = repoOfPlan(res.plan);
			if (repo) recoveryKeys.add(`${realish(repo)}/${stemOfPlan(res.plan)}`);
		}
	}
	return { ledger, attempts, nominal, nominalCurrency: cfg.quota.nominal_currency, recoveryKeys };
}

export interface ActivityBucket {
	category: ActivityCategory;
	calls: number;
	recorded: number;
	nominal: number | null;
	callShare: number | null;
	recordedShare: number | null;
	nominalShare: number | null;
}
/** Numeric-only cache contract. Repository/outcome/waste overlays must never be added to activity. */
export interface ActivityWindow {
	from: number;
	to: number;
	buckets: ActivityBucket[];
	calls: number;
	recorded: number;
	nominal: number | null;
	nominalCurrency: string;
	undated: { recorded: number; calls: number; assistantUnits: number };
	ownership: { direct: number; estimated: number; unattributed: number; overhead: number };
	confidence: Record<ActivityConfidence, { units: number; recorded: number }>;
	coverage: {
		historyFrom: number | null;
		retainedAttempts: number;
		attempts: number;
		traceCoveredAttempts: number;
		assistantUnits: number;
		pricedUnits: number;
		missingUnits: number;
		nominalPriced: number;
		nominalMissing: number;
		nominalUndated: number;
		reasons: Record<string, number>;
	};
	overlays: {
		repository: { product: number; maintenance: number; unknown: number };
		abandoned: number;
		abandonmentUnknown: number;
		recovery: number;
		recoveryUnknown: number;
		waste: { calls: number; recorded: number };
	};
}

/** Apply [from,to) without rescanning traces: sub valuation/calls use entry time, nominal uses event time. */
export function activityWindow(prep: PreparedActivity, from: number, to: number): ActivityWindow {
	const inside = (t: number | null): boolean => t !== null && t >= from && t < to;
	const att = attributeWindow(prep.ledger.costs, from, to);
	const buckets: ActivityBucket[] = ACTIVITY_CATEGORIES.map(category => ({ category, calls: 0, recorded: 0, nominal: null, callShare: null, recordedShare: null, nominalShare: null }));
	const byCategory = new Map(buckets.map(b => [b.category, b]));
	const result: ActivityWindow = {
		from, to, buckets, calls: 0, recorded: att.spend, nominal: null, nominalCurrency: prep.nominalCurrency,
		undated: { recorded: att.undated, calls: 0, assistantUnits: 0 },
		ownership: { direct: att.direct, estimated: att.estimated, unattributed: att.unattributed, overhead: att.overhead },
		confidence: { recorded: { units: 0, recorded: 0 }, estimated: { units: 0, recorded: 0 }, unknown: { units: 0, recorded: 0 } },
		coverage: { historyFrom: prep.ledger.costs.historyFrom, retainedAttempts: prep.attempts.length, attempts: 0, traceCoveredAttempts: 0,
			assistantUnits: 0, pricedUnits: 0, missingUnits: 0, nominalPriced: 0, nominalMissing: 0, nominalUndated: 0, reasons: {} },
		overlays: { repository: { product: 0, maintenance: 0, unknown: 0 }, abandoned: 0, abandonmentUnknown: 0, recovery: 0, recoveryUnknown: 0, waste: { calls: 0, recorded: 0 } },
	};
	const kinds = new Map<string, "product" | "maintenance">();
	const stemCopies = new Map<string, number>();
	for (const c of prep.ledger.chains) for (const stem of c.stems) {
		kinds.set(`${c.repo}/${stem}`, c.kind === "neurastream" ? "maintenance" : "product");
		stemCopies.set(stem, (stemCopies.get(stem) ?? 0) + 1);
	}
	const cancelled = new Set(prep.ledger.plans.filter(p => p.cancelled).map(p => `${p.repo}/${p.stem}`));
	const hourKeys = new Map<number, Set<string>>();
	const stemsIn = stemFinder(prep.ledger.costs.keyOf.keys());
	for (const message of prep.ledger.costs.main) {
		if (!inside(message.ts)) continue;
		const hour = Math.floor(message.ts! / HOUR);
		const keys = hourKeys.get(hour) ?? new Set<string>();
		for (const stem of stemsIn(message.text)) keys.add(stemCopies.get(stem) === 1 ? prep.ledger.costs.keyOf.get(stem)! : "");
		hourKeys.set(hour, keys);
	}
	for (const attempt of prep.attempts) {
		const active = attempt.run.kind === "sub" ? inside(attempt.enteredAt) : attempt.run.messages.some(m => inside(m.ts));
		if (active) {
			result.coverage.attempts++;
			if (attempt.traced) result.coverage.traceCoveredAttempts++;
			for (const reason of attempt.reasons) result.coverage.reasons[reason] = (result.coverage.reasons[reason] ?? 0) + 1;
		}
		for (const call of attempt.calls) {
			if (call.ts === null) { result.undated.calls++; continue; }
			if (!inside(call.ts)) continue;
			result.calls++;
			byCategory.get(call.category)!.calls++;
			if (call.wasted) result.overlays.waste.calls++;
		}
		for (const unit of attempt.units) {
			if (unit.ts === null) {
				if (unit.assistant) result.undated.assistantUnits++;
				continue;
			}
			if (!inside(unit.ts)) continue;
			if (unit.assistant) {
				result.coverage.assistantUnits++;
				if (unit.cost === null) result.coverage.missingUnits++;
				else result.coverage.pricedUnits++;
			}
			const confidence: ActivityConfidence = unit.shares.some(s => s.confidence === "estimated") ? "estimated" :
				unit.shares.some(s => s.confidence === "unknown") ? "unknown" : "recorded";
			result.confidence[confidence].units++;
			result.confidence[confidence].recorded += unit.cost ?? 0;
			for (const share of unit.shares) byCategory.get(share.category)!.recorded += (unit.cost ?? 0) * share.share;
			result.overlays.waste.recorded += (unit.cost ?? 0) * unit.wasteShare;
			const keys = attempt.run.kind === "sub" ? new Set(attempt.key ? [attempt.key] : []) : hourKeys.get(Math.floor(unit.ts / HOUR));
			const key = keys?.size === 1 ? [...keys][0] : undefined;
			const kind = key ? kinds.get(key) ?? "unknown" : "unknown";
			result.overlays.repository[kind] += unit.cost ?? 0;
			if (key && cancelled.has(key)) result.overlays.abandoned += unit.cost ?? 0;
			if ((key && prep.recoveryKeys.has(key)) || (attempt.run.fixes?.length ?? 0) > 0) result.overlays.recovery += unit.cost ?? 0;
		}
	}
	for (const unit of prep.nominal) {
		if (unit.ts === null) { result.coverage.nominalUndated++; continue; }
		if (!inside(unit.ts)) continue;
		if (unit.cost === null) { result.coverage.nominalMissing++; continue; }
		result.coverage.nominalPriced++;
		result.nominal = (result.nominal ?? 0) + unit.cost;
		for (const share of unit.shares) {
			const bucket = byCategory.get(share.category)!;
			bucket.nominal = (bucket.nominal ?? 0) + unit.cost * share.share;
		}
	}
	for (const bucket of buckets) {
		bucket.callShare = result.calls ? bucket.calls / result.calls : null;
		bucket.recordedShare = result.recorded ? bucket.recorded / result.recorded : null;
		if (result.nominal !== null && bucket.nominal === null) bucket.nominal = 0;
		bucket.nominalShare = result.nominal ? (bucket.nominal ?? 0) / result.nominal : null;
	}
	result.overlays.abandonmentUnknown = result.recorded - result.overlays.abandoned;
	result.overlays.recoveryUnknown = result.recorded - result.overlays.recovery;
	return result;
}

export interface ActivityComparison {
	cur: ActivityWindow;
	prev: ActivityWindow;
}

/** Adapter-neutral build boundary: one read per trace id, holding one run's events at a time; ambiguous attempts keep nominal usage but no guessed activity join. */
export function collectActivity(cfg: Config, ledger: PreparedLedger, source: TraceSource, inputs: TimelineInputs = {}, traceIds: readonly string[] = []): PreparedActivity {
	const byId = new Map<string, Run[]>();
	for (const run of ledger.costs.runs) {
		const group = byId.get(run.id) ?? [];
		group.push(run);
		byId.set(run.id, group);
	}
	const unlinked: TraceEvent[] = [];
	for (const id of new Set([...byId.keys(), ...traceIds])) {
		if (byId.get(id)?.length === 1) continue;
		for (const e of source.events(id)) if (e.kind === "usage") unlinked.push(e);
	}
	const traces = { get: (run: Run) => byId.get(run.id)!.length === 1 ? source.events(run.id) : undefined };
	return prepareActivity(cfg, ledger, traces, inputs, unlinked);
}

/** Both comparable half-open windows over the same prepared population. */
export function compareActivity(prep: PreparedActivity, now: number, days: number): ActivityComparison {
	const { cur, prev } = windows(now, days);
	return { cur: activityWindow(prep, cur.from, cur.to), prev: activityWindow(prep, prev.from, prev.to) };
}

const activityMoney = (n: number | null): string => n === null ? "n/a" : n.toFixed(6);
const activityPct = (n: number | null): string => n === null ? "n/a" : `${(n * 100).toFixed(1)}%`;

/** Shared human presentation; values are valuations, not apportioned invoices or causal savings. */
export function activityLines(view: ActivityComparison): string[] {
	const lines = [
		"Activity / orchestration overhead (current → prior)",
		"Recorded: Main message dates; sub-entry basis (whole retained attempt, not event-time billing). Nominal: usage event dates; traces.provider.prices, not invoices.",
		"| activity | calls (share) current → prior | recorded valuation (share) current → prior | nominal valuation (share) current → prior |",
		"|---|---|---|---|",
	];
	for (let i = 0; i < view.cur.buckets.length; i++) {
		const c = view.cur.buckets[i]!;
		const p = view.prev.buckets[i]!;
		lines.push(`| ${c.category} | ${c.calls} (${activityPct(c.callShare)}) → ${p.calls} (${activityPct(p.callShare)}) | ${activityMoney(c.recorded)} (${activityPct(c.recordedShare)}) → ${activityMoney(p.recorded)} (${activityPct(p.recordedShare)}) | ${activityMoney(c.nominal)} (${activityPct(c.nominalShare)}) → ${activityMoney(p.nominal)} (${activityPct(p.nominalShare)}) |`);
	}
	for (const [label, w] of [["current", view.cur], ["prior", view.prev]] as const) {
		const c = w.coverage;
		const o = w.overlays;
		lines.push(
			`${label} [${w.from}, ${w.to}): calls ${w.calls}; recorded ${activityMoney(w.recorded)}; nominal ${w.nominalCurrency} ${activityMoney(w.nominal)}.`,
			`${label} coverage: history start ${c.historyFrom ?? "unknown"}; retained attempts ${c.retainedAttempts}, in-window ${c.attempts}, trace-covered ${c.traceCoveredAttempts}; assistant charge units ${c.assistantUnits}, priced ${c.pricedUnits}, missing ${c.missingUnits}; nominal priced ${c.nominalPriced}, missing ${c.nominalMissing}, undated ${c.nominalUndated}; undated Main valuation ${activityMoney(w.undated.recorded)}, calls ${w.undated.calls}, charge units ${w.undated.assistantUnits}.`,
			`${label} activity confidence (units / valuation): ${Object.entries(w.confidence).map(([k, v]) => `${k} ${v.units} / ${activityMoney(v.recorded)}`).join(", ")}; unknown activity valuation ${activityMoney(w.buckets.find(b => b.category === "unknown")!.recorded)}.`,
			`${label} ownership: direct ${activityMoney(w.ownership.direct)}, estimated ${activityMoney(w.ownership.estimated)}, unattributed ${activityMoney(w.ownership.unattributed)}; overhead subset ${activityMoney(w.ownership.overhead)}.`,
			`${label} non-additive overlays: product ${activityMoney(o.repository.product)}, maintenance ${activityMoney(o.repository.maintenance)}, unknown repository ${activityMoney(o.repository.unknown)}; recorded cancellation ${activityMoney(o.abandoned)}, abandonment unknown ${activityMoney(o.abandonmentUnknown)}; linked recovery ${activityMoney(o.recovery)}, recovery unknown ${activityMoney(o.recoveryUnknown)}; waste ${o.waste.calls} calls / ${activityMoney(o.waste.recorded)} estimated valuation.`,
			`${label} coverage reasons: ${Object.entries(c.reasons).map(([k, n]) => `${k}: ${n}`).join(", ") || "none"}.`,
		);
	}
	lines.push("Mixed-message valuation uses equal tool shares (estimated, not measured per-tool billing). Missing valuation is not free usage. Overlays overlap; failed checks and guard blocks are not automatically waste. Invoice currencies and fixed fees remain separate context. Coverage differs; association is not causal savings.");
	return lines;
}

// ---- P3: releases ----

export interface ReleaseTag {
	name: string;
	ts: number;
}

/** The self repo's `v*` tags with their tag dates; a non-git repo or a git failure lists none. Lives here (not cli/) because the owner page's Results tab reads it too. */
export function gatherTags(repo: string | null): ReleaseTag[] {
	if (!repo) return [];
	const proc = Bun.spawnSync(["git", "-C", repo, "for-each-ref", "refs/tags/v*", "--format=%(refname:short) %(creatordate:unix)"], {
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	if (proc.exitCode !== 0) return [];
	const out: ReleaseTag[] = [];
	for (const line of proc.stdout.toString().split("\n")) {
		const m = line.match(/^(\S+) (\d+)$/);
		if (m) out.push({ name: m[1]!, ts: Number(m[2]) });
	}
	return out;
}

/** The v* release dates out of an npm registry document's `time` map ("0.2.71": ISO date); the created/modified keys and bad dates are skipped. */
export function registryTags(doc: unknown): ReleaseTag[] {
	const time = (doc as { time?: Record<string, unknown> } | null)?.time;
	if (!time || typeof time !== "object") return [];
	const out: ReleaseTag[] = [];
	for (const [version, at] of Object.entries(time)) {
		const ms = typeof at === "string" ? Date.parse(at) : Number.NaN;
		if (/^\d+\.\d+\.\d+$/.test(version) && Number.isFinite(ms)) out.push({ name: `v${version}`, ts: Math.floor(ms / 1000) });
	}
	return out;
}

/** The release dates this install is judged by: the git tags of the self repo when the code runs from a checkout, else the package's publish dates from the npm registry (an installed copy has no .git, so the release verdict never had a date to judge from). A network or parse failure lists none. */
export function gatherReleaseTags(repo: string | null): ReleaseTag[] {
	if (repo) return gatherTags(repo);
	try {
		const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { name?: string };
		if (!pkg.name) return [];
		const proc = Bun.spawnSync(["curl", "-fsS", "--max-time", "10", `https://registry.npmjs.org/${pkg.name}`], { stdout: "pipe", stderr: "pipe", env: process.env });
		return proc.exitCode === 0 ? registryTags(JSON.parse(proc.stdout.toString())) : [];
	} catch {
		return [];
	}
}

export interface ProductValue {
	repo: string;
	name: string;
	/** null = this side has no recorded value for the number yet. */
	value: number | null;
}

export interface ReleaseSideStats {
	perFeature: number | null;
	featuresPerDay: number | null;
	/** Main calls in the window per finished feature of the release's kind. */
	callsPerFeature: number | null;
	/** Tokens per call over every run written in the window. */
	tokensPerCall: number | null;
	fixPlansPerFeature: number | null;
	products: ProductValue[];
}

export interface ReleaseRow {
	name: string;
	kind: "product" | "neurastream";
	repo: string;
	ts: number;
	/** True until `days` have passed since the release: the after side is still filling. */
	measuring: boolean;
	before: ReleaseSideStats;
	after: ReleaseSideStats;
}

export interface ReleasesReport {
	days: number;
	rows: ReleaseRow[];
	coverage?: {
		historyFrom: number | null;
		missingPrices: number;
		unknownBeginnings: number;
	};
}

/** The ledger metrics for one side of a release's window [from, to), same source as `metrics features`. */
function releaseSide(kind: Chain["kind"], runs: Run[], ledger: PreparedLedger, from: number, to: number): Omit<ReleaseSideStats, "products"> {
	const rep = featuresReport(runs, [], null, from, to, ledger);
	const mine = rep.rows.filter(r => r.kind === kind);
	let mainCalls = 0;
	let tokens = 0;
	let calls = 0;
	for (const r of runs) {
		if (r.lastWriteAt < from || r.lastWriteAt >= to) continue;
		if (r.kind === "main") mainCalls += r.calls;
		tokens += r.tokens;
		calls += r.calls;
	}
	return {
		perFeature: rep.summaries.find(s => s.kind === kind)!.perFeature,
		featuresPerDay: rep.summaries.find(s => s.kind === kind)!.perDay,
		callsPerFeature: mine.length > 0 ? mainCalls / mine.length : null,
		tokensPerCall: calls > 0 ? tokens / calls : null,
		fixPlansPerFeature: mine.length > 0 ? mine.reduce((sum, r) => sum + r.fixPlans, 0) / mine.length : null,
	};
}

interface ProductRow {
	repo: string;
	name: string;
	value: number;
	ts: number;
}

/**
 * One row per release: the same N-day ledger metrics before vs after it. A release is a `v*` tag
 * of the self repo (kind neurastream) or a `metrics ci` merge of another repo (kind product); a
 * ci merge of the self repo is not a release — its tag already is. Each product number recorded
 * in metrics.jsonl shows its last value before vs its first value after the release.
 */
export function releasesReport(runs: Run[], plans: PlanNode[], selfRepo: string | null, days: number, now: number, tags: ReleaseTag[], events: Ev[], sharedLedger?: PreparedLedger): ReleasesReport {
	if (selfRepo !== null) selfRepo = realish(selfRepo);
	const span = days * DAY;
	const products: ProductRow[] = [];
	const merges: { repo: string; mr: string; ts: number }[] = [];
	for (const e of events) {
		if (e.type === "product" && typeof e.repo === "string" && typeof e.name === "string" && typeof e.value === "number" && typeof e.ts === "number") {
			products.push({ repo: e.repo, name: e.name, value: e.value, ts: e.ts });
		} else if (e.type === "ci" && typeof e.repo === "string" && typeof e.ts === "number" && realish(e.repo) !== selfRepo) {
			merges.push({ repo: e.repo, mr: String(e.mr), ts: e.ts });
		}
	}
	const keys = [...new Set(products.map(p => `${p.repo}|${p.name}`))].toSorted();
	const releases = [
		...tags.map(t => ({ name: t.name, kind: "neurastream" as const, repo: selfRepo ?? "", ts: t.ts })),
		...merges.map(m => ({ name: `${path.basename(m.repo)}#${m.mr}`, kind: "product" as const, repo: m.repo, ts: m.ts })),
	].toSorted((a, b) => a.ts - b.ts);
	// Chains, episode matches and dated charges once; each release's two windows apply them
	// separately below (plan 20261213_0302 P3/P4).
	const ledger = sharedLedger ?? prepareLedger(runs, plans, selfRepo);
	const rows = releases.map((r) => {
		const productValues = (before: boolean): ProductValue[] =>
			keys.map((k) => {
				const [repo, name] = k.split("|") as [string, string];
				const mine = products.filter(p => p.repo === repo && p.name === name).toSorted((a, b) => a.ts - b.ts);
				const hit = before ? (mine.findLast(p => r.ts > p.ts) ?? null) : (mine.find(p => p.ts >= r.ts) ?? null);
				return { repo, name, value: hit?.value ?? null };
			});
		const before = releaseSide(r.kind, runs, ledger, r.ts - span, r.ts);
		const after = releaseSide(r.kind, runs, ledger, r.ts, r.ts + span);
		return {
			name: r.name,
			kind: r.kind,
			repo: r.repo,
			ts: r.ts,
			measuring: r.ts + span > now,
			before: { ...before, products: productValues(true) },
			after: { ...after, products: productValues(false) },
		};
	});
	const historyFrom = ledger.costs.historyFrom;
	const attNow = attributeWindow(ledger.costs, -Infinity, now);
	const closedInAny = ledger.chains.filter(c =>
		c.closed && c.closedAt !== null && releases.some(r => c.closedAt! >= r.ts - span && c.closedAt! < r.ts + span),
	);
	const unknownBeginnings = closedInAny.filter(c => {
		if (historyFrom === null) return true;
		const t = stemTime(c.stem);
		return t !== null && t < historyFrom;
	}).length;
	return {
		days,
		rows,
		coverage: { historyFrom, missingPrices: attNow.missingPrices, unknownBeginnings },
	};
}
// ---- execution timeline (plan 20261213_0503): recorded joins only, unknowns preserved ----

export type TimelineConfidence = "recorded" | "estimated" | "ambiguous" | "unknown";

export interface TimelineEvent {
	id: string;
	source: "plan" | "progress" | "run" | "review" | "accept" | "correction" | "ci" | "incident" | "fix";
	kind: string;
	stem: string;
	repo: string;
	ts: number | null;
	label: string;
	model?: string;
	phase?: string;
	outcome?: string | null;
	rationale?: string;
	evidence: string[];
	commits: string[];
	confidence: TimelineConfidence;
}

export interface ChainTimeline {
	stem: string;
	repo: string;
	kind: Chain["kind"];
	plans: string[];
	closed: boolean;
	closedAt: number | null;
	/** 3B-attributed $ for the whole chain before inputs.until; null without a ledger. */
	total: number | null;
	events: TimelineEvent[];
	unknowns: string[];
}

export interface TimelineInputs {
	episodes?: Episode[];
	runs?: Run[];
	scoreEvents?: EpisodeScoreEvent[];
	metricEvents?: Ev[];
	incidents?: IncidentView[];
	ledger?: PreparedLedger;
	until?: number;
}
function stemOfPlan(p: string): string {
	return path.basename(p, ".md");
}

function repoOfPlan(p: string): string {
	const at = p.indexOf("/docs/plans/");
	return at === -1 ? "" : p.slice(0, at);
}

/**
 * One chain's recorded timeline: its plans and Progress bullets, episodes matched by explicit
 * plan evidence (run/review/accept/correction — acceptance is never labelled a merge), CI
 * records naming a plan stem, and incidents whose resolution names a chain plan. Same-stem
 * plans in other repos never join; unlinked CI merges and mention-only incidents stay
 * unknowns/ambiguous instead of being attributed.
 */
export function chainTimeline(chain: Chain, plans: PlanNode[], inputs: TimelineInputs = {}): ChainTimeline {
	const events: TimelineEvent[] = [];
	const unknowns: string[] = [];
	const seenUnknown = new Set();
	const unknown = (s: string): void => {
		if (!seenUnknown.has(s)) {
			seenUnknown.add(s);
			unknowns.push(s);
		}
	};
	// realish, not realpath: episodes canonicalize a missing plan path through its nearest real parent (macOS /tmp → /private/tmp).
	const repo = realish(chain.repo);
	for (const node of plans) {
		if (node.stem === chain.stem || chain.stems.includes(node.stem)) {
			if (realish(node.repo) !== repo) continue;
		} else continue;
		const start = stemTime(node.stem);
		events.push({
			id: `plan:${node.repo}/${node.stem}`, source: "plan", kind: "plan", stem: node.stem, repo: node.repo,
			ts: start, label: node.stem, outcome: node.closed ? "closed" : "open", evidence: [node.stem], commits: [],
			confidence: start === null ? "unknown" : "recorded",
		});
		if (node.progress === undefined) unknown(`progress unavailable for ${node.stem}`);
		else {
			let undated = 0;
			node.progress.forEach((entry, i) => {
				if (entry.ts === null) undated += 1;
				events.push({
					id: `progress:${node.repo}/${node.stem}:${i}`, source: "progress", kind: "progress", stem: node.stem, repo: node.repo,
					ts: entry.ts, label: entry.text, evidence: [node.stem], commits: [], confidence: "recorded",
				});
			});
			if (undated > 0) unknown(`${undated} undated progress entr${undated === 1 ? "y" : "ies"} in ${node.stem}`);
		}
	}
	const runs = new MultiRunSource([{ listRuns: () => inputs.runs ?? [], mainSession: () => null }]).listRuns(0);
	for (const ep of inputs.episodes ?? buildEpisodes(runs, inputs.scoreEvents ?? [], [], 0, true)) {
		const stem = stemOfPlan(ep.plan);
		if (!chain.stems.includes(stem)) continue;
		if (realish(ep.repo) !== repo) continue;
		const run = matchRunEvidence(runs, { runId: ep.runId, launchStart: ep.launchStart, plan: ep.plan, phase: ep.phase });
		const firstUser = run?.messages.find(m => m.role === "user");
		const runTs = firstUser?.ts ?? run?.startedAt ?? run?.launchStart ?? null;
		events.push({
			id: `run:${ep.id}`, source: "run", kind: "run", stem, repo: chain.repo, ts: runTs,
			label: ep.phase ? `${ep.agent} · ${ep.phase}` : ep.agent, model: ep.model, phase: ep.phase || undefined,
			outcome: run?.status ?? null, evidence: ep.briefRef ? [ep.briefRef] : [], commits: [], confidence: "recorded",
		});
		if (ep.reviewedCommit) events.push({
			id: `review:${ep.id}:${ep.reviewedCommit}`, source: "review", kind: "review", stem, repo: chain.repo, ts: ep.acceptedAt,
			label: `reviewed ${ep.reviewedCommit.slice(0, 10)}`, phase: ep.phase || undefined, evidence: [], commits: [ep.reviewedCommit], confidence: "recorded",
		});
		if (ep.acceptedAt !== null || ep.commits.length > 0) events.push({
			id: `accept:${ep.id}`, source: "accept", kind: "accept", stem, repo: chain.repo, ts: ep.acceptedAt,
			label: ep.phase ? `accepted · ${ep.phase}` : "accepted", phase: ep.phase || undefined, outcome: "accepted",
			evidence: [], commits: ep.commits, confidence: "recorded",
		});
		if (ep.rework || (ep.fixes && ep.fixes.length > 0)) events.push({
			id: `correction:${ep.id}`, source: "correction", kind: "correction", stem, repo: chain.repo, ts: ep.acceptedAt,
			label: ep.rework ? "rework recorded" : "fixes recorded", phase: ep.phase || undefined,
			evidence: (ep.fixes ?? []).map(stemOfPlan), commits: [], confidence: "recorded",
		});
	}
	for (const inc of inputs.incidents ?? []) {
		const res = inc.resolution;
		if (res && (res.type === "plan" || res.type === "fixed")) {
			const stem = stemOfPlan(res.plan);
			const rRepo = repoOfPlan(res.plan);
			if (chain.stems.includes(stem) && rRepo !== "" && realish(rRepo) === repo) {
				events.push({
					id: `${res.type === "fixed" ? "fix" : "incident"}:${inc.id}`, source: res.type === "fixed" ? "fix" : "incident",
					kind: res.type === "fixed" ? "fix" : "incident-plan", stem, repo: chain.repo,
					ts: res.type === "fixed" && typeof res.ts === "number" ? res.ts : null, label: inc.summary,
					outcome: res.type, evidence: [inc.id], commits: [], confidence: "recorded",
				});
				continue;
			}
		}
		const mentioned = chain.stems.find(s => inc.summary.includes(s) || inc.evidence.includes(s));
		if (mentioned) events.push({
			id: `incident:${inc.id}:${mentioned}`, source: "incident", kind: "incident", stem: mentioned, repo: chain.repo,
			ts: inc.ts, label: inc.summary, evidence: [inc.id], commits: [], confidence: "ambiguous",
		});
	}
	let unlinkedCi = 0;
	for (const e of inputs.metricEvents ?? []) {
		if (e.type !== "ci" || typeof e.repo !== "string" || realish(e.repo) !== repo) continue;
		const stem = typeof e.stem === "string" ? e.stem : typeof e.plan === "string" ? stemOfPlan(e.plan) : null;
		if (stem !== null && chain.stems.includes(stem)) {
			events.push({
				id: `ci:${e.repo}#${String(e.mr)}`, source: "ci", kind: "ci", stem, repo: chain.repo,
				ts: typeof e.ts === "number" ? e.ts : null, label: `MR ${String(e.mr)} · ${String(e.tries)} tries`,
				outcome: typeof e.outcome === "string" ? e.outcome : null, evidence: [`mr:${String(e.mr)}`], commits: [], confidence: "recorded",
			});
		} else unlinkedCi += 1;
	}
	if (unlinkedCi > 0) unknown(`${unlinkedCi} CI merge(s) in this repo have no recorded plan link`);
	// Dedup by source + stable event identity: a duplicated input row/record repeats the
	// same id and is dropped; retries keep distinct ids (run id + launchStart in the
	// episode id), so a failed attempt and its later repair both survive.
	const byId: { [id: string]: TimelineEvent } = {};
	for (const e of events) if (!(e.id in byId)) byId[e.id] = e;
	const rank = { plan: 0, progress: 1, run: 2, review: 3, accept: 4, correction: 5, ci: 6, incident: 7, fix: 8 } as const;
	const ordered = Object.values(byId).toSorted((a, b) => {
		if (a.ts === null && b.ts !== null) return 1;
		if (a.ts !== null && b.ts === null) return -1;
		if (a.ts !== null && b.ts !== null && a.ts !== b.ts) return a.ts - b.ts;
		if (rank[a.source] !== rank[b.source]) return rank[a.source] - rank[b.source];
		return a.id === b.id ? 0 : a.id > b.id ? 1 : -1;
	});
	// Charge once through 3B: one attribution over the ledger, summed over chain stems.
	let total: number | null = null;
	if (inputs.ledger) {
		const att = attributeWindow(inputs.ledger.costs, -Infinity, inputs.until ?? Infinity);
		total = chain.stems.reduce((sum, s) => sum + (att.byPlan.get(`${chain.repo}/${s}`) ?? 0), 0);
	}
	return { stem: chain.stem, repo: chain.repo, kind: chain.kind, plans: [...chain.stems], closed: chain.closed, closedAt: chain.closedAt, total, events: ordered, unknowns };
}
