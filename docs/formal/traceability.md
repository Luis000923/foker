# Traceability of the formal models

Generated from `formal/core/*.checks.json` with `node scripts/verify-formal.mjs --matrix`; do not edit the tables. A test
(`packages/autofoker/test/formal-runner.test.ts`) fails when the tables are old, when a property has no mutant, or when
the code or the test that a row names does not exist. The budget and autonomy models have their own mapping in
[formal/budget/README.md](../../formal/budget/README.md).

A row says that the property was checked on the bounded model and that the tests exercise the real code. It does not say
that the code was proved.

## Checkpoint

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `NewestIsUsed` | A resume starts from the last checkpoint written, whatever happened to older files. | `prevonly`, `first` | autofoker/src/checkpoint.ts: const anchored = (c: AutofokerCheckpoint) | autofoker/test/checkpoint.test.ts: a damaged newest checkpoint does not hide the ones written after it<br>autofoker/test/checkpoint.test.ts: nor does one whose predecessor was lost |
| `PausesKept` | The retention never removes a pause. | `pauses` | autofoker/src/checkpoint.ts: if (c.reason === 'pause') continue | autofoker/test/checkpoint.test.ts: S11 never prunes pause checkpoints |
| `AlwaysAPoint` | While a checkpoint can be read there is a recovery point. | `strict` | autofoker/src/checkpoint.ts: const anchor = sorted.findIndex(anchored) | autofoker/test/checkpoint.test.ts: S12 a truncated checkpoint file is ignored |
| `DamageIsKept` | A damaged checkpoint is kept and its number is not used again. | `reuse` | autofoker/src/checkpoint.ts: seq: Math.max( | autofoker/test/checkpoint.test.ts: S12 a truncated checkpoint file is ignored |
| `PlantedIsRefused` | A file that no writer made is not a recovery point. | `nochain`, `headless` | autofoker/src/checkpoint.ts: isolated: predecessor missing | autofoker/test/review-fixes.test.ts: R8 a newer checkpoint whose predecessor is missing<br>autofoker/test/checkpoint.test.ts: a file without prev is not a new start while the one before can be read |
| `OneFaultIsNotAll` | The retention leaves at least two checkpoints. | `keepone` | autofoker/src/checkpoint.ts: async function prune(<br>schemas/schemas/autofoker-models.schema.json: "retain": { "type": "integer", "minimum": 2 | autofoker/test/checkpoint.test.ts: default retention is 20 without a catalog |

## FileLock

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `MutualExclusion` | At most one live process works under the lock. | `ageonly`, `noright` | engine/src/tasks/storage.ts: function lockVerdict<br>engine/src/tasks/storage.ts: function reclaimRight | engine/test/lock-reclaim.test.ts: keeps contenders exclusive while owners end one after another<br>engine/test/lock-reclaim.test.ts: never moves a live lock taken after the view was read |
| `HolderKeepsLock` | Nobody removes or moves the lock of a live holder. | `nocheck`, `moveaside`, `blindrel` | engine/src/tasks/storage.ts: function reclaimRight | engine/test/lock-reclaim.test.ts: never moves a live lock taken after the view was read<br>engine/test/ftie5.test.ts: un lock antiguo pero vivo no se rompe por antigüedad |
| `RightIsExclusive` | Only one process at a time may remove one abandoned lock. | `noright-two` | engine/src/tasks/storage.ts: function reclaimRight | engine/test/lock-reclaim.test.ts: recovers in a single attempt when the right was left behind |
| `ForeignKept` | A lock written on another computer is never judged by its pid. | `anyhost` | engine/src/tasks/storage.ts: function lockVerdict | engine/test/ftie5.test.ts: otro host o propietario desconocido: falla cerrado, nunca se rompe |
| `AbandonedRecovered` | A lock whose owner ended (crash, restart, reused pid) is recovered. | `pidonly`, `noboot`, `norightrec` | engine/src/tasks/storage.ts: function lockVerdict<br>engine/src/tasks/storage.ts: function pidReused | engine/test/ftie5.test.ts: PID reutilizado (mismo pid vivo, otra hora de inicio): huérfano<br>engine/test/ftie5.test.ts: reinicio del sistema (boot_id distinto): huérfano aunque el pid exista<br>engine/test/lock-reclaim.test.ts: recovers after several processes ended while removing it |
| `ContenderFinishes` | A process that asks for the lock gets it or an answer. | `pidonly-live` | engine/src/tasks/storage.ts: function acquireLock | engine/test/ftie7-linearization.test.ts: timeout acotado: registry.lock ajeno retenido |
| `LeftoverRemoved` | A lock file that Windows does not let a live process delete does not block the others until that process ends. | `nosweep` | engine/src/tasks/storage.ts: function removeLater | engine/test/windows-sharing.test.ts: a lock that could not be deleted on release goes away while its process lives<br>engine/test/windows-sharing.test.ts: a right that could not be deleted does not keep the abandoned lock |

## InstallLock

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `MutualExclusion` | At most one live installer holds the lock. | `steal`, `overwrite`, `norelist` | install/src/state.ts: export async function acquireLock | install/test/install.test.ts: serializes concurrent runs and takes over a stale lock |
| `HolderIsHighest` | The holder always has the newest generation, so nobody can pass it. | `steal-order` | install/src/state.ts: export async function acquireLock | install/test/install.test.ts: serializes concurrent runs and takes over a stale lock |
| `AbandonedRecovered` | The lock of an installer that ended is passed over, also when its pid was reused. | `pidonly` | install/src/state.ts: async function free<br>engine/src/tasks/storage.ts: function processEnded | install/test/install.test.ts: an abandoned installer lock whose pid was reused is recovered |

## LockOrder

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `NoCircularWait` | No set of commands waits for each other. | `inverted` | engine/src/tasks/storage.ts: function withLock<br>engine/src/authz/registry.ts: registry.lock | engine/test/ftie7-linearization.test.ts: orden global: registry.lock pedido con un lock de tarea tomado falla al instante<br>engine/test/ftie7-linearization.test.ts: reentrada: registry.lock dentro de registry.lock falla al instante |
| `CommandsEnd` | Every command that takes several locks ends. | `inverted-live` | engine/src/tasks/storage.ts: function withLock | engine/test/ftie7-linearization.test.ts: timeout acotado: registry.lock ajeno retenido |

## MigrationClose

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `Executable` | A task of a plan has a scope that an agent can claim, or says from the start what stops it. | `wholescope` | autofoker/src/tasks.ts: splitScope(asked<br>autofoker/src/workflow.ts: export async function claimItem | autofoker/test/migration-closure.test.ts: 2. every task of a plan can be claimed<br>cli/test/migration-journey.test.ts: a task that asks for protected files leaves them to a person |
| `NothingDropped` | What an agent may not do stays in the plan as a step of a person. | `dropscope` | autofoker/src/tasks.ts: splitScope(asked | cli/test/migration-journey.test.ts: a task that asks for protected files leaves them to a person |
| `NoNewPermission` | Dividing a task gives no agent a permission. | `reorder` | autofoker/src/tasks.ts: splitScope(asked | cli/test/migration-journey.test.ts: a task that asks for protected files leaves them to a person |
| `OnlyPersonConfirms` | Only a person closes the step of a person. | `selfconfirm` | autofoker/src/tasks.ts: export async function confirmPersonStep | cli/test/migration-journey.test.ts: a task that asks for protected files leaves them to a person |
| `OnlyPersonDecidesPolicy` | No agent accepts an alternative or a command for itself. | `selfpolicy` | engine/src/capabilities.ts: export async function requiredChecks | cli/test/migration-journey.test.ts: no lint and no tests, and no policy |
| `AbsentIsNotPassed` | A check that did not run closes nothing without the policy or a person. | `absentpass`, `excused` | engine/src/tasks/gates.ts: skill/check-absent | autofoker/test/migration-closure.test.ts: 1. a check that the skill wants<br>cli/test/migration-journey.test.ts: no lint and no tests, and no policy |
| `ClosedHasEvidence` | A task closes only through its gates. | `proofcloses` | engine/src/tasks/gates.ts: requiredChecks | cli/test/migration-journey.test.ts: every task closes with the policy that a person approved |
| `EvidenceKept` | Every submission keeps its evidence. | `noevidence` | engine/src/tasks/gates.ts: requiredChecks | autofoker/test/migration-closure.test.ts: 1. a check that the skill wants |
| `ProofIsShown` | A proven equivalence shows while tasks are open, blocked or cancelled. | `backlogonly`, `cancelhides` | autofoker/src/migration/run.ts: function overallState | autofoker/test/migration-closure.test.ts: 4. an equivalence that was proven<br>cli/test/migration-journey.test.ts: an interrupted migration goes on from another session |
| `ShownIsTrue` | The status says no more than the records. | `stale`, `closedisdone` | autofoker/src/migration/run.ts: async function incrementStates | cli/test/migration-journey.test.ts: every task closes with the policy that a person approved |
| `OneTask` | A repeated claim does not create another task. | `newtask` | autofoker/src/workflow.ts: client_token: claimToken(item) | cli/test/migration-journey.test.ts: an interrupted migration goes on from another session |
| `OriginalUntouched` | The original project does not change. | `inplace` | autofoker/src/migration/run.ts: export async function startMigration | cli/test/migration-journey.test.ts: every task closes with the policy that a person approved |
| `SubmitSettles` | A submission ends closed or waiting for a person; cancelling is never the only way on. | `throws` | engine/src/tasks/gates.ts: skill/check-absent | autofoker/test/migration-closure.test.ts: 1. a check that the skill wants<br>cli/test/migration-journey.test.ts: no lint and no tests, and no policy |
| `StepWaits` | A step of a person waits for the same work as its task. | `early` | autofoker/src/tasks.ts: tasks.confirmWaits | autofoker/test/migration-review.test.ts: a step of a person waits for the same work |

## MigrationFinish

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `RehearsalLeavesNothing` | Looking for a fault on purpose changes no state and creates no work. | `keepsrehearsal` | autofoker/src/migration/run.ts: options.rehearsal | cli/test/efficiency.test.ts: is one unit: claim, compare, finish |
| `NoDoubleWork` | A failure of an open unit is not a second task. | `double` | autofoker/src/migration/run.ts: export async function repairTasks | autofoker/test/migration-discovery.test.ts: a failed component becomes a task once |
| `HeldIsKept` | A proof does not close a correction that an agent holds. | `settlesheld` | autofoker/src/migration/run.ts: export async function settleRepairs | cli/test/efficiency.test.ts: a correction that nobody started closes when its component is proven |
| `OnlyProofSettles` | Only a proof closes a correction. | `settlesany` | autofoker/src/migration/run.ts: export async function settleRepairs | cli/test/efficiency.test.ts: a correction that nobody started closes when its component is proven |
| `ProofLeavesNoFix` | A correction that nobody took does not outlive the proof. | `leavesfix` | autofoker/src/migration/run.ts: export async function settleRepairs | cli/test/efficiency.test.ts: a correction that nobody started closes when its component is proven |
| `CompleteIsTrue` | Complete means proven for the current files, with nothing open. | `ignoresfix`, `ignoresedit` | autofoker/src/migration/run.ts: export function completionOf | cli/test/efficiency.test.ts: is one unit: claim, compare, finish<br>cli/test/efficiency.test.ts: a correction that nobody started closes when its component is proven |
| `FailedIsNotComplete` | A commit that was tried from an empty folder and does not start is not complete. | `ignoresdelivery` | autofoker/src/migration/run.ts: const delivery = await lastDelivery(home) | engine/test/delivery.test.ts: fails when what it needs is only on this computer |
| `OldTrialIsIgnored` | The trial of a commit says nothing of another one. | `olddelivery` | engine/src/delivery/index.ts: export async function lastDelivery | engine/test/delivery.test.ts: installs, builds and starts it, and does not repeat what passed |
| `CommitIsAccepted` | Only the files that the gates accepted are committed, whatever was edited later. | `commitsall`, `commitslater` | autofoker/src/finish.ts: async function commitWork | cli/test/efficiency.test.ts: does not commit what was edited after the gates until they accept it |
| `OneHeld` | Work that is opened again to be checked is one unit, with nothing else in progress. | `reopensheld` | autofoker/src/workflow.ts: export async function revalidateItem | cli/test/efficiency.test.ts: does not commit what was edited after the gates until they accept it |
| `ClaimIsClean` | The next unit starts with everything committed. | `adoptsany`, `claimsdirty` | autofoker/src/finish.ts: options.next && done | cli/test/efficiency.test.ts: goes on with the next unit, and does not claim one after a problem |
| `FinishEnds` | A finish ends, also when it was cut. | `stuck` | autofoker/src/finish.ts: export async function finishItem | cli/test/efficiency.test.ts: goes on with the next unit, and does not claim one after a problem |

## MigrationRestore

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `ListedIsWhole` | A checkpoint that is listed has all its contents. | `listfirst`, `dropcontent` | autofoker/src/migration/recover.ts: async function write(<br>autofoker/src/migration/recover.ts: async function prune( | cli/test/migration-recovery.test.ts: without disk, a checkpoint is refused and the ones before it still work |
| `JournalIsUsable` | A restore that was cut can be finished. | `forgetsaved`, `nosave` | autofoker/src/migration/recover.ts: export async function restoreCheckpoint | cli/test/migration-recovery.test.ts: repeating it leaves exactly the checkpoint |
| `CompleteIsTrue` | A restore says that it is complete after reading every file. | `trust` | autofoker/src/migration/recover.ts: export async function restoreCheckpoint | cli/test/migration-recovery.test.ts: goes back with the content checked, keeps the state before, and can undo the restore |
| `OthersKept` | What somebody else wrote is in its file or in a checkpoint. | `noheal`, `overwrite` | autofoker/src/migration/recover.ts: export async function restoreCheckpoint | cli/test/migration-recovery.test.ts: does not overwrite what another program changes after the state was saved<br>autofoker/test/migration-restore-formal.test.ts: a repeated restore saves again what the way back had lost |
| `WorkIsGivenBack` | Finished work that a restore took away is a task again before the restore is over. | `latetasks` | autofoker/src/migration/recover.ts: async function redo( | autofoker/test/migration-restore-formal.test.ts: a restore cut before its tasks were written is still pending |
| `NothingHalfDone` | A restore stops half way only if it was cut or a content was lost. | `abort` | autofoker/src/migration/recover.ts: async function damaged( | cli/test/migration-recovery.test.ts: refuses a checkpoint whose list or content is damaged, and changes nothing |
| `CheckedBefore` | The contents are checked before the first change. | `nodamage` | autofoker/src/migration/recover.ts: async function damaged( | cli/test/migration-recovery.test.ts: refuses a checkpoint whose list or content is damaged, and changes nothing |
| `RestoreEnds` | A restore ends, repeated if it was cut. | `stuck` | autofoker/src/migration/recover.ts: export async function restoreCheckpoint | cli/test/migration-recovery.test.ts: repeating it leaves exactly the checkpoint |

## MigrationRun

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `OriginalUntouched` | No command changes the files of the original project. | `inplace` | autofoker/src/migration/run.ts: export async function startMigration | autofoker/test/migration.test.ts: works in another folder and never changes the original |
| `StartedIsComplete` | A started migration has a whole workspace and one task per increment. | `gitdir`, `losttasks`, `staleitems`, `duptasks` | autofoker/src/migration/run.ts: export async function startMigration | autofoker/test/migration-formal.test.ts: a half-made worktree is set aside and made again<br>autofoker/test/migration-formal.test.ts: the tasks that a cut start had created are linked<br>autofoker/test/migration-formal.test.ts: a workspace created again gets its own tasks<br>autofoker/test/migration-formal.test.ts: a copy whose first commit was cut |
| `RollbackIsFinal` | A rollback seen once is seen for ever, from both folders. | `onecopy` | autofoker/src/migration/run.ts: export async function rollbackMigration<br>autofoker/src/migration/run.ts: export async function findMigration | autofoker/test/migration-formal.test.ts: a rollback that was cut between the two copies<br>autofoker/test/migration-formal.test.ts: a rollback written only in the original |
| `DecisionsKept` | A confirmed decision of a person is not lost. | `staleread`, `wronghome` | autofoker/src/migration/run.ts: export async function decide | autofoker/test/migration-formal.test.ts: a rollback keeps what another command saved<br>autofoker/test/migration-formal.test.ts: a decision that waited for a start is saved |
| `WorkspaceKnown` | The original always knows the workspace before it exists. | `staleread-ws` | autofoker/src/migration/run.ts: export async function startMigration | autofoker/test/migration-formal.test.ts: a half-made worktree is set aside and made again |
| `NeverReopened` | A migration that was rolled back never starts again. | `reopen` | autofoker/src/migration/run.ts: export async function startMigration | autofoker/test/migration-formal.test.ts: a rollback that was cut between the two copies |
| `CommandsEnd` | Every migration command ends. | `leaklock` | autofoker/src/migration/run.ts: withLock | - |

## Observer

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `Isolated` | The open task of a session is of that session only. | `shared` | engine/src/observe/journal.ts: export const sessionDir<br>engine/src/observe/work.ts: export async function recoverWork | cli/test/observer.test.ts: each one has its task, and a file that the other one names is not its own |
| `OneTask` | Repeated events and killed hooks leave one open task at most. | `reopens` | engine/src/observe/work.ts: export async function openWork | cli/test/observer.test.ts: repeated: one task and one closing<br>cli/test/observer.test.ts: a hook that is killed while it opens the task<br>cli/test/observer.test.ts: twelve hooks at once lose nothing and open one task |
| `VerifiedIsProven` | Verified needs the answer of the engine and evidence with every change of the disk. | `eventsonly`, `blindclose`, `oldproof` | engine/src/observe/work.ts: verified: GOOD.has(state) | cli/test/observer.test.ts: registers, checks and closes the work without a word to the model or the person<br>cli/test/observer.test.ts: nothing before the end: the work is said to be unregistered, never verified<br>cli/test/observer.test.ts: a hook that is killed while it closes the task<br>cli/test/observer.test.ts: a change after the task was submitted by hand is not verified |
| `NoPrivilege` | The observer adds no permission: without trust nothing is completed. | `trusts` | engine/src/observe/work.ts: export async function closeWork | cli/test/observer.test.ts: without the trust of a person no check runs and nothing is verified<br>cli/test/observer.test.ts: no hook ever answers about a permission |
| `NobodyIsAccused` | A file is of the agent only when a tool that names it wrote it. | `accuses` | engine/src/observe/fold.ts: export function fold | cli/test/observer.test.ts: a change with no tool running is not of the agent, and a mixed one is uncertain<br>cli/test/observer.test.ts: in another order, or without one of the two ends<br>cli/test/observer.test.ts: a person who writes a clean file just before the agent edits it is not forgotten |
| `NothingIsHidden` | A change that no event explains is said. | `hidesloss` | engine/src/observe/work.ts: function close( | cli/test/observer.test.ts: in another order, or without one of the two ends<br>cli/test/observer.test.ts: what is only in the evidence is said, and the author is not known |
| `PauseIsKept` | Only a person ends the pause of a person. | `approves` | engine/src/observe/work.ts: A person decides from here | cli/test/observer.test.ts: a protected file stops the task, the pause is kept, and later work does not end it |
| `Idempotent` | An event that arrives again changes nothing. | `twice` | engine/src/observe/fold.ts: done.has(call) | cli/test/observer.test.ts: repeated: one task and one closing |
| `LiveKeepsItsWork` | A session that is alive does not lose its task to another one. | `steals` | engine/src/observe/work.ts: if (!(await processEnded(owner))) return null; | cli/test/observer.test.ts: a live session keeps its work when another one starts<br>cli/test/observer.test.ts: another session goes on with the work of one that ended, and only one does |
| `NoOrphan` | Work is said to have no task only when it has none. | `forgets` | engine/src/observe/work.ts: async function findTask | cli/test/observer.test.ts: a hook that is killed after it made the task, and no other tool: the end of the turn finds that task |
| `NobodyIsLost` | Work that is not finished can be found by another session. | `drops` | engine/src/observe/work.ts: export async function recoverWork | cli/test/observer.test.ts: every session that was cut finds an heir, one for each session that starts<br>cli/test/observer.test.ts: a session that was killed while it took over leaves the work where it was |
| `NotStale` | A failure is only the answer about the content that was refused. | `stale` | engine/src/observe/fold.ts: line.version !== out.version | cli/test/observer.test.ts: a correction that arrives while the checks run is checked at the next stop |

## Resume

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `OnlyPersonLifts` | Only a person who decided about that very pause leaves it. | `cliOnly`, `blind`, `stale`, `unbound`, `detached` | autofoker/src/resume.ts: export async function unpauseItem<br>engine/src/tasks/origin.ts: export async function observeCaller | autofoker/test/resume.test.ts: refuses an agent, a script and an answer that is not yes<br>autofoker/test/resume.test.ts: an answer about one pause does not lift another one |
| `SignatureRequired` | With an authorization registry only a signature leaves a pause. | `optional`, `regonce` | autofoker/src/resume.ts: const unsigned = async | autofoker/test/resume.test.ts: needs a signature of that exact pause<br>autofoker/test/resume.test.ts: a registry that cannot be verified is not taken for a project without one |
| `SignatureInForce` | An expired signature, or one of another item, leaves no pause. | `noexpiry` | engine/src/authz/authority.ts: export async function verifyAuthorization | autofoker/test/resume.test.ts: refuses the signature of another item |
| `SignatureOnce` | A signature is used once. | `reuse` | engine/src/authz/replay.ts: export async function consume | autofoker/test/resume.test.ts: needs a signature of that exact pause |
| `LiftIsRecorded` | Every resume has a record of who decided it. | `latelog` | autofoker/src/resume.ts: The record goes first | autofoker/test/resume.test.ts: the record says who decided and what was paused |
| `OnlyPersonDrops` | An agent does not cancel, nor make its own, what a person paused. | `cancel`, `takeover` | autofoker/src/tasks.ts: if (pausedByPerson(item)) await requirePerson(id) | autofoker/test/resume.test.ts: an agent cannot take the pause over nor cancel the item to add it again |

## RunControl

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `OneActiveTask` | An item never has two active tasks. | `newtoken` | autofoker/src/workflow.ts: function claimToken<br>autofoker/src/workflow.ts: export async function claimItem | autofoker/test/claim-formal.test.ts: is finished with the same task and the same reservation<br>autofoker/test/claim-formal.test.ts: is not refused for ever when the estimate changed |
| `HumanStopHolds` | What a person paused or cancelled only a person continues. | `stalesave`, `autoresume`, `anyresume` | autofoker/src/workflow.ts: async function parkCancelled<br>autofoker/src/resume.ts: export async function unpauseItem | autofoker/test/continuity-cancel.test.ts: autofoker cancel of a claimed item cancels its task and reconcile never reopens it<br>autofoker/test/claim-formal.test.ts: waits for a person when somebody cancelled its task<br>autofoker/test/resume.test.ts: refuses an agent, a script and an answer that is not yes |
| `ClaimedIsAlive` | A claimed item has a task that can run. | `deadtask` | autofoker/src/workflow.ts: const OWN_CANCEL | autofoker/test/claim-formal.test.ts: never claims the task that a cut and refused claim had cancelled |
| `OnlyOwnerWrites` | A session that lost the ownership writes nothing. | `nofence` | autofoker/src/checkpoint.ts: export async function withSessionWriter | autofoker/test/checkpoint.test.ts: write fence: only the owner writes |
| `ClaimedHoldsBudget` | A claimed item has its reservation. | `unreserved` | autofoker/src/workflow.ts: async function reserveClaim | autofoker/test/budget-autofoker.test.ts: a claim reserves, reported usage reconciles it |
| `DoneHoldsNothing` | A finished item holds no budget. | `nosettle` | autofoker/src/workflow.ts: async function settleClaim | autofoker/test/budget-autofoker.test.ts: completion settles it |
| `UncertainHoldsKept` | No command frees a hold whose use is unknown. | `release` | autofoker/src/workflow.ts: async function settleClaim | autofoker/test/claim-formal.test.ts: is not refused for ever when the estimate changed |
| `QueueAnswers` | A cut claim never blocks the queue for ever. | `sticky` | autofoker/src/workflow.ts: export async function claimItem | autofoker/test/claim-formal.test.ts: is not refused for ever when the estimate changed |

## SyncLock

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `MutualExclusion` | Two syncs never write in one project at the same time. | `forcedtwo` | cli/src/sync-transaction.ts: async function acquireLock | cli/test/sync-transaction.test.ts: processes that sync the same project at once never overlap, fail with an unknown error or leave a lock |
| `HolderKeepsLock` | Nobody removes the lock of a sync that works, or its folder. | `forced` | cli/src/sync-transaction.ts: async function removeEmptyFolders | cli/test/sync-transaction.test.ts: processes that sync the same project at once never overlap, fail with an unknown error or leave a lock<br>cli/test/sync-transaction.test.ts: 22: a takeover of an old lock directory never displaces a lock that became live after the staleness decision |
| `NoUnknownError` | A sync that meets another one says so; an error of the system is reported only when it is one. | `sweeplive`, `noretry` | cli/src/sync-transaction.ts: async function whileFolder<br>engine/src/tasks/storage.ts: async function removeAbandonedLockFiles | cli/test/sync-transaction.test.ts: a folder that another sync removes meanwhile is made again, whatever the system answers<br>cli/test/sync-transaction.test.ts: the cleanup of one sync leaves the files of a live contender alone<br>cli/test/sync-transaction.test.ts: an error of the system in a folder that did not change is not taken for another sync |
| `NothingLeft` | Syncs that end leave nothing of the lock in the project. | `untidy` | cli/src/sync-transaction.ts: async function releaseLock | cli/test/sync-transaction.test.ts: processes that sync the same project at once never overlap, fail with an unknown error or leave a lock |
| `ContenderFinishes` | A sync that asks for the lock gets it or an answer. | Liveness: the variants stop with an error or go on, and none of them waits; the retry of the code has a limit. | cli/src/sync-transaction.ts: async function acquireLock | cli/test/sync-transaction.test.ts: processes that sync the same project at once never overlap, fail with an unknown error or leave a lock |

## SyncTx

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `MutualExclusion` | Two synchronizations never write at the same time. | `agelock` | cli/src/sync-transaction.ts: async function acquireLock<br>cli/src/sync-transaction.ts: async function legacyLockEnded | cli/test/sync-transaction.test.ts: a live owner keeps the sync lock however old it is<br>cli/test/sync-transaction.test.ts: 20: the lock is atomic<br>cli/test/sync-transaction.test.ts: 22: a takeover of an old lock directory never displaces a lock |
| `AllOrNothing` | After recovery the managed files are all new or all previous. | `nocompare`, `norecover`, `earlycommit`, `cleanfirst` | cli/src/sync-transaction.ts: async function recoverLocked | cli/test/sync-transaction.test.ts: 35: a real SIGKILL at three points<br>cli/test/sync-transaction.test.ts: 16: cleanup order: the outcome first |
| `EditKept` | An edit that the plan had not read is never destroyed by a sync or its rollback. | `overwrite`, `undoover`, `nolook`, `window` | cli/src/sync-transaction.ts: export async function placeExclusive<br>cli/src/sync-transaction.ts: async function rollbackEntries | cli/test/sync-transaction.test.ts: 12b: recovery skips and reports files<br>cli/test/sync-transaction.test.ts: 7: user text outside managed blocks survives<br>cli/test/sync-transaction.test.ts: an edit in the window of a rollback<br>cli/test/sync-transaction.test.ts: 36b: a file deleted or replaced by a directory<br>cli/test/sync-transaction.test.ts: 37: a file created while the name is free |
| `NothingStranded` | A finished sync leaves no edit under a temporary name: it is in its file or in a copy that the command names. | `nolook-stranded` | cli/src/sync-transaction.ts: async function finish<br>cli/src/sync-transaction.ts: async function discard | cli/test/sync-transaction.test.ts: 38: a program that keeps the file open<br>cli/test/sync-transaction.test.ts: 38b: an edit found while an interrupted cleanup |
| `OriginalsKept` | Previous content that cannot be put back is kept in a copy. | `nopreserve` | cli/src/sync-transaction.ts: async function preserve | cli/test/sync-transaction.test.ts: 30: original content that rollback cannot put back |
| `StagingIsHarmless` | Before the journal is published no managed file changes. | `norecover-staging` | cli/src/sync-transaction.ts: journal | cli/test/sync-transaction.test.ts: 17: a failure while staging never restores or deletes targets |
| `JournalCoversChanges` | Every changed file is named in a durable journal. | `nojournal` | cli/src/sync-transaction.ts: journal | cli/test/sync-transaction.test.ts: 21: recovery only touches entries with filesystem evidence<br>cli/test/sync-transaction.test.ts: 23: a present but unreadable journal is never discarded |
| `InterruptedIsRecovered` | An interrupted synchronization is recovered by the next one. | `refuse` | cli/src/sync-transaction.ts: async function recoverLocked | cli/test/sync-transaction.test.ts: 12/13: recovery after an interruption<br>cli/test/sync-transaction.test.ts: a sync lock whose pid now belongs to another process |

## TaskBegin

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `OneTaskPerToken` | Repeating a creation with the same token returns the same task. | `notoken`, `nobeginlock` | engine/src/tasks/index.ts: client_token | engine/test/task-begin-formal.test.ts: before the event: nothing was created; list and recover undo it and a retry creates one task |
| `CommittedIsReachable` | A task whose creation was committed can always be completed by recovery. | `forget` | engine/src/tasks/recover.ts: export async function recoverRepository | engine/test/task-begin-formal.test.ts: after the event: foker recover finishes it |
| `CommittedIsFound` | A committed creation is listed and found even when it was cut before the record. | `hidden` | engine/src/tasks/index.ts: export function taskIds | engine/test/task-begin-formal.test.ts: after the event: list finds the task and a retry with the same token returns it |
| `FilesAgree` | Without a pending journal, the record and the ledger agree. | `nolock-files` | engine/src/tasks/journal.ts: export async function recoverTaskJournal | engine/test/task-begin-formal.test.ts: after the event: foker recover finishes it |
| `NoStolenJournal` | Nobody consumes the journal of a creation in progress. | `nolock` | engine/src/tasks/index.ts: this.locked(id | engine/test/task-begin-formal.test.ts: writes the first transaction under the lock of the task |
| `BeginAnswers` | Every creation ends with a task or an error. | `nolock-live` | engine/src/tasks/index.ts: async begin( | engine/test/task-begin-formal.test.ts: before the event: nothing was created |

## TaskScope

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `OldWorkIsNoFault` | Work that was there and nobody touched is never the reason of a refusal. | `refusesold` | engine/src/tasks/gates.ts: scope/preexisting-untouched | engine/test/ftie4.test.ts: a file that was already changed and stays the same is named<br>engine/test/task-attribution.test.ts: earlier work is kept, named and not refused |
| `OutsideIsSeen` | What is written outside the scope after the task began never completes it, except what a build writes in a clean file. | `hidestouched`, `trustssnapshot`, `diskonly` | engine/src/tasks/gates.ts: scope/preexisting-untouched<br>engine/src/tasks/baseline.ts: export async function untouchedSinceBegin<br>engine/src/tasks/baseline.ts: export async function heldSinceBegin | engine/test/ftie4.test.ts: what changes outside the scope after begin does not pass<br>engine/test/task-attribution.test.ts: what somebody changes again after begin is refused, whoever it was<br>engine/test/task-attribution.test.ts: a mode that changes is a change, and putting it back is heard<br>engine/test/task-attribution.test.ts: what Git holds of the person is part of the proof<br>engine/test/task-hidden-changes.test.ts: is refused outside the scope<br>engine/test/task-hidden-changes.test.ts: a submodule: %s<br>engine/test/task-hidden-changes.test.ts: a mode that changes in a file that was clean is refused |
| `OldWorkIsNotTaken` | The task never lists earlier work of others as its own. | `commitsold` | engine/src/tasks/gates.ts: !foreign.has(c.path) | engine/test/ftie4.test.ts: a file that was already changed and stays the same is named |
| `NoSameAttempt` | The same refused content never spends another attempt. | `repeats` | engine/src/tasks/repeat.ts: export async function standsRefused | engine/test/ftie4.test.ts: a refusal that nothing changed is answered without spending an attempt |
| `CorrectionIsHeard` | A correction can always be submitted. | `stuck` | engine/src/tasks/repeat.ts: export async function standsRefused | engine/test/ftie4.test.ts: a refusal that nothing changed is answered without spending an attempt |
| `RefusalIsTrue` | What is remembered as refused would really be refused. | `blindrecord` | engine/src/tasks/repeat.ts: export async function rememberRefusal | engine/test/ftie4.test.ts: a correction made after the gates looked and before the refusal is written can be sent again |
| `LossIsTold` | Work of a person that is gone is said, and what no commit has waits for a person. | `silentloss` | engine/src/tasks/baseline.ts: export async function lostWork<br>engine/src/tasks/gates.ts: scope/preexisting-gone | engine/test/task-hidden-changes.test.ts: is named when the file is back as in the commit<br>engine/test/task-hidden-changes.test.ts: waits for a person when no commit has the file |

## TaskTxn

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `LegalHistory` | The ledger only holds transitions that the state machine allows. | `nolock` | engine/src/tasks/index.ts: transition | engine/test/ftie6-pbt.test.ts: cumplen I1–I4, I9 |
| `DecidesOnAgreement` | No command decides over a transaction that is half done. | `norecover` | engine/src/tasks/journal.ts: export async function recoverTaskJournal | engine/test/ftie5.test.ts: la recuperación converge y es idempotente |
| `LedgerFirst` | The record never claims something that the ledger does not hold. | `recordfirst` | engine/src/tasks/journal.ts: export async function recoverTaskJournal | engine/test/ftie5.test.ts: la recuperación converge y es idempotente |
| `NoSilentDamage` | A torn line is repaired only when its intent is known; otherwise it fails closed. | `keeptorn` | engine/src/tasks/journal.ts: export async function recoverTaskJournal | engine/test/ftie5.test.ts: línea final incompleta del evento de la intención<br>engine/test/ftie5.test.ts: registro incompleto sin intención: falla cerrado |
| `SingleUse` | A signed authorization has at most one effect. | `nomarker` | engine/src/authz/replay.ts: consume | engine/test/ftie5.test.ts: dos procesos consumen el mismo nonce: un solo consumo<br>engine/test/ftie7-linearization.test.ts: consumo concurrente del mismo nonce<br>engine/test/ftie6-pbt.test.ts: secuencias concurrentes cumplen I6 |
| `OnlyWhatWasSigned` | A stale, revoked or foreign authorization has no effect. | `noversion`, `norevoke`, `forward` | engine/src/integrity/approval.ts: export async function checkCandidateIntegrity | engine/test/authz.test.ts: revocación: una identidad revocada ya no autoriza<br>engine/test/ftie7-linearization.test.ts: revocación confirmada antes del consumo |
| `SpentBeforeEffect` | The authorization is spent before the change it allows. | `latemarker` | engine/src/authz/replay.ts: consume | engine/test/authz.test.ts: si la transición falla tras consumir, la autorización queda gastada |
| `MarkerTruthful` | The marker of a spent authorization never contradicts the ledger. | `blindabort` | engine/src/authz/replay.ts: consume<br>engine/src/tasks/index.ts: appliedAuthorization | engine/test/ftie7-linearization.test.ts: never says aborted when the ledger has the event<br>engine/test/ftie7-linearization.test.ts: consume() records %s when the probe %s |
| `LedgerAppendOnly` | Committed events are never rewritten or removed. | `overcut` | engine/src/tasks/journal.ts: export async function recoverTaskJournal | engine/test/ftie6-pbt.test.ts: cumplen I1–I4, I9 |
| `NoExpiredStart` | An expired authorization does not start a change. | `expired` | engine/src/integrity/approval.ts: export async function checkCandidateIntegrity | engine/test/authz.test.ts: caducidad, replay y carrera de consumo |
| `ApprovedIsCurrent` | Only the content that was validated is approved. | `nocontent` | engine/src/integrity/approval.ts: export async function checkCandidateIntegrity | engine/test/authz.test.ts: caducidad, replay y carrera de consumo |
| `JournalSettles` | An interrupted transaction is completed or undone. | `stucktorn` | engine/src/tasks/recover.ts: export async function recoverRepository | engine/test/ftie5.test.ts: la recuperación converge y es idempotente |
| `MarkerSettles` | A marker left open is closed by recovery. | `openmarker` | engine/src/tasks/recover.ts: export async function recoverRepository | engine/test/ftie7-linearization.test.ts: registry.lock huérfano se recupera; recover converge |

## Trust

| Property | Requirement | Mutants detected | Code | Tests |
| --- | --- | --- | --- | --- |
| `OnlyConfirmedRuns` | A command runs only if a person confirmed exactly the definition of the copy that runs. | `livecheck`, `cmdonly`, `failopen`, `cached` | engine/src/authz/trust.ts: export async function trustState | cli/test/trust-formal.test.ts: compares the copy that will run, not the project<br>engine/test/command-binding.test.ts: treats a directory where package.json should be as unverifiable |
| `TrustIsWhatWasShown` | The trust that is saved is the one that the person saw. | `rereads`, `agent` | cli/src/commands/trust.ts: await store.approve( | cli/test/trust-formal.test.ts: saves the definition that was on the screen, not the one that is there after the answer |
| `NoTrustWithoutPerson` | A withdrawn trust does not come back without a person. | `agent-restores` | cli/src/commands/trust.ts: ctx.confirm?.( | cli/test/trust-formal.test.ts: a withdrawn trust does not come back when the definition does |
| `GatesAnswer` | A gate that compares the trust answers. | `hang` | engine/src/tasks/gates.ts: trustDenialMessage(trust) | engine/test/trust-preflight.test.ts: covers not_needed, missing, trusted and stale without writing anything |
