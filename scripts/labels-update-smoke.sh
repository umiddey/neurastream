#!/usr/bin/env bash
# Linux-only, real-history smoke for `labels update`. The source repo/HOME are read-only inputs.
# Modes (root is always passed first by this wrapper):
#   bash scripts/labels-update-smoke.sh <read-only-repo>            — the capped real smoke
#   bash scripts/labels-update-smoke.sh --kill-worker <repo> — SIGKILL the real import mid-whytrail
#   bash scripts/labels-update-smoke.sh --measured -- <cmd>  — run <cmd> inside this systemd scope,
#     record the scope's memory.peak after it exits (this system has no /usr/bin/time; the cgroup
#     peak is the same domain as the MemoryMax=3G cap, and must be read while the scope lives).
set -euo pipefail
exec bun run - "$(cd "$(dirname "$0")/.." && pwd)" "$@" <<'JS'
import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";

const [root, ...args] = process.argv.slice(2);
const home = realpathSync(process.env.HOME ?? "");
if (!home.startsWith("/tmp/neurastream-home-") || home !== resolve(process.env.HOME)) throw new Error("fresh, nonsymlink /tmp/neurastream-home-* HOME required");
const env = { HOME: home, PATH: process.env.PATH, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, LANG: "C.UTF-8" };
const whytrail = Bun.which("whytrail");
if (!whytrail) throw new Error("real whytrail must be on PATH");
const SIGNAL_EXIT: Record<string, number> = { SIGKILL: 137, SIGTERM: 143, SIGINT: 130, SIGHUP: 129, SIGSEGV: 139 };

// The scope's memory.peak must be read while the scope lives, so the capped command runs one step
// down: this script (inside the scope) spawns `timeout <s> <command>` and records the peak after it.
if (args[0] === "--measured") {
	const cmd = args.slice(2);
	if (args[1] !== "--" || cmd.length === 0 || !cmd[0]) throw new Error("usage: --measured -- timeout <s> <command...>");
	const started = Date.now();
	const child = spawn(cmd[0]!, cmd.slice(1), { cwd: process.cwd(), env: process.env, stdio: ["ignore", "inherit", "inherit"] });
	const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveExit => child.once("exit", (code, signal) => resolveExit({ code, signal })));
	const cgroup = readFileSync("/proc/self/cgroup", "utf8").split("\n").find(line => line.startsWith("0::"))?.slice(3);
	let peak: number | null = null;
	if (cgroup !== undefined) peak = Number(readFileSync(join("/sys/fs/cgroup", cgroup, "memory.peak"), "utf8").trim());
	if (!Number.isFinite(peak)) throw new Error("scope memory.peak unreadable; cgroups are required, never skipped");
	console.log(JSON.stringify({ check: "measured", cmd, code: result.code, signal: result.signal, elapsed_s: Number(((Date.now() - started) / 1000).toFixed(2)), peak_rss_bytes: peak, peak_rss_kib: Math.round(peak! / 1024) }));
	process.exit(result.signal !== null ? (SIGNAL_EXIT[result.signal] ?? 1) : (result.code ?? 1));
}

// Stop the import parent after real whytrail starts, before cards are rewritten. Its finally
// cannot run after SIGKILL; a filesystem event, not a sleep or invented marker, gates the kill.
if (args[0] === "--kill-worker") {
	const isolated = args[1]!;
	if (!isolated) throw new Error("usage: --kill-worker <isolated-repo>");
	const cardsDir = join(isolated, ".whytrail");
	mkdirSync(cardsDir, { recursive: true });
	const child = spawn(process.execPath, ["-e", `
		import { importWhytrailLabels } from ${JSON.stringify(join(root, "src/core/label-import.ts"))};
		importWhytrailLabels(${JSON.stringify(isolated)}, ${JSON.stringify(join(home, "score"))}, [], Date.now()/1000);
	`], { cwd: isolated, env, detached: true, stdio: "ignore" });
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveExit => {
		child.once("exit", (code, signal) => resolveExit({ code, signal }));
		child.once("error", () => resolveExit({ code: 1, signal: null }));
	});
	let stopped = false;
	let done = false;
	let whytrailPid: number | undefined;
	let timer: NodeJS.Timeout | undefined;
	let poll: NodeJS.Timeout | undefined;
	let observer: ReturnType<typeof watch> | undefined;
	const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } };
	process.on("SIGTERM", () => { killGroup(); process.exit(143); });
	try {
		const activity = new Promise((resolveActivity, reject) => {
			observer = watch(cardsDir, (event, file) => {
				if (!stopped || done || String(file) !== "cards.jsonl") return;
				done = true;
				try {
					console.log(JSON.stringify({ check: "kill-import", event, file: join(cardsDir, String(file)), parentStopped: stopped }));
					process.kill(child.pid, "SIGKILL");
					resolveActivity(true);
				} catch (error) { reject(error); }
			});
			poll = setInterval(() => {
				if (stopped) return;
				let children: string[];
				try { children = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean); }
				catch { return; }
				for (const pid of children) {
					let argv: string[];
					try { argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { continue; }
					if (!argv.includes("labels") || !argv.includes("--json") || !argv.includes(isolated)) continue;
					whytrailPid = Number(pid);
					process.kill(child.pid, "SIGSTOP");
					stopped = true;
					break;
				}
			}, 1);
			timer = setTimeout(() => reject(new Error("no real import card activity observed within 45s")), 45000);
		});
		const exitedEarly = exited.then(result => { throw new Error(`import exited before kill window: ${JSON.stringify(result)}`); });
		activity.catch(() => {});
		exitedEarly.catch(() => {});
		await Promise.race([activity, exitedEarly]);
		const result = await exited;
		if (result.signal !== "SIGKILL") throw new Error(`import was not SIGKILLed: ${JSON.stringify(result)}`);
		console.log(JSON.stringify({ check: "kill-import", ...result, realWhytrail: realpathSync(whytrail) }));
	} finally {
		clearInterval(poll);
		clearTimeout(timer);
		observer?.close();
		killGroup();
		await exited;
		if (whytrailPid !== undefined) {
			const reaped = spawnSync("timeout", ["5", "pidwait", "-p", String(whytrailPid)], { env, stdio: "ignore" });
			if (reaped.status !== 0 && reaped.status !== 1) throw new Error("whytrail descendant did not exit");
		}
	}
	process.exit(0);
}

if (args.length !== 1 || !process.env.NEURASTREAM_SOURCE_HOME) throw new Error("usage: NEURASTREAM_SOURCE_HOME=<read-only-home> HOME=<fresh-sandbox> bash scripts/labels-update-smoke.sh <read-only-repo>");
const sourceArg = args[0]!;
if (existsSync(join(home, ".config/neurastream/config.yml"))) throw new Error("HOME already contains config; use a fresh sandbox");
const { loadConfig } = await import(join(root, "src/core/config.ts"));
const { jsonlAt } = await import(join(root, "src/adapters/omp/sessions.ts"));
const source = realpathSync(sourceArg);
const sourceHome = realpathSync(process.env.NEURASTREAM_SOURCE_HOME);
if (sourceHome === home) throw new Error("source HOME must not be writable sandbox HOME");
const cfg = loadConfig({ home: sourceHome, env: {} });
const sessions = realpathSync(cfg.adapter?.sessions || join(sourceHome, ".omp/agent/sessions"));
const pins = realpathSync(cfg.adapter?.pins || join(dirname(sessions), "agents"));
function git(repo: string, ...gitArgs: string[]): string {
	const result = spawnSync("git", ["-C", repo, ...gitArgs], { env, encoding: "utf8" });
	if (result.status !== 0) throw new Error(`git ${gitArgs[0]} failed: ${result.stderr}`);
	return result.stdout.trim();
}
function cardsPath(repo: string): string {
	return join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").replace(/\/\.git\/?$/, ""), ".whytrail/cards.jsonl");
}
const sourceCards = cardsPath(source);
function snapshot() {
	if (!existsSync(sourceCards)) return { exists: false, sha256: null };
	if (!lstatSync(sourceCards).isFile()) throw new Error("source cards must be a regular file");
	return { exists: true, sha256: createHash("sha256").update(readFileSync(sourceCards)).digest("hex") };
}
const before = snapshot();
function unchanged(check: string) {
	const after = snapshot();
	console.log(JSON.stringify({ check, sourceCards, before, after, unchanged: JSON.stringify(before) === JSON.stringify(after) }));
	if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("source cards changed; no restoration attempted");
}
const files = [...jsonlAt(sessions, 1), ...jsonlAt(sessions, 2)];
const cutoff = Date.now() / 1000 - cfg.labels.episode_days * 86400;
const recent = files.filter(file => statSync(file).mtimeMs / 1000 >= cutoff);
console.log(JSON.stringify({ sessions, pins, selectedFiles: files.length, selectedBytes: files.reduce((n, f) => n + statSync(f).size, 0), recentFiles: recent.length, recentBytes: recent.reduce((n, f) => n + statSync(f).size, 0), episodeDays: cfg.labels.episode_days, whytrail: realpathSync(whytrail) }));
const scratch = mkdtempSync("/tmp/neurastream-labels-smoke-");
const killHome = mkdtempSync("/tmp/neurastream-home-labels-kill-");
// Only non-secret plan/card inputs not already in git are copied; never follow a source symlink.
function copyPlans(from: string, to: string) {
	if (!existsSync(from)) return;
	for (const entry of readdirSync(from, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) copyPlans(join(from, entry.name), join(to, entry.name));
		else if (entry.isFile() && entry.name.endsWith(".md")) {
			mkdirSync(to, { recursive: true });
			copyFileSync(join(from, entry.name), join(to, entry.name));
		}
	}
}
function clone(name: string): string {
	const repo = join(scratch, name);
	const result = spawnSync("git", ["clone", "--quiet", "--no-local", "--no-hardlinks", source, repo], { env, encoding: "utf8" });
	if (result.status !== 0) throw new Error(`independent clone failed: ${result.stderr}`);
	git(repo, "fetch", "--quiet", "origin", "+refs/*:refs/smoke-source/*");
	const common = realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
	const cards = cardsPath(repo);
	if (!common.startsWith(repo + "/") || !cards.startsWith(repo + "/") || existsSync(join(common, "objects/info/alternates"))) throw new Error("clone shares writable git/card storage");
	mkdirSync(dirname(cards), { recursive: true });
	if (before.exists) copyFileSync(sourceCards, cards);
	else rmSync(cards, { force: true });
	copyPlans(join(source, "docs/plans"), join(repo, "docs/plans"));
	console.log(JSON.stringify({ check: name, repo, common, cards, independent: true }));
	return repo;
}
function capped(seconds: number, childHome: string, cwd: string, command: string[], label: string): number {
	const out = openSync(label + ".stdout", "w");
	const err = openSync(label + ".stderr", "w");
	const started = Date.now();
	let result: ReturnType<typeof spawnSync>;
	try {
		result = spawnSync("systemd-run", ["--user", "--scope", "-p", "MemoryMax=3G", "-p", "MemorySwapMax=0", "bash", join(root, "scripts/labels-update-smoke.sh"), "--measured", "--", "timeout", String(seconds), ...command], { cwd, env: { ...env, HOME: childHome }, stdio: ["ignore", out, err] });
	} finally { closeSync(out); closeSync(err); }
	const stdout = readFileSync(label + ".stdout", "utf8");
	console.log(`--- ${seconds}s capped stdout ---\n${stdout}`);
	console.error(`--- import/cgroup diagnostics ---\n${readFileSync(label + ".stderr", "utf8")}`);
	const line = stdout.split("\n").findLast(l => l.startsWith('{"check":"measured"'));
	if (!line) throw new Error(`no scope measurement recorded for ${label}; systemd cgroups required, never skipped`);
	const measured = JSON.parse(line) as { peak_rss_kib: number };
	if (!Number.isFinite(measured.peak_rss_kib)) throw new Error(`peak RSS not recorded for ${label}`);
	console.log(JSON.stringify({ check: "capped", seconds, rc: result.status, signal: result.signal, elapsed_s: Number(((Date.now() - started) / 1000).toFixed(2)) }));
	return result.status ?? 1;
}
let rc = 1;
try {
	const killedRepo = clone("killed-import");
	const killed = capped(60, killHome, killedRepo, ["bash", join(root, "scripts/labels-update-smoke.sh"), "--kill-worker", killedRepo], join(scratch, "killed"));
	unchanged("after-killed-import");
	if (killed !== 0) throw new Error(`killed import check failed: ${killed}`);
	const repo = clone("normal-update");
	const state = join(home, "state/score");
	mkdirSync(state, { recursive: true });
	for (const file of ["events.jsonl", "labels.jsonl"]) {
		const input = join(cfg.paths.score_state, file);
		if (existsSync(input)) copyFileSync(input, join(state, file));
		console.log(JSON.stringify({ input: file, bytes: existsSync(input) ? statSync(input).size : 0 }));
	}
	const config = join(home, ".config/neurastream/config.yml");
	mkdirSync(dirname(config), { recursive: true });
	writeFileSync(config, Bun.YAML.stringify({ harness: cfg.harness, adapter: { name: cfg.adapter?.name || cfg.harness, sessions, pins, extensions: join(home, "omp-extensions") }, paths: { score_state: state, queue_state: join(home, "state/queue"), work_roots: [repo] }, labels: { episode_days: cfg.labels.episode_days } }));
	rc = capped(150, home, repo, [process.execPath, join(root, "src/cli/main.ts"), "labels", "update", "--repo", repo], join(scratch, "normal"));
	unchanged("after-normal-update");
	if (rc === 0) {
		const stdout = readFileSync(join(scratch, "normal.stdout"), "utf8");
		const stderr = readFileSync(join(scratch, "normal.stderr"), "utf8");
		if (!stdout.includes(`labels update ${repo}:`)) throw new Error("normal output missing");
		if (stderr.includes("whytrail import skipped")) throw new Error("real whytrail import did not complete; a skipped/stub import cannot pass");
	}
} finally {
	try { unchanged("final-source-check"); }
	finally { rmSync(scratch, { recursive: true, force: true }); rmSync(killHome, { recursive: true, force: true }); }
}
process.exit(rc);
JS
