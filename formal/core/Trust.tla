-------------------------------- MODULE Trust --------------------------------
(***************************************************************************)
(* Trust in the commands of a workspace                                     *)
(* (packages/engine/src/authz/trust.ts, packages/engine/src/tasks/gates.ts, *)
(* packages/cli/src/commands/trust.ts), bounded model.                      *)
(*                                                                         *)
(* A person reads the definition of the commands and trusts it. Anybody     *)
(* can change that definition afterwards. The gates copy the project,       *)
(* compare the definition in the copy with the trusted one, and run the     *)
(* commands of the copy. The person, or the revocation of the identity that *)
(* signed, withdraws the trust.                                             *)
(*                                                                         *)
(* A definition is the commands of the configuration (cmd) and what they    *)
(* start (def): scripts, package manager, configuration of the tools.       *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:              *)
(*   "rereads"    what is saved is read again after the person answers      *)
(*   "livecheck"  the project is compared and the copy is run               *)
(*   "cmdonly"    only the commands are compared (before ADR-056)           *)
(*   "failopen"   a definition that cannot be read passes                   *)
(*   "agent"      an agent can write the trust                              *)
(*   "hang"       a gate waits for ever on what it cannot read               *)
(*   "cached"     the trust is read once, when the command starts to copy   *)
(* Assumptions: the trust file and the terminal belong to the person; the   *)
(* copy is not changed while it runs. `foker exec` runs on the project      *)
(* itself: between its check and the start of the command there is an       *)
(* instant that this model does not cover.                                  *)
(* Bounded model checking of a design, not a proof of the TypeScript code.  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Runners, Cmds, Defs, MaxEdit, MaxGrant, MaxRun, Variant

None == [cmd |-> 0, def |-> 0]
Definitions == [cmd : Cmds, def : Defs]

VARIABLES
  live, readable, \* definition in the project, and whether it can be read
  trust,          \* definition that is trusted
  shown,          \* what the person has on the screen, or None
  pc, copy, copyReadable, cached,
  edits, grants, runs,
  confirmed,      \* ground truth: definitions that the person answered yes to and did not withdraw
  bad             \* ground truth: a command ran that was not confirmed when it was compared
vars == <<live, readable, trust, shown, pc, copy, copyReadable, cached, edits, grants, runs, confirmed, bad>>
runner == <<pc, copy, copyReadable, cached, runs, bad>>
person == <<trust, shown, grants, confirmed>>

Init ==
  /\ live = [cmd |-> 1, def |-> 1] /\ readable = TRUE /\ trust = None /\ shown = None
  /\ pc = [r \in Runners |-> "idle"] /\ copy = [r \in Runners |-> None]
  /\ copyReadable = [r \in Runners |-> TRUE] /\ cached = [r \in Runners |-> None]
  /\ edits = 0 /\ grants = 0 /\ runs = 0 /\ confirmed = {} /\ bad = FALSE

Edit ==
  /\ edits < MaxEdit /\ edits' = edits + 1
  /\ \/ \E d \in Definitions : d # live /\ live' = d /\ UNCHANGED readable
     \/ readable' = ~readable /\ UNCHANGED live
  /\ UNCHANGED <<runner, person>>
Show ==
  /\ shown = None /\ grants < MaxGrant /\ readable /\ grants' = grants + 1 /\ shown' = live
  /\ UNCHANGED <<live, readable, trust, edits, runner, confirmed>>
Yes ==
  /\ shown # None /\ trust' = (IF Variant = "rereads" THEN live ELSE shown) /\ confirmed' = {shown} /\ shown' = None
  /\ UNCHANGED <<live, readable, edits, grants, runner>>
No == shown # None /\ shown' = None /\ UNCHANGED <<live, readable, trust, edits, grants, runner, confirmed>>
Revoke ==
  /\ trust # None /\ trust' = None /\ confirmed' = {}
  /\ UNCHANGED <<live, readable, shown, edits, grants, runner>>
Agent == Variant = "agent" /\ trust # live /\ trust' = live /\ UNCHANGED <<live, readable, shown, edits, grants, runner, confirmed>>

Same(d, ok) ==
  LET t == trust IN
  /\ t # None
  /\ IF ~ok THEN Variant = "failopen" ELSE d.cmd = t.cmd /\ (d.def = t.def \/ Variant = "cmdonly")
Copy(r) ==
  /\ pc[r] = "idle" /\ runs < MaxRun /\ runs' = runs + 1 /\ pc' = [pc EXCEPT ![r] = "check"]
  /\ copy' = [copy EXCEPT ![r] = live] /\ copyReadable' = [copyReadable EXCEPT ![r] = readable]
  /\ cached' = [cached EXCEPT ![r] = trust]
  /\ UNCHANGED <<live, readable, edits, person, bad>>
Check(r) ==
  /\ pc[r] = "check" /\ (Variant = "hang" => copyReadable[r])
  /\ LET pass == IF Variant = "cached" THEN cached[r] = copy[r] /\ copyReadable[r]
                 ELSE IF Variant = "livecheck" THEN Same(live, readable) ELSE Same(copy[r], copyReadable[r]) IN
       /\ pc' = [pc EXCEPT ![r] = IF pass THEN "run" ELSE "refused"]
       /\ bad' = (bad \/ (pass /\ (copy[r] \notin confirmed \/ ~copyReadable[r])))
  /\ UNCHANGED <<live, readable, edits, person, copy, copyReadable, cached, runs>>
End(r) ==
  /\ pc[r] \in {"run", "refused"} /\ pc' = [pc EXCEPT ![r] = "idle"]
  /\ UNCHANGED <<live, readable, edits, person, copy, copyReadable, cached, runs, bad>>

Done == (Variant = "hang" \/ (runs = MaxRun /\ \A r \in Runners : pc[r] = "idle")) /\ UNCHANGED vars
Step(r) == Check(r) \/ End(r)
Next == Edit \/ Show \/ Yes \/ No \/ Revoke \/ Agent \/ (\E r \in Runners : Copy(r) \/ Step(r)) \/ Done
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ \A r \in Runners : WF_vars(Step(r))
Symmetry == Permutations(Runners)
-----------------------------------------------------------------------------
TypeOK == trust \in Definitions \cup {None} /\ shown \in Definitions \cup {None} /\ live \in Definitions
\* A command runs only if a person confirmed exactly that definition, and had not withdrawn it when it was compared.
OnlyConfirmedRuns == ~bad
\* The trust that is saved is the one of the screen.
TrustIsWhatWasShown == trust # None => trust \in confirmed
\* A withdrawn trust does not come back without a person.
NoTrustWithoutPerson == [][(trust = None /\ trust' # None) => shown # None]_vars
\* A gate that started answers.
GatesAnswer == \A r \in Runners : (pc[r] = "check") ~> (pc[r] = "idle")

WitnessRan == \A r \in Runners : pc[r] # "run"
WitnessRefusedChange == ~(\E r \in Runners : pc[r] = "refused" /\ trust # None /\ copyReadable[r])
WitnessRefusedUnreadable == ~(\E r \in Runners : pc[r] = "refused" /\ trust # None /\ ~copyReadable[r])
WitnessRunsWhileChanged == ~(\E r \in Runners : pc[r] = "run" /\ copy[r] # live)
==============================================================================
