--------------------------- MODULE BudgetFeasible ---------------------------
(***************************************************************************)
(* Adaptive claim policy of one Autofoker run (issue #26), bounded model.   *)
(*                                                                         *)
(* A run has work items 1..N (the last QACount items are testing/review     *)
(* items) with a conservative cost estimate each and dependencies among    *)
(* the non-QA items. Claims reserve the conservative estimate; completion   *)
(* records the actual usage (at most the estimate here, see Limitations)    *)
(* once, releases the hold and keeps the evidence.                          *)
(*                                                                         *)
(* Policy "feasible" (the implementation): the utilization threshold is     *)
(* only an evaluation signal. Below it, a non-QA claim is deferred only     *)
(* when the item alone does not fit the budget left after usage, active     *)
(* holds and the reserve for pending QA items. At or above it, the          *)
(* cumulative conservative need of the remaining non-QA work, walked in     *)
(* priority order up to and including the item, must fit that budget.       *)
(* QA items are never deferred: they draw from the reserve, and wait for a  *)
(* human budget increase when even that does not fit (never raised here).  *)
(* A deferred item is claimed again as soon as it becomes feasible.         *)
(*                                                                         *)
(* Policy "threshold" (negative control: the previous behaviour) defers     *)
(* every non-QA claim once usage plus holds reach ThresholdPct % of the     *)
(* limit, even when everything left fits. Policy "noreserve" (negative     *)
(* control) ignores the QA reserve and must break QAReserveKept.            *)
(*                                                                         *)
(* This is bounded model checking of a design, not a proof of the          *)
(* TypeScript code.                                                         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS N, QACount, MaxCost, Limits, ThresholdPct, Policy

ASSUME N \in Nat /\ QACount \in 0..N /\ MaxCost \in Nat \ {0}
ASSUME Limits \subseteq Nat /\ ThresholdPct \in 1..100
ASSUME Policy \in {"feasible", "threshold", "noreserve"}

Items == 1..N
QA    == {i \in Items : i > N - QACount}
Work  == Items \ QA

VARIABLES limit,  \* the run's budget (fixed: never raised without a human)
          cons,   \* conservative estimate per item
          dep,    \* dependencies: <<i, j>> means i needs j done first (non-QA only)
          st,     \* "pending" | "claimed" | "deferred" | "done"
          held,   \* tokens held by the active claim of each item
          act,    \* actual usage recorded for each done item (0 before)
          used,   \* ledger usage
          log     \* ids of recorded completion events (idempotence + evidence)

vars == <<limit, cons, dep, st, held, act, used, log>>

RECURSIVE SumOf(_, _)
SumOf(f, S) == IF S = {} THEN 0 ELSE LET x == CHOOSE y \in S : TRUE IN f[x] + SumOf(f, S \ {x})

Held        == SumOf(held, Items)
Open(i)     == st[i] \in {"pending", "deferred"}
Ready(i)    == Open(i) /\ \A j \in Items : <<i, j>> \in dep => st[j] = "done"
QAReserve   == SumOf(cons, {q \in QA : Open(q)})
Headroom    == limit - used - Held           \* may be negative only if the model is wrong
Dependents(i) == Cardinality({k \in Work : <<k, i>> \in dep /\ Open(k)})

\* Priority walk of the remaining non-QA work: items that unblock more go first, then lower id.
Before(j, i) == \/ Dependents(j) > Dependents(i)
                \/ Dependents(j) = Dependents(i) /\ j < i
NeedUntil(i) == cons[i] + SumOf(cons, {j \in Work : Open(j) /\ j # i /\ Before(j, i)})

OverThreshold == 100 * (used + Held) >= ThresholdPct * limit

Reserve == IF Policy = "noreserve" THEN 0 ELSE QAReserve

Feasible(i) ==
  IF i \in QA THEN cons[i] <= Headroom
  ELSE IF OverThreshold THEN NeedUntil(i) <= Headroom - Reserve
  ELSE cons[i] <= Headroom - Reserve


DeferNow(i) ==
  /\ i \in Work
  /\ IF Policy = "threshold" THEN (OverThreshold \/ ~Feasible(i)) ELSE ~Feasible(i)

Init ==
  /\ limit \in Limits
  /\ cons \in [Items -> 1..MaxCost]
  /\ dep \in SUBSET {p \in Work \X Work : p[1] > p[2]}
  /\ st = [i \in Items |-> "pending"]
  /\ held = [i \in Items |-> 0]
  /\ act = [i \in Items |-> 0]
  /\ used = 0
  /\ log = {}

Claim(i) ==
  /\ Ready(i)
  /\ ~DeferNow(i)
  /\ Feasible(i)
  /\ st' = [st EXCEPT ![i] = "claimed"]
  /\ held' = [held EXCEPT ![i] = cons[i]]
  /\ UNCHANGED <<limit, cons, dep, act, used, log>>

Defer(i) ==
  /\ Ready(i)
  /\ st[i] = "pending"
  /\ DeferNow(i)
  /\ st' = [st EXCEPT ![i] = "deferred"]
  /\ UNCHANGED <<limit, cons, dep, held, act, used, log>>

\* Completion records the actual usage exactly once and releases the hold.
Complete(i, a) ==
  /\ st[i] = "claimed"
  /\ i \notin log
  /\ st' = [st EXCEPT ![i] = "done"]
  /\ act' = [act EXCEPT ![i] = a]
  /\ used' = used + a
  /\ held' = [held EXCEPT ![i] = 0]
  /\ log' = log \cup {i}
  /\ UNCHANGED <<limit, cons, dep>>

\* A replayed completion event (same id) changes nothing.
Replay(i) ==
  /\ i \in log
  /\ UNCHANGED vars

Next ==
  \/ \E i \in Items : Claim(i) \/ Defer(i) \/ Replay(i)
  \/ \E i \in Items, a \in 1..MaxCost : a <= cons[i] /\ Complete(i, a)

Fair == \A i \in Items : WF_vars(Claim(i)) /\ WF_vars(\E a \in 1..cons[i] : Complete(i, a))

Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ Fair

TotalCons == SumOf(cons, Items)
FitsAll   == TotalCons <= limit

-----------------------------------------------------------------------------
TypeOK ==
  /\ st \in [Items -> {"pending", "claimed", "deferred", "done"}]
  /\ held \in [Items -> 0..MaxCost] /\ act \in [Items -> 0..MaxCost]
  /\ used \in Nat /\ log \subseteq Items

\* Never more reserved and used than the budget.
NoOverReserve == used + Held <= limit

\* Usage is the sum of what each done item recorded, once.
Conservation == used = SumOf(act, {i \in Items : st[i] = "done"})

\* Exactly one recorded event, with its evidence, per done item; holds only on active claims.
Idempotent == /\ log = {i \in Items : st[i] = "done"}
              /\ \A i \in Items : (held[i] > 0) <=> (st[i] = "claimed")
              /\ \A i \in Items : (act[i] > 0) <=> (i \in log)

\* Testing and review are never deferred.
QANeverDeferred == \A q \in QA : st[q] # "deferred"

\* A non-QA claim never eats into the reserve of the pending QA items.
QAReserveKept ==
  [][\A i \in Work : st[i] # "claimed" /\ st'[i] = "claimed" => Headroom' >= QAReserve']_vars

\* The bug fixed here: when everything fits, nothing is deferred (threshold or not).
NoPrematureDefer == FitsAll => \A i \in Items : st[i] # "deferred"

\* A deferred item only leaves that state by being claimed, and only when feasible.
ResumeCoherent ==
  [][\A i \in Items : st[i] = "deferred" /\ st'[i] # "deferred" => st'[i] = "claimed" /\ Feasible(i)]_vars

\* Evidence is never lost and the budget never changes.
EvidenceKept == [][log \subseteq log' /\ \A i \in log : act'[i] = act[i]]_vars
LimitFixed   == [][limit' = limit /\ cons' = cons /\ dep' = dep]_vars

\* Progress under explicit conditions (weak fairness):
\* if the whole conservative plan fits the budget, every item finishes;
AllDoneWhenFits == FitsAll ~> (\A i \in Items : st[i] = "done")
\* in any case the run settles: no claim stays active forever.
Settles == <>[](\A i \in Items : st[i] # "claimed")
=============================================================================
