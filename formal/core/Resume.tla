------------------------------- MODULE Resume -------------------------------
(***************************************************************************)
(* Who may take an item of the backlog out of a pause                       *)
(* (packages/autofoker/src/resume.ts unpauseItem, tasks.ts pauseItem and    *)
(* cancelItem, packages/engine/src/tasks/origin.ts observeCaller,           *)
(* packages/engine/src/authz), bounded model. RunControl checks what        *)
(* happens to the item before and after; here only the decision is checked. *)
(*                                                                         *)
(* A command reads the pause, observes who runs it, asks the person, and    *)
(* changes the state under the lock of the run, where it looks at the pause *)
(* and at the registry again. With an authorization registry only a         *)
(* signature of that exact pause counts, whoever runs the command: it       *)
(* expires and it is used once. A process can die at every step.            *)
(*                                                                         *)
(* Callers: a "person" at a terminal, an "agent" that Foker recognises, a   *)
(* "script" (no terminal), and, where a configuration says so, a "detached" *)
(* agent that looks like a person at a terminal. Foker cannot tell that one *)
(* from a person: the mutant "detached" shows this limit of the local trust *)
(* model, and ResumeSigned.cfg that a registry removes it.                  *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "cliOnly"    the function does not look at its caller (before the fix) *)
(*   "blind"      a caller that cannot be told is taken for a person        *)
(*   "stale"      the answer about one pause lifts a later one              *)
(*   "unbound"    the signature names the item and not the pause            *)
(*   "noexpiry"   the expiry of the signature is not checked                *)
(*   "reuse"      the signature is not marked as used before the change     *)
(*   "optional"   with a registry, the terminal is still enough             *)
(*   "regonce"    the registry is looked at only before the lock            *)
(*   "cancel"     anyone cancels an item that a person paused               *)
(*   "takeover"   the pause of an agent replaces the pause of a person      *)
(*   "latelog"    the change is saved before its record                     *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Callers, MaxPause, MaxCrash, Variant
Pauses == 1..MaxPause
None == "none"

VARIABLES
  st,       \* item: paused | free | cancelled
  gen,      \* number of the current pause: what its digest tells apart
  by,       \* who the saved pause belongs to: person | agent
  registry, \* the project has an authorization registry
  lock, pc,
  seen,     \* caller -> pause that it read
  sig,      \* caller -> pause that its signature names, 0 without one
  sigs,     \* pause -> its signature: none | valid | expired | spent
  log,      \* pauses with a record of who lifted them
  crashes,
  decided,  \* ground truth: pauses that a person decided to leave
  lifted,   \* ground truth: [g, signed, valid, reg] of every pause that was left
  dropped,  \* ground truth: callers that cancelled an item stopped by a person
  stopped,  \* ground truth: a person stopped the item and it was not left since
  uses      \* ground truth: pause -> times that its signature went through
vars == <<st, gen, by, registry, lock, pc, seen, sig, sigs, log, crashes, decided, lifted, dropped, stopped, uses>>
item == <<st, gen, by>>
truth == <<decided, lifted, dropped, stopped, uses>>
Holds == {"verify", "consume", "record", "save", "log"}

Init ==
  /\ st = "paused" /\ gen = 1 /\ by \in {"person", "agent"} /\ registry \in BOOLEAN /\ lock = None
  /\ pc = [c \in Callers |-> "idle"] /\ seen = [c \in Callers |-> 0] /\ sig = [c \in Callers |-> 0]
  /\ sigs = [g \in Pauses |-> None] /\ log = {} /\ crashes = 0
  /\ decided = {} /\ lifted = {} /\ dropped = {} /\ stopped = (by = "person") /\ uses = [g \in Pauses |-> 0]
Go(c, x) == pc' = [pc EXCEPT ![c] = x]
End(c) == /\ Go(c, "idle") /\ seen' = [seen EXCEPT ![c] = 0] /\ sig' = [sig EXCEPT ![c] = 0]
          /\ lock' = IF lock = c THEN None ELSE lock

\* observeCaller: what the process looks like from inside. No argument of the caller takes part.
Observed(c) == CASE c \in {"person", "detached"} -> "terminal" [] c = "agent" -> "agent" [] OTHER -> "unconfirmed"
Accepted(c) == \/ Observed(c) = "terminal" \/ Variant = "cliOnly"
               \/ Variant = "blind" /\ Observed(c) = "unconfirmed"
-----------------------------------------------------------------------------
(* unpauseItem *)
Start(c) ==
  /\ pc[c] = "idle" /\ st = "paused" /\ seen' = [seen EXCEPT ![c] = gen]
  /\ \/ Go(c, "check") /\ UNCHANGED sig
     \* Any signature that was ever made can be presented, by anyone.
     \/ \E g \in Pauses : sigs[g] # None /\ sig' = [sig EXCEPT ![c] = g] /\ Go(c, "lock")
  /\ UNCHANGED <<item, registry, lock, sigs, log, crashes, truth>>
Check(c) ==
  /\ pc[c] = "check"
  /\ IF (registry /\ Variant # "optional") \/ ~Accepted(c) THEN End(c) ELSE Go(c, "ask") /\ UNCHANGED <<seen, sig, lock>>
  /\ UNCHANGED <<item, registry, sigs, log, crashes, truth>>
\* The question shows the pause that was read. Only the answer of a person is a decision.
Answer(c) ==
  /\ pc[c] = "ask" /\ Go(c, "lock") /\ decided' = (IF c = "person" THEN decided \cup {seen[c]} ELSE decided)
  /\ UNCHANGED <<item, registry, lock, seen, sig, sigs, log, crashes, lifted, dropped, stopped, uses>>
Decline(c) == pc[c] = "ask" /\ End(c) /\ UNCHANGED <<item, registry, sigs, log, crashes, truth>>
Lock(c) ==
  /\ pc[c] = "lock" /\ lock = None /\ lock' = c /\ Go(c, "verify")
  /\ UNCHANGED <<item, registry, seen, sig, sigs, log, crashes, truth>>
\* Under the lock: the same pause, the registry of now, the signature of now.
Verify(c) ==
  /\ pc[c] = "verify"
  /\ LET g == sig[c]
         signed == /\ registry /\ (g = gen \/ Variant = "unbound")
                   /\ (sigs[g] = "valid" \/ (Variant = "noexpiry" /\ sigs[g] = "expired"))
         asked == /\ (seen[c] = gen \/ Variant = "stale")
                  /\ (~registry \/ Variant \in {"optional", "regonce"})
     IN IF st # "paused" \/ (g # 0 /\ ~signed) \/ (g = 0 /\ ~asked) THEN End(c) /\ UNCHANGED lifted
        ELSE /\ Go(c, IF g # 0 THEN "consume" ELSE IF Variant = "latelog" THEN "save" ELSE "record")
             \* Judged here, at the instant of the decision; it takes effect in Save.
             /\ lifted' = lifted \cup {[g |-> gen, signed |-> g # 0, valid |-> g = 0 \/ sigs[g] = "valid", reg |-> registry, done |-> FALSE]}
             /\ UNCHANGED <<seen, sig, lock>>
  /\ UNCHANGED <<item, registry, sigs, log, crashes, decided, dropped, stopped, uses>>
Consume(c) ==
  /\ pc[c] = "consume" /\ Go(c, IF Variant = "latelog" THEN "save" ELSE "record")
  /\ uses' = [uses EXCEPT ![sig[c]] = @ + 1] /\ sigs' = (IF Variant = "reuse" THEN sigs ELSE [sigs EXCEPT ![sig[c]] = "spent"])
  /\ UNCHANGED <<item, registry, lock, seen, sig, log, crashes, decided, lifted, dropped, stopped>>
Record(c) ==
  /\ pc[c] = "record" /\ log' = log \cup {gen} /\ Go(c, "save")
  /\ UNCHANGED <<item, registry, lock, seen, sig, sigs, crashes, truth>>
Save(c) ==
  /\ pc[c] = "save" /\ st' = "free" /\ stopped' = FALSE
  /\ lifted' = {[l EXCEPT !.done = @ \/ l.g = gen] : l \in lifted}
  /\ IF Variant = "latelog" THEN Go(c, "log") /\ UNCHANGED <<seen, sig, lock>> ELSE End(c)
  /\ UNCHANGED <<gen, by, registry, sigs, log, crashes, decided, dropped, uses>>
LateLog(c) ==
  /\ pc[c] = "log" /\ log' = log \cup {gen} /\ End(c) /\ UNCHANGED <<item, registry, sigs, crashes, truth>>
Crash(c) ==
  /\ pc[c] \in Holds /\ crashes < MaxCrash /\ crashes' = crashes + 1 /\ End(c)
  \* What was judged and never saved did not happen.
  /\ lifted' = {l \in lifted : l.done}
  /\ UNCHANGED <<item, registry, sigs, log, decided, dropped, stopped, uses>>
-----------------------------------------------------------------------------
(* The rest of the world *)
Rest == UNCHANGED <<registry, lock, pc, seen, sig, sigs, log, crashes, decided, lifted, uses>>
\* pauseItem: a person's pause replaces the one of an agent and never the other way round.
Pause(c) ==
  /\ lock = None /\ st \in {"free", "paused"} /\ gen < MaxPause
  /\ LET own == Observed(c) = "terminal" IN
       /\ st = "paused" => ((own /\ by = "agent") \/ (Variant = "takeover" /\ ~own /\ by = "person"))
       /\ by' = (IF own THEN "person" ELSE "agent") /\ stopped' = (stopped \/ own)
  /\ st' = "paused" /\ gen' = gen + 1 /\ UNCHANGED dropped /\ Rest
\* cancelItem: cancelling frees the title of the task, which could be added and claimed again.
Cancel(c) ==
  /\ lock = None /\ st = "paused" /\ (by = "agent" \/ Observed(c) = "terminal" \/ Variant = "cancel")
  /\ st' = "cancelled" /\ dropped' = (IF stopped THEN dropped \cup {c} ELSE dropped) /\ stopped' = FALSE
  /\ UNCHANGED <<gen, by>> /\ Rest
\* A person signs the challenge of the current pause. Anyone may have asked for it.
Sign ==
  /\ registry /\ st = "paused" /\ sigs[gen] = None /\ sigs' = [sigs EXCEPT ![gen] = "valid"] /\ decided' = decided \cup {gen}
  /\ UNCHANGED <<item, registry, lock, pc, seen, sig, log, crashes, lifted, dropped, stopped, uses>>
Expire ==
  /\ \E g \in Pauses : sigs[g] = "valid" /\ sigs' = [sigs EXCEPT ![g] = "expired"]
  /\ UNCHANGED <<item, registry, lock, pc, seen, sig, log, crashes, truth>>
\* The genesis of the registry takes no lock of the run.
Enable == ~registry /\ registry' = TRUE /\ UNCHANGED <<item, lock, pc, seen, sig, sigs, log, crashes, truth>>

Next == \/ \E c \in Callers : \/ Start(c) \/ Check(c) \/ Answer(c) \/ Decline(c) \/ Lock(c) \/ Verify(c) \/ Consume(c)
                              \/ Record(c) \/ Save(c) \/ LateLog(c) \/ Crash(c) \/ Pause(c) \/ Cancel(c)
        \/ Sign \/ Expire \/ Enable
Spec == Init /\ [][Next]_vars
\* The project has had a registry from the start.
SignedInit == Init /\ registry = TRUE
SignedSpec == SignedInit /\ [][Next]_vars
-----------------------------------------------------------------------------
Done == {l \in lifted : l.done}
TypeOK == /\ st \in {"paused", "free", "cancelled"} /\ gen \in Pauses /\ by \in {"person", "agent"}
          /\ lock \in Callers \cup {None} /\ \A g \in Pauses : sigs[g] \in {None, "valid", "expired", "spent"}
\* A pause is left only if a person decided to leave that very pause.
OnlyPersonLifts == \A l \in Done : l.g \in decided
\* With a registry nothing but a signature lifts a pause.
SignatureRequired == \A l \in Done : l.reg => l.signed
\* A signature that had expired or was spent lifts nothing.
SignatureInForce == \A l \in Done : l.valid
SignatureOnce == \A g \in Pauses : uses[g] <= 1
\* Every pause that was left has a record of who decided it, also after a crash.
LiftIsRecorded == \A l \in Done : l.g \in log
\* No recognised agent and no script cancels what a person had paused.
OnlyPersonDrops == \A c \in dropped : Observed(c) = "terminal"

WitnessLiftedByPerson == ~(\E l \in Done : ~l.signed)
WitnessLiftedBySignature == ~(\E l \in Done : l.signed)
WitnessSpentWithoutLift == ~(st = "paused" /\ sigs[gen] = "spent" /\ \A c \in Callers : pc[c] \notin Holds)
WitnessPauseChanged == ~(\E c \in Callers : pc[c] = "verify" /\ st = "paused" /\ sig[c] = 0 /\ seen[c] # gen)
WitnessRegistryAppears == ~(\E c \in Callers : pc[c] = "verify" /\ registry /\ sig[c] = 0)
=============================================================================
