----------------------------- MODULE TaskScope -----------------------------
(***************************************************************************)
(* What a task answers for (packages/engine/src/tasks/gates.ts, scope gate) *)
(* and when a refused submission runs again (tasks/repeat.ts).              *)
(* A file is clean or was already changed when the task began. After that   *)
(* the agent, or another process, can write it; the gate cannot tell which. *)
(* Variants, all defects: "refusesold" (before the fix), "hidestouched"     *)
(* (a file that was changed before is never looked at again), "commitsold"  *)
(* (the task takes the work of others), "repeats" (an attempt is spent on   *)
(* the same refusal), "stuck" (a refusal stands although a file changed),   *)
(* "trustssnapshot" (a dirty file counts as untouched because the snapshot *)
(* of the tree does not see its change: a mode, a generated folder).       *)
(* "diskonly" (a change that only Git shows, a staged version, a mode or a  *)
(* submodule, is not seen in a file that was clean), "silentloss" (work of  *)
(* a person that is gone is not named, and nobody is asked).                *)
(* What a build writes (Unseen) is left out on purpose in a clean file; the *)
(* model says it in OutsideIsSeen.                                          *)
(* "blindrecord" (a refusal is kept for a state that was not the one that   *)
(* was judged: somebody wrote a file only while the gates looked).          *)
(* A write stands for any change of the content or the mode of a file, or  *)
(* of what the index or HEAD hold for it: the record of begin has the four. *)
(* Not in the model: a change of the scope, the approvals, the skill, *)
(* the configuration, HEAD or the version (each one is in the fingerprint); *)
(* tasks with a mandatory commit and units of Autofoker (they keep the old  *)
(* rule and are not remembered); the hook at the end of the session; a      *)
(* process that dies (TaskTxn).                                             *)
(* Bounded model checking of a design, not a proof of the TypeScript code.  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Files, InScope, Unseen, MaxWrites, MaxAttempts, Variant,
  GitOnly,  \* files whose change the disk does not show: Git does
  NoCommit  \* files that, when they are dirty, no commit has: a deleted one cannot be had again

VARIABLES
  dirty,    \* files that were changed when the task began
  version,  \* file -> number of writes since the task began
  state, attempt, taken, \* files that the task says are its own
  refusedAt, \* the content of the last refusal, or none
  phase,     \* idle, looking (the state was read), judged (the gates refused, nothing is written yet)
  looked,    \* the content that was read before the gates
  refusedFor,\* the files that the gates refused
  wasted,    \* ground truth: an attempt was spent on content that was already refused
  told,      \* files that the evidence names as gone
  approved   \* a person said yes to what is gone
vars == <<dirty, version, state, attempt, taken, refusedAt, phase, looked, refusedFor, wasted, told, approved>>

None == [f \in Files |-> MaxWrites + 1]
Gone == MaxWrites + 2
TouchedIn(v) == {f \in Files : v[f] \in 1..MaxWrites}
GoneIn(v) == {f \in Files : v[f] = Gone}
Lost(v) == GoneIn(v) \ InScope
Touched == TouchedIn(version)
Outside == Touched \ InScope
(* The snapshot misses the Unseen files; the exact record of begin covers the dirty ones. *)
Seen == IF Variant = "trustssnapshot" THEN Files \ Unseen
        ELSE (Files \ (Unseen \cup (IF Variant = "diskonly" THEN GitOnly ELSE {}))) \cup dirty
Refuses(v) == LET out == (TouchedIn(v) \cap Seen) \ InScope IN
  IF Variant = "refusesold" THEN out \cup (dirty \ InScope)
  ELSE IF Variant = "hidestouched" THEN out \ dirty ELSE out

Init ==
  /\ dirty \in SUBSET Files
  /\ version = [f \in Files |-> 0]
  /\ state = "RUNNING" /\ attempt = 1 /\ taken = {}
  /\ refusedAt = None /\ wasted = FALSE
  /\ phase = "idle" /\ looked = None /\ refusedFor = {}
  /\ told = {} /\ approved = FALSE

Write(f) ==
  /\ state = "RUNNING" /\ version[f] # MaxWrites
  /\ version' = [version EXCEPT ![f] = IF @ = Gone THEN 1 ELSE @ + 1]
  /\ UNCHANGED <<dirty, state, attempt, taken, refusedAt, phase, looked, refusedFor, wasted, told, approved>>

(* A person or the agent puts back what the task found. *)
Restore(f) ==
  /\ state = "RUNNING" /\ version[f] > 0
  /\ version' = [version EXCEPT ![f] = 0]
  /\ UNCHANGED <<dirty, state, attempt, taken, refusedAt, phase, looked, refusedFor, wasted, told, approved>>

(* Work without a commit is thrown away: the file is as in the commit, or it is not there. *)
Discard(f) ==
  /\ state = "RUNNING" /\ f \in dirty /\ version[f] # Gone
  /\ version' = [version EXCEPT ![f] = Gone]
  /\ UNCHANGED <<dirty, state, attempt, taken, refusedAt, phase, looked, refusedFor, wasted, told, approved>>

Standing == IF Variant = "stuck" THEN refusedAt # None ELSE refusedAt = version

Look ==
  /\ state = "RUNNING" /\ phase = "idle" /\ (Variant = "repeats" \/ ~Standing)
  /\ phase' = "looking" /\ looked' = version
  /\ wasted' = (wasted \/ refusedAt = version)
  /\ UNCHANGED <<dirty, version, state, attempt, taken, refusedAt, refusedFor, told, approved>>

Judge ==
  /\ phase = "looking"
  /\ IF Refuses(version) = {}
       THEN /\ state' = IF Variant # "silentloss" /\ Lost(version) \cap NoCommit # {} THEN "AWAITING" ELSE "COMPLETED"
            /\ phase' = "idle" /\ told' = IF Variant = "silentloss" THEN {} ELSE Lost(version)
            /\ taken' = Touched \cup (dirty \cap InScope) \cup (IF Variant = "commitsold" THEN dirty ELSE {})
            /\ UNCHANGED refusedFor
       ELSE phase' = "judged" /\ refusedFor' = Refuses(version) /\ UNCHANGED <<state, taken, told>>
  /\ UNCHANGED <<dirty, version, attempt, refusedAt, looked, wasted, approved>>

(* Only a person does this step. Another content withdraws the approval: that is in TaskTxn. *)
Approve ==
  /\ state = "AWAITING" /\ state' = "COMPLETED" /\ approved' = TRUE
  /\ UNCHANGED <<dirty, version, attempt, taken, refusedAt, phase, looked, refusedFor, wasted, told>>

Record ==
  /\ phase = "judged" /\ phase' = "idle"
  /\ refusedAt' = IF Variant = "blindrecord" \/ refusedFor \subseteq Refuses(looked) THEN looked ELSE None
  /\ IF attempt < MaxAttempts THEN attempt' = attempt + 1 /\ UNCHANGED state
                              ELSE state' = "FAILED" /\ UNCHANGED attempt
  /\ UNCHANGED <<dirty, version, taken, looked, refusedFor, wasted, told, approved>>

Ended == state \in {"COMPLETED", "FAILED"} /\ UNCHANGED vars
Next == Look \/ Judge \/ Record \/ Approve \/ Ended \/ \E f \in Files : Write(f) \/ Restore(f) \/ Discard(f)
Spec == Init /\ [][Next]_vars

TypeOK == state \in {"RUNNING", "AWAITING", "COMPLETED", "FAILED"} /\ attempt \in 1..MaxAttempts /\ taken \subseteq Files
          /\ phase \in {"idle", "looking", "judged"} /\ refusedFor \subseteq Files
(* Work that was there and that nobody touched is never the reason of a refusal. *)
OldWorkIsNoFault == refusedAt # None => \E f \in Files \ InScope : refusedAt[f] \in 1..MaxWrites
(* What was written outside the scope after the task began never completes it, also in a file that was dirty. *)
OutsideIsSeen == state = "COMPLETED" => Outside \subseteq (Unseen \ dirty)
(* The task never takes what was there before, outside its scope. *)
OldWorkIsNotTaken == taken \cap ((dirty \ Touched) \ InScope) = {}
(* Work of a person that is gone is said, and what cannot be had again waits for a person. *)
LossIsTold == state = "COMPLETED" => /\ Lost(version) \subseteq told
                                     /\ (Lost(version) \cap NoCommit # {} => approved)
NoSameAttempt == ~wasted
(* What is remembered as refused would really be refused. *)
RefusalIsTrue == refusedAt # None => (TouchedIn(refusedAt) \cap Seen) \ InScope # {}
(* A correction can always be sent. *)
CorrectionIsHeard == (state = "RUNNING" /\ phase = "idle" /\ version # refusedAt) => ENABLED Look

WitnessOldWork == ~(state = "COMPLETED" /\ dirty \ InScope # {})
WitnessCorrected == ~(state = "COMPLETED" /\ attempt > 1)
WitnessLoss == ~(state = "COMPLETED" /\ Lost(version) # {})
WitnessFailed == state # "FAILED"
=============================================================================
