import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { isBusy, lock, tryLock } from "./file-lock.ts";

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
		if (isBusy(lockPath)) console.log(`busy: ${ownerName(owner)}`);
		else console.log("free");
		return 0;
	}
	if (args.length < 4 || args[2] !== "--") {
		process.stderr.write(`usage: heavy-run <who> <what> -- <command...>\n`);
		return 2;
	}
	const who = args[0]!;
	const what = args[1]!;
	const cmdArgs = args.slice(3);
	let held = tryLock(lockPath);
	if (!held) {
		if (isReentrant(lockPath)) {
			const r = spawnSync(cmdArgs[0]!, cmdArgs.slice(1), { stdio: "inherit", cwd: opts?.cwd, timeout: opts?.timeout });
			return isTimedOut(r, opts?.timeout) ? 124 : (r.status ?? 1);
		}
		process.stderr.write(`[heavy-run] waiting — busy: ${ownerName(owner)}\n`);
		try {
			held = lock(lockPath);
		} catch {
			return 1;
		}
	}
	try {
		mkdirSync(path.dirname(owner), { recursive: true });
		mkdirSync(path.dirname(log), { recursive: true });
		const stamp = spawnSync("date", ["+%F %T"], { encoding: "utf8" }).stdout?.trim() ?? "";
		writeFileSync(owner, `${who} | ${what} | since ${stamp} | pid ${process.pid}\n`);
		appendFileSync(log, `${stamp} START ${who} | ${what}\n`);
		const canon = canonicalPath(lockPath);
		const prev = process.env.NEURASTREAM_HEAVY_LOCK;
		const env = { ...process.env, NEURASTREAM_HEAVY_LOCK: prev ? `${prev}${path.delimiter}${canon}` : canon };
		const r = spawnSync(cmdArgs[0]!, cmdArgs.slice(1), { stdio: "inherit", cwd: opts?.cwd, timeout: opts?.timeout, env });
		const timedOut = isTimedOut(r, opts?.timeout);
		const rc = timedOut ? 124 : (r.status ?? 1);
		const end = spawnSync("date", ["+%F %T"], { encoding: "utf8" }).stdout?.trim() ?? "";
		appendFileSync(log, `${end} END   ${who} | ${what} | ${timedOut ? "timeout" : `exit ${rc}`}\n`);
		writeFileSync(owner, "");
		return rc;
	} finally {
		held.release();
	}
}
