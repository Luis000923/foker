----------------------------- MODULE RunControl -----------------------------
(***************************************************************************)
(* One backlog item of an Autofoker run: claim, pause, cancellation, budget *)
(* and change of provider (packages/autofoker/src/workflow.ts claimItem and *)
(* reconcile, tasks.ts pauseItem/unpauseItem, checkpoint.ts                 *)
(* withSessionWriter), bounded model.                                       *)
(*                                                                         *)
(* A claim writes three stores one after the other: the task ledger, the    *)
(* budget ledger and the state of the run. The state is saved last, so a    *)
(* claim that is cut leaves a task and a reservation that no item names.     *)
(* The token of the claim (tok) finds them again. A refused claim cancels   *)
(* its task before it saves. The estimate can change between two attempts.  *)
(* The agents run under the session lock and only the owner writes; a       *)
(* takeover by another provider takes the same lock. A person pauses the    *)
(* item or cancels its task at any moment.                                  *)
(* Who may unpause is checked in Resume; here Unpause is the act of a       *)
(* person.                                                                  *)
(* Each store is atomic here: TaskTxn, TaskBegin and Budget check them.     *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "deadtask"   a claim takes the task that a cut claim had cancelled      *)
(*                (before the fix)                                          *)
(*   "sticky"     a reservation left by a cut claim with another estimate   *)
(*                refuses every later claim (before the fix)                *)
(*   "nofence"    the owner is checked only when the command starts         *)
(*   "stalesave"  the claim saves a copy of the state read before the lock  *)
(*   "autoresume" reconcile returns a cancelled item to the queue            *)
(*   "anyresume"  an agent takes a paused item back to the queue            *)
(*   "newtoken"   every claim uses a new token                              *)
(*   "nosettle"   the reservation of a finished task is never closed        *)
(*   "unreserved" a refused reservation does not stop the claim             *)
(*   "release"     the uncertain hold of a cut claim is freed by the next claim*)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Hosts, MaxTok, MaxCrash, MaxPerson, MaxEst, MaxTake, Variant
Toks == 0..MaxTok
None == "none"

VARIABLES
  item,    \* [st, tok]: the saved state
  task,    \* tok -> none | active | budget (cancelled by Foker) | person (cancelled by a person) | completed
  res,     \* tok -> [st, est]: reservation of the claim: none | active | pending (settled without a known usage) | closed
  est,     \* estimate that a claim would reserve now
  room,    \* the budget admits the claim
  owner,   \* host that owns the session
  lock, pc, cmd, tok, copy, \* process: step, command, token at hand, item read before the lock
  crashes, person, takes,
  hold,      \* ground truth: a person stopped the item and nobody unpaused it
  deadClaim, \* ground truth: an item was claimed with a task that was not active
  staleWrite \* ground truth: a host that is not the owner changed the run
vars == <<item, task, res, est, room, owner, lock, pc, cmd, tok, copy, crashes, person, takes, hold, deadClaim, staleWrite>>
env == <<est, room, person, takes>>
truth == <<hold, deadClaim, staleWrite>>
NoRes == [st |-> None, est |-> 0]

Init ==
  /\ item = [st |-> "pending", tok |-> 0] /\ task = [k \in Toks |-> None] /\ res = [k \in Toks |-> NoRes]
  /\ est = 0 /\ room = TRUE /\ owner \in Hosts /\ lock = None
  /\ pc = [h \in Hosts |-> "idle"] /\ cmd = [h \in Hosts |-> None] /\ tok = [h \in Hosts |-> 0]
  /\ copy = [h \in Hosts |-> [st |-> "pending", tok |-> 0]]
  /\ crashes = 0 /\ person = 0 /\ takes = 0
  /\ hold = FALSE /\ deadClaim = FALSE /\ staleWrite = FALSE
Go(h, x) == pc' = [pc EXCEPT ![h] = x]

-----------------------------------------------------------------------------
(* Commands of the agents *)
Start(h) ==
  /\ pc[h] = "idle" /\ (Variant # "nofence" \/ owner = h)
  /\ \E c \in {"claim", "reconcile"} :
       /\ (c = "claim" => item.st = "pending") /\ (c = "reconcile" => item.st = "claimed" /\ task[item.tok] # "active")
       /\ cmd' = [cmd EXCEPT ![h] = c]
  /\ copy' = [copy EXCEPT ![h] = item] /\ Go(h, "lock")
  /\ UNCHANGED <<item, task, res, env, owner, lock, tok, crashes, truth>>
\* withSessionWriter + StateStore.update: the owner and the state are read under the lock.
Lock(h) ==
  /\ pc[h] = "lock" /\ lock = None
  /\ LET now == IF Variant = "stalesave" THEN copy[h] ELSE item IN
       /\ copy' = [copy EXCEPT ![h] = now]
       /\ IF (owner # h /\ Variant # "nofence") \/ (cmd[h] = "claim") # (now.st = "pending") \/ (cmd[h] = "reconcile" /\ now.st # "claimed")
            THEN Go(h, "idle") /\ UNCHANGED <<lock, tok>>
            ELSE /\ lock' = h /\ Go(h, IF cmd[h] = "claim" THEN "begin" ELSE "settle")
                 /\ tok' = [tok EXCEPT ![h] = IF Variant = "newtoken" /\ cmd[h] = "claim" /\ task[now.tok] # None /\ now.tok < MaxTok
                                              THEN now.tok + 1 ELSE now.tok]
  /\ UNCHANGED <<item, task, res, env, owner, cmd, crashes, truth>>
\* TaskStore.begin: the task of the token, or a new one. A task that Foker itself had cancelled in a cut claim is
\* passed over with the next token; one that a person cancelled parks the item, as reconcile does.
Begin(h) ==
  /\ pc[h] = "begin"
  /\ LET k == tok[h] IN
     CASE task[k] = None -> task' = [task EXCEPT ![k] = "active"] /\ Go(h, "reserve") /\ UNCHANGED tok
       [] task[k] = "active" -> Go(h, "reserve") /\ UNCHANGED <<task, tok>>
       [] task[k] = "budget" /\ Variant # "deadtask" ->
            IF k < MaxTok THEN tok' = [tok EXCEPT ![h] = k + 1] /\ UNCHANGED <<task, pc>>
                          ELSE Go(h, "unlock") /\ UNCHANGED <<task, tok>>
       [] task[k] = "person" /\ Variant # "deadtask" -> Go(h, "park") /\ UNCHANGED <<task, tok>>
       [] OTHER -> Go(h, "reserve") /\ UNCHANGED <<task, tok>>
  /\ UNCHANGED <<item, res, env, owner, lock, cmd, copy, crashes, truth>>
\* BudgetLedger.reserve: idempotent for the same terms, refused for others.
Reserve(h) ==
  /\ pc[h] = "reserve"
  /\ LET k == tok[h] IN
     IF res[k].st = "active" /\ res[k].est = est THEN Go(h, "save") /\ UNCHANGED res
     ELSE IF res[k].st # None THEN Go(h, IF Variant = "sticky" THEN "unlock" ELSE "retire") /\ UNCHANGED res
     ELSE IF room THEN res' = [res EXCEPT ![k] = [st |-> "active", est |-> est]] /\ Go(h, "save")
     ELSE Go(h, IF Variant = "unreserved" THEN "save" ELSE "refuse") /\ UNCHANGED res
  /\ UNCHANGED <<item, task, env, owner, lock, cmd, tok, copy, crashes, truth>>
\* Foker cancels its own task. If a person cancelled it meanwhile the ledger refuses, and the claim ends unsaved.
CancelOwn(h, next) ==
  IF task[tok[h]] = "active" THEN task' = [task EXCEPT ![tok[h]] = "budget"] /\ Go(h, next)
                             ELSE UNCHANGED task /\ Go(h, "unlock")
\* What a cut claim left with other terms: its task never reached an agent. Cancel it, settle its hold as
\* uncertain (it still counts against the limits: only a person frees it) and go on with the next token.
Retire(h) ==
  /\ pc[h] = "retire" /\ CancelOwn(h, "free")
  /\ UNCHANGED <<item, res, env, owner, lock, cmd, tok, copy, crashes, truth>>
FreeHold(h) ==
  /\ pc[h] = "free" /\ Go(h, "begin") /\ res' = [res EXCEPT ![tok[h]].st = IF @ # "active" THEN @ ELSE IF Variant = "release" THEN "closed" ELSE "pending"]
  /\ UNCHANGED <<item, task, env, owner, lock, cmd, tok, copy, crashes, truth>>
Refuse(h) ==
  /\ pc[h] = "refuse" /\ CancelOwn(h, "block")
  /\ UNCHANGED <<item, res, env, owner, lock, cmd, tok, copy, crashes, truth>>

Write(h, st, k) ==
  /\ item' = [st |-> st, tok |-> k] /\ staleWrite' = (staleWrite \/ owner # h) /\ Go(h, "unlock")
Save(h) ==
  /\ pc[h] = "save" /\ Write(h, "claimed", tok[h])
  /\ deadClaim' = (deadClaim \/ task[tok[h]] = "budget")
  /\ UNCHANGED <<task, res, env, owner, lock, cmd, tok, copy, crashes, hold>>
Block(h) ==
  /\ pc[h] = "block" /\ Write(h, "blocked", tok[h])
  /\ UNCHANGED <<task, res, env, owner, lock, cmd, tok, copy, crashes, hold, deadClaim>>
\* The task of a cancelled item is not run again until a person says so. The next claim has another token.
Next1(k) == IF k < MaxTok THEN k + 1 ELSE k
Park(h) ==
  /\ pc[h] = "park" /\ Write(h, IF Variant = "autoresume" THEN "pending" ELSE "paused", Next1(tok[h]))
  /\ UNCHANGED <<task, res, env, owner, lock, cmd, tok, copy, crashes, hold, deadClaim>>
\* reconcile(): settle the reservation, then save.
Settle(h) ==
  /\ pc[h] = "settle"
  /\ LET k == tok[h] IN
       \* The hold of a cancelled task is kept on purpose: its agent may still report usage.
       /\ res' = IF task[k] = "completed" /\ Variant # "nosettle" /\ res[k].st = "active"
                   THEN [res EXCEPT ![k].st = "closed"] ELSE res
       /\ Go(h, CASE task[k] = "completed" -> "finish" [] task[k] \in {"person", "budget"} -> "park" [] OTHER -> "unlock")
  /\ UNCHANGED <<item, task, env, owner, lock, cmd, tok, copy, crashes, truth>>
Finish(h) ==
  /\ pc[h] = "finish" /\ Write(h, "done", tok[h])
  /\ UNCHANGED <<task, res, env, owner, lock, cmd, tok, copy, crashes, hold, deadClaim>>
Free(h) == lock' = (IF lock = h THEN None ELSE lock) /\ Go(h, "idle") /\ cmd' = [cmd EXCEPT ![h] = None]
           /\ tok' = [tok EXCEPT ![h] = 0] /\ copy' = [copy EXCEPT ![h] = [st |-> "pending", tok |-> 0]]
Unlock(h) == pc[h] = "unlock" /\ Free(h) /\ UNCHANGED <<item, task, res, env, owner, crashes, truth>>
Crash(h) ==
  /\ pc[h] \notin {"idle", "lock"} /\ crashes < MaxCrash /\ crashes' = crashes + 1 /\ Free(h)
  /\ UNCHANGED <<item, task, res, env, owner, truth>>
\* The gates pass and the task ends: the ledger only, no lock of the run.
Complete ==
  /\ item.st = "claimed" /\ task[item.tok] = "active" /\ task' = [task EXCEPT ![item.tok] = "completed"]
  /\ UNCHANGED <<item, res, env, owner, lock, pc, cmd, tok, copy, crashes, truth>>
\* Another provider resumes the run.
Takeover(h) ==
  /\ owner # h /\ takes < MaxTake /\ takes' = takes + 1 /\ (lock = None \/ Variant = "nofence") /\ owner' = h
  /\ UNCHANGED <<item, task, res, est, room, person, lock, pc, cmd, tok, copy, crashes, truth>>

-----------------------------------------------------------------------------
(* People and the budget *)
Act == person < MaxPerson /\ person' = person + 1
Others == UNCHANGED <<res, est, owner, lock, pc, cmd, tok, copy, crashes, takes, deadClaim, staleWrite>>
Pause == Act /\ lock = None /\ item.st \in {"pending", "blocked"} /\ item' = [item EXCEPT !.st = "paused"]
         /\ hold' = TRUE /\ UNCHANGED <<task, room>> /\ Others
Unpause == lock = None /\ item.st = "paused" /\ Act /\ item' = [item EXCEPT !.st = "pending"] /\ hold' = FALSE
           /\ UNCHANGED <<task, room>> /\ Others
AgentResume == /\ Variant = "anyresume" /\ lock = None /\ item.st = "paused" /\ item' = [item EXCEPT !.st = "pending"]
               /\ UNCHANGED <<task, room, hold, person>> /\ Others
Cancel == Act /\ \E k \in Toks : task[k] = "active" /\ task' = [task EXCEPT ![k] = "person"]
          /\ hold' = TRUE /\ UNCHANGED <<item, room>> /\ Others
\* A person raises the budget: a blocked item goes back to the queue with a new token (budget_requeues).
Raise == Act /\ lock = None /\ ~room /\ room' = TRUE
         /\ item' = (IF item.st = "blocked" THEN [st |-> "pending", tok |-> Next1(item.tok)] ELSE item)
         /\ UNCHANGED <<task, hold>> /\ Others
Exhaust == room /\ room' = FALSE /\ Act /\ UNCHANGED <<item, task, hold>> /\ Others
Estimate == est < MaxEst /\ est' = est + 1
            /\ UNCHANGED <<item, task, res, room, owner, lock, pc, cmd, tok, copy, crashes, person, takes, truth>>

Step(h) == \/ Lock(h) \/ Begin(h) \/ Reserve(h) \/ Retire(h) \/ FreeHold(h) \/ Refuse(h) \/ Save(h) \/ Block(h)
           \/ Park(h) \/ Settle(h) \/ Finish(h) \/ Unlock(h)
Next == \/ \E h \in Hosts : Start(h) \/ Step(h) \/ Crash(h) \/ Takeover(h)
        \/ Complete \/ Pause \/ Unpause \/ AgentResume \/ Cancel \/ Raise \/ Exhaust \/ Estimate
Spec == Init /\ [][Next]_vars
\* Fair: the hosts go on and try again. People, faults and the budget are not.
LiveSpec == Spec /\ \A h \in Hosts : SF_vars(Step(h)) /\ SF_vars(Start(h))
Symmetry == Permutations(Hosts)
-----------------------------------------------------------------------------
TypeOK == /\ item.st \in {"pending", "claimed", "paused", "blocked", "done"} /\ item.tok \in Toks
          /\ \A k \in Toks : task[k] \in {None, "active", "budget", "person", "completed"} /\ res[k].st \in {None, "active", "pending", "closed"}
\* Only one task of an item is ever active, however many claims were cut or repeated.
OneActiveTask == Cardinality({k \in Toks : task[k] = "active"}) <= 1
\* What a person stopped stays stopped until a person unpauses it: no agent, restart or provider runs it again.
HumanStopHolds == hold => \/ item.st \in {"paused", "done"}
                          \/ \E k \in Toks : task[k] = "person" /\ (item.tok <= k)
\* An item is never claimed with a task that Foker had cancelled.
ClaimedIsAlive == ~deadClaim
\* Only the provider that owns the session changes the run.
OnlyOwnerWrites == ~staleWrite
\* No agent works without a reservation of the budget.
ClaimedHoldsBudget == (item.st = "claimed" /\ task[item.tok] = "active") => res[item.tok].st = "active"
\* A hold whose usage is not known is never freed by a command: it goes on counting against the limits.
UncertainHoldsKept == [][\A k \in Toks : (res[k].st \in {"active", "pending"} /\ res'[k].st \in {None, "closed"})
                           => task[k] = "completed"]_vars
\* A finished item holds no budget.
DoneHoldsNothing == item.st = "done" => res[item.tok].st # "active"
\* An item in the queue is always answered: claimed, blocked by the budget or paused.
QueueAnswers == (item.st = "pending") ~> (item.st # "pending" \/ item.tok = MaxTok)

WitnessCutClaimReused == ~(crashes > 0 /\ \E h \in Hosts : pc[h] = "save" /\ task[tok[h]] = "active" /\ tok[h] = item.tok)
WitnessRetired == ~(\E h \in Hosts : pc[h] = "free")
WitnessPassedOver == ~(\E h \in Hosts : pc[h] = "begin" /\ tok[h] > item.tok)
WitnessTakeoverWaits == ~(\E h \in Hosts : pc[h] = "lock" /\ owner # h /\ takes > 0)
WitnessParked == ~(item.st = "paused" /\ hold /\ task[0] = "person")
WitnessDone == item.st # "done"
=============================================================================
