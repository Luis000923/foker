# Formal verification report: 0.1.6-beta.4.1

State of the TLA+ models of Foker at the end of the consolidation of `0.1.6-beta.4.1` (`f3429cd`), with the changes that this
report comes with and the pull requests #105 (`37ea034`), #107 (`9128100`) and #108 (`42c0353`), which were merged meanwhile. The guide for daily work is
[README.md](README.md); the join between each property and the code is in [traceability.md](traceability.md).

**What this shows.** TLC visited every state of small models of the critical mechanisms, and no property failed.
**What it does not show.** That the TypeScript or Rust code is correct, that Foker as a whole is correct, or that a larger
domain has no counterexample. Nothing here is a mathematical proof of the product.

## Inventory

Counted from the `.cfg` files and the manifests. `TypeOK` counts as one invariant in each model that has it. An action
property is checked on every step (`[][A]_vars`); a liveness property is checked on cycles, under fairness, in a smaller
domain and without symmetry. Both are temporal formulas.

| Model | Mechanism | Main source (`packages/`) | Invariants | Action properties | Liveness | Configurations | Mutants | Witnesses |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [`Checkpoint`](../../formal/core/Checkpoint.tla) | recovery points of Autofoker, their chain and retention | `autofoker/src/checkpoint.ts` | 6 | 1 | 0 | 3 | 8 | 4 |
| [`FileLock`](../../formal/core/FileLock.tla) | lock files of the engine | `engine/src/tasks/storage.ts` | 5 | 0 | 3 | 9 | 12 | 6 |
| [`InstallLock`](../../formal/core/InstallLock.tla) | lock of the installer | `install/src/state.ts` | 3 | 0 | 1 | 3 | 5 | 3 |
| [`LockOrder`](../../formal/core/LockOrder.tla) | order in which commands nest their locks | `engine/src/tasks/storage.ts` | 2 | 0 | 1 | 3 | 2 | 1 |
| [`MigrationClose`](../../formal/core/MigrationClose.tla) | from an increment to a closed task: scope, absent checks, status | `autofoker/src/tasks.ts` | 14 | 0 | 1 | 4 | 17 | 6 |
| [`MigrationFinish`](../../formal/core/MigrationFinish.tla) | comparison, correction, rehearsal and `autofoker finish` | `autofoker/src/finish.ts` | 9 | 0 | 1 | 4 | 11 | 4 |
| [`MigrationRestore`](../../formal/core/MigrationRestore.tla) | saved states of a migration | `autofoker/src/migration/recover.ts` | 6 | 2 | 1 | 4 | 11 | 5 |
| [`MigrationRun`](../../formal/core/MigrationRun.tla) | start, decisions and rollback of a migration | `autofoker/src/migration/run.ts` | 6 | 1 | 1 | 4 | 11 | 5 |
| [`Resume`](../../formal/core/Resume.tla) | who takes an item out of a pause | `autofoker/src/resume.ts` | 7 | 0 | 0 | 4 | 12 | 5 |
| [`RunControl`](../../formal/core/RunControl.tla) | claims, pauses and reservations of the queue | `autofoker/src/workflow.ts` | 7 | 1 | 1 | 4 | 10 | 6 |
| [`SyncTx`](../../formal/core/SyncTx.tla) | `foker sync` and its rollback | `cli/src/sync-transaction.ts` | 8 | 0 | 1 | 4 | 14 | 7 |
| [`TaskBegin`](../../formal/core/TaskBegin.tla) | creation of a task | `engine/src/tasks/index.ts` | 6 | 0 | 1 | 4 | 7 | 4 |
| [`TaskTxn`](../../formal/core/TaskTxn.tla) | transitions of a task and signed approvals | `engine/src/tasks/journal.ts` | 9 | 3 | 2 | 4 | 15 | 8 |
| [`Trust`](../../formal/core/Trust.tla) | trust in the commands of a repository | `engine/src/authz/trust.ts` | 3 | 1 | 1 | 4 | 8 | 4 |
| [`Autonomy`](../../formal/budget/Autonomy.tla) | sessions, leases, grants and evidence | `engine/src/authz/model.ts` | 11 | 4 | 1 | 5 | 16 | 0 |
| [`AutonomyGrants`](../../formal/budget/AutonomyGrants.tla) | grants of planned items | `engine/src/resolve/grants.ts` | 4 | 3 | 1 | 4 | 9 | 0 |
| [`Budget`](../../formal/budget/Budget.tla) | ledger of the token budget | `autofoker/src/budget/ledger.ts` | 9 | 12 | 2 | 9 | 2 | 0 |
| [`BudgetFeasible`](../../formal/budget/BudgetFeasible.tla) | policy that defers claims | `autofoker/src/budget/adaptive.ts` | 6 | 4 | 2 | 4 | 2 | 0 |
| [`BudgetImport`](../../formal/budget/BudgetImport.tla) | import of usage | `autofoker/src/budget/ledger.ts` | 5 | 4 | 0 | 2 | 1 | 0 |
| [`BudgetMulti`](../../formal/budget/BudgetMulti.tla) | several reservations and adaptive plans | `autofoker/src/budget/adaptive.ts` | 9 | 5 | 0 | 2 | 1 | 0 |
| **20 models** | | | **135** | **41** | **21** | **84** | **174** | **68** |

- **Invariants:** 135.
- **Temporal properties:** 62 (41 action properties and 21 liveness properties).
- **Mutants:** 174. Each is a known defect that must violate exactly the property that its manifest names.
- **Witnesses:** 68 interesting states that must be reachable, so that a green model is not an empty one.

`MigrationClose` came with the pull request #105 and `MigrationFinish` with #107. They are not in `0.1.6-beta.4.1`.

## Performance and states explored

10 cores (16 threads), 15 GB of memory, TLC 2.19 (v1.7.4), Java 27, 2026-12-26. The states are those of the configurations
that must pass. Every check gave the verdict that was expected.

| Profile | Checks | Configurations | Mutants and witnesses | Distinct states | Wall time | Largest TLC process |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| FAST | 283 | 41 | 242 | 3,649,739 | 89 s | 1,706 MiB |
| STANDARD | 304 | 62 | 242 | 28,036,408 | 269 s | 2,149 MiB |
| RELEASE | 315 | 73 | 242 | 148,314,756 | 978 s | 2,641 MiB |
| DEEP (Actions, 4 vCPU, `f3429cd`) | 270 | 66 | 204 | 440,889,496 | 6,896 s and 6,089 s, in two jobs | 3,256 MiB |
| DEEP (Actions, 4 vCPU, `e7e4958`, with #105) | 298 | 71 | 227 | 446,816,137 | 10,036 s and 8,447 s, in two jobs | 3,284 MiB |

The present time of RELEASE is accepted. The earlier target of 900 seconds does not block a release, and no domain, property
or invariant was reduced to reach it.

### EXTENDED

Two domains of the budget remain in this profile, `Budget.cfg` and `BudgetWide.cfg`. They are **incomplete**.

- `Budget.cfg`: a run in Actions ([51998844000](https://github.com/Luis000923/Foker/actions/runs/51998844000), on `f3429cd`) was cut by its
  limit of 355 minutes. It had visited 41,259,391 distinct states (2,263,795,373 generated, depth 14) without a violation, and
  10,675,897 were waiting. The queue had stopped growing, but nobody knows how much was left.
- `BudgetWide.cfg`: that run did not reach it. Its longest run is local, with an earlier revision of the model: 13,577,988
  distinct states (depth 8, 25 min) without a violation.

### `FileLockWide.cfg`: from incomplete to complete

This domain (five tokens) had been stopped after 105.8 million distinct states without an end. The cause was in the model: a
process that had ended kept the local variables of its last attempt, and nothing could read them again, because `Start` sets
all of them. The same is true of `ok`, the result of the comparison made under the right, after its only reader `DropRight`:
every later path writes it again in `Check` before that step. States that differed only in this dead memory were counted as different. The
model now forgets it.

The change is a quotient and not a smaller domain. Without symmetry, the old model seen through a `VIEW` that hides the
variables of an ended process, and `ok` outside the steps `unlink` and `drop`, and the new model have the same generated states, distinct states and depth in three domains:

| Domain | Generated | Distinct | Depth |
| --- | ---: | ---: | ---: |
| `FileLockFast.cfg` | 291,929 | 82,970 | 22 |
| `FileLockSharing.cfg` | 538,822 | 143,923 | 29 |
| `FileLockLiveBoot.cfg` | 10,259 | 3,293 | 13 |

All the mutants and witnesses of the model still give their result. `FileLockWide.cfg` ends with 45,344,803 generated and
10,014,833 distinct states, depth 45, in 445 s with 10 workers and a process of 4,130 MiB, without a violation. It moved from
EXTENDED to DEEP.

## Real defects fixed

TLC, or the review that a model started, found these defects in the code. Each has a test that failed before its correction,
and the old behaviour stays as a mutant.

- 22 in the core mechanisms: [table with mutant and test](README.md#real-defects-found).
- 10 in the closing of a migration, with the pull requests #105 and #107: the five mutants marked as fixed in each of
  [`MigrationClose.checks.json`](../../formal/core/MigrationClose.checks.json) and
  [`MigrationFinish.checks.json`](../../formal/core/MigrationFinish.checks.json).
- 2 in the token budget: usage with unknown counts that was forgotten after a compaction, and states compacted by an
  older version that had no tally for each operation ([counterexamples](../budget/formal-verification.md#counterexamples)).

This last revision found no new defect in the code. It found one in the model (the dead memory above) and gaps in the
traceability (below).

## Counterexamples

- [`formal/core/traces/`](../../formal/core/traces/) keeps 15 traces of the defects of the core.
- A mutant is a counterexample that can be produced again: `node scripts/verify-formal.mjs --only SyncTx:agelock --traces DIR`.
- Some counterexamples were errors of a model and not of the code. They are recorded with their reason in the
  [budget](../budget/formal-verification.md#counterexamples) and [autonomy](../autonomy/formal-verification.md) documents.
- Two mutants show limits that are known and still there: `SyncTx:window` (a write through a handle that was open before the
  run) and `Resume:detached` (an agent in a terminal of its own, without a registry).
- No configuration that must pass has a counterexample.

## Correspondence with the code

[traceability.md](traceability.md) gives, for each property of `formal/core`, the mutant that violates it, the place in the
code and the tests. A test of the project fails if a place or a test that is cited no longer exists.

That a cited test exists does not show that it would notice the defect. For `Checkpoint`, `Resume`, `SyncTx`, `FileLock` and
`RunControl` this was checked: the code was broken in 47 ways, at least one for each property except `TypeOK`, and only the
tests that the row cites were run. All 47 are now detected. The first pass left some alive, and they were corrected:

| Property | What was missing |
| --- | --- |
| `Checkpoint.OneFaultIsNotAll` | No test refused a retention of one checkpoint. New test |
| `Resume.LiftIsRecorded` | No test checked that a pause stays when its record cannot be written. New test |
| `Resume.SignatureOnce` | The cited test did not depend on the marker of use. It cites the concurrent replay test |
| `FileLock.MutualExclusion` | The test of an old lock with a living owner was cited only by another property |
| `FileLock.HolderKeepsLock`, `RightIsExclusive` | The tests of a blind release and of the right of a living process existed and were not cited |
| `SyncTx.EditKept`, `StagingIsHarmless`, `JournalCoversChanges` | The row named a test or a place that was too general |

The 47 were repeated, with the same result, on the code that the pull requests #105, #107 and #108 changed. The other models,
`MigrationClose` and `MigrationFinish` among them, have the same table, and their mutants were not repeated in the code. `MigrationRun.CommandsEnd` cites no
test: that every command of a migration ends is shown only in the model.

## Assumptions

- **File system.** `rename`, `link` and `unlink` are atomic, and what `fsync` returned is durable. Network file systems and a
  power cut that reorders writes are out.
- **Steps.** One step is one file operation. A process can be killed between any two.
- **Processes.** A process is judged by pid, start time and boot. A lock of another host is never judged.
- **Fairness.** A live process keeps running, and somebody repeats a command that was cut.
- **Cryptography.** A signature is valid or not. A hash has no collisions.
- **People.** A person acts at any moment and is told from an agent as [ADR-070](../adr/ADR-070-who-leaves-a-pause.md) says.
- **Symmetry.** Processes and sessions are interchangeable in the safety configurations. The liveness ones do not use it.

## Guarantees within the explored domains

Two or three processes, one to three faults and few operations, as each `.cfg` says:

- **Locks.** Never two holders, a living holder never loses its lock, and an abandoned lock is recovered while
  somebody keeps asking for it (if every process has ended, it stays until the next one).
- **`foker sync`.** All or nothing after a cut, and an edit of a person is kept, except in the window of `SyncTx:window`.
- **Tasks and approvals.** A signed approval has at most one effect, is spent before it, and never starts after its expiry.
- **Pauses.** Only a person takes an item out of a pause, with a record, and where a registry exists with a signature that is
  used once.
- **Autofoker.** One damaged checkpoint does not hide the others, a finished item holds no budget, and an uncertain
  reservation is not released.
- **Migrations.** The original does not change, a restore that was cut can be repeated, and work of others is kept.
- **Trust.** Only what a person was shown and confirmed runs.
- **Budget.** Usage is counted once, unknown usage never becomes zero, and no agent raises its own limit.

## Limitations

- A defect that needs more processes, faults or steps than the domain is not seen.
- The join with the code is by tests and by reading. There is no refinement proof and no extraction.
- `Budget.cfg` and `BudgetWide.cfg` have never been completed. They prove nothing beyond the prefix that was visited. The
  domains of the budget that do end are `BudgetCore.cfg` and the smaller ones.
- The contents of checks, the error codes and retries of Windows, and a writer that forges a whole ledger are not modelled.
- The rest is under [Limits](README.md#limits).

## Installation of `0.1.6-beta.4.1` on other platforms

The packages that were published in the private registry were installed in clean runners of GitHub Actions
([run 52000310916](https://github.com/Luis000923/Foker/actions/runs/52000310916)). The run built the JavaScript packages again from `f3429cd`, took
the native ones from the run that had built them, and compared the SHA-256 of each with the published file before
installing it from a registry inside the runner.

| Runner | Native package | Result |
| --- | --- | --- |
| `macos-15` | `@foker/core-darwin-arm64` | passed |
| `macos-15-intel` | `@foker/core-darwin-x64` | passed |
| `windows-2025` | `@foker/core-win32-x64-msvc` | passed |

Each one checked the version, the sha512 of the 11 installed packages, `doctor`, `sync --check`, `map` and `context`, that a pause
is not lifted without a person, that a damaged checkpoint is skipped, that `sync` keeps the text of a person, a migration
with checkpoint, restore and rollback, and the uninstall. The native package of `linux-x64` was built on the computer of the
maintainer, so that run does not compare it. The same script passed there. `linux-arm64` was compared and not installed.

## Effect of the pull requests #105, #107 and #108

The first two added the models `MigrationClose` and `MigrationFinish` and changed sources that are modelled here, so earlier results did not cover them:

| Changed source | Models concerned |
| --- | --- |
| `autofoker/src/migration/`, `tasks.ts`, `finish.ts`, `engine/src/capabilities.ts` | `MigrationClose`, `MigrationFinish`, `MigrationRun`, `MigrationRestore` |
| `autofoker/src/workflow.ts`, `store.ts`, `continuity.ts`, `evidence.ts` | `RunControl`, `Resume`, `Checkpoint`, `AutonomyGrants` |
| `engine/src/tasks/transaction.ts`, `gates.ts`, `baseline.ts` | `TaskTxn`, `TaskBegin`, `Autonomy` |
| `engine/src/authz/preflight.ts`, `engine/src/config.ts`, `engine/src/scope.ts` | `Trust`, `TaskTxn` |

| Verification on the new code | Result |
| --- | --- |
| STANDARD on the merge `37ea034` ([run 52003999923](https://github.com/Luis000923/Foker/actions/runs/52003999923)) | 286 checks, as expected |
| STANDARD on the merge `9128100` ([run 52023948445](https://github.com/Luis000923/Foker/actions/runs/52023948445)) | 304 checks, as expected |
| STANDARD on the merge `42c0353` ([run 52035381481](https://github.com/Luis000923/Foker/actions/runs/52035381481)) | 304 checks, as expected |
| FAST, STANDARD and RELEASE with the present models, on this computer | The table above |
| The 47 changes in the code and the tests that the traceability cites | All detected |
| DEEP with #105 and without #107 ([run 52009052508](https://github.com/Luis000923/Foker/actions/runs/52009052508)) | 298 checks, as expected, `FileLockWide.cfg` and `Autonomy.cfg` among them |

#108 changes no model, so TLC gives the same result; what was repeated is the join with the code. It touches three modelled
sources. `migration/recover.ts` (`MigrationRestore`) saves a checkpoint after a comparison that proves more than the earlier
ones, with the write and the prune that the model describes; a test restores such a checkpoint. The step that discards it
when a file changed during the copy is not in the model and no test covers it. `workflow.ts` (`RunControl`) changes the
advice and the text that an agent gets, not claims, pauses or reservations. `integrations/src/sync.ts` changes the plan of a sync,
before the transaction that `SyncTx` describes.

DEEP was not repeated after #107. That pull request changes no earlier model, and its own largest configuration,
`MigrationFinishDeep.cfg`, is also in RELEASE.

A model does not read the code: a green profile on a new commit shows that the models still hold, and the tests show that
the code still follows them. When a source of the first table changes again, repeat RELEASE and DEEP before publishing,
regenerate `traceability.md` with `node scripts/verify-formal.mjs --matrix`, and break the code again for its properties.

## How to reproduce

Java 11 or later. No user of Foker needs it.

```bash
pnpm install && pnpm build
node scripts/verify-formal.mjs --fetch --profile fast     # downloads the pinned TLC the first time
node scripts/verify-formal.mjs --profile standard
node scripts/verify-formal.mjs --profile release --json release.json
node scripts/verify-formal.mjs --profile deep             # hours, 10 GB free in ~/.cache
node scripts/verify-formal.mjs --profile deep --only FileLockWide.cfg
npx vitest run packages/autofoker/test/formal-runner.test.ts
```

The jar is pinned by SHA-256 in `formal/tlc.lock.json`. The number of states of a configuration that passes is always the
same; the time is not, and the depth can change by one with several workers. With several workers, the states visited before a violation change from run to run.
