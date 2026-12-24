// The shipped adapter's HarnessAdapter implementation: thin wiring over this folder's readers,
// launcher, installer and doctor. Only src/adapters may name the harness.

import type { HarnessAdapter } from "../index.ts";
import { runDoctor } from "./doctor.ts";
import { ompProviders } from "./providers.ts";
import { runAdapterInstall } from "./install.ts";
import { ompComplete, runMainLauncher } from "./launch.ts";
import { defaultCompletedResults, defaultOwnerTurns, defaultRunSource } from "./sessions.ts";
import { dumpModel, dumpParts, dumpPromptTokens, ompDumps, ompEpisodes, ompLabelUpdateInputs, ompScoreTraces, ompTraceRuns, ompTraceSource, ompTraceStart, spawnBriefsIn, subagentTraces } from "./traces.ts";

export const ompAdapter: HarnessAdapter = {
	name: "omp",
	bin: "omp",
	runSource: defaultRunSource,
	ownerTurns: defaultOwnerTurns,
	completedResults: defaultCompletedResults,
	scoreTraces: ompScoreTraces,
	traceRuns: ompTraceRuns,
	traceSource: ompTraceSource,
	episodes: ompEpisodes,
	labelUpdateInputs: ompLabelUpdateInputs,
	traceStart: ompTraceStart,
	dumps: ompDumps,
	dumpModel,
	dumpParts,
	dumpPromptTokens,
	spawnBriefsIn,
	subagentTraces,
	launchMain: runMainLauncher,
	install: runAdapterInstall,
	doctor: runDoctor,
	providers: ompProviders,
	complete: ompComplete,
	reviewHookStatus: () => ({ ok: true }),
	auditHookStatus: () => ({ ok: true }),
	subagentLaunchSpec(profile) {
		const args = profile.model ? ["--model", profile.model, ...profile.args] : [...profile.args];
		return {
			kind: "omp",
			args,
			...(Object.keys(profile.env).length > 0 ? { env: { ...profile.env } } : {}),
		};
	},
};
