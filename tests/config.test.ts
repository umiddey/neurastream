import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, TEMPLATE_PATH } from "../src/core/config.ts";
import type { RunSource } from "../src/core/adapter.ts";
import { toExtensionResult } from "../src/adapters/omp/index.ts";

const home = "/tmp/neurastream-home-config";

const cfgTmpDirs: string[] = [];
afterAll(() => {
	for (const dir of cfgTmpDirs) rmSync(dir, { recursive: true, force: true });
});

function withFile(yaml: string) {
	const dir = mkdtempSync(join(tmpdir(), "neurastream-cfg-"));
	cfgTmpDirs.push(dir);
	const file = join(dir, "config.yml");
	writeFileSync(file, yaml);
	return file;
}

describe("loadConfig", () => {
	test("defaults match today's thresholds", () => {
		const cfg = loadConfig({ file: "/tmp/neurastream-home-config/missing.yml", home, env: {} });
		expect(cfg.score.diagnose_weight).toBe(4);
		expect(cfg.score.penalties["false-claim"]).toBe(5);
		expect(cfg.score.penalties["rule-break"]).toBe(2);
		expect(cfg.score.penalties["escaped-defect"]).toBe(8);
		expect(cfg.guards.sub_warn_calls).toBe(90);
		expect(cfg.guards.sub_max_calls).toBe(100);
		expect(cfg.guards.main_edit_limit).toBe(5);
		expect(cfg.guards.main_window_min).toBe(15);
		expect(cfg.ledger.max_running_per_provider).toBe(2);
		expect(cfg.wip.limit).toBe(6);
		expect(cfg.machine.avail_min_mb).toBe(3072);
		expect(cfg.paths.home).toBe(home);
		expect(cfg.paths.agent_dir).toBe(`${home}/.config/neurastream`);
		expect(cfg.paths.work_roots).toEqual([]);
		expect(cfg.ledger.providers.length).toBe(7);
	});

	test("rollover defaults to 5 MB when the user file has no rollover key", () => {
		const cfg = loadConfig({ file: withFile("wip:\n  limit: 3\n"), home, env: {} });
		expect(cfg.rollover.max_session_mb).toBe(5);
		expect(cfg.rollover.enabled).toBe(true);
		expect(cfg.rollover.exit_grace_s).toBe(20);
	});

	test("quota economics defaults are neutral: nominal USD, no accounts, and no advisory (P3)", () => {
		const cfg = loadConfig({ file: "/tmp/neurastream-home-config/missing.yml", home, env: {} });
		expect(cfg.quota.nominal_currency).toBe("USD");
		expect(cfg.quota.accounts).toEqual({});
		expect(cfg.quota.advisory_enabled).toBe(false);
		expect(cfg.quota.reserves).toEqual({});
	});

	test("quota advisory config rejects bad reserves and a non-boolean toggle", () => {
		expect(() => loadConfig({ file: withFile('quota:\n  reserves:\n    shared: 5\n'), home, env: {} })).toThrow(/quota\.reserves/);
		expect(() => loadConfig({ file: withFile('quota:\n  reserves:\n    "shared|short": -1\n'), home, env: {} })).toThrow(/quota\.reserves/);
		expect(() => loadConfig({ file: withFile('quota:\n  advisory_enabled: "yes"\n'), home, env: {} })).toThrow(/advisory_enabled/);
		const ok = loadConfig({ file: withFile('quota:\n  advisory_enabled: true\n  reserves:\n    "shared|short": 5\n'), home, env: {} });
		expect(ok.quota.advisory_enabled).toBe(true);
		expect(ok.quota.reserves).toEqual({ "shared|short": 5 });
	});
	test("quota accounts load subscription terms and reject overlapping periods, bad fees and currencies", () => {
		const ok = withFile('quota:\n  nominal_currency: "EUR"\n  accounts:\n    shared:\n      currency: "EUR"\n      fixed_fee: 20\n      periods:\n        - { from: 100, to: 200 }\n        - { from: 200, to: 300 }\n');
		const cfg = loadConfig({ file: ok, home, env: {} });
		expect(cfg.quota.accounts["shared"]).toEqual({ currency: "EUR", fixed_fee: 20, periods: [{ from: 100, to: 200 }, { from: 200, to: 300 }] });
		expect(() => loadConfig({ file: withFile('quota:\n  accounts:\n    shared: { currency: "EUR", fixed_fee: 20, periods: [{ from: 100, to: 250 }, { from: 200, to: 300 }] }\n'), home, env: {} })).toThrow(/quota\.accounts\.shared\.periods/);
		expect(() => loadConfig({ file: withFile('quota:\n  accounts:\n    shared: { currency: "EUR", fixed_fee: -1, periods: [] }\n'), home, env: {} })).toThrow(/quota\.accounts\.shared/);
		expect(() => loadConfig({ file: withFile('quota:\n  accounts:\n    shared: { currency: "eur", fixed_fee: 1, periods: [] }\n'), home, env: {} })).toThrow(/quota\.accounts\.shared/);
		expect(() => loadConfig({ file: withFile('quota:\n  nominal_currency: "US"\n'), home, env: {} })).toThrow(/nominal_currency/);
	});

	test("user file merges one object level and replaces arrays", () => {
		const file = withFile("score:\n  penalties:\n    false-claim: 9\nledger:\n  providers: [one]\n");
		const cfg = loadConfig({ file, home, env: {} });
		expect(cfg.score.penalties["false-claim"]).toBe(9);
		expect(cfg.score.penalties["rule-break"]).toBe(2);
		expect(cfg.score.diagnose_weight).toBe(4);
		expect(cfg.ledger.providers).toEqual(["one"]);
	});

	test("unknown key and bad type are rejected", () => {
		expect(() => loadConfig({ file: withFile("nope: 1\n"), home, env: {} })).toThrow(ConfigError);
		expect(() => loadConfig({ file: withFile("wip:\n  limit: lots\n"), home, env: {} })).toThrow(/must be a number/);
	});

	test("queue.shares is off by default and takes only weights above 0", () => {
		const load = (weight: string) => loadConfig({ file: withFile(`queue:\n  shares:\n    ~/app: ${weight}\n`), home, env: {} }).queue.shares;
		expect(loadConfig({ file: withFile("queue: {}\n"), home, env: {} }).queue.shares).toEqual({});
		expect(load("0.5")).toEqual({ "~/app": 0.5 });
		for (const bad of ["0", "-1", ".inf", "lots"]) expect(() => load(bad)).toThrow("queue.shares.~/app must be a number above 0");
	});

	// The pre-rename `ui:` block (plan team-queue P0): it loads as `workspace:` with a rename
	// notice — moved only when `workspace:` is absent, the `glm:` → `quota:` precedent.
	test("a legacy ui: block loads as workspace: with a rename notice", () => {
		const file = withFile('ui:\n  enabled: true\n  port: 7787\n  owner_login: "a@b.c"\n  allow_this_machine: false\n');
		const cfg = loadConfig({ file, home, env: {} });
		expect(cfg.workspace).toEqual({ enabled: true, port: 7787, owner_login: "a@b.c", allow_this_machine: false });
		expect(cfg.notices).toEqual([`config "ui:" is now "workspace:"; rename it in ${file}`]);
	});

	test("ui: next to workspace: is not a legacy key: it fails as unknown", () => {
		const file = withFile('workspace:\n  enabled: false\nui:\n  enabled: true\n');
		expect(() => loadConfig({ file, home, env: {} })).toThrow("unknown key ui");
	});

	test("warn above max is rejected", () => {
		const file = withFile("guards:\n  sub_warn_calls: 200\n  sub_max_calls: 100\n");
		expect(() => loadConfig({ file, home, env: {} })).toThrow(/sub_warn_calls/);
	});

	test("main call-cap defaults load (plan 20261028_1545 P1)", () => {
		const cfg = loadConfig({ file: "/tmp/neurastream-home-config/missing.yml", home, env: {} });
		expect(cfg.guards.main_warn_calls).toBe(12);
		expect(cfg.guards.main_max_calls).toBe(15);
		expect(cfg.guards.main_call_exempt_tools).toEqual(["task", "todo", "ask", "wait"]);
	});

	test("main warn above max is rejected; max 0 (off) loads with the default warn", () => {
		const file = withFile("guards:\n  main_warn_calls: 20\n  main_max_calls: 15\n");
		expect(() => loadConfig({ file, home, env: {} })).toThrow(/guards.main_warn_calls must be <= guards.main_max_calls/);
		const off = loadConfig({ file: withFile("guards:\n  main_max_calls: 0\n"), home, env: {} });
		expect(off.guards.main_max_calls).toBe(0);
		expect(off.guards.main_warn_calls).toBe(12);
	});

	test("env overrides win over the file", () => {
		const file = withFile("wip:\n  limit: 3\n");
		const cfg = loadConfig({ file, home, env: { WIP_LIMIT: "9", QUEUE_INDEX: "~/q.md" } });
		expect(cfg.wip.limit).toBe(9);
		expect(cfg.paths.queue_index).toBe(`${home}/q.md`);
	});

	test("bad YAML is rejected", () => {
		expect(() => loadConfig({ file: withFile(":\n  - ["), home, env: {} })).toThrow(/YAML did not parse/);
	});

	test("knowledge defaults carry the roots template and expand $HOME", () => {
		const cfg = loadConfig({ file: "/tmp/neurastream-home-config/missing.yml", home, env: {} });
		expect(cfg.knowledge.roots).toEqual([`${home}/projects`, `${home}/Work`]);
		expect(cfg.knowledge.max_age_s).toBe(300);
		const own = loadConfig({ file: withFile('knowledge:\n  roots: ["~/pages"]\n'), home, env: {} });
		expect(own.knowledge.roots).toEqual([`${home}/pages`]);
		expect(own.knowledge.max_age_s).toBe(300);
	});

	test("knowledge rejects empty roots and a bad max_age_s", () => {
		expect(() => loadConfig({ file: withFile("knowledge:\n  roots: []\n"), home, env: {} })).toThrow(/knowledge.roots/);
		expect(() => loadConfig({ file: withFile("knowledge:\n  max_age_s: 0\n"), home, env: {} })).toThrow(
			/knowledge.max_age_s/,
		);
		expect(() => loadConfig({ file: withFile("knowledge:\n  max_age_s: many\n"), home, env: {} })).toThrow(/must be a number/);
	});

	test("review.plan defaults on and review.code off (P6)", () => {
		const cfg = loadConfig({ file: "/tmp/neurastream-home-config/missing.yml", home, env: {} });
		expect(cfg.review.plan).toBe(true);
		expect(cfg.review.code).toBe(false);
	});

	test("review.plan and review.code reject non-boolean values (P6)", () => {
		expect(() => loadConfig({ file: withFile('review:\n  plan: "true"\n'), home, env: {} })).toThrow(/review\.plan/);
		expect(() => loadConfig({ file: withFile("review:\n  code: 1\n"), home, env: {} })).toThrow(/review\.code/);
	});
});

describe("adapter", () => {
	test("a run source satisfies the interface", () => {
		const src: RunSource = { listRuns: () => [], mainSession: () => null };
		expect(src.listRuns(0)).toEqual([]);
		expect(toExtensionResult({ allow: false, reason: "no" })).toEqual({
			block: true,
			reason: "no",
			decision: "block",
		});
		expect(toExtensionResult({ allow: true, reason: "", inject: "left" })).toEqual({ additionalContext: "left" });
	});
});

describe("core has no harness name", () => {
	function filesUnder(dir: string): string[] {
		const out: string[] = [];
		for (const name of readdirSync(dir)) {
			const p = join(dir, name);
			if (statSync(p).isDirectory()) out.push(...filesUnder(p));
			else out.push(p);
		}
		return out;
	}

	test("src/core matches none of the forbidden tokens", () => {
		const root = join(import.meta.dir, "../src/core");
		const hits: string[] = [];
		// Same six tokens as the plan grep, matched as whole words (I-20261028-136): word edges are
		// alphanumeric, so ".omp", "OMP_DATA" and "oh-my-pi" in quotes still count, while ordinary
		// English that merely contains the letters — "comparable", "complete", "prompt" — does not.
		const rx = /(?<![A-Za-z0-9])(?:omp|oh-my-pi|claude|opencode|codex|cursor)(?![A-Za-z0-9])/i;
		const forbiddenHits = (text: string): boolean => rx.test(text);
		for (const file of filesUnder(root)) {
			if (forbiddenHits(readFileSync(file, "utf8"))) hits.push(file.slice(root.length + 1));
		}
		expect(hits).toEqual([]);
		expect(forbiddenHits('const x = process.env.OMP_DATA;')).toBe(true);
		expect(forbiddenHits('import { x } from "oh-my-pi/adapters";')).toBe(true);
		expect(forbiddenHits("the comparable interface and every prompt")).toBe(false);
		expect(readFileSync(TEMPLATE_PATH, "utf8").length).toBeGreaterThan(100);
	});
});

describe("write_check config", () => {
	test("defaults ship off and sub-only", () => {
		const cfg = loadConfig({ file: "/tmp/neurastream-home-config/missing.yml", home, env: {} });
		expect(cfg.write_check.enabled).toBe(false);
		expect(cfg.write_check.applies_to).toBe("sub");
		expect(cfg.write_check.suppress).toContain("@ts-ignore");
	});

	test("a user file turns it on and keeps the template linters", () => {
		const cfg = loadConfig({ file: withFile("write_check:\n  enabled: true\n"), home, env: {} });
		expect(cfg.write_check.enabled).toBe(true);
		expect(cfg.write_check.linters.length).toBe(2);
	});

	test("a bad suppress regex names the key", () => {
		const file = withFile('write_check:\n  suppress: "("\n');
		expect(() => loadConfig({ file, home, env: {} })).toThrow("write_check.suppress");
	});

	test("an ext without a leading dot names the key", () => {
		const file = withFile(
			'write_check:\n  linters: [{ext: ["py"], argv: ["ruff", "{file}"], pattern: "(?<rule>\\\\S+)"}]\n',
		);
		expect(() => loadConfig({ file, home, env: {} })).toThrow("write_check.linters[0].ext");
	});

	test("an argv without {file} names the key", () => {
		const file = withFile(
			'write_check:\n  linters: [{ext: [".py"], argv: ["ruff", "check"], pattern: "(?<rule>\\\\S+)"}]\n',
		);
		expect(() => loadConfig({ file, home, env: {} })).toThrow("write_check.linters[0].argv");
	});

	test("a pattern without the rule group names the key", () => {
		const file = withFile(
			'write_check:\n  linters: [{ext: [".py"], argv: ["ruff", "{file}"], pattern: "(\\\\S+)"}]\n',
		);
		expect(() => loadConfig({ file, home, env: {} })).toThrow("write_check.linters[0].pattern");
	});

	test("applies_to other than sub or all names the key", () => {
		const file = withFile("write_check:\n  applies_to: main\n");
		expect(() => loadConfig({ file, home, env: {} })).toThrow("write_check.applies_to");
	});

	test("a bad defer_rules entry names the key (I-20261028-166)", () => {
		const file = withFile('write_check:\n  defer_rules: [""]\n');
		expect(() => loadConfig({ file, home, env: {} })).toThrow("write_check.defer_rules");
	});
	test("only_with_config with a bad entry names the key (P10)", () => {
		const file = withFile('write_check:\n  linters: [{ext: [".py"], argv: ["ruff", "{file}"], pattern: "(?<rule>\\\\S+)", only_with_config: [""]}]\n');
		expect(() => loadConfig({ file, home, env: {} })).toThrow("write_check.linters[0].only_with_config");
	});

	test("only_with_config accepts a list of file names (P10)", () => {
		const file = withFile('write_check:\n  linters: [{ext: [".py"], argv: ["ruff", "{file}"], pattern: "(?<rule>\\\\S+)", only_with_config: ["ruff.toml", ".ruff.toml"]}]\n');
		const cfg = loadConfig({ file, home, env: {} });
		expect(cfg.write_check.linters[0]!.only_with_config).toEqual(["ruff.toml", ".ruff.toml"]);
	});
});

// Topic index config (plan 20261109_2335, P7 l). Red until P9 adds the recall keys.
describe("recall topics config", () => {
	test("recall.topics_model is a string, default empty (off)", () => {
		const cfg = loadConfig({ file: withFile("recall:\n  topics_model: \"zai/glm-5.3-flash\"\n"), home, env: {} });
		expect(cfg.recall.topics_model).toBe("zai/glm-5.3-flash");
		expect(loadConfig({ file: withFile("{}\n"), home, env: {} }).recall.topics_model).toBe("");
	});

	test("recall.topics_effort defaults to xhigh and takes any string", () => {
		expect(loadConfig({ file: withFile("{}\n"), home, env: {} }).recall.topics_effort).toBe("xhigh");
		expect(loadConfig({ file: withFile("recall:\n  topics_effort: \"\"\n"), home, env: {} }).recall.topics_effort).toBe("");
	});

	test("recall.topics_every defaults to 30 and accepts an integer >= 1", () => {
		expect(loadConfig({ file: withFile("{}\n"), home, env: {} }).recall.topics_every).toBe(30);
		expect(loadConfig({ file: withFile("recall:\n  topics_every: 5\n"), home, env: {} }).recall.topics_every).toBe(5);
	});

	test.each([
		["topics_every 0", "recall:\n  topics_every: 0\n"],
		["topics_every 2.5", "recall:\n  topics_every: 2.5\n"],
		["topics_every as a string", "recall:\n  topics_every: \"30\"\n"],
		["topics_model as a number", "recall:\n  topics_model: 5\n"],
	])("%s is rejected", (_name, yaml) => {
		expect(() => loadConfig({ file: withFile(yaml), home, env: {} })).toThrow(/recall\.topics_(every|model)/);
	});
});

describe("tuning config", () => {
	test("defaults load when the block is absent, and keep_off defaults to []", () => {
		const cfg = loadConfig({ file: withFile("wip:\n  limit: 3\n"), home, env: {} });
		expect(cfg.tuning).toEqual({
			enabled: true,
			min_fires: 20,
			max_useful: 0.1,
			window_days: 7,
			probation_days: 7,
			guards: false,
			keep_off: [],
		});
	});

	test("a keep_off list round-trips", () => {
		const cfg = loadConfig({ file: withFile("tuning:\n  keep_off: [ci-red-mr, tool-crash]\n"), home, env: {} });
		expect(cfg.tuning.keep_off).toEqual(["ci-red-mr", "tool-crash"]);
	});

	test("a non-array keep_off is rejected", () => {
		expect(() => loadConfig({ file: withFile("tuning:\n  keep_off: tool-crash\n"), home, env: {} })).toThrow(/tuning\.keep_off/);
	});

	test("a keep_off entry that is not a string is rejected", () => {
		expect(() => loadConfig({ file: withFile("tuning:\n  keep_off: [1]\n"), home, env: {} })).toThrow(/tuning\.keep_off/);
	});
});

// Reuse map config (plan 20261122_1828_reuse_map P1b): default off, validation beside tuning's.
describe("reuse_map config", () => {
	test("defaults load when the block is absent: off, graphify, min_cited 2, empty lists", () => {
		const cfg = loadConfig({ file: withFile("{}\n"), home, env: {} });
		expect(cfg.reuse_map).toEqual({ enabled: false, tool: "graphify", min_cited: 2, repos: [], exclude: [] });
	});

	test("a full block round-trips", () => {
		const yaml = 'reuse_map:\n  enabled: true\n  tool: graphify\n  min_cited: 3\n  repos: ["/repos/a"]\n  exclude: ["vendor/**"]\n';
		expect(loadConfig({ file: withFile(yaml), home, env: {} }).reuse_map).toEqual({
			enabled: true,
			tool: "graphify",
			min_cited: 3,
			repos: ["/repos/a"],
			exclude: ["vendor/**"],
		});
	});

	test.each([
		["tool typo-squat", 'reuse_map:\n  tool: graphify-pro\n', /reuse_map\.tool must be "graphify"/],
		["min_cited 0", "reuse_map:\n  min_cited: 0\n", /reuse_map\.min_cited must be an integer >= 1/],
		["min_cited as a string", 'reuse_map:\n  min_cited: "2"\n', /reuse_map\.min_cited/],
		["repos with a number", "reuse_map:\n  repos: [1]\n", /reuse_map\.repos must be a list of repo paths/],
		["exclude with an empty string", 'reuse_map:\n  exclude: [""]\n', /reuse_map\.exclude must be a list of non-empty glob strings/],
	])("%s is rejected", (_name, yaml, re) => {
		expect(() => loadConfig({ file: withFile(yaml), home, env: {} })).toThrow(re);
	});

	test("enabled with an empty repos list names the reuse on fix", () => {
		expect(() => loadConfig({ file: withFile("reuse_map:\n  enabled: true\n"), home, env: {} })).toThrow(
			/reuse_map\.enabled is true with an empty reuse_map\.repos — run `neurastream reuse on <repo>`/,
		);
	});

	test("enabled with an empty review.agents list names the ## Reuse conflict", () => {
		const yaml = "review:\n  agents: []\nreuse_map:\n  enabled: true\n  repos: [\"/repos/a\"]\n";
		expect(() => loadConfig({ file: withFile(yaml), home, env: {} })).toThrow(/review\.agents is empty/);
	});

	test("enabled with a repo and a review agent loads", () => {
		const yaml = 'review:\n  agents: [reviewer]\nreuse_map:\n  enabled: true\n  repos: ["/repos/a"]\n';
		expect(loadConfig({ file: withFile(yaml), home, env: {} }).reuse_map.enabled).toBe(true);
	});
});
