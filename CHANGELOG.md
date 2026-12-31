# Changelog

## 0.3.91

### Fixed

- A plan whose merge request is already open no longer blocks helpers on lower plans because of an old list. The list of open merge requests had one time stamp for all projects, so refreshing one project made the old lists of the others look fresh. Now old lists are dropped, and the higher plans' projects are looked up before a helper is refused.

## 0.3.90

### Fixed

- `neurastream metrics report` now finishes on a large session folder (18 GB of history in about 3 minutes, under 2 GB of memory). It reads one session at a time instead of holding all of them in memory, and lists the folder once; the numbers stay the same.

## 0.3.89

### Fixed

- The count of Main's questions to the owner now takes only messages that stop on a question. Before, a note such as "Why is it red?" written between two commands counted too and raised a false alarm.
- A plain `ls` of a secret file is no longer reported as reading it, because it shows only the name. `ls` whose output feeds another command is still reported.

## 0.3.88

### Fixed

- The release check and the CI numbers now count a merge once, also when several local clones of the same project are watched. Before, each clone added one, so the cost per merge was wrong and a release could be reported as worse for no reason. Merges recorded before this version keep the old count.

## 0.3.87

### Fixed

- `queue-check` now matches a done claim about a sub-phase such as `P4-14` with that sub-phase's own verify command. Before, it read `P4-14` as `P4` and flagged proven work as an unbacked claim.

## 0.3.86

### Fixed

- With `score.require_on_close` on, `queue-close` now closes a plan in a subfolder such as `docs/plans/immediate/` once it has a score. Before, it refused it for ever.

## 0.3.85

### Added

- Audits: ask for an audit of a project and a helper reads it and writes one report to `docs/reports/`. It needs no plan and can change nothing else. Fill `templates/audit-brief.md` and spawn it with a name on omp, claude or agy; codex and opencode are refused because their hooks cannot hold the lock. Audits do not count in the agent ranking.
- Reviewers may search past sessions with `neurastream recall --since` and `--show`.

### Fixed

- A reviewer can no longer read a credential file through a link with a harmless name.

## 0.3.84

### Added

- OpenCode helpers: `harness: opencode` starts helpers in OpenCode panes with the same guards as the other harnesses. The guard runs inside OpenCode as a plugin (it has no hooks file); the helper gets its own isolated config, so the owner's agents, plugins and MCP servers never load. Helpers only: Main cannot run on OpenCode, and there is no session reader, so `agent-score` shows only the spawn row. The helper logs in with OpenCode itself; a profile carries no `args` and no `env`, and the model must be `provider/model`. `tests/opencode-probe.ts` proves the guard against the real OpenCode in a container; run it again after each OpenCode upgrade.

### Fixed

- Every hook harness (agy, claude, codex, opencode): a refusal after a tool call is now told to the helper. `hookPostToolRefusal` (`src/adapters/shared.ts`) returned its reason only when `!judged.allowed`, but `allowed` is a list, so the check never fired: the refused file was put back, but the helper saw the call as successful and carried on.
- A waiting `neurastream spawn` now closes the helper's pane only once the end of its turn holds for 2 seconds (`settledEnd`, `src/cli/spawn.ts`). herdr's OpenCode screen plugin reports `idle` as soon as the session appears, so the first end could be a false one and the pane was closed at the helper's first step.
- `brief-lint` on a plan file also applies the queue's own rules (allowed sections, `## Reuse`, blocker scripts). A plan could pass `brief-lint` and then be refused by `queue-check`, which cost a second planner run.

## 0.3.83

### Fixed

- `tmp-snapshot` no longer empties its copy after a crash or reboot. The first run of a new boot moves the last copy to `before-boot-<time>` next to it; the newest 3 are kept.

## 0.3.82

### Changed

- Quota routing keeps working hours after main-start: with `quota.routing_enabled`, each `neurastream watch` run saves every provider's quota left, and a share stays valid for `watch.interval_min` + 15 minutes instead of 5. Without the watch, main-start says when the shares go unknown.
- `tier strict` holds every push, merge, package publish and `release create`, by Main and by helpers, also behind options, `xargs`, `timeout` or a loop. One approval pays for one of them, run in its own call.
- In `tier strict`, or once Main's edit window is full, a push mixed with other work (`git commit … && git push`) is refused before it runs. It used to be pushed first and refused after.
- `no-push` also sees a push behind a shell keyword (`do git push`).

### Fixed

- Two calls racing for one approval can no longer both win it; a call refused for another reason no longer spends it; a rule tuned to `tell` no longer skips the landing check.
- M4 (owner corrections, questions) counts each message on the day it was written. A long session used to add all its old messages to the last day, and a handoff note longer than 20,000 characters counted as an owner correction; both raised false daily incidents.

### Added

- `neurastream spawn compare start|judge|verdict`: two models do the same task with equal terms, a reviewer who does not know the models picks one patch, and `queue-close` lets only the selected arm close as complete. `agent-score pairs` prints the results per model pair; other scores count an arm only after it was selected.
- `queue.shares`: give repositories relative weights and `queue-check` prints each one's share of the last day's helper calls and the next ready plan by share. Advice only, off by default.
- `neurastream rules replay`: preview a guard level over recorded firings, or trace rule lists (`--actions FILE`) over the tool calls of named runs, with coverage and unknowns. Read-only.

## 0.3.81

### Added

- Model capabilities: `neurastream spawn --category <plan|implement|fix|test|review|research|ops|other>` records the task type on the run; the agent-score board can filter by it, with denominators, first-pass success and eventual acceptance (#170).

### Changed

- Main's queue summary is sent only on owner messages, and only as one line ("Queue unchanged since the last summary.") when nothing changed since the last one; helper-done notices and stop nudges carry no summary. It used to repeat on every machine turn (~37% of Main's context) (#171).

## 0.3.80

### Added

- Guard decisions: tuned outcomes are traced for tool, spawn and change guards, every refusal maps to one level and cause, and `rules explain` shows why (#159).
- Routine compliance: `main-start` discharges the session-start machine and WIP checks, and a spawn reads the open incidents once (#160).
- Quota economics: provider snapshots can carry capacity observations; nominal usage, recorded charges and fixed fees are kept apart; an advisory names the tightest quota window (#161).
- Watch attention budget: routine alerts are grouped into shared-budget posts and a daily digest, while urgent incidents and owner decisions still post at once (#163).
- Watch worker intervention: one recommendation per stalled run, and an offer of the next eligible worker on reassignment (#164).
- Results execution timeline: each chain shows assignment, review, integration, incidents and later fixes, deduplicated, charged once and redacted (#165).
- Spawn bounded recovery: a stuck helper is retried through the guarded path at most a bounded number of times, without duplicate workers or refreshed budgets (#166).

### Fixed

- A block loop already reported by a resolved incident no longer re-opens under a new id on every watch pass (#168).
- `queue-close` runs the done check against the real `origin/main` sha, not the repo's stale local `main` (#168).

## 0.3.79

### Fixed

- `codex` helpers: a guard refusal before a tool call now blocks the call. The PreToolUse hook answered `{"decision":"deny"}`, which Codex CLI rejects as invalid hook output ("hook returned invalid pre-tool-use JSON output"; its wire decisions are `approve` and `block`). It now answers `{"decision":"block"}`.

## 0.3.78

### Fixed

- A `codex` helper whose profile passes `--add-dir` (e.g. `astra-planner`, `astra-reviewer`) now starts. Recent codex CLIs ignore `--add-dir` under the default read-only sandbox and exit, so `spawn` timed out ("timed out waiting for agent startup"). `spawn` now adds `-s workspace-write` when `--add-dir` is present and the profile sets no sandbox flag.

## 0.3.77

### Fixed

- `agent-score accept <name>` no longer refuses a spawn that failed over (`spawn: X hit rate limit; failing over to Y`). The rate-limited first attempt kept its own `oc-runs.jsonl` row under the same name, so two attempts matched and the accept was refused as ambiguous ("no run named …") unless `--start` picked one. `spawn` now marks that attempt's row `failedOver: true`, and scoring never credits it.

## 0.3.76

### Fixed

- An omp `edit` call that names its file only inside the patch text (`[PATH#TAG]` hashline header or `@@:open PATH`, no `path` field) is now judged as that call's own write. Before, the change was treated as a concurrent writer's, so plan rules were skipped and a reviewer's `PLAN REVIEW: PASS` was never recorded at edit time; the end-of-run check then turned it into a FAIL ("PASS reached … with no edit hook").

## 0.3.75

### Fixed

- A reviewer's multi-line `PLAN REVIEW: PASS` entry written through a hashline edit (every body line starts with `+`) now counts as the reviewer's own entry. Before, the guard could not find the entry in the edit's text, so the verdict was not recorded at edit time and the end-of-run check turned the PASS into a FAIL ("PASS reached … with no edit hook"). The same change lets the Findings-line and restore checks see such entries.

## 0.3.74

### Fixed

- A `Waits on:` line with a note after the plan path (`Waits on: /x.md (owner said ...)`) now names that plan. Before, the note was read as part of the path, so the wait was ignored: queue order, the spawn priority gate and `queue-check` treated the plan as idle.

## 0.3.73

### Fixed

- `labels update` no longer grows to 14 GB and gets OOM-killed on a large session history: it bounds transcript-prefix serialization instead of encoding discarded message tails, and skips building unused Main runs. Named helpers are still discovered anywhere in dated transcripts, including escaped markers.
- The episode builder reads only its window; transcript scans reuse one fixed buffer; spawn briefs are byte-prefiltered; episode labelling matches run evidence once per event and runs `git log` once per repo.
- `labels update` and `main-start` share one read pass over the session history instead of reading it several times. A real 11 GB history now labels in about 40 s under a 3 GB cap.

## 0.3.72

### Fixed

- A `--no-wait` spawn records its pane as soon as the pane exists, and removes it when the helper is confirmed never to have picked up; no helper pane outlives the sweep.
- Guards judge a call on its own targeted changes; concurrent writers to the same file are rebased instead of refused.

## 0.3.71

### Fixed

- Planner spawns whose brief creates the plan file are no longer refused for a missing plan.
- Quoted `grep`/`rg` patterns in verify commands (e.g. `'^\+.*'`) are no longer read as touched paths.
- Every `spawnSync` child (queue-close, reuse, pages, heavy-run, team client, watch, workspace setup) runs with the current environment instead of the process's startup environment.
- `queue-close` archives with a commit when the repo path is reached through a symlink (macOS `/var` → `/private/var`); it no longer falls back to a plain rename.
- Plan reviewers may run `rg`; its executing options (`--pre`, `--hostname-bin`) stay denied.

## 0.3.70

### Fixed

- `queue-close` done checks that run in a temporary clone of the base (plan worktree gone or no longer on the plan's branch) now borrow the repo's `node_modules` for the run, so checks such as `bun run typecheck` find their tools instead of failing with exit 127. Only the link is removed afterwards; the repo's dependencies stay intact. The regression test makes this case fail without the change.

## 0.3.69

### Added

- Concurrent implementer spawns warn about shared write paths or fresh mapped interface dependencies in the same repository. Warnings show both plans and a suggested order; they do not refuse the launch or replace pending-work proof. Named CLI launches show warnings on stderr, including JSON mode.
- Queue readiness: dependency snapshots with cycle diagnostics, readiness metrics in the queue summary and owner UI, and implementation spawns refused while a plan's prerequisites are still open.
- Outcome costs: Results chains and cost attribution keyed by repo and plan stem, retries kept as distinct attempts, absent prices shown as absent instead of zero, close dates separated from retained history, and one incomplete-reason list shared by the CLI and the Results tab.

### Fixed

- `heavy-run` (including `queue-close` done checks) now yields to active local GitLab Runner Docker build jobs on the default-local Docker daemon (ignoring caller `DOCKER_HOST`/`DOCKER_CONTEXT` overrides for the probe), printing the blocking job ID/URL while waiting and failing closed (`exit 1`) on probe or endpoint errors. `templates/machine-guard.sh` distinguishes CI-only and unknown probe statuses from local lock holders.

## 0.3.68

### Fixed

- `plan-guard` stamps the `Planner:` header on a delegated planner's edit instead of throwing the edit away.
- `brief-lint` `repo_rules` triggers match bounded task words on the title line or in `## Goal` (excluding `- map:` lines), while `require` matches anywhere in the brief or plan.
- `plan-guard` preserves concurrent `Progress` entries and their authorship when another writer edits a plan between snapshot and judge, so a refused edit never deletes a reviewer's verdict or causes a false double-verdict failure.
- `spawn-panes` runs `reviewSpawnEnd` and traces `wrote no verdict` (with plan path and blocked rule) on the staffed plan when a review spawn's pane vanishes.
- `plan-guard` skips the whole-input protected-path scan for prose, write, and eval tools, judging only their real write targets.
- `provider-state` records key-spent 403 errors from task errors and turn-end replies as spent, and `agent-ledger --provider` blocks slots while a provider is spent.
- `checkSpawn` refuses review spawns when the resolved harness (or `fallback_harness`) lacks a `PostToolUse` hook, and `neurastream doctor` reports review-hook gaps as warnings.
- `trimProgress` keeps the recorded verdict entry and the newest dated `Main` entry visible while a plan is open.
- `autoClose` backs off between attempts per plan so a failing close does not re-spawn on every trigger.
- `heavy-run` exits `124` and logs `END … timeout` on a timeout instead of returning exit `1`.
- `reuse-map` quote parsing accepts exact citations of source lines containing double quotes or `checked:`.
- `neurastream doctor` prints a notice for profile-less spawnable agent names, `docs/config.md` documents `spawn.profiles`, and `docs/operations.md` documents the `glab` `credential.helper` reset order.
- `plan-guard` carries verified foreign planner edits into pending Main snapshots, and the `omp` adapter preserves the original tool result alongside post-tool refusals.
- `spawnVerdict` refusal advice lints the actual brief (and per-task text) instead of named plan files.
- `neurastream spawn` waits out `herdr`'s 5000 ms `agent_prompt_stalled` window via pick-up confirmation and `wait` instead of failing and closing a healthy pane.

## 0.3.67

### Fixed

- After a rollover, the relaunched Main gets its rules through `--append-system-prompt` at the harness spawn (merged with the owner's own append prompt), so the handoff is no longer left unsent in the chat box.
- An idle Main with open plans and no live helper, job or pending message is woken from the `queue.auto_close_min` tick, at most `guards.idle_stops` times until real Main activity; never after the stop valve opened (`Decision.valveOpened`).

## 0.3.66

### Fixed

- `queue-close` now runs non-cached, non-cancelled done checks through `heavy-run` so concurrent closes serialize instead of colliding on shared test roots. `heavyRun` also enforces a canonical-path `NEURASTREAM_HEAVY_LOCK` re-entrancy guard so nested `heavy-run` ↔ `queue-close` invocations do not self-deadlock while different lock paths still serialize.

## 0.3.65

### Fixed

- `neurastream queue add` no longer deletes the plan it indexes. The post-call guard judged files the call had only brought into scope (a newly indexed plan) as new files, so in delegated planner mode it removed a plan a planner had just written.

## 0.3.64

### Fixed

- Review spawns refuse reads that match built-in secret globs or `traces.actions.secret_globs`, including shell filenames with spaces or after `--`. Relative globs match from both the event and tool working directories.
- Review shell commands refuse input redirects as well as output redirects. Raw ANSI-C (`$'…'`) and locale-translated (`$"…"`) quoting is refused, including in literal text and comments; ordinary quoted `<` text remains allowed.
- Main can run `agent-score … --plan <plan>` again. plan-guard refused it as a shell plan write, and `queue-close` needs that score first, so no finished plan could close.

## 0.3.63

### Changed

- Removed dead code and duplicate helpers for agent lists, traces, file writes, object checks, HTML escaping and environment lookups.
- Removed the unread `queue.background_max_lines`, `queue.priority_id`, `queue.cancel_min_words`, `queue.repo_index` and `queue.cancelled_rel` settings. Existing configs still load and show a removal notice.

### Fixed

- Metrics now count BLOCK lines that carry a Main id.
- Guard logs create a missing parent directory instead of dropping the first line.
- Private team settings stay private from temporary file creation through replacement.

## 0.3.62

### Fixed

- In `planner delegated` mode Main can tick a phase it verified (`- [ ]` → `- [x]`). plan-guard counted the tick as planner text and restored the plan, so no one could mark a phase done.

## 0.3.61

### Fixed

- Main can run `neurastream queue add <plan>` and `neurastream queue move <plan> <N>`. plan-guard's `tool.shell-plan` rule refused them because the command names a plan file, while `tool.protected` points Main at exactly these commands to change the index. Subagents stay refused.

## 0.3.60

### Changed

- The built-in secret globs are wider (`BUILTIN_SECRET_GLOBS` in `src/core/trace-actions.ts`). A read of `.pem`, `.key`, `.p12`, `.pfx`, `.kdbx`, `id_rsa*`, `credentials*`, `secrets.*`, `*.secret`, `.git-credentials`, `.pgpass`, `.npmrc`, `.netrc` or `.docker/config.json`, or of anything under `.ssh/`, `.aws/`, `.gnupg/`, `secrets/` or `.secrets/`, now flags high in traces.
- `traces.actions.secret_globs` only adds globs; it cannot remove a built-in.
- The change snapshot store never copies a file matching a secret glob, built-in or from `traces.actions.secret_globs`; `~` in a glob follows `paths.home`.

### Fixed

- `init` lists only regular files as installed bins, so a directory named like a bin (a checkout named `neurastream`) is no longer put in `guards.protected`.
- A project file reached through a symlink, or named by its link spelling, counts toward Main's edit window and is judged as a project path.

## 0.3.59

### Fixed

- A reviewer can save its verdict again when its edit tool names the file as `@@:open <plan path>` (omp's patch edit mode). Before, plan-guard saw no target file and refused it with `tool.review-lock` ("may edit only its plan"), even though the path was the plan's own.

## 0.3.58

### Fixed

- `neurastream spawn` can reuse a planner or reviewer name once its pane is gone. Example: respawning `i18nplan1` after its run ended no longer says `"i18nplan1" is a live planner … pick another name`; a name a running pane holds is still refused.

## 0.3.57

### Fixed

- Main can spawn helpers again from the shell: `neurastream spawn --plan <plan.md>` no longer trips `tool.shell-plan` (0.3.56 refused it; the spawn checks still gate it). Helpers stay refused.

## 0.3.56

### Fixed

- A helper is bound to the one plan staffing.json records for its exact spawn name; one name can no longer hold two roles. Example: a reviewer whose brief also says `Planner role for` keeps its PASS instead of having it restored (gap 5).
- A helper may write its own plan's `## Progress` whatever its role, Main may correct a `verify:` command in delegated mode, and the reuse-cite check runs only when `## Reuse` itself changed. Example: a planner fixing P4 text is no longer refused because a landed phase moved a Reuse cite (gaps 7, 8).
- The live blockers are the TypeScript ones; `neurastream init` replaces the old Python copies. Example: a read of another plan's denied path (`ln -sfn …/node_modules /tmp/x`) is no longer refused by a stale blocker (gap 2).
- Plan files can no longer be changed by shell commands (`sd`, `sed -i`, redirects) by Main or helpers; only the edit tool, which plan-guard checks. Example: `sd -s old new plan.md` is refused with rule `tool.shell-plan` (gap 1).
- A `## Progress` stamp later than the clock is refused. Example: an entry stamped 01:52 written at 01:41 is restored (gap 4).
- `neurastream reuse map` with no plan prints its usage line, and a worktree of a mapped repo counts as mapped. Example: `neurastream reuse map` in `$HOME` no longer says "<HOME> is not mapped" (gap 3).
- A helper pane that closes or vanishes without writing Progress gets one line in its plan saying how it ended. Example: `neurastream: helper fep12c (pane w5:pJJ) gone with no Progress entry since 2026-12-11 13:55. Findings: none` (gap 6).

## 0.3.55

### Fixed

- The managed AGENTS.md block no longer tells Main that every plan needs a page and the owner's approval. Plan order is now plan → reviewer PASS → implementer; the page and Approve step apply only when the banner shows `approval: on`. Example: with `approval: off`, Main no longer asks the owner to approve a plan page.

## 0.3.54

### Fixed

- The team server's 413 "body too large" reply now says `connection: close`. It refuses an oversized body without reading it, so a client that reused the same connection sent its next request after those unread bytes and got 431. Example: the macOS CI run of tests/team-server.test.ts got 431 instead of 200 for the 256 KB plan right after the 1 MB refusal.

## 0.3.53

### Fixed

- The omp stop guard now counts working herdr helpers (spawned with `neurastream spawn`, named in staffing.json) as live subagents. Before, Main got "no subagent is running to wake you" while a helper worked, and was woken again and again (I-20261211-1). Example: `fep5` working in pane w5:pFC no longer triggers the nudge.

## 0.3.52

### Fixed

- `queue-check` now finds a `## Reuse` citation under the plan's `Worktree:` path as well as under its repo. Before, a plan kept in a bare repo (no files on disk) always got "reuse citation does not exist" for files that exist in its worktree. Example: a GateForge plan citing `packages/witness/src/witness/api-settlement.ts`.

## 0.3.51

### Fixed

- A plan in a repo flagged `core.bare` (its files checked out next to a bare-style `.git`) can now cite files from the repo's worktrees in `## Reuse`. Before, `git rev-parse --show-toplevel` failed there, so no worktree counted as a citation root and the plan guard refused every `checked:` line with "outside … or not committed". Example: a planner in a worktree of such a repo could not cite the file it had just read.

## 0.3.50

### Fixed

- A helper whose working directory is reached through a symlink now gets its plan's blockers. Before, its resolved cwd (macOS: `/private/tmp/...`) did not match the plan's repo path as written (`/tmp/...`), so no plan covered the path and a `no-push` plan let `git push` through. Example: macOS CI's herdr-spawn-e2e flow 2 was red on main for this reason.

## 0.3.49

### Fixed

- A helper that ended its turn while its own background work still runs (agy `· N task(s)`, claude `N shell` in the footer) no longer wakes Main as done, is no longer closed by the done-pane sweep, and is handed to the sweep instead of closed after a waited spawn. Example: `gfrel0271` running `npm test` as a task stays `working` until the task ends.
- `neurastream spawn --agent <name>` refuses (exit 2) when `spawn.profiles` has no `<name>` instead of running the harness default model. Example: `--agent haiku-planner` with no profile ran Opus 5.5 (I-20261210-7).
- A plan review spawned `--no-wait` on a harness with no plan-edit hook (agy) now records its verdict: the done-pane sweep records it when the reviewer's turn ends. Example: nswakerev's 09:45 PASS was lost and the review had to rerun waited (I-20261210-8).

## 0.3.48

### Added

- `score.hidden_models` (default `[]`): `agent-score board` leaves off every row whose model contains one of these words, case-insensitive. Example: `hidden_models: ["fable"]` drops `anthropic/claude-fable-5-2` from both tables; the history and the spawn gate stay as they were.

## 0.3.47

### Fixed

- Rollover no longer says it failed and pushes the handoff into the old session. When omp has not exited `rollover.exit_grace_s` after a relaunch request, the adapter now calls `shutdown()` again every `exit_grace_s` and keeps `relaunch.json`, so the launcher opens the new session with the handoff whenever omp exits. The in-process fallback (0.1.28) is removed: omp gives `newSession`/`waitForIdle` only to command handlers, so from an event hook it opened nothing and the old session got the handoff; it also deleted `relaunch.json`, so the later real exit reopened the same session without a handoff.

## 0.3.46

### Fixed

- `agent-score board` shows Net pts rounded to one decimal. Example: `5.9`, not `5.900000000000077`.

## 0.3.45

### Added

- Planners are now scored. When `queue-close` closes a plan, each planner it names gets one score record, worked out from what is already recorded: the phases' difficulty, cut for reworked phases and for plan-blamed flips, times a review factor (1.0 when the first plan review passed, lower after each FAIL). Example: a 3-phase plan (difficulty 2+3+2) that passed review first time scores 7; after 2 FAILs it scores 4.2.
- `agent-score board` shows planners in their own `## Planners` table; the Workers table no longer counts planner runs. `agent-score gate` handles planners too.
- `agent-score backfill-planners [--dry-run] [--since <YYYY-MM-DD|Nd>]` scores older archived plans the same way; running it twice adds nothing the second time.

## 0.3.44

### Changed

- Auto-rollover: when Main wrote its handoff note while its own jobs were still running and those jobs have since finished, Main now gets exactly one hidden extra turn to update the note (or reply "note unchanged") before the session restarts. Example: a test run finishes after the note said "tests running"; the new session now starts from a note that has the result. The owner typing during that turn still restarts at once, as before.

## 0.3.43

### Removed

- `spawn --keep-pane` and the sweep's keep entries: a finished helper pane always closes itself, with no opt-out (INCIDENT I-20261209-6). Passing `--keep-pane` now fails as `unknown argument: --keep-pane`. A blocked helper's pane and a timed-out wait's pane still stay open as before.

## 0.3.42

### Fixed

- A paused helper whose last activity is older than `spawn.cache_window_min` (default 5, per-provider overrides in `spawn.cache_window_by_provider`) is no longer resumable at a cold prompt cache: Main's `agent://<id>` writes, shell sends into the helper's recorded pane (`spawn.pane_send_commands`), and session-resume launches (`spawn.resume_commands`, refused at any idle) are each refused with the fresh-spawn path (`neurastream spawn --agent <profile> --brief-file <handoff.md>`, I-20261208-7). The `agent://` write was invisible to every rule before (write targets drop `://` paths). Fresh spawns, Main's own pane, and targets with no measurable anchor stay allowed; a fresh pane send re-stamps the recorded pane, so chained contacts stay allowed.

## 0.3.41

### Fixed

- A review verdict line with a date but no time (`- 2026-12-08 Rev: PLAN REVIEW: PASS`) is now refused and restored by plan-guard. Before, it was neither refused nor recorded, so a reviewer's PASS was silently lost.

## 0.3.40

### Fixed

- Every `neurastream spawn` helper now gets a run row in `oc-runs.jsonl`, ended when the spawn returns or when the sweep closes or drops its pane (kept panes too). So `agent-score accept|diagnose|penalty <name>` works for gemini/agy helpers, which before failed with `no run`.

## 0.3.39

### Changed

- `queue.auto_close_min` defaults to 2 (was 15). Main's tick (queue auto-close, done-helper wake, pane sweep) now runs every 2 minutes, so a finished helper wakes Main within about 2 minutes instead of 15. Still a setting: set `queue.auto_close_min` in `~/.config/neurastream/config.yml`.

## 0.3.38

### Fixed

- `neurastream spawn sweep` (and Main's tick) closes a helper's pane only after it has read `done`/`idle` for 10 minutes. An agy helper reads `done` between its own turns, so one reading closed it mid-task.

## 0.3.37

### Added

- Main's tick now wakes Main once when a recorded helper pane gets stuck on a question, ends its turn, or disappears. The message names the helper and says `neurastream spawn read <name>`.

### Fixed

- A helper stuck on a question no longer counts as a live subagent, so it no longer keeps Main's stop open.
- `neurastream spawn` without `--no-wait` no longer closes a still-working helper's pane when its wait times out.

## 0.3.36

### Added

- `neurastream spawn sweep`: closes finished helper tabs/panes that `--no-wait` spawns opened. Main's tick runs it on its own, so finished helpers no longer pile up.

### Changed

- A `--no-wait` helper's tab or pane now closes by itself when the helper finishes; `--keep-pane` keeps it open.
- A `--no-wait` brief that was pasted but not submitted now gets one Enter, so the helper starts instead of sitting idle.

## 0.3.35

### Fixed

- A helper spawned with `neurastream spawn --name X` now shows as X in `agent-ledger` and scores on `agent-score` (its cost and hours count for its model), instead of hiding as an unnamed `MAIN hh-mm-ss` run.

## 0.3.34

### Added

- `spawn.direction: tab` (also per profile): the herdr runner opens each helper in its own new tab, labelled with the helper's name, instead of splitting Main's pane.

## 0.3.33

### Added

- `score.require_on_close` (default `false`): when `true`, `queue-close` refuses a complete plan until `agent-score` holds a record (accept, validate, diagnose or penalty) naming that plan. Cancelled plans close without one.

## 0.3.32

### Fixed

- `neurastream-wip-snapshot.timer` runs on `OnCalendar=hourly` (with `Persistent=true`) instead of `OnBootSec`/`OnUnitActiveSec`. The monotonic interval does not advance during suspend, so after a laptop lid-close the next snapshot came up to an hour late and the watcher opened a stale-heartbeat incident; the calendar timer catches the missed run on wake.

## 0.3.31

### Fixed

- systemd user units (`templates/systemd/*.service`) pin `Environment=PATH=%h/.bun/bin:%h/.local/bin:/usr/local/bin:/usr/bin:/bin`. A timer catch-up run right after boot started before the login session imported its PATH, so `#!/usr/bin/env bun` failed with exit 127 (wip-backup missed a night, watch opened a stale-heartbeat incident).

## 0.3.30

### Added

- Owner-prompt Tools-and-limits card gains a `Spawn:` line (`src/core/guards/stop.ts`): inside a managed runner session (`HERDR_ENV=1`, passed in by the `omp`, `agy`, `claude`/`codex` and session-start adapters) it names `neurastream spawn` and the allowed agents whose spawn profile runner is `native` (the only ones the task tool still takes); outside one it says to use the task tool. Routing is read live from `spawn.default_runner` / `spawn.profiles.*.runner`.

## 0.3.29

### Fixed

- Injected `autonomy:` line (`src/core/guards/stop.ts`) and `main.edit-window` deny message (`src/core/guards/tool.ts`) now explicitly state that the edit window resets on the timer **or on an owner chat message**.

## 0.3.28

### Added

- Unconditionally block nested subagent spawning across core guards (`src/core/guards/tool.ts`), `neurastream spawn` CLI (`NEURASTREAM_ROLE=sub`), and all four harness adapters (`omp`, `agy`, `claude`, `codex`).
- Provider-quota pane-tail auto-wake in `startPaneLimitWake` (`src/adapters/shared.ts`) for `agy`, `claude`, and `codex` Main panes under `herdr`, plus `"quota reached"` default rate-limit pattern.
- Native harness chat commands (`unlock`, `unlock N`, `lock`, `tier`, `planner`, `go_phrase`, `approve`) wired via `applyHookChatCommand` in `handleStandardHook("user-prompt")` and `handleAgyHook("user-prompt" | "pre-invocation")`.

### Fixed

- `neurastream spawn` now calls `reviewSpawnEnd(agentId, cfg)` on successful completion so non-`omp` reviewers (`agy`, `claude`, `codex`) record `PLAN REVIEW: PASS` / `NEEDS WORK` verdicts in `plan-reviews.json`, and records the explicit task name in `staffing.json`.
- `openQueue` now excludes plans whose `Waits on:` target is still open (including `WAITING on owner`), preventing Stop-hook and limit-wake loops on dependent plans.
- `AGY_TOOL_MAP` now maps Antigravity CLI 1.5.20 tool names (`read_file`, `edit_file`, `write_file`), and `liveHerdrSubagents` treats staffed panes holding a live heavy-run lock as active.

## 0.3.27

### Added

- Cross-harness `herdr` subagent runner (`neurastream spawn`), native harness adapters (`agy`, `claude`, `codex`) with `SessionStart` / `PreInvocation` / `UserPromptSubmit` / `PreToolUse` / `Stop` hook bridge, `neurastream main --harness`, and `spawn.fallback_harness` + `spawn.profiles.*` config CLI.
- Cross-harness provider routing, multi-format rate-limit reset parser (GLM Beijing time, ISO-8601, relative durations, human 12h/24h local/zoned times), and automatic same-role failover in `neurastream spawn`.
- Non-interactive subagent permission flags (`--dangerously-skip-permissions` for `agy`/`claude`, `-a never --dangerously-bypass-hook-trust` for `codex`) and `work_roots`-scoped workspace pre-trusting (`~/.claude.json` and `~/.gemini/antigravity-cli/settings.json`).
- Cross-harness limit-wake timer (`startPaneLimitWake`) and structured `StopEvent.liveAgents` intersected with `staffing.json` so native-harness Stop hooks recognize live spawned `herdr` helpers.

### Fixed

- `agy` user-prompt hook now wires Antigravity's real `PreInvocation` event (cleaning up unsupported `UserPromptSubmit`), extracts `lastUserInput`, and deduplicates mid-turn continuations by `USER_INPUT` `step_index` so `mainCalls` resets and chat commands (`unlock`, `lock`, `tier`) work in `agy` just like `omp`, `claude`, and `codex`.

## 0.3.26

### Fixed

- `queue-check`'s "unbacked done claim" no longer reads "Done-check", "Done line" or "Done command" as a done word; like "Done check" they name the plan section.
- Rollover handoffs now carry a fixed line above Main's note: where the note contradicts the system prompt or the live banner, the system prompt wins.

## 0.3.25

### Fixed

- Tools-and-limits card: the calls line also names the planner mode and the approval gate (`approval: off`, or the stamp from which plans need a page + approve), so Main stops asking for approvals that are off.

## 0.3.24

### Fixed

- MR sweep: checkouts of one forge project (same origin, ssh or https) list its MRs once, and an open plan in any of them tracks the MR; before, every other checkout reported it UNTRACKED and failed `queue-check`.

## 0.3.23

### Added

- Tools-and-limits card on owner prompts: a three-line card with the per-turn call cap and the open plans' `deny-command` blockers, shown beside the queue summary; see `docs/guards.md`.
- Limit wake: a Main that stopped on a spent call cap or edit window with open plans gets one `main-guard:` continuation at the latest reset; an owner prompt cancels it and a restart drops it; see `docs/guards.md`.

## 0.3.22

### Added

- Opt-in reuse map (`neurastream reuse on|off|status|map`): a per-repo graphify map that the plan write gate reads, so a plan's `## Reuse` section must cite matching existing code or a none-to-reuse search (at least 3 terms) before the plan is written. Off by default; see `docs/guards.md`.

## 0.3.20
### Fixed
- Team client outage memoization (`downUntil` in `src/core/team-client.ts`) is now keyed by `team.name + team.server` instead of `team.name` alone, so an unreachable server URL does not poison a different server URL for the same team name for 60 seconds.
### Changed
- Rewrote `README.md` as a concise landing page with a 5-minute quickstart and moved detailed reference specs into `docs/guards.md`, `docs/workspace.md`, `docs/operations.md`, and `docs/traces-and-metrics.md`.

## 0.3.19
### Changed
- Queue helpers now take explicit `QueuePaths` (`cfg.paths`) instead of mutating `process.env.QUEUE_*` via `applyQueueEnv()` and reassigning module-level globals (`INDEX`, `BLOCKERS_DIR`, `STATE_DIR`, `UNLOCK`, `PROTECTED`, `SUBAGENTS_MD`, `GLOBAL_CANCELLED`, `CANCEL_PENDING`). Deleted `src/core/queue/env.ts`; config hot-reloads in the omp adapter now pick up path changes immediately, and tests/child processes no longer leak `QUEUE_*` env mutations.

## 0.3.18
### Fixed
- A reviewer's `PLAN REVIEW:` / `CODE REVIEW:` line with a `~` before the time or a note after its name (`- 2026-11-17 ~17:55 Rev (re-verify, read-only): PLAN REVIEW: PASS`) was neither recorded nor restored, so the spawn gate kept saying "no current reviewer PASS". Such lines now record; the name still comes from the spawn.
- Test: the corrupt-levels `rules` test pins `MAIN_GUARD_LOG`/`QUEUE_STATE`, so env left by other test files no longer fails it on macOS CI.

## 0.3.17
### Fixed
- In `planner delegated` mode Main can now add or delete a `Waits on:` / `Status:` / `WAITING on owner:` line (and Done check lines): `plannerBody` blanked those lines instead of dropping them, so a line-count change looked like a planner edit and was refused.

## 0.3.16
### Fixed
- A chat `unlock` now wakes Main with a message (`Owner unlocked the guards in chat for N min (until HH:MM)…`), idle or mid-turn, like the phone-page unlock. The 0.3.13 tool-result note is removed: it never reached an idle Main.

## 0.3.15
### Changed
- The `autonomy:` note shrinks to one short sentence (Main may edit Status/WAITING/Waits on/False positive lines; test before saying "cannot") to save prompt tokens.

## 0.3.14
### Changed
- The per-message `autonomy:` line says which plan lines Main may edit and "Test before saying cannot".

## 0.3.13
### Fixed
- An unlock typed while Main's turn is running now reaches Main: the next tool result carries `guards: UNLOCKED until HH:MM` once. Before, the line only showed in the prompt of the next owner message.

## 0.3.12
### Added
- Main's prompt now carries `guards: UNLOCKED until HH:MM` while the owner's unlock is open. A chat `unlock` is swallowed by the input handler, so Main never saw it and had to be told in the next message.

## 0.3.11
### Changed
- Rule tuning undo is per change: a WORSE verdict on a rule-level change restores only that change's own rule (to its previous level, held for `window_days`), and only when the rule still sits at the level that change set. Before, it restored every rule of the most recent step. 0.3.10 never reached npm either (two more tests leaked `QUEUE_*` env; `guard-tuning-read` and `guard-tuning-step` now restore it); 0.3.11 carries the 0.3.9 content below.

## 0.3.10
### Fixed
- 0.3.9 never reached npm: the publish run failed on a test that leaked `QUEUE_*` env into the next test file (`tests/guard-rule-ids.test.ts` now restores it). 0.3.10 carries the whole 0.3.9 content below.

## 0.3.9
### Added
- Rule tuning (plan 20261110_1746): `rule-levels.json` in the queue state dir holds `block | tell | off` per rule. A detector or watcher kind at `tell` logs one line and opens no incident; `off` logs a tally line and drops the finding. `tuning:` (on by default, `guards` off) and `scoreKinds` count fires and useful share. A daily step in the watch run moves one useless rule one level down per UTC day (`block` → `tell` → `off`, one notify line), and a WORSE verdict on that change in the next window undoes the most recent step and holds it (`held_until`). The tuner scores itself (rule id `tuner`) and doubles its bar when over half its steps are undone. `neurastream rules` prints every rule's level.
- Guard ids: every guard refusal carries a stable dotted id. With `tuning.guards: true` the same daily step tunes guards (`tell` turns a refusal into an allow with the text, `off` drops it); guard blocks that were later bypassed count as useless. Realtime incidents carry the rule id.
- The quality number `m9` (adjusted merges per dollar) in the metrics report.

## 0.3.8
### Fixed
- Topic index: a topic's date is the date of its first entry (read from the entry id), not the day the index line was written. Before, `recall` showed every backfilled topic as the backfill day and `--since` filtered topics wrongly.

## 0.3.7
### Fixed
- Topic index: a run with nothing newer than the open segment makes no model call.

## 0.3.6
### Fixed
- Topic index: the model now sees entry numbers (`[1]`, `[2]`, ...) and the run maps them back to entry ids, because it copied the long ids wrongly. A window is 60 entries and the answer cap 8000 tokens (a 120-entry window ran into the 4000 cap). A segment under 3 entries folds into the next one, and a decision or question whose id points outside its segment (or a question not on an owner entry) is dropped instead of skipping the whole window. A reply that stops for another reason than `stop` names it in the failure line (`finish-reason:length`).
- New `recall.topics_effort` (default `xhigh`, `""` = none): sent as `reasoning_effort` with each topics call, so the model thinks before it segments. Without it about half the windows were skipped for rule violations; with it none of the first five were. The answer cap is 16000 tokens because thinking counts against it.
- The auto-close spawn closes its log fd after the child starts, and the topics lock file is chmodded 0600 (it was created 0644).

## 0.3.5
### Added
- Topic index (off by default; `recall.topics_model`): `neurastream recall topics` and a background run after every `recall.topics_every` Main entries group the owner log into topic segments; `recall <words>` shows matching topics and `recall --show a..b` shows an id range.

## 0.3.4
### Added
- `neurastream recall <words>` finds something the owner said, or Main answered, in any past session and prints it as it was said; `recall --show <id>` shows an entry with the entry it pairs with; `recall backfill` fills the log from the session files on disk. Main's rules tell it to run `recall` when the owner refers to something not in its context.

## 0.3.3
### Changed
- A plan-review spawn is refused unless its brief carries the line `Scope: whole plan`: reviewers review every unticked phase in one pass, never one phase per round. `templates/plan-review-brief.md` says the same.
- The packaged rules' planner-choice line: only a complex plan goes to the deep planner; every other plan goes to the fast planner; a really simple change is made by Main itself.

## 0.3.2
### Fixed
- `templates/systemd/neurastream-workspace.service` lost its `[Install]` / `WantedBy=default.target` lines in the 0.3.0 rename, so `workspace on` (personal and team) ran `systemctl enable` on a unit with nothing to link: the page ran, but did not start at login. The section is back, and a test pins it in the installed unit. If you ran `workspace on` with 0.3.0 or 0.3.1, run it again.

## 0.3.1
### Fixed
- Release 0.3.0 never reached npm: its publish run failed `tests/index-guard.test.ts` (e), because `tests/team-client.test.ts` left `QUEUE_*` variables it had set in the process after its run. The test now removes every `QUEUE_*` variable before restoring the inherited ones. 0.3.0 is a tag without a package, so install 0.3.1.
- The team server's start-up column migration took no write lock, so two server processes starting on one database at once could both try `ALTER TABLE ... ADD COLUMN` and one died with `duplicate column name`; the check and the ALTER now share one immediate transaction (found by `tests/team-server-claims.test.ts` under load).

## 0.3.0
### Changed
- `neurastream ui` is renamed `neurastream workspace` (clean cutover, no alias): the command (`workspace`, `workspace on --login <tailscale login> [--port N]`, `workspace off`), the `ui:` config block (`workspace:`; an existing `ui:` block still loads as `workspace:` with a rename notice naming the file — rename it by hand), and the user unit (`neurastream-ui.service` → `neurastream-workspace.service`; `workspace on` first disables the old `neurastream-ui` unit and removes its file when one is installed). The old command name is an unknown command. The page itself — auth, Host/Origin checks, owner inbox, guard refusals — is unchanged.
### Added
- Team queue (plan 20261027_1305, P0-P7): a shared plan queue for a team, served by one per-team SQLite-backed server on the team's Tailscale network. `neurastream workspace on --team <name> --admin <login> --repo <glob>` runs it as `neurastream-team-<name>`; `team join`, `team leave`, `team share`, `team unshare`, `team sync`, `team pause`, `team resume` are the member commands. The team server's auth, data, backup and routes are in `docs/team-server.md`; the README "Team queue" section and `docs/adapter.md` "Claim store" describe the rest. Ranked voting, leader override, first answer wins, `--distinct`, `teams[].max_share` and cross review are part of it.
- Security review of the team queue (P8): the client strips credentials from the git origin before sending it, refuses plans whose repo is not in the team, and accepts only 64-hex plan ids; the server pins its own tailnet address at start, keeps its data dir 0700 and file 0600, and `workspace on` refuses when the old `neurastream-ui` unit cannot be stopped. The client's claim check before a plan PUT is UX only: the server does not check claims on PUT.
- `Plan review:` spawns are refused while the plan already has a current reviewer PASS (d68735e).

## 0.2.86
### Fixed
- `queue-check`'s "unbacked done claim" no longer fires on entries that claim nothing: a reviewer's `PLAN REVIEW:`/`CODE REVIEW:` line, the plan section name "Done check", or a done word in another sentence than the phase id. A phase now counts as claimed only when a done word sits within 40 characters of its id in the same sentence. On the live queue this drops the problem list from about 70 false lines to 17 real claims that quote no verify command.

## 0.2.85
### Added
- Machine pressure alerts: the omp adapter samples PSI and meminfo every 10 s and sends one RED line into Main's chat after 30 s of red (memory stall, CPU stall or low free memory), repeated every 10 min while red, and one GREEN line after 2 min of calm. The RED line names the heavy-run lock holder. Tell-only: nothing is paused, killed or reniced. Configured under `machine.pressure`; `neurastream pressure` prints the current level and the line Main would read.

## 0.2.84
### Fixed
- `neurastream ui` and `neurastream pages serve` follow a changed tailnet address: they exit when `tailscale ip -4` answers a new one and systemd restarts them on it (they used to keep listening on the vanished address until a manual restart).

## 0.2.83
### Fixed
- A reviewer's `PLAN REVIEW: PASS` line whose time carries a zone word (`- 2026-11-05 23:35 CET RevX: PLAN REVIEW: PASS …`) is now recorded. Before, the zone word made the guard skip the line silently: no record, no restore, and the spawn gate kept saying "no current reviewer PASS".

## 0.2.82
### Added
- Living labels: `neurastream labels episodes` joins scored work, runs and spawn briefs over `labels.episode_days` (`--since` overrides that window for episodes only). `neurastream labels update --repo <dir>` takes no `--since`; it labels new episodes from results and flips good work a later fix turned bad. `diff-check` flags removal comments. Daily updates run over `labels.repos`.
### Fixed
- wip-snapshot no longer fails on a worktree outside home or under a dot dir (e.g. a `/tmp` worktree listed by a repo under a wip root). Its ref key kept `..` and a leading `.`, which git refuses (`refs/wip/.._.._tmp_…`); the key now drops them (`refs/wip/tmp_…`).


## 0.2.81
### Added
- main-start prints which providers the harness can use now, which are blocked and until when, which are gone, and what changed since the last start. The same read feeds `provider-out.jsonl` (source `harness`), so `agent-ledger --cap` and the guards stop calling a blocked provider free. The omp reader opens `agent.db` read-only and never selects the secret column; a store it cannot read prints `harness providers: unreadable — run neurastream doctor`.
### Changed
- The release verdict no longer opens a `watch/release-regression` incident for an old, crowded or thin release. A WORSE verdict needs two floor-passing metrics (or a downgrade); a window that holds another release is skipped; a tag older than 24 h is not judged; a pass judges at most the newest two judgable tags. A lone worse metric reads MIXED and is posted without an incident.

## 0.2.80
### Fixed
- A factory re-run (`createOmpAdapter`) no longer releases the Main's `session.lock`. `activeAdapterReset` cleared rollover state and also dropped the lock, so a Main that re-entered the factory held no lock and a second Main with the same id was not refused. Only the test-only `reset()` releases it.

## 0.2.79
### Fixed
- A subagent session last written before the machine's boot time is `DIED: killed before the last boot`, not `RUNNING`. A reboot kills agents without a `session_exit`, and the stop guard counted those rows as live for 60 minutes (I-20261103-81). `bootSec()` reads `NEURASTREAM_BOOT` or `/proc/stat` btime; Main rows keep the idle bound.
- The stop log line names the live subagents that released the stop: `ALLOW stop: live subagents: <ids>`.

## 0.2.78
### Fixed
- A second Main session with the same id is refused at `session_start`: it takes `<mainStateDir>/session.lock` (`tryLock`), logs `second Main <id> refused`, prints `Main <id> is already running` and exits 1 before arming any timer. A stray launch can no longer become a duplicate Main. The rollover's in-process `session_start` is exempt (the lock is held at module scope), and `reset()` releases it.

## 0.2.77
### Fixed
- The rate-limit probe no longer starts a full Main session. It was spawned with `process.execPath`, which inside omp is the omp binary, so every probe tick launched a stray Main (2026-11-03). It now runs `nice -n 19 bun cli/limit-probe.ts` with `NEURASTREAM_MAIN_LAUNCHER` removed from its env (`limitProbeSpawn`).

## 0.2.76
### Changed
- The resource alerts (CPU overheating, memory pressure, IO pressure) are normal-urgency notifications with a 10 s timeout (`NOTIFY_TIMEOUT_MS`) instead of critical ones, so they disappear by themselves instead of staying until dismissed.
### Fixed
- The auto-close test (f) waits for the index trim as well as the archive; it flaked in the v0.2.75 publish run.

## 0.2.75
### Added
- `main-start` prints a `terminal:` line (name, version, session type) read from the environment, so Main knows which terminal it runs in at every start.
- The managed rules block gains a "Call formats" table: the exact form of the calls the guards refuse when written any other way (planner spawn line, spawn with an open incident, `queue-cancel --not-a-cancel`, a done claim's result mark, implementer spawn prerequisites, plan edits in delegated mode, `edit` anchors), so Main stops learning them by failing.

## 0.2.74
### Fixed
- Repos that cannot be saved no longer fail the wip snapshot and backup (I-20261103-21/-22): a dir whose `.git` file names a gitdir that is gone is skipped (no repo left to save), a repo with no commit yet is skipped instead of failing with "Needed a single revision", the `bare` block of `worktree list --porcelain` is skipped instead of failing with "this operation must be run in a work tree", and the backup reads branches by full refname with a trailing `--`, so a branch named like an existing file (`ops/x`) is counted and pushed instead of dropped as "ambiguous argument". A repo git still cannot read stays a FAILED entry and the exit stays 1.

## 0.2.73
### Fixed
- A planner (or any agent) can repair an invalid plan. The invalid-plan refusal fired on any call that merely *mentioned* a covered path, including the plan's own rewrite whose text cites code files, so the errors the guard named could never be fixed by the one who had to fix them. Now an invalid plan refuses code writes only; reads and writes whose targets are plan files pass.

## 0.2.72
### Fixed
- A `Planner role for <plan>` brief binds only the path (its first word). Text after the path on that line no longer becomes part of the path, which made the planner's real write refused after it had spent its budget. The spawn is now refused up front when the path is not an absolute `.md` under an existing `docs/plans` dir, with the exact line format in the message.
- The release verdict has dates to judge by: the watcher ran from the installed copy, which has no `.git`, so it found no release tags and never judged a release (0 `release-verdict` records). With no checkout it now reads the publish dates from the npm registry, and judges only releases of the last 7 days so old versions are not all judged at once. A network failure lists no releases, as before.

## 0.2.71
### Fixed
- `wip on --backup-url` works with the real secret gate: the setup check probes `git-secret-gate scan <repo> HEAD` on a throwaway one-commit repo, the way the backup calls it, instead of a bare `scan` that the real gate answers with usage and exit 2. The test gate now mirrors the real gate's argument handling.

## 0.2.70
### Added
- `wip` roots (plan 20261027_1130 P1): `wip.roots` in the config, one shared repo list, and `wip add|remove|list` to choose which folders are snapshot; the old hand-made units and symlinks are no longer needed.
- Hooked repos (P8): a repo can opt in to a snapshot hook; wip tells you when a hook was rewritten outside `wip.backup_hook_off`.
- Unsaved-work alerts (P5): a failed snapshot now says so, instead of failing silently as it had since 2026-10-25.
- A README section "Saving unsaved work (wip)" covering roots, on/off, the private-only rule, restore and alerts.
### Fixed
- Private-only backup (P3): a backup target must be verifiably private; a github URL with no authenticated `gh` is refused instead of betting on it.
- One repo, one snapshot (P2): a repo reachable through two paths is deduplicated, so it is not snapshotted twice.
- macOS keys (P8b): snapshot keys are built from the real path of home and repo, so a symlinked HOME no longer forks `refs/wip` between `/var` and `/private/var`.
- CI tests are machine-independent (P9b): the `gh` visibility probe is stubbed and temp bases are realpath'd, so the suite no longer depends on the machine's PATH or tmpdir.
## 0.2.69
### Fixed
- The named review spawn records its own verdict while the planner is delegated (I-20261102-27): the delegated pre-tool seam refused every sub write to a plan path except the bound planner's, so a `PLAN REVIEW` line could never land and no plan could pass review — no implementer could spawn. The seam now allows exactly the plan the spawn was named on, using the same predicate the review lock already uses; any other reviewer is still refused.
### Added
- Planner punch list (plan 20261102_2315): in delegated mode Main keeps two zones of a plan's text — a `## Done check` section's command and the backticked `verify:` command on a `## Phases` line — because those are the plan's executable commands, not its design; every other line stays the planner's. A plan's `Planner:` header may name the agent (`Planner: glm`) instead of the spawn instance (`Planner: glm-3`), so the record says which planner model wrote the plan; both forms pass.
- The orchestrator rules carry the routing: small mechanical plans go to the fast planner (with its fallback), design-heavy plans to the deep planner, and the plan's `Planner:` header is the record — no tier code, no classifier.

## 0.2.68
### Added
- Planner mode (plan 20261102_1515): one owner word decides who writes the plans — `autonomy.planner` (default `main`), moved any time by the owner's whole chat message `planner main|delegated` when `guards.chat_unlock` is on, or by a config write of the key at the owner's terminal. In `delegated` mode a planner subagent writes the plan (a `Planner: <agent>` header, its brief names the plan path) and Main becomes a pure orchestrator: it routes the owner's asks, dispatches implementers, checks the outcomes (verify commands, CI, the reviewer's PASS) and lands, and its own plan create or body rewrite is refused; a Planner-role brief while the mode is `main` is refused too. The facts are owner-only: the guard baseline `<config dir>/guard-baseline` records them, every omp adapter event and the guard's first load restore a non-owner edit, only the chat command, a terminal mode write and a clean shutdown stamp it, and the baseline path is in the protected set. With no baseline the mode is `main`.

### Fixed
- Wip hardening (plan 20261027_1130 P1-P9): roots are managed with `neurastream wip add|remove|list` (any number of folders or single repos), one broken repo no longer stops a run, the backup target must be verified private before anything is uploaded, failures are recorded and alerted once per state, `neurastream wip` sets everything up or restores a save, hooked repos are opt-in, and snapshot, backup and restore share one key built from the realpath of home and worktree.
- Rollover across a version change (I-20261101-47): a relaunch request written by an older version to the legacy `<queue_state>/rollover/relaunch.json` is still picked up — the launcher falls back to it when the new-path file is missing or stale (main id only), and a consumed request now clears both paths, so a leftover copy cannot re-inject at the next fresh start.

## 0.2.67
### Added
- Limit episodes are told and recorded (plan 20261027_1500 P4): the owner chat hears exactly two posts per episode — "⏳ Main hit its limit at HH:MM; <resets at HH:MM | checking every 5 min>" when the episode opens and "✅ Main is back at HH:MM (limited N min, M checks)" when the probe gets through or the named reset passes, or "⚠ Main still limited after 24 h" once `max_probes` is spent — and each finished episode appends one `{type: "limit", since, back_at, minutes, probes, reset_named}` metric that the weekly report shows as "Main limited: N h over K episodes". Posts, metric and report carry times and counts only, never the provider error text.

## 0.2.66
### Added
- `neurastream config set|get|list <key> [value]` reads or writes one config key through the line-based editor in `src/core/config-edit.ts` (the one `ui on|off` and `pages on|off` now share). Keys are the leaf paths of `templates/config.yml`; an unknown key, or a value that would not load, is refused and the file is left untouched. Comments and every other line of the file are kept byte-for-byte.
- `pages on/off` validate the edited config before writing it, as `ui on/off` already did.
- `ui on` checks Tailscale first: a missing binary prints the install steps and, on a terminal, asks `Open the Tailscale download page now? [y/N]`; installed but not connected prints `sudo tailscale up`. Nothing is written or started until Tailscale runs. `neurastream doctor` reports `tailscale: ok`, `tailscale: missing` or `tailscale: logged out` when the owner page is enabled.
- `neurastream setup [--yes]` is the guided first run: it detects this machine (harness, Tailscale, pages, notify, secrets), asks the settings in groups with the detected values as defaults, installs the adapter, runs the doctor and prints `Next: neurastream main` only when it passes. Re-running it offers the current values. `--yes` takes the detected settings without asking; with no terminal and no `--yes` it refuses (exit 2) and writes nothing. Config changes go through the same byte-for-byte editor as `config set`.
- `neurastream setup` offers a test post when the owner has set a notify webhook file: after the questions it asks `send a test message now? [y/N]`; yes runs `neurastream notify test` and prints its per-provider lines. No, or `--yes`, skips it, and a failed test does not fail setup.

- Multi-main P5: the owner side — phone-page queue cards show a `Main <id>` chip for whoever holds the plan, the message box gains a to-picker (All / each running Main), text starting `@<id> ` goes only to that Main and anything else reaches all running Mains (`@<id>` naming a Main that is not running is refused — `Main <id> is not running; running: a, b` — before anything is stored, and the chosen `to` is persisted in the message and the inbox row), and each Main keeps its own owner-inbox read cursor under `mains/<id>/inbox-cursor` (a pre-multi-main top-level cursor moves in once).
- Multi-main P6: docs — README "Several Mains" (starting two, what each Main keeps under `mains/<id>/`, the 30-minute rule, `claim next|list|release` and `--force` as the owner's terminal move, claim heartbeats vs job heartbeats) and docs/adapter.md (the omp extension's 60 s claim-heartbeat timer; `session_shutdown` releases nothing).

## 0.2.65
### Added
- Multi-main P1: the claim store (src/core/claims.ts) — one JSON claim file per plan under `<queue_state>/claims/`, every change under the store flock, so two Mains racing for one plan get exactly one winner; `queue.claim_ttl_min` (default 30) frees a claim whose heartbeat has stopped that long.
- Multi-main P2: main identity — `neurastream main --name <id>` (`[a-z0-9-]{1,24}`, else exit 2) strips the flag before the harness sees it and sets `NEURASTREAM_MAIN_ID` for the child and every relaunch; a second launcher with the same id refuses (`mains/<id>/running.lock` flock, freed by the kernel on death); per-Main state (`mains/<id>/`) holds the edit window and the rollover notes/relaunch.json — the old top-level files move in once — and guard log lines and notify posts carry the `[<id>] ` prefix.
- Multi-main P3: the guards use the claims — a spawn on a plan claims it for this Main first, and another Main's live claim refuses the launch with "plan <file> is held by Main <id> since HH:MM" (a sub's launch too, once its Main no longer holds the claim); Main's plan edit is refused and restored with the same message while another Main holds the plan; `queue-close` frees the closer's own claim (another Main's stays), the claim store sweeps stale `*.tmp` files on `list()` and exposes the read-only live `holder()`, and the omp adapter heartbeats every claim its Main holds once a minute while the session lives (`session_shutdown` releases nothing — `queue.claim_ttl_min` frees a dead Main's claims). A bare `--name` with no value falls back to the env/default id instead of eating the next flag as the id (I-20261031-225).
- Multi-main P4: picking work — `neurastream claim next|list|release <plan> [--force]`: `next` claims the highest free plan by the queue's own order (open, not WAITING on the owner, not waiting on another open plan, not held by another live Main), `list` shows the live holders, `release` frees this Main's claim, `--force` frees another Main's and is refused for every agent by the guard (the owner's terminal move); the queue summary and `main-start` flag every plan `held by <id> since HH:MM` or `free`; a refused claim gate leaves the store as it found it (claims the call newly created are released, already-held stay) and a bypass launch takes the claims like every other spawn; the prefer refusal keeps its `main-guard: <agent>: ` wrapper.
### Fixed
- Unreported-finding false alarm D7 (plan 20261027_1430 P10c): `unreportedFindings` (src/core/trace-actions.ts) now skips a cross-product read whose path globMatches a path the run's brief text names or a path named in the configured method doc `brief.method_read` — paths extracted the brief-lint way via the exported `briefPaths` (src/core/brief-lint.ts), passed in by the omp adapter as `OwnRun.allowed` keyed by each task spawn's brief (src/adapters/omp/index.ts) — instead of treating every read behind a `Findings: none` line as an incident. A path named only inside a worktree file the brief names is still flagged.

## 0.2.64
### Fixed
- Guard false positives (plan 20261027_0915 P5g): the owner-page start check reads only real shell commands — bash `command`, eval `!cmd` lines, and `Bun.$` / bare `$` (imported from bun) template tags and spawn arguments — so task brief prose, plan text and string data no longer trip it; the notify-secret glob check refuses only when `new Bun.Glob(pattern).match()` hits a notify secret file or its directory, instead of refusing every glob whose prefix is an ancestor of the secrets dir.
### Added
- Owner answer steer (plan 20261027_1430 P9): a phone-page owner message that has waited more than `notify.answer_within_min` (default 3, 0 = off) with no hand-back after it steers Main once per message — "Owner asked at HH:MM; end your turn with the answer now" — through the omp adapter's tool_result hook; a hand-back clears the wait. The watcher counts each message that crosses the limit as one `m8` metric (once per message — the metrics ledger is the marker), and the release verdict reads M8 in its owner-pain group.
## 0.2.63
### Added
- Guard false-positive detector D8 `block-then-bypass` (plan 20261027_1430 P5): a guard refusal (`main-guard:` / `plan-guard:`) followed within `incidents.bypass_window_sec` (default 600) by an allowed call of the same tool whose args share at least `incidents.bypass_similarity` (default 0.6, token Jaccard) opens a `possible guard false positive: <reason>` incident with both call excerpts as evidence. Main's session events feed it through the gated detector path, so the session is parsed at most once per `incidents.scan_interval_sec`. `neurastream watch` does not run D8 yet (its gather passes no main-session events).
- Every scheduled job beats: `withHeartbeat` wraps wip-snapshot, wip-backup and `metrics report`, the pages server and the owner page server write `pages-serve` / `ui` heartbeats — `{name, at, ok, detail}` JSON under `<queue_state>/heartbeats/<name>.json`, detail cut to 200 chars; a crash beats ok:false with the first error line, then re-throws so exit codes are unchanged. Hidden `neurastream heartbeat <name> [--fail "<text>"]` beats once by hand (live check, your own cron jobs).
- `neurastream watch` (hidden): one watcher pass — failed and stale heartbeats, failed user units filtered by `watch.units` globs, and the gated incident detectors fold into `source: watch` incidents under `watch.expect` staleness budgets (wip-snapshot 2h, wip-backup 26h, metrics-report 8 days); a watch incident whose problem recovers is closed again via `incident dismiss`. Each NEW incident posts one ⚠ message ("⚠ <job>: <state> at <time> — <first error line> (incident <id>)") through the configured notify providers — at most `watch.max_posts_per_run` (default 3) per run, then one "+N more, see `neurastream incident list --open`" line; nothing when no provider is configured, every post scrubbed by the secret redactor.
- CI in the loop (plan 20261027_1430 P6b): `neurastream watch` checks every repo of an active plan through the forge CLI (glab or gh). A red default branch opens `ci-red-main` and notifies once; an open MR whose newest finished pipelines have failed for more than `watch.ci_red_hours` (default 2) opens `ci-red-mr`, unless a running agent names its plan. Every MR merged since the last run gets its M3 `ci` record (the ledger is the cursor; the first run backfills the newest 20 merged MRs), so `metrics ci` is no longer forgotten. A commit that goes red then green writes a `ci-flaky` metric, shown as `Flaky jobs` in the weekly report. Recording logic moved from the CLI to core (`recordCiMr`); CI checks need `metrics.ci_pipelines_cmd` for M3 and an origin default branch for `ci-red-main`.
- `neurastream watch on|off` installs or removes the watcher timer: a systemd user timer `neurastream-watch.{service,timer}` on Linux or a LaunchAgent plist on macOS, running every `watch.interval_min` (default 15). The service manager is probed first; a failed probe writes nothing. `neurastream doctor` prints `watch: on|off, last run N min ago`; the preflight prints `watch: last run N min ago`, or `watch: NOT RUNNING since <time>` with a `watch:not-running` incident once the last run is older than 3 intervals. Interactive `neurastream init` offers to turn the watcher on.
- Release verdict (plan 20261027_1430 P11): is the new version better or worse? Once a tag's after-window closes (tag → next tag or 24 h, whichever first), the watcher judges it against the same-length before window using the weekly report's own numbers — every number is per 100 Main tool calls in the window, so a busy night is not read as a worse version. Five groups: owner pain (Main's owner corrections, Main's questions to the owner, m8 answer waits past `notify.answer_within_min`, and a launcher version downgrade) — any of it worse reads WORSE outright; stuck (idle sub calls, guard blocks per reason, suspected false blocks); quality (mean CI tries, silent failures, incident open→fix median, ci-flaky, ci-red-main, incidents and fix plans opened); cost ($ per merge, merges counted from the forge merges P6b records); output (merges and phases ticked — worse when lower). Stuck/quality/cost read WORSE when worse by `watch.release_regress_pct` (default 25), output when lower by that much; BETTER needs owner pain clean, groups 2–5 not worse and one of 2–4 improved, else MIXED. Fewer than `watch.release_min_calls` (default 300) Main calls on either side, or a `watch:not-running` incident open at any time in either window, reads no verdict; a metric with no before-events reads "new, not compared". One `{type:"release-verdict"}` metrics event per tag is the cursor (never judged twice), one notify line per tag, and on WORSE one `release-regression` incident (fingerprint-deduped with the daily check's incident on the same metric, and never auto-dismissed as recovered). The launcher records one `{type:"version-change"}` ledger event per relaunch on a version change; a downgrade alone reads WORSE. `neurastream watch` passes the self repo's `v*` tags and session source; no tags — no verdicts.
### Fixed
- The watcher's CI check closes the gaps the P6b live run showed (plan 20261027_1430 P6b, I-20261031-254 to -258, I-20261031-265): the timer treats a plan as staffed only while its newest staffing.json spawn is newer than `watch.ci_red_hours`, so a ci-red-mr is held back for a live agent instead of raised, and an old spawn no longer holds it back forever (an entry with no spawn time counts as not staffed); the first backfill records at most 20 merged MRs per run; a CI error on one merged MR skips only that MR and its skip is logged once; `recordCiMr` runs the repo's product numbers too, so the watcher's M3 run records them; a ci-red-mr held back by a staffed plan stays open, not dismissed as recovered.
### Changed
- Live recheck P3 (plan 20261027_0915): a `WAITING on owner:` hold whose `still true if:` check fails is stale. The queue summary shows it as `[STALE?] <ask>` instead of `WAITING on owner: <ask>`, the owner page drops its card, `queue-check` prints `STALE HOLD: <plan>: <ask> — check \`<cmd>\` exited <code>` (exit code unchanged), and `neurastream metrics ci` re-runs every hold check after recording. A stale hold's incident opens once per check run, not once per prompt.
- Live recheck P5 (plan 20261027_0915): the rollover handoff adds `## Numbers to re-run` right after Main's note, listing every `(from: \`cmd\`)` in the note — re-run these before repeating any number.
- Live recheck P5b (plan 20261027_0915): while owner messages sit unanswered, the rate-limit resume and the rollover handoff start with `UNANSWERED OWNER MESSAGES — answer these first, then end the turn so the reply reaches Discord:` and quote each message's arrival time and first 300 characters. A real Main turn end records its reply as the answer in the same `<queue_state>/owner-messages.jsonl` store; a turn that ends on a provider error answers nothing, so the block is quoted again.

## 0.2.62
### Changed
- Review spawns skip the priority gate (plan 20261028_1600 P8): `priorityGate` drops the plans a Main-authored brief reviews (`Plan review: <plan>` line, agent in `review.agents`, main-launched) before the rank check, so reviews of plans #3+ start while higher plans are idle; implementer spawns and sub-launched calls keep the gate (I-20261031-353).
- The review spawn's shell is an allow list (plan 20261028_1600 P7): `eval` is denied outright, and bash runs only single-line commands whose every `|`/`&&`/`||`/`;`/`&` segment starts with an entry of the new `review.shell_allow` config key (default `git show/log/diff/blame/rev-parse/ls-files/status/merge-base`, `grep`, `cat`, `head`, `tail`, `wc`, `ls`, `jq`, `glab mr list/view/diff`, `gh pr list/view/diff`, `date`), with no redirects, no substitution and no writing/executing options — the old MUTATING ban list missed `fs.renameSync`-style writes (I-20261031-348, I-20261031-350). MUTATING gains the `*Sync` file-write names for its other callers, and plan-approval drops a tautological `since !== ""` check.
- Plan review switches (plan 20261028_1600 P6): `review.plan` (default `true`; `false` skips the reviewer PASS gate — an empty `review.agents` list no longer does) and `review.code` (default `false`; `true` refuses Main ticking a plan phase until a review spawn's `CODE REVIEW: PASS` entry covers that phase).
## 0.2.61
### Fixed
- 0.2.60 froze chat input: a branch with no new commits counted as landed, so the stop stayed locked forever. A plan now counts as landed only when every phase is ticked, and the landed lock lets Main stop after `guards.idle_stops` empty stop attempts (plan 20261031_2320).
## 0.2.60
### Changed
- Plan index is append-only and read-only on disk (0444): one writer `writeIndex`; agents add or reorder plans with `neurastream queue add` / `queue move`; doctor re-locks the file.
- Tests never touch the real queue: a bun test preload sandboxes every `QUEUE_*` path.
- Landed open plans auto-close themselves (`queue-close --auto`); a landed plan whose close failed locks spawns and stop until a brief names it.
- queue-close marks incidents fixed only when cited outside `## Progress`.

## 0.2.59
### Changed
- Plan pages are forced onto the architecture-drilldown template: `pages publish --plan` refuses anything but the template with its DATA block edited, and refuses to publish an incomplete diagram; the page's approve tap now lands in the owner inbox as one approval row, and doctor fails when neurastream-pages.service predates the installed package (plan 20261031_0917).
## 0.2.58
### Changed
- Guard diet (plan 20261031_1207): agent `Findings:` lines stay notes instead of becoming spawn-blocking incidents; only realtime incidents gate spawns and stop.
- Owner-cancel detection reads only owner prose (shared `isOwnerProse`); INCIDENT lines never flag a cancel.
- One numbered spawn verdict lists every problem at once; brief-lint and the ledger cap are advice only.
- Review spawns may run read-only shell; secret paths judged under both config home and OS home; stop is released at `main_max_calls`; `approval.since: ""` turns approval fully off.
- Injected queue summary and stop refusal show the top 10 plans plus "… N more".
- Read tools and non-writing shell skip blocker scripts; a denial names the hit paths and the script's output.
### Changed
- `guards.rate_limit` replaces `default_wait_s` and `max_wait_s` (the doubling is gone) with `probe_interval_s` (300), `max_probes` (288), `probe_timeout_s` (90) and `probe_cmd` (the shell command that probes the provider; `{model}` is replaced by the shell-quoted model). A named retry-after is still waited for, plus `slack_s`. A config that still sets the retired keys is refused as an unknown key (P2, plan 20261027_1500).
- A rate-limited Main turn end opens a probe episode in `<queue_state>/main-limit.json` (P3, plan 20261027_1500): a named reset is waited for, otherwise the omp adapter spawns a niced child running `guards.rate_limit.probe_cmd` every `probe_interval_s`; the first good probe (or the named reset) sends Main one back message within one 30 s tick, the owner chat hears once per episode, a turn that ends without a limit closes the episode, and an owner message mid-episode cancels the tick with the probe count kept.
## 0.2.57
### Changed
- Plan approval records a hash of the plan text in `<queue_state>/plan-approvals.json` instead of writing an `Approved:` line into the plan; the plan file is never edited, and `Approval: self` is gone (P1, plan 20261029_1455). main-guard refuses a spawn until the record matches the plan's current text.
- The owner can approve a plan from chat with `approve <YYYYMMDD_HHMM>` (P2, plan 20261029_1455): it matches the one open indexed plan whose file stamp is that prefix, records the approval like the page's Approve button, and is logged to `plan_guard_log`. No match, several matches, or an approval that cannot be saved is answered with a notice and nothing is approved. A failed approval write from the page now answers 500 instead of "approved".
- Plan approval is a hard gate for new plans (P3, plan 20261029_1455): a plan whose file stamp is at or after `approval.since` (new config key, default `""` = off) needs a page in Base before any spawn, and its approval record like any gated plan. A spawn on such a plan with no page is refused with the `neurastream pages publish` command.
## 0.2.56
### Added
- Owner page: the Base tab lists published pages under their repo (one card per repo, newest first, expired pages gone); `pages publish` records each page's repo.
- Owner page: the Add note button works on a phone long-press.
- `ui.allow_this_machine` admits this machine as the owner on the owner page.
### Changed
- CI fails on any oxlint warning (`bun run lint`).
- Write-check: a linter with `only_with_config` is skipped when no repo lint config file is found walking up to the git top; the shipped ruff argv drops `--select`/`--ignore` and oxlint drops `-D` group flags so a repo's own config governs (P10, I-20261031-93).
- Write-check: an edit whose before text holds git conflict markers (`<<<<<<<` / `>>>>>>>`) is allowed with a note instead of being linted (P11, I-20261029-450).
- Write-check config validates `only_with_config` as a list of non-empty file names.
- A higher plan with an open MR on its branch no longer blocks spawns on lower plans.
### Fixed
- A plan copied into separate clones (no shared `.git`) now appears once in `FINISHED.md`: `finishedKey` keys on the heading title plus the plan file basename, so per-clone repo names no longer multiply an entry (`bun run typecheck`, `bun test tests/queue-finished.test.ts`).
5: @ours
## 0.2.55
### Changed
- `guards.plan_offer` (templates/config.yml, docs/config.md) now also refuses a Main stop reply that promises instead of offering — "I will", "I'll" — with the refusal "don't promise it — do it now, or write the plan and index it"; checkStop's reason and log moved to the exported `STOP_PLAN_OFFER_REFUSAL` const (I-20261030-25, I-20261030-32).
- The omp adapter resets Main's per-turn call cap on a real deferred hand-back (a `willContinue` agent_end with a pending async job), so the count no longer stays spent until the owner's next message (I-20261030-24).
- A deferred hand-back whose reply promises instead of planning steers Main with the plan offer refusal via `pi.sendUserMessage` (I-20261030-32).
## 0.2.54
### Fixed
- Tapping the owner page's Results tab still froze the whole page: the server built months of numbers itself (over a minute, GBs), again on every refresh. A separate low-priority process (`src/cli/results-build.ts`) now builds them at most hourly into `results-cache.json` in the state dir; the tab only reads that file and shows "Working out the numbers…" until the first build lands.
- Main's per-turn call cap (`guards.main_max_calls`) never reset while the owner was away: a blocked stop is a continuation, not a hand-back. The count now also starts over 15 min after its first call, and the refusal says when.
## 0.2.53
### Fixed
- The owner page froze for every tab: each 20 s refresh built the Results tab's months-long run window (62 s and 10 GB on a 13 GB sessions dir). `buildPageData` now takes the tab and builds Results only on the Results tab; the other tabs read at most the last day (0.7 s).
## 0.2.51
### Added
- Feature results (plan 20261025_2148): `neurastream metrics features [--days N] [--json]` prices finished features — a feature is a plan plus every later plan whose Goal names its file stem, finished when every plan in the chain closes or archives; each hour of Main cost splits evenly over the plan files that hour's messages name (none → overhead), a sub run's cost goes to the plan its first message names. `neurastream metrics releases [--days N] [--json]` prints the same ledger metrics for the N days before vs after each release (a `v*` tag of this repo or another repo's `metrics ci` merge) plus the configured product numbers (`metrics.product_cmds`); `RunMessage` carries the session line's `ts`, and the owner page's Results tab draws the releases as an inline-SVG chart (y = metric, x = time or feature/release order; product numbers stay neutral).
### Fixed
- The owner page's pill tabs keep their gaps and padding at 390 px: the row scrolls horizontally instead of squeezing six labels together.
## 0.2.50
### Added
- `neurastream doctor` and `queue-check` check `review.agents` against `## Allowed` of the subagents file (plan 20261028_1600, P4d): when Allowed names agents but no review agent, that is a problem (every review spawn would be refused); an empty Allowed (a fresh install) is not; an entry that is not allowed is a warning.
- Review spawn lock (plan 20261028_1600, P4f): a named review spawn (`Plan review: <plan>` brief, `review.agents` agent) may only read, use todo and edit its own plan; shell, spawn, cancel and MCP tools are denied, and so are reads of credential dirs (`~/.config`, `~/.ssh`, `~/.gnupg`, `~/.aws`) and env files. A review spawn needs a task name; a PLAN REVIEW line counts only from the named review spawn of that plan. The plan-review brief template no longer asks reviewers to list MRs.
- Config reload (P4e): the omp adapter re-reads config.yml when its mtime changes, so a rule key such as `review.agents` takes effect without a restart; a broken edit keeps the last good config and logs one line. A `paths.*` change still needs a restart.
### Fixed
- Plan review verdicts (P4g/P4h): a reviewer's verdict is read only from the form `- [<date> <time> <name>: ]PLAN REVIEW: PASS|FAIL …`; any other `PLAN REVIEW` line in a subagent's Progress edit is restored with a reason, and a verdict word inside a line no longer sets the verdict. Ticking a phase box no longer expires a PASS, and the queue summary shows `N/M done` per plan. One-time: a PASS recorded before this change on a plan whose phase boxes were already ticked expires once and needs one fresh review.
- A verdict is never lost or forged (P4k): it is judged against the plan text the review spawn saw at its start (a plan changed during the review records FAIL "plan changed during review"), a second verdict by the same spawn records FAIL, Main can never write a PLAN REVIEW line, and a review spawn that ends with no verdict is recorded from its plan file at agent_end or reported to Main as "<name> wrote no verdict".
- A subagent's own spawn passes the same gates as Main's (P4i): its `task` call and a shell `bypass_spawn` launch (e.g. `opencode run`) meet the plan, PASS, Allowed and incident gates, Main's shell launches now also need a PASS, and only Main's spawns may use the review exemption.
- Plan edits by relative path are refused (P4j): an edit, write or ast_edit whose target names a plan must use an absolute path, so a plan-guard check can never miss the file.
## 0.2.49
### Added
- Main's per-turn call cap (plan 20261028_1545_main_call_budget, P1–P2): every Main tool call counts toward `guards.main_max_calls` (15; 0 = off) since the owner's last message or Main's last hand-back, with the wrap-up warning at `guards.main_warn_calls` (12); at the cap only `guards.main_call_exempt_tools` (`task`, `todo`, `ask`, `wait`) still pass, so Main ends its turn or spawns an implementer instead of grinding. The count lives in the existing edit-window state file (one new field, no second state format); tier `full` ignores the cap. The omp adapter resets the count at Main's terminal hand-back (`agent_end` without `willContinue`); a real owner prompt already did through `checkInject`.
## 0.2.48
### Added
- Plan review gate (plan 20261028_1600): a plan's `## Reuse` section (one checked line per new thing) is a queue problem when missing; a spawn on a plan needs a current reviewer PASS — recorded by plan-guard only from a read-only reviewer subagent's `PLAN REVIEW:` Progress edit (`review.agents`, `templates/plan-review-brief.md`), expired when the plan text changes — and is refused while the plan holds done-but-not-merged work (open MRs of its repo, branches with commits off main) that the brief does not name with an `MR !N:` / `Branch <name>:` line. brief-lint gained the matching brief rules: an MR named in prose without the line, a plan named only under a worktree path instead of its main checkout, and `src/tests` paths the plan's blocker `ALLOWED` regex rejects. Plans stamped before `review.since` are exempt until audited.
- Deferred write-check rules (`write_check.defer_rules`, INCIDENT I-20261028-166): a new finding of a deferred rule (template: oxlint `no-unused-vars`, ruff `F401`, `F841`) no longer refuses the edit — it is allowed with a logged note, and the omp adapter injects one steer at the turn's end naming the deferred findings still present, so a declare-then-use refactor works with plain edits.
### Fixed
- A write-check refusal names the findings the edit added, each with its own sample line (INCIDENT I-20261028-150, I-20261028-151): findings are compared as a `(rule, message)` multiset instead of per rule, so a rule's old lint debt is no longer listed as the refusal's reason (the single sample was the old warning) and new findings of a busy rule no longer hide behind one merged count. The template linter patterns capture a `message` group; a pattern without one keeps the older per-rule counting.
- A refused write-check edit no longer undoes an earlier allowed edit to the same file from the same parallel batch (INCIDENT I-20261028-135): once an edit is allowed, every other pending call's "before" on that file becomes the allowed result, so a refusal restores the file to it and not to the pre-batch text.
- `queue-finished --backfill` writes the repo dir, never the month folder, into FINISHED.md headers even when the archived plan's checkout has no `.git` up-tree, and also reads a linked worktree's archive for plan files the main checkout lacks, so those entries exist too.
- `queue-finished --backfill` lists each archived plan once per repo, not once per worktree copy (INCIDENT I-20261028-126, I-20261028-127); `queue-finished --dedupe` removes existing duplicates from FINISHED.md.
- `neurastream doctor` names the fix for a missing file: `missing: <path> — run: neurastream adapter install omp` (INCIDENT I-20261028-129).
## 0.2.47
### Fixed
- The bare `queue-finished` command is installed again (INCIDENT I-20261028-119): it was the only queue script without a `bin/` wrapper and package.json `bin` row, so the rules table's `queue-finished` failed with "command not found" while `neurastream queue-finished` worked.
## 0.2.46
### Fixed
- A plan's deny-path no longer judges paths beyond the ones that made its blockers run when the caller is staffed on a different plan (INCIDENT I-20261028-111): `runBlockers` marks such a call `foreign` (staffing.json, keyed by the task name in `agentId`) and `denyPath` keeps only targets in `paths`, so a subagent of another plan may run a command that merely names paths outside this plan. An agent staffed on the plan itself, Main and unstaffed agents are unchanged.
- Write-check false refusals from the shipped template (INCIDENT I-20261028-112, I-20261028-113): the suppress regex now requires a comment marker (`#`, `//` or `/*`) before the word, so a fixture or string that merely contains `noqa` is no longer refused; the template ruff run adds `--ignore E501,S101` because ruff's `--select` overrides a repo's own ignore list and long lines and test asserts are style, not new defects.
## 0.2.45
### Added
- Write-time checks (plan 20261028_1228, P1–P3): with `write_check.enabled` on, an edit that adds a lint finding or a suppression comment to a linted file is undone and the call returns an error naming each new rule; `applies_to: sub` (default) checks subagents only, `all` checks Main too. Only findings the edit adds count, so old lint debt never blocks a file; a missing, crashed or timed-out linter allows the edit and logs a note. The template ships ruff (Python, incl. security rules `S`) and oxlint (TS/JS) entries, off by default.
## 0.2.44
### Added
- The owner's own Main-only lines: `MAIN.md` in `paths.agent_dir` (`~/.omp/agent/MAIN.md` with the omp layout) is appended, trimmed, after the managed rules block in Main's prompt; a missing or blank file leaves the block unchanged (plan 20261027_1215_main_only P6).
## 0.2.43
### Added
- Finding incidents get a reason and two owner buttons on the Agents page (plan 20261028_1135, P1–P3): `neurastream incident propose <id> --why "<file:line and reason>"` records Main's reason and keeps the incident open (the why must cite `file:line`); the page shows that reason with **False alarm** (closes it, the reason becomes the dismissal, recorded with the owner's login) and **It's a bug — plan it** (keeps it open, one message to Main's inbox). `POST /incident` sits behind the same origin and tailnet-owner checks as the other POST routes.
## 0.2.42
### Changed
- Plain `omp` no longer runs neurastream: no hook, no command, no guard. Start Main with `neurastream main`, which sets `NEURASTREAM_MAIN_LAUNCHER=1` for its omp; child harnesses inherit it.
- Main's rules ride its system prompt each turn instead of the owner's `~/.omp/agent/AGENTS.md`. Install strips an old block there (bytes outside the markers stay); doctor reports a leftover as `stale:`.
### Fixed
- The relaunch note no longer says "no own jobs run": the bare "no" read as an owner correction; `noteRequest` lost its dead `auto` parameter (plan 20261027_1215 P4b).
## 0.2.41
### Added
- Main's own plan Findings become incidents (plan 20261028_0900 P1, INCIDENT I-20261028-64): the Findings items of a Main plan edit open incidents (kind `main-finding`) exactly like a subagent's (`agent-finding`), so a bug Main writes down blocks the stop; the plan the entry is written in does not count as planning it — planning is `neurastream incident plan`.
- A stop reply that offers to plan refuses the stop (plan 20261028_0900 P2, INCIDENT I-20261028-65): `guards.plan_offer` (new config regex, default `want me to (write|make) a plan|should i plan|shall i plan|if you want, i(''ll)? plan|plan it or`, case-insensitive) is matched against the reply Main stops with and a hit answers "don't offer it — write the plan and index it"; the two-idle-stops release does not lift the block.
### Fixed
- A finding incident is dismissed only with the owner's words (plan 20261028_0900 P3): `incident dismiss` on an `agent-finding`/`main-finding` needs `--owner "<quote>"` — a substring of an owner message the inject hook saw in the last 24 h (`<queue_state>/owner-messages.jsonl`, last 50) — so the agent that found the bug cannot also wave it away; other kinds keep `--why` alone.
## 0.2.40
### Fixed
- `queue-cancel --not-a-cancel` is refused (exit 1, "nothing is flagged") unless main-guard flagged the owner's message for cancel words, so Main can no longer run it on every turn out of habit (owner, 2026-10-28: "I want you to be forced to stop it").
## 0.2.39
### Fixed
- The subagent no-push guard's eval path resolves git's subcommand like the bash path does (INCIDENT I-20261027-266): `git stash push` and `git log --grep push` are allowed; `git push`, `git -C x push`, `git -c k=v push` stay blocked.
### Added
- Project rules reach every agent (plan 20261027_1530). A subagent's first turn now carries `Repo rules (<path>):` plus the `AGENTS.md` of the repo its plan is worked in, then the owner's burden rule read from `templates/AGENTS.md` (no copy of that text in code — the template stays its one home; its managed block carries the owner's rule that code is a burden and must justify its keep); Main gets a repo's `AGENTS.md` the first time the session works in that repo (a task spawn on its plan, a read, a write, a shell `cd`) and again only when the file changes. The finder and the per-session hash cache are `src/core/repo-rules.ts`, the cache file is `<paths.queue_state>/repo-rules.json`; the hook wiring is the omp adapter's (`docs/adapter.md`). A plan's `Worktree:` `AGENTS.md` wins when it differs from its repo's, a repo without the file injects nothing, and text past the new config key `rules.max_bytes` (default 24000) is cut with one line naming the file to read. README "Project rules" says what is injected and when.
## 0.2.38
### Fixed
- `wip-snapshot` names its `refs/wip/<key>/` refs from the resolved home path, so a home behind a symlink (macOS `/tmp` → `/private/tmp`) no longer leaks `_private` into the key; this was the red macOS CI on main since 0.2.37.
- `blockers/knowledge-scope.sh` counts only `readdirSync` calls, so the named import of it is no longer a false "directory scan outside the configured roots".
### Added
- Knowledge tab on the owner page (plan 20261026_0930_knowledge_base): `/?tab=knowledge` lists every git repo directly under `knowledge.roots` that has a `docs/knowledge/*.html`, `/?tab=knowledge&repo=<repo>` lists its topics, and `GET /knowledge/<repo>/<topic>` serves the page through the pages server behind the same login — breadcrumb `knowledge-base / <repo> / <topic>`, read-only, nothing registered. Repo naming, `<title>` parsing and the `knowledge.json` cache (`knowledge.max_age_s`) live in `src/core/knowledge.ts`; the config key and the shipped template gained the block (`docs/config.md`, README).
- Shipped skills are updated by question, never by overwrite (P7): `neurastream adapter install omp` records a sha256 per shipped file in `~/.agents/skills/.neurastream-install.json`, and on update prints the CHANGELOG lines that name the skill (today `architecture-drilldown`) plus a short diff, then asks `update this skill? [y/N]`. A no, a file the owner edited (said before the question) or a run without a terminal leaves the skill byte-identical, and a release that still changes it asks again — no second local skill file.
- A plan's diagram is checked against the plan (plan 20261026_0930 P10, INCIDENT I-20261027-73): `neurastream diagram check <html> <plan.md>` reads the page's diagram data and exits 1 listing every phase, and every file or command path in its phase lines, that no box names — plus every box that drills down into fewer than two kids. `pages publish --plan` runs the same check, stores what it found in the page's meta, keeps Approve disabled and has the server answer 409 while it fails.
- Plan approval from the plan's own page (plan 20261026_0930 P9, owner 2026-10-27: "approve and go are interchangeable"): `pages publish <html> <name> --plan <plan.md>` records the plan beside the page and the page carries an Approve bar; a click records `Approved: <YYYY-MM-DD> (<page>)` in the plan. Approve stays disabled, and the server answers 409, while any note on that page has no answer; a page published without `--plan` (a built thing) has notes only. main-guard refuses a spawn on a plan that has such a page and no `Approved:` line, unless the plan says `Approval: self — owner: "<his words>"`; a plan with no page predates the convention and is not gated.
- Notes get answers (plan 20261026_0930 P8, owner 2026-10-27): every note submitted from a published page keeps a stable id (n1, n2, … per page, never reused), `neurastream notes check <page>` exits 1 listing each id with no answer in `<queue_state>/page-notes/<page>.answers.json`, and `pages publish` refuses that page while any id is open. The publish that goes through shows each answer beside the note it answers, archives the closed notes and drops the answer file. The tab that lists repo topics is now labelled **Base**; its URL stays `/?tab=knowledge`.
## 0.2.37
### Fixed
- A `False positive: <ban-id> — why` line clears its ban again: the name was captured as `ban` only, so a matching plan stayed refused by queue-check.
### Added
- Finished-plans list (plan 20261027_1714): `queue-close` writes a short entry (date, repo, title, summary, last result, archived plan path) at the top of FINISHED.md beside the index; `queue-finished --backfill` adds every archived complete plan once, and `queue-finished <words>` searches the list.
- Provider state from live data (plan 20261025_1700 P1, I-20261025-164): out-until times are recorded, never remembered. `quota-reset --provider <name>` stores the reset time it parses from the 429 text (zone from `quota.reset_tz`), the omp adapter records a task result quoting a `reset at …` line for the pinned provider, and a rate limit without a parseable time records now plus its wait — all as `{provider, until, at, source}` lines in `<paths.queue_state>/provider-out.jsonl`, newest record per provider wins.
- The providers line (P2): `agent-ledger --cap` and `main-start` print the live state, e.g. `providers: zai free · openrouter out until 18:40`, and the notes request tells Main never to state provider state from memory — read the line.
- The owner's pick order is enforced (P3): config `ledger.prefer` names agents in order (first = preferred, empty = off). The spawn gates refuse a lower pick while a higher one's provider is free unless the brief carries `Pick note: <why>`, and refuse a brief that claims a provider the recorded state shows free is rate-limited; `agent-score gate` ranks inside the order and never recommends a later paid agent while an earlier one is free (`gate: glm is first in prefer and free → use it`). With `ledger.prefer` empty nothing changes.
## 0.2.36
### Fixed
- The phone page's JavaScript works again. Since the drag-autoscroll change the whole inline page script was one stray brace away from a SyntaxError, so nothing the script wires up ran: tapping "change answer" on an answered card did nothing, drag reorder and the ↑/↓ buttons were dead, tab pills and every POST fell back to full page loads, and the auto refresh never started.
- `neurastream pages publish` parses `--force`/`--keep` and the optional name in any position: `publish [--force] [--keep] <file> [<name>]`. `publish --force <file>` used to read `--force` as the file name and died with ENOENT copyfile '--force'.
## 0.2.35
### Fixed
- `wip-snapshot` and `wip-backup` work again when a linked git worktree sits directly in a work root. Such a worktree reports an absolute git common dir, and gluing it onto the worktree path gave a folder that does not exist (`/Work/x-wt/home/…/.git`), so the whole run died with ENOENT. Live, every hourly snapshot and every nightly backup failed from 2026-10-21.
## 0.2.34
### Fixed
- The phone page sends a text-only message again. A form sent without a chosen file still carries one empty, nameless file part; it was refused as "attachments must be PNG, JPEG, GIF or WEBP". Empty nameless parts are now skipped.
## 0.2.33
### Added
- Owner page queue cards show a two-line summary from the plan header `Summary:` (one or two plain sentences under Branch; if that line is missing, the first Goal bullet) and a status chip: waits you, waits on a plan, not started, phase K of N, or all N done. `queue-check` does not require the header, so old plans still pass (I-20261025-200).
- Needs-me cards say why they need the owner. The hold line is `WAITING on owner: <what to do> — blocked: <what stays stuck until then> — why you: <why Main cannot do it>`, and the card shows Do, Stuck until then (including plans the answer unblocks), and Why you. Yes/No appear only when the ask is a question; a task ask gets Done.
### Fixed
- A sub-run that died before its first reply no longer shows "?" as its model. When the transcript has no provider and model, the model is the spawning agent's `model:` frontmatter; still unknown is `unknown`, never "?". A sub-run with no assistant message whose transcript is older than `ledger.idle_show_min` is `DIED: never replied` (I-20261025-200).
- `agent-score accept`, `diagnose`, `validate` and `penalty` refuse a name that matches no run in the score window (`refused: no run named "<name>" — use the task name, not the worker type`) and store that run's model on the event, so the board no longer depends on the transcript still being in the window (I-20261025-200).

## 0.2.32
### Added
- Host-neutral core: `src/core` and `src/cli` name no harness. The CLI reaches the harness only through the new registry `src/adapters/index.ts` (`HarnessAdapter`, `getAdapter(cfg)` on the new config key `harness`, default `omp`; an unknown name throws `unknown harness "<x>"; known: omp`). The harness-neutral shapes the registry shares (`TraceRun`, `DumpRef`, `RelatedTrace`, `TaskResult`, `LaunchOptions`) live in `src/core/adapter.ts`; `tests/host-neutral.test.ts` holds the line (no harness names in `src/core`, one adapter door in `src/cli`). `docs/adapter.md` gained "Adding a feature" and "Adding a harness".
## 0.2.31
### Added
- MR sweep (I-20261026-12): `main-start` prints a reconciliation of open forge MRs (glab/gh) against open plans of every repo in the index; `queue-check` exits 1 when a reachable forge lists an open MR no open plan mentions (`!N`/`#N` token or source branch, and `MR !N: ignored <reason>` in a plan marks it tracked). A missing CLI, auth failure, unknown host or absent origin skips that repo and never fails the sweep — no hard dependency on any forge CLI.
## 0.2.30
### Changed
- Plan read check (I-20261025-208): a logged read counts in any checkout — a plan may cite a file Main read at the same repo-relative path in the other root (plan worktree ↔ main checkout); a cited file Main did read but that is missing from `## Code read by Main` is added to the list when the edit is allowed (`plan-guard: added <n> file(s) …`) instead of refused; reading a plan warns `plan-guard: before you edit this plan, re-read: …` when a listed entry would fail, so Main re-reads before drafting instead of losing a written edit at save time. The refusal for a file Main never read is unchanged.
- Queue dependency order (I-20261025-208): `queue-check` fails while an open plan sits above the open plan its `Waits on:` line names, the queue summary flags such a plan with `waits on #N`, and the phone page refuses a drag that would create that order (`blocked: #N <plan> waits on #M …`) with the index file and the reorder inbox untouched.
- Owner page: a drag held near the screen edge autoscrolls the page (pure `edgeScrollStep`: 72 px bands, growing toward the edge, capped at 24 px/frame), so the end of a queue taller than the screen is reachable while dragging.

## 0.2.29
### Changed
- Autonomy tiers: the strict tier's chat approve word is config `autonomy.go_phrase` (default `go push`), matched as the whole trimmed message, case-insensitive with inner spaces collapsed; a bare `go` no longer approves anything and falls through as a normal message (I-20261025-201). The strict refusal, the injected tier line and the owner notice name the phrase from config.

## 0.2.28
### Added
- Secrets never reach the chat (I-20261025-197): a content-based redactor (`src/core/secret-redact.ts`) runs on every tool result for Main and every subagent, on every notify post and in the new `neurastream redact` command; a token, key, password or any exact value from `~/.npmrc`, `.env…` files, `secrets.known_value_files` or credential-named env vars shows as `[REDACTED:<type>]`, whatever the file is named. Config `secrets.redact|known_value_files|extra_patterns|proxy`; `secrets.proxy: secretgate` adds secretgate as a second net on outbound traffic; `neurastream doctor` reports the redactor and proxy state.

## 0.2.27
### Added
- Owner page: the Now tab has a one-way "Tell Main" box for a text note and up to four images; Main receives the message with its images, and the "Sent today" list and image files expire after 12 hours.

### Changed
- Owner page: drag drops and the ↑ top/↑/↓ buttons send the reorder over fetch — the card stays where it was dropped, the ranks renumber in place, a 409 re-fetches the list — and the 20 s refresh swaps only the page body instead of a full reload; every POST redirect returns to the tab the owner was on, and the CSP gained `connect-src 'self'` (nothing else).
- Owner page: nothing reloads any more after the first load — answers, unlock/lock, tier buttons and the message Send POST over fetch and swap the page body in place (the server answers `{ok, sent, receipt}` JSON, a no-JS form post still gets its 303), the tab pills and other same-origin links fetch and pushState with the Back button working, and an unreachable server shows a tappable "Couldn't reach the page" line instead of a blank reload.

### Fixed
- Owner page: dragging a queue card to slot 2 now lands it at slot 2 — the drag placeholder always slid to the last card's slot before (I-20261025-187); the reorder receipt says "Moved to #N of open plans" so the page's rank is not confused with INDEX.md's line numbers.
## 0.2.26
### Fixed
- Provider retry-after values remain unchanged across rate-limit resume attempts; only the default wait doubles.

## 0.2.25
### Added
- Autonomy tiers (I-20261025-177): one owner setting, `autonomy.tier` (`strict` / `opinionated` / `full`, default `opinionated`), that the guards follow. The owner moves it with the whole chat message `tier <name>` (when `guards.chat_unlock` is on) or the phone page's tier buttons; it lives in `<queue_state>/autonomy-tier`, a protected path. `strict` caps Main's project-file changes at `autonomy.strict_edit_limit` (default 2) per `guards.main_window_min` minutes and refuses `git push` / `glab mr merge` / `gh pr merge` (through `sh -c`/`sudo` too) until the owner types `go` — one landing, valid `autonomy.go_minutes` minutes (default 10). `opinionated` keeps today's limits. `full` drops the edit cap and accepts `Priority skip: <plan> — Main: "<reason>"` (≥ 4 words) at the priority gate. Main's prompt names the tier (`autonomy: <tier> — …`), and no tier loosens the owner-only moves (guard files, phone page start, notify secrets, unlock, the tier setting itself).

## 0.2.24
### Added
- Published pages expire after `pages.keep_days` (default 15). `neurastream pages publish --keep` keeps a page; `pages list` shows `expires YYYY-MM-DD` or `kept`; expired files are removed on publish, list, and serve, and serve repeats that sweep every hour.

## 0.2.23
### Changed
- The owner page has the approved mockup look: a sticky top bar with pill tabs (Now / Queue / Agents / Spend, server-rendered, unknown falls back to Now) and the lock pill that posts the existing unlock/lock forms; a Today tile card on Now (needs-you count, 24 h list-price spend with sparkline and Main/agents split, agent runs with running/died counts and sparkline, open plans) from the new `nowStats`; the queue as plain-language rows (first 8 on Now with "Show all N ›", the full drag list on Queue); agent scores, incidents, merges/CI and machine health on Agents; per-model spend over 24 h on Spend. A plan whose answer is already in the owner inbox shows "You answered ‘yes' · 14:19 — Main is on it" with a change-answer link instead of the Yes/No buttons.
- Answers reach Main even when the question moved on: a plan whose WAITING was cleared (or that is complete) answers with "Already handled — Main cleared this question before your answer; your answer was still passed on." and lands in the owner inbox marked "(already cleared)"; only a plan unknown to the index is still refused. A second press of the same answer within 10 s is dropped in memory, so a double tap no longer sends Main a duplicate.

## 0.2.22
### Added
- `neurastream pages on|off|serve|publish|list` serves published static files from a systemd user unit on the tailnet, with owner-login authentication, safe direct-file serving, and doctor checks.

## 0.2.21
### Added
- Skill pack: `templates/skills/architecture-drilldown` (`SKILL.md`, `template.html`) is copied to `~/.agents/skills/` by `adapter install omp` when missing, kept when present, removed by `uninstall` only when byte-identical, and checked by `doctor`.

## 0.2.20
### Fixed
- Notify posts are serialized, retry Discord 429s once after the requested delay (capped at 10 seconds), batch fresh needs-you plans into one message, and post replies even when a session stop is blocked.

## 0.2.19
### Added
- Main's context annotates absolute provider reset times with the caller's local time; `quota.reset_pattern` selects timestamps and explicit zones in the message take precedence over `quota.reset_tz`.
- `neurastream traces bloat [<runId>|--since 24h] [--json]` (plan 20261024_0303): per-run model-call prompt sizes (usage input + cacheRead + cacheWrite, one row per call) with `prompt-bloat` findings — the first call over `traces.bloat.first_call_max` (default 150000), or any call over `ratio_of_limit` (default 0.8) × its model's `context_limits` entry (an open map; a model without an entry is not limit-checked). A failed request dump belongs to one run only: its window must cover the dump, its model must match, then the closest event at or before the dump wins; ties and dumps with no eligible run are listed once as unmatched (also in `--json`). Its report shows what filled the prompt — system / messages / tool groups by `traces.bloat.tool_group`, plus the five largest tools — and, when the run itself has no usage finding (its rejected call never wrote usage), the dump's error-response prompt size ("prompt is too long: 1172629 tokens > 1000000 maximum") becomes the flag with the dump as the named source; a dump stating no count flags nothing, and no size is guessed from bytes.
- `neurastream metrics report` ends with a weekly `Prompt bloat over N runs: K flagged, largest first call X tokens (<run>)` line over every run touched in the window (largest first call = the run's usage, else the matched dump's stated prompt), next to the provider-honesty line.
- `agent-ledger` gains a `tok/call` column: the run's prompt tokens ÷ its calls.
- `traces.bloat.aggregate_apis` defaults to `["cursor-agent"]`; aggregate turn-level usage is excluded from per-call bloat findings and the metrics largest-first-call value.
- `neurastream traces briefs [--since <N m|h|d>] [--json] [--report]` lists each spawn brief of Main's runs with its features (length, `file:line`, verify, phase, plan, budget, acceptance lines), its agent's waste and whether it was accepted; `--report` compares briefs with and without each feature. Brief text never prints. `traces.briefs` in the config sets the patterns and length buckets.

### Changed
- The `traces.bloat.tool_group` default is now `^_?mcp__([A-Za-z0-9]+)_`: this harness writes some MCP tool names with a leading underscore (`_mcp__zoho_mcp_…`), which the old `^mcp__…` default lumped into `builtin` instead of naming the group.

### Fixed
- The priority-watch golden test no longer flakes on a minute rollover between runs or the 5 s default timeout under load.

## 0.2.18
### Fixed
- A slash command typed while Main waited out a rate limit no longer cancels the wake-up before a turn starts.

## 0.2.17
### Changed
- A `Priority skip:` line no longer works with any reason: the only accepted form is `Priority skip: <plan> — owner: "<words>"`, and the quoted words (at least four, case- and spacing-normalised) must appear in an owner message recorded in the last 24 h — every Main prompt that is not a guard continuation or a harness notice is now appended to `<queue_state>/owner-messages.jsonl` (newest 50 kept). A higher plan that carries a `Waits on: <plan>` line for a plan still open in the index is not idle, so it does not block a lower spawn and needs no skip line; `Waits on:` lines are Main-only (plan-guard restores subagent edits that add or remove one). The skip log line keeps the owner quote.

### Added
- `neurastream traces efficiency <runId|--since 7d> [--json]` reports per-run tool-call waste and matched-rule counts; agent-score adds the `Calls/acc` and `Waste` board columns, and `score.waste_weight` (default 0) weights the wasted-call fraction in ranking.
## 0.2.16
### Fixed
- Session timestamps were read 1 h early in summer time.

## 0.2.15
### Added
- Provider-honesty rules (plan 20261024_0302): `model-swap` (announced model vs the model/provider assistant messages show, fallback resolutions included), `odd-response-id` (a present responseId vs `traces.provider.id_patterns`; a missing id is not checked), `unoffered-tool` (calls nothing in the allow-list, the request's own tool list or a result other than an unknown-tool refusal backs — a guard-refused call of a real tool is not flagged), `phantom-output` (billed output tokens for a message that wrote nothing; aborted or errored streams are not judged) and `cost-mismatch` (`model_usage` cost beyond ±20% of `traces.provider.prices`, $ per million tokens, either direction). `neurastream metrics report` ends with a weekly `Provider honesty over N runs: …` line. The `traces.provider` maps are open: an empty object in the template accepts your keys, and an assistant message with no content now parses as an empty-text event so phantom output is visible.

## 0.2.14
### Added
- `neurastream traces actions <runId|--since 24h> [--json]`: flag suspicious tool actions in a run's trace — reads of secret paths, network commands to hosts not on the allow list (exfil-shaped ones are high), writes outside the work roots or into deny paths, and `curl … | sh`. Every list lives in the new `traces:` config section. High findings become `suspicious-action` incidents; evidence is masked and capped.
- Owned-product read rule: a subagent run reading files of another owned product (`traces.owned_repos`; installed copies under `node_modules` and global installs included) while its final report says `Findings: none` becomes an `unreported-finding` incident (source `traces`) and records an `agent-score penalty` event for that agent on the plan.
- Live traces wiring: right after an allowed subagent Progress edit, the adapter parses the sub's own session file and folds its high suspicious tool actions as `suspicious-action` incidents, and — when the new Progress bullet claims `Findings: none` — the cross-product reads hidden behind that claim as `unreported-finding` incidents with the agent-score penalty; the verified bullet replaces the final-text check. Detector failures are logged, never thrown, so a broken detector cannot break the edit.
- Cross-run claim backing (`neurastream traces claims`, INCIDENT I-20261025-23): a Main run's claim that cites a subagent result — a test count, a fail count, an exit code — is no longer unbacked when only the subagent's own session shows it. The CLI also checks the toolResult text of the subagent runs under Main's session dir and reports the match as backed `subagent:<name>`; claims no related run shows stay unbacked.

### Fixed
- A subagent's Progress entry that quoted `Findings: none` mid-text (e.g. in its resume steps) and ended with its real `Findings:` items had the quoted text read as its findings: the resume steps after the quote were split on `;` into bogus agent-finding incidents (24 on 2026-10-25). The guard now reads the value after the entry's last `Findings:`.
- `neurastream adapter install omp` broke a config.yml whose `guards:` section had no `protected:` key: it inserted the adapter paths as bare `- "…"` items before `ledger_command`, so the YAML no longer parsed. The overlay now always writes them under their own key — an empty `protected: []` becomes a block list, an existing block list gains them under its header, a missing key is added at the top of `guards:` — and refuses a flow list with items instead of adding a second key.
- A Main turn that ended on a provider rate limit was re-asked straight into the limit: at 02:07Z the stop guard re-prompted three times within 4 s (every retry hit `429 … retry-after-ms=731000` again), then allowed the stop and posted nothing, and nothing resumed Main — 3h20m idle before the owner noticed. The stop guard now recognizes a rate-limited turn end (`guards.rate_limit.patterns` on the error text), allows the stop without touching the idle-stop counters or the normal stop rules, posts `⏳ Main is rate limited by its provider until HH:MM (local); it resumes on its own.` once per episode, and arms exactly one resume timer (a longer retry-after or a second limited turn doubles the wait, clamped to `max_wait_s`, plus `slack_s`) that hands Main a new turn with "continue the queue where you stopped" when the wait is over; the owner's own message cancels it, and a rate-limited deferred hand-back arms the timer instead of logging "no reply text".

## 0.2.13
### Changed
- The owner page is rebuilt for one-handed phone use (design: `docs/owner-ui-design.md`): a sticky status strip with the amber needs-you count and working/CI/disk signals that turn red only when something is wrong; each open `WAITING on owner:` plan is a card with its `#` title, the ask in plain words, the goal folded into a Background block and named actions ("Yes, go ahead", "No", "Reply…") whose answer lands as a one-time receipt ("Sent to Main · 08:12"); running/waiting agents as rows; queue (one flat ranked list, see Added), merges/CI, incidents, agent scores (a real table) and machine health as closed details blocks with count chips; and a sticky bottom bar for the guard unlock that explains itself, with the exact config line, when `guards.chat_unlock` is off. The meta refresh is gone: an inline script reloads every 20 s only while no field has focus or text and keeps `<details>` open state in `sessionStorage`; every GET sends a per-response `Content-Security-Policy` with the inline script's nonce. Unlock/lock refused because `chat_unlock` is off now redirect to the page (receipt + bar explanation) instead of a bare 409. Page data (typed rows per source) is separate from rendering, so `bun scripts/ui-preview.ts <out.html>` renders a fixture preview without a server.

### Added
- `INDEX.md` order is priority: the queue summary is one flat ranked list in index order (`N. <file> [flags] <goal>`, rank 1 = the top line; per-repo cancelled counts move to one footer line), and the spawn guard refuses a spawn on a plan while a higher plan is idle (open, not waiting, not awaiting merge, has an unticked phase) and unstaffed, unless the brief carries `Priority skip: <plan> — <why>` with a non-empty why. Staffing comes from `staffing.json` (each plan's newest spawn's task names) matched against omp's running job labels; without job info (CLI `neurastream guard spawn`) the gate logs `PRIORITY unknown jobs` and lets the spawn through. `Priority skip:` lines no longer make the skipped plan a spawn target. The managed AGENTS.md block states the rule.
- Queue reorder by drag and drop on the owner page: the queue is one flat list in `INDEX.md` order (rank number + repo chip per card); each card has a pointer-events drag handle (touch and mouse, no HTML5 drag API) plus "↑ top"/"↑"/"↓" buttons, and a drop POSTs `/reorder` with the full new order, the order the page was rendered with and the moved plan. The server reuses the /answer auth; it refuses an order that is not exactly the index's plans (400) or a page stale against the current `INDEX.md` (409), rewrites `INDEX.md` atomically (temp file + rename, every comment and blank line stays attached above the plan that follows it), appends one `reorder` record to the owner inbox (Main gets "Owner moved … from #1 to #2 … INDEX.md has the new order") and confirms on the page with "Moved to #2 · Main sees it next turn".
- `neurastream traces claims <runId|--since 24h> [--json]`: check what a run's final report claims (test counts, exit codes, commit SHAs, heavy-run labels, changed paths) against what the same run's tool output actually shows; anything nothing backs becomes a `claim-unbacked` finding. A SHA only counts when the git command whose output printed it is the call the run itself made (results pair with their own tool calls), paths must end in a real file extension (dotted API symbols and session-UUID fragments are not files), and files agents wrote through the shell (redirect, heredoc, `tee`/`touch`/`cp`/`mv`) back changed-path claims like edit/write calls do.

### Fixed
- Queue reorder worked only while the index listed open plans alone: `POST /reorder` compared the posted `order` (exact set → 400) and `before` (→ 409) against every `INDEX.md` line, so a `Status: complete` plan kept in the index while awaiting merge made every drag answer 400 and the page ranks differed from the file ranks. It now checks against the open plans the page renders (the same list as the queue cards), rewrites only the open slots — each open plan moves with its attached comment/blank lines, non-open lines keep their slots, a path listed twice keeps both lines — and the inbox `from`/`to` are 1-based ranks in the open list.

## 0.2.12
### Added
- "Needs you" pings: when a Main turn ends with an open plan whose `WAITING on owner:` line has not been pinged before, neurastream posts `🔔 Needs you — <plan title>: <question>` (plus the `neurastream ui` phone-page link when `ui.enabled: true` and the machine's MagicDNS name is known) to the configured Discord/Slack webhooks; and when the guard refuses a Main tool call because it touches a protected guard file, it posts `🔓 Main needs an unlock to continue (<file>). Tap "unlock N" on the phone page.` at most once per 30 minutes. Deterministic, no model call, Main session only, fire-and-forget; each waiting question posts once until its line changes or disappears (keys remembered in `<queue_state>/notify-waiting.json`), and every decision logs one `notify: needs-you posted|skipped (<why>)` guard-log line.
### Fixed
- Chat notify missed most real hand-backs: omp fires `session_stop` BEFORE `agent_end` and skips it entirely while an async job (subagent, background bash) is pending, and the adapter read the reply from the session file, so it posted the previous turn's reply or nothing. The adapter now takes the reply from the event itself — the stop's `last_assistant_message` (falling back to the last assistant entry of `messages`) and the `agent_end` `messages` — and posts at an allowed `session_stop` and at a `willContinue: true` `agent_end` whose last assistant message ends with a `stop` reason, text and no tool call (the deferred hand-back). Still once per distinct text, never for a subagent, never on a blocked stop; every notify decision now logs one guard-log line `notify: posted|skipped (<why>)`.

## 0.2.11
### Fixed
- Tapping unlock or lock on the owner page did not tell Main; the owner had to say it in chat. The page now writes an `unlock`/`lock` record to the owner inbox, and Main gets it as a user message ("Owner unlocked the guards from the phone page for 5 min (until 01:12)…"). The inbox also understands a `reorder` record for the coming drag-and-drop queue.

## 0.2.10
### Fixed
- The owner page answered 403 to the owner's own phone: the real `tailscale whois --json` reader parsed only the first stdout line (`{`) and looked for the login under `User` instead of `UserProfile`, so every peer's login was empty. It now parses the whole output and reads `UserProfile.LoginName`.

### Added
- `neurastream ui on --login <tailscale login> [--port N]` and `neurastream ui off`: one command instead of the hand-rolled cp + systemctl recipe. `on` writes `ui.enabled: true` and `ui.owner_login` (and `ui.port` with `--port`) into the user config — line-based, every other line of the file kept byte-for-byte, nothing written if the edited file would not load — copies `templates/systemd/neurastream-ui.service` to `~/.config/systemd/user/neurastream-ui.service`, runs `systemctl --user daemon-reload`, `enable` and `restart`, and prints the phone link `http://<MagicDNS name>:<port>`; the login is checked against the tailnet's logins (new `logins()` Tailscale call, `tailscale status --json`) and a tailscale failure only prints a warning, never refuses. `off` runs `systemctl --user disable --now neurastream-ui` and sets `ui.enabled: false`, keeping `owner_login`. Both stay refused to agents like every `neurastream ui` command.

## 0.2.9
### Fixed
- `neurastream ui` (and the `neurastream-ui` user unit) exited with code 0 about 90 ms after starting, so the owner page was never reachable: the CLI exits with the command's return code, and `runUi` returned right after starting the server. Serving now never returns; the process runs until systemd or a signal stops it.

## 0.2.8
### Added
- Owner phone page (`neurastream ui`, off until `ui.enabled: true`): one server-rendered page over Tailscale — plans waiting on the owner with answer buttons, guard unlock/lock, running agents, the queue, recent merges/CI, open incidents, agent scores, machine health — bound to the tailnet address only. A request is served only to a tailnet peer whose `tailscale whois` login equals `ui.owner_login`, and only with a Host header naming this machine (tailnet address or MagicDNS name from the new `dnsName()` Tailscale call, `tailscale status --self --json`) with the served port — checked on every request before whois, with the POST Origin matched against it, so DNS rebinding gets a 403. Answers append to `<queue_state>/owner-inbox.jsonl`; unlock/lock reuse the chat-unlock core function and log `UNLOCK ui source=ui:<login> minutes=N`. The omp adapter delivers each record once to Main (turn end and a 15 s idle poll, cursor in `<queue_state>/owner-inbox.cursor`; subagent sessions never deliver). Guards refuse agent writes to the inbox and cursor and refuse agent commands that start the page (`neurastream ui`, `systemctl --user start/restart/enable` of `neurastream-ui`). `neurastream doctor` checks `ui.enabled` against the login and a silent tailscale; README "Owner page" has the details.

### Fixed
- Subagents at their call cap can read their own plan file (with or without selectors) and edit its `## Progress` section (INCIDENT I-20261024-27); other file reads and edits remain refused.
- Main's edit window counts only actual project-file modifications from successful tool results and ignores quoted redirect syntax inside shell commands (INCIDENT I-20261024-28).
- `agent-score accept|diagnose|penalty|validate` requires a positional agent name and rejects a missing agent or unknown flags with exit 2 and the usage line (INCIDENT I-20261024-29).

## 0.2.7
### Added
- Chat unlock (`guards.chat_unlock`, default off): the owner's whole chat message `unlock` / `unlock N` / `lock` (trimmed, case-insensitive; N clamped to 1..`guards.unlock_minutes`, `unlock 0` and partial matches like "please unlock 30" do nothing) moves the guard unlock file the same way a terminal `touch` does — `unlock N` backdates the mtime so the existing window closes after exactly N minutes. Only two paths reach it: the omp input event with source `interactive` in the main session, and a collab guest prompt from a peer with write access (the `collab-prompt` custom message, seen on the `context` event; replays of the same message act once, stale ones not at all). Model output, tool results, machine prompts (`before_agent_start`), non-interactive sources and subagent contexts never unlock. Every applied unlock/lock is logged to `paths.plan_guard_log` as `UNLOCK chat source=<interactive|collab:NAME> minutes=N` / `LOCK chat …`, the protected-file refusal names `unlock 30` in chat when the flag is on, and the managed AGENTS.md block documents it.
- Chat notify (Discord and/or Slack): when a session stop hands the turn back to the owner, the adapter posts Main's final reply to the configured channels — deterministic, no model call, once per distinct text, never for a subagent session, never on a blocked stop, never delaying the stop decision (5 s timeout per chunk, one attempt, one guard-log line on failure). The webhook URLs live in secret files only the owner can touch; `notify.discord_webhook_file` / `notify.slack_webhook_file` (default "", off) hold their paths and `notify.prefix` labels the post. The guard refuses every agent's read of a secret file, its directory, or a glob over it — unlock or not — and the neurastream config file and the secret files need the owner's unlock to change. `neurastream doctor` reports a secret file readable by group/others, a raw webhook URL in the config file, or a secret file next to config.yml, and warns about a configured file that is missing. `neurastream notify test` posts one line to every configured channel and exits 1 when one fails.

### Fixed
- tests/guards-scope.test.ts no longer writes into the real guard log (INCIDENT I-20261024-26): the child `neurastream guard` CLI got the temp HOME, but the copy of process.env then put the real HOME back.

## 0.2.6
### Fixed
- `deny-path` catches file writes done through interpreter code (INCIDENT I-20261024-24): a refused subagent could still write or remove denied files with `python3 -c` / a `python3` heredoc / `ruby -e` running `Path(…).write_text()`, `open(…, "w")`, `os.remove/rename/replace/unlink`, `shutil.*`, `.writelines()`, `File.write`, `rmSync` or `appendFile`. These code-write forms are one shared list (the code parts of queue/lib.ts `MUTATING` plus `File.write`) used for both shell command targets and `eval` code, and heredoc bodies are kept as their interpreter segment's code — a heredoc to `cat` is still prose. Reading a denied file (`open('x')`, `Path('x').read_text()`) and writes outside the deny globs stay allowed.

## 0.2.5
### Added
- Per-spawn call budget: a `Call budget: <N>` line in a `task` brief (the task's own text, or the shared `context`; the task's own line wins) gives that run a hard stop at N calls — warning at N − (`guards.sub_max_calls` − `guards.sub_warn_calls`), floored at 1 — instead of the global warn 90 / stop 100, and the ledger's OVER-BUDGET flag uses the same N. The spawn is refused when N is outside 10..`guards.sub_max_calls_cap` (new config key, default 200, must be ≥ `guards.sub_max_calls`) or the task has no `name` (the budget is keyed by it, stored as `<queue_state>/spawn-budgets.json`). A task without the line keeps the global values. brief-lint accepts the line as the brief's call-budget rule.

## 0.2.4
### Fixed
- brief-lint no longer fails a plan on paths from finished work. When the file has a `## Phases` heading, the path check scans only the live parts — the header lines, Goal, Forbidden, Blockers, unticked phase lines and Done check. Paths in ticked phase lines and in the history sections (`## Code read by Main`, `## Progress`, `## Background`) cite worktrees removed after their phases landed and are skipped; a plain brief without `## Phases` is still checked whole.

## 0.2.3
### Fixed
- Plan blockers no longer leak across worktrees of one repo (the 0.2.0 one-index regression). With every plan file living in the main checkout, `planCovers` fell back to "same repo", so the union of all open plans' blockers ran on every worktree of that repo: a subagent working in its own plan's worktree was refused by the `deny-path` rule of a different open plan. A path whose git worktree top is another open plan's `Worktree:` is now covered only by that plan (plus plans whose `## Applies to` lists it); paths in the main checkout and in worktrees no open plan names stay covered as before.

## 0.2.2
### Fixed
- The spawn guard did not see lettered sub-phases (`- [ ] P4a …`): a plan whose only open phases were `P4a`–`P4e` was refused with "no unticked phase left". Phase ids now include one trailing letter.

## 0.2.1
### Fixed
- `neurastream queue migrate` resolved repo-relative lines of an old repo `INDEX.md` (`docs/plans/x.md`) against the current directory instead of that repo, so the main index got wrong plan paths. They now resolve against the repo.

## 0.2.0
### Added
- Plan-guard requires a `Findings:` line in every `## Progress` entry a subagent adds to a plan: `Findings: none`, or one item per finding (bug, workaround, improvement — any repo) with `file:line` evidence, items separated by `;`. An edit that adds an entry without the line is refused and the file restored. Each finding item of an allowed edit becomes an incident (source `findings`, kind `agent-finding`, evidence = plan path + agent); the same item text again dedupes into the open incident, and `Findings: none` records nothing. Main's own entries are unaffected. (The penalty for a false `Findings: none` needs the trace scan and is not part of this.)
### Changed
- The queue is one file (incident I-20261024-7): the main index (`paths.queue_index`) lists plan files, one absolute path per line; the per-repo `INDEX.md` files are gone. A plan file must live in a main checkout, never in a linked worktree, and two open plans may not name one worktree — `queue-check` reports both. Release as 0.2.0 (queue format change): run `neurastream queue migrate` once, it folds the old repo `INDEX.md` lines into the main index, deletes them and is idempotent; plans still inside a worktree are reported, not moved. `neurastream doctor` flags a main index that still lists repo directories.
### Fixed
- queue-close removes the plan's worktree after a successful close only when it is clean and its branch landed, with a plain `git worktree remove` — never `--force`, no `rm -rf`, no docker fallback. A dirty, unmerged or unremovable worktree and the repo's main checkout are kept and the reason printed. Branches leave only via `git branch -d`: when git cannot see the merge (a stale upstream hides the landing), the branch stays. The uncommitted-work stash and the queue-archive branch copy are gone — what is kept is kept in place. The done check for a missing worktree runs in a throwaway shared clone instead of a registered worktree; a scratch the check dirtied is kept, never force-removed.

## 0.1.28
### Fixed
- The relaunch is requested only at a run's real end (incident I-20261024-4). A tool result mid-run no longer writes `relaunch.json` and shuts the session down while Main keeps working; while a relaunch is pending, every later terminal run end calls `shutdown()` again, because omp 18.11.1 re-runs its deferred exit check only then.
- A relaunch omp does not exit falls back to an in-process rollover. If omp still has not exited `rollover.exit_grace_s` seconds (default 20, new config key) after the request, the adapter rolls over in the running process — fresh session, handoff, the owner's typed messages included — instead of leaving a dead UI that swallows every message. A real shutdown cancels the fallback.
- The launcher says what it is doing (`neurastream: starting a new session from the handoff (collecting state, about a minute)…`) and removes `relaunch.json` only after the handoff message is built, so a kill during main-start no longer costs the owner's messages. A fresh `neurastream main` with no message of its own continues an interrupted rollover whose request is at most an hour old.

## 0.1.27
### Fixed
- An upgrade while the launcher runs no longer crashes it (incident I-20261023-6). A relaunch request left after an upgrade goes to a fresh launcher from the installed package, so the handoff is built with the new code. Version helpers live in `src/adapters/omp/package-root.ts`.
- A main-start failure during a rollover no longer stops the launcher. The handoff carries a `main-start failed during the rollover (…)` line, and the note still reaches the next run.
- An incident planned before its fix ships becomes FIXED when the plan that cites it closes. A plan that names an incident several times records it once.

## 0.1.26
### Fixed
- quota-reset prints the local zone abbreviation from `date` (CEST, CET, CST) like the original glm-reset, where Intl's US-only short names printed GMT+2 on non-US hosts; CI re-runs the golden and quota-reset tests under Europe/Berlin on both OSes.
- `neurastream incident plan` finds the repo of a plan at any depth (it walks up to the folder holding INDEX.md), so plans under `docs/plans/immediate/` are accepted instead of refused as "not listed in …/docs/INDEX.md".

## 0.1.25
### Fixed
- Runs on macOS. main-start no longer crashes reading `/proc/loadavg` (incident I-20261023-3). machine-guard reads load, memory, swap, disk and processes with macOS tools. tmp-snapshot runs without `ionice` or GNU `date`. queue-close finds worktrees behind symlinked paths (`/tmp` → `/private/tmp`).
- heavy-run holds its lock for the whole command. Before, it took the lock and dropped it at once, so two heavy-runs overlapped. Locking now uses `flock(2)` through `bun:ffi`, so the external `flock` program is no longer needed. machine-guard's heavy-lock line and lock check use the package's own `heavy-run --status`.
- The subagent guard refuses only shell commands that run queue-close or queue-cancel (including `sh -c`, `$( )` and backticks), not commands that merely name such a file.
### Added
- `neurastream agents list|allow|deny` edits the spawn allow-list (`## Allowed` in notes/subagents.md). allow and deny count as writes to that protected file.
- `neurastream init --allow a,b`, or a one-time prompt on a terminal, sets the allow-list.
- `quota-reset "<time>" [--tz <zone>]` replaces glm-reset (config section `quota:`; works on macOS).
### Changed
- A config with `glm:` still loads (as `quota:`), and `pm:` is ignored. Each prints a notice in `doctor` and main-start.
- brief-lint applies the method-read rule only when `brief.method_marker` is set. The "`find` is broken" and coverage Probe rules are gone; add your own through `brief.repo_rules`. Default `heavy_marker` and `heavy_path`: `heavy-run`.
- CI runs the suite on macOS as well as Linux.
### Removed
- pm-fail-facts and the `pm:` config section; the unused herdr reporter.

## 0.1.24
### Security
- The public package no longer ships personal machine data. Neutral defaults in `templates/config.yml`, one neutral pin example instead of 18 personal pin files, help texts and queue template without personal remotes/paths, `docs/config.md` rewritten, `docs/inventory.md` deleted. npm identity (license, repo URLs) kept.
- `src` is config-driven: the repo-specific init special case and brief-lint rules moved to `brief.repo_rules` in config (default empty).
- New guard test `tests/no-personal-markers.test.ts` fails the suite if a marker reaches the shipped set.
### Added
- `neurastream uninstall [--purge]`: inverse of install + init. Removes bins pointing into the package, the omp plugin copy, template-identical pins; strips the managed AGENTS.md block keeping personal lines. `--purge` also removes config + agent_dir state (listed first, requires `--yes`, refuses outside `$HOME`).


## 0.1.23
### Added
- `templates/AGENTS.md` ships the neurastream orchestrator rules as a managed block. `adapter install omp` writes it into the live `~/.omp/agent/AGENTS.md` between markers, keeps every line outside them, and `doctor` reports `stale:` or `missing:` for the block.
### Changed
- The edit limit Main sees in each prompt comes from `guards.main_edit_limit` and `guards.main_window_min`, not from the rules text.
### Fixed
- `doctor` reports an absent bin as `missing:`, not `foreign:`.

## 0.1.22
### Added
- Progress trim: when Main ticks a plan phase, Progress entries beyond `queue.progress_keep` (default 6) move to `<plan dir>/archive/<name>-progress.md`; `queue-trim <plan> [--keep N]` does the same by hand.
### Fixed
- The plan-read guard refuses only new plan-read problems, and the cite scan skips the Progress section (incident I-20261023-14).
- Machine prompts (guard and rollover text sent as user messages) are not owner corrections, so they no longer count as owner messages or corrections in metrics (incident I-20261023-11).

## 0.1.21
### Fixed
- The edit-window guard no longer counts heredoc bodies (`python3 - <<'EOF'` prose) or punctuation-only redirect targets (`>,`) as project-file writes, so plan text no longer shows up as changes to files such as `<cwd>/,`.

## 0.1.20
### Fixed
- A pending rollover wins over the stop guard: `session_stop` reads the rollover state before `checkStop`. In `ready` and `wait-jobs` the stop is allowed (no queue, incident or cancel block and no "spawn an agent" text), and in `need-note` it is blocked by the note request only.

## 0.1.19
### Fixed
- The rollover request after a neurastream update says "a new neurastream version is installed (…)" instead of claiming the session grew past `rollover.max_session_mb`.

## 0.1.18
### Fixed
- Session rollover has one owner while a relaunch is pending: under neurastream main the owner's messages join the pending handoff (no second session, no stale relaunch) and `/main-rollover` is refused there; a second `/main-rollover` adds its text to the rollover in progress; `ready` refuses new subagent spawns like the other pending states.

## 0.1.17
### Fixed
- queue-close judges the real upstream default branch (local-path origin chains are followed and the default is fetched), keeps a plan worktree that is on another branch, falls back to docker chown and `worktree prune` when git cannot remove a worktree, and runs the done check in a temp worktree of that base when the plan worktree is missing or kept.

## 0.1.16
### Added
- Incidents: bugs this system finds in itself are written to `<paths.queue_state>/incidents.jsonl` and the guards push Main until each open incident has a plan or a recorded dismissal. Sources: real-time detectors (D1 ledger contradiction, D2 tool crash, D3 guard-block loop, D4 owner correction) at Main's prompt and after each Main bash result — D2/D4 on every event, D1/D3 at most once per `incidents.scan_interval_sec` (default 120) — a once-a-day M1-M5 regression check (`incidents.daily_worse_pct`, `incidents.daily_floor`), the weekly report's worst metric, and `neurastream incident add`. While incidents are open, every Main prompt lists them, spawns and bypass launches are refused unless the brief names a plan citing `INCIDENT <id>`, and the stop is gated. `neurastream incident plan/dismiss` records the resolution; a plan citing `INCIDENT <id>` must have a fail-before phase (its regression test has to fail on the old code), and closing such a plan records `fixed` for each id. `neurastream metrics report` gained M6: incidents opened / planned / dismissed / fixed and the median hours from open to fixed. Detectors read Main `wait` toolResults as finished results too.

## 0.1.15
### Fixed
- agent-ledger: a helper whose session ends on a final answer (last assistant message `stop`/`end_turn` with text, no `yield`) shows `done` instead of staying `RUNNING`, so it no longer trips `agent-ledger --cap` with a phantom `OVER-BUDGET`; `MAIN` sessions keep today's rule.

## 0.1.14
### Fixed
- Main rolls over even when the running plugin is older than the installed package: at every turn end the adapter re-reads the `package.json` it was loaded from, a different or unreadable version counts as over the rollover threshold, and the note request names both versions.
- A handoff note that is no longer fresh (it expired while own jobs ran) is asked for again — exactly once per expired note — instead of leaving the rollover stuck.
### Added
- While a rollover is pending (no fresh note, or own jobs still running), Main's `task` spawns are refused until the running jobs finish and the session rolls over.
### Changed
- `neurastream metrics report` groups every `open: <plan list>` guard-block reason into one `open: <list>` key instead of one key per list.

## 0.1.13
### Security
- GitHub Actions in `ci.yml` and `publish.yml` are pinned to full commit SHAs (tags kept as trailing comments) and a new `bunfig.toml` sets a 7-day `minimumReleaseAge` install cooldown: a moved tag or a fresh malicious release can no longer reach the `id-token: write` publish job or a local install.
### Added
- Self-metrics: `neurastream metrics report [--days N]` compares this window with the previous one (M1 cost per merge, M2 idle calls, M3 CI tries, M4 owner corrections, M5 guard blocks), writes `<notes>/metrics.md`, and marks the worst change. `metrics ci`, `metrics false-alarm` and `metrics rule` record CI tries (via `metrics.ci_pipelines_cmd`), guard false alarms and the owner's rule decisions. main-start shows the report as due when it is missing or older than `metrics.report_days`.


## 0.1.12
### Fixed
- Fixed: blockers judged words, not actions. `no-push` refused any command containing "push" (commit messages included), `deny-path` treated every word of a shell command as a path (`git diff uv.lock` was refused), and `deny-command` matched heredoc bodies and quoted text. Blockers now judge the command that runs and the files it writes; `git push`, `rm uv.lock` and `echo y > uv.lock` stay refused.

## 0.1.11
### Fixed
- A `neurastream main` relaunch ran on the default model and wrote its session outside `--session-dir`: it got only the handoff, not the first run's flags. A relaunch now keeps the first run's flags and drops only the first message and the session-picking or one-shot flags (`-r`, `-c`, `--restore`, `--goal`, `-p`, …).

## 0.1.10
### Changed
- Rollover threshold default `rollover.max_session_mb` is 5 MB (was 10). Existing config files keep their own value.
### Added
- `neurastream main` runs omp under a launcher: a session over the rollover threshold rolls over automatically once its handoff note is written and no own jobs are running. The launcher starts a fresh omp with the handoff as its first message; nobody has to type. Plain `omp` keeps the owner-message path. Handoffs over 100000 bytes are written to a file the first message points at.
### Fixed
- The rollover note sat in the protected queue state dir, so Main could not write it without the owner's unlock. Main may now `write` a `.md` directly in `<state>/rollover/`; subagents, shell writes and every other state file stay protected.
- The note request reached Main only on turns started by a prompt; turns started by a finished job never saw it. The request is now sent at turn end and starts a turn itself.

## 0.1.9
### Changed
- README rewritten for a public audience (what it is, what each part enforces, requirements, install, develop); package metadata adds keywords, homepage, bugs and `engines.bun`. No code changes.

## 0.1.8
### Fixed
- Session rollover froze omp for about 90 s: `main-rollover` ran the six `main-start` children with `spawnSync` on omp's only thread. The command now shows a notice at once and gathers main-start asynchronously; the `main-start` CLI output is unchanged.
- `agent-ledger` parsed every session file under the sessions dir before filtering by age (about 45 s for `--hours 12` on a 12 GB sessions dir). Files older than the window are now skipped unread.
- `agent-ledger --cap` counted every RUNNING or WAITING agent as using a provider slot, so agents whose sessions had died hours earlier could still make a provider FULL. An agent with no write for `ledger.idle_not_live_min` minutes (default 60) is now left out of the count and listed on a `NOT LIVE` line.

## 0.1.7
### Fixed
- `wip-check` no longer crashes on a linked worktree under a work root (git prints its common dir as an absolute path; it was joined onto the repo path), and lists unlanded branches with equal commit times in the same order as the original. `main-start` showed "wip-check gave no summary" because of the crash.
- `scripts/cutover.sh`: the plan picker's sed works on GNU sed; the before/after capture ignores finished agent-ledger rows that age out of the 12 h window during the run and the owner-hold reason the queue summary now shows.

## 0.1.6
### Fixed
- Cutover on a machine whose queue lives under `~/.omp/agent` no longer points the package at an empty `~/.config/neurastream/INDEX.md`: `neurastream init --agent-dir <dir>` keeps the index, notes, blockers, CANCELLED and unlock under `<dir>` and leaves `<dir>/queue/` to the adapter; `scripts/cutover.sh` passes `--agent-dir ~/.omp/agent` when `~/.omp/agent/INDEX.md` exists.
- `scripts/cutover.sh`: the HOME listing skips dirs the owner cannot read (rootless container storage); the before/after capture ignores idle-minute counters and lints the first plan the queue lists instead of any file under `docs/plans`.

## 0.1.5
### Fixed
- Process storm (fork bomb) under omp: auto-close and main-start ran `process.execPath <pkg>/src/cli/main.ts …`. Inside omp, `process.execPath` is the omp binary, so each close started a new omp session that loaded the plugin and auto-closed again, until memory ran out. Both now run the package's own executables (`bin/queue-close`, `src/cli/main.ts`). Regression test fakes `process.execPath` and checks it is never called.
- The idle-stop spin guard reset on the guard's own stop continuation, so a model that only replied text was nudged forever. Continuation turns now keep the streak.
- Main can no longer rewrite a plan file through the shell (`cat > plan`, `sed -i`): that route skipped Main's plan-text checks. Plans change through edit/write.
- One load route: `install` no longer links the extensions dir (plugin only) and removes only a stale symlink there; `doctor` lists the plugin link.
- Guard parity for the installed package (P8).
### Added
- `scripts/omp-sandbox-session-test.sh`: isolated real-omp session test (sandbox HOME, nine checks C1-C9, reaps its omp processes, refuses low memory, watchdog on process count/memory, no live `~/.local/bin` on the model's PATH).

## 0.1.4
### Fixed
- Release 0.1.3 was never published: its CI went red on GitHub runners only. `rollover-omp.test.ts` runs the omp adapter in-process, which writes `QUEUE_*` into the test process env. When bun ran that file first, the guard children in the guard tests inherited the runner's default `QUEUE_AGENT`, which beats the sandbox config, so 4 refusal tests saw "allowed". The guard tests now drop inherited `QUEUE_*`, and the rollover test restores what it wrote. A regression test simulates the leak. 0.1.4 ships everything listed under 0.1.3.

## 0.1.3
### Added
- Main reads the code for its plans: the omp adapter logs every file Main reads (Main read log; `touchedPaths` now applies `cd` left to right). Main's plan text must cite code it read within `plan_read_max_hours`. Plans stamped `20261021_0100` or later need a `Code read by Main` section (queue-check).
- Spawn guard: a brief must name an unticked phase of an open plan; research spawns for a plan are refused (Main researches its own plans).
- Session rollover: when Main's session file grows past `rollover.max_session_mb`, Main writes a handoff note, waits for running jobs and the owner's next message, then continues in a fresh session. Manual `/main-rollover` command. Rollover config and events are documented in the README "Session rollover".
- Owner holds come only from plans: the queue summary, compaction and handoff carry each plan's `WAITING on owner:` line, never holds from carried session notes.

## 0.1.2
### Added
- `agent-score validate <Agent> --plan <plan.md> --phase <P> --evidence <report.md> --section "<heading prefix>" [--weight N] [--rework] [--note T]`: score a validation phase (checks/tests ran, report section written, no commits). Records one `type: "validate"` jsonl line only when every guard holds: the plan's phase line is ticked `- [x]` (weight from its `difficulty: N`; `--weight` overrides), the evidence file has a heading starting with `--section` where the prefix ends at end-of-line, space or `(` (`## CP` matches `## CP (P5, ...)`, not `## CPX`) and its body to the next same-or-higher heading is non-blank, the body cites verbatim at least one `paths.heavy_log` `END   <Agent> | <label> | exit <n>` label run by that agent (the cited labels are recorded), and no earlier `accept`/`validate` covers the same agent+plan+phase. Any failed guard exits 1 with the reason and records nothing.
- Ranking board: column `Accepted (diag)` is now `Accepted (diag/val)`, cells `N (d/v)`; `validate` adds points and first-pass counts like `accept` (unless `--rework`).
