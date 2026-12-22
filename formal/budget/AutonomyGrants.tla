--------------------------- MODULE AutonomyGrants ---------------------------
(***************************************************************************)
(* Planned-work preauthorizations, budget re-queue and session ownership.  *)
(*                                                                         *)
(* A bounded companion of Autonomy.tla for the parts that change with the  *)
(* item binding of grants and the re-queue after a budget raise:           *)
(*                                                                         *)
(*  - a person preauthorizes one planned item; the grant is single use and *)
(*    approves only the task begun for that item (grants.ts grantAppliesTo)*)
(*  - claims are idempotent by client token (TaskStore.begin) and reserve  *)
(*    budget once; a claim the budget refuses blocks the item with a hold  *)
(*    that records the ledger history length (workflow.ts reserveClaim)    *)
(*  - reconcile re-queues a budget-held item only after a later human      *)
(*    raise, with budget, dependencies, trust and the same run checked     *)
(*    again; it never touches paused, cancelled, done or otherwise blocked *)
(*    items (workflow.ts budgetRequeueCheck)                               *)
(*  - a session id is accepted only from the host that opened the lease    *)
(*    (checkpoint.ts hostConflict); another host opens its own session     *)
(*                                                                         *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Items,        \* planned items (each with its own description and scope)
  Deps,         \* set of <<item, dependency>> pairs
  NeedsGrant,   \* items whose task needs approval
  Sessions,
  Hosts,
  MaxAttempts,  \* re-queues per item (bounds the client tokens)
  InitLimit,
  MaxLimit,
  Cost,         \* budget one claim reserves
  MaxRuns,
  Variant       \* "none" or a negative control

ASSUME Cost > 0 /\ InitLimit <= MaxLimit

\* Dependency sets for the configurations (TLC configuration files cannot spell tuples).
NoDeps == {}
ChainDeps == {<<"i2", "i1">>}

Tokens == Items \X (0..MaxAttempts)
States == {"pending", "running", "awaiting", "blocked_budget", "blocked_other", "paused", "cancelled", "done"}
NoTask == <<"none", 0>>
NoHold == [on |-> FALSE, hist |-> 0, run |-> 0]

VARIABLES
  istate,    \* item status
  attempt,   \* re-queues so far (part of the claim token)
  hold,      \* budget hold: [on, hist |-> ledger history length at refusal, run |-> run]
  task,      \* client token -> "none" | "running" | "awaiting" | "done" | "cancelled"
  taskItem,  \* client token -> item the task was begun for (recorded item_id)
  reservedBy,\* set of tokens holding a budget reservation
  extra,     \* reservations made again for a token that already had a task (must stay 0)
  grant,     \* item -> "none" | "open" | "used"   (one planned-item grant per item)
  consumer,  \* item -> token that consumed its grant, or NoTask
  limit,     \* current budget limit
  history,   \* human raises recorded in the ledger
  trusted,
  run,       \* current run (a hold from another run is never re-queued)
  lease,     \* <<session, host>> owning the run
  live,      \* the lease is live (renewed within SESSION_TTL_MS)
  writer,    \* <<session, host>> of the last accepted write
  act        \* name of the last action (for the action properties)

vars == <<istate, attempt, hold, task, taskItem, reservedBy, extra, grant, consumer, limit, history, trusted, run,
          lease, live, writer, act>>

Reserved == Cost * (Cardinality(reservedBy) + extra)
DepsDone(i) == \A d \in Items : <<i, d>> \in Deps => istate[d] = "done"
Tok(i) == <<i, attempt[i]>>

\* A write is accepted only from the session and host that own the lease. Expiry does not change the owner: as in
\* the code (withSessionWriter), the owner's next write renews its heartbeat, and only another session's
\* OpenSession after expiry moves the lease. What expiry gates is the budget re-queue (`live` in RequeueNeedsValidRaise).
Accept(s, h) == lease[1] = s /\ (Variant = "anyhost" \/ lease[2] = h)

Write(s, h) == writer' = <<s, h>>

Init ==
  /\ istate = [i \in Items |-> "pending"]
  /\ attempt = [i \in Items |-> 0]
  /\ hold = [i \in Items |-> NoHold]
  /\ task = [k \in Tokens |-> "none"]
  /\ taskItem = [k \in Tokens |-> k[1]]
  /\ reservedBy = {}
  /\ extra = 0
  /\ grant = [i \in Items |-> "none"]
  /\ consumer = [i \in Items |-> NoTask]
  /\ limit = InitLimit
  /\ history = 0
  /\ trusted = FALSE
  /\ run = 1
  /\ lease = <<CHOOSE s \in Sessions : TRUE, CHOOSE h \in Hosts : TRUE>>
  /\ live = TRUE
  /\ writer = <<"none", "none">>
  /\ act = "init"

-----------------------------------------------------------------------------
(* Agent actions (through a session) *)

\* Claim: begin the item's task with its token. A second claim with the same token returns the same task and
\* reserves nothing (idempotent); the "dup" control begins another task for it and reserves again.
Claim(i, s, h) ==
  /\ Accept(s, h)
  /\ istate[i] = "pending" /\ DepsDone(i)
  /\ LET k == Tok(i) IN
     IF task[k] # "none" /\ Variant # "dup"
     THEN UNCHANGED <<istate, hold, task, reservedBy, extra>>
     ELSE IF Reserved + Cost <= limit
          THEN /\ task' = [task EXCEPT ![k] = "running"]
               /\ reservedBy' = reservedBy \cup {k}
               /\ extra' = IF task[k] # "none" THEN extra + 1 ELSE extra
               /\ istate' = [istate EXCEPT ![i] = "running"]
               /\ hold' = [hold EXCEPT ![i] = NoHold]
          ELSE /\ task' = [task EXCEPT ![k] = "cancelled"]
               /\ istate' = [istate EXCEPT ![i] = "blocked_budget"]
               /\ hold' = [hold EXCEPT ![i] = [on |-> TRUE, hist |-> history, run |-> run]]
               /\ UNCHANGED <<reservedBy, extra>>
  /\ Write(s, h)
  /\ act' = "Claim"
  /\ UNCHANGED <<attempt, taskItem, grant, consumer, limit, history, trusted, run, lease, live>>

Submit(i, s, h) ==
  /\ Accept(s, h)
  /\ task[Tok(i)] = "running"
  /\ IF i \in NeedsGrant
     THEN /\ task' = [task EXCEPT ![Tok(i)] = "awaiting"]
          /\ istate' = [istate EXCEPT ![i] = "awaiting"]
     ELSE /\ task' = [task EXCEPT ![Tok(i)] = "done"]
          /\ istate' = [istate EXCEPT ![i] = "done"]
  /\ Write(s, h)
  /\ act' = "Submit"
  /\ UNCHANGED <<attempt, hold, taskItem, reservedBy, extra, grant, consumer, limit, history, trusted, run, lease, live>>

\* The engine consumes a planned-item grant for an awaiting task: only the task begun for that item (same
\* description and scope, i.e. the same item binding). The "anyitem" control drops the binding.
Consume(g, k) ==
  /\ grant[g] = "open"
  /\ task[k] = "awaiting"
  /\ (Variant = "anyitem" \/ taskItem[k] = g)
  /\ grant' = [grant EXCEPT ![g] = "used"]
  /\ consumer' = [consumer EXCEPT ![g] = k]
  /\ task' = [task EXCEPT ![k] = "done"]
  /\ istate' = [istate EXCEPT ![taskItem[k]] = "done"]
  /\ act' = "Consume"
  /\ UNCHANGED <<attempt, hold, taskItem, reservedBy, extra, limit, history, trusted, run, lease, live, writer>>

\* reconcile: re-queue a budget-held item after a valid human raise, with every condition checked again.
RequeueOk(i) ==
  /\ istate[i] = "blocked_budget"
  /\ hold[i].on
  /\ attempt[i] < MaxAttempts
  /\ (Variant = "noraise" \/ history > hold[i].hist)
  /\ (Variant = "nochecks" \/ (DepsDone(i) /\ trusted /\ hold[i].run = run))
  /\ (Variant = "nobudget" \/ Reserved + Cost <= limit)
  /\ (Variant = "nolease" \/ live)

Requeue(i) ==
  /\ Variant # "norequeue"
  /\ \/ RequeueOk(i)
     \/ /\ Variant = "anystate"
        /\ istate[i] \in {"paused", "cancelled", "blocked_other"}
        /\ attempt[i] < MaxAttempts
  /\ istate' = [istate EXCEPT ![i] = "pending"]
  /\ attempt' = [attempt EXCEPT ![i] = @ + 1]
  /\ hold' = [hold EXCEPT ![i] = NoHold]
  /\ act' = "Requeue"
  /\ UNCHANGED <<task, taskItem, reservedBy, extra, grant, consumer, limit, history, trusted, run, lease, live, writer>>

-----------------------------------------------------------------------------
(* Human actions *)

HumanGrant(i) ==
  /\ grant[i] = "none"
  /\ grant' = [grant EXCEPT ![i] = "open"]
  /\ act' = "HumanGrant"
  /\ UNCHANGED <<istate, attempt, hold, task, taskItem, reservedBy, extra, consumer, limit, history, trusted, run, lease, live,
                 writer>>

HumanApprove(k) ==
  /\ task[k] = "awaiting"
  /\ task' = [task EXCEPT ![k] = "done"]
  /\ istate' = [istate EXCEPT ![taskItem[k]] = "done"]
  /\ act' = "HumanApprove"
  /\ UNCHANGED <<attempt, hold, taskItem, reservedBy, extra, grant, consumer, limit, history, trusted, run, lease, live, writer>>

HumanRaise ==
  /\ limit < MaxLimit
  /\ limit' = limit + 1
  /\ history' = history + 1
  /\ act' = "HumanRaise"
  /\ UNCHANGED <<istate, attempt, hold, task, taskItem, reservedBy, extra, grant, consumer, trusted, run, lease, live, writer>>

HumanTrust ==
  /\ ~trusted
  /\ trusted' = TRUE
  /\ act' = "HumanTrust"
  /\ UNCHANGED <<istate, attempt, hold, task, taskItem, reservedBy, extra, grant, consumer, limit, history, run, lease, live,
                 writer>>

HumanPause(i) ==
  /\ istate[i] \in {"pending", "blocked_budget"}
  /\ istate' = [istate EXCEPT ![i] = "paused"]
  /\ act' = "HumanPause"
  /\ UNCHANGED <<attempt, hold, task, taskItem, reservedBy, extra, grant, consumer, limit, history, trusted, run, lease, live,
                 writer>>

HumanUnpause(i) ==
  /\ istate[i] = "paused"
  /\ istate' = [istate EXCEPT ![i] = "pending"]
  /\ act' = "HumanUnpause"
  /\ UNCHANGED <<attempt, hold, task, taskItem, reservedBy, extra, grant, consumer, limit, history, trusted, run, lease, live,
                 writer>>

HumanCancel(i) ==
  /\ istate[i] \notin {"done", "cancelled"}
  /\ istate' = [istate EXCEPT ![i] = "cancelled"]
  /\ task' = [k \in Tokens |-> IF k[1] = i /\ task[k] \in {"running", "awaiting"} THEN "cancelled" ELSE task[k]]
  \* A person releases the reservations of the cancelled work (BudgetLedger.release, human).
  /\ reservedBy' = {k \in reservedBy : k[1] # i \/ task[k] = "done"}
  /\ act' = "HumanCancel"
  /\ UNCHANGED <<attempt, hold, taskItem, extra, grant, consumer, limit, history, trusted, run, lease, live, writer>>

\* Another reason blocks a budget-held item (e.g. a person's review); only a person clears it.
OtherBlock(i) ==
  /\ istate[i] = "blocked_budget"
  /\ istate' = [istate EXCEPT ![i] = "blocked_other"]
  /\ act' = "OtherBlock"
  /\ UNCHANGED <<attempt, hold, task, taskItem, reservedBy, extra, grant, consumer, limit, history, trusted, run, lease, live,
                 writer>>

\* A new run (a new plan or reset): holds of the previous run are not re-queued.
NewRun ==
  /\ run < MaxRuns
  /\ run' = run + 1
  /\ act' = "NewRun"
  /\ UNCHANGED <<istate, attempt, hold, task, taskItem, reservedBy, extra, grant, consumer, limit, history, trusted, lease, live,
                 writer>>

\* The lease is not renewed within SESSION_TTL_MS: the run has no live session until one is opened again.
LeaseExpire ==
  /\ live
  /\ live' = FALSE
  /\ act' = "LeaseExpire"
  /\ UNCHANGED <<istate, attempt, hold, task, taskItem, reservedBy, extra, grant, consumer, limit, history, trusted, run,
                 lease, writer>>

\* Another agent opens its own session (a takeover is a new lease, never a shared id), or the owner opens its
\* expired one again.
OpenSession(s, h) ==
  /\ lease # <<s, h>> \/ ~live
  /\ lease' = <<s, h>>
  /\ live' = TRUE
  /\ act' = "OpenSession"
  /\ UNCHANGED <<istate, attempt, hold, task, taskItem, reservedBy, extra, grant, consumer, limit, history, trusted, run,
                 writer>>

Next ==
  \/ \E i \in Items, s \in Sessions, h \in Hosts : Claim(i, s, h) \/ Submit(i, s, h)
  \/ \E g \in Items, k \in Tokens : Consume(g, k)
  \/ \E i \in Items : Requeue(i) \/ HumanGrant(i) \/ HumanPause(i) \/ HumanUnpause(i) \/ HumanCancel(i) \/ OtherBlock(i)
  \/ \E k \in Tokens : HumanApprove(k)
  \/ HumanRaise \/ HumanTrust \/ NewRun \/ LeaseExpire
  \/ \E s \in Sessions, h \in Hosts : OpenSession(s, h)

Spec == Init /\ [][Next]_vars

\* Liveness: only the agent and the engine act after the person's raise (no pause, cancel, new run or other
\* block), and reconcile keeps running.
AgentNext ==
  \/ \E i \in Items : Claim(i, lease[1], lease[2]) \/ Submit(i, lease[1], lease[2]) \/ Requeue(i)
  \/ HumanRaise \/ HumanTrust
LiveSpec == Init /\ [][AgentNext]_vars /\ \A i \in Items : WF_vars(Requeue(i))

-----------------------------------------------------------------------------
(* Properties *)

TypeOK ==
  /\ istate \in [Items -> States]
  /\ task \in [Tokens -> {"none", "running", "awaiting", "done", "cancelled"}]
  /\ grant \in [Items -> {"none", "open", "used"}]
  /\ reservedBy \subseteq Tokens
  /\ live \in BOOLEAN

\* 1. A planned-item grant is consumed only by the task begun for that item.
GrantItemMatch == \A g \in Items : grant[g] = "used" => taskItem[consumer[g]] = g

\* 2. ...and never by another task, even one that would match the same paths: the consumer is unique and a
\*    task for another item never completes under it.
NoForeignConsumption ==
  \A g \in Items : consumer[g] # NoTask => (consumer[g][1] = g /\ grant[g] = "used")

\* 3. A budget hold returns to pending only after a later human raise, with budget, dependencies, trust, the
\*    same run and a live session.
RequeueNeedsValidRaise ==
  [][\A i \in Items :
       (istate[i] = "blocked_budget" /\ istate'[i] = "pending") =>
         /\ hold[i].on
         /\ history > hold[i].hist
         /\ Reserved + Cost <= limit
         /\ DepsDone(i) /\ trusted /\ hold[i].run = run
         /\ live]_vars

\* 4. Cancelled and done items never come back; a paused or otherwise blocked item leaves that state only by a
\*    person.
NoReactivation ==
  [][\A i \in Items :
       /\ istate[i] \in {"cancelled", "done"} => istate'[i] = istate[i]
       /\ (istate[i] = "paused" /\ istate'[i] # "paused") => act' \in {"HumanUnpause", "HumanCancel"}
       /\ (istate[i] = "blocked_other" /\ istate'[i] # "blocked_other") => act' = "HumanCancel"]_vars

\* 5. Every accepted write comes from the session and the host that own the lease.
SessionHostExclusive ==
  [][act' \in {"Claim", "Submit"} => writer' = lease]_vars

\* 6. Idempotence and conservation: one reservation per claim token, never more reserved than the limit, and the
\*    limit only grows by human raises.
BudgetConserved ==
  /\ extra = 0
  /\ Reserved <= limit
  /\ limit = InitLimit + history
  /\ \A k \in reservedBy : task[k] # "none"

\* 7. After a valid raise, the held item is re-queued (agents and engine only, reconcile fair).
ValidRaise(i) == RequeueOk(i)
RequeueEventually == \A i \in Items : ValidRaise(i) ~> istate[i] # "blocked_budget"
=============================================================================
