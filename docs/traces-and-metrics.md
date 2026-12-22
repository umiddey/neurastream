# Scoring, Trace Audits, Metrics, Incidents, and Rule Tuning

## Scoring and ledger

- **`agent-ledger [--hours N] [--cap]`**: Reports tokens, prefill `tok/call`, cost, state, and exit reason per run. `--cap` refuses spawns when a provider already runs `ledger.max_running_per_provider` (default 2), when a run is `OVER-BUDGET` (unless `--incident <id>`), or when a priority plan is unstaffed (unless `--priority`).
- **`agent-score`**:
  - `agent-score accept` awards points only for commits Main accepted, weighted by phase `difficulty: N`, ranked per dollar and per hour.
  - `agent-score validate <Agent> --plan <plan.md> --phase <P> --evidence <report.md> --section "<heading>"` scores no-commit validation phases backed by a ticked phase and a matching `heavy-run` log record.
  - `agent-score gate` recommends an agent respecting `ledger.prefer` when set, otherwise by score.
  - `agent-score pairs [--days N]` prints the results of model comparisons per model pair: wins with a 95% Wilson interval, ties, voids, undecided trials, possible leaks, cost and served model. A missing transcript prints `unknown`. Reviewer cost is not included.

### Model comparisons (`neurastream spawn compare`)

Two implementers do the same task, and a reviewer who does not know the models picks one patch. You need two open plans with the same text from the first section to `## Progress`, each with its own clean worktree and branch at the same commit.

1. `spawn compare start --id t1 --agents <a>,<b> --plans <p1>,<p2> --phase P1 --brief-file <file> --calls 200 --trust tests/a.test.ts` starts both arms. `--calls` is the total for both. `--trust` lists the files that decide the check; an arm that changes one is refused. Add `--dry-run` to only see the problems. The same command again shows the state and starts only an arm that never started.
2. `spawn compare judge --id t1`, after both arms ended and committed, runs the done check on each commit and writes the packet with patch A and patch B. Give the packet to a reviewer.
3. `spawn compare verdict --id t1 --packet <sha256> --pick A|B|tie` records the choice and then prints which arm to merge. A tie selects A, which was drawn by chance.

- Stop an arm with `spawn stop <pane_id>` (`spawn list` shows it). A lost or stopped trial ends with `verdict --id t1 --pick void --note "<why>"`; use a new id for the next one.
- `queue-close` lets only the selected arm close as complete. Close the winner first, then cancel the other plan. Uncommitted and unmerged work is never deleted.
- `agent-score` counts an arm only after it was selected.

## Trace audits (`neurastream traces`)

All trace commands read session files read-only and support `<runId | --since <window>> [--json]`:

- **`traces efficiency`**: Counts wasted tool calls (repeated file reads, repeated failed commands, failed edits, repeated guard blocks, idle polling). `score.waste_weight` (default `0`) optionally scales score rankings by waste.
- **`traces briefs [--report]`**: Extracts structural features of spawn briefs (length, `file:line`, verify command, phase id, plan path, call budget, acceptance lines) alongside waste and accept outcomes without printing brief text.
- **`traces actions`**: Flags secret-path reads (`traces.actions.secret_globs`), network commands (`net_tools`) to unknown hosts, shell pipes (`shell_patterns`), and writes outside `write_roots` or matching `deny_globs`. High-severity hits also open incidents.
- **`traces claims`**: Cross-checks claims in a run's final assistant message (test counts, exit codes, commit SHAs, `heavy-run` labels, changed paths) against that run's own tool activity, flagging unmatched items as `claim-unbacked`.
- **`traces bloat`**: Reports per-call prefill tokens (`input + cacheRead + cacheWrite`) and flags runs exceeding `traces.bloat.first_call_max` (default 150,000) or `ratio_of_limit` (default 0.8) × `context_limits[model]`. Matches `~/.omp/logs/http-400-requests` dumps to identify prompt breakdown (system, messages, tool groups).
- **Provider honesty (`src/core/trace-provider.ts`)**: Checks traces for `model-swap`, `odd-response-id`, `unoffered-tool`, `phantom-output`, and `cost-mismatch` (> ±20% vs `traces.provider.prices`). Summarized in `neurastream metrics report`. Sampled `id_patterns` you can paste into `~/.config/neurastream/config.yml`:
  ```yaml
  traces:
    provider:
      id_patterns:
        anthropic: '^msg_[A-Za-z0-9]+$'
        zai: '^[0-9]{14}[0-9a-f]+$'
        openai-codex: '^resp_[0-9a-f]+$'
        openrouter: '^gen-[0-9]+-[A-Za-z0-9]+$'
      prices: {}
      allow_tools: []
  ```

## Episode labels and `diff-check`

- **`neurastream labels episodes [--since 30d] [--json]`**: Joins score events, runs, and spawn briefs.
- **`neurastream labels update --repo <dir>`**: Labels episodes and flips accepted work that a later commit reverted or broke (`labels.flip_weight`, default `1.0`).
- **`neurastream labels assign <episode> --party plan|implementer|both --why "<text>"`**: Records a root-cause party override.
- **`neurastream diff-check [--staged | <rev>]`**: Flags added removal comments (`labels.removal_comment_patterns`) and added lines in removal commits (`labels.removal_subjects`). Plan-guard runs this automatically on subagent `git commit`.

## Self-metrics (`neurastream metrics`)

- **`metrics report [--days N]`**: Compares the last `metrics.report_days` (default 7) against the prior window, writes `<paths.notes>/metrics.md`, and marks the worst regression `◀ worst`:
  - **M1**: Cost per merge (total, worker-only, Main-only)
  - **M2**: Idle calls from runs with no accept/diagnose/validate
  - **M3**: Mean CI tries per merged MR (`metrics.ci_pipelines_cmd`)
  - **M4**: Owner corrections (`metrics.correction_patterns`) and Main questions
  - **M5**: Guard blocks, false alarms, and top 3 block reasons
  - **M6**: Incidents opened / planned / dismissed / fixed and median time to fix

- **Activity / orchestration overhead** (`metrics report`): current vs prior window, computed from the same prepared ledger the economics reuse. Main messages are joined by source-message identity (never by timestamp or responseId); sub attempts retain their whole first-valuation at entry time, and nominal usage is event-dated through `nominalCost`, not invoices. A fixture-reproducible 2D comparison:
  - Explicit Main compliance requests (e.g. `brief-lint`, `queue-check`, `guard`) versus nested outcomes from generated handoffs — the report shows the calls, recorded valuation, nominal valuation and shares per category.
  - Zero extra Main requests after a successful generated handoff: a hand-off that closes with an accepted commit adds no new Main call in the current window, so the activity delta comes from sub/nominal entries, not Main.
  - Legitimate recovery after unknown/failed checks: a failed self-repo review counts as investigation + maintenance; a linked incident fix counts as recovery. Neither is automatically waste, and neither converts every failure into compliance.
  Coverage (retained attempts, trace-covered attempts, priced/missing units, confidence) and samples are printed alongside; overlays (repository kind, abandonment, recovery, waste) are non-additive and overlap. Nominal valuation uses `traces.provider.prices`, so it differs from invoices and fixed fees — association is not causal savings. Mixed-message valuation uses equal tool shares (estimated, not measured per-tool billing); missing valuation is not free usage.
- **`metrics features [--days N] [--json]`**: Cost per finished feature chain.
- **`metrics releases [--days N] [--json]`**: Before/after stats per `v*` tag (`$/feature`, `features/day`, `main calls/feature`, `tokens/call`, `fix plans/feature`, and configured `metrics.product_cmds`).
- Recording helpers: `metrics ci <repo-dir> <mr-id>`, `metrics false-alarm <log-ts> --why "<text>"`, `metrics rule "<text>" --approved|--rejected`.

### Read-only overnight replay

```sh
neurastream metrics report \
  --from 2026-12-15T20:00:00Z --to 2026-12-16T00:00:00Z \
  --compare 2026-12-14T20:00:00Z,2026-12-15T00:00:00Z \
  --attention attention.json --json
```

Bounds require real ISO calendar dates with `Z` or a numeric offset. Windows are
half-open and comparisons must have equal elapsed seconds, including across DST.
Overlapping comparison windows are independent, not additive. Do not mix this mode
with `--days`. Omit `--json` for the same aggregates as text.

Replay reads retained runs, scores, traces, incidents, recovery evidence and local
git history. It does not write notes, heartbeats, locks or caches, fetch history,
send notices or reconcile recovery. The default report still writes notes and a
heartbeat. All comparison windows share one prepared ledger and episode/timeline
snapshot.

Seconds use this precedence: successful timed tool activity, recorded stall,
quota wait, historical no-ready idle, unknown. Concurrency counts once. Activity
is a proxy, not verified output or productive hours. Stalls are lower bounds that
stop at the last recorded sighting. Open quota waits stop at their last explicit
observation. Current queue state is never historical readiness: without retained
snapshots, gaps remain unknown.

A verified close needs complete, ticked plan content in the exact archive commit,
plus accepted implementation commits reachable from the locally recorded remote
default ref. Its time is the archive commit's committer time, not a forge merge.
Cancelled/archive-only plans, worker success and generic CI records do not prove
delivery. Missing/shallow history or unmatched squash commits leave proof unknown.
Validations stay separate. Recovery rates use exact root cohorts and dated
replacement acceptance/validation or terminal failure; pending/unknown cases stay
outside the resolved denominator. Future acceptance does not change an earlier night.

Cost keeps the existing 3B allocation: each worker attempt enters once, at its
first user message (then start/last-write fallback); explicit plan links are direct,
text mentions are estimated. Main messages split hourly buckets across named plans;
bare hours are unattributed. No duration proration. Undated costs, absent prices
and unknown beginnings remain separate. Failed work is not abandoned without dated
cancellation/discard evidence and no accepted replacement.

Record actual owner attention, including the next morning's review, in a read-only
JSON array. Each parent matches one requested window:

```json
[{
  "from": "2026-12-15T20:00:00Z",
  "to": "2026-12-16T00:00:00Z",
  "interventionsComplete": true,
  "reviewComplete": true,
  "intervals": [
    {"from": "2026-12-15T21:00:00Z", "to": "2026-12-15T21:05:00Z", "kind": "intervention", "source": "timer-1"},
    {"from": "2026-12-16T08:00:00Z", "to": "2026-12-16T08:10:00Z", "kind": "morning-review", "source": "review-timer"}
  ]
}]
```

Interventions must be inside their parent window; morning review starts at or after
its end. Duplicate intervals count once; overlapping measured spans are unioned.
A source cannot belong to two windows. Empty interventions with
`interventionsComplete: true` explicitly means none. Both completeness flags and
positive measured hours are required for closes per owner-hour; otherwise the
value is null with a reason. Message/correction/question counts are lower-bound
proxies with retained-range/undated/cache coverage, not interventions or human
minutes. Deferred notices, confirmed digest deliveries and incident groups are
separate from owner attention.

The four-hour test fixture has 7,200 activity seconds, 1,800 stall seconds,
1,800 wait seconds and 3,600 unknown seconds. A failed root followed by an accepted
replacement gives recovery 1/1. One verified close and 300 intervention + 600 review
seconds give 900 owner seconds and 4 closes per owner-hour. Direct $2 + estimated
$1 + unattributed $1 = $4; unknown evidence remains separate.

Comparisons are primary minus each comparison window. Each metric requires a
compatible evidence basis and complete relevant coverage; suppressed deltas carry
a reason. Stall and message lower bounds cannot establish an improvement. Null
values and zero baselines never produce percentage changes. Output contains
aggregates and evidence limits, never message text or measurement source references.

## Self-improvement (`neurastream incident`) and rule tuning (`neurastream rules`)

Incidents are stored in `<queue_state>/incidents.jsonl` and fed by real-time detectors (`D1` ledger contradiction, `D2` tool crash, `D3` block loop, `D4` owner correction, `D6`/`D7` trace actions & unreported findings, `D8` block-then-bypass), daily/weekly metric regressions, `neurastream watch`, `neurastream incident add`, and plan `Findings:` lines.

- While an incident is open, every Main prompt lists it, non-fix spawns are refused, and Main cannot stop (including stops that only offer to write a plan, matched by `guards.plan_offer`).
- Close an incident via:
  - `neurastream incident plan <id> <plan.md>` (indexed plan citing `INCIDENT <id>` with a fail-before test phase),
  - `neurastream incident dismiss <id> --why "<text>"` (finding incidents require `--owner "<quote>"` from a last-24h owner message or an owner tap on the workspace UI after `incident propose <id> --why "<file:line ...>"`), or
  - `queue-close` automatically recording `fixed` when a plan citing the incident closes.
- **Self-pruning (`neurastream rules`, `tuning.*`)**: Scores detector kinds and (when `tuning.guards: true`) guard rule IDs by useful share. Noisy rules with low usefulness step down automatically (`block` → `tell` → `off`) with probation windows and an undo-rate brake (`bar`).
