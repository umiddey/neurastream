// OpenCode (`opencode`) harness adapter, helpers only: launch spec with an isolated config, and the
// hook translator behind the plugin in ./plugin, which holds the guard inside OpenCode.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../core/config.ts";
import { asObj } from "../../core/pyjson.ts";
import { pathArgs, touchedPaths } from "../../core/queue/lib.ts";
import type { SpawnProfile } from "../../core/runner.ts";
import { binOnPath } from "../../core/setup-detect.ts";
import { parseHookPayload } from "../hook-bridge.ts";
import type { HarnessAdapter } from "../index.ts";
import { createTraceSource, defaultAdapterStubs, handleStandardHook, runAdapterDoctorCli, str, subagentLaunchSpecFrom, writeJsonConfigObject } from "../shared.ts";
import { AGENT, openPath } from "./plugin/index.ts";

const OPENCODE_TOOL_MAP: Record<string, string> = { shell: "bash", patch: "edit" };

/** The guard plugin OpenCode loads into every helper. */
const GUARD_PLUGIN = join(import.meta.dir, "plugin");

// The four header lines that name a file in OpenCode's patch text (`util/src/patch.ts`).
const PATCH_TARGET = /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/;

/** The helpers' own OpenCode config directory, apart from the owner's. */
export function opencodeConfigDir(cfg: Config): string {
	return join(cfg.paths.queue_state, "opencode");
}

/** Herdr's own screen plugin, which tells herdr when the helper works or is idle. */
function herdrPluginDir(home: string): string {
	return join(home, ".config/opencode/herdr-opencode");
}

/** What a helper needs beside the binary and does not have, one line each. */
function missingPlugins(home: string): string[] {
	const missing: string[] = [];
	if (!existsSync(join(GUARD_PLUGIN, "index.ts"))) missing.push(`opencode: guard plugin missing in ${GUARD_PLUGIN} — reinstall neurastream`);
	if (!existsSync(join(herdrPluginDir(home), "tui.js"))) missing.push(`opencode: herdr's screen plugin missing in ${herdrPluginDir(home)} — run: herdr integration install opencode`);
	return missing;
}

/** Writes the screen's settings whole, because the screen saves its own changes in the same file. */
function writeScreenConfig(_cwd: string, cfg: Config): void {
	const [problem] = missingPlugins(cfg.paths.home);
	if (problem) throw new Error(problem);
	writeJsonConfigObject(join(opencodeConfigDir(cfg), "cli.json"), { plugins: [herdrPluginDir(cfg.paths.home)] });
}

/** Checks the binary, the guard plugin and herdr's screen plugin. */
function doctorOpencode(home: string, env: NodeJS.ProcessEnv): { ok: string[]; problems: string[] } {
	const problems = missingPlugins(home);
	const ok = problems.length === 0 ? ["opencode: guard plugin and herdr's screen plugin found"] : [];
	if (binOnPath("opencode", env)) ok.unshift("opencode: binary found on PATH");
	else problems.unshift("opencode: binary not found on PATH");
	return { ok, problems };
}

/**
 * Builds the launch of one OpenCode helper. Throws before a pane opens when the profile cannot be
 * run safely: `args` can reopen a session or approve by itself, and `env` values would show on the
 * runner's command line.
 *
 * Args:
 *     profile (SpawnProfile): Resolved spawn profile
 *     cfg (Config | undefined): Loaded config, for the config directory
 *
 * Returns:
 *     { kind, args, env }: Launch spec for the runner
 */
export function opencodeLaunchSpec(profile: SpawnProfile, cfg?: Config): { kind: string; args: string[]; env?: Record<string, string> } {
	const who = `opencode: profile "${profile.agent}"`;
	if (!cfg) throw new Error(`${who} cannot start without the neurastream config`);
	if (profile.args.length > 0) throw new Error(`${who} has args; OpenCode helpers take none, remove them`);
	const names = Object.keys(profile.env);
	if (names.length > 0) throw new Error(`${who} sets env (${names.join(", ")}); OpenCode helpers take none, log in with OpenCode itself`);
	const model = profile.model ?? "";
	if (!/^[^/#\s]+\/[^#\s]+(?:#[^#\s]+)?$/.test(model)) throw new Error(`${who} needs model: provider/model, got "${model}"`);
	return {
		...subagentLaunchSpecFrom("opencode", profile, false, ["--standalone"]),
		env: {
			OPENCODE_CONFIG_DIR: opencodeConfigDir(cfg),
			OPENCODE_CONFIG_PROJECT_DISABLE: "1",
			// Empty reads as unset, and overrides a value the pane would inherit.
			OPENCODE_CONFIG: "",
			OPENCODE_ROUTE: "",
			OPENCODE_FILEWATCHER_DISABLE: "1",
			OPENCODE_DISABLE_AUTOUPDATE: "1",
			OPENCODE_CONFIG_CONTENT: JSON.stringify({
				model,
				plugins: [{ package: GUARD_PLUGIN, options: { model } }],
				default_agent: AGENT,
				agents: { build: { disabled: true }, plan: { disabled: true } },
			}),
		},
	};
}

/** The files a file tool names, as OpenCode opens them; null for a tool that names none this way. */
function fileTargets(tool: string, input: Record<string, unknown>, cwd: string): string[] | null {
	let raws: string[];
	if (tool === "patch") raws = (str(input.patchText) ?? "").split("\n").flatMap((line) => PATCH_TARGET.exec(line.trim())?.[1]?.trim() ?? []);
	else if (tool === "read" || tool === "edit" || tool === "write") raws = typeof input.path === "string" ? [input.path] : [];
	else return null;
	return raws.map((raw) => openPath(cwd, raw));
}

/** The hook JSON that refuses a call, before and after it ran. */
function deny(reason: string): string {
	return JSON.stringify({ decision: "block", reason });
}

/**
 * Translates the plugin's hook payloads into core guard calls. Never a silent yes: no helper env, no
 * config or no `tool_name` gives exit 2, which the plugin reads as a refusal.
 *
 * Args:
 *     event (string): `"session-start"`, `"pre-tool"` or `"post-tool"`
 *     stdinText (string): Raw JSON payload from the plugin
 *     cfg (Config | undefined): Loaded config when active
 *     env (NodeJS.ProcessEnv): Process environment variables
 *
 * Returns:
 *     { code: number; stdout: string }: Exit code and hook JSON (empty on allow)
 */
export function handleOpencodeHook(
	event: string,
	stdinText: string,
	cfg: Config | undefined,
	env: NodeJS.ProcessEnv = process.env,
): { code: number; stdout: string } {
	if (!cfg || env.NEURASTREAM_ROLE !== "sub" || !env.NEURASTREAM_AGENT_ID) return { code: 2, stdout: "" };
	let payloadText = stdinText;
	if (event === "pre-tool" || event === "post-tool") {
		const payload = parseHookPayload(stdinText);
		const tool = str(payload.tool_name);
		if (!tool) return { code: 2, stdout: "" };
		const cwd = str(payload.cwd) ?? process.cwd();
		const input = asObj(payload.tool_input) ?? {};
		const targets = fileTargets(tool, input, cwd);
		if (targets) {
			if (targets.length === 0) return { code: 0, stdout: deny(`plan-guard: this ${tool} call names no file the guard can read; the call is refused.`) };
			const judged: Record<string, unknown> = { ...input, path: targets.join(";") };
			if (tool === "patch") judged.input = targets.map((target) => `@@:open ${target}`).join("\n");
			// Core reads some names as another file (`x:raw` as `x`), so it would judge the wrong one.
			const seen = new Set(touchedPaths("edit", pathArgs(judged), cwd));
			const missed = targets.filter((target) => !seen.has(target));
			if (missed.length > 0) return { code: 0, stdout: deny(`plan-guard: the guard cannot judge this file name: ${missed.join(", ")}; the call is refused.`) };
			payloadText = JSON.stringify({ ...payload, tool_input: judged });
		}
	}
	return handleStandardHook({
		event,
		stdinText: payloadText,
		cfg,
		env,
		defaultId: "opencode",
		toolMap: OPENCODE_TOOL_MAP,
		nativeSpawnTools: ["subagent"],
		formatPreToolDeny: deny,
		formatPostToolDeny: deny,
	});
}

/** Registered OpenCode (`opencode`) HarnessAdapter. */
export const opencodeAdapter: HarnessAdapter = {
	...defaultAdapterStubs("opencode"),
	name: "opencode",
	bin: "opencode",
	runSource: () => ({ listRuns: () => [], mainSession: () => null }),
	scoreTraces: () => createTraceSource("", () => [], () => []),
	traceRuns: () => [],
	traceSource: (root) => createTraceSource(root, () => [], () => []),
	traceStart: () => null,
	launchMain: async () => {
		console.error("OpenCode runs helpers only");
		return 1;
	},
	install: () => {
		console.log("opencode: nothing needs installing");
		return 0;
	},
	doctor: () => runAdapterDoctorCli("opencode", doctorOpencode),
	reviewHookStatus: (cfg) => {
		const [reason] = missingPlugins(cfg.paths.home);
		return { ok: reason === undefined, reason };
	},
	subagentLaunchSpec: opencodeLaunchSpec,
	prepareSubagentCwd: writeScreenConfig,
	handleHook: handleOpencodeHook,
};
