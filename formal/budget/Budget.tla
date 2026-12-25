---------------------------- MODULE Budget ----------------------------
(***************************************************************************)
(* Bounded model of the Foker Token Budget ledger (issue #26, ADR-055).     *)
(* It mirrors BudgetLedger in packages/autofoker/src/budget/ledger.ts:      *)
(* project and session scopes, one reservation per agent process, usage     *)
(* events with known or unknown counts, settle, human release, TTL expiry,  *)
(* crash and recovery, compaction, phase shares and limit changes.          *)
(* Every ledger write runs under one file lock (withLock): atomic actions   *)
(* here, except reserve, which is split into Begin (read) and Commit        *)
(* (write) so that running without the lock (UseLock = FALSE) shows what    *)
(* the lock prevents.                                                       *)
(* Bounded model checking of this spec is not a proof of the TypeScript     *)
(* code; formal/budget/README.md maps each action to the code.              *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Agents,          \* agent processes; agent a owns reservation a
          Events,          \* usage event ids
          Sessions,        \* session scopes
          Providers,       \* provider names
          MaxLimit,        \* largest token limit
          MaxTok,          \* largest token count per reservation or event
          ShareUnits,      \* phase shares are ShareUnits units of the limit
          UseLock,         \* TRUE: writes are serialized by the ledger lock
          FixedCompaction, \* TRUE: compacted usage still counts for its reservation
          Groups           \* enabled action groups: subset of {"ledger", "limits", "shares", "upgrade"}

ASSUME MaxLimit \in Nat \ {0} /\ MaxTok \in Nat \ {0} /\ ShareUnits \in Nat \ {0}
ASSUME UseLock \in BOOLEAN /\ FixedCompaction \in BOOLEAN
ASSUME Groups \subseteq {"ledger", "limits", "shares", "upgrade"}

None   == "none"
Phases == {"impl", "test", "review"}
QA     == {"test", "review"}               \* protected phases
OpenSt == {"active", "pending"}
Closed == {"reconciled", "released"}

VARIABLES projLimit,  \* project token limit
          sessLimit,  \* session -> token limit
          res,        \* agent -> reservation record
          ev,         \* event id -> event record
          sessOf,     \* agent -> session it works in
          provOf,     \* agent -> provider it uses
          shares,     \* phase -> share units (allocation ratios)
          lock,       \* holder of the ledger lock, or None
          snap,       \* agent -> totals read by Begin (on = FALSE: none)
          crashed,    \* a process died and recovery has not run
          expired,    \* agents whose active reservation passed its TTL
          breach,     \* ghost: recorded usage or a lowered limit exceeds a limit
          act,        \* ghost: kind of the last step
          actor       \* ghost: agent of the last step, or None

vars == <<projLimit, sessLimit, res, ev, sessOf, provOf, shares, lock, snap,
          crashed, expired, breach, act, actor>>

NoRes == [st |-> "none", tokens |-> 0, consumed |-> 0, unknown |-> FALSE,
          overrun |-> 0, sess |-> None]
NoSnap == [on |-> FALSE, p |-> 0, s |-> 0]
NoEv  == [st |-> "none", tok |-> 0, known |-> TRUE, op |-> None, sess |-> None, tallied |-> FALSE]

RECURSIVE Sum(_, _)
Sum(S, f) == IF S = {} THEN 0
             ELSE LET x == CHOOSE y \in S : TRUE IN f[x] + Sum(S \ {x}, f)

Max0(x) == IF x > 0 THEN x ELSE 0
Min(x, y) == IF x < y THEN x ELSE y

\* Recorded usage: events still in the log plus events folded by compaction.
Recorded(evs, e) == evs[e].st \in {"log", "compacted", "legacy"}
UsedP(evs)    == Sum(Events, [e \in Events |-> IF Recorded(evs, e) THEN evs[e].tok ELSE 0])
UsedS(evs, s) == Sum(Events, [e \in Events |->
                   IF Recorded(evs, e) /\ evs[e].sess = s THEN evs[e].tok ELSE 0])
\* A reservation holds tokens - consumed while it is active or pending.
HeldOf(r)     == IF r.st \in OpenSt THEN Max0(r.tokens - r.consumed) ELSE 0
HeldP(rs)     == Sum(Agents, [a \in Agents |-> HeldOf(rs[a])])
HeldS(rs, s)  == Sum(Agents, [a \in Agents |-> IF rs[a].sess = s THEN HeldOf(rs[a]) ELSE 0])

Over(evs, rs, pl, sl) ==
  \/ UsedP(evs) + HeldP(rs) > pl
  \/ \E s \in Sessions : UsedS(evs, s) + HeldS(rs, s) > sl[s]

\* Events a reservation's consumption is recomputed from (relink in ledger.ts).
\* "legacy" events were folded by the older compaction (no per-operation tally); the upgrade rebuilds
\* a tally from the reservation only when one existed at that time (tallied = TRUE).
RelinkSt == IF FixedCompaction THEN {"log", "compacted"} ELSE {"log"}
Counts(evs, e, sts) == evs[e].st \in sts \/ (FixedCompaction /\ evs[e].st = "legacy" /\ evs[e].tallied)
LinkedSum(evs, a, sts) == Sum(Events, [e \in Events |->
                            IF Counts(evs, e, sts) /\ evs[e].op = a THEN evs[e].tok ELSE 0])
LinkedUnknown(evs, a, sts) == \E e \in Events : Counts(evs, e, sts) /\ evs[e].op = a /\ ~evs[e].known

\* ledger.ts relink(): consumption and unknown flag come from the durable log; usage that arrives
\* after settle closes a pending reconciliation once it is complete.
Relink(r, a, evs) ==
  LET c    == LinkedSum(evs, a, RelinkSt)
      u    == LinkedUnknown(evs, a, RelinkSt)
      skip == r.st = "none" \/ (~(\E e \in Events : Counts(evs, e, RelinkSt) /\ evs[e].op = a) /\ r.consumed = 0)
  IN IF skip THEN r
     ELSE [r EXCEPT !.consumed = c, !.unknown = u, !.overrun = Max0(c - r.tokens),
                    !.st = IF r.st = "pending" /\ ~u /\ c > 0 THEN "reconciled" ELSE r.st]

\* act and actor only label steps for the action properties: no action reads them. Liveness cannot use the View that
\* hides them, so BudgetLive.cfg, whose properties do not read them either, replaces Labels and gives every step the same
\* one. Commit and a Recover after a crash always change something else, so their fairness is the same.
Labels == TRUE
NoLabels == FALSE
Label(x) == IF Labels THEN x ELSE None

\* An atomic write takes and frees the lock in one step: it needs the lock free.
Free(a) == /\ ~UseLock \/ lock = None
           /\ ~snap[a].on

Init ==
  /\ projLimit = MaxLimit
  /\ sessLimit = [s \in Sessions |-> MaxLimit]
  /\ res = [a \in Agents |-> NoRes]
  /\ ev = [e \in Events |-> NoEv]
  /\ sessOf \in [Agents -> Sessions]
  /\ provOf \in [Agents -> Providers]
  /\ IF "shares" \in Groups
     THEN shares \in {f \in [Phases -> 0..ShareUnits] : Sum(Phases, f) = ShareUnits}
     ELSE shares = CHOOSE f \in [Phases -> 0..ShareUnits] : Sum(Phases, f) = ShareUnits
  /\ lock = None
  /\ snap = [a \in Agents |-> NoSnap]
  /\ crashed = FALSE
  /\ expired = {}
  /\ breach = FALSE
  /\ act = "init"
  /\ actor = None

(* reserve(), first half: take the lock and read used + held of every scope in the chain. *)
Begin(a) ==
  /\ ~snap[a].on
  /\ res[a].st = "none"            \* an operation id is never reused (FKR-INP-001)
  /\ IF UseLock THEN lock = None /\ lock' = a ELSE UNCHANGED lock
  /\ snap' = [snap EXCEPT ![a] = [on |-> TRUE, p |-> UsedP(ev) + HeldP(res),
                                  s |-> UsedS(ev, sessOf[a]) + HeldS(res, sessOf[a])]]
  /\ act' = Label("begin") /\ actor' = Label(a)
  /\ UNCHANGED <<projLimit, sessLimit, res, ev, sessOf, provOf, shares, crashed, expired, breach>>

(* reserve(), second half: strict grant only if n fits every limit of the chain; then relink usage
   reported before the reservation existed (out-of-order delivery) and free the lock. *)
Commit(a, n) ==
  /\ snap[a].on
  /\ LET ok  == snap[a].p + n <= projLimit /\ snap[a].s + n <= sessLimit[sessOf[a]]
         new == Relink([NoRes EXCEPT !.st = "active", !.tokens = n, !.sess = sessOf[a]], a, ev)
         rs  == IF ok THEN [res EXCEPT ![a] = new] ELSE res
     IN /\ res' = rs
        /\ breach' = (breach \/ Over(ev, rs, projLimit, sessLimit))
        /\ act' = Label(IF ok THEN "reserve" ELSE "reject")
  /\ snap' = [snap EXCEPT ![a] = NoSnap]
  /\ IF UseLock THEN lock' = None ELSE UNCHANGED lock
  /\ actor' = Label(a)
  /\ UNCHANGED <<projLimit, sessLimit, ev, sessOf, provOf, shares, crashed, expired>>

(* record(): idempotent by event id. A replay (also of a compacted id) changes no usage; it only
   repairs the linked reservation from the log. A new event may exceed its reservation: the full
   amount and the overrun are recorded, never refused. Unknown counts stay unknown (known = FALSE);
   tok is the part that was reported. *)
Record(a, e, n, known, link) ==
  /\ Free(a)
  /\ IF ev[e].st # "none"
     THEN /\ res' = IF ev[e].op = a THEN [res EXCEPT ![a] = Relink(res[a], a, ev)] ELSE res
          /\ UNCHANGED <<ev, breach>>
     ELSE LET evs == [ev EXCEPT ![e] = [st |-> "log", tok |-> n, known |-> known,
                                         op |-> IF link THEN a ELSE None,
                                         sess |-> IF link /\ res[a].st # "none"
                                                  THEN res[a].sess ELSE sessOf[a],
                                         tallied |-> FALSE]]
              rs  == IF link THEN [res EXCEPT ![a] = Relink(res[a], a, evs)] ELSE res
          IN /\ ev' = evs
             /\ res' = rs
             /\ breach' = (breach \/ Over(evs, rs, projLimit, sessLimit))
  /\ act' = Label("record") /\ actor' = Label(a)
  /\ UNCHANGED <<projLimit, sessLimit, sessOf, provOf, shares, lock, snap, crashed, expired>>

(* A process dies after appending an event and before saving state.json: the log has the event,
   the reservation does not reflect it yet. *)
RecordTorn(a, e, n, known) ==
  /\ Free(a)
  /\ ev[e].st = "none"
  /\ res[a].st # "none"
  /\ LET evs == [ev EXCEPT ![e] = [st |-> "log", tok |-> n, known |-> known, op |-> a,
                                   sess |-> res[a].sess, tallied |-> FALSE]]
     IN /\ ev' = evs
        /\ breach' = (breach \/ Over(evs, res, projLimit, sessLimit))
  /\ crashed' = TRUE
  /\ act' = Label("torn") /\ actor' = Label(a)
  /\ UNCHANGED <<projLimit, sessLimit, res, sessOf, provOf, shares, lock, snap, expired>>

(* settle(): known complete usage reconciles; anything else stays pending and keeps its hold.
   A closed reservation is returned unchanged (idempotent). *)
Settle(a, reported) ==
  /\ Free(a)
  /\ res[a].st # "none"
  /\ res' = IF res[a].st \in Closed THEN res
            ELSE [res EXCEPT ![a].st = IF reported /\ ~res[a].unknown /\ res[a].consumed > 0
                                       THEN "reconciled" ELSE "pending"]
  /\ act' = Label("settle") /\ actor' = Label(a)
  /\ UNCHANGED <<projLimit, sessLimit, ev, sessOf, provOf, shares, lock, snap, crashed, expired, breach>>

(* release(): only a person, through an interactive confirmation (FKR-BUD-003 otherwise). *)
HumanRelease(a) ==
  /\ ~UseLock \/ lock = None
  /\ res[a].st \in OpenSt
  /\ res' = [res EXCEPT ![a].st = "released"]
  /\ act' = Label("human") /\ actor' = Label(None)
  /\ UNCHANGED <<projLimit, sessLimit, ev, sessOf, provOf, shares, lock, snap, crashed, expired, breach>>

Expire(a) ==
  /\ res[a].st = "active"
  /\ a \notin expired
  /\ expired' = expired \cup {a}
  /\ act' = Label("expire") /\ actor' = Label(None)
  /\ UNCHANGED <<projLimit, sessLimit, res, ev, sessOf, provOf, shares, lock, snap, crashed, breach>>

(* A process dies. A lock it held is broken as stale by withLock; its read is lost. *)
Crash(a) ==
  /\ crashed' = TRUE
  /\ snap' = [snap EXCEPT ![a] = NoSnap]
  /\ lock' = IF lock = a THEN None ELSE lock
  /\ act' = Label("crash") /\ actor' = Label(a)
  /\ UNCHANGED <<projLimit, sessLimit, res, ev, sessOf, provOf, shares, expired, breach>>

RecoverFn(rs, evs, exp) ==
  LET rl == [a \in Agents |-> Relink(rs[a], a, evs)]
  IN [a \in Agents |->
        IF rl[a].st = "active" /\ a \in exp
        THEN [rl[a] EXCEPT !.st = IF rl[a].consumed > 0 /\ ~rl[a].unknown THEN "reconciled" ELSE "pending"]
        ELSE rl[a]]

(* recover(): relink every reservation from the log, then close expired active ones: reconciled
   with complete known usage, pending otherwise (never freed). Idempotent. *)
Recover ==
  /\ ~UseLock \/ lock = None
  /\ res' = RecoverFn(res, ev, expired)
  /\ expired' = {}
  /\ crashed' = FALSE
  /\ act' = Label("recover") /\ actor' = Label(None)
  /\ UNCHANGED <<projLimit, sessLimit, ev, sessOf, provOf, shares, lock, snap, breach>>

(* compact(): folds a logged event into the compacted totals; its id stays known, so a replay is
   still a duplicate. FixedCompaction = FALSE is the code before the fix: relink forgot folded
   events of a reservation. *)
Compact(e) ==
  /\ ~UseLock \/ lock = None
  /\ ev[e].st = "log"
  /\ ev' = [ev EXCEPT ![e].st = "compacted"]
  /\ act' = Label("compact") /\ actor' = Label(None)
  /\ UNCHANGED <<projLimit, sessLimit, res, sessOf, provOf, shares, lock, snap, crashed, expired, breach>>

(* A state written by the older compaction, then upgraded at once (migrateCompactedOps): the event is
   folded without a tally; the migration rebuilds one only if its reservation existed and was in sync
   (it had already counted the event). Usage for an operation with no reservation yet cannot be
   attributed: it stays in the totals and the gap is declared (opsPartial). Older code running between
   the fold and the upgrade is not modelled. *)
LegacyCompact(e) ==
  /\ ~UseLock \/ lock = None
  /\ ev[e].st = "log"
  /\ ~crashed
  /\ LET a == ev[e].op
     IN ev' = [ev EXCEPT ![e].st = "legacy",
                         ![e].tallied = (a # None /\ res[a].st # "none")]
  /\ act' = Label("compact") /\ actor' = Label(None)
  /\ UNCHANGED <<projLimit, sessLimit, res, sessOf, provOf, shares, lock, snap, crashed, expired, breach>>

(* Moving to another provider or session (handoff, resume) touches no usage, limit or hold. *)
Switch(a) ==
  /\ ~snap[a].on
  /\ \/ \E p \in Providers : provOf' = [provOf EXCEPT ![a] = p] /\ UNCHANGED sessOf
     \/ \E s \in Sessions : sessOf' = [sessOf EXCEPT ![a] = s] /\ UNCHANGED provOf
  /\ act' = Label("switch") /\ actor' = Label(a)
  /\ UNCHANGED <<projLimit, sessLimit, res, ev, shares, lock, snap, crashed, expired, breach>>

(* configure(): an agent may move share units between phases but never take them from a
   protected QA phase; a person may set any allocation. The unit total is fixed. *)
Redistribute(a, f) ==
  /\ Free(a)
  /\ Sum(Phases, f) = ShareUnits
  /\ \A q \in QA : f[q] >= shares[q]
  /\ shares' = f
  /\ act' = Label("redistribute") /\ actor' = Label(a)
  /\ UNCHANGED <<projLimit, sessLimit, res, ev, sessOf, provOf, lock, snap, crashed, expired, breach>>

HumanAllocate(f) ==
  /\ ~UseLock \/ lock = None
  /\ Sum(Phases, f) = ShareUnits
  /\ shares' = f
  /\ act' = Label("human") /\ actor' = Label(None)
  /\ UNCHANGED <<projLimit, sessLimit, res, ev, sessOf, provOf, lock, snap, crashed, expired, breach>>

(* setLimit(): an agent may only narrow the effective limit (a raise is FKR-BUD-003 and changes
   nothing); a person may set any limit. Lowering below used + held records a breach. *)
SetLimit(who, a, scope, l) ==
  /\ IF who = "agent" THEN Free(a) ELSE (~UseLock \/ lock = None)
  /\ LET cur == IF scope = "project" THEN projLimit ELSE sessLimit[scope]
         ok  == who = "human" \/ l <= cur
         pl  == IF ok /\ scope = "project" THEN l ELSE projLimit
         sl  == IF ok /\ scope # "project" THEN [sessLimit EXCEPT ![scope] = l] ELSE sessLimit
     IN /\ projLimit' = pl
        /\ sessLimit' = sl
        /\ breach' = (breach \/ Over(ev, res, pl, sl))
  /\ act' = Label(who) /\ actor' = Label(IF who = "agent" THEN a ELSE None)
  /\ UNCHANGED <<res, ev, sessOf, provOf, shares, lock, snap, crashed, expired>>

\* Phase shares never read or write usage, holds or limits, so the "shares" group is independent of
\* the others and can be checked in its own configuration (smaller state space, same properties).
LedgerNext ==
  \/ \E a \in Agents : Begin(a)
  \/ \E a \in Agents, n \in 1..MaxTok : Commit(a, n)
  \/ \E a \in Agents, e \in Events, k \in BOOLEAN, l \in BOOLEAN, n \in 0..MaxTok :
       (k => n > 0) /\ Record(a, e, n, k, l)
  \/ \E a \in Agents, e \in Events, k \in BOOLEAN, n \in 0..MaxTok :
       (k => n > 0) /\ RecordTorn(a, e, n, k)
  \/ \E a \in Agents, r \in BOOLEAN : Settle(a, r)
  \/ \E a \in Agents : HumanRelease(a) \/ Expire(a) \/ Crash(a) \/ Switch(a)
  \/ Recover
  \/ \E e \in Events : Compact(e)
SharesNext ==
  \/ \E a \in Agents, f \in [Phases -> 0..ShareUnits] : Redistribute(a, f)
  \/ \E f \in [Phases -> 0..ShareUnits] : HumanAllocate(f)

LimitsNext ==
  \E w \in {"agent", "human"}, a \in Agents, sc \in {"project"} \cup Sessions, l \in 1..MaxLimit :
    SetLimit(w, a, sc, l)

Next ==
  \/ "ledger" \in Groups /\ LedgerNext
  \/ "upgrade" \in Groups /\ \E e \in Events : LegacyCompact(e)
  \/ "limits" \in Groups /\ LimitsNext
  \/ "shares" \in Groups /\ SharesNext

Spec == Init /\ [][Next]_vars

\* Progress, under fairness that the code justifies: a started reserve always finishes (it only
\* reads and writes local files under the lock), and recovery runs whenever the lock is free often
\* enough (foker budget recover and every ledger write run it on startup paths).
Fairness == /\ \A a \in Agents : WF_vars(\E n \in 1..MaxTok : Commit(a, n))
            /\ SF_vars(Recover)
LiveSpec == Spec /\ Fairness

\* The ghosts act and actor only label steps for action properties; they never enable or change a
\* step, so states that differ only in them are merged (TLC still checks every transition).
View == <<projLimit, sessLimit, res, ev, sessOf, provOf, shares, lock, snap, crashed, expired, breach>>

\* Agents, events, sessions and providers are interchangeable: safety runs use this symmetry.
\* Liveness runs (BudgetLive.cfg) do not, because symmetry is unsound for liveness in TLC.
Symmetry == Permutations(Agents) \cup Permutations(Events) \cup Permutations(Sessions) \cup Permutations(Providers)

(****************************** Invariants *******************************)

TypeOK ==
  /\ projLimit \in 1..MaxLimit
  /\ sessLimit \in [Sessions -> 1..MaxLimit]
  /\ \A a \in Agents : res[a].st \in {"none"} \cup OpenSt \cup Closed
  /\ \A e \in Events : ev[e].st \in {"none", "log", "compacted", "legacy"}
  /\ lock \in Agents \cup {None}
  /\ Sum(Phases, shares) = ShareUnits

\* (1) A reservation is consumed exactly once per recorded event linked to it: never twice, and,
\* outside an unrecovered crash, never less.
NoDoubleConsume ==
  \A a \in Agents : res[a].st # "none" =>
    LET all == LinkedSum(ev, a, {"log", "compacted"})   \* plus tallied legacy events (Counts)
    IN /\ res[a].consumed <= all
       /\ ~crashed => res[a].consumed = all

\* (3) and (5) Without a recorded breach, used + held fits the project limit and every session
\* limit, and a session never goes past its parent project.
NoOverbook ==
  ~breach => ~Over(ev, res, projLimit, sessLimit)
ChildWithinParent ==
  ~breach => \A s \in Sessions : UsedS(ev, s) + HeldS(res, s) <= Min(sessLimit[s], projLimit)

\* With the lock, at most one process is between Begin and Commit.
MutualExclusion ==
  UseLock => \A a, b \in Agents : (snap[a].on /\ snap[b].on) => a = b

\* (4) Phase shares always add up to the authorized total.
RedistributionConservesTotal == Sum(Phases, shares) = ShareUnits

\* (10) Unknown usage is never turned into zero: the reservation keeps the unknown flag (outside an
\* unrecovered crash); PendingNeedsEvidenceOrPerson keeps an unknown reservation from reconciling.
UnknownStaysUnknown ==
  \A a \in Agents :
    (res[a].st # "none" /\ ~crashed /\ LinkedUnknown(ev, a, {"log", "compacted"})) => res[a].unknown

\* Upgrade gap: usage folded by the older compaction for an operation without a reservation cannot be
\* attributed to it; it is never dropped from the totals (UsedP counts every recorded event).
LegacyUsageCounted ==
  \A e \in Events : ev[e].st = "legacy" => Recorded(ev, e)

\* (13) The overrun beyond a reservation is always on the reservation.
OverrunRecorded ==
  \A a \in Agents : res[a].overrun = Max0(res[a].consumed - res[a].tokens)


(**************************** Action properties ****************************)

\* (2) A recorded event is never changed or removed (compaction only folds it); a replay adds nothing.
DuplicateEventNoEffect ==
  [][\A e \in Events : ev[e].st # "none" =>
       /\ ev'[e].tok = ev[e].tok /\ ev'[e].known = ev[e].known
       /\ ev'[e].op = ev[e].op /\ ev'[e].sess = ev[e].sess
       /\ ev'[e].st # "none"]_vars
UsedOnlyGrowsByNewEvents ==
  [][UsedP(ev') # UsedP(ev) => \E e \in Events : ev[e].st = "none" /\ ev'[e].st = "log"]_vars

\* (3) A granted reservation always fits every limit of its own chain (project and its session)
\* right after it is written, whatever other agents did concurrently. A breach elsewhere (another
\* session lowered by a person) is not caused by the grant and is not part of this property.
\* TLC run 2 found the earlier wording (no overbooking in any scope) too strong: model error.
ChainFits(a) ==
  /\ UsedP(ev') + HeldP(res') <= projLimit'
  /\ UsedS(ev', res'[a].sess) + HeldS(res', res'[a].sess) <= sessLimit'[res'[a].sess]
GrantFits ==
  [][(act' = "reserve") => ChainFits(actor')]_vars

\* (6) No agent widens a limit: only a person raises one.
NoSelfRaise ==
  [][(projLimit' > projLimit \/ \E s \in Sessions : sessLimit'[s] > sessLimit[s]) => act' = "human"]_vars

\* (7) and (8) Switching provider or session, or resuming in a new process, keeps usage, limits and holds.
SwitchPreservesBudget ==
  [][act' = "switch" => /\ ev' = ev /\ res' = res
                        /\ projLimit' = projLimit /\ sessLimit' = sessLimit]_vars
RecoverPreservesBudget ==
  [][act' = "recover" => /\ ev' = ev /\ projLimit' = projLimit /\ sessLimit' = sessLimit
                         /\ \A a \in Agents : res[a].st \in OpenSt => res'[a].st # "released"]_vars

\* (9) Recovery is idempotent: running it again right after it ran changes nothing.
RecoverIdempotent ==
  [][act' = "recover" => RecoverFn(res', ev', expired') = res']_vars

\* (9) Reconciliation is idempotent: settling a closed reservation changes nothing.
SettleIdempotent ==
  [][\A a \in Agents : (act' = "settle" /\ actor' = a /\ res[a].st \in Closed) => res'[a] = res[a]]_vars

\* (11) A pending or active reservation is released only by a person, and reconciled only with
\* complete known usage (evidence).
PendingNeedsEvidenceOrPerson ==
  [][\A a \in Agents :
       /\ (res[a].st \in OpenSt /\ res'[a].st = "released") => act' = "human"
       /\ (res[a].st \in OpenSt /\ res'[a].st = "reconciled") => (~res'[a].unknown /\ res'[a].consumed > 0)]_vars

\* (12) Compaction keeps the accounting: totals and every reservation are unchanged by it, and it
\* never loses a reservation's consumption later (checked by NoDoubleConsume).
CompactionPreservesAccounting ==
  [][act' = "compact" => /\ UsedP(ev') = UsedP(ev)
                         /\ \A s \in Sessions : UsedS(ev', s) = UsedS(ev, s)
                         /\ res' = res]_vars

\* (13) An overrun never disappears and a breach stays recorded.
OverrunPersists ==
  [][/\ breach => breach'
     /\ \A a \in Agents : res[a].st # "none" => res'[a].overrun >= res[a].overrun]_vars

\* (14) Protected QA shares shrink only by a person.
QASharesProtected ==
  [][(\E q \in QA : shares'[q] < shares[q]) => act' = "human"]_vars

(****************************** Progress ***********************************)

ReserveFinishes == \A a \in Agents : snap[a].on ~> ~snap[a].on
CrashRecovered  == crashed ~> ~crashed

=======================================================================
