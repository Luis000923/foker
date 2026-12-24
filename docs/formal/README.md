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
| [`MigrationRestore`](../../formal/core/MigrationRestore.tla) | checkpoints and `foker migrate --restore` | kill or full disk at any write, a content that is lost, an edit by somebody else, repeated restores |
| [`Trust`](../../formal/core/Trust.tla) | trust in the commands of a workspace | a change while the person answers, a change after the copy, an unreadable definition, withdrawal |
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

## Tooling

TLC is `tla2tools.jar` v1.7.4, the stable release, pinned by sha256 in `formal/tlc.lock.json`. The SHA-1 of the file is the
one in the notes of the release, and nixpkgs pins the same sha256. The project rebuilds the assets of v1.8.0 under the same
tag, so a pin of that version stops working without notice, as it did on 2026-12-24. v1.7.4 also fixes liveness checking
with several workers. A jar with another checksum is refused, never accepted with a warning.

## Measures

16 cores, 15 GB of memory, TLC 2.19 (v1.7.4), Java 27, 2026-12-24. The states are those of the configurations that
must pass; a CI runner with 4 vCPU takes several times longer.

| Profile | Checks | Configurations | Mutants and witnesses | Distinct states | Wall time | Largest TLC process |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| FAST | 167 | 28 | 139 | 3,023,951 | 109 s | 1,732 MiB |

| Configuration | Generated | Distinct | Depth | Time | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| `AutonomyEnforced.cfg` | 5,198,829 | 887,320 | 26 | 13.7 s | 1,718 MiB |
| `AutonomyFast.cfg` | 5,259,465 | 903,280 | 26 | 13.9 s | 1,732 MiB |
| `AutonomyGrantsFast.cfg` | 1,367,759 | 142,497 | 17 | 3.1 s | 837 MiB |
| `AutonomyGrantsLive.cfg` | 24 | 20 | 7 | 2.1 s | 121 MiB |
| `AutonomyLive.cfg` | 545 | 289 | 11 | 2.9 s | 176 MiB |
| `BudgetFast.cfg` | 1,127,792 | 28,992 | 17 | 5.3 s | 1,007 MiB |
| `BudgetFeasibleFast.cfg` | 20,747 | 6,302 | 7 | 4.8 s | 211 MiB |
| `BudgetFeasibleLive.cfg` | 2,927 | 949 | 7 | 4.3 s | 197 MiB |
| `BudgetImportFast.cfg` | 334,592 | 29,408 | 9 | 10.3 s | 492 MiB |
| `BudgetShares.cfg` | 380 | 20 | 1 | 2.6 s | 180 MiB |
| `BudgetUpgradeFast.cfg` | 1,901,951 | 59,792 | 17 | 7.9 s | 1,635 MiB |
| `FileLockFast.cfg` | 95,036 | 32,894 | 28 | 6.0 s | 388 MiB |
| `FileLockForeign.cfg` | 1,010 | 283 | 8 | 2.9 s | 152 MiB |
| `FileLockLiveBoot.cfg` | 25,376 | 9,950 | 17 | 8.6 s | 355 MiB |
| `InstallLockFast.cfg` | 986,005 | 282,999 | 43 | 15.7 s | 542 MiB |
| `InstallLockLive.cfg` | 61,861 | 21,215 | 35 | 11.5 s | 413 MiB |
| `LockOrderFast.cfg` | 32,888 | 9,001 | 15 | 3.8 s | 237 MiB |
| `LockOrderLive.cfg` | 4,980 | 2,034 | 12 | 4.6 s | 238 MiB |
| `MigrationRunFast.cfg` | 198,155 | 78,444 | 35 | 7.6 s | 327 MiB |
| `MigrationRunLive.cfg` | 391,252 | 155,272 | 35 | 37.0 s | 834 MiB |
| `RunControlFast.cfg` | 45,514 | 17,126 | 40 | 5.3 s | 296 MiB |
| `RunControlLive.cfg` | 4,064 | 1,856 | 37 | 3.9 s | 236 MiB |
| `SyncTxFast.cfg` | 37,710 | 18,389 | 39 | 4.4 s | 258 MiB |
| `SyncTxLive.cfg` | 75,287 | 36,723 | 39 | 10.0 s | 414 MiB |
| `TaskBeginFast.cfg` | 2,613 | 1,182 | 31 | 3.1 s | 112 MiB |
| `TaskBeginLive.cfg` | 4,787 | 2,300 | 31 | 4.0 s | 200 MiB |
| `TaskTxnFast.cfg` | 670,067 | 218,732 | 38 | 13.6 s | 598 MiB |
| `TaskTxnLive.cfg` | 199,800 | 76,682 | 42 | 20.2 s | 783 MiB |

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
| The work that a cut restore took away was still called finished | `MigrationRestore:latetasks` | `migration-restore-formal.test.ts` |
| A repeated restore did not check the state that leads back | `MigrationRestore:noheal` | `migration-restore-formal.test.ts` |
| A repeated restore replaced a file whose saved content was lost | `MigrationRestore:noheal` | `migration-restore-formal.test.ts` |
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
  left by a killed Git needs a person. Foker cannot tell a half-made worktree from one that somebody edited before the
  start had ended: it moves the folder aside with all its files, never deletes it, and prints where it is. The commits that a person makes in the workspace are not modelled.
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
