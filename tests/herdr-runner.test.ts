// Unit tests for the herdr AgentRunner implementation and runner registry.
// Uses injectable HerdrExec seams so no live herdr daemon is ever touched.

import { describe, expect, test } from "bun:test";
import { createHerdrRunner, type HerdrExec, type HerdrExecResult } from "../src/runners/herdr/index.ts";
import { getRunner, knownRunners } from "../src/runners/index.ts";
import { asObj, isObj } from "../src/core/pyjson.ts";

test("object guards preserve identity and reject non-object list payloads", () => {
	const row = { result: { agents: [] } };
	expect(asObj(row)).toBe(row);
	expect(isObj(row)).toBe(true);
	for (const value of [null, undefined, [], "text", 0, false]) {
		expect(asObj(value)).toBeNull();
		expect(isObj(value)).toBe(false);
	}
});

function recordingExec(handler: (args: string[], callIndex: number) => HerdrExecResult | Promise<HerdrExecResult>): {
	exec: HerdrExec;
	calls: string[][];
} {
	const calls: string[][] = [];
	return {
		calls,
		exec: async (args) => {
			calls.push(args);
			return handler(args, calls.length - 1);
		},
	};
}

describe("runners registry", () => {
	test("exposes herdr and throws on unknown runner", () => {
		expect(knownRunners()).toContain("herdr");
		expect(getRunner("herdr").name).toBe("herdr");
		expect(() => getRunner("missing")).toThrow(/unknown runner "missing"/);
	});
});

test("direction tab: opens the helper in its own new tab and starts the agent in that tab's pane", async () => {
	const { exec, calls } = recordingExec((args) => {
		if (args[0] === "tab" && args[1] === "create")
			return { code: 0, stdout: JSON.stringify({ id: "1", result: { type: "tab_created", root_pane: { pane_id: "w5:p4K" }, tab: { tab_id: "w5:t12" } } }), stderr: "" };
		if (args[0] === "agent" && args[1] === "start") return { code: 0, stdout: "{}", stderr: "" };
		return { code: 1, stdout: "", stderr: "unexpected" };
	});
	const runner = createHerdrRunner({ exec, env: { HERDR_ENV: "1" } });
	const handle = await runner.start({ name: "du1g1plan", kind: "omp", cwd: "/tmp/repo", direction: "tab", env: { B: "2", A: "1" }, args: [] });
	expect(handle.paneId).toBe("w5:p4K");
	expect(calls[0]).toEqual(["tab", "create", "--cwd", "/tmp/repo", "--label", "du1g1plan", "--env", "A=1", "--env", "B=2", "--no-focus"]);
	expect(calls[1]?.slice(0, 7)).toEqual(["agent", "start", "du1g1plan", "--kind", "omp", "--pane", "w5:p4K"]);
});

describe("herdr runner", () => {
	test("happy path: splits pane with sorted env, starts agent with args, returns SpawnHandle", async () => {
		const { exec, calls } = recordingExec((args) => {
			if (args[0] === "pane" && args[1] === "split") {
				return {
					code: 0,
					stdout: JSON.stringify({ id: "1", result: { type: "pane_info", pane: { pane_id: "w1:p9" } } }),
					stderr: "",
				};
			}
			if (args[0] === "agent" && args[1] === "start") {
				return {
					code: 0,
					stdout: JSON.stringify({ id: "2", result: { type: "agent_started", agent: { pane_id: "w1:p9", agent_status: "idle" } } }),
					stderr: "",
				};
			}
			return { code: 1, stdout: "", stderr: "unexpected" };
		});

		const runner = createHerdrRunner({ exec, env: { HERDR_ENV: "1" } });
		const handle = await runner.start({
			name: "coder-gemini",
			kind: "agy",
			cwd: "/tmp/repo",
			direction: "down",
			startTimeoutMs: 45000,
			env: {
				NEURASTREAM_ROLE: "sub",
				NEURASTREAM_AGENT_ID: "coder-gemini",
				ALPHA: "1",
			},
			args: ["--model", "gemini-2.5-pro"],
		});

		expect(handle).toEqual({
			runner: "herdr",
			target: "coder-gemini",
			name: "coder-gemini",
			paneId: "w1:p9",
			kind: "agy",
			cwd: "/tmp/repo",
		});
		expect(calls).toEqual([
			[
				"pane",
				"split",
				"--current",
				"--direction",
				"down",
				"--cwd",
				"/tmp/repo",
				"--env",
				"ALPHA=1",
				"--env",
				"NEURASTREAM_AGENT_ID=coder-gemini",
				"--env",
				"NEURASTREAM_ROLE=sub",
				"--no-focus",
			],
			[
				"agent",
				"start",
				"coder-gemini",
				"--kind",
				"agy",
				"--pane",
				"w1:p9",
				"--timeout",
				"45000",
				"--",
				"--model",
				"gemini-2.5-pro",
			],
		]);
	});

	test("enforces HERDR_ENV=1 unless bypassed via explicit pane", async () => {
		const { exec, calls } = recordingExec(() => ({
			code: 0,
			stdout: JSON.stringify({ id: "1", result: { type: "agent_started", agent: { pane_id: "w1:p4", agent_status: "idle" } } }),
			stderr: "",
		}));

		const runner = createHerdrRunner({ exec, env: {} });
		await expect(
			runner.start({ name: "a1", kind: "omp", cwd: "/tmp/repo", env: {}, args: [] }),
		).rejects.toThrow(/HERDR_ENV=1/);
		expect(calls).toHaveLength(0);

		const handle = await runner.start({
			name: "a1",
			kind: "omp",
			cwd: "/tmp/repo",
			pane: "w1:p4",
			env: {},
			args: [],
		});
		expect(handle.paneId).toBe("w1:p4");
		expect(calls).toEqual([["agent", "start", "a1", "--kind", "omp", "--pane", "w1:p4"]]);
	});

	test("rolls back split pane with pane close when agent start fails", async () => {
		const { exec, calls } = recordingExec((args) => {
			if (args[0] === "pane" && args[1] === "split") {
				return {
					code: 0,
					stdout: JSON.stringify({ id: "1", result: { type: "pane_info", pane: { pane_id: "w1:p77" } } }),
					stderr: "",
				};
			}
			if (args[0] === "agent" && args[1] === "start") {
				return {
					code: 1,
					stdout: "",
					stderr: JSON.stringify({ id: "2", error: { code: "agent_not_ready", message: "startup timed out" } }),
				};
			}
			if (args[0] === "pane" && args[1] === "close") {
				return { code: 0, stdout: "{}", stderr: "" };
			}
			return { code: 1, stdout: "", stderr: "unexpected" };
		});

		const runner = createHerdrRunner({ exec });
		await expect(
			runner.start({ name: "broken", kind: "omp", cwd: "/tmp/repo", env: {}, args: [] }),
		).rejects.toThrow(/agent_not_ready.*startup timed out/);

		expect(calls).toEqual([
			["pane", "split", "--current", "--direction", "right", "--cwd", "/tmp/repo", "--no-focus"],
			["agent", "start", "broken", "--kind", "omp", "--pane", "w1:p77"],
			["pane", "close", "w1:p77"],
		]);
	});

	test("send handles wait/until/timeout and surfaces blocked/timeout JSON errors", async () => {
		const { exec, calls } = recordingExec((args) => {
			if (args.includes("blocked-prompt")) {
				return {
					code: 1,
					stdout: "",
					stderr: JSON.stringify({ id: "3", error: { code: "agent_blocked", message: "approval prompt open" } }),
				};
			}
			return {
				code: 0,
				stdout: JSON.stringify({
					id: "4",
					result: {
						type: "wait_matched",
						event: { event: "pane_agent_status_changed", data: { type: "pane_agent_status_changed", agent_status: "idle" } },
					},
				}),
				stderr: "",
			};
		});

		const runner = createHerdrRunner({ exec });
		const res = await runner.send("coder-1", "implement P1", {
			wait: true,
			until: ["idle", "done"],
			timeoutMs: 120000,
		});
		expect(res).toEqual({ state: "idle" });
		expect(calls[0]).toEqual([
			"agent",
			"prompt",
			"coder-1",
			"implement P1",
			"--wait",
			"--until",
			"idle",
			"--until",
			"done",
			"--timeout",
			"120000",
		]);

		await expect(runner.send("coder-1", "blocked-prompt", { wait: true })).rejects.toThrow(/agent_blocked/);
	});

	test("wait, read (JSON & plain text), list, and stop match herdr 0.9.1 CLI contract", async () => {
		const { exec, calls } = recordingExec((args) => {
			if (args[1] === "wait") {
				return {
					code: 0,
					stdout: JSON.stringify({
						id: "1",
						result: {
							type: "wait_matched",
							event: { event: "pane_agent_status_changed", data: { agent_status: "done" } },
						},
					}),
					stderr: "",
				};
			}
			if (args[1] === "read" && args.includes("json-agent")) {
				return {
					code: 0,
					stdout: JSON.stringify({
						id: "2",
						result: {
							type: "pane_read",
							read: {
								pane_id: "w1:p2",
								source: "recent_unwrapped",
								format: "text",
								text: "done output\n",
							},
						},
					}),
					stderr: "",
				};
			}
			if (args[1] === "read" && args.includes("plain-agent")) {
				return { code: 0, stdout: "raw terminal lines\n", stderr: "" };
			}
			if (args[1] === "list") {
				return {
					code: 0,
					stdout: JSON.stringify({
						id: "3",
						result: {
							type: "agent_list",
							agents: [
								{
									name: "coder-1",
									agent: "agy",
									pane_id: "w1:p2",
									agent_status: "working",
									cwd: "/tmp/repo",
									workspace_id: "w1",
									tab_id: "w1:t1",
								},
							],
						},
					}),
					stderr: "",
				};
			}
			if (args[0] === "pane" && args[1] === "close") {
				return { code: 0, stdout: "{}", stderr: "" };
			}
			return { code: 1, stdout: "", stderr: "unexpected" };
		});

		const runner = createHerdrRunner({ exec });
		expect(await runner.wait("json-agent", { until: ["done"], timeoutMs: 5000 })).toEqual({ state: "done" });
		expect(await runner.read("json-agent", { source: "recent-unwrapped", lines: 80 })).toBe("done output\n");
		expect(await runner.read("plain-agent")).toBe("raw terminal lines\n");
		expect(await runner.list()).toEqual([
			{
				name: "coder-1",
				kind: "agy",
				paneId: "w1:p2",
				state: "working",
				cwd: "/tmp/repo",
				workspaceId: "w1",
				tabId: "w1:t1",
			},
		]);
		await runner.stop({
			runner: "herdr",
			target: "coder-1",
			name: "coder-1",
			paneId: "w1:p2",
			kind: "agy",
			cwd: "/tmp/repo",
		});
		await runner.stop("w1:p3");

		expect(calls).toEqual([
			["agent", "wait", "json-agent", "--until", "done", "--timeout", "5000"],
			["agent", "read", "json-agent", "--source", "recent-unwrapped", "--format", "text", "--lines", "80"],
			["agent", "read", "plain-agent", "--source", "recent-unwrapped", "--format", "text"],
			["agent", "list"],
			["pane", "close", "w1:p2"],
			["pane", "close", "w1:p3"],
		]);
	});
});

test("list: a reply without result.agents throws; an empty agent list is an empty array", async () => {
	const noAgents = createHerdrRunner({ exec: async () => ({ code: 0, stdout: JSON.stringify({ id: "3", result: {} }), stderr: "" }) });
	await expect(noAgents.list()).rejects.toThrow("herdr agent list: reply has no result.agents");
	const topLevel = createHerdrRunner({ exec: async () => ({ code: 0, stdout: '{"agents":[]}', stderr: "" }) });
	await expect(topLevel.list()).rejects.toThrow("herdr agent list: reply has no result.agents");
	const empty = createHerdrRunner({ exec: async () => ({ code: 0, stdout: JSON.stringify({ id: "3", result: { type: "agent_list", agents: [] } }), stderr: "" }) });
	expect(await empty.list()).toEqual([]);
});
