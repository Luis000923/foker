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
(* A change that the snapshot does not see in a file that was clean is a   *)
(* known limit of the snapshot itself; the model says it in OutsideIsSeen. *)
(* Bounded model checking of a design, not a proof of the TypeScript code.  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Files, InScope, Unseen, MaxWrites, MaxAttempts, Variant

VARIABLES
  dirty,    \* files that were changed when the task began
  version,  \* file -> number of writes since the task began
  state, attempt, taken, \* files that the task says are its own
  refusedAt, \* the content of the last refusal, or none
  wasted,    \* ground truth: an attempt was spent on content that was already refused
  verdictFor \* the content that the last verdict looked at
vars == <<dirty, version, state, attempt, taken, refusedAt, wasted, verdictFor>>

None == [f \in Files |-> MaxWrites + 1]
Touched == {f \in Files : version[f] > 0}
Outside == Touched \ InScope
(* The snapshot misses the Unseen files; the exact record of begin covers the dirty ones. *)
Seen == IF Variant = "trustssnapshot" THEN Files \ Unseen ELSE (Files \ Unseen) \cup dirty
Counted == IF Variant = "refusesold" THEN ((Touched \cap Seen) \cup dirty) \ InScope
           ELSE IF Variant = "hidestouched" THEN (Outside \cap Seen) \ dirty ELSE Outside \cap Seen

Init ==
  /\ dirty \in SUBSET Files
  /\ version = [f \in Files |-> 0]
  /\ state = "RUNNING" /\ attempt = 1 /\ taken = {}
  /\ refusedAt = None /\ wasted = FALSE /\ verdictFor = None

Write(f) ==
  /\ state = "RUNNING" /\ version[f] < MaxWrites
  /\ version' = [version EXCEPT ![f] = @ + 1]
  /\ UNCHANGED <<dirty, state, attempt, taken, refusedAt, wasted, verdictFor>>

(* A person or the agent puts back what the task found. *)
Restore(f) ==
  /\ state = "RUNNING" /\ version[f] > 0
  /\ version' = [version EXCEPT ![f] = 0]
  /\ UNCHANGED <<dirty, state, attempt, taken, refusedAt, wasted, verdictFor>>

Standing == IF Variant = "stuck" THEN refusedAt # None ELSE refusedAt = version

Submit ==
  /\ state = "RUNNING" /\ (Variant = "repeats" \/ ~Standing)
  /\ verdictFor' = version
  /\ wasted' = (wasted \/ refusedAt = version)
  /\ IF Counted = {}
       THEN /\ state' = "COMPLETED"
            /\ taken' = Touched \cup (dirty \cap InScope) \cup (IF Variant = "commitsold" THEN dirty ELSE {})
            /\ UNCHANGED <<attempt, refusedAt>>
       ELSE /\ refusedAt' = version /\ UNCHANGED taken
            /\ IF attempt < MaxAttempts THEN attempt' = attempt + 1 /\ UNCHANGED state
                                        ELSE state' = "FAILED" /\ UNCHANGED attempt
  /\ UNCHANGED <<dirty, version>>

Ended == state # "RUNNING" /\ UNCHANGED vars
Next == Submit \/ Ended \/ \E f \in Files : Write(f) \/ Restore(f)
Spec == Init /\ [][Next]_vars

TypeOK == state \in {"RUNNING", "COMPLETED", "FAILED"} /\ attempt \in 1..MaxAttempts /\ taken \subseteq Files
(* Work that was there and that nobody touched is never the reason of a refusal. *)
OldWorkIsNoFault == refusedAt # None => \E f \in Files \ InScope : refusedAt[f] > 0
(* What was written outside the scope after the task began never completes it, also in a file that was dirty. *)
OutsideIsSeen == state = "COMPLETED" => Outside \subseteq (Unseen \ dirty)
(* The task never takes what was there before, outside its scope. *)
OldWorkIsNotTaken == taken \cap ((dirty \ Touched) \ InScope) = {}
NoSameAttempt == ~wasted
(* A correction can always be sent. *)
CorrectionIsHeard == (state = "RUNNING" /\ version # refusedAt) => ENABLED Submit

WitnessOldWork == ~(state = "COMPLETED" /\ dirty \ InScope # {})
WitnessCorrected == ~(state = "COMPLETED" /\ attempt > 1)
WitnessFailed == state # "FAILED"
=============================================================================
