// `neurastream rules` (plan 20261110_1746 P4b): one line per rule, read-only; `rules explain ID`
// answers for one guard id only (configured level, effective outcome, cause). The level is what
// levelFor reads, so a pinned, absent, or corrupt rule prints block. The one write is the corrupt
// file's guard line, through the same helper the daily tuner step uses (once per run).
import { ConfigError, loadConfig, type Config } from "../core/config.ts";
import { explainRefusal, isGuardRuleId } from "../core/guards/state.ts";
import { readBlocks, type Window } from "../core/metrics.ts";
import { recordedReplay, replayLines } from "../core/rule-replay.ts";
import { PINNED, TUNABLE, isLevel, levelFor, readLevels, type Level, type RuleLevels } from "../core/rule-levels.ts";
import { noteCorruptLevels } from "../core/watch.ts";

const USAGE = "usage: neurastream rules [explain ID | replay ID LEVEL --from SEC --to SEC [--json]]";

const CAUSES = {
	pinned: "pinned",
	corrupt: "corrupt levels file",
	configured: "configured",
	missing: "no configured level",
	invalid: "invalid configured level",
	disabled: "guard tuning disabled",
	unconditional: "tuning does not apply (unconditional refusal)",
} as const;

/** One explain line, using the same effective policy as live tuning and replay. */
function explainLine(cfg: Config, id: string): string {
	const ex = explainRefusal(id, cfg);
	return `${id} configured=${ex.configured ?? "-"} effective=${ex.effective} cause=${CAUSES[ex.cause]}`;
}

/** Every rule to print: the pinned and tunable kinds, then any other id the levels file names. */
function ruleIds(levels: RuleLevels): string[] {
	const ids = new Set<string>([...PINNED, ...TUNABLE]);
	for (const id of Object.keys(levels.rules)) ids.add(id);
	return [...ids];
}

/** One line per rule, then the tuner bar (the file's `tuner.bar`, else the config's min_fires it starts at). */
export function rulesLines(cfg: Config): string[] {
	const levels = readLevels(cfg);
	const lines = ruleIds(levels).map(id => {
		// The entry is read by own key for its display fields only; the level comes from levelFor.
		const entry = Object.hasOwn(levels.rules, id) ? levels.rules[id] : undefined;
		const hold = entry?.held_until === undefined ? "" : ` held_until=${entry.held_until}`;
		return `${id} ${levelFor(levels, id)} prev=${entry?.prev ?? "-"} date=${entry?.date ?? "-"}${hold}`;
	});
	lines.push(`tuner bar ${levels.tuner?.bar ?? cfg.tuning.min_fires}`);
	return lines;
}

interface ReplayArgs {
	id: string;
	level: Level;
	window: Window;
	json: boolean;
}

/** Validate all replay arguments before config or history reads. */
function replayArgs(args: string[]): ReplayArgs | null {
	const [id, level, ...flags] = args;
	if (!id || !isGuardRuleId(id) || !isLevel(level)) return null;
	const values = new Map<string, string>();
	let json = false;
	for (let i = 0; i < flags.length; i++) {
		const flag = flags[i]!;
		if (flag === "--json" && !json) { json = true; continue; }
		const value = flags[++i];
		if (!["--from", "--to"].includes(flag) || values.has(flag) || !value?.trim()) return null;
		values.set(flag, value);
	}
	const from = Number(values.get("--from"));
	const to = Number(values.get("--to"));
	if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return null;
	return { id, level, window: { from, to }, json };
}

/** Recorded-firing replay: read-only, never calls noteCorruptLevels or live guards. */
function runReplay(args: string[], opts: { home?: string }): number {
	const parsed = replayArgs(args);
	if (!parsed) { console.error(USAGE); return 2; }
	let cfg: Config;
	try {
		cfg = loadConfig(opts.home === undefined ? undefined : { home: opts.home });
	} catch (err) {
		console.error(err instanceof ConfigError ? err.message : String(err));
		return 1;
	}
	const report = recordedReplay(readBlocks(cfg), readLevels(cfg), cfg.tuning.guards, parsed.id, parsed.level, parsed.window);
	console.log(parsed.json ? JSON.stringify(report) : replayLines(report).join("\n"));
	return 0;
}

export function runRules(args: string[], opts: { home?: string } = {}): number {
	if (args[0] === "replay") return runReplay(args.slice(1), opts);
	const explain = args[0] === "explain" ? args[1] : undefined;
	const guardId = explain !== undefined && isGuardRuleId(explain);
	if (args.length > 0 && (explain === undefined || args.length !== 2 || !guardId)) {
		console.error(USAGE);
		return 2;
	}
	let cfg: Config;
	try {
		cfg = loadConfig(opts.home === undefined ? undefined : { home: opts.home });
	} catch (err) {
		console.error(err instanceof ConfigError ? err.message : String(err));
		return 1;
	}
	if (noteCorruptLevels(cfg, readLevels(cfg))) console.error("rules: the levels file is corrupt; every rule reads as block");
	if (explain !== undefined) {
		console.log(explainLine(cfg, explain));
		return 0;
	}
	for (const line of rulesLines(cfg)) console.log(line);
	return 0;
}
