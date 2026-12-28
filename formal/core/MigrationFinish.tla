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
(*   "commitslater" what was edited after the gates is committed too (before   *)
(*                  the fix)                                                *)
(*   "adoptsany"    a finish without commit of a closed unit takes what is  *)
(*                  there as its own work (before the fix)                  *)
(*   "reopensheld"  edited work is opened again under a unit in progress    *)
(*   "claimsdirty"  the next unit starts with work that is not committed    *)
(*   "stuck"        a finish that the gates refused never answers           *)
(*   "ignoresdelivery" the migration is complete although its commit was      *)
(*                  tried from an empty folder and did not start            *)
(*   "olddelivery"  the trial of another commit counts for this one         *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS MaxEdits, MaxFix, MaxCrash, Variant

VARIABLES
  content,   \* version of the files
  good,      \* the current files behave as the original
  committed, \* version of the last commit
  accepted,  \* version that the gates accepted last; 0 without one
  proof,     \* [at, ok]: the saved comparison; at = 0 without one
  unit,      \* the unit that moves the code: claimed | done
  fix,       \* its correction: none | pending | claimed | done | cancelled
  fixes,     \* corrections that were added
  after,     \* a unit that waits for the first one: pending | claimed
  ledger,    \* the task of the held unit: running | rejected | completed
  last,      \* the unit that was closed last: none | unit | fix | after
  owed,      \* the event item.uncommitted: the unit closed last left its work without a commit
  pc,        \* finish: idle | submitted | recorded | committed
  crashes,
  tried,     \* the last trial from an empty folder: ok or failed for this commit, old for a failure of another one
  \* ground truth
  rehearsed, \* a rehearsal changed what is saved
  doubled,   \* a correction was added while its unit was open
  lostWork,  \* a correction was closed under the agent that held it
  unproven,  \* a correction was closed without a proof
  badCommit, \* `finish` committed files that the gates did not accept
  dirtyClaim \* a unit was claimed with uncommitted work
truth == <<rehearsed, doubled, lostWork, unproven, badCommit, dirtyClaim>>
saved == <<proof, unit, fix, fixes, after, ledger, last, owed>>
vars == <<content, good, committed, accepted, saved, pc, crashes, tried, truth>>

Init ==
  /\ content = 1 /\ good = FALSE /\ committed = 1 /\ accepted = 0 /\ proof = [at |-> 0, ok |-> FALSE]
  /\ unit = "claimed" /\ fix = "none" /\ fixes = 0 /\ after = "pending" /\ ledger = "running" /\ last = "none" /\ owed = FALSE
  /\ pc = "idle" /\ crashes = 0 /\ tried = "none"
  /\ rehearsed = FALSE /\ doubled = FALSE /\ lostWork = FALSE /\ unproven = FALSE /\ badCommit = FALSE /\ dirtyClaim = FALSE

Held == unit = "claimed" \/ fix = "claimed" \/ after = "claimed"
\* The agent, a person or another program: at any moment, also after the gates and between two steps of a finish.
Edit ==
  /\ content < MaxEdits
  /\ content' = content + 1 /\ good' \in BOOLEAN
  /\ UNCHANGED <<committed, accepted, saved, pc, crashes, truth>>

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
  /\ UNCHANGED <<content, good, committed, accepted, unit, after, ledger, last, owed, pc, crashes, rehearsed, badCommit, dirtyClaim>>
\* `migrate --verify --rehearsal`: a copy with a fault, so it always differs. Nothing is saved.
Rehearse ==
  /\ pc = "idle" /\ Variant = "keepsrehearsal" /\ proof' = [at |-> content, ok |-> FALSE] /\ rehearsed' = TRUE
  /\ UNCHANGED <<content, good, committed, accepted, unit, fix, fixes, after, ledger, last, owed, pc, crashes, doubled, lostWork, unproven, badCommit, dirtyClaim>>

\* `autofoker finish`: each step is saved before the next one, so a finish that was cut is repeated from the ledger.
Submit(ok) ==
  /\ pc = "idle" /\ Held
  /\ ledger' = IF ledger = "completed" THEN "completed" ELSE IF ok THEN "completed" ELSE "rejected"
  /\ accepted' = IF ledger # "completed" /\ ok THEN content ELSE accepted
  /\ pc' = "submitted"
  /\ UNCHANGED <<content, good, committed, proof, unit, fix, fixes, after, last, owed, crashes, truth>>
Record ==
  /\ pc = "submitted" /\ pc' = "recorded"
  /\ LET close(s) == IF s = "claimed" /\ ledger = "completed" THEN "done" ELSE s IN
       unit' = close(unit) /\ fix' = close(fix) /\ after' = close(after)
       /\ last' = IF ledger # "completed" THEN last
                  ELSE IF unit = "claimed" THEN "unit" ELSE IF fix = "claimed" THEN "fix"
                  ELSE IF after = "claimed" THEN "after" ELSE last
  /\ UNCHANGED <<content, good, committed, accepted, proof, fixes, ledger, owed, crashes, truth>>
Commit ==
  /\ pc = "recorded"
  /\ LET does == \/ ledger = "completed" /\ (accepted = content \/ Variant = "commitslater")
                 \/ Variant = "commitsall" IN
       /\ committed' = IF does THEN content ELSE committed
       /\ badCommit' = (badCommit \/ (does /\ committed # content /\ (ledger # "completed" \/ accepted # content)))
       /\ owed' = (~does /\ committed # content /\ (accepted = content \/ owed))
  /\ pc' = "committed"
  /\ UNCHANGED <<content, good, accepted, proof, unit, fix, fixes, after, ledger, last, crashes, rehearsed, doubled, lostWork, unproven, dirtyClaim>>
\* Repeating a finish of a unit that is already done: after a cut, or with --no-commit before.
Again ==
  /\ pc = "idle" /\ ~Held /\ ledger = "completed" /\ committed # content /\ pc' = "recorded"
  /\ UNCHANGED <<content, good, committed, accepted, saved, crashes, truth>>
\* `finish --no-commit` of a unit that is closed: its accepted files wait for a commit. Other files are not its work.
Leave ==
  /\ pc = "idle" /\ ~Held /\ ledger = "completed" /\ committed # content
  /\ accepted = content \/ Variant = "adoptsany"
  /\ owed' = TRUE
  /\ UNCHANGED <<content, good, committed, accepted, proof, unit, fix, fixes, after, ledger, last, pc, crashes, truth>>
\* revalidateItem(): accepted, edited and never committed. The unit is held again by a new task, and the gates decide
\* about the files as they are now. Work that is committed is closed for good.
Reopen ==
  /\ pc = "idle" /\ (Variant = "reopensheld" \/ (~Held /\ ledger = "completed")) /\ last # "none"
  /\ accepted # content /\ (owed \/ Variant = "reopensheld") /\ owed' = FALSE
  \* What is there has to be work that this unit left: with its version committed, it is of somebody else.
  /\ dirtyClaim' = (dirtyClaim \/ committed >= accepted)
  /\ ledger' = "running"
  /\ unit' = IF last = "unit" THEN "claimed" ELSE unit
  /\ fix' = IF last = "fix" THEN "claimed" ELSE fix
  /\ after' = IF last = "after" THEN "claimed" ELSE after
  /\ UNCHANGED <<content, good, committed, accepted, proof, fixes, last, pc, crashes, rehearsed, doubled, lostWork,
                 unproven, badCommit>>
\* The next unit, or the end. Also a plain claim: it refuses uncommitted work too.
Ready == ~Held /\ (fix = "pending" \/ (unit = "done" /\ after = "pending"))
Take ==
  /\ Ready /\ (committed = content \/ Variant = "claimsdirty")
  /\ dirtyClaim' = (dirtyClaim \/ committed # content)
  /\ ledger' = "running" /\ owed' = FALSE
  /\ IF fix = "pending" THEN fix' = "claimed" /\ UNCHANGED after ELSE after' = "claimed" /\ UNCHANGED fix
Next1 ==
  /\ pc = "committed" /\ pc' = "idle" /\ (Variant # "stuck" \/ ledger = "completed")
  /\ (Take \/ UNCHANGED <<fix, after, ledger, owed, dirtyClaim>>)
  /\ UNCHANGED <<content, good, committed, accepted, proof, unit, fixes, last, crashes, rehearsed, doubled, lostWork, unproven, badCommit>>
Claim ==
  /\ pc = "idle" /\ Take
  /\ UNCHANGED <<content, good, committed, accepted, proof, unit, fixes, last, pc, crashes, rehearsed, doubled, lostWork, unproven, badCommit>>
\* What no finish may commit is committed by a person.
CommitLate ==
  /\ pc = "idle" /\ ~Held /\ committed # content /\ committed' = content
  \* The code compares HEAD with the one of the task: after another commit the event says nothing.
  /\ owed' = FALSE
  /\ UNCHANGED <<content, good, accepted, proof, unit, fix, fixes, after, ledger, last, pc, crashes, truth>>
Crash ==
  /\ pc # "idle" /\ crashes < MaxCrash /\ crashes' = crashes + 1 /\ pc' = "idle"
  /\ UNCHANGED <<content, good, committed, accepted, saved, truth>>

Idle == UNCHANGED vars
\* The record names its commit, so a new commit makes it one of another. A pass of another commit says as much as none:
\* keeping which commit it was would multiply the states and tell nothing more.
Kept == tried' = IF committed' = committed THEN tried ELSE IF tried \in {"failed", "old"} THEN "old" ELSE "none"
\* verifyDelivery(), after the commit of the last unit or asked for. What passed is not repeated for the same commit.
Deliver ==
  /\ pc = "idle" /\ unit = "done" /\ committed = content
  /\ tried # "ok"
  /\ tried' \in {"ok", "failed"} /\ tried' # tried
  /\ UNCHANGED <<content, good, committed, accepted, saved, pc, crashes, truth>>
Step == Edit \/ Verify \/ Rehearse \/ Submit(TRUE) \/ Submit(FALSE) \/ Record \/ Commit \/ Next1 \/ Claim \/ Again \/ Leave \/ Reopen \/ CommitLate \/ Crash
Next == (Step /\ Kept) \/ Deliver \/ Idle
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Record /\ Kept) /\ WF_vars(Commit /\ Kept) /\ WF_vars(Next1 /\ Kept) /\ WF_vars(CommitLate /\ Kept)

-----------------------------------------------------------------------------
\* completionOf()
DeliveryFailed == tried = "failed" \/ (tried = "old" /\ Variant = "olddelivery")
Complete ==
  /\ unit = "done" /\ after = "done"
  /\ fix \in {"none", "done", "cancelled"} \/ Variant = "ignoresfix"
  /\ proof.ok /\ (proof.at = content \/ Variant = "ignoresedit")
  /\ ~DeliveryFailed \/ Variant = "ignoresdelivery"

TypeOK ==
  /\ accepted <= content /\ committed <= content
  /\ unit \in {"claimed", "done"} /\ after \in {"pending", "claimed", "done"}
  /\ fix \in {"none", "pending", "claimed", "done", "cancelled"} /\ fixes <= MaxFix
  /\ ledger \in {"running", "rejected", "completed"} /\ owed \in BOOLEAN /\ last \in {"none", "unit", "fix", "after"} /\ pc \in {"idle", "submitted", "recorded", "committed"}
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
\* What was tried and does not start is not complete, and the trial of another commit says nothing of this one.
FailedIsNotComplete == Complete => tried # "failed"
OldTrialIsIgnored == tried = "old" => ~DeliveryFailed
CommitIsAccepted == ~badCommit
ClaimIsClean == ~dirtyClaim
\* What was reopened is one unit, never two at the same time.
OneHeld == ~(unit = "claimed" /\ (fix = "claimed" \/ after = "claimed")) /\ ~(fix = "claimed" /\ after = "claimed")
\* A finish always ends, cut or not, and accepted work ends in a commit.
FinishEnds == (pc # "idle") ~> (pc = "idle")

WitnessComplete == ~Complete
WitnessCompleteAfterFix == ~(Complete /\ fix = "cancelled")
WitnessCorrected == ~(Complete /\ fix = "done")
WitnessResumed == ~(Complete /\ crashes > 0)
WitnessDelivered == ~(Complete /\ tried = "ok")
WitnessDeliveredAfterFailure == ~(Complete /\ tried = "old")
=============================================================================
