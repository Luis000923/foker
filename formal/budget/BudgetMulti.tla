---------------------------- MODULE BudgetMulti ----------------------------
(***************************************************************************)
(* Independent model (issue #26), next to Budget.tla: several concurrent   *)
(* reservations of ONE agent, and the adaptive claim gate.                  *)
(* Each operation in Ops is a worker of the same agent; reservations hit    *)
(* the project and the agent scope. As in workflow.ts reserveClaim(), the   *)
(* adaptive plan (adaptive.ts planAdaptive) is computed from a snapshot     *)
(* read WITHOUT the ledger lock (Plan); the ledger then reserves under the  *)
(* lock in two steps (Begin, Commit) like Budget.tla.                       *)
(* Its domains differ from Budget.tla: results are not equivalent.          *)
(* Not modelled: estimates (the optimistic floor), retries, phases other    *)
(* than "QA or not", sessions, compaction, crash (see Budget.tla).          *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Ops,       \* operation ids of the single agent
          QAOps,     \* operations of a protected phase (testing, review)
          Events,    \* usage event ids
          MaxLimit,  \* project and agent limit
          MaxTok,    \* largest request or event
          UseLock,   \* TRUE: ledger writes are serialized
          Mode       \* "strict" (reject what does not fit) or "adaptive" (gate + soft limit)

ASSUME QAOps \subseteq Ops /\ Mode \in {"strict", "adaptive"} /\ UseLock \in BOOLEAN

None   == "none"
OpenSt == {"active", "pending"}
NoRes  == [st |-> "none", tokens |-> 0, consumed |-> 0, unknown |-> FALSE]
NoSnap == [on |-> FALSE, p |-> 0, g |-> 0]
NoPlan == [st |-> "none", n |-> 0, lvl |-> "normal"]
NoEv   == [st |-> "none", tok |-> 0, known |-> TRUE, op |-> None]

VARIABLES projLimit, agentLimit, req, res, ev, lock, snap, plan, breach, act, actor
vars == <<projLimit, agentLimit, req, res, ev, lock, snap, plan, breach, act, actor>>

RECURSIVE Sum(_, _)
Sum(S, f) == IF S = {} THEN 0
             ELSE LET x == CHOOSE y \in S : TRUE IN f[x] + Sum(S \ {x}, f)
Max0(x) == IF x > 0 THEN x ELSE 0
Ceil(a, b) == (a + b - 1) \div b

\* Every event belongs to the single agent; the project also sees it.
Used(evs)   == Sum(Events, [e \in Events |-> IF evs[e].st = "log" THEN evs[e].tok ELSE 0])
HeldOf(r)   == IF r.st \in OpenSt THEN Max0(r.tokens - r.consumed) ELSE 0
Held(rs)    == Sum(Ops, [o \in Ops |-> HeldOf(rs[o])])
Load(evs, rs) == Used(evs) + Held(rs)
Over(evs, rs) == Load(evs, rs) > projLimit \/ Load(evs, rs) > agentLimit
Binding     == IF agentLimit < projLimit THEN agentLimit ELSE projLimit

Linked(evs, o)  == Sum(Events, [e \in Events |-> IF evs[e].st = "log" /\ evs[e].op = o THEN evs[e].tok ELSE 0])
Unknown(evs, o) == \E e \in Events : evs[e].st = "log" /\ evs[e].op = o /\ ~evs[e].known
Relink(r, o, evs) ==
  IF r.st = "none" THEN r
  ELSE [r EXCEPT !.consumed = Linked(evs, o), !.unknown = Unknown(evs, o),
                 !.st = IF r.st = "pending" /\ ~Unknown(evs, o) /\ Linked(evs, o) > 0
                        THEN "reconciled" ELSE r.st]

\* adaptive.ts levelFor with the default thresholds 60/80/90/100 %, on integers.
Level(load, lim) ==
  CASE 100 * load >= 100 * lim -> "paused"
    [] 100 * load >=  90 * lim -> "essential"
    [] 100 * load >=  80 * lim -> "reduce"
    [] 100 * load >=  60 * lim -> "optimize"
    [] OTHER                   -> "normal"
\* RESERVATION_MULTIPLIER (0.9, 0.75, 0.6, 0.5); protected phases keep the full request.
Shrink(n, lvl, qa) ==
  IF qa THEN n
  ELSE CASE lvl = "optimize"  -> Ceil(90 * n, 100)
         [] lvl = "reduce"    -> Ceil(75 * n, 100)
         [] lvl = "essential" -> Ceil(60 * n, 100)
         [] lvl = "paused"    -> Ceil(50 * n, 100)
         [] OTHER             -> n
\* Claim gate: at essential only QA is claimed; paused defers what does not fit the remainder.
Defers(n, lvl, qa, remaining) ==
  /\ ~qa
  /\ \/ lvl = "essential"
     \/ lvl = "paused" /\ n > remaining

Free(o) == (~UseLock \/ lock = None) /\ ~snap[o].on

Init ==
  /\ projLimit = MaxLimit
  /\ agentLimit \in 1..MaxLimit
  /\ req \in [Ops -> 1..MaxTok]
  /\ res = [o \in Ops |-> NoRes]
  /\ ev = [e \in Events |-> NoEv]
  /\ lock = None
  /\ snap = [o \in Ops |-> NoSnap]
  /\ plan = [o \in Ops |-> NoPlan]
  /\ breach = FALSE
  /\ act = "init"
  /\ actor = None

(* reserveClaim(): plan from an unlocked snapshot. Strict mode reserves the full request. *)
Plan(o) ==
  /\ plan[o].st = "none"
  /\ LET load == Load(ev, res)
         lvl  == Level(load, Binding)
         qa   == o \in QAOps
         n    == IF Mode = "adaptive" THEN Shrink(req[o], lvl, qa) ELSE req[o]
     IN plan' = [plan EXCEPT ![o] =
                  [st |-> IF Mode = "adaptive" /\ Defers(n, lvl, qa, Max0(Binding - load))
                          THEN "deferred" ELSE "ready",
                   n |-> n, lvl |-> lvl]]
  /\ act' = "plan" /\ actor' = o
  /\ UNCHANGED <<projLimit, agentLimit, req, res, ev, lock, snap, breach>>

(* A deferred claim is retried later (a new plan), never failed. *)
Retry(o) ==
  /\ plan[o].st = "deferred"
  /\ plan' = [plan EXCEPT ![o] = NoPlan]
  /\ act' = "retry" /\ actor' = o
  /\ UNCHANGED <<projLimit, agentLimit, req, res, ev, lock, snap, breach>>

(* ledger.reserve(), first half: take the lock and read the chain. *)
Begin(o) ==
  /\ plan[o].st = "ready"
  /\ ~snap[o].on
  /\ IF UseLock THEN lock = None /\ lock' = o ELSE UNCHANGED lock
  /\ snap' = [snap EXCEPT ![o] = [on |-> TRUE, p |-> Load(ev, res), g |-> plan[o].n]]
  /\ act' = "begin" /\ actor' = o
  /\ UNCHANGED <<projLimit, agentLimit, req, res, ev, plan, breach>>

(* Second half. The same operation id with the same terms returns the existing reservation;
   strict grants only what fits both scopes; adaptive holds anyway and records the excess. *)
Commit(o) ==
  /\ snap[o].on
  /\ LET n   == snap[o].g
         fit == snap[o].p + n <= projLimit /\ snap[o].p + n <= agentLimit
         again == res[o].st # "none"
         ok  == ~again /\ (fit \/ Mode = "adaptive")
         rs  == IF ok THEN [res EXCEPT ![o] = Relink([NoRes EXCEPT !.st = "active", !.tokens = n], o, ev)]
                ELSE res
     IN /\ res' = rs
        /\ act' = CASE again -> "again" [] ok -> "reserve" [] OTHER -> "reject"
  /\ snap' = [snap EXCEPT ![o] = NoSnap]
  /\ IF UseLock THEN lock' = None ELSE UNCHANGED lock
  /\ actor' = o
  /\ UNCHANGED <<projLimit, agentLimit, req, ev, plan, breach>>

(* record(): idempotent by event id; usage is never refused. *)
Record(o, e, n, known) ==
  /\ Free(o)
  /\ IF ev[e].st # "none"
     THEN UNCHANGED <<ev, res, breach>>
     ELSE LET evs == [ev EXCEPT ![e] = [st |-> "log", tok |-> n, known |-> known, op |-> o]]
          IN /\ ev' = evs
             /\ res' = [res EXCEPT ![o] = Relink(res[o], o, evs)]
             /\ breach' = (breach \/ Over(evs, res'))
  /\ act' = "record" /\ actor' = o
  /\ UNCHANGED <<projLimit, agentLimit, req, lock, snap, plan>>

Settle(o, reported) ==
  /\ Free(o)
  /\ res[o].st \in OpenSt
  /\ res' = [res EXCEPT ![o].st = IF reported /\ ~res[o].unknown /\ res[o].consumed > 0
                                  THEN "reconciled" ELSE "pending"]
  /\ act' = "settle" /\ actor' = o
  /\ UNCHANGED <<projLimit, agentLimit, req, ev, lock, snap, plan, breach>>

Next ==
  \/ \E o \in Ops : Plan(o) \/ Retry(o) \/ Begin(o) \/ Commit(o)
  \/ \E o \in Ops, r \in BOOLEAN : Settle(o, r)
  \/ \E o \in Ops, e \in Events, n \in 1..MaxTok, k \in BOOLEAN : Record(o, e, n, k)

Spec == Init /\ [][Next]_vars

View == <<projLimit, agentLimit, req, res, ev, lock, snap, plan, breach>>

-----------------------------------------------------------------------------
TypeOK ==
  /\ \A o \in Ops : res[o].st \in {"none", "active", "pending", "reconciled"}
  /\ \A o \in Ops : plan[o].st \in {"none", "deferred", "ready"}

\* Several holds of one agent never exceed the agent or project limit (strict). Only real usage
\* can overrun a limit: breach records that and is never set by a reservation.
NoOverbook == (Mode = "strict" /\ ~breach) => ~Over(ev, res)

\* Every strict grant fits both scopes at the moment it is written.
GrantFits == [][(act' = "reserve" /\ Mode = "strict") => Load(ev', res') <= Binding]_vars

\* Each reservation's consumption is exactly its own events, never another operation's.
NoDoubleConsume ==
  \A o \in Ops : res[o].st # "none" => res[o].consumed = Linked(ev, o)

\* Total consumption of the agent's reservations is never more than the agent's usage.
SharedUsageNotDuplicated ==
  Sum(Ops, [o \in Ops |-> res[o].consumed]) <= Used(ev)

\* Unknown usage is never turned into zero: the flag stays (as in Budget.tla). Usage that arrives
\* after a reconciliation keeps the reservation reconciled but flagged; ReconcileNeedsKnownUsage
\* forbids reconciling while unknown usage is linked.
UnknownStaysUnknown ==
  \A o \in Ops : (res[o].st # "none" /\ Unknown(ev, o)) => res[o].unknown

\* Protected phases are never deferred nor shrunk by the adaptive plan.
QANeverDeferred == \A o \in QAOps : plan[o].st # "deferred"
QANeverShrunk   == \A o \in QAOps : plan[o].st = "ready" => plan[o].n = req[o]

\* Adaptive never reserves more than requested, and strict never changes the request.
AdaptiveNeverGrows == \A o \in Ops : plan[o].st = "ready" => plan[o].n <= req[o] /\ plan[o].n >= 1
StrictUnchanged    == Mode = "strict" => \A o \in Ops : plan[o].st # "deferred" /\
                                          (plan[o].st = "ready" => plan[o].n = req[o])

\* A repeated reserve with the same id changes nothing (idempotent).
ReserveIdempotent == [][act' = "again" => res' = res]_vars

\* Settling one operation never touches the agent's other reservations.
SettleIsolated ==
  [][act' = "settle" => \A o \in Ops : o # actor' => res'[o] = res[o]]_vars

\* A reservation only becomes reconciled with complete, non-zero linked usage.
ReconcileNeedsKnownUsage ==
  [][\A o \in Ops : (res'[o].st = "reconciled" /\ res[o].st # "reconciled")
                    => (~Unknown(ev', o) /\ Linked(ev', o) > 0)]_vars

\* Limits are never changed by the agent here.
LimitsFixed == [][projLimit' = projLimit /\ agentLimit' = agentLimit]_vars
=============================================================================
