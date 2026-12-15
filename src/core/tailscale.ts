// The only place that names the tailscale binary. The owner page (src/core/owner-ui.ts) takes
// a Tailscale value instead of calling these directly, so tests inject a fixture and never run
// the real binary or bind the real tailnet address.

import { spawnSync } from "node:child_process";

export type TailscaleState = "missing" | "stopped" | "running";

export interface Tailscale {
	/** This machine's tailnet IPv4 address (first line of `tailscale ip -4`), or null when tailscale fails or answers nothing. */
	ip4(): string | null;
	/** This machine's MagicDNS name (`Self.DNSName` of `tailscale status --self --json`), trailing dot stripped, or null on failure. */
	dnsName(): string | null;
	/** The login that owns the peer address (`UserProfile.LoginName` of `tailscale whois --json <peer>`), or null on failure. */
	whois(peer: string): string | null;
	/** Every `User[*].LoginName` of `tailscale status --json`, or null when tailscale fails or the answer is unreadable — callers then skip their login check with a printed warning, never refuse on a tailscale failure. */
	logins(): string[] | null;
	/** `missing` when the binary does not exist; `stopped` when it is installed but `tailscale status --json` fails, answers unreadably, or its BackendState is not "Running"; else `running`. */
	state(): TailscaleState;
}

function firstStdoutLine(args: string[]): string | null {
	const r = spawnSync("tailscale", args, { encoding: "utf8", timeout: 8000, env: process.env });
	if (r.error || r.status !== 0) return null;
	const line = (r.stdout ?? "").split("\n").map(l => l.trim()).filter(Boolean)[0];
	return line || null;
}

/** How often the servers check whether `tailscale ip -4` moved to another address. */
export const IP4_POLL_MS = 30_000;

function isIpv4(answer: string | null): answer is string {
	const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(answer ?? "");
	return octets !== null && octets.slice(1).every(o => Number(o) <= 255);
}

/**
 * Resolves 1 once `tailscale ip -4` answers a different IPv4 address than `bound`, after printing why
 * to stderr; the caller exits so the service manager restarts it on the new address. Any other answer
 * (the same address, null, or a status-0 line such as "Logged out.") keeps it serving.
 */
export function untilIp4Changes(tailscale: Tailscale, bound: string, everyMs = IP4_POLL_MS): Promise<number> {
	const { promise, resolve } = Promise.withResolvers<number>();
	const timer = setInterval(() => {
		const now = tailscale.ip4();
		if (!isIpv4(now) || now === bound) return;
		clearInterval(timer);
		console.error(`tailnet address changed ${bound} → ${now}; exiting so the service manager restarts on the new address`);
		resolve(1);
	}, everyMs);
	return promise;
}

/** The login in `tailscale whois --json` output: multi-line JSON with the login at `UserProfile.LoginName`. Null when absent or unparseable. */
export function parseWhoisLogin(stdout: string): string | null {
	try {
		const parsed = JSON.parse(stdout) as { UserProfile?: { LoginName?: unknown } };
		const login = parsed.UserProfile?.LoginName;
		return typeof login === "string" && login ? login : null;
	} catch {
		return null;
	}
}

/** `running` only when `BackendState` of `tailscale status --json` is "Running"; unreadable JSON or any other state is `stopped`. */
export function parseBackendState(stdout: string): "running" | "stopped" {
	try {
		const parsed = JSON.parse(stdout) as { BackendState?: unknown };
		return parsed.BackendState === "Running" ? "running" : "stopped";
	} catch {
		return "stopped";
	}
}

/** How long a positive peer→login whois lookup stays cached (ms). */
export const WHOIS_TTL_MS = 30_000;

/** Maximum number of peer→login entries kept in the whois cache. */
export const WHOIS_MAX_ENTRIES = 256;

export interface CachedWhoisOptions {
	ttlMs?: number;
	maxEntries?: number;
	now?: () => number;
}

export interface CachedWhois {
	whois(peer: string): string | null;
	clear(): void;
}

/**
 * Wrap a synchronous peer→login lookup with a bounded, positive-only TTL cache.
 * Transient `null` failures are never cached; expired entries are evicted on read;
 * when capacity is reached, the oldest inserted entry is evicted.
 *
 * Args:
 *     lookup ((peer: string) => string | null): Underlying synchronous whois lookup
 *     opts (CachedWhoisOptions | undefined): Optional TTL, capacity, and clock overrides
 *
 * Returns:
 *     CachedWhois: Cached lookup function paired with a `clear()` reset helper
 */
export function createCachedWhois(
	lookup: (peer: string) => string | null,
	opts: CachedWhoisOptions = {},
): CachedWhois {
	const ttlMs = opts.ttlMs ?? WHOIS_TTL_MS;
	const maxEntries = opts.maxEntries ?? WHOIS_MAX_ENTRIES;
	const now = opts.now ?? Date.now;
	const cache = new Map<string, { login: string; expiresAt: number }>();

	return {
		whois(peer: string): string | null {
			const nowMs = now();
			const hit = cache.get(peer);
			if (hit) {
				if (nowMs < hit.expiresAt) return hit.login;
				cache.delete(peer);
			}
			const login = lookup(peer);
			if (login === null) return null;
			if (ttlMs > 0 && maxEntries > 0) {
				if (cache.has(peer)) cache.delete(peer);
				while (cache.size >= maxEntries) {
					const oldest = cache.keys().next().value;
					if (oldest === undefined) break;
					cache.delete(oldest);
				}
				cache.set(peer, { login, expiresAt: nowMs + ttlMs });
			}
			return login;
		},
		clear(): void {
			cache.clear();
		},
	};
}

function rawWhois(peer: string): string | null {
	const r = spawnSync("tailscale", ["whois", "--json", peer], { encoding: "utf8", timeout: 8000, env: process.env });
	if (r.error || r.status !== 0) return null;
	return parseWhoisLogin(r.stdout ?? "");
}

const realWhoisCache = createCachedWhois(rawWhois);

/** Clear the process-wide `realTailscale.whois()` TTL cache (used by tests). */
export function clearWhoisCache(): void {
	realWhoisCache.clear();
}

export const realTailscale: Tailscale = {
	ip4() {
		return firstStdoutLine(["ip", "-4"]);
	},
	dnsName() {
		try {
			const r = spawnSync("tailscale", ["status", "--self", "--json"], { encoding: "utf8", timeout: 8000, env: process.env });
			if (r.error || r.status !== 0) return null;
			const parsed = JSON.parse(r.stdout ?? "") as { Self?: { DNSName?: unknown } };
			const name = parsed.Self?.DNSName;
			return typeof name === "string" && name ? name.replace(/\.+$/, "") : null;
		} catch {
			return null;
		}
	},
	whois(peer) {
		return realWhoisCache.whois(peer);
	},
	logins() {
		try {
			const r = spawnSync("tailscale", ["status", "--json"], { encoding: "utf8", timeout: 8000, env: process.env });
			if (r.error || r.status !== 0) return null;
			const parsed = JSON.parse(r.stdout ?? "") as { User?: unknown };
			const users = parsed.User;
			if (typeof users !== "object" || users === null || Array.isArray(users)) return null;
			const names: string[] = [];
			for (const user of Object.values(users)) {
				const login = (user as { LoginName?: unknown } | null)?.LoginName;
				if (typeof login === "string" && login) names.push(login);
			}
			return names;
		} catch {
			return null;
		}
	},
	state() {
		const r = spawnSync("tailscale", ["status", "--json"], { encoding: "utf8", timeout: 8000, env: process.env });
		if (r.error) return (r.error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "stopped";
		if (r.status !== 0) return "stopped";
		return parseBackendState(r.stdout ?? "");
	},
};
