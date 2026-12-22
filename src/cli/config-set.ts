// `neurastream config set|get|list <key> [value]` (plan 20261028_2356 P1b): the non-interactive door
// to the generic config editor (src/core/config-edit.ts). Keys are the leaf paths of
// templates/config.yml, so a typo is refused and never written. A set writes through the same
// line-based editor and is refused, with the file untouched, when the result would not load.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { isPlannerModeKey, stampPlannerMode, verifyPlannerMode } from "../core/autonomy.ts";
import { checkEdited, leafKeys, setConfigKeys, valueAt, yamlValue } from "../core/config-edit.ts";
import { TEMPLATE_PATH, configFile, loadConfig } from "../core/config.ts";

const VALID_KEYS = leafKeys(Bun.YAML.parse(readFileSync(TEMPLATE_PATH, "utf8")));
const SPAWN_PROFILE_KEY_RE =
	/^spawn\.profiles\.([a-z0-9][a-z0-9_-]*)\.(harness|fallback_harness|runner|model|provider|role|direction|start_timeout_ms|timeout_ms|args|min_difficulty|max_difficulty|quota_account)$/;

/**
 * Checks whether `key` is either a static leaf key in `templates/config.yml` or a valid
 * `spawn.profiles.<slug>.<field>` override path.
 *
 * Args:
 *     key (string): Dotted config key
 *
 * Returns:
 *     boolean: True if `key` may be read or written via `neurastream config get|set`
 */
function isValidConfigKey(key: string): boolean {
	return VALID_KEYS.includes(key) || SPAWN_PROFILE_KEY_RE.test(key);
}

export function runConfigKeys(args: string[], home: string = homedir(), tty: boolean = process.stdin.isTTY === true): number {
	const [verb, key, raw] = args;
	try {
		if (verb === "list") {
			const cfg = loadConfig({ home });
			for (const k of VALID_KEYS) {
				const v = valueAt(cfg, k);
				console.log(`${k} = ${Array.isArray(v) ? JSON.stringify(v) : String(v)}`);
			}
			for (const [agent, prof] of Object.entries(cfg.spawn.profiles)) {
				for (const [field, val] of Object.entries(prof)) {
					if (val === undefined || (typeof val === "object" && !Array.isArray(val))) continue;
					console.log(`spawn.profiles.${agent}.${field} = ${Array.isArray(val) ? JSON.stringify(val) : String(val)}`);
				}
			}
			return 0;
		}
		if (key === undefined || !isValidConfigKey(key)) {
			console.error(`neurastream config ${verb ?? ""}: unknown key ${key ?? "(none)"}; valid keys: ${VALID_KEYS.join(", ")} (plus spawn.profiles.<agent>.<field>)`);
			return 1;
		}
		if (verb === "get") {
			const v = valueAt(loadConfig({ home }), key);
			console.log(v === undefined ? "" : Array.isArray(v) ? JSON.stringify(v) : String(v));
			return 0;
		}
		if (verb !== "set") {
			console.error("usage: neurastream config set|get|list [key] [value]");
			return 1;
		}
		const parsed: unknown = raw === undefined ? null : raw === "" ? "" : Bun.YAML.parse(raw);
		if (parsed === null || parsed === undefined || (typeof parsed === "object" && !Array.isArray(parsed))) {
			console.error(`neurastream config set ${key}: give a scalar or a list (e.g. 7788, true, '["a", "b"]')`);
			return 1;
		}
		// Lists in flow style on one line ([a, b]); scalars as JSON, which is valid YAML.
		const text = yamlValue(parsed);
		const file = configFile(home);
		const pin = { file, home };
		// A mode key is a planner mode fact and owner-only: revert non-owner dirt first (the
		// reverted file is what the write starts from), and only a TTY write stamps it (P2 d).
		if (tty && isPlannerModeKey(key)) verifyPlannerMode(pin);
		const original = existsSync(file) ? readFileSync(file, "utf8") : null;
		const edited = setConfigKeys(original, { [key]: text });
		if (!checkEdited(edited, home, (line) => console.error(line))) return 1;
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, edited);
		if (tty && isPlannerModeKey(key)) stampPlannerMode(pin);
		return 0;
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 1;
	}
}
