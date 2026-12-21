---------------------------- MODULE BudgetImport ----------------------------
(***************************************************************************)
(* Independent model (issue #26), next to Budget.tla: export and import of *)
(* usage between ledgers (ledger.ts exportBundle / importBundle), with      *)
(* compaction, and conservation of token and money totals. The log is a    *)
(* multiset (count per event id) so that a second copy                     *)
(* of an event would be visible. Costs are integers (money.ts uses bigint   *)
(* micro-units); an unknown cost is counted apart, never as zero.           *)
(* Its domains differ from Budget.tla: results are not equivalent.          *)
(* Not modelled: reservations (Budget.tla), cost limits, schema validation  *)
(* and sha checks (tested in TypeScript), torn writes.                      *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Ledgers,   \* project copies that exchange bundles
          Events,    \* usage event ids
          MaxTok,    \* largest token count of an event
          MaxCost,   \* largest known cost of an event
          MaxLimit,  \* largest token limit
          CheckCompacted \* TRUE as in ledger.ts: an id this ledger compacted is skipped on import

\* Integer sentinel for an unknown cost (never added to money totals).
Unknown == MaxCost + 1
Sources == {"provider", "estimated"}

\* attr: what each event id carries (the same id is the same event everywhere: sha-checked).
VARIABLES attr, log, comp, fold, limit, act, actor
vars == <<attr, log, comp, fold, limit, act, actor>>

RECURSIVE Sum(_, _)
Sum(S, f) == IF S = {} THEN 0
             ELSE LET x == CHOOSE y \in S : TRUE IN f[x] + Sum(S \ {x}, f)

NoFold == [tok |-> 0, cost |-> 0, unknown_cost |-> 0]

Live(l)     == {e \in Events : log[l][e] > 0}
Recorded(l) == {e \in Events : log[l][e] > 0 \/ comp[l][e] > 0}
KnownCost(e) == attr[e].cost # Unknown

\* Totals as the ledger computes them: live events plus folded tallies.
TokTotal(l)  == Sum(Events, [e \in Events |-> log[l][e] * attr[e].tok]) + fold[l].tok
CostTotal(l) == Sum(Events, [e \in Events |-> IF KnownCost(e) THEN log[l][e] * attr[e].cost ELSE 0])
                + fold[l].cost
UnknownCostEvents(l) == Sum(Events, [e \in Events |-> IF KnownCost(e) THEN 0 ELSE log[l][e]])
                        + fold[l].unknown_cost
\* Ground truth: every recorded event exactly once.
TruthTok(l)  == Sum(Recorded(l), [e \in Events |-> attr[e].tok])
TruthCost(l) == Sum(Recorded(l), [e \in Events |-> IF KnownCost(e) THEN attr[e].cost ELSE 0])
TruthUnknown(l) == Sum(Recorded(l), [e \in Events |-> IF KnownCost(e) THEN 0 ELSE 1])

\* report.ts cost split: live provider-reported, live estimated, and what compaction folded.
Reported(l)  == Sum(Events, [e \in Events |->
                  IF KnownCost(e) /\ attr[e].src = "provider" THEN log[l][e] * attr[e].cost ELSE 0])
Estimated(l) == Sum(Events, [e \in Events |->
                  IF KnownCost(e) /\ attr[e].src = "estimated" THEN log[l][e] * attr[e].cost ELSE 0])
CompactedUnsplit(l) == CostTotal(l) - Reported(l) - Estimated(l)

\* importBundle(src -> dst) as a function of the two states (used by Import and ImportIdempotent).
Importable(s, d) == \A e \in Events : comp[s][e] > 0 => comp[d][e] > 0
ImportLog(s, d, lg) == [e \in Events |->
                         IF log[s][e] > 0 /\ lg[e] = 0 /\ (~CheckCompacted \/ comp[d][e] = 0) THEN lg[e] + 1 ELSE lg[e]]
ImportLimit(s, d, lim) == IF limit[s] < lim THEN limit[s] ELSE lim

Init ==
  /\ attr \in [Events -> [tok : 1..MaxTok, cost : 0..(MaxCost + 1), src : Sources]]
  /\ log = [l \in Ledgers |-> [e \in Events |-> 0]]
  /\ comp = [l \in Ledgers |-> [e \in Events |-> 0]]
  /\ fold = [l \in Ledgers |-> NoFold]
  /\ limit = [l \in Ledgers |-> MaxLimit]
  /\ act = "init" /\ actor = "none"

(* record(): idempotent by event id, including ids already compacted. *)
Record(l, e) ==
  /\ log' = IF log[l][e] = 0 /\ comp[l][e] = 0 THEN [log EXCEPT ![l][e] = 1] ELSE log
  /\ act' = "record" /\ actor' = l
  /\ UNCHANGED <<attr, comp, fold, limit>>

(* compact(): fold a live event into totals and remember its id. *)
Compact(l, e) ==
  /\ log[l][e] > 0
  /\ log' = [log EXCEPT ![l][e] = 0]
  /\ comp' = [comp EXCEPT ![l][e] = comp[l][e] + 1]
  /\ fold' = [fold EXCEPT ![l] = [tok |-> fold[l].tok + attr[e].tok,
                                  cost |-> fold[l].cost + (IF KnownCost(e) THEN attr[e].cost ELSE 0),
                                  unknown_cost |-> fold[l].unknown_cost + (IF KnownCost(e) THEN 0 ELSE 1)]]
  /\ act' = "compact" /\ actor' = l
  /\ UNCHANGED <<attr, limit>>

(* importBundle(): refused when the bundle holds events compacted elsewhere; adds unknown ids only;
   a limit can only narrow. *)
Import(s, d) ==
  /\ s # d
  /\ IF Importable(s, d)
     THEN /\ log' = [log EXCEPT ![d] = ImportLog(s, d, log[d])]
          /\ limit' = [limit EXCEPT ![d] = ImportLimit(s, d, limit[d])]
          /\ act' = "import"
     ELSE /\ UNCHANGED <<log, limit>>
          /\ act' = "import-refused"
  /\ actor' = d
  /\ UNCHANGED <<attr, comp, fold>>

(* configure(): only a person changes a limit freely. *)
HumanSetLimit(l, n) ==
  /\ limit' = [limit EXCEPT ![l] = n]
  /\ act' = "human" /\ actor' = l
  /\ UNCHANGED <<attr, log, comp, fold>>

Next ==
  \/ \E l \in Ledgers, e \in Events : Record(l, e) \/ Compact(l, e)
  \/ \E s, d \in Ledgers : Import(s, d)
  \/ \E l \in Ledgers, n \in 1..MaxLimit : HumanSetLimit(l, n)

Spec == Init /\ [][Next]_vars
View == <<attr, log, comp, fold, limit>>
Symmetry == Permutations(Ledgers) \cup Permutations(Events)

-----------------------------------------------------------------------------
\* No event is ever counted twice in a ledger, live or compacted, after any import.
NoDoubleCount ==
  \A l \in Ledgers, e \in Events : log[l][e] + comp[l][e] <= 1

\* Tokens and money are conserved by compaction and import: totals equal the recorded events.
TokensConserved  == \A l \in Ledgers : TokTotal(l) = TruthTok(l)
MoneyConserved   == \A l \in Ledgers : CostTotal(l) = TruthCost(l)
\* Unknown cost is counted as unknown, never folded into zero.
UnknownCostKept  == \A l \in Ledgers : UnknownCostEvents(l) = TruthUnknown(l)
\* The report cost split (provider-reported / estimated / compacted unsplit) is not a property here:
\* with these definitions it would hold by construction. Its categorization is tested in TypeScript
\* (budget-report tests); MoneyConserved checks the total against the recorded events.

\* Importing the same bundle twice changes nothing more than importing it once.
ImportIdempotent ==
  \A s, d \in Ledgers :
    (s # d /\ Importable(s, d)) =>
      LET once == ImportLog(s, d, log[d]) IN ImportLog(s, d, once) = once

\* An import never raises a limit; only a person does.
ImportNeverRaises == [][act' = "import" => \A l \in Ledgers : limit'[l] <= limit[l]]_vars
NoSelfRaise       == [][(\E l \in Ledgers : limit'[l] > limit[l]) => act' = "human"]_vars
\* A refused import changes nothing.
RefusedImportNoEffect == [][act' = "import-refused" => log' = log /\ limit' = limit]_vars
\* Recorded usage never disappears (compaction moves it, import only adds).
UsageNeverLost == [][\A l \in Ledgers : Recorded(l) \subseteq Recorded(l)']_vars
=============================================================================
