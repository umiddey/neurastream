// `neurastream rules` (plan 20261110_1746 P4b): one line per rule, read-only; `rules explain ID`
// answers for one guard id only (configured level, effective outcome, cause). The level is what
// levelFor reads, so a pinned, absent, or corrupt rule prints block. The one write is the corrupt
// file's guard line, through the same helper the daily tuner step uses (once per run).
import { ConfigError, loadConfig, type Config } from "../core/config.ts";
import { explainRefusal } from "../core/guards/state.ts";
import { PINNED, TUNABLE, levelFor, readLevels, type RuleLevels } from "../core/rule-levels.ts";
import { noteCorruptLevels } from "../core/watch.ts";

const USAGE = "usage: neurastream rules [explain ID]";

/** Guard ids only: the prefixes a live refusal can carry from the tool, spawn, main and sub checks. Detector kinds (tool-crash, beat-failed) are not guard refusals, so explain rejects them even where a detector would read tell. */
const GUARD_PREFIXES = ["tool.", "spawn.", "main.", "sub."] as const;

const CAUSES = {
	pinned: "pinned",
	corrupt: "corrupt levels file",
	configured: "configured",
	missing: "no configured level",
	invalid: "invalid configured level",
	disabled: "guard tuning disabled",
} as const;

/**
 * One explain line: configured level, effective outcome, cause. The tool.unjudged id never
 * reaches the mapping: postTool adds that refusal after judgment when git fails, bypassing
 * tuned, so it refuses unconditionally whatever the levels file says.
 */
function explainLine(cfg: Config, id: string): string {
	if (id === "tool.unjudged") return `${id} configured=- effective=block cause=tuning does not apply (unconditional refusal)`;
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

export function runRules(args: string[], opts: { home?: string } = {}): number {
	const explain = args[0] === "explain" ? args[1] : undefined;
	const guardId = explain !== undefined && GUARD_PREFIXES.some(p => explain.startsWith(p) && explain.length > p.length);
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
