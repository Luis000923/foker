# Token Budget benchmark (SIMULATED)

> **SIMULATED. NOT A PROVIDER MEASUREMENT.** No model was called, nothing was paid and no network call was made. Token counts are ESTIMATES (`bytes-lf/3.2@1`). Costs are ESTIMATES with illustrative prices, never billing. The only MEASURED values are local: wall time and process memory of this simulation. There are no provider measurements.

Seed 26, 120 tasks over 119 real repository files. Command: `pnpm bench:budget` (`node scripts/bench-token-budget.ts --tasks 120 --seed 26`). Whole benchmark: 34,120 ms wall time (20 runs plus the unlimited baseline).

All five configurations replay the SAME traces (reads, edits, retries, agents, outputs, gold files, context and exec calls) against the SAME project limit, with the SAME quality criteria.

- **A off**: no ledger. Reference for token counts and for the budget levels.
- **B observe**: real `BudgetLedger` records usage and reservations; never intervenes.
- **C advisory**: B plus the real `planAdaptive`/`planForOperation` in advisory mode. Every effect is ADVISORY_ONLY; behavior is unchanged. Would-defer claims are counted.
- **D adaptive**: the library decisions applied through the same sequence the product uses. Claim: `planAdaptive` then `applyEffect(defer_claim)` or a shrunk reservation followed by `applyEffect(reserve_tokens)` (as `reserveClaim` in `workflow.ts`). `foker context`: `planForOperation`, scaled default budget only without explicit `--budget` and without anchors/task, then `applyEffect(context_budget)` (as `commands/context.ts`). `foker exec`: `planForOperation`, cap only without explicit `--budget` and not `--mode full`, then `applyEffect(command_output_cap)` (as `commands/exec.ts`). An optimization counts as a saving only when its effect is APPLIED with MEASURED token evidence: `command_output_cap` (summary rendered without and with the cap; skipped when the command fails or the log is truncated, simulated here for 15% of plain calls). `context_budget` is a LIMIT and `reserve_tokens` is a HOLD: both are APPLIED but never savings.
- **E strict**: real `BudgetLedger` in strict mode; a reservation beyond the limit is rejected and the task does not run.

## Parameters

- Total consumption of A (input + output): 22,598,571 tokens (unlimited run). Project limits: 100% = 22,598,571, 75% = 16,948,928, 50% = 11,299,285, 40% = 9,039,428, each computed once from A.
- ESTIMATED illustrative prices: input USD 3/Mtok, output USD 15/Mtok. They do not come from `models.yaml` or any provider.
- Per-task reservation estimate (identical in every mode): expected = 1.5 x tokens of distinct files read + output + handoff when resuming. It does not include context packs or command output, so consumption over reservation is expected.
- Simulated operation mix (hash-derived, never from the PRNG, same in every mode; these shares are ASSUMPTIONS, not measurements). `foker context`: step 0 of every task plus 25% of the other steps; 45% plain calls (no `--budget`, no anchors, no task: the only ones adaptive may scale), 25% with explicit `--budget`, 30% with anchors or a task scope; every pack is the 8000-token default. `foker exec`: one per step, 15% with explicit `--budget`, 10% with `--mode full`, the rest plain.
- Session reference reuse (`foker context --session`) and handoff reuse are NOT simulated in any mode: they are not adaptive effects (the handoff effect is ADVISORY_ONLY, no host applies it), so an adaptive saving must not rely on them.

## Summary (per budget level and mode)

Completed/deferred/failed: completed = ran to the end; deferred = held back by the adaptive claim gate (counts as not completed, not a failure); failed = blocked/rejected by strict (not completed).

| Level | Mode | Completed / deferred / failed | Quality (good/120) | Input tokens (ESTIMATED) | Cost per correct task (ESTIMATED) | Counted savings on executed tasks (MEASURED only) | Reduction from not executing (NOT an improvement) |
|---|---|---:|---:|---:|---:|---:|---:|
| 100% | A off | 120/0/0 | 100% | 22,262,571 | USD 0.599 | - | - |
| 100% | B observe | 120/0/0 | 100% | 22,262,571 | USD 0.599 | 0 (0%) | 0 |
| 100% | C advisory | 120/0/0 | 100% | 22,262,571 | USD 0.599 | 0 (0%) | 0 |
| 100% | D adaptive | 120/0/0 | 100% | 21,793,891 | USD 0.587 | 333,480 (1.5%) | 0 |
| 100% | E strict | 120/0/0 | 100% | 22,262,571 | USD 0.599 | 0 (0%) | 0 |
| 75% | A off | 120/0/0 | 100% | 22,262,571 | USD 0.599 | - | - |
| 75% | B observe | 120/0/0 | 100% | 22,262,571 | USD 0.599 | 0 (0%) | 0 |
| 75% | C advisory | 120/0/0 | 100% | 22,262,571 | USD 0.599 | 0 (0%) | 0 |
| 75% | D adaptive | 96/24/0 | 80% | 16,622,361 | USD 0.559 | 379,421 (2.2%) | 5,135,189 |
| 75% | E strict | 91/0/29 | 75.8% | 16,730,779 | USD 0.593 | 0 (0%) | 5,531,792 |
| 50% | A off | 120/0/0 | 100% | 22,262,571 | USD 0.599 | - | - |
| 50% | B observe | 120/0/0 | 100% | 22,262,571 | USD 0.599 | 0 (0%) | 0 |
| 50% | C advisory | 120/0/0 | 100% | 22,262,571 | USD 0.599 | 0 (0%) | 0 |
| 50% | D adaptive | 68/52/0 | 56.7% | 11,092,792 | USD 0.528 | 248,792 (2.2%) | 10,840,187 |
| 50% | E strict | 62/0/58 | 51.7% | 11,167,633 | USD 0.582 | 0 (0%) | 11,094,938 |
| 40% | A off | 120/0/0 | 100% | 22,262,571 | USD 0.599 | - | - |
| 40% | B observe | 120/0/0 | 100% | 22,262,571 | USD 0.599 | 0 (0%) | 0 |
| 40% | C advisory | 120/0/0 | 100% | 22,262,571 | USD 0.599 | 0 (0%) | 0 |
| 40% | D adaptive | 58/62/0 | 48.3% | 8,796,578 | USD 0.493 | 206,755 (2.3%) | 13,189,238 |
| 40% | E strict | 50/0/70 | 41.7% | 8,942,374 | USD 0.579 | 0 (0%) | 13,320,197 |

Consistency check, D: input tokens A spent on the executed tasks minus what D spent, versus APPLIED evidence (command_output_cap measured + context_budget limit) per level: 100%: 468,680 vs 468,680 (equal); 75%: 505,021 vs 505,021 (equal); 50%: 329,592 vs 329,592 (equal); 40%: 276,755 vs 276,755 (equal). Only the measured part is counted as savings; the limit part is a modeled consequence of the assumption that a pack fills its budget.

## Tables per budget level

### Budget level 100% of A (limit 22,598,571 tokens)

| Metric | A off | B observe | C advisory | D adaptive | E strict |
|---|---:|---:|---:|---:|---:|
| Completed (of 120) | 120 | 120 | 120 | 120 | 120 |
| Deferred (adaptive claim gate; not a failure) | 0 | 0 | 0 | 0 | 0 |
| Failed = blocked/rejected by strict (not completed) | 0 | 0 | 0 | 0 | 0 |
| Quality: good tasks / all tasks | 120 (100%) | 120 (100%) | 120 (100%) | 120 (100%) | 120 (100%) |
| Gold coverage, tasks that ran | 100% | 100% | 100% | 100% | 100% |
| Gold coverage, overall (not-run tasks count as uncovered) | 100% | 100% | 100% | 100% | 100% |
| Mandatory validations run | 24/24 | 24/24 | 24/24 | 24/24 | 24/24 |
| Input tokens (ESTIMATED) | 22,262,571 | 22,262,571 | 22,262,571 | 21,793,891 | 22,262,571 |
| Output tokens (ESTIMATED) | 336,000 | 336,000 | 336,000 | 336,000 | 336,000 |
| Redundant reads (tokens) | 7,756,426 | 7,756,426 | 7,756,426 | 7,756,426 | 7,756,426 |
| Rebuilt history on resume (tokens) | 2,279,651 | 2,279,651 | 2,279,651 | 2,279,651 | 2,279,651 |
| Estimated cost (ESTIMATED USD, illustrative prices) | USD 71.83 | USD 71.83 | USD 71.83 | USD 70.42 | USD 71.83 |
| Estimated cost per correct task (ESTIMATED) | USD 0.599 | USD 0.599 | USD 0.599 | USD 0.587 | USD 0.599 |
| Counted savings on executed tasks (MEASURED tokens only) | - | 0 (0%) | 0 (0%) | 333,480 (1.5%) | 0 (0%) |
| Modeled reduction from LIMITS on executed tasks (context_budget; NOT a saving) | - | 0 | 0 | 135,200 | 0 |
| Reservation headroom freed by holds (reserve_tokens; NOT a saving) | - | 0 | 0 | 0 | 0 |
| Reduction from NOT executing (tokens; NOT an improvement) | - | 0 | 0 | 0 | 0 |
| Human interventions (upper bound, one per deferred/blocked task) | not applicable (nothing stops) | not applicable (nothing stops) | not applicable (nothing stops) | 0 | 0 |
| Pending reservations at end | n/a | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) |
| Reserved tokens (sum of claims) | n/a | 4,795,725 | 4,795,725 | 4,795,725 | 4,795,725 |
| Consumption over reservation (tokens; tasks) | n/a | 17,802,846; 120 | 17,802,846; 120 | 17,334,166; 120 | 17,802,846; 120 |
| Overconsumption over project limit (tokens) | 0 | 0 | 0 | 0 | 0 |
| Duplicates counted (events counted twice) | n/a | 0 (120/120 replays detected) | 0 (120/120 replays detected) | 0 (120/120 replays detected) | 0 (120/120 replays detected) |
| Files containing the synthetic secret | n/a | 0 | 0 | 0 | 0 |
| Local wall time of the run (ms; MEASURED) | 7 | 1,654 | 3,843 | 3,846 | 1,529 |
| Peak RSS / peak heapUsed (MB; MEASURED, process-wide) | 117 / 19 | 157 / 34 | 169 / 38 | 175 / 42 | 189 / 44 |
| Max utilization (used + reserved) / limit | 100% | 98.6% | 99% | 97% | 98.6% |
| Would-defer claims (advisory preview) | n/a | n/a | 0 | n/a | n/a |

Adaptive levels per standalone operation (C advisory, D adaptive): C normal 841, optimize 292, reduce 123, essential 143, paused 0; D normal 841, optimize 292, reduce 145, essential 121, paused 0.

D effects by status at this level (decisions emitted; evidence in tokens or claims):

| Effect | PLANNED | APPLIED | ADVISORY_ONLY | UNSUPPORTED | Evidence kind: before -> after (APPLIED) |
|---|---:|---:|---:|---:|---|
| checkpoint | 9 | 0 | 0 | 0 | - |
| command_output_cap | 400 | 158 | 0 | 0 | measured: 692,180 -> 358,700 tokens |
| context_budget | 505 | 53 | 0 | 0 | limit: 424,000 -> 288,800 tokens |
| drop_redundant_refs | 288 | 0 | 0 | 0 | - |
| handoff | 0 | 0 | 606 | 0 | - |

### Budget level 75% of A (limit 16,948,928 tokens)

| Metric | A off | B observe | C advisory | D adaptive | E strict |
|---|---:|---:|---:|---:|---:|
| Completed (of 120) | 120 | 120 | 120 | 96 | 91 |
| Deferred (adaptive claim gate; not a failure) | 0 | 0 | 0 | 24 | 0 |
| Failed = blocked/rejected by strict (not completed) | 0 | 0 | 0 | 0 | 29 |
| Quality: good tasks / all tasks | 120 (100%) | 120 (100%) | 120 (100%) | 96 (80%) | 91 (75.8%) |
| Gold coverage, tasks that ran | 100% | 100% | 100% | 100% | 100% |
| Gold coverage, overall (not-run tasks count as uncovered) | 100% | 100% | 100% | 72% | 74% |
| Mandatory validations run | 24/24 | 24/24 | 24/24 | 24/24 | 18/24 |
| Input tokens (ESTIMATED) | 22,262,571 | 22,262,571 | 22,262,571 | 16,622,361 | 16,730,779 |
| Output tokens (ESTIMATED) | 336,000 | 336,000 | 336,000 | 253,600 | 252,800 |
| Redundant reads (tokens) | 7,756,426 | 7,756,426 | 7,756,426 | 5,945,979 | 5,823,615 |
| Rebuilt history on resume (tokens) | 2,279,651 | 2,279,651 | 2,279,651 | 1,620,175 | 1,742,166 |
| Estimated cost (ESTIMATED USD, illustrative prices) | USD 71.83 | USD 71.83 | USD 71.83 | USD 53.67 | USD 53.98 |
| Estimated cost per correct task (ESTIMATED) | USD 0.599 | USD 0.599 | USD 0.599 | USD 0.559 | USD 0.593 |
| Counted savings on executed tasks (MEASURED tokens only) | - | 0 (0%) | 0 (0%) | 379,421 (2.2%) | 0 (0%) |
| Modeled reduction from LIMITS on executed tasks (context_budget; NOT a saving) | - | 0 | 0 | 125,600 | 0 |
| Reservation headroom freed by holds (reserve_tokens; NOT a saving) | - | 0 | 0 | 183,396 | 0 |
| Reduction from NOT executing (tokens; NOT an improvement) | - | 0 | 0 | 5,135,189 | 5,531,792 |
| Human interventions (upper bound, one per deferred/blocked task) | not applicable (nothing stops) | not applicable (nothing stops) | not applicable (nothing stops) | 24 | 29 |
| Pending reservations at end | n/a | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) |
| Reserved tokens (sum of claims) | n/a | 4,795,725 | 4,795,725 | 3,498,781 | 3,640,125 |
| Consumption over reservation (tokens; tasks) | n/a | 17,802,846; 120 | 17,802,846; 120 | 13,377,180; 96 | 13,343,454; 91 |
| Overconsumption over project limit (tokens) | 5,649,643 | 5,649,643 | 5,649,643 | 0 | 34,651 |
| Duplicates counted (events counted twice) | n/a | 0 (120/120 replays detected) | 0 (120/120 replays detected) | 0 (96/96 replays detected) | 0 (91/91 replays detected) |
| Files containing the synthetic secret | n/a | 0 | 0 | 0 | 0 |
| Local wall time of the run (ms; MEASURED) | 5 | 1,413 | 3,716 | 2,611 | 1,171 |
| Peak RSS / peak heapUsed (MB; MEASURED, process-wide) | 182 / 36 | 182 / 44 | 187 / 43 | 180 / 29 | 180 / 29 |
| Max utilization (used + reserved) / limit | 133.3% | 131.5% | 132% | 99.6% | 100.2% |
| Would-defer claims (advisory preview) | n/a | n/a | 36 | n/a | n/a |

Adaptive levels per standalone operation (C advisory, D adaptive): C normal 649, optimize 192, reduce 103, essential 109, paused 346; D normal 649, optimize 192, reduce 103, essential 163, paused 0.

D effects by status at this level (decisions emitted; evidence in tokens or claims):

| Effect | PLANNED | APPLIED | ADVISORY_ONLY | UNSUPPORTED | Evidence kind: before -> after (APPLIED) |
|---|---:|---:|---:|---:|---|
| checkpoint | 39 | 0 | 0 | 0 | - |
| command_output_cap | 309 | 149 | 0 | 0 | measured: 642,821 -> 263,400 tokens |
| context_budget | 408 | 50 | 0 | 0 | limit: 400,000 -> 274,400 tokens |
| defer_claim | 0 | 24 | 0 | 0 | measured: 24 -> 0 claims |
| drop_redundant_refs | 314 | 0 | 0 | 0 | - |
| handoff | 0 | 0 | 521 | 0 | - |
| reserve_tokens | 24 | 27 | 0 | 0 | hold: 1,062,053 -> 878,657 tokens |

### Budget level 50% of A (limit 11,299,285 tokens)

| Metric | A off | B observe | C advisory | D adaptive | E strict |
|---|---:|---:|---:|---:|---:|
| Completed (of 120) | 120 | 120 | 120 | 68 | 62 |
| Deferred (adaptive claim gate; not a failure) | 0 | 0 | 0 | 52 | 0 |
| Failed = blocked/rejected by strict (not completed) | 0 | 0 | 0 | 0 | 58 |
| Quality: good tasks / all tasks | 120 (100%) | 120 (100%) | 120 (100%) | 68 (56.7%) | 62 (51.7%) |
| Gold coverage, tasks that ran | 100% | 100% | 100% | 100% | 100% |
| Gold coverage, overall (not-run tasks count as uncovered) | 100% | 100% | 100% | 50.2% | 47.8% |
| Mandatory validations run | 24/24 | 24/24 | 24/24 | 24/24 | 12/24 |
| Input tokens (ESTIMATED) | 22,262,571 | 22,262,571 | 22,262,571 | 11,092,792 | 11,167,633 |
| Output tokens (ESTIMATED) | 336,000 | 336,000 | 336,000 | 176,900 | 172,800 |
| Redundant reads (tokens) | 7,756,426 | 7,756,426 | 7,756,426 | 3,879,037 | 3,737,864 |
| Rebuilt history on resume (tokens) | 2,279,651 | 2,279,651 | 2,279,651 | 945,721 | 1,150,574 |
| Estimated cost (ESTIMATED USD, illustrative prices) | USD 71.83 | USD 71.83 | USD 71.83 | USD 35.93 | USD 36.09 |
| Estimated cost per correct task (ESTIMATED) | USD 0.599 | USD 0.599 | USD 0.599 | USD 0.528 | USD 0.582 |
| Counted savings on executed tasks (MEASURED tokens only) | - | 0 (0%) | 0 (0%) | 248,792 (2.2%) | 0 (0%) |
| Modeled reduction from LIMITS on executed tasks (context_budget; NOT a saving) | - | 0 | 0 | 80,800 | 0 |
| Reservation headroom freed by holds (reserve_tokens; NOT a saving) | - | 0 | 0 | 64,227 | 0 |
| Reduction from NOT executing (tokens; NOT an improvement) | - | 0 | 0 | 10,840,187 | 11,094,938 |
| Human interventions (upper bound, one per deferred/blocked task) | not applicable (nothing stops) | not applicable (nothing stops) | not applicable (nothing stops) | 52 | 58 |
| Pending reservations at end | n/a | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) |
| Reserved tokens (sum of claims) | n/a | 4,795,725 | 4,795,725 | 2,455,245 | 2,435,807 |
| Consumption over reservation (tokens; tasks) | n/a | 17,802,846; 120 | 17,802,846; 120 | 8,814,447; 68 | 8,904,626; 62 |
| Overconsumption over project limit (tokens) | 11,299,286 | 11,299,286 | 11,299,286 | 0 | 41,148 |
| Duplicates counted (events counted twice) | n/a | 0 (120/120 replays detected) | 0 (120/120 replays detected) | 0 (68/68 replays detected) | 0 (62/62 replays detected) |
| Files containing the synthetic secret | n/a | 0 | 0 | 0 | 0 |
| Local wall time of the run (ms; MEASURED) | 5 | 1,382 | 3,459 | 1,730 | 813 |
| Peak RSS / peak heapUsed (MB; MEASURED, process-wide) | 180 / 21 | 192 / 29 | 181 / 28 | 181 / 28 | 181 / 29 |
| Max utilization (used + reserved) / limit | 200% | 197.3% | 198% | 99.7% | 100.4% |
| Would-defer claims (advisory preview) | n/a | n/a | 69 | n/a | n/a |

Adaptive levels per standalone operation (C advisory, D adaptive): C normal 471, optimize 103, reduce 75, essential 71, paused 679; D normal 471, optimize 103, reduce 84, essential 98, paused 0.

D effects by status at this level (decisions emitted; evidence in tokens or claims):

| Effect | PLANNED | APPLIED | ADVISORY_ONLY | UNSUPPORTED | Evidence kind: before -> after (APPLIED) |
|---|---:|---:|---:|---:|---|
| checkpoint | 25 | 0 | 0 | 0 | - |
| command_output_cap | 194 | 91 | 0 | 0 | measured: 395,492 -> 146,700 tokens |
| context_budget | 256 | 29 | 0 | 0 | limit: 232,000 -> 151,200 tokens |
| defer_claim | 0 | 52 | 0 | 0 | measured: 52 -> 0 claims |
| drop_redundant_refs | 252 | 0 | 0 | 0 | - |
| handoff | 0 | 0 | 365 | 0 | - |
| reserve_tokens | 52 | 12 | 0 | 0 | hold: 495,958 -> 431,731 tokens |

### Budget level 40% of A (limit 9,039,428 tokens)

| Metric | A off | B observe | C advisory | D adaptive | E strict |
|---|---:|---:|---:|---:|---:|
| Completed (of 120) | 120 | 120 | 120 | 58 | 50 |
| Deferred (adaptive claim gate; not a failure) | 0 | 0 | 0 | 62 | 0 |
| Failed = blocked/rejected by strict (not completed) | 0 | 0 | 0 | 0 | 70 |
| Quality: good tasks / all tasks | 120 (100%) | 120 (100%) | 120 (100%) | 58 (48.3%) | 50 (41.7%) |
| Gold coverage, tasks that ran | 100% | 100% | 100% | 100% | 100% |
| Gold coverage, overall (not-run tasks count as uncovered) | 100% | 100% | 100% | 43.1% | 40.4% |
| Mandatory validations run | 24/24 | 24/24 | 24/24 | 24/24 | 10/24 |
| Input tokens (ESTIMATED) | 22,262,571 | 22,262,571 | 22,262,571 | 8,796,578 | 8,942,374 |
| Output tokens (ESTIMATED) | 336,000 | 336,000 | 336,000 | 146,600 | 140,000 |
| Redundant reads (tokens) | 7,756,426 | 7,756,426 | 7,756,426 | 3,119,487 | 2,881,902 |
| Rebuilt history on resume (tokens) | 2,279,651 | 2,279,651 | 2,279,651 | 604,522 | 945,721 |
| Estimated cost (ESTIMATED USD, illustrative prices) | USD 71.83 | USD 71.83 | USD 71.83 | USD 28.59 | USD 28.93 |
| Estimated cost per correct task (ESTIMATED) | USD 0.599 | USD 0.599 | USD 0.599 | USD 0.493 | USD 0.579 |
| Counted savings on executed tasks (MEASURED tokens only) | - | 0 (0%) | 0 (0%) | 206,755 (2.3%) | 0 (0%) |
| Modeled reduction from LIMITS on executed tasks (context_budget; NOT a saving) | - | 0 | 0 | 70,000 | 0 |
| Reservation headroom freed by holds (reserve_tokens; NOT a saving) | - | 0 | 0 | 22,879 | 0 |
| Reduction from NOT executing (tokens; NOT an improvement) | - | 0 | 0 | 13,189,238 | 13,320,197 |
| Human interventions (upper bound, one per deferred/blocked task) | not applicable (nothing stops) | not applicable (nothing stops) | not applicable (nothing stops) | 62 | 70 |
| Pending reservations at end | n/a | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) |
| Reserved tokens (sum of claims) | n/a | 4,795,725 | 4,795,725 | 1,968,615 | 1,981,547 |
| Consumption over reservation (tokens; tasks) | n/a | 17,802,846; 120 | 17,802,846; 120 | 6,974,563; 58 | 7,100,827; 50 |
| Overconsumption over project limit (tokens) | 13,559,143 | 13,559,143 | 13,559,143 | 0 | 42,946 |
| Duplicates counted (events counted twice) | n/a | 0 (120/120 replays detected) | 0 (120/120 replays detected) | 0 (58/58 replays detected) | 0 (50/50 replays detected) |
| Files containing the synthetic secret | n/a | 0 | 0 | 0 | 0 |
| Local wall time of the run (ms; MEASURED) | 5 | 1,485 | 3,422 | 1,284 | 729 |
| Peak RSS / peak heapUsed (MB; MEASURED, process-wide) | 181 / 27 | 181 / 28 | 181 / 29 | 181 / 28 | 181 / 29 |
| Max utilization (used + reserved) / limit | 250% | 246.6% | 247.5% | 98.9% | 100.5% |
| Would-defer claims (advisory preview) | n/a | n/a | 80 | n/a | n/a |

Adaptive levels per standalone operation (C advisory, D adaptive): C normal 398, optimize 98, reduce 57, essential 21, paused 825; D normal 398, optimize 103, reduce 76, essential 70, paused 0.

D effects by status at this level (decisions emitted; evidence in tokens or claims):

| Effect | PLANNED | APPLIED | ADVISORY_ONLY | UNSUPPORTED | Evidence kind: before -> after (APPLIED) |
|---|---:|---:|---:|---:|---|
| checkpoint | 24 | 0 | 0 | 0 | - |
| command_output_cap | 172 | 77 | 0 | 0 | measured: 339,455 -> 132,700 tokens |
| context_budget | 224 | 25 | 0 | 0 | limit: 200,000 -> 130,000 tokens |
| defer_claim | 0 | 62 | 0 | 0 | measured: 62 -> 0 claims |
| drop_redundant_refs | 200 | 0 | 0 | 0 | - |
| handoff | 0 | 0 | 335 | 0 | - |
| reserve_tokens | 62 | 6 | 0 | 0 | hold: 172,771 -> 149,892 tokens |

## Estimated versus measured

- ESTIMATED: every token count, every cost, every reservation, every saving. They come from the `bytes-lf/3.2@1` estimator over real file sizes and from fixed simulated command output.
- MEASURED (local only): wall time and process memory. Memory is process-wide and the 21 runs share one process, so peak RSS only grows and is indicative. Time includes the real ledger on disk and the real planning calls.
- MEASURED by a provider: nothing. There is no provider usage, latency or billing in this document.
- Reserved (estimate) versus consumed (simulated actual) is in each table (`Reserved tokens` against input + output).

## Interpretation

- 100%: D completed 120/120 (deferred 0), quality 100%, counted savings 333,480 measured input tokens (1.5%) on the tasks it executed (plus 135,200 modeled from context limits, not counted), plus 0 from not executing (not an improvement). E completed 120/120 (blocked 0), quality 100%, counted savings 0 on executed tasks and 0 from not executing. Overconsumption over the limit: A 0, B 0, C 0, D 0, E 0.
- 75%: D completed 96/120 (deferred 24), quality 80%, counted savings 379,421 measured input tokens (2.2%) on the tasks it executed (plus 125,600 modeled from context limits, not counted), plus 5,135,189 from not executing (not an improvement). E completed 91/120 (blocked 29), quality 75.8%, counted savings 0 on executed tasks and 5,531,792 from not executing. Overconsumption over the limit: A 5,649,643, B 5,649,643, C 5,649,643, D 0, E 34,651.
- 50%: D completed 68/120 (deferred 52), quality 56.7%, counted savings 248,792 measured input tokens (2.2%) on the tasks it executed (plus 80,800 modeled from context limits, not counted), plus 10,840,187 from not executing (not an improvement). E completed 62/120 (blocked 58), quality 51.7%, counted savings 0 on executed tasks and 11,094,938 from not executing. Overconsumption over the limit: A 11,299,286, B 11,299,286, C 11,299,286, D 0, E 41,148.
- 40%: D completed 58/120 (deferred 62), quality 48.3%, counted savings 206,755 measured input tokens (2.3%) on the tasks it executed (plus 70,000 modeled from context limits, not counted), plus 13,189,238 from not executing (not an improvement). E completed 50/120 (blocked 70), quality 41.7%, counted savings 0 on executed tasks and 13,320,197 from not executing. Overconsumption over the limit: A 13,559,143, B 13,559,143, C 13,559,143, D 0, E 42,946.

Only the "counted savings" figure is a defensible optimization: it is MEASURED evidence from `command_output_cap`. Lower totals reached by running fewer tasks are lower quality, not savings. At 100% the limit equals what A consumes: D defers a task only when it does not fit next to the protected QA reserve (the 90% level is an evaluation signal, not a deferral), so every task that can finish within the limit is completed. Below 100% the limit cannot cover the work, so D completes what fits and defers the rest. D never exceeds the limit by more than the last in-flight task; A, B and C (which never stop) exceed it by the amount shown.

## Comparison with the previous run (40% only)

The previous run reported D at 40% with quality 98/120 = 81.7%, 22 tasks deferred, 7.23M input tokens and USD 25.67 estimated. Those figures are NOT comparable with the 40% row of this run, for two reasons that make this run more conservative:

1. The previous D reused session context by reference (`ContextLedger`), dropped references and assumed a handoff on resume. That reuse is not an adaptive effect (the handoff is ADVISORY_ONLY; `drop_redundant_refs` is UNSUPPORTED) and it produced most of D's apparent savings. This run simulates no session reuse in any mode, so D saves only what its APPLIED effects prove.
2. The previous run applied the planned cap and multiplier to every step. This run applies them only where the product does (see D definition) and counts them only with evidence.

## Limitations

- The corpus is the tracked `packages/*/src/**/*.ts` files of the working tree at run time, so absolute token totals move when those files change; compare modes inside one run, not across runs.
- Simulated traces over real files. A real agent may read ranges, ask again after truncation, or behave differently.
- Quality is an operational definition (full gold content delivered, mandatory validation run). It does not capture the effect of a smaller `foker context` pack or a capped command summary on the correctness of real code. The context and exec effects are therefore reported as measured token reductions with that quality impact NOT modeled. Treat them as upper bounds on benefit.
- Shares of plain/explicit/anchored calls, the context-call frequency and the 8000-token pack are assumptions. Real savings scale with how often hosts call `foker context` and `foker exec` without explicit budgets.
- Only `command_output_cap` has MEASURED token evidence. `context_budget` is a limit: the benchmark assumes each pack fills its budget, so the modeled reduction is shown apart and never counted. `reserve_tokens` is a hold (headroom, not consumption). `defer_claim` removes a claim (the work does not run). `checkpoint` stays PLANNED: this simulation writes no checkpoints (the CLI does). `prefer_cheaper`, `avoid_delegations`, `redistribute_shares`, `reclaim_reservations` and `handoff` are ADVISORY_ONLY and `drop_redundant_refs` stays PLANNED here (it applies only in `foker context --session`, measured in `packages/cli/test/context-savings-measure.test.ts`, not simulated): none is counted. No catalog is given to the planner, so `prefer_cheaper` never appears.
- Human interventions are an upper bound: one per deferred or blocked task. A single decision (raising the limit) could release several.
- Constants of `planAdaptive` (multipliers, caps, thresholds) are hypotheses. A benchmark with real providers is pending and needs explicit authorization.
- Savings from tasks that did not run are never counted as improvement.

## Claim-time adaptive effects (SIMULATED scenario)

Fixed local scenario with the real ledger, task ledger and router; token and price values are invented. Freed holds are headroom and a lower catalog price is a ceiling: neither is a saving.

| Reservations (100,000 tokens each) | Count | Closed by `reclaim_reservations` |
|---|---:|---:|
| ended with complete usage | 4 | 4 |
| ended without usage | 2 | 0 |
| pending_reconciliation | 2 | 0 |
| still running | 2 | 0 |

Held tokens before -> after: 840,000 -> 520,000.
`prefer_cheaper`: standard-model -> frontier-model (input + output, USD per Mtok: 20 -> 8).
`redistribute_shares` and `avoid_delegations` are advice only and have no number here.

## Before (main a0979ac) vs after

> SIMULATED, like the rest of this document. Same corpus, tasks, seed, traces, budget limits and acceptance criteria in both columns; only the library under test differs (main `a0979ac` against this tree). Both runs use this script, so the baseline also passes `remaining_work` and `qa_reserve_tokens`, which main ignores.

- **Equivalent work**: input tokens summed only over the tasks that ran in BOTH runs. Lower totals reached by running fewer tasks are never counted as savings; limits modeled by `context_budget`, reservations freed and tasks deferred are not savings either.
- **Counted savings**: MEASURED `command_output_cap` evidence on executed tasks (same definition as the main table).
- **Duplicate consumption**: events counted twice by the ledger (expected 0; replays are detected and ignored).
- **Lost evidence**: usage events expected but not counted, plus, for D, the absolute gap between the executed input difference and the evidence of APPLIED effects (expected 0).

| Level | Mode | Before done/deferred/failed | After done/deferred/failed | Quality before | Quality after | Tasks in both | Input before (equal work) | Input after (equal work) | Savings before | Savings after | Duplicates before -> after | Lost evidence before -> after |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100% | A off | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 100% | B observe | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 100% | C advisory | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 100% | D adaptive | 114/6/0 | 120/0/0 | 95% | 100% | 114 | 20,538,819 | 20,538,819 | 252,338 | 333,480 | 0 -> 0 | 0 -> 0 |
| 100% | E strict | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 75% | A off | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 75% | B observe | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 75% | C advisory | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 75% | D adaptive | 93/27/0 | 96/24/0 | 77.5% | 80% | 93 | 16,410,672 | 16,410,672 | 350,816 | 379,421 | 0 -> 0 | 0 -> 0 |
| 75% | E strict | 91/0/29 | 91/0/29 | 75.8% | 75.8% | 91 | 16,730,779 | 16,730,779 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 50% | A off | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 50% | B observe | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 50% | C advisory | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 50% | D adaptive | 68/52/0 | 68/52/0 | 56.7% | 56.7% | 58 | 9,912,520 | 9,935,200 | 239,735 | 248,792 | 0 -> 0 | 0 -> 0 |
| 50% | E strict | 62/0/58 | 62/0/58 | 51.7% | 51.7% | 62 | 11,167,633 | 11,167,633 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 40% | A off | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 40% | B observe | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 40% | C advisory | 120/0/0 | 120/0/0 | 100% | 100% | 120 | 22,262,571 | 22,262,571 | 0 | 0 | 0 -> 0 | 0 -> 0 |
| 40% | D adaptive | 54/66/0 | 58/62/0 | 45% | 48.3% | 45 | 7,321,373 | 7,381,394 | 161,678 | 206,755 | 0 -> 0 | 0 -> 0 |
| 40% | E strict | 50/0/70 | 50/0/70 | 41.7% | 41.7% | 50 | 8,942,374 | 8,942,374 | 0 | 0 | 0 -> 0 | 0 -> 0 |

Checks: duplicate consumption and lost evidence are 0 in every mode and level after the change.
Quality is not below the baseline in any mode or level.
Equivalent work cost MORE after the change in: 50% D adaptive: +22,680 input tokens (0.2%) on 6 of 58 common tasks; 40% D adaptive: +60,021 input tokens (0.8%) on 6 of 45 common tasks. The new policy defers different tasks, so the budget utilization (and with it the adaptive level that scales the `context_budget` limit of plain `foker context` calls) differs when those common tasks run. Probable cause, not traced per task: a different adaptive level when their packs are planned. This is a modeled cost, not measured usage.
