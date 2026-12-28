# Formal verification

TLA+ models of the mechanisms that Foker cannot afford to get wrong, checked with TLC
([ADR-068](../adr/ADR-068-formal-verification.md)). It is an internal quality tool: Foker, its packages and its agents
never need Java or TLC. The results, guarantees and limits of the last version are in the
[verification report](VERIFICATION-REPORT.md).

**What a green result means.** TLC visited every state of a small model, with the bounds of its `.cfg`, and no property
failed. It does not prove the TypeScript code. The code is joined to the models by tests that reproduce the traces
([traceability](traceability.md)); the differences that are known are under [Limits](#limits).

## Models

| Model | Mechanism | Faults that it explores |
| --- | --- | --- |
| [`FileLock`](../../formal/core/FileLock.tla) | engine locks: tasks, state, budget, session, registry, and `foker sync` | kill at any step, reused pid, restart, another host, a contender with an old view, a crash while recovering, a delete that Windows refuses |
| [`InstallLock`](../../formal/core/InstallLock.tla) | lock generations of `@foker/install` | kill, reused pid, simultaneous takeover |
| [`LockOrder`](../../formal/core/LockOrder.tla) | the order in which commands nest their locks | every interleaving of eight command paths |
| [`TaskBegin`](../../formal/core/TaskBegin.tla) | creation of a task with a client token | kill at any step, torn intent, a reader that recovers meanwhile, retries |
| [`TaskTxn`](../../formal/core/TaskTxn.tla) | transaction journal and signed approvals | kill, failed write, torn last line, edit, expiry, revocation, withdrawal, replay |
| [`SyncTx`](../../formal/core/SyncTx.tla) | journaled `foker sync` and `foker init` | kill, failed write, an edit at any moment, also through an old handle, simultaneous runs |
| [`SyncLock`](../../formal/core/SyncLock.tla) | the folder that holds the lock of `foker sync`, made and removed by each run | a kill at any step, a holder that sweeps beside a live contender, a folder that goes away under a file |
| [`MigrationRun`](../../formal/core/MigrationRun.tla) | `foker migrate`: start, decide, rollback | kill at any step, deleted workspace, simultaneous commands |
| [`MigrationRestore`](../../formal/core/MigrationRestore.tla) | checkpoints and `foker migrate --restore` | kill or full disk at any write, a content that is lost, an edit by somebody else, repeated restores |
| [`MigrationClose`](../../formal/core/MigrationClose.tla) | from an increment to a closed task: scope, absent checks, status | a cut claim, a cancelled task, an edit after a verification, an agent that acts for the person |
| [`MigrationFinish`](../../formal/core/MigrationFinish.tla) | after the code exists: comparison, correction, rehearsal, `autofoker finish` | kill between two steps, refused work, a proof of other files, a correction that an agent holds, accepted work that was edited before its commit |
| [`Trust`](../../formal/core/Trust.tla) | trust in the commands of a workspace | a change while the person answers, a change after the copy, an unreadable definition, withdrawal |
| [`Checkpoint`](../../formal/core/Checkpoint.tla) | Autofoker checkpoints: chain, retention, recovery point | a damaged, lost or planted file, a removal that fails, a kill in the retention |
| [`Resume`](../../formal/core/Resume.tla) | who takes an item out of a pause | kill, a pause or a registry that appears while the person answers, expiry, replay, another caller |
| [`RunControl`](../../formal/core/RunControl.tla) | Autofoker queue: claim, budget hold, pause, cancel, takeover | kill, change of host or provider, exhausted budget, a person acting at any moment |
| [`Budget*`](../../formal/budget/README.md) | token ledger, import, adaptive claims | see [its results](../budget/formal-verification.md) |
| [`Autonomy*`](../autonomy/formal-verification.md) | leases, grants, recovery | see its document |

## Why a green model is not vacuous

- **Mutants.** Every property of `formal/core` has at least one known defect that must violate it, and exactly that
  property. Defects that were found in the real code are mutants too. A mutant that passes fails the profile.
- **Witnesses.** Interesting states (a takeover, a half rollback, a reused pid) must be reachable.
- **Dead actions.** An action that never happens says nothing about the code, so it fails the profile, unless the
  manifest declares that only a mutant takes it. One configuration of FAST per model measures it, in every profile
  (`coverage` in the manifest).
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
time, `--traces DIR` keeps the trace of an unexpected result. `--profile extended` has two larger domains of the budget that
never ended; it runs only on demand. The limits per check are in [`formal/profiles.json`](../../formal/profiles.json). Small
checks run together (1 GiB each); large ones (4 GiB) run beside them where the computer has room, and alone in CI.
TLC writes its states to `~/.cache/foker-tools/tla/states` (`FOKER_TLC_STATES`), never to a temporary folder in memory;
DEEP needs some 10 GB free there. `FOKER_TLC_JOBS`, `FOKER_TLC_SMALL_XMX`, `FOKER_TLC_XMX` and `FOKER_TLC_TIMEOUT`
change that.

## Tooling

TLC is `tla2tools.jar` v1.7.4, the stable release, pinned by sha256 in `formal/tlc.lock.json`. The SHA-1 of the file is the
one in the notes of the release, and nixpkgs pins the same sha256. The project rebuilds the assets of v1.8.0 under the same
tag, so a pin of that version stops working without notice, as it did on 2026-12-24. v1.7.4 also fixes liveness checking
with several workers. A jar with another checksum is refused, never accepted with a warning.

## Measures

10 cores (16 threads), 15 GB of memory, TLC 2.19 (v1.7.4), Java 27, 2026-12-26. The states are those of the
configurations that must pass. The times change by some 5 % with the temperature of the computer.

| Profile | Checks | Configurations | Mutants and witnesses | Distinct states | Wall time | Largest TLC process |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| FAST | 283 | 41 | 242 | 3,649,739 | 89 s | 1,706 MiB |
| STANDARD | 304 | 62 | 242 | 28,036,408 | 269 s | 2,149 MiB |
| RELEASE | 315 | 73 | 242 | 148,314,756 | 978 s | 2,641 MiB |
| DEEP (Actions, 4 vCPU, `f3429cd`) | 270 | 66 | 204 | 440,889,496 | 6,896 s and 6,089 s, in two jobs | 3,256 MiB |
| DEEP (Actions, 4 vCPU, `e7e4958`, with #105) | 298 | 71 | 227 | 446,816,137 | 10,036 s and 8,447 s, in two jobs | 3,284 MiB |

Before the models `Checkpoint` and `Resume`, the edits at any moment of `SyncTx` and the refused deletes of `FileLock`,
FAST took 109 s with 167 checks, STANDARD 360 s with 182 and RELEASE 906 s with 189 and 83 million states. What made them
faster, without a smaller domain or a property less:

- Large checks run beside the small ones, the longest first (the order of the last run is kept in
  `~/.cache/foker-tools/tla/times.json`; every check still runs).
- Coverage is measured once per model.
- `BudgetLive.cfg` had nine states for each real one, because two labels of the last step were part of the state.
- The recovery point of `Checkpoint` is evaluated without building the set that it belongs to.
- A process of `FileLock` that ended forgets its local variables, which nothing could read again. The quotient is exact
  ([how it was checked](VERIFICATION-REPORT.md#filelockwidecfg-from-incomplete-to-complete)).

What was tried and gave nothing: other sums in the budget models, a fingerprint set out of the heap, compact object
headers, more heap and a shared archive of classes. Results are never reused from another run: a stored verdict would save
time only where nothing changed, and `--only MODEL` already checks one model alone.

Every check of the table passed. Outside it:

- DEEP runs in Actions in two jobs on 4 vCPU: `Autonomy.cfg` has one of its own. Its last result is in the
  [report](VERIFICATION-REPORT.md#performance-and-states-explored).
- `FileLockWide.cfg` (one more token than `FileLockDeep.cfg`) ends since the last change of the model: 45,344,803 generated and
  10,014,833 distinct states, depth 45, 445 s with 10 workers and 4,130 MiB. It is part of DEEP.
- `Budget.cfg` and `BudgetWide.cfg` (EXTENDED) have never ended. They are **incomplete** and prove nothing beyond the prefix that
  was visited.

| Configuration | Generated | Distinct | Depth | Time | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| `AutonomyEnforced.cfg` | 5,198,829 | 887,320 | 26 | 12.6 s | 1,698 MiB |
| `AutonomyFast.cfg` | 5,259,465 | 903,280 | 26 | 17.2 s | 1,696 MiB |
| `AutonomyGrantsFast.cfg` | 1,367,759 | 142,497 | 17 | 4.6 s | 773 MiB |
| `AutonomyGrantsLive.cfg` | 24 | 20 | 7 | 1.1 s | 100 MiB |
| `AutonomyGrantsStandard.cfg` | 2,309,231 | 236,929 | 18 | 5.4 s | 1,199 MiB |
| `AutonomyLive.cfg` | 545 | 289 | 11 | 1.3 s | 107 MiB |
| `AutonomyStandard.cfg` | 43,131,281 | 7,162,864 | 34 | 81.8 s | 2,139 MiB |
| `BudgetFast.cfg` | 1,127,792 | 28,992 | 17 | 9.2 s | 1,179 MiB |
| `BudgetFeasible.cfg` | 7,708,149 | 1,666,129 | 9 | 139.8 s | 1,064 MiB |
| `BudgetFeasibleFast.cfg` | 20,747 | 6,302 | 7 | 1.8 s | 109 MiB |
| `BudgetFeasibleLive.cfg` | 2,927 | 949 | 7 | 1.4 s | 122 MiB |
| `BudgetFeasibleWide.cfg` | 15,906,158 | 2,852,473 | 11 | 254.6 s | 1,155 MiB |
| `BudgetImport.cfg` | 19,041,856 | 1,357,120 | 12 | 300.8 s | 1,046 MiB |
| `BudgetImportFast.cfg` | 334,592 | 29,408 | 9 | 9.3 s | 348 MiB |
| `BudgetLive.cfg` | 605,350 | 17,833 | 14 | 17.0 s | 571 MiB |
| `BudgetMulti.cfg` | 21,353,940 | 2,287,532 | 16 | 213.4 s | 1,008 MiB |
| `BudgetMultiAdaptive.cfg` | 14,454,483 | 1,746,768 | 15 | 112.5 s | 1,009 MiB |
| `BudgetShares.cfg` | 380 | 20 | 1 | 1.1 s | 98 MiB |
| `BudgetStandard.cfg` | 9,243,545 | 189,998 | 17 | 26.2 s | 1,673 MiB |
| `BudgetUpgrade.cfg` | 89,047,144 | 2,373,888 | 18 | 750.6 s | 2,641 MiB |
| `BudgetUpgradeFast.cfg` | 1,901,951 | 59,792 | 17 | 7.3 s | 1,571 MiB |
| `CheckpointFast.cfg` | 129,013 | 80,151 | 19 | 11.3 s | 323 MiB |
| `CheckpointStandard.cfg` | 4,723,529 | 2,400,544 | 24 | 101.6 s | 863 MiB |
| `FileLockFast.cfg` | 27,561 | 8,190 | 22 | 1.7 s | 131 MiB |
| `FileLockForeign.cfg` | 707 | 179 | 8 | 1.2 s | 109 MiB |
| `FileLockLive.cfg` | 78,772 | 24,505 | 21 | 17.9 s | 563 MiB |
| `FileLockLiveBoot.cfg` | 9,827 | 3,239 | 13 | 5.5 s | 260 MiB |
| `FileLockLiveSharing.cfg` | 7,705 | 2,671 | 16 | 3.4 s | 204 MiB |
| `FileLockSharing.cfg` | 47,934 | 13,347 | 29 | 2.8 s | 159 MiB |
| `FileLockStandard.cfg` | 362,836 | 90,418 | 32 | 29.5 s | 519 MiB |
| `InstallLockFast.cfg` | 986,005 | 282,999 | 43 | 8.9 s | 451 MiB |
| `InstallLockLive.cfg` | 61,861 | 21,215 | 35 | 8.6 s | 237 MiB |
| `InstallLockStandard.cfg` | 1,139,053 | 329,783 | 51 | 11.8 s | 472 MiB |
| `LockOrderDeep.cfg` | 271,720 | 56,059 | 18 | 2.1 s | 409 MiB |
| `LockOrderFast.cfg` | 32,888 | 9,001 | 15 | 1.4 s | 116 MiB |
| `LockOrderLive.cfg` | 4,980 | 2,034 | 12 | 1.6 s | 105 MiB |
| `MigrationCloseDeep.cfg` | 856,632 | 242,636 | 35 | 7.1 s | 456 MiB |
| `MigrationCloseFast.cfg` | 6,545 | 2,090 | 16 | 1.3 s | 108 MiB |
| `MigrationCloseLive.cfg` | 6,545 | 2,090 | 16 | 1.3 s | 115 MiB |
| `MigrationCloseStandard.cfg` | 79,284 | 23,450 | 23 | 1.6 s | 115 MiB |
| `MigrationFinishDeep.cfg` | 37,487,624 | 7,972,112 | 59 | 163.8 s | 544 MiB |
| `MigrationFinishFast.cfg` | 81,549 | 22,245 | 27 | 1.7 s | 117 MiB |
| `MigrationFinishLive.cfg` | 81,549 | 22,245 | 27 | 4.3 s | 155 MiB |
| `MigrationFinishStandard.cfg` | 820,771 | 198,926 | 35 | 10.0 s | 320 MiB |
| `MigrationRestoreDeep.cfg` | 21,515,019 | 10,922,775 | 60 | 65.8 s | 2,120 MiB |
| `MigrationRestoreFast.cfg` | 249,944 | 136,740 | 45 | 10.0 s | 445 MiB |
| `MigrationRestoreLive.cfg` | 34,206 | 20,561 | 42 | 3.4 s | 181 MiB |
| `MigrationRestoreStandard.cfg` | 2,897,808 | 1,415,329 | 46 | 40.0 s | 758 MiB |
| `MigrationRunDeep.cfg` | 112,057,485 | 25,882,565 | 51 | 146.2 s | 2,221 MiB |
| `MigrationRunFast.cfg` | 198,155 | 78,444 | 35 | 6.0 s | 270 MiB |
| `MigrationRunLive.cfg` | 391,252 | 155,272 | 35 | 38.2 s | 768 MiB |
| `MigrationRunStandard.cfg` | 2,178,966 | 709,641 | 43 | 16.3 s | 590 MiB |
| `ResumeFast.cfg` | 428,299 | 112,614 | 27 | 10.6 s | 439 MiB |
| `ResumeSigned.cfg` | 20,326 | 7,187 | 21 | 1.3 s | 115 MiB |
| `ResumeStandard.cfg` | 10,087,663 | 2,549,996 | 40 | 76.2 s | 704 MiB |
| `RunControlFast.cfg` | 45,514 | 17,126 | 40 | 2.4 s | 155 MiB |
| `RunControlLive.cfg` | 4,064 | 1,856 | 37 | 1.4 s | 125 MiB |
| `RunControlStandard.cfg` | 512,322 | 169,222 | 47 | 7.5 s | 456 MiB |
| `SyncTxDeep.cfg` | 98,505,628 | 38,182,008 | 118 | 558.5 s | 2,057 MiB |
| `SyncTxFast.cfg` | 137,673 | 61,873 | 58 | 6.6 s | 329 MiB |
| `SyncTxLive.cfg` | 274,975 | 123,587 | 58 | 20.5 s | 624 MiB |
| `SyncTxStandard.cfg` | 1,358,765 | 538,036 | 84 | 16.3 s | 673 MiB |
| `TaskBeginFast.cfg` | 2,613 | 1,182 | 31 | 1.2 s | 107 MiB |
| `TaskBeginLive.cfg` | 4,787 | 2,300 | 31 | 1.5 s | 121 MiB |
| `TaskBeginStandard.cfg` | 13,220 | 4,867 | 36 | 1.4 s | 119 MiB |
| `TaskTxnDeep.cfg` | 104,457,164 | 25,283,658 | 59 | 227.2 s | 2,200 MiB |
| `TaskTxnFast.cfg` | 670,067 | 218,732 | 38 | 10.5 s | 452 MiB |
| `TaskTxnLive.cfg` | 199,800 | 76,682 | 42 | 23.2 s | 871 MiB |
| `TaskTxnStandard.cfg` | 4,480,112 | 1,296,054 | 49 | 44.6 s | 761 MiB |
| `TrustDeep.cfg` | 26,001,312 | 5,153,054 | 27 | 32.5 s | 1,943 MiB |
| `TrustFast.cfg` | 354,251 | 96,573 | 17 | 3.7 s | 262 MiB |
| `TrustLive.cfg` | 27,846 | 8,445 | 14 | 2.0 s | 101 MiB |
| `TrustStandard.cfg` | 5,941,042 | 1,327,845 | 23 | 24.2 s | 592 MiB |

The time is the one of the largest profile that has the check, with others running beside it.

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
| A sync overwrote an edit saved between its last comparison and the `rename` | `SyncTx:overwrite` | `sync-transaction.test.ts` |
| The rollback of a sync did the same | `SyncTx:undoover` | `sync-transaction.test.ts` |
| A sync that ended deleted the files of a contender that was alive | `SyncLock:sweeplive` | `sync-transaction.test.ts` |
| A sync failed with an error of the system when another one removed the folder | `SyncLock:noretry` | `sync-transaction.test.ts` |
| One damaged checkpoint hid every later one | `Checkpoint:prevonly` | `checkpoint.test.ts` |
| Anything but the command line could lift the pause of a person | `Resume:cliOnly` | `resume.test.ts` |
| An agent could cancel what a person had paused and add it again | `Resume:cancel` | `resume.test.ts` |
| A right that Windows kept blocked an abandoned lock while a server lived | `FileLock:nosweep` | `windows-sharing.test.ts` |
| A reused pid kept an abandoned installer lock for ever | `InstallLock:pidonly` | `install.test.ts` |

The traces are in [`formal/core/traces/`](../../formal/core/traces/). The defects that TLC found before in the budget are
in [its document](../budget/formal-verification.md#counterexamples).

## What was evaluated and where it is

A new model is written only when no other one is responsible for the mechanism.

| Candidate | Decision |
| --- | --- |
| Retention of checkpoints, recovery while one is deleted | New model `Checkpoint`: no other one covers the chain |
| Who resumes an item | New model `Resume`; `RunControl` keeps the queue and only uses its result |
| Conflicts of `foker sync` | Extended `SyncTx`: the edit can come at any step, and through an old handle |
| Two syncs at the same moment | New model `SyncLock` for the folder; the lock itself is the one of `FileLock` |
| Deletes that Windows refuses | Extended `FileLock` (`FileLockSharing.cfg`, `FileLockLiveSharing.cfg`). Elsewhere a refused write is the failed write of `TaskTxn`, `SyncTx` and `MigrationRestore` |
| Interrupted file operations | Already in every model: a kill between any two steps |
| Recovery of migration workspaces | Already in `MigrationRun` (start, rollback) and `MigrationRestore` (states, pruning of old contents) |
| Cleanup of old state | `Checkpoint` and `MigrationRestore` (`PruneLists`) model the only two places that delete history. Backups in `.foker/backups` are never deleted by Foker, so there is nothing to model |
| Two Windows programs with the same file open | Not modelled: it is one refused or failed operation, which is covered. The codes and the retries are tested in `windows-sharing.test.ts` |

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
- **`foker sync` has a narrow window.** A program that opened a file before the run and writes to it after the last
  comparison of the moved file loses that write. The mutant `SyncTx:window` shows it; the main configurations exclude it.
- **A process is judged by pid, start time and boot.** Where the start time cannot be read, and in locks written by older
  versions, a reused pid can keep an abandoned lock. The engine refuses to judge a lock of another host.
- **Migration.** The model assumes that nobody deletes the workspace while a command writes in it. A `.git/index.lock`
  left by a killed Git needs a person. Foker cannot tell a half-made worktree from one that somebody edited before the
  start had ended: it moves the folder aside with all its files, never deletes it, and prints where it is. The commits
  that a person makes in the workspace are not modelled. The copy never writes in a file that already exists. Without
  hard links it writes the new file in its place, so an edit of it in the same instant can mix with it; if that copy is
  cut, the next start names the file, and a person deletes it or says that it stays.
  An original that is edited while it is copied can give a mixed copy, as with any copy.
- **Human pauses.** Without an authorization registry an agent that detaches from its session and opens a terminal looks
  like a person: the mutant `Resume:detached` shows it, and `ResumeSigned.cfg` that the registry removes it. An agent
  with a shell can also edit the files of the project ([ADR-070](../adr/ADR-070-who-leaves-a-pause.md)).
- **Checkpoints.** Their hash has no key: it finds damage, not a forger who writes a whole chain. A planted file is told
  from shortened history only while the start of that history can be read.
- **Not modelled:** the contents of checks, cryptography (a signature is valid or not), the
  integrity of the whole ledger file against a malicious writer, and the error codes and retries of Windows. Tests cover
  them.
- **Fairness.** The temporal properties assume that a live process keeps running and that somebody repeats a command that
  was cut. Each `LiveSpec` states its assumptions. They are checked only in small domains and without symmetry.
- **Symmetry** reduces the safety configurations. Some of those also check action properties (`[][A]_vars`): TLC tests
  them on each step, not on cycles, and they treat every process alike. The fast ones were also run without symmetry,
  with the same result.
- Some configurations set `CHECK_DEADLOCK FALSE` because their counters run out and the model ends by design; there
  progress is checked by the temporal properties.
