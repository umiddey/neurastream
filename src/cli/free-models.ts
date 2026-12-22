import { getAdapter } from "../adapters/index.ts";
import type { RunSource } from "../core/adapter.ts";
import { scoreRows } from "../core/agent-score.ts";
import { nowSec } from "../core/clock.ts";
import { loadConfig, type Config } from "../core/config.ts";
import { fetchFreeModels, freeFallbackProblem, freshFreeCache, rankFreeCandidates, readFreeCache, utcDate, writeFreeCache, type CatalogFetch } from "../core/free-models.ts";
import { pinModel } from "../core/provider-state.ts";
import { allowedAgents } from "../core/queue/lib.ts";
import { SPAWN_ROLES, type SpawnRole } from "../core/runner.ts";

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export async function runFreeModels(args: string[], config?: Config, source?: RunSource, fetchFn: CatalogFetch = fetch): Promise<number> {
	let role: SpawnRole = "implementer";
	let refresh = false;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--refresh" && !refresh) refresh = true;
		else if (args[i] === "--role" && SPAWN_ROLES.includes(args[i + 1] as SpawnRole)) role = args[++i] as SpawnRole;
		else {
			console.error("usage: neurastream free-models [--refresh] [--role implementer|planner|reviewer]");
			return 2;
		}
	}
	try {
		const cfg = config ?? loadConfig();
		const now = nowSec();
		const problem = freeFallbackProblem(cfg, now);
		if (problem) { console.log(problem); return 0; }
		const { provider, url } = cfg.free_fallback;
		const today = utcDate(now);
		let cache = readFreeCache(cfg);
		if (refresh || !freshFreeCache(cache, provider, now)) {
			const models = await fetchFreeModels(url, fetchFn, today);
			if (models !== null) {
				cache = { fetched_at: now, provider, models };
				writeFreeCache(cfg, cache);
			} else if (!freshFreeCache(cache, provider, now)) {
				console.log("free-models: catalog fetch failed; no fresh cache");
				return 1;
			} else console.log("free-models: catalog fetch failed; using fresh cache");
		}
		if (!cache) return 1;
		const runs = source ?? getAdapter(cfg).runSource(cfg);
		const rows = scoreRows(cfg, runs, role === "planner" ? "planner" : "worker");
		const tokens = new Map<string, number>();
		for (const run of runs.listRuns(now - cfg.score.board_days * 86400, { subOnly: true })) {
			if (run.kind === "sub") tokens.set(run.scoreModel, (tokens.get(run.scoreModel) ?? 0) + run.tokens);
		}
		const candidates = rankFreeCandidates(cache.models.filter(m => m.expiresOn === null || m.expiresOn >= today), rows, tokens, provider);
		console.log(`free-models: ${provider}, fetched ${utcDate(cache.fetched_at)}, role ${role}`);
		for (const candidate of candidates) {
			const evidence = candidate.tier === "unproven" ? "unproven (no local history)"
				: `${candidate.tier}: accepted=${candidate.row?.acc ?? 0}, pts/hour=${candidate.row?.pph ?? "unknown"}, survival=${candidate.row?.surv ?? "unknown"}, first-pass=${candidate.row?.fp ?? "unknown"}, tokens=${candidate.tokens}`;
			console.log(`${candidate.id}: ${evidence}; context=${candidate.contextLength}; expires=${candidate.expiresOn ?? "none listed"}`);
		}
		const pick = candidates[0];
		if (!pick) { console.log("free-models: no eligible free tool-capable models"); return 0; }
		if (pick.tier !== "proven") return 0;
		console.log(`suggested: ${pick.id} (proven local ${role} evidence)`);
		const slug = pick.id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+$/g, "");
		const fullModel = `${provider}/${pick.id}`;
		const existing = cfg.spawn.profiles[slug];
		const pinned = pinModel(cfg, slug);
		const sameModel = (value: string | null | undefined): boolean => value === pick.id || value === fullModel;
		if ((existing && (!sameModel(existing.model) || (existing.provider !== undefined && existing.provider !== provider)))
			|| (pinned !== null && !sameModel(pinned))
			|| (allowedAgents(cfg.paths.subagents).has(slug) && !existing && pinned === null)) {
			console.log(`free-models: slug ${slug} is taken by another model or an unbound allow-list entry; no setup commands printed`);
			return 0;
		}
		console.log(`neurastream agents allow ${quote(slug)}`);
		for (const [key, value] of Object.entries({ harness: cfg.harness, runner: cfg.spawn.default_runner, provider, model: fullModel, role })) {
			console.log(`neurastream config set spawn.profiles.${slug}.${key} ${quote(JSON.stringify(value))}`);
		}
		console.log("Pin file: create by hand or through the harness install; nothing has been added automatically.");
		return 0;
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 1;
	}
}
