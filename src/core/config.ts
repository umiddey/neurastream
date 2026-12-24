// Loads ~/.config/neurastream/config.yml over templates/config.yml.
// Values (paths, names, prices) live in the template, not in this file.

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WriteCheckConfig } from "./write-check.ts";
import { SPAWN_DIRECTIONS, SPAWN_ROLES, type SpawnDirection, type SpawnProfileConfig, type SpawnRole } from "./runner.ts";
import { teamConfigError } from "./team-labels.ts";
import { isObj } from "./pyjson.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const TEMPLATE_PATH = join(HERE, "../../templates/config.yml");

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

export interface Config {
	/** Which adapter (src/adapters/index.ts) serves runs, traces, launch, install and doctor. The template ships the only one; a second harness adds its name here (docs/adapter.md). */
	harness: string;
	free_fallback: {
		enabled: boolean;
		provider: string;
		warn_days: number;
		url: string;
	};
	/** Cross-harness helper spawn runner settings and per-agent overrides. */
	spawn: {
		default_runner: string;
		fallback_harness: string;
		direction: SpawnDirection;
		start_timeout_ms: number;
		timeout_ms: number;
		profiles: Record<string, SpawnProfileConfig>;
		/** Minutes after a helper's last activity that Main's resume paths refuse it: past the window its prompt cache is cold and a resume re-bills the whole context. 0 refuses every measurable resume. */
		cache_window_min: number;
		/** Bounded recovery (plan 20261213_0404): true lets an eligible wake reserve one replacement; absent/false = advice only. */
		recovery_enabled?: boolean;
		/** Per-provider overrides of cache_window_min, keyed by provider slug (the provider half of a run's model pin). */
		cache_window_by_provider: Record<string, number>;
		/** Shell command prefixes that resume a harness session; Main may never run one. Defaults ship in templates/config.yml because they name harnesses. */
		resume_commands: string[];
		/** Shell command prefixes that deliver text into an existing helper pane; a stale target is refused, a fresh one allowed and re-stamped. Defaults ship in templates/config.yml. */
		pane_send_commands: string[];
	};
	/** Live project rules (src/core/repo-rules.ts): a repo's own AGENTS.md, handed to the agent that works in it. */
	rules: {
		/** Largest rules text a hook injects; past it the text is cut and one line names the file. */
		max_bytes: number;
	};
	paths: {
		home: string;
		work_roots: string[];
		config_dir: string;
		agent_dir: string;
		score_state: string;
		queue_state: string;
		queue_index: string;
		blockers: string;
		notes: string;
		ranking_board: string;
		subagents: string;
		cancelled: string;
		unlock: string;
		guard_log: string;
		plan_guard_log: string;
		heavy_lock: string;
		heavy_owner: string;
		heavy_log: string;
		heavy_idle_state: string;
		alert_state: string;
		snapshot_lock: string;
	};
	score: {
		default_repo: string;
		default_branch: string;
		penalties: Record<string, number>;
		diagnose_weight: number;
		gate_days: number;
		board_days: number;
		min_dollars: number;
		min_hours: number;
		waste_weight: number;
		/** queue-close refuses a complete plan with no agent-score event naming it. Default false. */
		require_on_close: boolean;
		/** The board leaves off rows whose model contains one of these, case-insensitive. Default []. */
		hidden_models: string[];
	};
	ledger: {
		default_hours: number;
		idle_show_min: number;
		idle_not_live_min: number;
		max_running_per_provider: number;
		max_slots: number;
		providers: string[];
		/** Agent names in the owner's pick order, first = preferred; empty = off. */
		prefer: string[];
	};
	brief: {
		method_marker: string;
		heavy_marker: string;
		max_keys: number;
		warn_chars: number;
		aim_chars: number;
		path_prefixes: string[];
		method_read: string;
		heavy_path: string;
		/** Repo-specific brief rules; the shipped default list is empty. A rule fires when `match`
		 *  (regex on the whole brief) hits and the body lacks `require`; optional `first`/`unless`
		 *  gate the rule on the plan's title line. */
		repo_rules: { match: string; require: string; message: string; first?: string; unless?: string }[];
	};
	oc: { model_prefix: string; tail_lines: number; tail_chars: number };
	wip: {
		roots: string[];
		depth: number;
		limit: number;
		days: number;
		keep_hourly: number;
		keep_days: number;
		stale_hours: number;
		backup_url: string;
		backup_log: string;
		backup_hook_off: string[];
		backup_max_repo_mb: number;
		private_check: string;
		secret_gate: string;
		snapshot_max_mb: number;
		status_log: string;
		secret_file: string;
	};
	pm: { backend_log: string; fail_lines: number; backend_error: string };
	health: { warn_ctx: number; tail_calls: number; default_hours: number };
	queue: {
		archive_days: number;
		progress_keep: number;
		auto_close_min: number;
		/** Minutes without a heartbeat before a Main's plan claim frees (multi-main claims, src/core/claims.ts). */
		claim_ttl_min: number;
		/** How long a hold's `still true if` result is reused (src/core/waiting-check.ts). */
		waiting_check_ttl_sec: number;
		/** One hold check may run this long; a timeout is "unknown", never "stale". */
		waiting_check_timeout_sec: number;
		/** Main checkout path -> relative weight for queue-check's "Next by share" advice; {} = off. */
		shares: Record<string, number>;
	};
	guards: {
		sub_warn_calls: number;
		sub_max_calls: number;
		/** Highest per-spawn `Call budget: <N>` a task brief may set. */
		sub_max_calls_cap: number;
		/** Main tool calls per turn that draw the wrap-up warning (plan 20261028_1545 P1). */
		main_warn_calls: number;
		/** Main tool calls per turn before refusal; 0 = off. */
		main_max_calls: number;
		/** Tools the per-turn call cap never counts and never refuses: the ways out of a turn. */
		main_call_exempt_tools: string[];
		main_edit_limit: number;
		main_window_min: number;
		unlock_minutes: number;
		/** The owner's whole chat message ("unlock", "unlock N", "lock") moves the guard unlock file. */
		chat_unlock: boolean;
		plan_read_max_hours: number;
		idle_stops: number;
		/** A Main stop reply matching this regex (case-insensitive) offers to plan instead of planning; the stop is refused (20261028_0900 P2). */
		plan_offer: string;
		/** Provider rate limits (src/core/rate-limit.ts, src/core/limit-probe.ts): a turn that ends on one waits for the
		 *  named reset, or probes the provider until it answers. The words and the timings come from here. */
		rate_limit: {
			/** Case-insensitive substrings in the error text that mark a rate limit. */
			patterns: string[];
			/** Probe the provider this often (s) while it names no reset. */
			probe_interval_s: number;
			/** Probes before the episode gives up. */
			max_probes: number;
			/** Kill a probe that runs longer than this (s). */
			probe_timeout_s: number;
			/** Shell command that probes the provider; {model} is replaced by the shell-quoted model. Exit 0 means it answered. */
			probe_cmd: string;
			/** Added on top of every wait (s). */
			slack_s: number;
		};
		blocker_timeout_ms: number;
		skip_tools: string[];
		read_tools: string[];
		shell_tools: string[];
		write_tools: string[];
		free_ext: string;
		free_prefixes: string[];
		bypass_spawn: string[];
		protected: string[];
		ledger_command: string;
	};
	/** Autonomy tiers (I-20261025-177): how much Main may do without asking. The owner moves the
	 *  tier (chat `tier <name>`, or the phone page); the guards follow it. */
	autonomy: {
		/** Tier in force when `<state dir>/autonomy-tier` does not name one (src/core/autonomy.ts). */
		tier: "strict" | "opinionated" | "full";
		/** Planner mode in force when the state file does not name one (plan 20261102_1515, src/core/autonomy.ts): "main" = Main writes the plans; "delegated" = the planner agent does and Main routes. */
		planner: "main" | "delegated";
		/** Main's project-file changes per guards.main_window_min window in tier strict. */
		strict_edit_limit: number;
		/** Minutes the approve phrase approves exactly one push/merge in tier strict. */
		go_minutes: number;
		/** The whole chat message that approves one push/merge in tier strict (default "go push"; matched case-insensitively with inner spaces collapsed). */
		go_phrase: string;
	};
	/** The owner's phone page (`neurastream workspace`): binds the tailnet address only. */
	workspace: { enabled: boolean; port: number; owner_login: string; allow_this_machine: boolean };
	/** Repo labels: an origin matching `repos` may share plans that carry `Queue: team`. Empty = every repo is personal. max_share (optional, 0 < x <= 1) caps the team's share of today's model calls; absent = no cap. */
	teams: { name: string; server: string; repos: string[]; max_share?: number }[];
	/** Plan review gate (plan 20261028_1600): reuse lines and, from P2 on, the reviewer PASS lock. */
	review: {
		/** Agents a review spawn may run under: the PASS exemption needs one of these plus the brief's `Plan review: <plan>` line. An empty list turns only the `## Reuse` requirement off; the PASS gate follows `plan` (P6). */
		agents: string[];
		/** The reviewer PASS gate (P6): `false` skips it; an empty `agents` list no longer turns it off. */
		plan: boolean;
		/** The code review gate (P6): `true` refuses Main ticking a plan phase until a named review spawn's `CODE REVIEW: PASS` entry covers that phase. */
		code: boolean;
		/** Shell command prefixes (P7) a review spawn's bash may run: every `|`/`&&`/`||`/`;`/`&` segment starts with one, single-line, no redirects or substitution; eval is always denied. */
		shell_allow: string[];
		/** Minutes the spawn gate caches a repo's open-MR list in <queue_state>/mr-cache.json; 0 = no cache. */
		mr_cache_minutes: number;
	};
	/** Plan approval hard gate (plan 20261029_1455 P3): a plan stamped at or after `since` needs a page and an approval record. "" = off. */
	approval: { since: string };
	/** Static pages hosted over the tailnet. */
	pages: { enabled: boolean; port: number; dir: string; keep_days: number };
	/** Repo-local HTML explainers under docs/knowledge/ (owner page Knowledge tab). */
	knowledge: { roots: string[]; max_age_s: number };
	rollover: { enabled: boolean; max_session_mb: number; exit_grace_s: number };
	metrics: { report_days: number; correction_patterns: string[]; ci_pipelines_cmd: string; product_cmds: Record<string, Record<string, string>> };
	/** Incident detectors (src/core/incident-detectors.ts): when a sighting becomes an incident. */
	incidents: {
		/** Minutes after a finished task-result before a RUNNING/WAITING ledger row contradicts it. */
		contradiction_grace_min: number;
		/** Same guard BLOCK reason within one hour that means a block loop. */
		block_repeat: number;
		/** Seconds between scans of the expensive detectors (D1 ledger, D3 block loop). */
		scan_interval_sec: number;
		/** A daily metric must be worse than the 7-day mean by at least this percent. */
		daily_worse_pct: number;
		/** Per-metric daily floors (keys: m1, m2, m3, m4_corrections, m4_questions, m5): a regression below the floor is noise. */
		daily_floor: Record<string, number>;
		/** D8: seconds after a guard block within which a similar call of the same tool counts as a bypass. */
		bypass_window_sec: number;
		/** D8: token-set Jaccard similarity in (0, 1] between a blocked call's args and the bypass. */
		bypass_similarity: number;
	};
	/** The watcher (src/core/watch.ts, plan 20261027_1430 P2): job heartbeats, failed units, detectors. */
	watch: {
		/** Per job: hours after which its last heartbeat is stale. Only listed jobs are expected to beat at all. */
		expect: Record<string, number>;
		/** Globs of the user units the watcher reports when failed. */
		units: string[];
		/** Per watcher run: at most this many new-incident posts; the rest fold into one "+N more" line. */
		max_posts_per_run: number;
		/** Minutes between watcher runs; `neurastream watch on` writes this into the timer (plan 20261027_1430 P4). */
		interval_min: number;
		/** Weekly report: a detector kind with at least this many incidents in the window and a dismiss rate >= noisy_ratio opens one "noisy detector" incident (plan 20261027_1430 P6). */
		noisy_min: number;
		/** Dismiss-rate threshold (0 < ratio <= 1) for the noisy-detector rule (plan 20261027_1430 P6). */
		noisy_ratio: number;
		/** Hours an open MR's pipeline may stay failed before incident "ci-red-mr" opens (plan 20261027_1430 P6b). */
		ci_red_hours: number;
		/** Release verdict (P11): any group but owner pain reads WORSE when its number grows by at least this percent over the before window. */
		release_regress_pct: number;
		/** Release verdict: fewer Main tool calls than this on either side reads "not enough data yet" — no verdict. */
		release_min_calls: number;
		/** Owner attention budget (plan 20261213_0502): routine alerts capped per window, rest digest. Off = today. */
		attention_enabled: boolean;
		/** Routine posts allowed per routine_window_min; 0 = none immediate, all digest. */
		routine_posts_per_window: number;
		routine_window_min: number;
		/** Daily digest time "HH:MM" in digest_tz; first watch pass at/after it sends once. */
		digest_time: string;
		digest_tz: string;
		/** Worker-stall watch (src/core/worker-intervention.ts): only this many newest calls of a running implementer are assessed per watch pass. */
		stall_window_calls: number;
		/** Consecutive bad calls (failures/refusals/non-poll waste) ending that window that mean the worker is stalled. */
		stall_min_bad: number;
		/** Calls left in the worker's budget at or below which a stall reads as reassignment, not a nudge. */
		stall_near_cap: number;
	};
	/** Self-pruning (plan 20261110_1746): the tuner steps existing rules down and back up. */
	tuning: {
		/** The daily step runs when this is true. */
		enabled: boolean;
		/** A rule with at least this many fires in the window can step down. */
		min_fires: number;
		/** Useful share below this, with enough fires, steps the rule down one level. */
		max_useful: number;
		/** Days a level change is judged over, and how long an undo holds a rule. */
		window_days: number;
		/** Days an off rule stays off before a probation raise to tell. */
		probation_days: number;
		/** Guard ids are scored and stepped only when this is true. Default false. */
		guards: boolean;
		/** Rule ids probation never raises. */
		keep_off: string[];
	};
	/** Reuse map (plan 20261122_1828_reuse_map): the opt-in Graphify code map a new plan's `## Reuse` must cite. Off changes nothing. */
	reuse_map: {
		/** The whole feature runs only when this is true. */
		enabled: boolean;
		/** The mapping tool; only "graphify" is implemented. */
		tool: string;
		/** Distinct matched files a map line must have cited (plan owner: 2). */
		min_cited: number;
		/** Repos `reuse on` mapped (set only by `reuse on`/`reuse off`); a plan outside them is refused. */
		repos: string[];
		/** Globs `graphify extract` skips in every mapped repo. */
		exclude: string[];
	};
	machine: {
		load_over_cores: number;
		load_max: number;
		avail_min_mb: number;
		disk_min_gb: number;
		disk_path: string;
		tmp_max_mb: number;
		idle_max_min: number;
		idle_min_ticks: number;
		watch_sec: number;
		watch_streak: number;
		/** Pressure alerts (src/core/pressure.ts): tell Main when the machine chokes, and when it has room again. Never acts. */
		pressure: {
			sample_sec: number;
			mem_some_red: number;
			mem_full_red: number;
			cpu_some_red: number;
			red_after_sec: number;
			green_after_sec: number;
			repeat_sec: number;
		};
	};
	quota: {
		reset_tz: string; reset_pattern: string; label: string;
		nominal_currency: string;
		advisory_enabled: boolean;
		reserves: { [key: string]: number };
		/** Order spawns by phase difficulty and quota left. */
		routing_enabled: boolean;
		/** Share left (0..1) at or below which provider output says "scarce". */
		scarce_fraction: number;
		accounts: Record<string, { currency: string; fixed_fee: number; periods: { from: number; to: number }[] }>;
	};
	/** Chat notify (src/core/notify.ts): Main's final reply goes to these webhooks at session_stop.
	 *  The values are paths to secret files holding the webhook URLs — never the URLs themselves. */
	notify: { discord_webhook_file: string; slack_webhook_file: string; prefix: string; /** Minutes a phone-page owner message may wait before the answer steer (P9; 0 = off). */ answer_within_min: number };
	/** Content redaction (src/core/secret-redact.ts, plan 20261025_2204): every tool result, every
	 *  notify post and `neurastream redact` go through it. Detection is by content, not file name. */
	secrets: {
		redact: boolean;
		/** Files whose `KEY=value` lines are secret values; top-level dotenv files under
		 *  paths.work_roots are read as well. */
		known_value_files: string[];
		/** The owner's own shapes: `{type, regex}`; a hit prints as `[REDACTED:<type>]`. */
		extra_patterns: { type: string; regex: string }[];
		/** A second net on the wire: wrap the harness in `secretgate wrap --` at launch. */
		proxy: "none" | "secretgate";
	};
	/** Owner topics (src/core/owner-topics.ts, plan P8): `topics_model` writes the owner-log topic index through the gateway ("" = off); `topics_effort` is the reasoning effort sent with each call ("" = none); a run starts every `topics_every` Main entries. */
	recall: { topics_model: string; topics_effort: string; topics_every: number };
	/** Write-time lint checks (src/core/write-check.ts, plan 20261028_1228): an edit that adds a lint finding or a suppression comment is refused. */
	write_check: WriteCheckConfig;
	priority: { sleep_sec: number };
	alerts: { temp_c: number; mem_psi: number; io_psi: number; cooldown_sec: number };
	snapshot: { tmp_dest: string; git_repo: string; git_backup: string; excludes: string[] };
	labels: {
		episode_days: number;
		flip_weight: number;
		repos: string[];
		/** Removal check (src/core/diff-check.ts, plan 20261024_1915): added comment lines matching one of these regexes are flagged by `neurastream diff-check` and the plan-guard commit gate; a commit subject matching removal_subjects flags every added non-blank line. A regex that does not compile is skipped, never blocks. */
		removal_comment_patterns: string[];
		removal_subjects: string[];
	};
	/** Trace rules: provider honesty (src/core/trace-provider.ts) and what a scanned run may read, dial and write (src/core/trace-actions.ts). */
	traces: {
		/** What an honest provider answer looks like. */
		provider: {
			/** Provider -> regex every assistant responseId must match; a provider without an entry is not checked. */
			id_patterns: Record<string, string>;
			/** Tools a run may call even when no result in the run proves the tool was offered. */
			allow_tools: string[];
			/** Model -> $ per million tokens; a model without an entry is not priced, so its cost is not checked. Both maps are open: an empty object in the template means the user may add keys. */
			prices: Record<string, { input: number; output: number; cache_read: number; cache_write: number }>;
		};
		allowed_hosts: string[];
		/** Product names (docs/config.md) whose files another product's run may not read quietly. */
		owned_repos: string[];
		/** Prompt-size rules (src/core/trace-bloat.ts): when a run flags prompt-bloat. */
		bloat: {
			/** The largest first-call prompt a healthy run may open with. */
			first_call_max: number;
			/** A call flags when its prompt passes ratio_of_limit × its model's context_limits entry. */
			ratio_of_limit: number;
			/** Model -> context tokens; a model without an entry is not limit-checked. Open map. */
			context_limits: Record<string, number>;
			/** APIs whose usage aggregates multiple internal calls and is not per-call size. */
			aggregate_apis: string[];
			/** First capture of this regex on a tool name names its bloat group (no match: "builtin"). */
			tool_group: string;
		};
		actions: {
			secret_globs: string[];
			net_tools: string[];
			shell_patterns: string[];
			write_roots: string[];
			deny_globs: string[];
		};
		/** Waste counters (src/core/trace-efficiency.ts): what makes a tool call wasted. */
		efficiency: {
			/** The Nth identical read (same args JSON, no write between) counts; >= 2. */
			repeat_read_min: number;
			/** A toolResult text starting with one of these is a guard block. */
			guard_prefixes: string[];
			/** Shell commands matching this poll while nothing else runs. */
			poll_pattern: string;
		};
		/** Brief-quality rules (src/core/trace-briefs.ts): what a spawn brief names, and how the report buckets briefs by length. */
		briefs: {
			/** A brief whose text matches this names a verify command. */
			verify_pattern: string;
			/** A brief whose text matches this names a phase. */
			phase_pattern: string;
			/** A brief whose text matches this names a plan file. */
			plan_pattern: string;
			/** Ascending char edges that split briefs into length buckets in the report. */
			char_buckets: number[];
			/** The report shows a mean only when at least this many rows sit on that side; >= 1. */
			min_n: number;
		};
	};
	/** Optional overlay written by adapter install. Absent until an adapter is installed. */
	adapter?: { name: string; sessions: string; pins: string; extensions: string };
	/** Notices about legacy keys in the user's config file; empty when there are none. */
	notices: string[];
	/** The file these values were loaded from: the anchor the planner mode baseline sits beside. */
	file?: string;
}

type EnvKind = "string" | "number" | "csv";
const ENV_MAP: Record<string, { path: string[]; kind: EnvKind }> = {
	QUEUE_AGENT: { path: ["paths", "agent_dir"], kind: "string" },
	QUEUE_INDEX: { path: ["paths", "queue_index"], kind: "string" },
	QUEUE_BLOCKERS: { path: ["paths", "blockers"], kind: "string" },
	QUEUE_STATE: { path: ["paths", "queue_state"], kind: "string" },
	QUEUE_SUBAGENTS: { path: ["paths", "subagents"], kind: "string" },
	QUEUE_CANCELLED: { path: ["paths", "cancelled"], kind: "string" },
	QUEUE_UNLOCK: { path: ["paths", "unlock"], kind: "string" },
	MAIN_GUARD_LIMIT: { path: ["guards", "main_edit_limit"], kind: "number" },
	MAIN_GUARD_WINDOW_MIN: { path: ["guards", "main_window_min"], kind: "number" },
	MAIN_GUARD_ROOTS: { path: ["paths", "work_roots"], kind: "csv" },
	MAIN_GUARD_LEDGER: { path: ["guards", "ledger_command"], kind: "string" },
	MAIN_GUARD_LOG: { path: ["paths", "guard_log"], kind: "string" },
	PLAN_GUARD_LOG: { path: ["paths", "plan_guard_log"], kind: "string" },
	WIP_LIMIT: { path: ["wip", "limit"], kind: "number" },
	WIP_DAYS: { path: ["wip", "days"], kind: "number" },
	WIP_DEPTH: { path: ["wip", "depth"], kind: "number" },
	WIP_KEEP_HOURLY: { path: ["wip", "keep_hourly"], kind: "number" },
	WIP_KEEP_DAYS: { path: ["wip", "keep_days"], kind: "number" },
	WIP_STALE_HOURS: { path: ["wip", "stale_hours"], kind: "number" },
	WIP_BACKUP_MAX_REPO_MB: { path: ["wip", "backup_max_repo_mb"], kind: "number" },
	WIP_SNAPSHOT_MAX_MB: { path: ["wip", "snapshot_max_mb"], kind: "number" },
	LOAD_MAX: { path: ["machine", "load_max"], kind: "number" },
	AVAIL_MIN_MB: { path: ["machine", "avail_min_mb"], kind: "number" },
	DISK_MIN_GB: { path: ["machine", "disk_min_gb"], kind: "number" },
	TMP_MAX_MB: { path: ["machine", "tmp_max_mb"], kind: "number" },
	IDLE_MAX_MIN: { path: ["machine", "idle_max_min"], kind: "number" },
};

export function configFile(home = homedir()): string {
	return join(home, ".config", "neurastream", "config.yml");
}

/**
 * The config as of now. Each call stats `file`; when its mtime changed it calls `load()`.
 * A failed reload keeps the last good config and reports one line through `onError`, so a
 * broken edit never fails open or crashes a running guard. Used by a harness adapter per guarded call.
 */
export function reloadingConfig(
	initial: Config,
	file: string,
	load: () => Config,
	onError: (line: string) => void,
): () => Config {
	let cfg = initial;
	let seen = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
	return () => {
		const now = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
		if (now === seen) return cfg;
		seen = now;
		try {
			cfg = load();
		} catch (err) {
			onError(`config reload refused, keeping the last good config: ${err instanceof Error ? err.message : String(err)}`);
		}
		return cfg;
	};
}

function parseYaml(text: string, where: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = Bun.YAML.parse(text);
	} catch (err) {
		throw new ConfigError(`${where}: YAML did not parse (${err instanceof Error ? err.message : err})`);
	}
	if (!isObj(value)) throw new ConfigError(`${where}: config must be a YAML object`);
	return value;
}

function merge(base: unknown, over: unknown, path: string): unknown {
	if (Array.isArray(base)) {
		if (!Array.isArray(over)) throw new ConfigError(`${path} must be an array`);
		return over.slice();
	}
	if (isObj(base)) {
		if (!isObj(over)) throw new ConfigError(`${path} must be an object`);
		const out: Record<string, unknown> = { ...base };
		for (const key of Object.keys(over)) {
			const next = path ? `${path}.${key}` : key;
			if (!(key in base)) {
				if (path === "" && key === "adapter") {
					out[key] = adapterOverlay(over[key], next);
					continue;
				}
				// An empty object in the template is an open map: the user may add any keys
				// (traces.provider.id_patterns, traces.provider.prices).
				if (Object.keys(base).length === 0) {
					out[key] = over[key];
					continue;
				}
				throw new ConfigError(`unknown key ${next}`);
			}
			out[key] = merge(base[key], over[key], next);
		}
		return out;
	}
	if (typeof over !== typeof base) throw new ConfigError(`${path} must be a ${typeof base}`);
	if (typeof base === "number" && !Number.isFinite(over as number)) throw new ConfigError(`${path} must be a number`);
	return over;
}
const ADAPTER_KEYS = ["name", "sessions", "pins", "extensions"] as const;

function adapterOverlay(value: unknown, path: string): Record<string, string> {
	if (!isObj(value)) throw new ConfigError(`${path} must be an object`);
	for (const key of Object.keys(value)) {
		if (!ADAPTER_KEYS.includes(key as (typeof ADAPTER_KEYS)[number])) throw new ConfigError(`unknown key ${path}.${key}`);
	}
	const out: Record<string, string> = {};
	for (const key of ADAPTER_KEYS) {
		const v = value[key];
		if (typeof v !== "string" || v === "") throw new ConfigError(`${path}.${key} must be a string`);
		out[key] = v;
	}
	return out;
}

function expand(value: unknown, home: string): unknown {
	if (typeof value === "string") {
		return value.replaceAll("$HOME", home).replace(/^~(?=\/|$)/, home);
	}
	if (Array.isArray(value)) return value.map(v => expand(v, home));
	if (isObj(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) out[k] = expand(v, home);
		return out;
	}
	return value;
}

function applyEnv(cfg: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
	for (const [name, spec] of Object.entries(ENV_MAP)) {
		const raw = env[name];
		if (raw === undefined || raw === "") continue;
		let cur: Record<string, unknown> = cfg;
		for (const key of spec.path.slice(0, -1)) {
			const next = cur[key];
			if (!isObj(next)) throw new ConfigError(`env ${name} targets missing ${spec.path.join(".")}`);
			cur = next;
		}
		const leaf = spec.path[spec.path.length - 1]!;
		if (spec.kind === "number") {
			const n = Number(raw);
			if (!Number.isFinite(n)) throw new ConfigError(`env ${name} must be a number`);
			cur[leaf] = n;
		} else if (spec.kind === "csv") {
			cur[leaf] = raw.split(",").map(s => s.trim()).filter(Boolean);
		} else {
			cur[leaf] = raw;
		}
	}
}

const SPAWN_PROFILE_KEYS = new Set(["harness", "fallback_harness", "runner", "model", "provider", "role", "direction", "start_timeout_ms", "timeout_ms", "args", "env", "min_difficulty", "max_difficulty", "quota_account"]);
const SPAWN_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** Validates the `spawn` configuration block and all configured helper profiles. */
function checkSpawnConfig(spawn: Config["spawn"]): void {
	if (typeof spawn.default_runner !== "string" || !SPAWN_SLUG_RE.test(spawn.default_runner)) {
		throw new ConfigError("spawn.default_runner must be a non-empty runner slug");
	}
	if (typeof spawn.fallback_harness !== "string" || (spawn.fallback_harness !== "" && !SPAWN_SLUG_RE.test(spawn.fallback_harness))) {
		throw new ConfigError("spawn.fallback_harness must be empty or a valid harness slug");
	}
	if (!SPAWN_DIRECTIONS.includes(spawn.direction)) {
		throw new ConfigError('spawn.direction must be "right", "down" or "tab"');
	}
	if (typeof spawn.start_timeout_ms !== "number" || !Number.isFinite(spawn.start_timeout_ms) || !(spawn.start_timeout_ms > 0)) {
		throw new ConfigError("spawn.start_timeout_ms must be a number > 0");
	}
	if (typeof spawn.timeout_ms !== "number" || !Number.isFinite(spawn.timeout_ms) || !(spawn.timeout_ms > 0)) {
		throw new ConfigError("spawn.timeout_ms must be a number > 0");
	}
	if (typeof spawn.cache_window_min !== "number" || !Number.isInteger(spawn.cache_window_min) || spawn.cache_window_min < 0) {
		throw new ConfigError("spawn.cache_window_min must be an integer >= 0");
	}
	if (spawn.recovery_enabled !== undefined) { if (typeof spawn.recovery_enabled !== "boolean") {
		throw new ConfigError("spawn.recovery_enabled must be a boolean");
	} }
	if (!isObj(spawn.cache_window_by_provider)) {
		throw new ConfigError("spawn.cache_window_by_provider must be an object");
	}
	for (const [provider, win] of Object.entries(spawn.cache_window_by_provider)) {
		if (typeof win !== "number" || !Number.isInteger(win) || win < 0) {
			throw new ConfigError(`spawn.cache_window_by_provider.${provider} must be an integer >= 0`);
		}
	}
	for (const key of ["resume_commands", "pane_send_commands"] as const) {
		const list = spawn[key];
		if (!Array.isArray(list) || list.some(entry => typeof entry !== "string" || entry.trim() === "")) {
			throw new ConfigError(`spawn.${key} must be a list of non-empty command strings`);
		}
	}
	if (!isObj(spawn.profiles)) {
		throw new ConfigError("spawn.profiles must be an object");
	}
	for (const [name, raw] of Object.entries(spawn.profiles)) {
		const at = `spawn.profiles.${name}`;
		if (!isObj(raw)) throw new ConfigError(`${at} must be an object`);
		for (const key of Object.keys(raw)) {
			if (!SPAWN_PROFILE_KEYS.has(key)) throw new ConfigError(`unknown key ${at}.${key}`);
		}
		for (const key of ["min_difficulty", "max_difficulty"] as const) {
			const v = raw[key];
			if (v !== undefined && !(typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 8)) throw new ConfigError(`${at}.${key} must be an integer 1..8`);
		}
		if ((raw.min_difficulty ?? 1) > (raw.max_difficulty ?? 8)) throw new ConfigError(`${at}.min_difficulty must be <= max_difficulty`);
		if (raw.quota_account !== undefined && (typeof raw.quota_account !== "string" || !raw.quota_account.trim())) {
			throw new ConfigError(`${at}.quota_account must be a non-empty string`);
		}
		if (raw.harness !== undefined && (typeof raw.harness !== "string" || !SPAWN_SLUG_RE.test(raw.harness))) {
			throw new ConfigError(`${at}.harness must be a non-empty harness slug`);
		}
		if (
			raw.fallback_harness !== undefined &&
			(typeof raw.fallback_harness !== "string" || (raw.fallback_harness !== "" && !SPAWN_SLUG_RE.test(raw.fallback_harness)))
		) {
			throw new ConfigError(`${at}.fallback_harness must be empty or a valid harness slug`);
		}
		if (raw.runner !== undefined && (typeof raw.runner !== "string" || !SPAWN_SLUG_RE.test(raw.runner))) {
			throw new ConfigError(`${at}.runner must be a non-empty runner slug`);
		}
		if (raw.model !== undefined && typeof raw.model !== "string") {
			throw new ConfigError(`${at}.model must be a string`);
		}
		if (raw.provider !== undefined && (typeof raw.provider !== "string" || !SPAWN_SLUG_RE.test(raw.provider))) {
			throw new ConfigError(`${at}.provider must be a non-empty provider slug`);
		}
		if (raw.role !== undefined && (typeof raw.role !== "string" || !SPAWN_ROLES.includes(raw.role as SpawnRole))) {
			throw new ConfigError(`${at}.role must be "implementer", "planner", or "reviewer"`);
		}
		if (raw.direction !== undefined && !SPAWN_DIRECTIONS.includes(raw.direction as SpawnDirection)) {
			throw new ConfigError(`${at}.direction must be "right", "down" or "tab"`);
		}
		if (raw.start_timeout_ms !== undefined && (typeof raw.start_timeout_ms !== "number" || !Number.isFinite(raw.start_timeout_ms) || !(raw.start_timeout_ms > 0))) {
			throw new ConfigError(`${at}.start_timeout_ms must be a number > 0`);
		}
		if (raw.timeout_ms !== undefined && (typeof raw.timeout_ms !== "number" || !Number.isFinite(raw.timeout_ms) || !(raw.timeout_ms > 0))) {
			throw new ConfigError(`${at}.timeout_ms must be a number > 0`);
		}
		if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some(a => typeof a !== "string"))) {
			throw new ConfigError(`${at}.args must be a list of strings`);
		}
		if (raw.env !== undefined && (!isObj(raw.env) || Object.values(raw.env).some(v => typeof v !== "string"))) {
			throw new ConfigError(`${at}.env must be an object mapping strings to strings`);
		}
	}
}

function check(cfg: Config): void {
	if (typeof cfg.harness !== "string" || cfg.harness === "") throw new ConfigError("harness must be a non-empty string");
	checkSpawnConfig(cfg.spawn);
	const fallback = cfg.free_fallback;
	if (typeof fallback.enabled !== "boolean") throw new ConfigError("free_fallback.enabled must be a boolean");
	if (!SPAWN_SLUG_RE.test(fallback.provider)) throw new ConfigError("free_fallback.provider must be a provider slug");
	if (!Number.isInteger(fallback.warn_days) || fallback.warn_days < 0) throw new ConfigError("free_fallback.warn_days must be an integer >= 0");
	try {
		const url = new URL(fallback.url);
		if (url.protocol !== "https:" || url.username || url.password) throw new Error("invalid");
	} catch {
		throw new ConfigError("free_fallback.url must be an https URL without credentials");
	}
	try {
		const pattern = cfg.quota.reset_pattern;
		RegExp(pattern);
		let groups = 0;
		let escaped = false;
		let inClass = false;
		for (let i = 0; i < pattern.length; i++) {
			const char = pattern[i];
			if (escaped) {
				escaped = false;
				continue;
			}
			if (char === "\\") {
				escaped = true;
				continue;
			}
			if (char === "[" && !inClass) inClass = true;
			else if (char === "]" && inClass) inClass = false;
			else if (char === "(" && !inClass && pattern[i + 1] !== "?") groups++;
		}
		if (groups < 1) throw new Error("missing capture group 1");
	} catch {
		throw new ConfigError("quota.reset_pattern must be a valid regex with capture group 1");
	}
	if (!(Number.isFinite(cfg.score.waste_weight) && cfg.score.waste_weight >= 0 && cfg.score.waste_weight <= 1)) {
		throw new ConfigError("score.waste_weight must be between 0 and 1");
	}
	if (typeof cfg.score.require_on_close !== "boolean") throw new ConfigError("score.require_on_close must be true or false");
	if (cfg.ledger.max_slots < 1) throw new ConfigError("ledger.max_slots must be >= 1");
	if (!Array.isArray(cfg.ledger.prefer) || cfg.ledger.prefer.some(p => typeof p !== "string" || p === ""))
		throw new ConfigError("ledger.prefer must be a list of agent names in pick order (may be empty)");
	if (cfg.guards.sub_warn_calls > cfg.guards.sub_max_calls) {
		throw new ConfigError("guards.sub_warn_calls must be <= guards.sub_max_calls");
	}
	// 0 = off: the warn band has no cap to stay under, so the default warn loads untouched.
	if (cfg.guards.main_max_calls > 0 && cfg.guards.main_warn_calls > cfg.guards.main_max_calls) {
		throw new ConfigError("guards.main_warn_calls must be <= guards.main_max_calls");
	}
	if (cfg.guards.sub_max_calls_cap < cfg.guards.sub_max_calls) {
		throw new ConfigError("guards.sub_max_calls_cap must be >= guards.sub_max_calls");
	}
	if (typeof cfg.guards.plan_offer !== "string" || cfg.guards.plan_offer === "") {
		throw new ConfigError("guards.plan_offer must be a non-empty regex string");
	}
	const wc = cfg.write_check;
	if (wc.applies_to !== "sub" && wc.applies_to !== "all") throw new ConfigError('write_check.applies_to must be "sub" or "all"');
	if (!(Number.isFinite(cfg.notify.answer_within_min) && cfg.notify.answer_within_min >= 0))
		throw new ConfigError("notify.answer_within_min must be a number >= 0 (minutes an owner message may wait; 0 = off)");
	if (!(wc.timeout_ms > 0)) throw new ConfigError("write_check.timeout_ms must be > 0");
	if (!Array.isArray(wc.linters)) throw new ConfigError("write_check.linters must be a list");
	if (!Array.isArray(wc.defer_rules) || wc.defer_rules.some((r) => typeof r !== "string" || r === ""))
		throw new ConfigError("write_check.defer_rules must be a list of non-empty rule names");
	const regexes: [string, unknown][] = [["write_check.suppress", wc.suppress]];
	for (const [i, l] of wc.linters.entries()) {
		const at = `write_check.linters[${i}]`;
		if (!Array.isArray(l.ext) || l.ext.some((e) => typeof e !== "string" || !e.startsWith(".")))
			throw new ConfigError(`${at}.ext must be a list of extensions starting with "."`);
		if (!Array.isArray(l.argv) || l.argv.length === 0 || !l.argv.every((a) => typeof a === "string") || !l.argv.includes("{file}"))
			throw new ConfigError(`${at}.argv must be a non-empty list of strings containing "{file}"`);
		if (typeof l.pattern !== "string" || !l.pattern.includes("(?<rule>"))
			throw new ConfigError(`${at}.pattern must be a regex with a named group rule`);
		if (l.only_with_config !== undefined && (!Array.isArray(l.only_with_config) || l.only_with_config.some((n) => typeof n !== "string" || n === "")))
			throw new ConfigError(`${at}.only_with_config must be a list of file names`);
		regexes.push([`${at}.pattern`, l.pattern]);
	}
	for (const [key, src] of regexes) {
		if (typeof src !== "string" || src === "") throw new ConfigError(`${key} must be a non-empty regex`);
		try {
			RegExp(src);
		} catch {
			throw new ConfigError(`${key} must be a valid regex`);
		}
	}
	try {
		RegExp(cfg.guards.plan_offer, "i");
	} catch {
		throw new ConfigError(`guards.plan_offer: not a valid regex: ${cfg.guards.plan_offer}`);
	}
	if (!(cfg.rollover.max_session_mb > 0)) throw new ConfigError("rollover.max_session_mb must be > 0");
	if (!Array.isArray(cfg.review.agents) || cfg.review.agents.some(a => typeof a !== "string" || !a.trim()))
		throw new ConfigError('review.agents must be a list of agent names allowed to run review spawns (default ["reviewer"])');
	if (typeof cfg.review.plan !== "boolean") throw new ConfigError("review.plan must be true or false (the reviewer PASS gate; default true)");
	if (typeof cfg.review.code !== "boolean") throw new ConfigError("review.code must be true or false (the code review tick gate; default false)");
	if (!Array.isArray(cfg.review.shell_allow) || cfg.review.shell_allow.some(a => typeof a !== "string" || !a.trim()))
		throw new ConfigError("review.shell_allow must be a list of shell command prefixes a review spawn's bash may run (default: git show/log/diff/blame/rev-parse/ls-files/status/merge-base, grep, cat, head, tail, wc, ls, jq, glab mr list/view/diff, gh pr list/view/diff, date, neurastream recall --since/--show)");
	if (!Number.isInteger(cfg.review.mr_cache_minutes) || cfg.review.mr_cache_minutes < 0)
		throw new ConfigError("review.mr_cache_minutes must be an integer >= 0 (minutes the spawn gate caches a repo's open-MR list; 0 = no cache)");
	if (typeof cfg.approval.since !== "string" || (cfg.approval.since !== "" && !/^\d{8}_\d{4}$/.test(cfg.approval.since)))
		throw new ConfigError('approval.since must be "" or a plan stamp YYYYMMDD_HHMM (plans stamped at or after it need a page and an approval record)');
	if (cfg.autonomy.tier !== "strict" && cfg.autonomy.tier !== "opinionated" && cfg.autonomy.tier !== "full")
		throw new ConfigError('autonomy.tier must be "strict", "opinionated" or "full"');
	if (cfg.autonomy.planner !== "main" && cfg.autonomy.planner !== "delegated")
		throw new ConfigError('autonomy.planner must be "main" or "delegated"');
	if (!Number.isInteger(cfg.autonomy.strict_edit_limit) || cfg.autonomy.strict_edit_limit < 1)
		throw new ConfigError("autonomy.strict_edit_limit must be an integer >= 1");
	if (!Number.isInteger(cfg.autonomy.go_minutes) || cfg.autonomy.go_minutes < 1)
		throw new ConfigError("autonomy.go_minutes must be an integer >= 1");
	if (typeof cfg.autonomy.go_phrase !== "string" || cfg.autonomy.go_phrase.trim() === "")
		throw new ConfigError("autonomy.go_phrase must be a non-empty string");
	if (!Array.isArray(cfg.guards.rate_limit.patterns) || cfg.guards.rate_limit.patterns.some(p => typeof p !== "string" || p === "")) {
		throw new ConfigError("guards.rate_limit.patterns must be a list of non-empty strings");
	}
	if (!(cfg.guards.rate_limit.probe_interval_s >= 1)) throw new ConfigError("guards.rate_limit.probe_interval_s must be >= 1");
	if (!(cfg.guards.rate_limit.max_probes >= 1)) throw new ConfigError("guards.rate_limit.max_probes must be >= 1");
	if (!(cfg.guards.rate_limit.probe_timeout_s >= 1)) throw new ConfigError("guards.rate_limit.probe_timeout_s must be >= 1");
	if (typeof cfg.guards.rate_limit.probe_cmd !== "string" || !cfg.guards.rate_limit.probe_cmd.includes("{model}")) {
		throw new ConfigError("guards.rate_limit.probe_cmd must be a string containing {model}");
	}
	if (!(cfg.guards.rate_limit.slack_s >= 0)) throw new ConfigError("guards.rate_limit.slack_s must be >= 0");
	if (!(cfg.rollover.exit_grace_s > 0)) throw new ConfigError("rollover.exit_grace_s must be > 0");
	if (!(cfg.metrics.report_days >= 1)) throw new ConfigError("metrics.report_days must be >= 1");
	if (!/^[A-Z]{3}$/.test(cfg.quota.nominal_currency)) throw new ConfigError("quota.nominal_currency must be a three-letter currency");
	if (!isObj(cfg.quota.accounts)) throw new ConfigError("quota.accounts must map account names to subscription terms");
	for (const [account, terms] of Object.entries(cfg.quota.accounts)) {
		if (!account.trim() || !isObj(terms) || !/^[A-Z]{3}$/.test(terms.currency) ||
			!Number.isFinite(terms.fixed_fee) || terms.fixed_fee < 0 || !Array.isArray(terms.periods))
			throw new ConfigError(`quota.accounts.${account}: expected currency, nonnegative fixed_fee and periods`);
		let end = -Infinity;
		for (const period of terms.periods) {
			if (!isObj(period) || !Number.isFinite(period.from) || !Number.isFinite(period.to) || period.from >= period.to || period.from < end)
				throw new ConfigError(`quota.accounts.${account}.periods must be ordered, nonoverlapping epoch-second ranges`);
			end = period.to;
		}
	}
	if (!(cfg.labels.episode_days >= 1)) throw new ConfigError("labels.episode_days must be >= 1");
	if (typeof cfg.quota.advisory_enabled !== "boolean") throw new ConfigError("quota.advisory_enabled must be true or false");
	if (typeof cfg.quota.routing_enabled !== "boolean") throw new ConfigError("quota.routing_enabled must be true or false");
	if (!(typeof cfg.quota.scarce_fraction === "number" && cfg.quota.scarce_fraction >= 0 && cfg.quota.scarce_fraction <= 1)) throw new ConfigError("quota.scarce_fraction must be a number 0..1");
	if (!isObj(cfg.quota.reserves)) throw new ConfigError("quota.reserves must map account|window keys to reserve amounts");
	for (const [key, v] of Object.entries(cfg.quota.reserves)) {
		const parts = key.split("|");
		if (parts.length !== 2 || !(parts[0] ?? "").trim() || !(parts[1] ?? "").trim() || !Number.isFinite(v) || 0 > v)
			throw new ConfigError(`quota.reserves.${key}: expected "account|window" with a nonnegative finite reserve`);
	}
	if (!Array.isArray(cfg.labels.repos) || cfg.labels.repos.some(r => typeof r !== "string" || r === "")) throw new ConfigError("labels.repos must be a list of repo directories");
	if (!(cfg.labels.flip_weight >= 0 && cfg.labels.flip_weight <= 1)) throw new ConfigError("labels.flip_weight must be >= 0 and <= 1");
	// Structure only: a non-compiling pattern is skipped at scan time (diff-check.ts fail-open), never thrown here.
	for (const key of ["removal_comment_patterns", "removal_subjects"] as const) {
		const list = cfg.labels[key];
		if (!Array.isArray(list) || list.some(p => typeof p !== "string" || p === ""))
			throw new ConfigError(`labels.${key} must be a list of non-empty regex strings`);
	}
	if (!(cfg.queue.claim_ttl_min >= 1)) throw new ConfigError("queue.claim_ttl_min must be >= 1");
	for (const [repo, weight] of Object.entries(cfg.queue.shares)) {
		if (!Number.isFinite(weight) || weight <= 0) throw new ConfigError(`queue.shares.${repo} must be a number above 0`);
	}
	if (!(cfg.workspace.port >= 1 && cfg.workspace.port <= 65535)) throw new ConfigError("workspace.port must be between 1 and 65535");
	const teamErr = teamConfigError(cfg.teams);
	if (teamErr) throw new ConfigError(teamErr);
	if (!Number.isInteger(cfg.pages.port) || cfg.pages.port < 1 || cfg.pages.port > 65535) throw new ConfigError("pages.port must be an integer between 1 and 65535");
	if (typeof cfg.pages.dir !== "string" || cfg.pages.dir.length === 0) throw new ConfigError("pages.dir must be a non-empty path");
	if (!Number.isInteger(cfg.pages.keep_days) || cfg.pages.keep_days < 1) throw new ConfigError("pages.keep_days must be an integer >= 1");
	if (!Array.isArray(cfg.knowledge.roots) || cfg.knowledge.roots.length === 0) throw new ConfigError("knowledge.roots must be a non-empty list of paths");
	for (const r of cfg.knowledge.roots) {
		if (typeof r !== "string" || r.length === 0) throw new ConfigError("knowledge.roots entries must be non-empty paths");
	}
	if (!Number.isInteger(cfg.knowledge.max_age_s) || cfg.knowledge.max_age_s < 1) throw new ConfigError("knowledge.max_age_s must be an integer >= 1");
	for (const [job, hours] of Object.entries(cfg.watch.expect)) {
		if (typeof hours !== "number" || !(hours > 0)) throw new ConfigError(`watch.expect.${job} must be a positive number of hours`);
	}
	// P8 (plan 20261027_1130): an empty entry would match nothing under the exact match, but a
	// whitespace one is a typo the owner cannot see — refuse both instead of silently ignoring them.
	if (!Array.isArray(cfg.wip.backup_hook_off) || cfg.wip.backup_hook_off.some(h => typeof h !== "string" || h.trim() === ""))
		throw new ConfigError("wip.backup_hook_off must list host/owner or host/owner/repo entries, none empty");
	if (!Array.isArray(cfg.watch.units) || cfg.watch.units.some(u => typeof u !== "string" || u === "")) {
		throw new ConfigError("watch.units must be a list of non-empty glob strings");
	}
	if (!Number.isInteger(cfg.watch.max_posts_per_run) || cfg.watch.max_posts_per_run < 1) {
		throw new ConfigError("watch.max_posts_per_run must be an integer >= 1");
	}
	if (!Number.isInteger(cfg.watch.interval_min) || cfg.watch.interval_min < 1) {
		throw new ConfigError("watch.interval_min must be an integer >= 1");
	}
	if (!Number.isInteger(cfg.watch.noisy_min) || cfg.watch.noisy_min < 1) {
		throw new ConfigError("watch.noisy_min must be an integer >= 1");
	}
	if (typeof cfg.watch.noisy_ratio !== "number" || !(cfg.watch.noisy_ratio > 0 && cfg.watch.noisy_ratio <= 1)) {
		throw new ConfigError("watch.noisy_ratio must be a number in (0, 1]");
	}
	if (typeof cfg.watch.ci_red_hours !== "number" || !(cfg.watch.ci_red_hours > 0)) {
		throw new ConfigError("watch.ci_red_hours must be a number > 0");
	}
	if (typeof cfg.watch.release_regress_pct !== "number" || !(cfg.watch.release_regress_pct > 0)) {
		throw new ConfigError("watch.release_regress_pct must be a number > 0");
	}
	if (!Number.isInteger(cfg.watch.release_min_calls) || cfg.watch.release_min_calls < 1) {
		throw new ConfigError("watch.release_min_calls must be an integer >= 1");
	}
	if (typeof cfg.watch.attention_enabled !== "boolean") throw new ConfigError("watch.attention_enabled must be a boolean");
	if (!Number.isInteger(cfg.watch.routine_posts_per_window) || !(cfg.watch.routine_posts_per_window >= 0)) throw new ConfigError("watch.routine_posts_per_window must be an integer >= 0");
	if (!Number.isInteger(cfg.watch.routine_window_min) || !(cfg.watch.routine_window_min >= 1)) throw new ConfigError("watch.routine_window_min must be an integer >= 1");
	if (typeof cfg.watch.digest_time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(cfg.watch.digest_time)) throw new ConfigError("watch.digest_time must be HH:MM 00:00-23:59");
	try { Intl.DateTimeFormat("en-US", { timeZone: cfg.watch.digest_tz }).resolvedOptions(); } catch { throw new ConfigError("watch.digest_tz must be an IANA timezone name"); } 
	if (!Number.isInteger(cfg.watch.stall_window_calls) || 1 > cfg.watch.stall_window_calls) {
		throw new ConfigError("watch.stall_window_calls must be an integer >= 1");
	}
	if (!Number.isInteger(cfg.watch.stall_min_bad) || 1 > cfg.watch.stall_min_bad) {
		throw new ConfigError("watch.stall_min_bad must be an integer >= 1");
	}
	if (!Number.isInteger(cfg.watch.stall_near_cap) || 1 > cfg.watch.stall_near_cap) {
		throw new ConfigError("watch.stall_near_cap must be an integer >= 1");
	}
	if (typeof cfg.tuning.enabled !== "boolean") throw new ConfigError("tuning.enabled must be a boolean");
	if (!Number.isInteger(cfg.tuning.min_fires) || cfg.tuning.min_fires < 1) {
		throw new ConfigError("tuning.min_fires must be an integer >= 1");
	}
	if (typeof cfg.tuning.max_useful !== "number" || !(cfg.tuning.max_useful > 0 && cfg.tuning.max_useful <= 1)) {
		throw new ConfigError("tuning.max_useful must be a number in (0, 1]");
	}
	if (!Number.isInteger(cfg.tuning.window_days) || cfg.tuning.window_days < 1) {
		throw new ConfigError("tuning.window_days must be an integer >= 1");
	}
	if (!Number.isInteger(cfg.tuning.probation_days) || cfg.tuning.probation_days < 1) {
		throw new ConfigError("tuning.probation_days must be an integer >= 1");
	}
	if (typeof cfg.tuning.guards !== "boolean") throw new ConfigError("tuning.guards must be a boolean");
	if (!Array.isArray(cfg.tuning.keep_off) || cfg.tuning.keep_off.some((id) => typeof id !== "string")) {
		throw new ConfigError("tuning.keep_off must be a list of strings");
	}
	if (cfg.reuse_map.tool !== "graphify") throw new ConfigError('reuse_map.tool must be "graphify" (PyPI: graphifyy; the only implemented mapping tool)');
	if (!Number.isInteger(cfg.reuse_map.min_cited) || cfg.reuse_map.min_cited < 1) {
		throw new ConfigError("reuse_map.min_cited must be an integer >= 1 (distinct matched files a map line must have cited)");
	}
	if (!Array.isArray(cfg.reuse_map.repos) || cfg.reuse_map.repos.some((r) => typeof r !== "string" || !r.trim())) {
		throw new ConfigError("reuse_map.repos must be a list of repo paths (set by `neurastream reuse on`, never by hand)");
	}
	if (!Array.isArray(cfg.reuse_map.exclude) || cfg.reuse_map.exclude.some((e) => typeof e !== "string" || !e.trim())) {
		throw new ConfigError("reuse_map.exclude must be a list of non-empty glob strings");
	}
	if (cfg.reuse_map.enabled && !cfg.reuse_map.repos.length) {
		throw new ConfigError("reuse_map.enabled is true with an empty reuse_map.repos — run `neurastream reuse on <repo>` first, or set reuse_map.enabled: false");
	}
	if (cfg.reuse_map.enabled && !cfg.review.agents.length) {
		throw new ConfigError("reuse_map.enabled is true but review.agents is empty, which turns the ## Reuse gate off — name an agent in review.agents or set reuse_map.enabled: false");
	}
	for (const p of cfg.metrics.correction_patterns) {
		try {
			RegExp(p, "i");
		} catch {
			throw new ConfigError(`metrics.correction_patterns: not a valid regex: ${p}`);
		}
	}
	if (typeof cfg.metrics.product_cmds !== "object" || cfg.metrics.product_cmds === null || Array.isArray(cfg.metrics.product_cmds))
		throw new ConfigError("metrics.product_cmds must map a repo path to {name: command}");
	for (const [repo, cmds] of Object.entries(cfg.metrics.product_cmds)) {
		if (typeof cmds !== "object" || cmds === null || Array.isArray(cmds)) throw new ConfigError(`metrics.product_cmds.${repo} must map a name to a command`);
		for (const [name, cmd] of Object.entries(cmds)) {
			if (name === "") throw new ConfigError(`metrics.product_cmds.${repo}: command names must be non-empty`);
			if (typeof cmd !== "string" || cmd.trim() === "") throw new ConfigError(`metrics.product_cmds.${repo}.${name} must be a non-empty shell command`);
		}
	}
	for (const [provider, pattern] of Object.entries(cfg.traces.provider.id_patterns)) {
		if (typeof pattern !== "string") throw new ConfigError(`traces.provider.id_patterns.${provider} must be a string`);
		try {
			RegExp(pattern);
		} catch {
			throw new ConfigError(`traces.provider.id_patterns.${provider}: not a valid regex: ${pattern}`);
		}
	}
	for (const [model, row] of Object.entries(cfg.traces.provider.prices)) {
		for (const key of ["input", "output", "cache_read", "cache_write"] as const) {
			if (typeof row[key] !== "number" || !Number.isFinite(row[key])) {
				throw new ConfigError(`traces.provider.prices.${model}.${key} must be a number`);
			}
		}
	}
	if (typeof cfg.traces.bloat.first_call_max !== "number" || !Number.isFinite(cfg.traces.bloat.first_call_max) || !(cfg.traces.bloat.first_call_max > 0)) {
		throw new ConfigError("traces.bloat.first_call_max must be a number > 0");
	}
	if (typeof cfg.traces.bloat.ratio_of_limit !== "number" || !Number.isFinite(cfg.traces.bloat.ratio_of_limit) || !(cfg.traces.bloat.ratio_of_limit > 0) || cfg.traces.bloat.ratio_of_limit > 1) {
		throw new ConfigError("traces.bloat.ratio_of_limit must be a number in (0, 1]");
	}
	if (!Array.isArray(cfg.traces.bloat.aggregate_apis) || cfg.traces.bloat.aggregate_apis.some((api) => typeof api !== "string" || api === "")) {
		throw new ConfigError("traces.bloat.aggregate_apis must be a list of non-empty strings");
	}
	for (const [model, limit] of Object.entries(cfg.traces.bloat.context_limits)) {
		if (typeof limit !== "number" || !Number.isFinite(limit) || !(limit > 0)) {
			throw new ConfigError(`traces.bloat.context_limits.${model} must be a number > 0`);
		}
	}
	if (typeof cfg.traces.bloat.tool_group !== "string" || cfg.traces.bloat.tool_group === "") {
		throw new ConfigError("traces.bloat.tool_group must be a non-empty string");
	}
	try {
		RegExp(cfg.traces.bloat.tool_group);
	} catch {
		throw new ConfigError(`traces.bloat.tool_group: not a valid regex: ${cfg.traces.bloat.tool_group}`);
	}
	if (!Number.isInteger(cfg.incidents.bypass_window_sec) || cfg.incidents.bypass_window_sec < 1) {
		throw new ConfigError("incidents.bypass_window_sec must be an integer >= 1");
	}
	if (typeof cfg.incidents.bypass_similarity !== "number" || !(cfg.incidents.bypass_similarity > 0) || cfg.incidents.bypass_similarity > 1) {
		throw new ConfigError("incidents.bypass_similarity must be a number in (0, 1]");
	}
	for (const rule of cfg.brief.repo_rules) {
		for (const key of ["match", "require", "first", "unless"] as const) {
			const pattern = rule[key];
			if (pattern === undefined) continue;
			try {
				RegExp(pattern, "i");
			} catch {
				throw new ConfigError(`brief.repo_rules.${key}: not a valid regex: ${pattern}`);
			}
		}
		if (!rule.message) throw new ConfigError("brief.repo_rules.message must be a non-empty string");
	}
	for (const list of [cfg.traces.allowed_hosts, cfg.traces.owned_repos, cfg.traces.actions.secret_globs, cfg.traces.actions.net_tools, cfg.traces.actions.shell_patterns, cfg.traces.actions.write_roots, cfg.traces.actions.deny_globs]) {
		if (list.some((v) => typeof v !== "string" || v === "")) {
			throw new ConfigError("traces lists must be non-empty strings");
		}
	}
	if (!(cfg.traces.efficiency.repeat_read_min >= 2)) {
		throw new ConfigError("traces.efficiency.repeat_read_min must be >= 2");
	}
	if (cfg.traces.efficiency.guard_prefixes.some((p) => typeof p !== "string" || p === "")) {
		throw new ConfigError("traces.efficiency.guard_prefixes must be non-empty strings");
	}
	try {
		RegExp(cfg.traces.efficiency.poll_pattern);
	} catch {
		throw new ConfigError(`traces.efficiency.poll_pattern: not a valid regex: ${cfg.traces.efficiency.poll_pattern}`);
	}
	const briefs = cfg.traces.briefs;
	for (const key of ["verify_pattern", "phase_pattern", "plan_pattern"] as const) {
		if (typeof briefs[key] !== "string") throw new ConfigError(`traces.briefs.${key} must be a string`);
		try {
			RegExp(briefs[key]);
		} catch {
			throw new ConfigError(`traces.briefs.${key}: not a valid regex: ${briefs[key]}`);
		}
	}
	if (!Number.isInteger(briefs.min_n) || briefs.min_n < 1) throw new ConfigError("traces.briefs.min_n must be an integer >= 1");
	const edges = briefs.char_buckets;
	if (!Array.isArray(edges) || edges.some((v, i) => !Number.isInteger(v) || v < 1 || (i > 0 && v <= edges[i - 1]!))) {
		throw new ConfigError("traces.briefs.char_buckets must be ascending positive integers");
	}
	if (cfg.secrets.proxy !== "none" && cfg.secrets.proxy !== "secretgate") {
		throw new ConfigError('secrets.proxy must be "none" or "secretgate"');
	}
	if (typeof cfg.secrets.redact !== "boolean") throw new ConfigError("secrets.redact must be true or false");
	if (!Array.isArray(cfg.secrets.known_value_files) || cfg.secrets.known_value_files.some((p) => typeof p !== "string" || p === "")) {
		throw new ConfigError("secrets.known_value_files must be a list of non-empty paths");
	}
	if (!Array.isArray(cfg.secrets.extra_patterns)) throw new ConfigError("secrets.extra_patterns must be a list");
	for (const pattern of cfg.secrets.extra_patterns) {
		if (!isObj(pattern) || typeof pattern.type !== "string" || pattern.type === "" || typeof pattern.regex !== "string" || pattern.regex === "") {
			throw new ConfigError("secrets.extra_patterns entries must be {type, regex} with non-empty strings");
		}
		try {
			RegExp(pattern.regex);
		} catch {
			throw new ConfigError(`secrets.extra_patterns.${pattern.type}: not a valid regex: ${pattern.regex}`);
		}
	}
	if (typeof cfg.recall.topics_model !== "string") throw new ConfigError('recall.topics_model must be a string ("" = off)');
	if (typeof cfg.recall.topics_effort !== "string") throw new ConfigError('recall.topics_effort must be a string ("" = none)');
	if (!Number.isInteger(cfg.recall.topics_every) || cfg.recall.topics_every < 1) throw new ConfigError("recall.topics_every must be an integer >= 1");
	for (const [key, value] of Object.entries(cfg.paths)) {
		if (key === "work_roots") {
			if (!Array.isArray(value) || value.some(v => typeof v !== "string")) {
				throw new ConfigError("paths.work_roots must be a list of strings");
			}
			continue;
		}
		if (typeof value !== "string") throw new ConfigError(`paths.${key} must be a string`);
	}
}

export interface LoadOptions {
	file?: string;
	home?: string;
	env?: NodeJS.ProcessEnv;
	template?: string;
}

// Old keys that still load, each with a notice to rename or delete it. "glm:" moves to "quota:" and
// "ui:" to "workspace:" only when the new key is absent; with both present, the old key stays and
// fails as an unknown key.
function migrateLegacy(user: Record<string, unknown>, file: string, notices: string[]): Record<string, unknown> {
	const out = { ...user };
	if ("glm" in out && !("quota" in out)) {
		out.quota = out.glm;
		delete out.glm;
		notices.push(`config "glm:" is now "quota:"; rename it in ${file}`);
	}
	if ("ui" in out && !("workspace" in out)) {
		out.workspace = out.ui;
		delete out.ui;
		notices.push(`config "ui:" is now "workspace:"; rename it in ${file}`);
	}
	if ("pm" in out) {
		delete out.pm;
		notices.push(`config "pm:" was removed; delete it from ${file}`);
	}
	if (isObj(out.queue)) {
		const queue = { ...out.queue };
		out.queue = queue;
		for (const key of ["background_max_lines", "priority_id", "cancel_min_words", "repo_index", "cancelled_rel"]) {
			if (key in queue) {
				delete queue[key];
				notices.push(`config "queue.${key}" was removed; delete it from ${file}`);
			}
		}
	}
	return out;
}

export function loadConfig(opts: LoadOptions = {}): Config {
	const home = opts.home ?? homedir();
	const template = parseYaml(readFileSync(opts.template ?? TEMPLATE_PATH, "utf8"), "defaults");
	const file = opts.file ?? configFile(home);
	const notices: string[] = [];
	let merged: unknown = template;
	if (existsSync(file)) {
		let user = parseYaml(readFileSync(file, "utf8"), file);
		if (isObj(user)) user = migrateLegacy(user, file, notices);
		merged = merge(template, user, "");
	}
	if (!isObj(merged)) throw new ConfigError("config must be an object");
	applyEnv(merged, opts.env ?? process.env);
	const expanded = expand(merged, home) as Config;
	expanded.notices = notices;
	expanded.file = file;
	check(expanded);
	return expanded;
}
