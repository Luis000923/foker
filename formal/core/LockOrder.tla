----------------------------- MODULE LockOrder -----------------------------
(***************************************************************************)
(* Order in which Foker takes its locks when it holds more than one.        *)
(*                                                                         *)
(* Each path is a real command that nests locks; it takes them in order and *)
(* releases them at the end. No set of commands running together may block  *)
(* forever. A lock is abstract here: FileLock.tla checks one.               *)
(* The code also has a timeout, so a cycle would show as commands that fail  *)
(* with FKR-CON-001 and not as a hang; this model asks for no cycle at all.  *)
(*                                                                         *)
(* Variant "ok" is the implementation; "inverted" adds a command that takes *)
(* the registry with a task held, which index.ts applyHuman avoids.         *)
(***************************************************************************)
EXTENDS Naturals, Sequences, TLC
CONSTANTS Procs, MaxRuns, Variant

Paths == {
  <<"session", "checkpoint", "state">>,       \* autofoker migrate (protectHistory)
  <<"session", "state", "begin", "task">>,    \* autofoker claim: TaskStore.begin and list
  <<"session", "state", "task">>,             \* autofoker claim refused, reconcile
  <<"session", "state", "budget">>,           \* autofoker claim: reservation
  <<"begin", "task">>,                        \* task begin, task list
  <<"validate", "task">>,                     \* task submit: gates
  <<"registry", "task">>,                     \* task approve with the signed registry
  <<"state">>, <<"task">>, <<"registry">>, <<"checkpoint">> }
  \cup (IF Variant = "inverted" THEN {<<"task", "registry">>} ELSE {})
Locks == {"session", "checkpoint", "state", "begin", "task", "budget", "validate", "registry"}
None == "none"

VARIABLES holder, path, at, runs
vars == <<holder, path, at, runs>>
Init == holder = [l \in Locks |-> None] /\ path = [p \in Procs |-> <<>>] /\ at = [p \in Procs |-> 0] /\ runs = 0
Start(p) == /\ path[p] = <<>> /\ runs < MaxRuns /\ runs' = runs + 1
            /\ \E q \in Paths : path' = [path EXCEPT ![p] = q]
            /\ UNCHANGED <<holder, at>>
Take(p) == /\ path[p] # <<>> /\ at[p] < Len(path[p])
           /\ LET l == path[p][at[p] + 1] IN holder[l] = None /\ holder' = [holder EXCEPT ![l] = p]
           /\ at' = [at EXCEPT ![p] = @ + 1] /\ UNCHANGED <<path, runs>>
Finish(p) == /\ path[p] # <<>> /\ at[p] = Len(path[p])
             /\ holder' = [l \in Locks |-> IF holder[l] = p THEN None ELSE holder[l]]
             /\ path' = [path EXCEPT ![p] = <<>>] /\ at' = [at EXCEPT ![p] = 0] /\ UNCHANGED runs
Done == runs = MaxRuns /\ (\A p \in Procs : path[p] = <<>>) /\ UNCHANGED vars
Next == (\E p \in Procs : Start(p) \/ Take(p) \/ Finish(p)) \/ Done
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ \A p \in Procs : SF_vars(Take(p)) /\ WF_vars(Finish(p))
Symmetry == Permutations(Procs)
TypeOK == \A p \in Procs : at[p] \in 0..Len(path[p])
\* No group of commands waits for each other.
NoCircularWait == (\E p \in Procs : path[p] # <<>>) => \E p \in Procs : ENABLED (Take(p) \/ Finish(p))
\* Every command that starts ends.
CommandsEnd == \A p \in Procs : (path[p] # <<>>) ~> (path[p] = <<>>)
WitnessThreeHeld == ~(\E p, q \in Procs : p # q /\ at[p] >= 2 /\ at[q] >= 1)
=============================================================================
