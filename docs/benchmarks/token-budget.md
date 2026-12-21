# Token Budget benchmark (SIMULATED)

> **SIMULATED. NOT A PROVIDER MEASUREMENT.** No model was called, nothing was paid and no network call was made. Token counts are ESTIMATES (`bytes-lf/3.2@1`). Costs are ESTIMATES with illustrative prices, never billing. The only MEASURED values are local: wall time and process memory of this simulation. There are no provider measurements.

Seed 26, 120 tasks over 117 real repository files. Command: `pnpm bench:budget` (`node scripts/bench-token-budget.ts --tasks 120 --seed 26`). Whole benchmark: 41,800 ms wall time (20 runs plus the unlimited baseline).

All five configurations replay the SAME traces (reads, edits, retries, agents, outputs, gold files, context and exec calls) against the SAME project limit, with the SAME quality criteria.

- **A off**: no ledger. Reference for token counts and for the budget levels.
- **B observe**: real `BudgetLedger` records usage and reservations; never intervenes.
- **C advisory**: B plus the real `planAdaptive`/`planForOperation` in advisory mode. Every effect is ADVISORY_ONLY; behavior is unchanged. Would-defer claims are counted.
- **D adaptive**: the library decisions applied through the same sequence the product uses. Claim: `planAdaptive` then `applyEffect(defer_claim)` or a shrunk reservation followed by `applyEffect(reserve_tokens)` (as `reserveClaim` in `workflow.ts`). `foker context`: `planForOperation`, scaled default budget only without explicit `--budget` and without anchors/task, then `applyEffect(context_budget)` (as `commands/context.ts`). `foker exec`: `planForOperation`, cap only without explicit `--budget` and not `--mode full`, then `applyEffect(command_output_cap)` (as `commands/exec.ts`). An optimization counts as a saving only when its effect is APPLIED with MEASURED token evidence: `command_output_cap` (summary rendered without and with the cap; skipped when the command fails or the log is truncated, simulated here for 15% of plain calls). `context_budget` is a LIMIT and `reserve_tokens` is a HOLD: both are APPLIED but never savings.
- **E strict**: real `BudgetLedger` in strict mode; a reservation beyond the limit is rejected and the task does not run.

## Parameters

- Total consumption of A (input + output): 22,875,249 tokens (unlimited run). Project limits: 100% = 22,875,249, 75% = 17,156,436, 50% = 11,437,624, 40% = 9,150,099, each computed once from A.
- ESTIMATED illustrative prices: input USD 3/Mtok, output USD 15/Mtok. They do not come from `models.yaml` or any provider.
- Per-task reservation estimate (identical in every mode): expected = 1.5 x tokens of distinct files read + output + handoff when resuming. It does not include context packs or command output, so consumption over reservation is expected.
- Simulated operation mix (hash-derived, never from the PRNG, same in every mode; these shares are ASSUMPTIONS, not measurements). `foker context`: step 0 of every task plus 25% of the other steps; 45% plain calls (no `--budget`, no anchors, no task: the only ones adaptive may scale), 25% with explicit `--budget`, 30% with anchors or a task scope; every pack is the 8000-token default. `foker exec`: one per step, 15% with explicit `--budget`, 10% with `--mode full`, the rest plain.
- Session reference reuse (`foker context --session`) and handoff reuse are NOT simulated in any mode: they are not adaptive effects (the handoff effect is ADVISORY_ONLY, no host applies it), so an adaptive saving must not rely on them.

## Summary (per budget level and mode)

Completed/deferred/failed: completed = ran to the end; deferred = held back by the adaptive claim gate (counts as not completed, not a failure); failed = blocked/rejected by strict (not completed).

| Level | Mode | Completed / deferred / failed | Quality (good/120) | Input tokens (ESTIMATED) | Cost per correct task (ESTIMATED) | Counted savings on executed tasks (MEASURED only) | Reduction from not executing (NOT an improvement) |
|---|---|---:|---:|---:|---:|---:|---:|
| 100% | A off | 120/0/0 | 100% | 22,539,249 | USD 0.605 | - | - |
| 100% | B observe | 120/0/0 | 100% | 22,539,249 | USD 0.605 | 0 (0%) | 0 |
| 100% | C advisory | 120/0/0 | 100% | 22,539,249 | USD 0.605 | 0 (0%) | 0 |
| 100% | D adaptive | 114/6/0 | 95% | 20,723,394 | USD 0.587 | 245,055 (1.2%) | 1,475,600 |
| 100% | E strict | 120/0/0 | 100% | 22,539,249 | USD 0.605 | 0 (0%) | 0 |
| 75% | A off | 120/0/0 | 100% | 22,539,249 | USD 0.605 | - | - |
| 75% | B observe | 120/0/0 | 100% | 22,539,249 | USD 0.605 | 0 (0%) | 0 |
| 75% | C advisory | 120/0/0 | 100% | 22,539,249 | USD 0.605 | 0 (0%) | 0 |
| 75% | D adaptive | 95/25/0 | 79.2% | 16,724,721 | USD 0.569 | 367,761 (2.1%) | 5,333,167 |
| 75% | E strict | 92/0/28 | 76.7% | 16,998,213 | USD 0.596 | 0 (0%) | 5,541,036 |
| 50% | A off | 120/0/0 | 100% | 22,539,249 | USD 0.605 | - | - |
| 50% | B observe | 120/0/0 | 100% | 22,539,249 | USD 0.605 | 0 (0%) | 0 |
| 50% | C advisory | 120/0/0 | 100% | 22,539,249 | USD 0.605 | 0 (0%) | 0 |
| 50% | D adaptive | 70/50/0 | 58.3% | 11,354,924 | USD 0.526 | 260,579 (2.2%) | 10,859,746 |
| 50% | E strict | 62/0/58 | 51.7% | 11,291,375 | USD 0.588 | 0 (0%) | 11,247,874 |
| 40% | A off | 120/0/0 | 100% | 22,539,249 | USD 0.605 | - | - |
| 40% | B observe | 120/0/0 | 100% | 22,539,249 | USD 0.605 | 0 (0%) | 0 |
| 40% | C advisory | 120/0/0 | 100% | 22,539,249 | USD 0.605 | 0 (0%) | 0 |
| 40% | D adaptive | 55/65/0 | 45.8% | 9,038,097 | USD 0.533 | 167,481 (1.8%) | 13,279,271 |
| 40% | E strict | 50/0/70 | 41.7% | 9,062,556 | USD 0.586 | 0 (0%) | 13,476,693 |

Consistency check, D: input tokens A spent on the executed tasks minus what D spent, versus APPLIED evidence (command_output_cap measured + context_budget limit) per level: 100%: 340,255 vs 340,255 (equal); 75%: 481,361 vs 481,361 (equal); 50%: 324,579 vs 324,579 (equal); 40%: 221,881 vs 221,881 (equal). Only the measured part is counted as savings; the limit part is a modeled consequence of the assumption that a pack fills its budget.

## Tables per budget level

### Budget level 100% of A (limit 22,875,249 tokens)

| Metric | A off | B observe | C advisory | D adaptive | E strict |
|---|---:|---:|---:|---:|---:|
| Completed (of 120) | 120 | 120 | 120 | 114 | 120 |
| Deferred (adaptive claim gate; not a failure) | 0 | 0 | 0 | 6 | 0 |
| Failed = blocked/rejected by strict (not completed) | 0 | 0 | 0 | 0 | 0 |
| Quality: good tasks / all tasks | 120 (100%) | 120 (100%) | 120 (100%) | 114 (95%) | 120 (100%) |
| Gold coverage, tasks that ran | 100% | 100% | 100% | 100% | 100% |
| Gold coverage, overall (not-run tasks count as uncovered) | 100% | 100% | 100% | 91.6% | 100% |
| Mandatory validations run | 24/24 | 24/24 | 24/24 | 24/24 | 24/24 |
| Input tokens (ESTIMATED) | 22,539,249 | 22,539,249 | 22,539,249 | 20,723,394 | 22,539,249 |
| Output tokens (ESTIMATED) | 336,000 | 336,000 | 336,000 | 314,500 | 336,000 |
| Redundant reads (tokens) | 7,639,104 | 7,639,104 | 7,639,104 | 7,197,730 | 7,639,104 |
| Rebuilt history on resume (tokens) | 2,504,027 | 2,504,027 | 2,504,027 | 2,286,504 | 2,504,027 |
| Estimated cost (ESTIMATED USD, illustrative prices) | USD 72.66 | USD 72.66 | USD 72.66 | USD 66.89 | USD 72.66 |
| Estimated cost per correct task (ESTIMATED) | USD 0.605 | USD 0.605 | USD 0.605 | USD 0.587 | USD 0.605 |
| Counted savings on executed tasks (MEASURED tokens only) | - | 0 (0%) | 0 (0%) | 245,055 (1.2%) | 0 (0%) |
| Modeled reduction from LIMITS on executed tasks (context_budget; NOT a saving) | - | 0 | 0 | 95,200 | 0 |
| Reservation headroom freed by holds (reserve_tokens; NOT a saving) | - | 0 | 0 | 185,903 | 0 |
| Reduction from NOT executing (tokens; NOT an improvement) | - | 0 | 0 | 1,475,600 | 0 |
| Human interventions (upper bound, one per deferred/blocked task) | not applicable (nothing stops) | not applicable (nothing stops) | not applicable (nothing stops) | 6 | 0 |
| Pending reservations at end | n/a | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) |
| Reserved tokens (sum of claims) | n/a | 4,810,813 | 4,810,813 | 4,326,470 | 4,810,813 |
| Consumption over reservation (tokens; tasks) | n/a | 18,064,436; 120 | 18,064,436; 120 | 16,711,424; 114 | 18,064,436; 120 |
| Overconsumption over project limit (tokens) | 0 | 0 | 0 | 0 | 0 |
| Duplicates counted (events counted twice) | n/a | 0 (120/120 replays detected) | 0 (120/120 replays detected) | 0 (114/114 replays detected) | 0 (120/120 replays detected) |
| Files containing the synthetic secret | n/a | 0 | 0 | 0 | 0 |
| Local wall time of the run (ms; MEASURED) | 14 | 1,951 | 4,683 | 4,021 | 2,070 |
| Peak RSS / peak heapUsed (MB; MEASURED, process-wide) | 116 / 22 | 160 / 34 | 173 / 37 | 178 / 41 | 191 / 43 |
| Max utilization (used + reserved) / limit | 100% | 98.6% | 98.9% | 92% | 98.6% |
| Would-defer claims (advisory preview) | n/a | n/a | 7 | n/a | n/a |

Adaptive levels per standalone operation (C advisory, D adaptive): C normal 862, optimize 271, reduce 134, essential 132, paused 0; D normal 862, optimize 282, reduce 134, essential 41, paused 0.

D effects by status at this level (decisions emitted; evidence in tokens or claims):

| Effect | PLANNED | APPLIED | ADVISORY_ONLY | UNSUPPORTED | Evidence kind: before -> after (APPLIED) |
|---|---:|---:|---:|---:|---|
| checkpoint | 9 | 0 | 0 | 0 | - |
| command_output_cap | 336 | 121 | 0 | 0 | measured: 566,755 -> 321,700 tokens |
| context_budget | 415 | 42 | 0 | 0 | limit: 336,000 -> 240,800 tokens |
| defer_claim | 0 | 6 | 0 | 0 | measured: 6 -> 0 claims |
| drop_redundant_refs | 0 | 0 | 0 | 196 | - |
| handoff | 0 | 0 | 503 | 0 | - |
| reserve_tokens | 6 | 30 | 0 | 0 | hold: 1,228,884 -> 1,042,981 tokens |

### Budget level 75% of A (limit 17,156,436 tokens)

| Metric | A off | B observe | C advisory | D adaptive | E strict |
|---|---:|---:|---:|---:|---:|
| Completed (of 120) | 120 | 120 | 120 | 95 | 92 |
| Deferred (adaptive claim gate; not a failure) | 0 | 0 | 0 | 25 | 0 |
| Failed = blocked/rejected by strict (not completed) | 0 | 0 | 0 | 0 | 28 |
| Quality: good tasks / all tasks | 120 (100%) | 120 (100%) | 120 (100%) | 95 (79.2%) | 92 (76.7%) |
| Gold coverage, tasks that ran | 100% | 100% | 100% | 100% | 100% |
| Gold coverage, overall (not-run tasks count as uncovered) | 100% | 100% | 100% | 73.5% | 72.1% |
| Mandatory validations run | 24/24 | 24/24 | 24/24 | 24/24 | 18/24 |
| Input tokens (ESTIMATED) | 22,539,249 | 22,539,249 | 22,539,249 | 16,724,721 | 16,998,213 |
| Output tokens (ESTIMATED) | 336,000 | 336,000 | 336,000 | 256,600 | 256,800 |
| Redundant reads (tokens) | 7,639,104 | 7,639,104 | 7,639,104 | 5,790,708 | 5,759,037 |
| Rebuilt history on resume (tokens) | 2,504,027 | 2,504,027 | 2,504,027 | 1,767,794 | 1,859,032 |
| Estimated cost (ESTIMATED USD, illustrative prices) | USD 72.66 | USD 72.66 | USD 72.66 | USD 54.02 | USD 54.85 |
| Estimated cost per correct task (ESTIMATED) | USD 0.605 | USD 0.605 | USD 0.605 | USD 0.569 | USD 0.596 |
| Counted savings on executed tasks (MEASURED tokens only) | - | 0 (0%) | 0 (0%) | 367,761 (2.1%) | 0 (0%) |
| Modeled reduction from LIMITS on executed tasks (context_budget; NOT a saving) | - | 0 | 0 | 113,600 | 0 |
| Reservation headroom freed by holds (reserve_tokens; NOT a saving) | - | 0 | 0 | 146,914 | 0 |
| Reduction from NOT executing (tokens; NOT an improvement) | - | 0 | 0 | 5,333,167 | 5,541,036 |
| Human interventions (upper bound, one per deferred/blocked task) | not applicable (nothing stops) | not applicable (nothing stops) | not applicable (nothing stops) | 25 | 28 |
| Pending reservations at end | n/a | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) |
| Reserved tokens (sum of claims) | n/a | 4,810,813 | 4,810,813 | 3,459,837 | 3,664,943 |
| Consumption over reservation (tokens; tasks) | n/a | 18,064,436; 120 | 18,064,436; 120 | 13,521,484; 95 | 13,590,070; 92 |
| Overconsumption over project limit (tokens) | 5,718,813 | 5,718,813 | 5,718,813 | 0 | 98,577 |
| Duplicates counted (events counted twice) | n/a | 0 (120/120 replays detected) | 0 (120/120 replays detected) | 0 (95/95 replays detected) | 0 (92/92 replays detected) |
| Files containing the synthetic secret | n/a | 0 | 0 | 0 | 0 |
| Local wall time of the run (ms; MEASURED) | 6 | 1,798 | 4,675 | 3,192 | 1,661 |
| Peak RSS / peak heapUsed (MB; MEASURED, process-wide) | 191 / 36 | 192 / 43 | 197 / 44 | 191 / 43 | 187 / 29 |
| Max utilization (used + reserved) / limit | 133.3% | 131.5% | 131.9% | 99% | 100.6% |
| Would-defer claims (advisory preview) | n/a | n/a | 35 | n/a | n/a |

Adaptive levels per standalone operation (C advisory, D adaptive): C normal 669, optimize 193, reduce 101, essential 104, paused 332; D normal 669, optimize 193, reduce 118, essential 134, paused 0.

D effects by status at this level (decisions emitted; evidence in tokens or claims):

| Effect | PLANNED | APPLIED | ADVISORY_ONLY | UNSUPPORTED | Evidence kind: before -> after (APPLIED) |
|---|---:|---:|---:|---:|---|
| checkpoint | 36 | 0 | 0 | 0 | - |
| command_output_cap | 300 | 145 | 0 | 0 | measured: 634,961 -> 267,200 tokens |
| context_budget | 397 | 48 | 0 | 0 | limit: 384,000 -> 270,400 tokens |
| defer_claim | 0 | 25 | 0 | 0 | measured: 25 -> 0 claims |
| drop_redundant_refs | 0 | 0 | 0 | 298 | - |
| handoff | 0 | 0 | 507 | 0 | - |
| reserve_tokens | 25 | 25 | 0 | 0 | hold: 976,773 -> 829,859 tokens |

### Budget level 50% of A (limit 11,437,624 tokens)

| Metric | A off | B observe | C advisory | D adaptive | E strict |
|---|---:|---:|---:|---:|---:|
| Completed (of 120) | 120 | 120 | 120 | 70 | 62 |
| Deferred (adaptive claim gate; not a failure) | 0 | 0 | 0 | 50 | 0 |
| Failed = blocked/rejected by strict (not completed) | 0 | 0 | 0 | 0 | 58 |
| Quality: good tasks / all tasks | 120 (100%) | 120 (100%) | 120 (100%) | 70 (58.3%) | 62 (51.7%) |
| Gold coverage, tasks that ran | 100% | 100% | 100% | 100% | 100% |
| Gold coverage, overall (not-run tasks count as uncovered) | 100% | 100% | 100% | 49.9% | 45.2% |
| Mandatory validations run | 24/24 | 24/24 | 24/24 | 20/24 | 12/24 |
| Input tokens (ESTIMATED) | 22,539,249 | 22,539,249 | 22,539,249 | 11,354,924 | 11,291,375 |
| Output tokens (ESTIMATED) | 336,000 | 336,000 | 336,000 | 183,300 | 172,800 |
| Redundant reads (tokens) | 7,639,104 | 7,639,104 | 7,639,104 | 3,818,926 | 3,738,450 |
| Rebuilt history on resume (tokens) | 2,504,027 | 2,504,027 | 2,504,027 | 1,085,795 | 1,260,131 |
| Estimated cost (ESTIMATED USD, illustrative prices) | USD 72.66 | USD 72.66 | USD 72.66 | USD 36.81 | USD 36.47 |
| Estimated cost per correct task (ESTIMATED) | USD 0.605 | USD 0.605 | USD 0.605 | USD 0.526 | USD 0.588 |
| Counted savings on executed tasks (MEASURED tokens only) | - | 0 (0%) | 0 (0%) | 260,579 (2.2%) | 0 (0%) |
| Modeled reduction from LIMITS on executed tasks (context_budget; NOT a saving) | - | 0 | 0 | 64,000 | 0 |
| Reservation headroom freed by holds (reserve_tokens; NOT a saving) | - | 0 | 0 | 103,938 | 0 |
| Reduction from NOT executing (tokens; NOT an improvement) | - | 0 | 0 | 10,859,746 | 11,247,874 |
| Human interventions (upper bound, one per deferred/blocked task) | not applicable (nothing stops) | not applicable (nothing stops) | not applicable (nothing stops) | 50 | 58 |
| Pending reservations at end | n/a | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) |
| Reserved tokens (sum of claims) | n/a | 4,810,813 | 4,810,813 | 2,441,070 | 2,428,714 |
| Consumption over reservation (tokens; tasks) | n/a | 18,064,436; 120 | 18,064,436; 120 | 9,097,154; 70 | 9,035,461; 62 |
| Overconsumption over project limit (tokens) | 11,437,625 | 11,437,625 | 11,437,625 | 100,600 | 26,551 |
| Duplicates counted (events counted twice) | n/a | 0 (120/120 replays detected) | 0 (120/120 replays detected) | 0 (70/70 replays detected) | 0 (62/62 replays detected) |
| Files containing the synthetic secret | n/a | 0 | 0 | 0 | 0 |
| Local wall time of the run (ms; MEASURED) | 6 | 1,761 | 4,292 | 2,164 | 1,049 |
| Peak RSS / peak heapUsed (MB; MEASURED, process-wide) | 187 / 29 | 187 / 28 | 197 / 28 | 187 / 28 | 187 / 29 |
| Max utilization (used + reserved) / limit | 200% | 197.3% | 197.9% | 100.9% | 100.2% |
| Would-defer claims (advisory preview) | n/a | n/a | 62 | n/a | n/a |

Adaptive levels per standalone operation (C advisory, D adaptive): C normal 471, optimize 103, reduce 95, essential 51, paused 679; D normal 471, optimize 103, reduce 95, essential 113, paused 0.

D effects by status at this level (decisions emitted; evidence in tokens or claims):

| Effect | PLANNED | APPLIED | ADVISORY_ONLY | UNSUPPORTED | Evidence kind: before -> after (APPLIED) |
|---|---:|---:|---:|---:|---|
| checkpoint | 62 | 0 | 0 | 0 | - |
| command_output_cap | 214 | 97 | 0 | 0 | measured: 407,879 -> 147,300 tokens |
| context_budget | 285 | 26 | 0 | 0 | limit: 208,000 -> 144,000 tokens |
| defer_claim | 0 | 50 | 0 | 0 | measured: 50 -> 0 claims |
| drop_redundant_refs | 0 | 0 | 0 | 278 | - |
| handoff | 0 | 0 | 391 | 0 | - |
| reserve_tokens | 46 | 18 | 0 | 0 | hold: 651,971 -> 548,033 tokens |

### Budget level 40% of A (limit 9,150,099 tokens)

| Metric | A off | B observe | C advisory | D adaptive | E strict |
|---|---:|---:|---:|---:|---:|
| Completed (of 120) | 120 | 120 | 120 | 55 | 50 |
| Deferred (adaptive claim gate; not a failure) | 0 | 0 | 0 | 65 | 0 |
| Failed = blocked/rejected by strict (not completed) | 0 | 0 | 0 | 0 | 70 |
| Quality: good tasks / all tasks | 120 (100%) | 120 (100%) | 120 (100%) | 55 (45.8%) | 50 (41.7%) |
| Gold coverage, tasks that ran | 100% | 100% | 100% | 100% | 100% |
| Gold coverage, overall (not-run tasks count as uncovered) | 100% | 100% | 100% | 40.8% | 37.8% |
| Mandatory validations run | 24/24 | 24/24 | 24/24 | 14/24 | 10/24 |
| Input tokens (ESTIMATED) | 22,539,249 | 22,539,249 | 22,539,249 | 9,038,097 | 9,062,556 |
| Output tokens (ESTIMATED) | 336,000 | 336,000 | 336,000 | 145,400 | 140,000 |
| Redundant reads (tokens) | 7,639,104 | 7,639,104 | 7,639,104 | 2,979,331 | 2,872,350 |
| Rebuilt history on resume (tokens) | 2,504,027 | 2,504,027 | 2,504,027 | 871,959 | 1,029,271 |
| Estimated cost (ESTIMATED USD, illustrative prices) | USD 72.66 | USD 72.66 | USD 72.66 | USD 29.30 | USD 29.29 |
| Estimated cost per correct task (ESTIMATED) | USD 0.605 | USD 0.605 | USD 0.605 | USD 0.533 | USD 0.586 |
| Counted savings on executed tasks (MEASURED tokens only) | - | 0 (0%) | 0 (0%) | 167,481 (1.8%) | 0 (0%) |
| Modeled reduction from LIMITS on executed tasks (context_budget; NOT a saving) | - | 0 | 0 | 54,400 | 0 |
| Reservation headroom freed by holds (reserve_tokens; NOT a saving) | - | 0 | 0 | 92,489 | 0 |
| Reduction from NOT executing (tokens; NOT an improvement) | - | 0 | 0 | 13,279,271 | 13,476,693 |
| Human interventions (upper bound, one per deferred/blocked task) | not applicable (nothing stops) | not applicable (nothing stops) | not applicable (nothing stops) | 65 | 70 |
| Pending reservations at end | n/a | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) | 0 (0 tokens) |
| Reserved tokens (sum of claims) | n/a | 4,810,813 | 4,810,813 | 1,934,302 | 1,987,033 |
| Consumption over reservation (tokens; tasks) | n/a | 18,064,436; 120 | 18,064,436; 120 | 7,249,195; 55 | 7,215,523; 50 |
| Overconsumption over project limit (tokens) | 13,725,150 | 13,725,150 | 13,725,150 | 33,398 | 52,457 |
| Duplicates counted (events counted twice) | n/a | 0 (120/120 replays detected) | 0 (120/120 replays detected) | 0 (55/55 replays detected) | 0 (50/50 replays detected) |
| Files containing the synthetic secret | n/a | 0 | 0 | 0 | 0 |
| Local wall time of the run (ms; MEASURED) | 6 | 1,800 | 4,420 | 1,399 | 821 |
| Peak RSS / peak heapUsed (MB; MEASURED, process-wide) | 187 / 24 | 187 / 29 | 196 / 29 | 187 / 28 | 187 / 28 |
| Max utilization (used + reserved) / limit | 250% | 246.6% | 247.4% | 100.4% | 100.6% |
| Would-defer claims (advisory preview) | n/a | n/a | 72 | n/a | n/a |

Adaptive levels per standalone operation (C advisory, D adaptive): C normal 398, optimize 84, reduce 71, essential 21, paused 825; D normal 398, optimize 98, reduce 57, essential 69, paused 0.

D effects by status at this level (decisions emitted; evidence in tokens or claims):

| Effect | PLANNED | APPLIED | ADVISORY_ONLY | UNSUPPORTED | Evidence kind: before -> after (APPLIED) |
|---|---:|---:|---:|---:|---|
| checkpoint | 72 | 0 | 0 | 0 | - |
| command_output_cap | 157 | 67 | 0 | 0 | measured: 289,481 -> 122,000 tokens |
| context_budget | 202 | 22 | 0 | 0 | limit: 176,000 -> 121,600 tokens |
| defer_claim | 0 | 65 | 0 | 0 | measured: 65 -> 0 claims |
| drop_redundant_refs | 0 | 0 | 0 | 204 | - |
| handoff | 0 | 0 | 309 | 0 | - |
| reserve_tokens | 55 | 13 | 0 | 0 | hold: 562,678 -> 470,189 tokens |

## Estimated versus measured

- ESTIMATED: every token count, every cost, every reservation, every saving. They come from the `bytes-lf/3.2@1` estimator over real file sizes and from fixed simulated command output.
- MEASURED (local only): wall time and process memory. Memory is process-wide and the 21 runs share one process, so peak RSS only grows and is indicative. Time includes the real ledger on disk and the real planning calls.
- MEASURED by a provider: nothing. There is no provider usage, latency or billing in this document.
- Reserved (estimate) versus consumed (simulated actual) is in each table (`Reserved tokens` against input + output).

## Interpretation

- 100%: D completed 114/120 (deferred 6), quality 95%, counted savings 245,055 measured input tokens (1.2%) on the tasks it executed (plus 95,200 modeled from context limits, not counted), plus 1,475,600 from not executing (not an improvement). E completed 120/120 (blocked 0), quality 100%, counted savings 0 on executed tasks and 0 from not executing. Overconsumption over the limit: A 0, B 0, C 0, D 0, E 0.
- 75%: D completed 95/120 (deferred 25), quality 79.2%, counted savings 367,761 measured input tokens (2.1%) on the tasks it executed (plus 113,600 modeled from context limits, not counted), plus 5,333,167 from not executing (not an improvement). E completed 92/120 (blocked 28), quality 76.7%, counted savings 0 on executed tasks and 5,541,036 from not executing. Overconsumption over the limit: A 5,718,813, B 5,718,813, C 5,718,813, D 0, E 98,577.
- 50%: D completed 70/120 (deferred 50), quality 58.3%, counted savings 260,579 measured input tokens (2.2%) on the tasks it executed (plus 64,000 modeled from context limits, not counted), plus 10,859,746 from not executing (not an improvement). E completed 62/120 (blocked 58), quality 51.7%, counted savings 0 on executed tasks and 11,247,874 from not executing. Overconsumption over the limit: A 11,437,625, B 11,437,625, C 11,437,625, D 100,600, E 26,551.
- 40%: D completed 55/120 (deferred 65), quality 45.8%, counted savings 167,481 measured input tokens (1.8%) on the tasks it executed (plus 54,400 modeled from context limits, not counted), plus 13,279,271 from not executing (not an improvement). E completed 50/120 (blocked 70), quality 41.7%, counted savings 0 on executed tasks and 13,476,693 from not executing. Overconsumption over the limit: A 13,725,150, B 13,725,150, C 13,725,150, D 33,398, E 52,457.

Only the "counted savings" figure is a defensible optimization: it is MEASURED evidence from `command_output_cap`. Lower totals reached by running fewer tasks are lower quality, not savings. At 100% the limit equals what A consumes, so the final claims meet the essential/paused levels and D still defers a few tasks: with a limit that tight, adaptive protects the limit at the price of completing fewer tasks. D never exceeds the limit by more than the last in-flight task; A, B and C (which never stop) exceed it by the amount shown.

## Comparison with the previous run (40% only)

The previous run reported D at 40% with quality 98/120 = 81.7%, 22 tasks deferred, 7.23M input tokens and USD 25.67 estimated. Those figures are NOT comparable with the 40% row of this run, for two reasons that make this run more conservative:

1. The previous D reused session context by reference (`ContextLedger`), dropped references and assumed a handoff on resume. That reuse is not an adaptive effect (the handoff is ADVISORY_ONLY; `drop_redundant_refs` is UNSUPPORTED) and it produced most of D's apparent savings. This run simulates no session reuse in any mode, so D saves only what its APPLIED effects prove.
2. The previous run applied the planned cap and multiplier to every step. This run applies them only where the product does (see D definition) and counts them only with evidence.

## Limitations

- The corpus is the tracked `packages/*/src/**/*.ts` files of the working tree at run time, so absolute token totals move when those files change; compare modes inside one run, not across runs.
- Simulated traces over real files. A real agent may read ranges, ask again after truncation, or behave differently.
- Quality is an operational definition (full gold content delivered, mandatory validation run). It does not capture the effect of a smaller `foker context` pack or a capped command summary on the correctness of real code. The context and exec effects are therefore reported as measured token reductions with that quality impact NOT modeled. Treat them as upper bounds on benefit.
- Shares of plain/explicit/anchored calls, the context-call frequency and the 8000-token pack are assumptions. Real savings scale with how often hosts call `foker context` and `foker exec` without explicit budgets.
- Only `command_output_cap` has MEASURED token evidence. `context_budget` is a limit: the benchmark assumes each pack fills its budget, so the modeled reduction is shown apart and never counted. `reserve_tokens` is a hold (headroom, not consumption). `defer_claim` removes a claim (the work does not run). `checkpoint` stays PLANNED: this simulation writes no checkpoints (the CLI does). `prefer_cheaper`, `avoid_delegations`, `redistribute_shares`, `reclaim_reservations` and `handoff` are ADVISORY_ONLY and `drop_redundant_refs` is UNSUPPORTED: none is counted. No catalog is given to the planner, so `prefer_cheaper` never appears.
- Human interventions are an upper bound: one per deferred or blocked task. A single decision (raising the limit) could release several.
- Constants of `planAdaptive` (multipliers, caps, thresholds) are hypotheses. A benchmark with real providers is pending and needs explicit authorization.
- Savings from tasks that did not run are never counted as improvement.
