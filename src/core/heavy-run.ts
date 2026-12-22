import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { isBusy, lock, tryLock, type HeldLock } from "./file-lock.ts";
import { gitOut as git } from "./queue/lib.ts";

const PROBE_TIMEOUT_MS = 2000;
const CI_POLL_MS = 2000;

type CiProbeResult = { ok: true; blockers: string[] } | { ok: false; diagnostic: string };

// Necessity: flock cannot identify host CI and both admission and --status need the same probe,
// so one private helper inside this file is justified rather than another module or API.
function probeCiJobs(): CiProbeResult {
	const psRes = spawnSync("ps", ["-A", "-o", "comm="], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS, env: process.env });
	if (psRes.error || psRes.signal || psRes.status !== 0) {
		return { ok: false, diagnostic: "CI probe failed: process enumeration (ps) failed or timed out" };
	}
	const hasRunner = (psRes.stdout ?? "")
		.split("\n")
		.some((raw) => {
			const comm = raw.trim();
			return comm.length > 0 && path.basename(comm) === "gitlab-runner";
		});
	if (!hasRunner) return { ok: true, blockers: [] };

	const dockerEnv: NodeJS.ProcessEnv = { ...process.env };
	delete dockerEnv.DOCKER_HOST;
	delete dockerEnv.DOCKER_CONTEXT;

	const ctxRes = spawnSync("docker", ["context", "inspect", "default", "--format", "{{.Endpoints.docker.Host}}"], {
		encoding: "utf8",
		timeout: PROBE_TIMEOUT_MS,
		env: dockerEnv,
	});
	if (ctxRes.error || ctxRes.signal || ctxRes.status !== 0) {
		return { ok: false, diagnostic: "CI probe failed: unable to resolve default Docker endpoint (docker context inspect default failed)" };
	}
	const endpointLines = (ctxRes.stdout ?? "")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	if (endpointLines.length !== 1) {
		return { ok: false, diagnostic: `CI probe failed: expected one default Docker endpoint, got ${endpointLines.length}` };
	}
	const endpoint = endpointLines[0]!;
	if (!endpoint.startsWith("unix:///") || endpoint.length <= "unix:///".length) {
		return { ok: false, diagnostic: `CI probe failed: default Docker endpoint "${endpoint}" is not an absolute local Unix socket` };
	}

	const dockerRes = spawnSync(
		"docker",
		[
			"--host",
			endpoint,
			"ps",
			"--filter",
			"label=com.gitlab.gitlab-runner.managed=true",
			"--filter",
			"label=com.gitlab.gitlab-runner.type=build",
			"--format",
			'{{.ID}}\t{{.Label "com.gitlab.gitlab-runner.job.id"}}\t{{.Label "com.gitlab.gitlab-runner.job.url"}}',
		],
		{ encoding: "utf8", timeout: PROBE_TIMEOUT_MS, env: dockerEnv },
	);
	if (dockerRes.error || dockerRes.signal || dockerRes.status !== 0) {
		return { ok: false, diagnostic: "CI probe failed: docker ps failed or timed out" };
	}
	const blockers = new Set<string>();
	for (const raw of (dockerRes.stdout ?? "").split("\n")) {
		if (!raw.trim()) continue;
		const parts = raw.split("\t");
		if (parts.length !== 3 || !parts[0]!.trim()) {
			return { ok: false, diagnostic: "CI probe failed: malformed docker ps output" };
		}
		const id = parts[1]!.trim() || parts[0]!.trim();
		const url = parts[2]!.trim();
		blockers.add(url ? `CI job ${id} | ${url}` : `CI job ${id}`);
	}
	return { ok: true, blockers: Array.from(blockers).sort() };
}

// The original cats the owner file with 2>/dev/null: missing/unreadable is just an empty name.
function ownerName(owner: string): string {
	try {
		return readFileSync(owner, "utf8").trimEnd();
	} catch {
		return "";
	}
}

function canonicalPath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

function isReentrant(lockPath: string): boolean {
	const raw = process.env.NEURASTREAM_HEAVY_LOCK;
	if (!raw) return false;
	const target = canonicalPath(lockPath);
	return raw.split(path.delimiter).some((entry) => entry.length > 0 && canonicalPath(entry) === target);
}

function isTimedOut(r: ReturnType<typeof spawnSync>, timeout?: number): boolean {
	if (timeout === undefined || r.status !== null) return false;
	return (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || r.signal !== null;
}

/** `heavyRun(args)` in a throwaway clone of `repo` at `commit`; `fail` gets the reason when that cannot be checked out. */
export function heavyRunAt(repo: string, commit: string, args: string[], cfg: Config, fail: (reason: string) => never): number {
	// Not a registered worktree: it never shows up in `git worktree list` and a plain delete drops it.
	const scratch = mkdtempSync(path.join(cfg.paths.queue_state, "done-base-"));
	const cloned = git(repo, "clone", "-q", "--shared", ".", scratch);
	// Resolved in the repo itself: inside the clone, refs/remotes/origin/main is a stale local main.
	const sha = git(repo, "rev-parse", "--verify", `${commit}^{commit}`);
	const add = !cloned.ok ? cloned : !sha.ok ? sha : git(scratch, "checkout", "-q", "--detach", sha.out);
	if (!add.ok) {
		rmSync(scratch, { recursive: true, force: true });
		fail(`could not check out ${commit} for the done check: ${add.out}`);
	}
	// A clone has no installed dependencies: borrow the repo's untracked node_modules for the run only.
	const deps = path.join(repo, "node_modules");
	const link = path.join(scratch, "node_modules");
	const linked = existsSync(deps) && !existsSync(link);
	if (linked) symlinkSync(deps, link);
	const status = heavyRun(args, cfg, { cwd: scratch, timeout: 3600_000 });
	if (linked) rmSync(link);
	if (git(scratch, "status", "--porcelain").out) console.log(`${args[0]}: kept the check scratch ${scratch}: the done check left changes in it`);
	else rmSync(scratch, { recursive: true, force: true });
	return status;
}

/**
 * Run a command under the serialized heavy-run lock, or bypass locking on canonical-path re-entrancy.
 *
 * Args:
 *     args (string[]): CLI arguments (`--status` or `<who> <what> -- <command...>`)
 *     cfg (Config): Loaded neurastream configuration
 *     opts ({ cwd?: string; timeout?: number } | undefined): Optional spawn working directory and timeout
 *
 * Returns:
 *     number: Exit code of the command, or `2` on usage error / `1` on lock failure
 */
export function heavyRun(args: string[], cfg: Config, opts?: { cwd?: string; timeout?: number }): number {
	const lockPath = cfg.paths.heavy_lock;
	const owner = cfg.paths.heavy_owner;
	const log = cfg.paths.heavy_log;
	if (args[0] === "--status") {
		if (isBusy(lockPath)) {
			console.log(`busy: ${ownerName(owner)}`);
			return 0;
		}
		const ci = probeCiJobs();
		if (!ci.ok) {
			process.stderr.write(`${ci.diagnostic}\n`);
			return 1;
		}
		if (ci.blockers.length > 0) {
			console.log(`busy: ${ci.blockers.join("; ")}`);
			return 0;
		}
		console.log("free");
		return 0;
	}
	if (args.length < 4 || args[2] !== "--") {
		process.stderr.write(`usage: heavy-run <who> <what> -- <command...>\n`);
		return 2;
	}
	const who = args[0]!;
	const what = args[1]!;
	const cmdArgs = args.slice(3);
	let held: HeldLock | null = null;
	let lastCiKey = "";
	for (;;) {
		held = tryLock(lockPath);
		if (!held) {
			if (isReentrant(lockPath)) {
				const r = spawnSync(cmdArgs[0]!, cmdArgs.slice(1), { stdio: "inherit", cwd: opts?.cwd, timeout: opts?.timeout, env: process.env });
				return isTimedOut(r, opts?.timeout) ? 124 : (r.status ?? 1);
			}
			process.stderr.write(`[heavy-run] waiting — busy: ${ownerName(owner)}\n`);
			try {
				held = lock(lockPath);
			} catch {
				return 1;
			}
		}
		const ci = probeCiJobs();
		if (!ci.ok) {
			held.release();
			process.stderr.write(`${ci.diagnostic}\n`);
			return 1;
		}
		if (ci.blockers.length === 0) break;
		held.release();
		const ciKey = ci.blockers.join("; ");
		if (ciKey !== lastCiKey) {
			process.stderr.write(`[heavy-run] waiting — busy: ${ciKey}\n`);
			lastCiKey = ciKey;
		}
		Bun.sleepSync(CI_POLL_MS);
	}
	try {
		mkdirSync(path.dirname(owner), { recursive: true });
		mkdirSync(path.dirname(log), { recursive: true });
		const stamp = spawnSync("date", ["+%F %T"], { encoding: "utf8", env: process.env }).stdout?.trim() ?? "";
		writeFileSync(owner, `${who} | ${what} | since ${stamp} | pid ${process.pid}\n`);
		appendFileSync(log, `${stamp} START ${who} | ${what}\n`);
		const canon = canonicalPath(lockPath);
		const prev = process.env.NEURASTREAM_HEAVY_LOCK;
		const env = { ...process.env, NEURASTREAM_HEAVY_LOCK: prev ? `${prev}${path.delimiter}${canon}` : canon };
		const r = spawnSync(cmdArgs[0]!, cmdArgs.slice(1), { stdio: "inherit", cwd: opts?.cwd, timeout: opts?.timeout, env });
		const timedOut = isTimedOut(r, opts?.timeout);
		const rc = timedOut ? 124 : (r.status ?? 1);
		const end = spawnSync("date", ["+%F %T"], { encoding: "utf8", env: process.env }).stdout?.trim() ?? "";
		appendFileSync(log, `${end} END   ${who} | ${what} | ${timedOut ? "timeout" : `exit ${rc}`}\n`);
		writeFileSync(owner, "");
		return rc;
	} finally {
		held.release();
	}
}
