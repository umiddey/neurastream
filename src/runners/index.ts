// Single registry door from src/cli to runner implementations.
// Tests in tests/host-neutral.test.ts enforce that src/cli imports runners only through this file.

import type { AgentRunner } from "../core/runner.ts";
import { herdrRunner } from "./herdr/index.ts";

const RUNNERS: Record<string, AgentRunner> = {
	[herdrRunner.name]: herdrRunner,
};

/**
 * Returns the registered `AgentRunner` for `name`, throwing when unknown.
 *
 * Args:
 *     name (string): Runner name from config or CLI
 *
 * Returns:
 *     AgentRunner: Registered runner backend
 */
export function getRunner(name: string): AgentRunner {
	const runner = RUNNERS[name];
	if (!runner) {
		throw new Error(`unknown runner "${name}"; known: ${knownRunners().join(", ")}`);
	}
	return runner;
}

/**
 * Lists all registered runner backend names.
 *
 * Returns:
 *     string[]: Registered runner names
 */
export function knownRunners(): string[] {
	return Object.keys(RUNNERS);
}
