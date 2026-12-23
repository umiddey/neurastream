# Adapter interface

Core (`src/core`) never imports a harness and never names one. It calls `RunSource` for run data, and it exports the guard functions below. An adapter translates harness events into those calls. A harness that can only run a hook command uses `neurastream guard <event> --json` with the same JSON.

That is what the later adapters (Claude Code, Codex, AGY, OpenCode) are: one folder under `src/adapters/`, zero core changes. If a new harness needs a core change, this interface is wrong. Fix this file and `src/core/adapter.ts` together.

## Run source (core calls the adapter)

```ts
export type RunStatus = "running" | "waiting" | "done" | "died";

export interface RunMessage {
  role: string;
  cost: number;
  text: string; // capped at 20000 chars, same as today's steering scan
}

export interface Run {
  id: string; // agent name, or "MAIN <stamp>" for the main thread
  kind: "main" | "sub";
  model: string; // "provider/model", or "?"
  calls: number;
  tokens: number;
  cacheRead: number;
  cost: number; // list dollars, whole run
  inputTokens: number; // last assistant call: input + cacheRead + cacheWrite
  status: RunStatus;
  statusDetail: string; // "done" | "RUNNING" | "WAITING: …" | "DIED: …" | "OVER-BUDGET(…)"
  startedAt: number | null;
  lastWriteAt: number; // mtime, unix seconds
  endedAt: number | null;
  messages: RunMessage[]; // main runs only; empty for sub runs
}

export interface MainSession {
  file: string;
  calls: { inputPlusCache: number }[];
  lastUser: { at: string; text: string } | null;
}

export interface RunSource {
  /** Runs whose last write is >= since (unix seconds). Includes main and sub. */
  listRuns(since: number): Run[];
  /** Optional: evidence-only runs last written before `since`, sub-kind candidates with the
   *  attempt fields only (no messages/tokens/costs). The episode builder windows its full builds
   *  and uses these stubs to keep pre-window reused-name ids and ambiguity outcomes; a source
   *  without it is listed unwindowed. */
  listRunEvidence?(since: number): Run[];
  /** Newest main-thread session, or null. Used by main-health. */
  mainSession(): MainSession | null;
}
```

Core never opens a session file. The omp reader (only `src/adapters/omp/sessions.ts`) walks `adapter.sessions`:

- main file: `sessions/<project>/<session>.jsonl`, stem matches `/^\d{4}/`
- sub file: one level deeper, stem is the agent name
- model is `provider/model` when both fields are set, else a `model` string that already contains `/`
- a call is a message whose `usage.totalTokens` is set
- cost is the sum of `usage.cost.total`
- `session_exit` followed by later assistant activity means still running
- a `toolResult` with `toolName == "yield"` and no error means done, until a later assistant message
- `tool_execution_start` with `toolName == "wait"` means waiting
- status strings and the OVER-BUDGET suffix stay byte-for-byte with `agent-ledger` (thresholds from config)

External runs (the `oc-run` log, `oc-runs.jsonl`) are core state under `paths.score_state`, not an adapter. Three writers share it through `appendRunRow`/`endRunRow` (`src/core/oc-run.ts`) under one file lock: `oc-run`, `neurastream spawn` (a row per helper, ended when a waited spawn returns), and the pane sweep (ends the row of a `--no-wait` or kept helper when its pane is closed or dropped). `agent-score` merges them after `listRuns`; a named sub run from `listRuns` wins over the same agent's row. Their cost stays 0, matching today.

Steering cost is core: split each main assistant turn's cost across agent ids named in that turn or in the previous non-assistant text.

## Guard events (adapter or CLI calls core)

Every function returns a decision. It does not print, exit, or touch the harness.

```ts
export interface Decision {
  allow: boolean;
  reason: string; // empty when allow
  inject?: string; // extra context when allow (warn at call 90, edits left)
  restore?: { path: string; text: string }; // plan-edit: write this back
  state?: { callsSinceStop: number; idleStops: number }; // next stop counters to feed back
}

export interface ToolEvent {
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
  agent: "main" | "sub";
  agentId: string;
  calls: number; // subagent calls so far, before this one
  paths: string[]; // optional: paths the harness knows about; core unions them with its own derivation
  writes: string[]; // optional: same, for write targets
  command: string; // shell or eval text, else ""
}

export interface SpawnEvent {
  agent: string;
  invocationKind: string; // "task" is the only allowed kind today
  brief: string; // context + task text, or the shell command for a bypass launch
}

export interface InjectEvent {
  inject: string; // the CLI stdin field accepts both spellings: "prompt" or "inject"
  agent: "main" | "sub";
}

export interface PlanEditEvent {
  path: string;
  before: string;
  after: string;
  agent: "main" | "sub";
}

export interface StopEvent {
  agent: "main" | "sub";
  callsSinceStop: number;
  idleStops: number;
  ledgerText: string; // agent-ledger stdout; core parses RUNNING/WAITING
}
```

| Function | Event | Today |
|---|---|---|
| `checkTool(e: ToolEvent)` | pre-tool | plan-guard `checkCall` plus the main edit limit and spawn-via-tool |
| Post-tool judge (plan 20261212_0634) | post-tool | `postTool` (`src/core/guards/changes.ts`) diffs the files the call really changed against the snapshot pre-tool saved; refused changes are put back and the call returns an error. Write-check runs inside it only when `write_check.enabled` is on. No saved call for the id: returns without work |
| `checkSpawn(e: SpawnEvent)` | spawn | allow-list, task-only, plan gate |
| `checkInject(e: InjectEvent)` | prompt-inject | queue summary + cancel flag; `{ allow: true, inject }`; resets Main's edit window and the stop counters (returned in `state`) |
| `checkPlanEdit(e: PlanEditEvent)` | plan-edit | outside `## Progress`, a Main-only line changed, or a subagent entry added without a `Findings:` line: `allow: false` and `restore`; each finding item of an allowed entry becomes a `findings` incident |
| `checkStop(e: StopEvent)` | stop | block while the queue is open and no live subagent, unless 3 idle stops; the next counters come back in `state` |

`checkTool` for a subagent also runs blocker scripts. Stdin JSON (unchanged):

```json
{"tool":"","input":{},"cwd":"","agent":"sub","repo":"","plan":"","paths":[]}
```

Exit 0 allows. Exit 2 plus one stderr line refuses. Timeout is `guards.blocker_timeout_ms` (10000).

The four blockers ship as executable scripts in the package (`blockers/deny-command`, `deny-path`, `deny-text`, `no-push`, shebang `bun`); the logic they share lives in `src/core/blockers.ts`. `neurastream init` copies them into `paths.blockers` so a plan's `- deny-command <regex>` line resolves (P6).

Main-only lines: `Status:`, `WAITING on owner:`, `Cancelled by owner:`, `False positive:`.

Protected paths come from `guards.protected`. Unlock is `paths.unlock` newer than `guards.unlock_minutes`.

## CLI (any harness)

```
neurastream guard <event> --json
```

Events: `pre-tool`, `post-tool`, `prompt` (core id `inject`), `spawn`, `plan-edit`, `stop`.

Stdin is the matching event object. Stdout is one JSON `Decision`. Exit 0 when `allow` is true, exit 2 when false (same as a blocker). Extra context is the `inject` field, not a second channel.

A hook-only harness maps:

| Hook | Command |
|---|---|
| before tool | `neurastream guard pre-tool --json` |
| after tool | `neurastream guard post-tool --json` |
| before prompt | `neurastream guard prompt --json` |
| before spawn | `neurastream guard spawn --json` |
| after a plan write | `neurastream guard plan-edit --json` |
| before stop | `neurastream guard stop --json` |

No core change. The adapter is a hook table plus a `RunSource` if that harness has session files. If it has none, `listRuns` returns `[]` and score/ledger show only `oc-run` records.

## omp adapter (`src/adapters/omp`)

Only this folder may name the harness. It does three things:

1. Session reader implementing `RunSource` (the jsonl rules above).
2. An extension module (`package.json` key `omp.extensions` → `["./src/adapters/omp/index.ts"]`) that subscribes to `session_start`, `before_agent_start`, `before_subagent_spawn`, `tool_call`, `tool_result`, and `session_stop`, and calls the core functions. Return values map to the harness shapes `{ block, reason }`, `{ additionalContext }`, `{ message }`, and `{ decision: "block", reason }`. `before_agent_start` is where an agent's context is filled: Main's queue summary (`checkInject`), a subagent's first turn (its plan's repo rules plus the owner's burden rule, both from `src/core/repo-rules.ts`), and the rules of a repo Main has just worked in — each handed over once per session and file version, never on every prompt.
3. A pane-state reporter owned by the pane host; this package does not ship it. It talks to a socket. Core does not. Adapter install links the extension entry under the sandbox HOME and does not edit the live agent directory.

Claim heartbeats (plan 20261027_1300 P3): on `session_start` the extension starts a 60 s timer (`CLAIM_BEAT_MS`) that heartbeats every claim this Main holds (`mainId()`) while the session lives. It releases nothing on `session_stop`/`session_shutdown` — `queue.claim_ttl_min` frees a dead Main's claims, and a restarted Main with the same id resumes beating them within that window. These are not the job heartbeats (`<queue_state>/heartbeats/`, `watch.expect`); a hook-only harness runs no timer, so its claims expire by the TTL.

### Claim store

Claims go through one store per plan. A personal plan uses the file store, one JSON file per plan under `<queue_state>/claims/`. A team plan uses the remote store for its team: `claimStoreFor` (`src/core/team-client.ts:362-365`) picks it when `routeTeam` (`:336`) finds a team for the plan, that is when the plan's header says `Queue: team` in a repo labelled for a team, or the team's sync record lists it. Everything else, including every plan in a repo no team labels, stays on the file store.

The heartbeat timer (above) builds the file store plus one `remoteStoreFor` per `cfg.teams` entry (`src/adapters/omp/index.ts:969-972`). For each store it calls `list()`; a store whose `list()` does not return an array (a team server it cannot reach) is skipped for that pass, and only claims whose `main` is this Main and whose `mine` is not `false` are beaten through `store.heartbeat` (`:973-978`). A skipped store's claims are therefore not beaten in that pass, and age out under `queue.claim_ttl_min` like any dead Main's.

Agent pins ship as templates. Adapter install copies `templates/agents/*.md` (no `.bak*`) into `adapter.pins` only when that file is absent.

Spawn names are the pin `name` field. Core checks the name against `## Allowed` in `paths.subagents`. It does not know which names exist.

The adapter comes up under `neurastream main` (`NEURASTREAM_MAIN_LAUNCHER=1`, `MAIN_ENV` in `launch.ts`) or as a runner-spawned subagent (`NEURASTREAM_ROLE=sub`, `NEURASTREAM_AGENT_ID`): `ompExtension` registers nothing without one of those env vars. When `NEURASTREAM_ROLE=sub` is set, `isMain(ctx)` is forced to `false` and `asCtx(ctx)` populates `{ hasAgent: true, kind: "sub", id: process.env.NEURASTREAM_AGENT_ID || "sub" }`, so the helper runs under full subagent guards without starting Main timers or locks.

## Adding a feature

Core logic and its types live in `src/core` and name no harness — `tests/host-neutral.test.ts` and the substring scan in `tests/config.test.ts` hold that line. Whatever the feature must learn from the harness (sessions, traces, dumps, launch, install, doctor) goes through a `HarnessAdapter` member, and the CLI picks the adapter with `getAdapter(cfg)` on the config key `harness` — never an import from `src/adapters/omp/`.

- A hook-only harness needs no adapter code for guard decisions: it calls `neurastream guard <event> --json`, so a feature built on the guard functions works there unchanged.
- A feature that needs a harness capability no member covers adds one optional `HarnessAdapter` member (`member?`), and its doc comment states what happens when an adapter leaves it absent — normally the feature skips its harness-side part (empty list, `null`) and the core result still stands. A member a real second adapter cannot fill is an interface bug: make it optional with a documented absent behaviour, or fix the interface.

## Adding a harness

One folder under `src/adapters/`, one registry entry, zero core changes:

1. `src/adapters/<name>/` implements `HarnessAdapter` (the readers, `launchMain`, `install`, `doctor`, `providers`). Only this folder may name the harness.
2. One entry in `ADAPTERS` in `src/adapters/index.ts`.
3. Nothing under `src/core` or `src/cli` changes: the CLI reaches the harness only through the registry, and `tests/host-neutral.test.ts` holds both rules.

The user picks it with `harness: <name>` in the config (default `omp`; an unknown name throws `unknown harness "<x>"; known: …`). What the new adapter must supply is the table below; a hook-only harness starts with `neurastream guard <event> --json` and, if it has no session files, a `RunSource` whose `listRuns` returns `[]` and whose `mainSession` returns `null`.

## What a later adapter must supply

| Need | If the harness has it | If it does not |
|---|---|---|
| runs with model, calls, dollars, status | `RunSource.listRuns` | return `[]` |
| main context size | `RunSource.mainSession` | return null |
| pre-tool | call `checkTool` or the CLI | |
| prompt-inject | call `checkInject` or the CLI, then append `repoRules` text for a repo this session has just worked in when `rulesChanged` says it is new (src/core/repo-rules.ts) | skip: no repo rules are injected, the queue summary still is |
| subagent rules | on the subagent's first turn, find the plan its brief names in the index, then inject `repoRules` + `burdenRule` once per session | skip: subagents start without the repo's AGENTS.md |
| spawn check | call `checkSpawn` or the CLI | |
| single-pass `labels update` | `HarnessAdapter.labelUpdateInputs?(cfg, minCutoff, events)` shares runs, evidence, and briefs across watermark and window passes | omit: `labels update` falls back to `episodes` and `runSource.listRuns` |
| plan-edit restriction | call `checkPlanEdit` or the CLI, and apply `restore` if the harness will not | |
| stop | call `checkStop` or the CLI | |
| owner turns for the recall backfill | `ownerTurns(cfg, since)` returns every `{ at, role, text }` of the Main sessions it can read: `at` in epoch seconds, `role` `owner` for a user message (raw, including text the core will drop as machine text) and `main` for the answer that followed it (the last assistant message with non-empty text before the next user message); any order, the core sorts and filters | return `[]` |
| provider status | `providers(cfg)` returns its list | return `[]` |
| remaining quota | `quota(cfg)` reads the harness login's windows in bounded time (or `providers` rows carry `windows`) | leave it out: the share is unknown |
| topic index model call | `complete(req)` on the adapter facade (`ompComplete` in `src/adapters/omp/launch.ts` for omp): one call, no tools, no session, the harness's own login; `req` is `{ model, system, prompt, maxTokens }`, the result `{ text, usage: { prompt_tokens, completion_tokens } }` | return a rejected promise: `recall topics` prints `topics: fail` and the log stays unindexed |
| runner subagent launch spec | `subagentLaunchSpec?(profile)` returns `{ kind, args, env? }` for `neurastream spawn` | falls back to `{ kind: profile.harness, args: profile.args, env: profile.env }` |
| native hook translator | `handleHook?(event, stdinText, cfg, env)` translates harness hook stdin/stdout (`neurastream adapter hook <name> <event>`) | CLI exits 2 naming the unsupported harness |
| background work after the turn ends | `paneBusy?(paneText)` tests the footer only for the harness's own running background work (agy `· N task(s)`, claude `N shell`); the wake, the done-pane sweep and a waited spawn then read the helper as `working` | omit it: an ended turn reads as done |

Nothing else. Queue files, blockers, score events, and config are core.

## Multi-harness `RunSource` and `AgentRunner`

- **`MultiRunSource`** (`src/core/adapter.ts`): wraps an array of `RunSource` instances, merges `listRuns(since)` sorted by `lastWriteAt` descending (deduplicated by `id`), and delegates `mainSession()` to the primary source.
- **`AgentRunner`** (`src/core/runner.ts`): the execution-plane interface (`start`, `send`, `wait`, `read`, `list`, `stop`) alongside `resolveSpawnProfile(agentName, cfg)` and `buildSubagentEnv({ agentId, plan, extra })`. Core never imports `src/runners/` or names a multiplexer; `src/cli/spawn.ts` resolves runners solely through `src/runners/index.ts` (`getRunner`, `knownRunners`), beginning with `src/runners/herdr/index.ts`.
- **`agy` adapter** (`src/adapters/agy/adapter.ts`): registered in `src/adapters/index.ts` (`allAdapters()`), supplies `subagentLaunchSpec`, parses `transcript.jsonl` files into `RunSource`/`TraceSource`, wires `SessionStart` (`neurastream adapter hook agy session-start`), `PreToolUse` (`neurastream adapter hook agy pre-tool`), `PostToolUse` (`neurastream adapter hook agy post-tool`, matcher `*`), and `Stop` (`neurastream adapter hook agy stop`) under a top-level `"neurastream"` group in `$HOME/.gemini/config/hooks.json` (translating protojson stdin/stdout with an inactive no-op fast-path and injecting Main rules + queue summary or subagent repo rules on `SessionStart`), and checks binary + hook wiring in `doctor()`.
- **`claude` adapter** (`src/adapters/claude/adapter.ts`): registered in `src/adapters/index.ts` (`allAdapters()`), supplies `subagentLaunchSpec` (`--model` + profile args), parses `$HOME/.claude/projects/**/*.jsonl` into `RunSource`/`TraceSource`, merges `hooks.SessionStart` (`neurastream adapter hook claude session-start`), `hooks.PreToolUse` (`neurastream adapter hook claude pre-tool`), `hooks.PostToolUse` and `hooks.PostToolUseFailure` (both `neurastream adapter hook claude post-tool`, matcher `*`), and `hooks.Stop` (`neurastream adapter hook claude stop`) into `$HOME/.claude/settings.json` (translating Claude Code hook JSON with an inactive no-op fast-path and injecting Main/subagent context on `SessionStart`), and checks binary + hook wiring in `doctor()`.
- **`codex` adapter** (`src/adapters/codex/adapter.ts`): registered in `src/adapters/index.ts` (`allAdapters()`), supplies `subagentLaunchSpec` (`--model` + profile args), parses `$HOME/.codex/sessions/**/*.jsonl` rollout logs (`session_meta`, `turn_context`, `event_msg`, `response_item`) into `RunSource`/`TraceSource`, merges `hooks.SessionStart` (`neurastream adapter hook codex session-start`), `hooks.PreToolUse` (`neurastream adapter hook codex pre-tool`), `hooks.PostToolUse` (`neurastream adapter hook codex post-tool`, matcher `*`), and `hooks.Stop` (`neurastream adapter hook codex stop`) into `$HOME/.codex/hooks.json` (translating Codex CLI hook JSON with an inactive no-op fast-path, injecting Main/subagent context on `SessionStart`, and detecting both flat and grouped hook forms), and checks binary + hook wiring in `doctor()`.
- **`opencode` adapter** (`src/adapters/opencode/`): registered in `src/adapters/index.ts` (`allAdapters()`), helpers only. The guard runs inside OpenCode itself as a plugin (`src/adapters/opencode/plugin/`): it wraps every tool except `question` and `subagent` so a call goes through `neurastream adapter hook opencode pre-tool` / `post-tool` — OpenCode has no hooks file. `subagentLaunchSpec` starts `opencode --standalone` in a herdr pane with an isolated config (`OPENCODE_CONFIG_DIR` under `paths.queue_state`, `OPENCODE_CONFIG_CONTENT` carrying the plugin and the helper agent), so the owner's agents, plugins and MCP servers never load. The helper logs in with OpenCode itself: a profile carries no `args` and no `env`, and a profile with either is refused before a pane opens; the model must be `provider/model`. `launchMain` fails ("OpenCode runs helpers only"), `listRuns` returns `[]`, `mainSession` returns `null`. Known limits: a plugin that goes away mid-run stops the helper (no tools, `Agent not found`) with no Progress entry; a "well-known" company-server login must not be active (Main checks before a live run); file names like `notes.txt:raw` or `a;b.ts` cannot be read or changed by a helper's file tools; OpenCode does not list its skills to the helper; providers defined only in the owner's OpenCode config are not available; MCP tools are off; `agent-score` shows only the spawn row; stopping a helper may leave its running shell command alive until its timeout, and a `background: true` shell is judged when it starts, not when it ends. `tests/opencode-probe.ts` proves this against the real OpenCode under `bwrap` (no network, no credentials); run it again after each OpenCode upgrade.
- **Runtime Main harness selection**: `neurastream main [--harness <omp|agy|claude|codex>] [args]` selects the target harness adapter at runtime without editing `config.yml`, stopping option scanning at `--` and forwarding all remaining flags verbatim to `adapter.launchMain(rest, { ...cfg, harness: adapter.name })`.
