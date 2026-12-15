// Runtime child environment (plan 20261215_1200 P3): every spawnSync child must see the CURRENT
// process.env at call time, not the env snapshotted when this process started. The file imports
// the target modules under sandbox env A (HOME A / PATH A), flips process.env to sandbox env B,
// then drives the real public entrypoints and default runners. A/B stub executables answer with
// tag-distinct payloads and record the $HOME they were handed, so lookup (which stub ran) and
// inherited env (which HOME the child saw) are proven separately. PATH B carries BIN_B before
// BIN_A, so an env value captured at import time would answer with the A tag, and the startup
// PATH would find no stub at all. No network, no real services: localhost:57731 is intentionally
// unbound, and every stub is a `#!/bin/sh` script of builtins only.
//
// The target imports below are deliberately dynamic (module-loading boundary test): the plan
// requires importing the targets under env A, before any test flips process.env to env B, so a
// value captured at module init would take A — static top-level imports cannot do that.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "../src/core/config.ts";
import type { RunSource } from "../src/core/adapter.ts";
import type { TeamEntry } from "../src/core/team-client.ts";
import type { WriteCheckConfig } from "../src/core/write-check.ts";
import type * as procMod from "../src/core/proc.ts";
import type * as mainHealthMod from "../src/core/main-health.ts";
import type * as tailscaleMod from "../src/core/tailscale.ts";
import type * as reuseMod from "../src/core/reuse-map.ts";
import type * as pagesMod from "../src/core/pages-setup.ts";
import type * as pagesDoctorMod from "../src/core/pages-doctor.ts";
import type * as heavyRunMod from "../src/core/heavy-run.ts";
import type * as ciMod from "../src/core/ci.ts";
import type * as teamMod from "../src/core/team-client.ts";
import type * as cancelMod from "../src/core/queue-cancel.ts";
import type * as closeMod from "../src/core/queue-close.ts";
import type * as writeCheckMod from "../src/core/write-check.ts";
import type * as watchMod from "../src/core/watch.ts";
import type * as uiMod from "../src/core/ui-setup.ts";
import type * as watchSetupMod from "../src/cli/watch-setup.ts";
import type * as wipMod from "../src/core/wip-setup.ts";
import type * as probeMod from "../src/core/limit-probe.ts";
import type * as waitingMod from "../src/core/waiting-check.ts";
import type * as configMod from "../src/core/config.ts";
import type * as queueLibMod from "../src/core/queue/lib.ts";
import type * as sharedMod from "../src/adapters/shared.ts";

interface Mods {
	proc: typeof procMod;
	mainHealth: typeof mainHealthMod;
	tailscale: typeof tailscaleMod;
	reuse: typeof reuseMod;
	pages: typeof pagesMod;
	pagesDoctor: typeof pagesDoctorMod;
	heavyRun: typeof heavyRunMod;
	ci: typeof ciMod;
	team: typeof teamMod;
	cancel: typeof cancelMod;
	close: typeof closeMod;
	writeCheck: typeof writeCheckMod;
	watch: typeof watchMod;
	ui: typeof uiMod;
	watchSetup: typeof watchSetupMod;
	wip: typeof wipMod;
	probe: typeof probeMod;
	waiting: typeof waitingMod;
	config: typeof configMod;
	queueLib: typeof queueLibMod;
	shared: typeof sharedMod;
}

async function importTargets(): Promise<Mods> {
	return {
		proc: await import("../src/core/proc.ts"),
		mainHealth: await import("../src/core/main-health.ts"),
		tailscale: await import("../src/core/tailscale.ts"),
		reuse: await import("../src/core/reuse-map.ts"),
		pages: await import("../src/core/pages-setup.ts"),
		pagesDoctor: await import("../src/core/pages-doctor.ts"),
		heavyRun: await import("../src/core/heavy-run.ts"),
		ci: await import("../src/core/ci.ts"),
		team: await import("../src/core/team-client.ts"),
		cancel: await import("../src/core/queue-cancel.ts"),
		close: await import("../src/core/queue-close.ts"),
		writeCheck: await import("../src/core/write-check.ts"),
		watch: await import("../src/core/watch.ts"),
		ui: await import("../src/core/ui-setup.ts"),
		watchSetup: await import("../src/cli/watch-setup.ts"),
		wip: await import("../src/core/wip-setup.ts"),
		probe: await import("../src/core/limit-probe.ts"),
		waiting: await import("../src/core/waiting-check.ts"),
		config: await import("../src/core/config.ts"),
		queueLib: await import("../src/core/queue/lib.ts"),
		shared: await import("../src/adapters/shared.ts"),
	};
}

const TMP = mkdtempSync(join(tmpdir(), "neurastream-env-"));
const HOME_A = join(TMP, "home-a");
const HOME_B = join(TMP, "home-b");
const BIN_A = join(TMP, "bin-a");
const BIN_B = join(TMP, "bin-b");
const REC = join(TMP, "rec");
const REPO = join(TMP, "repo");
const AGENT = join(HOME_B, "agent");
const QUEUE_STATE = join(HOME_B, "state");
const INDEX = join(AGENT, "INDEX.md");
const PLAN_DONE = join(REPO, "docs/plans/20261020_1200_done.md");

const ENV_BEFORE = {
	HOME: process.env.HOME,
	PATH: process.env.PATH,
	LOCK: process.env.NEURASTREAM_HEAVY_LOCK,
};
// Real dirs keep sh/bash/git/ps/date available; BIN_B wins lookups, BIN_A second so a value
// captured at import time answers with the A tag instead of passing unnoticed.
const PATH_A = `${BIN_A}:${ENV_BEFORE.PATH ?? ""}`;
const PATH_B = `${BIN_B}:${BIN_A}:${dirname(process.execPath)}:${ENV_BEFORE.PATH ?? ""}`;

function setEnv(home: string, path: string): void {
	process.env.HOME = home;
	process.env.PATH = path;
}
function restoreEnv(): void {
	setEnv(ENV_BEFORE.HOME ?? "", ENV_BEFORE.PATH ?? "");
	if (ENV_BEFORE.LOCK === undefined) delete process.env.NEURASTREAM_HEAVY_LOCK;
	else process.env.NEURASTREAM_HEAVY_LOCK = ENV_BEFORE.LOCK;
}

let mods: Mods | null = null;
async function loadTargets(): Promise<Mods> {
	if (mods) return mods;
	setEnv(HOME_A, PATH_A);
	try {
		mods = await importTargets();
	} finally {
		restoreEnv();
	}
	return mods;
}

/** Runs one test body under env B: every child spawned inside sees HOME B / PATH B. */
async function underB<T>(body: (m: Mods) => T | Promise<T>): Promise<T> {
	const m = await loadTargets();
	setEnv(HOME_B, PATH_B);
	try {
		return await body(m);
	} finally {
		restoreEnv();
	}
}

function cfgOf(m: Mods): Config {
	return { ...m.config.loadConfig({ home: HOME_B, env: {} }) };
}

function stub(dir: string, name: string, body: string): void {
	const file = join(dir, name);
	writeFileSync(file, `#!/bin/sh\n${body}`);
	chmodSync(file, 0o755);
}
const recordHome = (tool: string) => `printf '%s\\n' "$HOME" >> '${REC}/${tool}'`;

function writeStubs(dir: string, tag: string): void {
	stub(dir, "wip-check", `${recordHome("wip-check")}
printf 'UNLANDED ${tag}:3\\nDIRTY ${tag}:2\\n'`);
	stub(dir, "graphify", `${recordHome("graphify")}
case "$1" in
  --version) printf 'graphify 1.2.3-${tag} home=%s\\n' "$HOME" ;;
  *) printf 'hits-${tag}\\n' ;;
esac`);
	stub(dir, "tailscale", `${recordHome("tailscale")}
case "$1" in
  ip) printf '100.64.0.${tag === "b" ? 2 : 1}\\n' ;;
  status)
    if [ "$2" = "--self" ]; then
      printf '{"Self":{"DNSName":"host-${tag}.tailnetscale."}}\\n'
    else
      printf '{"BackendState":"Running","User":{"u1":{"LoginName":"user-${tag}@example.com"}}}\\n'
    fi ;;
  whois) printf '{"UserProfile":{"LoginName":"who-${tag}@example.com"}}\\n' ;;
  *) exit 3 ;;
esac`);
	stub(dir, "systemctl", `${recordHome("systemctl")}
for a in "$@"; do
  case "$a" in
    list-units) printf 'watch-${tag}.service loaded failed failed 0 0 0 0 - -\\n'; exit 0 ;;
  esac
done
printf 'active-${tag}\\n'
exit 0`);
	stub(dir, "journalctl", `${recordHome("journalctl")}
printf 'unit run failed marker-${tag}\\n'`);
	stub(dir, "launchctl", `${recordHome("launchctl")}
exit 0`);
	stub(dir, "xdg-open", `${recordHome("xdg-open")}
exit 0`);
	stub(dir, "open", `${recordHome("open")}
exit 0`);
	stub(dir, "wc-linter", `${recordHome("wc-linter")}
printf '%s:1:1: E999${tag}U marker-${tag} finding\\n' "$1"`);
	stub(dir, "herdr-fake", `${recordHome("herdr-fake")}
printf '{"result":{"agents":[{"name":"worker-b","agent_status":"working","pane_id":"pane-1"}]}}\\n'`);
	// The probe child of proc's explicit/empty-env controls and heavy-run's command branch.
	stub(dir, "stamp", `printf 'home=[%s]\\n' "$HOME" >> '${REC}/stamp'`);
	// The transport stub: one line of stdin (the JSON request), one JSON answer on stdout.
	stub(dir, "bun", `${recordHome("bun")}
read -r _request
printf '{"status":200,"body":{"stub":"bun-${tag}","earlier":null}}\\n'`);
}

function setup(): void {
	for (const d of [HOME_A, HOME_B, BIN_A, BIN_B, REC, join(REPO, "docs/plans"), join(AGENT, "blockers"), QUEUE_STATE, join(HOME_B, ".config/neurastream")]) {
		mkdirSync(d, { recursive: true });
	}
	// Git identity under HOME B: children that commit run with env B after the fix, so the
	// identity comes from HOME_B/.gitconfig; the startup env has none and cannot commit.
	const gitEnv = { ...process.env, HOME: HOME_B };
	spawnSync("git", ["config", "--global", "user.email", "envb@example.com"], { env: gitEnv });
	spawnSync("git", ["config", "--global", "user.name", "envb"], { env: gitEnv });
	spawnSync("git", ["init", "-q"], { cwd: REPO });
	writeFileSync(INDEX, "");
	writeFileSync(join(HOME_B, ".config/neurastream/config.yml"), [
		"paths:",
		`  home: "${HOME_B}"`,
		`  work_roots: ["${REPO}"]`,
		`  agent_dir: "${AGENT}"`,
		`  queue_index: "${INDEX}"`,
		`  blockers: "${join(AGENT, "blockers")}"`,
		`  queue_state: "${QUEUE_STATE}"`,
		`  subagents: "${join(AGENT, "notes/subagents.md")}"`,
		`  cancelled: "${join(AGENT, "CANCELLED.md")}"`,
		`  unlock: "${join(AGENT, ".guard-unlock")}"`,
		`  guard_log: "${join(HOME_B, "main-guard.log")}"`,
		`  plan_guard_log: "${join(HOME_B, "plan-guard.log")}"`,
		"",
	].join("\n"));
	const planText = [
		"# Done plan",
		"Summary: short summary of the work",
		"",
		"## Goal",
		"- first goal line",
		"",
		"## Forbidden",
		"- never push",
		"",
		"## Blockers",
		"- no-push",
		"",
		"## Phases",
		"- [x] P1 done — verify: `true`",
		"",
		"## Done check",
		"`true`",
		"",
		"## Progress",
		"Status: complete",
		"- first note.",
		"- shipped the fix.",
		"",
	].join("\n");
	writeFileSync(join(AGENT, "blockers/no-push"), "#!/bin/sh\nexit 0\n");
	chmodSync(join(AGENT, "blockers/no-push"), 0o755);
	writeFileSync(PLAN_DONE, planText);
	spawnSync("git", ["-C", REPO, "add", "-A"], { env: gitEnv });
	spawnSync("git", ["-C", REPO, "commit", "-q", "-m", "init"], { env: gitEnv });
	writeFileSync(join(REPO, ".git/hooks/pre-commit"), `#!/bin/sh\nprintf '%s\\n' "$HOME" >> '${REC}/git-hook'\nexit 0\n`);
	chmodSync(join(REPO, ".git/hooks/pre-commit"), 0o755);
	writeStubs(BIN_A, "a");
	writeStubs(BIN_B, "b");
}
setup();

/** The last HOME line the named stub recorded. */
function readRec(tool: string): string {
	const text = readFileSync(join(REC, tool), "utf8").trimEnd();
	return text.split("\n").pop() ?? "";
}

afterAll(() => {
	restoreEnv();
	rmSync(TMP, { recursive: true, force: true });
});

test("proc.cmd children run with the current env; explicit custom and empty maps stay authoritative", async () => {
	await underB(async (m) => {
		const r = m.proc.cmd(["wip-check"]);
		expect(r.code).toBe(0);
		expect(r.stdout).toContain("UNLANDED b:3");
		expect(readRec("wip-check")).toBe(HOME_B);
		// Explicit custom map: authoritative and unmerged (absolute stub path, no PATH lookup).
		expect(m.proc.cmd([join(BIN_B, "stamp")], { env: { HOME: "custom-home" } }).code).toBe(0);
		expect(readRec("stamp")).toBe("home=[custom-home]");
		// Empty map: nothing is inherited, so the child saw no HOME at all.
		expect(m.proc.cmd([join(BIN_B, "stamp")], { env: {} }).code).toBe(0);
		expect(readRec("stamp")).toBe("home=[]");
	});
});

test("main-health prints the open-work summary from a wip-check found on the current PATH", async () => {
	await underB(async (m) => {
		const cfg = cfgOf(m);
		const source = {
			mainSession: () => ({ file: join(HOME_B, "sess.jsonl"), calls: [{ inputPlusCache: 42000 }], lastUser: null }),
		} as unknown as RunSource;
		const lines: string[] = [];
		const orig = process.stdout.write;
		process.stdout.write = ((chunk: Uint8Array | string) => {
			lines.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			return true;
		}) as typeof process.stdout.write;
		let code = 1;
		try {
			code = m.mainHealth.mainHealth([], cfg, source);
		} finally {
			process.stdout.write = orig;
		}
		expect(code).toBe(0);
		expect(lines.join("")).toContain("open work: UNLANDED b:3; DIRTY b:2");
	});
});

test("realGraphify runs the graphify found on the current PATH with the current HOME", async () => {
	await underB(async (m) => {
		const v = m.reuse.realGraphify.version();
		expect(v.status).toBe(0);
		expect(v.stdout.trim()).toBe(`graphify 1.2.3-b home=${HOME_B}`);
		const q = m.reuse.realGraphify.query(REPO, "spawnSync");
		expect(q.status).toBe(0);
		expect(q.stdout).toContain("hits-b");
		expect(readRec("graphify")).toBe(HOME_B);
	});
});

test("every realTailscale method answers from the current env, including an uncached whois", async () => {
	await underB(async (m) => {
		m.tailscale.clearWhoisCache();
		expect(m.tailscale.realTailscale.ip4()).toBe("100.64.0.2");
		expect(m.tailscale.realTailscale.dnsName()).toBe("host-b.tailnetscale");
		expect(m.tailscale.realTailscale.whois("100.64.0.9")).toBe("who-b@example.com");
		expect(m.tailscale.realTailscale.logins()).toEqual(["user-b@example.com"]);
		expect(m.tailscale.realTailscale.state()).toBe("running");
		expect(readRec("tailscale")).toBe(HOME_B);
	});
});

test("pages systemRunner and the doctor's default runner answer with the current env", async () => {
	await underB(async (m) => {
		const r = m.pages.systemRunner(["--user", "is-active", "neurastream-pages"]);
		expect(r.status).toBe(0);
		expect(r.stdout).toBe("active-b\n");
		expect(readRec("systemctl")).toBe(HOME_B);
		const home = join(TMP, "pages-home");
		mkdirSync(join(home, ".config/systemd/user"), { recursive: true });
		copyFileSync(m.pages.PAGES_UNIT_TEMPLATE, join(home, ".config/systemd/user/neurastream-pages.service"));
		const dir = join(home, "public");
		mkdirSync(dir, { recursive: true });
		mkdirSync(join(home, ".config/neurastream"), { recursive: true });
		writeFileSync(join(home, ".config/neurastream/config.yml"), `pages:\n  enabled: true\n  dir: "${dir}"\n`);
		expect(m.pagesDoctor.pagesDoctor(home)).toEqual([]);
	});
});

test("heavy-run runs the command and both date stamps with the current env, reentrant branch included", async () => {
	await underB(async (m) => {
		const cfg = cfgOf(m);
		delete process.env.NEURASTREAM_HEAVY_LOCK;
		expect(m.heavyRun.heavyRun(["envb", "dates", "--", join(BIN_B, "stamp")], cfg)).toBe(0);
		// The owner file is cleared on completion; the log keeps both date stamps.
		expect(readFileSync(cfg.paths.heavy_log, "utf8")).toMatch(/START envb \| dates\n.*END {3}envb \| dates \| exit 0\n?$/s);
		expect(readRec("stamp")).toBe(`home=[${HOME_B}]`);
		process.env.NEURASTREAM_HEAVY_LOCK = cfg.paths.heavy_lock;
		try {
			expect(m.heavyRun.heavyRun(["envb", "reentrant", "--", join(BIN_B, "stamp")], cfg)).toBe(0);
		} finally {
			delete process.env.NEURASTREAM_HEAVY_LOCK;
		}
		expect(readRec("stamp")).toBe(`home=[${HOME_B}]`);
	});
});

test("ci product commands run with the current env and record their number", async () => {
	await underB(async (m) => {
		const cfg = cfgOf(m);
		cfg.metrics.ci_pipelines_cmd = "echo []";
		cfg.metrics.product_cmds = { [REPO]: { homes: `printf '%s\\n' "$HOME" >> '${REC}/product'; echo 42` } };
		const r = m.ci.recordCiMr(cfg, REPO, "!1", 1_800_000_000, () => ({ code: 0, stdout: "[]", stderr: "", missing: false }));
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.skipped).toEqual([]);
		expect(readRec("product")).toBe(HOME_B);
	});
});

test("the team transport spawns bun by name with the current env and the answer round-trips", async () => {
	await underB(async (m) => {
		const teamEntry = { name: "envb", server: "http://127.0.0.1:57731", repos: ["*"] } as unknown as TeamEntry;
		try {
			expect(m.team.postTeamAnswer(teamEntry, "p1", "yes")).toEqual({ ok: true, earlier: null });
			expect(readRec("bun")).toBe(HOME_B);
		} finally {
			m.team.resetTeamStores();
		}
	});
});

test("queue-cancel --never adds and commits with the current env: the hook sees HOME B", async () => {
	await underB(async (m) => {
		const cfg = cfgOf(m);
		const rc = m.cancel.queueCancel(["--never", "never regenerate the vendored dist bundle", "the owner said stop", "--repo", REPO], cfg);
		expect(rc).toBe(0);
		expect(readRec("git-hook")).toBe(HOME_B);
		expect(m.queueLib.gitOut(REPO, "log", "--oneline", "-1").out).toContain("owner cancelled");
	});
});

test("queue-close archives a complete plan with the current env: the commit hook sees HOME B", async () => {
	await underB(async (m) => {
		const cfg = cfgOf(m);
		writeFileSync(INDEX, `${PLAN_DONE}\n`);
		try {
			expect(m.close.queueClose([PLAN_DONE], cfg)).toBe(0);
			expect(readRec("git-hook")).toBe(HOME_B);
			expect(m.queueLib.gitOut(REPO, "log", "--oneline", "-1").out).toContain("archive");
		} finally {
			// queueClose leaves the index 0444; remove before reseeding.
			rmSync(INDEX, { force: true });
			writeFileSync(INDEX, "");
		}
	});
});

test("write-check runs configured linters with the current env and refuses their findings", async () => {
	await underB(async (m) => {
		const dir = join(TMP, "wc");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "a.ts");
		writeFileSync(file, "const a = 1\n");
		const wc: WriteCheckConfig = {
			enabled: true,
			applies_to: "all",
			timeout_ms: 5000,
			suppress: "noqa",
			defer_rules: [],
			linters: [{ ext: [".ts"], argv: ["wc-linter", "{file}"], pattern: "^.+?:\\d+:\\d+: (?<rule>\\S+) (?<message>.+)$" }],
		};
		const r = m.writeCheck.checkWrite(file, null, "const a = 1\n", wc);
		expect(r.allow).toBe(false);
		if (!r.allow) expect(r.reason).toContain("E999bU");
		expect(readRec("wc-linter")).toBe(HOME_B);
	});
});

test("the watcher lists failed units and reads journals with the current env", async () => {
	await underB(async (m) => {
		const units = m.watch.systemUnitLister();
		expect(units).toHaveLength(1);
		expect(units[0]!.name).toBe("watch-b.service");
		expect(units[0]!.error).toContain("marker-b");
		expect(readRec("journalctl")).toBe(HOME_B);
	});
});

test("workspace setup callbacks (systemRunner, browser open) run with the current env", async () => {
	await underB(async (m) => {
		// ui-setup's systemRunner takes the binary as args[0].
		const r = m.ui.systemRunner(["systemctl", "--user", "show-environment"]);
		expect(r.status).toBe(0);
		expect(r.stderr).toBe("");
		expect(readRec("systemctl")).toBe(HOME_B);
		m.ui.systemTerminal.open("http://127.0.0.1:57731/never-opened");
		// systemTerminal opens with `open` on darwin, xdg-open elsewhere; the matching stub records HOME.
		expect(readRec(process.platform === "darwin" ? "open" : "xdg-open")).toBe(HOME_B);
	});
});

test("watch on/off's launchctl runner resolves on the current PATH", async () => {
	await underB(async (m) => {
		const r = m.watchSetup.launchRunner(["list"]);
		expect(r.status).toBe(0);
		expect(readRec("launchctl")).toBe(HOME_B);
	});
});

test("wip on (darwin) drives launchctl with the current env", async () => {
	await underB(async (m) => {
		const home = join(TMP, "wip-home");
		mkdirSync(join(home, ".config/neurastream"), { recursive: true });
		writeFileSync(join(home, ".config/neurastream/config.yml"), `wip:\n  roots: ["${REPO}"]\n`);
		const lines: string[] = [];
		const orig = console.log;
		console.log = (l: unknown) => lines.push(String(l));
		let code = 1;
		try {
			code = m.wip.wipOn({ home, platform: "darwin" });
		} finally {
			console.log = orig;
		}
		expect(code).toBe(0);
		expect(readRec("launchctl")).toBe(HOME_B);
	});
});

test("runProbe's default runner passes the current env to the probe command", async () => {
	await underB(async (m) => {
		const cfg = cfgOf(m);
		cfg.guards.rate_limit.probe_cmd = `printf '%s\\n' "$HOME" >> '${REC}/probe'; test "$HOME" = "${HOME_B}"`;
		expect(m.probe.runProbe(cfg, "m")).toMatchObject({ ok: true, exitCode: 0 });
		expect(readRec("probe")).toBe(HOME_B);
	});
});

test("a waiting plan's hold command runs with the current env: HOME B holds", async () => {
	await underB(async (m) => {
		const cfg = cfgOf(m);
		const file = join(REPO, "docs/plans/20261215_0900_hold.md");
		const text = `# Hold\n\n## Progress\nStatus: open\nWAITING on owner: hold until told — still true if: \`test "$HOME" = "${HOME_B}"\`\n`;
		writeFileSync(file, text);
		const plan = m.queueLib.parsePlan(REPO, file, text);
		const out = m.waiting.recheckHolds(cfg, [plan], undefined, 1_800_000_000, true);
		expect(out).toHaveLength(1);
		expect(out[0]).toMatchObject({ plan: file, state: "holds", code: 0 });
	});
});

test("liveHerdrSubagents runs its child with exactly the supplied env", async () => {
	await underB(async (m) => {
		const cfg = cfgOf(m);
		writeFileSync(join(QUEUE_STATE, "staffing.json"), JSON.stringify({ "p.md": { names: ["worker-b"], at: 1 } }));
		const env = { HERDR_ENV: "1", HERDR_BIN_PATH: join(BIN_B, "herdr-fake"), HOME: "supplied-home", PATH: "/supplied-only" };
		expect(m.shared.liveHerdrSubagents(env, cfg)).toEqual(["worker-b"]);
		expect(readRec("herdr-fake")).toBe("supplied-home");
	});
});
