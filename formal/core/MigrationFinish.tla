--------------------------- MODULE MigrationFinish ---------------------------
(***************************************************************************)
(* What happens after the code exists: a comparison that fails, the         *)
(* correction it adds, a rehearsal, and the command that closes a unit      *)
(* (packages/autofoker/src/finish.ts, migration/run.ts verifyMigration,     *)
(* repairTasks, settleRepairs and completionOf), bounded model.             *)
(*                                                                         *)
(* One unit moves the code. A comparison that fails adds a correction only  *)
(* when that unit is closed; one that passes closes the correction that     *)
(* nobody took. A rehearsal compares a deliberate fault. `finish` submits,  *)
(* commits, brings the backlog up to date and takes the next unit, and can  *)
(* be killed between two of those steps. The ledger and the locks are       *)
(* atomic here: TaskTxn and FileLock check them.                            *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "keepsrehearsal" a rehearsal is saved as a result (before the fix)     *)
(*   "leavesfix"    a correction stays open after the proof (before)        *)
(*   "double"       a failure adds a correction while the unit is open      *)
(*                  (before the fix)                                        *)
(*   "settlesheld"  the proof cancels a correction that an agent holds      *)
(*   "settlesany"   a comparison closes corrections without a proof         *)
(*   "ignoresfix"   the migration is complete with a correction open        *)
(*                  (before the fix)                                        *)
(*   "ignoresedit"  an old proof still completes the migration              *)
(*   "commitsall"   the work is committed although the gates refused it     *)
(*   "claimsdirty"  the next unit starts with work that is not committed    *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS MaxEdits, MaxFix, MaxCrash, Variant

VARIABLES
  content,   \* version of the files
  good,      \* the current files behave as the original
  committed, \* version of the last commit
  proof,     \* [at, ok]: the saved comparison; at = 0 without one
  unit,      \* the unit that moves the code: claimed | done
  fix,       \* its correction: none | pending | claimed | done | cancelled
  fixes,     \* corrections that were added
  after,     \* a unit that waits for the first one: pending | claimed
  ledger,    \* the task of the held unit: running | rejected | completed
  pc,        \* finish: idle | submitted | recorded | committed
  crashes,
  \* ground truth
  rehearsed, \* a rehearsal changed what is saved
  doubled,   \* a correction was added while its unit was open
  lostWork,  \* a correction was closed under the agent that held it
  unproven,  \* a correction was closed without a proof
  badCommit, \* a commit of work that the gates did not accept
  dirtyClaim \* a unit was claimed with uncommitted work
truth == <<rehearsed, doubled, lostWork, unproven, badCommit, dirtyClaim>>
saved == <<proof, unit, fix, fixes, after, ledger>>
vars == <<content, good, committed, saved, pc, crashes, truth>>

Init ==
  /\ content = 1 /\ good = FALSE /\ committed = 1 /\ proof = [at |-> 0, ok |-> FALSE]
  /\ unit = "claimed" /\ fix = "none" /\ fixes = 0 /\ after = "pending" /\ ledger = "running"
  /\ pc = "idle" /\ crashes = 0
  /\ rehearsed = FALSE /\ doubled = FALSE /\ lostWork = FALSE /\ unproven = FALSE /\ badCommit = FALSE /\ dirtyClaim = FALSE

Held == unit = "claimed" \/ fix = "claimed" \/ after = "claimed"
Edit ==
  /\ pc = "idle" /\ Held /\ ledger # "completed" /\ content < MaxEdits
  /\ content' = content + 1 /\ good' \in BOOLEAN
  /\ UNCHANGED <<committed, saved, pc, crashes, truth>>

\* `migrate --verify`: the result, the corrections that it adds and the ones that it closes.
Verify ==
  /\ pc = "idle" /\ proof # [at |-> content, ok |-> good]
  /\ proof' = [at |-> content, ok |-> good]
  /\ LET adds == ~good /\ fix \notin {"pending", "claimed"} /\ fixes < MaxFix /\ (unit = "done" \/ Variant = "double")
         closes == /\ good \/ Variant = "settlesany"
                   /\ Variant # "leavesfix"
                   /\ fix = "pending" \/ (fix = "claimed" /\ Variant = "settlesheld") IN
       /\ fix' = IF adds THEN "pending" ELSE IF closes THEN "cancelled" ELSE fix
       /\ fixes' = IF adds THEN fixes + 1 ELSE fixes
       /\ doubled' = (doubled \/ (adds /\ unit # "done"))
       /\ lostWork' = (lostWork \/ (closes /\ ~adds /\ fix = "claimed"))
       /\ unproven' = (unproven \/ (closes /\ ~adds /\ ~good))
  /\ UNCHANGED <<content, good, committed, unit, after, ledger, pc, crashes, rehearsed, badCommit, dirtyClaim>>
\* `migrate --verify --rehearsal`: a copy with a fault, so it always differs. Nothing is saved.
Rehearse ==
  /\ pc = "idle" /\ Variant = "keepsrehearsal" /\ proof' = [at |-> content, ok |-> FALSE] /\ rehearsed' = TRUE
  /\ UNCHANGED <<content, good, committed, unit, fix, fixes, after, ledger, pc, crashes, doubled, lostWork, unproven, badCommit, dirtyClaim>>

\* `autofoker finish`: each step is saved before the next one, so a finish that was cut is repeated from the ledger.
Submit(accepted) ==
  /\ pc = "idle" /\ Held
  /\ ledger' = IF ledger = "completed" THEN "completed" ELSE IF accepted THEN "completed" ELSE "rejected"
  /\ pc' = "submitted"
  /\ UNCHANGED <<content, good, committed, proof, unit, fix, fixes, after, crashes, truth>>
Record ==
  /\ pc = "submitted" /\ pc' = "recorded"
  /\ LET close(s) == IF s = "claimed" /\ ledger = "completed" THEN "done" ELSE s IN
       unit' = close(unit) /\ fix' = close(fix) /\ after' = close(after)
  /\ UNCHANGED <<content, good, committed, proof, fixes, ledger, crashes, truth>>
Commit ==
  /\ pc = "recorded"
  /\ LET does == ledger = "completed" \/ Variant = "commitsall" IN
       /\ committed' = IF does THEN content ELSE committed
       /\ badCommit' = (badCommit \/ (does /\ ledger # "completed"))
  /\ pc' = "committed"
  /\ UNCHANGED <<content, good, saved, crashes, rehearsed, doubled, lostWork, unproven, dirtyClaim>>
\* The next unit, or the end. Also a plain claim: it refuses uncommitted work too.
Ready == ~Held /\ (fix = "pending" \/ (unit = "done" /\ after = "pending"))
Take ==
  /\ Ready /\ (committed = content \/ Variant = "claimsdirty")
  /\ dirtyClaim' = (dirtyClaim \/ committed # content)
  /\ ledger' = "running"
  /\ IF fix = "pending" THEN fix' = "claimed" /\ UNCHANGED after ELSE after' = "claimed" /\ UNCHANGED fix
Next1 ==
  /\ pc = "committed" /\ pc' = "idle"
  /\ (Take \/ UNCHANGED <<fix, after, ledger, dirtyClaim>>)
  /\ UNCHANGED <<content, good, committed, proof, unit, fixes, crashes, rehearsed, doubled, lostWork, unproven, badCommit>>
Claim ==
  /\ pc = "idle" /\ Take
  /\ UNCHANGED <<content, good, committed, proof, unit, fixes, pc, crashes, rehearsed, doubled, lostWork, unproven, badCommit>>
\* After a cut the item is already done and its work may be uncommitted: the commit is done by whoever goes on.
CommitLate ==
  /\ pc = "idle" /\ ~Held /\ committed # content /\ committed' = content
  /\ UNCHANGED <<content, good, saved, pc, crashes, truth>>
Crash ==
  /\ pc # "idle" /\ crashes < MaxCrash /\ crashes' = crashes + 1 /\ pc' = "idle"
  /\ UNCHANGED <<content, good, committed, saved, truth>>

Idle == UNCHANGED vars
Next == Edit \/ Verify \/ Rehearse \/ Submit(TRUE) \/ Submit(FALSE) \/ Record \/ Commit \/ Next1 \/ Claim \/ CommitLate \/ Crash \/ Idle
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Record) /\ WF_vars(Commit) /\ WF_vars(Next1) /\ WF_vars(CommitLate)

-----------------------------------------------------------------------------
\* completionOf()
Complete ==
  /\ unit = "done" /\ after = "done"
  /\ fix \in {"none", "done", "cancelled"} \/ Variant = "ignoresfix"
  /\ proof.ok /\ (proof.at = content \/ Variant = "ignoresedit")

TypeOK ==
  /\ unit \in {"claimed", "done"} /\ after \in {"pending", "claimed", "done"}
  /\ fix \in {"none", "pending", "claimed", "done", "cancelled"} /\ fixes <= MaxFix
  /\ ledger \in {"running", "rejected", "completed"} /\ pc \in {"idle", "submitted", "recorded", "committed"}
\* Looking for a fault on purpose is not a result and is not work.
RehearsalLeavesNothing == ~rehearsed
\* The same work is never two tasks.
NoDoubleWork == ~doubled
\* Nobody loses the task that they hold, and only a proof closes a correction.
HeldIsKept == ~lostWork
OnlyProofSettles == ~unproven
\* A correction that nobody took does not outlive the proof that it is not needed.
ProofLeavesNoFix == (proof.ok /\ proof.at = content) => fix # "pending"
\* Complete means proven for these files, with nothing open.
CompleteIsTrue == Complete => good /\ fix \notin {"pending", "claimed"} /\ proof.at = content
CommitIsAccepted == ~badCommit
ClaimIsClean == ~dirtyClaim
\* A finish always ends, cut or not, and accepted work ends in a commit.
FinishEnds == (pc # "idle") ~> (pc = "idle")

WitnessComplete == ~Complete
WitnessCompleteAfterFix == ~(Complete /\ fix = "cancelled")
WitnessCorrected == ~(Complete /\ fix = "done")
WitnessResumed == ~(Complete /\ crashes > 0)
=============================================================================
