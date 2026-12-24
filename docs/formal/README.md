# Formal verification

TLA+ models of the mechanisms that Foker cannot afford to get wrong, checked with TLC
([ADR-068](../adr/ADR-068-formal-verification.md)). It is an internal quality tool: Foker, its packages and its agents
never need Java or TLC.

**What a green result means.** TLC visited every state of a small model, with the bounds of its `.cfg`, and no property
failed. It does not prove the TypeScript code. The code is joined to the models by tests that reproduce the traces
([traceability](traceability.md)); the differences that are known are under [Limits](#limits).

## Models

| Model | Mechanism | Faults that it explores |
| --- | --- | --- |
| [`FileLock`](../../formal/core/FileLock.tla) | engine locks: tasks, state, budget, session, registry | kill at any step, reused pid, restart, another host, a contender with an old view, a crash while recovering |
| [`InstallLock`](../../formal/core/InstallLock.tla) | lock generations of `@foker/install` | kill, reused pid, simultaneous takeover |
| [`LockOrder`](../../formal/core/LockOrder.tla) | the order in which commands nest their locks | every interleaving of eight command paths |
| [`TaskBegin`](../../formal/core/TaskBegin.tla) | creation of a task with a client token | kill at any step, torn intent, a reader that recovers meanwhile, retries |
| [`TaskTxn`](../../formal/core/TaskTxn.tla) | transaction journal and signed approvals | kill, failed write, torn last line, edit, expiry, revocation, withdrawal, replay |
| [`SyncTx`](../../formal/core/SyncTx.tla) | journaled `foker sync` and `foker init` | kill, failed write, an edit by a person during the run, simultaneous runs |
| [`MigrationRun`](../../formal/core/MigrationRun.tla) | `foker migrate`: start, decide, rollback | kill at any step, deleted workspace, simultaneous commands |
| [`RunControl`](../../formal/core/RunControl.tla) | Autofoker queue: claim, budget hold, pause, cancel, takeover | kill, change of host or provider, exhausted budget, a person acting at any moment |
| [`Budget*`](../../formal/budget/README.md) | token ledger, import, adaptive claims | see [its results](../budget/formal-verification.md) |
| [`Autonomy*`](../autonomy/formal-verification.md) | leases, grants, recovery | see its document |

## Why a green model is not vacuous

- **Mutants.** Every property of `formal/core` has at least one known defect that must violate it, and exactly that
  property. Defects that were found in the real code are mutants too. A mutant that passes fails the profile.
- **Witnesses.** Interesting states (a takeover, a half rollback, a reused pid) must be reachable.
- **Dead actions.** FAST runs every configuration with coverage; an action that never happens fails the profile. The
  other profiles do the same for the models without large configurations.
- **Same properties in every profile.** A test compares them. Safety and temporal properties have configurations of
  their own (`<Model>Fast.cfg`, `<Model>Live.cfg`), so a temporal property is checked in a smaller domain than a safety one
  and does not grow in every profile. The bounds are the constants of each `.cfg`.

Every mutant and witness runs in every profile.

## Profiles

| Profile | Command | When |
| --- | --- | --- |
| FAST | `pnpm verify:formal:fast` | pull requests that touch a model, a modelled source or the runner |
| STANDARD | `pnpm verify:formal` | integrations into `main` |
| DEEP | `pnpm verify:formal:deep` | every week and on demand |
| RELEASE | `pnpm verify:formal:release` | before publishing (manual dispatch of the `Formal (TLA+)` workflow) |

`--only TaskTxn` checks one model, `--only TaskTxn:nomarker` one check, `--fetch` downloads the pinned jar the first
time, `--traces DIR` keeps the trace of an unexpected result. `--profile extended` has larger bounds that never ended; it
runs only on a developer's computer. The limits per check are in
[`formal/profiles.json`](../../formal/profiles.json). Small checks run together (1 GiB each); large ones run alone
(4 GiB). `FOKER_TLC_JOBS`, `FOKER_TLC_SMALL_XMX`, `FOKER_TLC_XMX` and `FOKER_TLC_TIMEOUT` change that.

## Measures

16 cores, 15 GB of memory, TLC 2026.12.16.022133, Java 27, 2026-12-24. The states are those of the configurations that
must pass; a CI runner with 4 vCPU takes several times longer.

| Profile | Checks | Configurations | Mutants and witnesses | Distinct states | Wall time | Largest TLC process |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| FAST | 167 | 28 | 139 | 3,023,951 | 138 s | 1,954 MiB |

| Configuration | Generated | Distinct | Depth | Time | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| `AutonomyEnforced.cfg` | 5,198,829 | 887,320 | 26 | 24.3 s | 1,954 MiB |
| `AutonomyFast.cfg` | 5,259,465 | 903,280 | 26 | 24.5 s | 1,938 MiB |
| `AutonomyGrantsFast.cfg` | 1,367,759 | 142,497 | 17 | 3.3 s | 1,032 MiB |
| `AutonomyGrantsLive.cfg` | 24 | 20 | 7 | 2.3 s | 118 MiB |
| `AutonomyLive.cfg` | 545 | 289 | 11 | 2.9 s | 169 MiB |
| `BudgetFast.cfg` | 1,127,792 | 28,992 | 17 | 7.9 s | 1,114 MiB |
| `BudgetFeasibleFast.cfg` | 20,747 | 6,302 | 7 | 4.4 s | 225 MiB |
| `BudgetFeasibleLive.cfg` | 2,927 | 949 | 7 | 3.6 s | 232 MiB |
| `BudgetImportFast.cfg` | 334,592 | 29,408 | 9 | 12.2 s | 496 MiB |
| `BudgetShares.cfg` | 380 | 20 | 1 | 2.9 s | 178 MiB |
| `BudgetUpgradeFast.cfg` | 1,901,951 | 59,792 | 17 | 12.7 s | 1,654 MiB |
| `FileLockFast.cfg` | 95,036 | 32,894 | 28 | 6.5 s | 303 MiB |
| `FileLockForeign.cfg` | 1,010 | 283 | 9 | 2.2 s | 135 MiB |
| `FileLockLiveBoot.cfg` | 25,376 | 9,950 | 17 | 9.3 s | 531 MiB |
| `InstallLockFast.cfg` | 986,005 | 282,999 | 43 | 16.1 s | 538 MiB |
| `InstallLockLive.cfg` | 61,861 | 21,215 | 35 | 11.1 s | 517 MiB |
| `LockOrderFast.cfg` | 32,888 | 9,001 | 15 | 3.6 s | 247 MiB |
| `LockOrderLive.cfg` | 4,980 | 2,034 | 12 | 4.0 s | 180 MiB |
| `MigrationRunFast.cfg` | 198,155 | 78,444 | 35 | 7.6 s | 348 MiB |
| `MigrationRunLive.cfg` | 391,252 | 155,272 | 35 | 37.5 s | 805 MiB |
| `RunControlFast.cfg` | 45,514 | 17,126 | 40 | 4.9 s | 275 MiB |
| `RunControlLive.cfg` | 4,064 | 1,856 | 37 | 3.7 s | 202 MiB |
| `SyncTxFast.cfg` | 37,710 | 18,389 | 39 | 4.5 s | 293 MiB |
| `SyncTxLive.cfg` | 75,287 | 36,723 | 39 | 9.3 s | 475 MiB |
| `TaskBeginFast.cfg` | 2,613 | 1,182 | 31 | 3.1 s | 209 MiB |
| `TaskBeginLive.cfg` | 4,787 | 2,300 | 31 | 4.2 s | 231 MiB |
| `TaskTxnFast.cfg` | 670,067 | 218,732 | 38 | 13.4 s | 585 MiB |
| `TaskTxnLive.cfg` | 199,800 | 76,682 | 42 | 19.6 s | 938 MiB |

## Real defects found

Each one was reproduced by a test that failed, then fixed, and stays as a mutant.

| Defect | Mutant | Test |
| --- | --- | --- |
| The journal of a new task could be closed by another command | `TaskBegin:nolock` | `task-begin-formal.test.ts` |
| A creation cut after its event was not listed; a retry made a second task | `TaskBegin:hidden` | `task-begin-formal.test.ts` |
| A signed transition that failed after its commit was marked as aborted | `TaskTxn:blindabort` | `ftie7-linearization.test.ts` |
| A rollback overwrote what another command had saved | `MigrationRun:staleread` | `migration-formal.test.ts` |
| A rollback cut between the two folders was never finished | `MigrationRun:onecopy` | `migration-formal.test.ts` |
| A half-made worktree was taken as complete | `MigrationRun:gitdir` | `migration-formal.test.ts` |
| The tasks of a cut start were not linked | `MigrationRun:losttasks` | `migration-formal.test.ts` |
| A workspace created again kept links to tasks that were gone | `MigrationRun:staleitems` | `migration-formal.test.ts` |
| A decision that waited for a start was saved in the wrong folder | `MigrationRun:wronghome` | `migration-formal.test.ts` |
| A claim took a task that a cut claim had cancelled | `RunControl:deadtask` | `claim-formal.test.ts` |
| The reservation of a cut claim blocked its item for ever | `RunControl:sticky` | `claim-formal.test.ts` |
| A sync older than one hour lost its lock while it was alive | `SyncTx:agelock` | `sync-transaction.test.ts` |
| A reused pid kept an abandoned installer lock for ever | `InstallLock:pidonly` | `install.test.ts` |

The traces are in [`formal/core/traces/`](../../formal/core/traces/). The defects that TLC found before in the budget are
in [its document](../budget/formal-verification.md#counterexamples).

## Working with a counterexample

1. Keep the trace (`--traces DIR`; CI prints it).
2. Decide whether the model or the code is wrong, reading the code and not the model.
3. Wrong model: correct it and say why in the commit. Never weaken a property to make a run pass.
4. Real defect: write a test that fails, fix the cause, and add the old behaviour as a mutant.
5. Run the profile again and renew the table: `node scripts/verify-formal.mjs --matrix`.

## Limits

- **Bounded domains.** Two or three processes, one to three faults and a few operations. A defect that needs more is not
  seen. Raising the bounds is the job of DEEP.
- **Steps are atomic.** A step stands for one file operation (`link`, `rename`, `unlink`, an append). The models trust
  the file system: `rename` and `link` are atomic and an `fsync` is durable. A power cut that reorders writes and network
  file systems are not modelled.
- **`foker sync` has a window.** There is no compare-and-swap for files: an edit that lands between the last comparison
  and the `rename` is overwritten. The mutant `SyncTx:window` shows it; the main configurations exclude it.
- **A process is judged by pid, start time and boot.** Where the start time cannot be read, and in locks written by older
  versions, a reused pid can keep an abandoned lock. The engine refuses to judge a lock of another host.
- **Migration.** The model assumes that nobody deletes the workspace while a command writes in it. A `.git/index.lock`
  left by a killed Git needs a person. The commits that a person makes in the workspace are not modelled.
- **Human pauses.** `HumanStopHolds` is about Foker's commands. The command line refuses `unpause` from an agent, but the
  exported function `unpauseItem()` does not know its caller, and an agent with a shell can edit the files of the project.
- **Not modelled:** the contents of checks, cryptography (a signature is valid or not), the checkpoint retention, the
  integrity of the whole ledger file against a malicious writer, and Windows-specific sharing errors. Tests cover them.
- **Fairness.** The temporal properties assume that a live process keeps running and that somebody repeats a command that
  was cut. Each `LiveSpec` states its assumptions. They are checked only in small domains and without symmetry.
- **Symmetry** reduces the safety configurations. Some of those also check action properties (`[][A]_vars`): TLC tests
  them on each step, not on cycles, and they treat every process alike. The fast ones were also run without symmetry,
  with the same result.
- Some configurations set `CHECK_DEADLOCK FALSE` because their counters run out and the model ends by design; there
  progress is checked by the temporal properties.
