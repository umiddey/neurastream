# Guards, Queue, and Autonomy

This document covers the core enforcement rules implemented in `src/core/guards.ts`, `src/core/queue/lib.ts`, `src/core/blockers.ts`, and `src/core/autonomy.ts`.

## Plan queue

- **One flat index**: Every open plan is a file in a repo's main checkout, listed as one absolute path per line in `paths.queue_index` (`INDEX.md`). The index file is kept `0444` on disk; agents modify it only through `neurastream queue add <plan.md> [--rank N]` and `neurastream queue move <plan.md> <rank>`.
- **One plan = one worktree**: Two open plans cannot name the same `Worktree:`. A plan file itself must live in the main checkout, never inside a linked worktree.
- **Merge-verified close (`queue-close`)**: A plan leaves the queue only when git verifies its branch landed on the upstream default branch (ancestor, squash/rebase probe via `git merge-tree` / `git cherry`, or verified `Landed:` commit) and its `## Done check` passes. A failing check reopens the plan.
- **Worktree & branch cleanup**: Closing removes a clean, landed worktree via `git worktree remove` (dirty, unmerged, or main checkouts are kept with the reason) and deletes merged branches only via `git branch -d`.
- **Forge sweep & finished search**: `queue-check` flags open forge MRs not referenced by any open plan (skipping unreachable repos). `queue-finished <word>` searches `FINISHED.md`.
- **Legacy migration**: `neurastream queue migrate` folds older per-repo `INDEX.md` files into the single main index.

## Blockers and guards

- **Plan blockers**: Each plan's `## Blockers` section lists executable guards (`no-push`, `deny-path`, `deny-command`, `deny-text`, or plan-local scripts). Blockers judge the actual command and modified files rather than words inside commit messages, quoted text, or heredoc bodies.
- **Progress-only edits for helpers**: Subagents may only append to `## Progress`. Every new entry must end with a `Findings:` line (`Findings: none`, or semicolon-separated items with `file:line` evidence) or the edit is refused and the file restored.
- **Helper call budgets**: Default warning at call 90 (`guards.sub_warn_calls`), hard stop at call 100 (`guards.sub_max_calls`). Main can override per run via `Call budget: <N>` in the task brief (10 to `guards.sub_max_calls_cap`, default 200; requires a task `name`).
- **Main call cap**: At most `guards.main_max_calls` (default 15) tool calls per Main turn, warning at `guards.main_warn_calls` (12). Tools in `guards.main_call_exempt_tools` (`task`, `todo`, `ask`, `wait`) are exempt; `0` or `tier full` disables the cap.
- **Tools and limits card**: Each owner prompt (not a `main-guard:` continuation) gets a card of at most three lines beside the queue summary: `Tools and limits`, then `Calls: N per turn (warn at W)` (or `Calls: off` when the cap is off), then, when open plans carry `deny-command` blockers, `Deny-commands (open plans): <plan>: <args> | … | +N more` (three shown). The card shows the caps only: no live counts, no reset times, no unlock path.
- **Limit wake**: When a stop is allowed while a call cap or edit window is spent (calls at `guards.main_max_calls`, or edits at the tier's edit limit) and open plans remain (WAITING and awaiting-merge plans do not count), a 30-second timer arms and sends one `main-guard: the call/edit limit has reset — continue the queue where you stopped.` message at the latest pending reset. Nothing is sent if the queue is empty at reset, and an unreadable queue never arms it. Any owner prompt cancels it. It lives in memory only: a restart or reload drops it, and the next owner prompt or stop re-checks the limits. There is no config key: it is on exactly when the caps are on, so tier `full` never arms it.
- **Protected files & unlock**: Guard files, state directories, and `~/.config/neurastream/config.yml` require an owner unlock (`paths.unlock`, valid `guards.unlock_minutes`, default 30). When `guards.chat_unlock` is enabled, the owner's whole chat message `unlock` / `unlock N` / `lock` updates the unlock file directly.
- **Write-time lint checks (`write_check`)**: Off by default. When `write_check.enabled: true`, subagent writes/edits to configured extensions are linted before and after the call; adding a lint finding or suppression comment (`noqa`, etc.) restores the file and returns an error. Rules in `write_check.defer_rules` are checked at turn end instead so declare-then-use edits work.

## Rule levels and `neurastream rules explain`

Every guard refusal ends with its rule id in a `[rule ID]` suffix, and the guard log's BLOCK lines name it (`rule=ID`). `neurastream rules` prints one line per rule (detector kinds, pinned kinds, guard ids named in the levels file, then the tuner bar). `neurastream rules explain ID` answers for one **guard** id only (`tool.*`, `spawn.*`, `main.*`, `sub.*`; anything else is a usage error, exit 2): the configured level, the effective outcome, and the cause. It is the offline twin of the live refusal mapping (`tuned` in `src/core/guards/state.ts`), so explain agrees with what a refusal under that id does now. It never reads the BLOCK log lines, which some checks write before the level is applied — a logged BLOCK is not always an effective refusal, and some effective refusals log nothing.

`neurastream rules replay` applies the same mapping to recorded firings under a proposed level ([README](../README.md#preview-a-rule-change)).

Precedence, first match wins:

1. `tool.unjudged` is not tuned at all: when git fails after a call, the post-tool check adds that refusal after judgment, bypassing the mapping. It refuses unconditionally; explain reports `cause=tuning does not apply`, and storing a level for it changes nothing.
2. Guard tuning off (`tuning.guards: false`, the default): the refusal stands whatever the stored level is (`cause=guard tuning disabled`); the levels file is not consulted live.
3. Pinned ids (`PINNED` in `src/core/rule-levels.ts` — landing, notify secrets, protected files, claims, UI start, review lock): always block, whatever is stored (`cause=pinned`).
4. Corrupt levels file: every id reads block (`cause=corrupt levels file`); a `rules` run notes it once on stderr and in the guard log.
5. The stored level (`cause=configured`): `block` refuses (post-tool changes are restored); `tell` allows with the reason kept (post-tool: kept and noted); `off` allows silently (post-tool: kept silently).
6. No stored level (`cause=no configured level`), or a stored entry whose level does not parse (`cause=invalid configured level`): block.

## Review, read, and brief gates

- **Code read by Main**: Main's non-`task` tool calls log touched file paths to `<queue_state>/main-reads.json`. Every file listed under `## Code read by Main` must exist and have been read within `guards.plan_read_max_hours` (default 24h; reads in either the main checkout or the plan's worktree count). Cited files that Main *did* read are auto-listed on save; unread citations are refused.
- **Plan & code review (`review.*`)**:
  - Plans require a `## Reuse` section.
  - Spawns require a current reviewer `PLAN REVIEW: PASS` recorded by a read-only reviewer subagent from `review.agents` (default `["reviewer"]`; must be listed in `## Allowed` of `notes/subagents.md`). Editing the plan body expires the pass; ticking a phase checkbox does not.
  - With `review.code: true`, ticking a phase requires a `CODE REVIEW: PASS` covering that phase after the last implementer entry.
  - Spawns are also refused if the plan's repo has unmerged MRs/branches not named in the brief (`MR !N:` / `Branch <name>:`).
- **Brief lint (`brief-lint`)**: Enforces required brief sections (acceptance criteria, stop condition, no push, call budget, unticked phase id, main-checkout plan path, and allowed file paths).
- **Reuse map gate (`reuse_map`, opt-in via `neurastream reuse on`)**: A plan's `## Reuse` section needs either a map line or a none line, not both. The map line is `- map: graphify "t1", "t2" → a.ts, b.ts — cite: N` (N = min(min_cited, files)); the none line is `- new: none to reuse — searched: "t1", "t2", "t3"` (at least 3 distinct terms, and no term may match a file). Each `new:` citation quotes the file's line as `checked: <path>:<n> "<exact text>"`. At most 8 terms per line. Refusals name the fix: run `neurastream reuse map <plan> "<term>"...` and paste its line when the map moved or is stale; run `neurastream reuse on <repo>` when the repo is not mapped; `uv tool install graphifyy==0.9.100` when the pinned graphify is missing; `neurastream reuse off` to drop the gate. A term starting with `-` is refused because graphify reads it as an option.

## Queue holds and live re-check

- A parked plan carries one Main-only line:
  ```text
  WAITING on owner: <what to do> — blocked: <what stays stuck> — why you: <why Main cannot do it> — still true if: `<cmd>`
  ```
  (`blocked`, `why you`, and `still true if` are optional).
- When `still true if: \`<cmd>\`` is present, `neurastream` runs `<cmd>` in the plan's worktree (timeout `queue.waiting_check_timeout_sec`, default 60s; cached `queue.waiting_check_ttl_sec`, default 600s). A non-zero exit hides the phone card, flags `[STALE?]` in the queue summary, fails `queue-check`, and opens a `stale-hold` incident without editing the plan.
- Dated `## Progress` entries claiming a phase done/complete/finished must quote that phase's `verify:` command (or `## Done check`) with a result mark (`exit 0`, `N pass`, `fail`, `result`), or `queue-check` fails with `unbacked done claim`.

## Queue priority

- `INDEX.md` line order is priority (rank 1 = top).
- Spawning on a lower-ranked plan while a higher plan is idle (open, unstaffed, no `WAITING on owner:`, not awaiting merge, not waiting via `Waits on:`) is refused unless the brief includes `Priority skip: <plan> — owner: "<at least 4 words from a last-24h owner message>"` (or `Main: "<reason>"` in `tier full`).
- `Waits on: <plan>` lines (Main-only) enforce dependency ordering: an open plan cannot sit above an open plan it waits on (`queue-check` fails and UI drag-reorders are refused). Duplicate edges count once. Self-dependencies and cycles fail with a concrete path. Complete, cancelled and absent targets do not block readiness; unresolved names show a nonblocking warning for Main to verify.
- Readiness snapshot (`queueReadiness(queueDependencies(plans))`, input for 5D scheduling) recomputes on each snapshot (including reopens): `eligible` lists open plans in index order with no owner hold and no open prerequisites, `dependents` lists direct open dependents per plan, `downstream` counts unique transitive open dependents without double-counting shared descendants, and `chain` measures the longest remaining open chain in plan units (1 for a leaf). `queueSummary` exposes `Eligible:`, direct `waits on #N` blockers, and `(unblocks N, chain M)` per open plan while preserving `SUMMARY_CAP`.

## Autonomy tiers and planner mode

- **Autonomy tiers (`autonomy.tier`, default `opinionated`)**: Switched via chat `tier strict|opinionated|full` (when `guards.chat_unlock: true`) or the owner phone page; stored in guard-protected `<queue_state>/autonomy-tier`.
  - `strict`: Caps Main edits at `autonomy.strict_edit_limit` per `guards.main_window_min` and holds every external effect (table below), by Main or a helper, until the owner sends `autonomy.go_phrase` (default `go push`, valid `autonomy.go_minutes`). One approval pays for one external command, run in its own call.
  - `opinionated`: Standard `guards.main_edit_limit` and `guards.main_max_calls`.
  - `full`: Drops edit/call caps and allows Main-authored `Priority skip:` lines.
  - Owner-only protections (guard files, phone UI start, notify secrets, tier file) never loosen in any tier. A local `npm publish` is not one of them: only `strict` holds it.

  | Consequence | Example | Check and rule id | Can it be put back? |
  |---|---|---|---|
  | Read-only | `git log`, `cat a.ts` | secret paths only (`tool.notify-secret`) | nothing to put back |
  | Local edit | `echo x > a.ts` | judged after the call: `main.edit-window`, `sub.rule` | yes, the guard restores the file |
  | Shared change | a plan file, a guard file | `tool.shell-plan`, `tool.protected` before the call; plan-edit rules after it | yes, the guard restores the file |
  | External effect | `git push`, `gh pr merge`, `glab mr merge`, `npm publish`, `gh release create` | `main.push-merge`, before the call | no |
  | Unknown | `bun run build`, `git commit`, eval code | as a local edit; beside an external effect: `main.push-merge` | only the files the guard can see |

  In `strict`, and in `opinionated` once Main's edit window is full, an external effect mixed with anything but reads is refused before it runs, and no approval is spent. `cd x && git push 2>&1 | tail -5` counts as alone; `git commit -m x && git push` does not.

  Limits:
  - `opinionated` with room in the window, and `full`, allow a mixed call.
  - After such a call these are still judged too late to stop the push: write-lint for Main (`write_check.applies_to: all`), a file change no parser can see, and two parallel Main calls racing for the last window slot.
  - A push inside a script file, a Python argument list or `eval "…"` is not seen.

- **Planner mode (`autonomy.planner`, default `main`)**: Switched via chat `planner main|delegated` or `neurastream config set autonomy.planner delegated`.
  - `main`: Main researches code and writes plans.
  - `delegated`: A planner subagent (`Planner role for <plan path>` brief, `Planner: <agent>` header) owns the plan body and `## Code read by Main`; Main routes asks, dispatches implementers, verifies outcomes, and may only adjust `## Done check` and `verify:` commands.
  - Anchored by an owner-only `<config_dir>/guard-baseline` file; non-owner edits to the mode file or config key are automatically reverted.

- **Audit role**: a helper that reads a whole project and writes one report. Main fills `templates/audit-brief.md`; its `Audit role for <repo>/docs/reports/<name>.md` line makes the spawn an audit. There is no switch and no plan.
  - It may read, use todo, run the `review.shell_allow` commands, and write its report: the whole file with the write tool, the path spelled exactly as in the brief, also when its call budget is spent. Everything else is refused before the call.
  - The spawn is refused without a name, when the report exists already, and when `docs`, `docs/reports` or the report is a symlink. `--agent` is the only agent tried: a rate limit ends the audit instead of moving it to another agent.
  - Harnesses: omp, claude and agy, when both the before and the after hook run on every tool. codex is refused because its `apply_patch` file headers are not read, opencode because its hook overwrites the path the helper typed.
  - The lock stops our own helper's mistakes; it is not a sandbox against an attacker. Not covered: two writers racing, hard links, a repo folder swapped after the spawn, and exclusive creation that never follows a link.
  - Limits:
    - Named secret files are refused, but a recursive search from a parent folder can still read them, as for reviewers.
    - The hook check sees that the hook is wired, not that it runs.
    - Files under `~/.config` are unreadable, so Main puts the config facts it needs into the brief.
    - A CLI spawn ignores `Call budget:`.
    - Give a `--name`; without one the agent's own name stays bound to the audit.
    - A broken open plan or a `deny-path` blocker covering the report can refuse the write. The report then goes into the helper's final message.

## Revising remaining work

This is Main's judgement over existing write/claim/review gates, not a new command, parser or task store. At review boundaries, consider recorded Findings, new reuse/shared dependencies, scope growth and existing stall advice. Unknown evidence or one isolated failure is not a reason to rewrite.

| Writer | `planner main` | `planner delegated` |
|---|---|---|
| Bodies, Goals, unchecked phase mapping | Main | Separately named/staffed planner per absolute path |
| Planner header and planner's own Progress | Main | That path's planner |
| Status, WAITING, Waits on, coordinating/release Progress, queue operations | Main | Main |
| Verify/Done-check corrections | Main | Main |

Only the owner changes modes. Delegated Main must not create/rewrite bodies; planners cannot write peer paths or Main-only lines. Planner launches skip ordinary open-plan/claim acquisition, so Main must confirm ownership explicitly.

### Accept and hold

1. Propose a delta with evidence, affected unchecked phases, benefit, and a mapping of every original acceptance check to exactly one responsible remaining scope. Preserve completed phase text/ticks and all prior Progress.
2. Main records acceptance in coordinating Progress: a unique revision id absent from prior release records; fixed absolute participant paths, including children; before `reviewHash` values and source/worktree revisions; per-path writers for the current mode; the check mapping. This is not reviewer PASS or owner approval.
3. Confirm every participant's claim and staffing; unknown/foreign ownership or active affected workers prevents body mutation. Wait for those workers to stop. Re-read actual files/hashes and source/worktree revisions. A changed accepted baseline needs a new delta, not stale instructions.
4. Preserve genuine pre-existing owner holds; do not overwrite them. Otherwise Main holds every existing participant before any body edit, using this exact shape with a unique id and shell-quoted absolute local path:

   ```text
   WAITING on owner: ask Main to reconcile revision <id> if interrupted — blocked: implementation of the affected scope — why you: an interrupted cross-plan revision needs Main reconciliation, not new approval — still true if: `! grep -Fqx -- '  Replan released: <id>' '<this-plan-absolute-path>'`
   ```

The read-only proof is cwd-independent and contains no executable finding text. Exit 0 means the exact local marker is absent, including missing/unreadable files (fail closed); exit 1 means it exists. Timeout stays unknown. Exit status never removes a hold or authorizes dispatch. The existing Question card, summary, ownerHolds and rollover deliberately show this real reconciliation hold; it does not ask to enable approval or change modes. A hidden stale card still leaves readiness/spawn refusal in place.

### Apply the accepted delta

- **Split:** hold source → authorized writer creates the complete unindexed child without Main-only fields → Main adds child Status/hold → Main runs `neurastream queue add <fixed-absolute-child-path>` → authorized source writer removes only the mapped unchecked work. `queue add` appends at the bottom; a child the source `Waits on:` must rank above it, so add it with `--rank <source's rank>` (else `queue-check` fails). Give the child a distinct worktree/branch. Main mode uses Main for both bodies and no Planner-role spawn. Delegated mode uses separately named/staffed source and child planners, each bound to one path.
- **Combine:** hold both participants first. Use the later participating plan as survivor, retaining both acceptance obligations. Keep the redundant earlier source held until equivalent completion is verified or the owner genuinely cancels it. Keep distinct worktrees; do not discard unfinished work.
- **Retire:** require equivalent verified proof or existing owner cancellation. Without it, keep the original body/status held. Never fake cancellation or optimistically mark completion.
- **Lineage:** only the later child's/survivor's Goal names the earlier source stem. Parent Progress records absolute child paths. No reciprocal Goal links; keep lineage acyclic. `Waits on:` orders execution, not lineage.

Worked unchanged-scope case: one failure has an unknown cause. Record the finding, keep the body/check unchanged, and investigate within the phase. There is no accepted revision and no cross-plan hold to release.

Worked shared-dependency case: unchecked decoder work duplicated by two consumers becomes one child. Map the original malformed-input check to that child; retain both consumer integration checks in the source, with a Main-owned `Waits on:` child. Preserve the completed schema phase and prior Progress. Record paths, hashes, revisions and writers, then follow the split sequence above. Reconcile the two scopes and check mapping before release; neither old PASS nor approval transfers.

### Reconcile, release and resume

While all participants remain held, reconcile final nonoverlapping scopes, accepted revisions, fixed-path index entries, one-way lineage, claims, distinct worktrees/branches, dependency ordering/cycles and acceptance mappings. `queue-check` must be clean. Every participant body must be final before any release.

Release is one Main edit per plan: remove its own revision hold and append dated Main Progress with the exact separate line `  Replan released: <id>`, ending with `Findings:`. Do not edit the body in this operation. The marker certifies structural readiness only, not reviewer/owner approval. Preserve unrelated owner holds.

Interruption before reconciliation keeps affected indexed work held. Interruption between releases exposes only final disjoint work; unreleased work stays held. Resume from accepted Progress, compare actual files/index against it, and skip identical children. Queue-add's first add returns 0; a raw duplicate returns 1. Read the index and skip an already indexed fixed path; do not treat every exit 1 as success or edit the index directly. Before any further body edit, re-hold affected participants using a fresh revision id.

Normal reviewers also cannot spawn on WAITING plans. After structural release obtain fresh named reviews and, when enabled, owner approval through existing gates before implementers. Body edits stale previous hashes; Progress/holds do not. Never copy old PASS/approval onto changed work. Existing bounded recovery remains the sole reservation path: replanning does not reset attempts or budgets, introduce recovery hooks, or autonomously cancel work.

## Several Mains

Run multiple Mains on the same queue with distinct names (`[a-z0-9-]{1,24}`):

```sh
neurastream main --name a
neurastream main --name b
```

- Each Main holds its own kernel-released running lock, inbox cursor, rollover notes, and edit window under `<queue_state>/mains/<id>/`.
- Spawning, editing, ticking, closing, or pushing on a plan claims it under `<queue_state>/claims/`. Another Main's live claim refuses the action.
- Claims stay alive via a 1-minute heartbeat while the session runs and expire automatically after `queue.claim_ttl_min` (default 30 min) if a Main dies.
- CLI: `neurastream claim list`, `neurastream claim next`, `neurastream claim release <plan> [--force]` (`--force` is owner-only in a terminal).
- Owner inbox messages prefixed with `@<id> ` route only to that running Main; unprefixed messages go to all running Mains.

## Managed `AGENTS.md`, project rules, and skill pack

- **Main rules**: Under `neurastream main`, rules rendered from `templates/AGENTS.md` are injected into Main's system prompt each turn rather than modifying your personal `AGENTS.md`.
- **Project rules (`src/core/repo-rules.ts`)**: Subagents receive their plan repo's live `AGENTS.md` once on turn 1; Main receives a repo's `AGENTS.md` the first time a session touches that repo (and again only if the file changes), capped at `rules.max_bytes` (default 24,000).
- **Skill pack (`templates/skills/`)**: `neurastream adapter install omp` copies bundled skills (such as `architecture-drilldown`) to `~/.agents/skills/<name>/` only if missing, preserving local edits.
