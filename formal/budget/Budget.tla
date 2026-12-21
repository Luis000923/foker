---------------------------- MODULE Budget ----------------------------
(***************************************************************************)
(* Bounded abstraction of the Foker Token Budget ledger (issue #26).        *)
(* Models one project scope in strict mode. Each operation stands for one   *)
(* agent reservation. All actions run atomically under the ledger lock.     *)
(* This is a design model: it does NOT prove the TypeScript code.           *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Ops,        \* reservation operation ids (one per agent run)
          Events,     \* usage event ids
          Providers,  \* provider names
          Sessions,   \* session ids
          MaxLimit,   \* largest token limit
          MaxTok      \* largest token amount per reserve or event

ASSUME MaxLimit \in Nat \ {0} /\ MaxTok \in Nat \ {0}

Phases == {"impl", "test"}   \* "test" is a protected phase
NoOp   == CHOOSE x : x \notin Ops

VARIABLES limit,     \* project token limit
          res,       \* op -> [status, tokens, consumed, unknown, overrun]
          log,       \* event id -> tokens (0 = not recorded)
          evOp,      \* event id -> linked op, or NoOp
          crashed,   \* process crashed, not yet recovered
          expired,   \* ops whose TTL elapsed
          provider, session,
          shares,    \* phase -> token share of limit
          breach,    \* ghost: a provider-reported overrun or human/import narrowing was recorded
          act        \* ghost: actor of the last step

vars == <<limit, res, log, evOp, crashed, expired, provider, session, shares, breach, act>>

NoRes == [status |-> "none", tokens |-> 0, consumed |-> 0, unknown |-> FALSE, overrun |-> 0]

RECURSIVE SumOver(_, _)
SumOver(S, f) ==
  IF S = {} THEN 0
  ELSE LET x == CHOOSE y \in S : TRUE IN f[x] + SumOver(S \ {x}, f)

Open(r, o)   == r[o].status \in {"active", "pending"}
Rem(r, o)    == IF r[o].tokens > r[o].consumed THEN r[o].tokens - r[o].consumed ELSE 0
UsedOf(lg)   == SumOver(Events, lg)
HeldOf(r)    == SumOver({o \in Ops : Open(r, o)}, [o \in Ops |-> Rem(r, o)])
Used         == UsedOf(log)
Held         == HeldOf(res)

Init ==
  /\ limit = MaxLimit
  /\ res = [o \in Ops |-> NoRes]
  /\ log = [e \in Events |-> 0]
  /\ evOp = [e \in Events |-> NoOp]
  /\ crashed = FALSE
  /\ expired = {}
  /\ provider \in Providers
  /\ session \in Sessions
  /\ shares \in {s \in [Phases -> 0..MaxLimit] : SumOver(Phases, s) = MaxLimit}
  /\ breach = FALSE
  /\ act = "sys"

\* Strict grant: only if consumed + held + n fits the limit.
Reserve(o, n) ==
  /\ res[o].status = "none"
  /\ n \in 1..MaxTok
  /\ Used + Held + n <= limit
  /\ res' = [res EXCEPT ![o] = [NoRes EXCEPT !.status = "active", !.tokens = n]]
  /\ act' = "agent"
  /\ UNCHANGED <<limit, log, evOp, crashed, expired, provider, session, shares, breach>>

\* Idempotent by event id. A replay changes nothing. A new event may exceed
\* its reservation: the overrun is recorded, never refused.
Record(e, o, n, unk) ==
  /\ e \in Events /\ n \in 1..MaxTok
  /\ act' = "agent"
  /\ IF log[e] # 0
     THEN UNCHANGED <<limit, res, log, evOp, crashed, expired, provider, session, shares, breach>>
     ELSE LET linked == IF o # NoOp /\ res[o].status # "none" THEN o ELSE NoOp
              lg == [log EXCEPT ![e] = n]
              newRes ==
                IF linked = NoOp THEN res
                ELSE LET c == res[linked].consumed + n
                         u == res[linked].unknown \/ unk
                     IN [res EXCEPT ![linked] =
                          [res[linked] EXCEPT
                             !.consumed = c,
                             !.unknown = u,
                             !.overrun = IF c > res[linked].tokens THEN c - res[linked].tokens ELSE 0,
                             !.status = IF res[linked].status = "pending" /\ ~u
                                        THEN "reconciled" ELSE res[linked].status]]]
          IN /\ log' = lg
             /\ evOp' = [evOp EXCEPT ![e] = linked]
             /\ res' = newRes
             /\ breach' = (breach \/ UsedOf(lg) + HeldOf(newRes) > limit)
             /\ UNCHANGED <<limit, crashed, expired, provider, session, shares>>

\* Known complete usage closes the hold; anything else stays pending.
Settle(o, reported) ==
  /\ res[o].status \in {"active", "pending"}
  /\ LET certain == reported /\ ~res[o].unknown /\ res[o].consumed > 0
     IN res' = [res EXCEPT ![o].status = IF certain THEN "reconciled" ELSE "pending"]
  /\ act' = "agent"
  /\ UNCHANGED <<limit, log, evOp, crashed, expired, provider, session, shares, breach>>

\* Only a person frees a hold with uncertain consumption.
HumanRelease(o) ==
  /\ res[o].status \in {"active", "pending"}
  /\ res' = [res EXCEPT ![o].status = "released"]
  /\ act' = "human"
  /\ UNCHANGED <<limit, log, evOp, crashed, expired, provider, session, shares, breach>>

Expire(o) ==
  /\ res[o].status = "active"
  /\ expired' = expired \cup {o}
  /\ act' = "sys"
  /\ UNCHANGED <<limit, res, log, evOp, crashed, provider, session, shares, breach>>

Crash ==
  /\ crashed' = TRUE
  /\ act' = "sys"
  /\ UNCHANGED <<limit, res, log, evOp, expired, provider, session, shares, breach>>

\* Expired active holds become pending unless complete known usage exists.
Recover ==
  /\ res' = [o \in Ops |->
        IF res[o].status = "active" /\ o \in expired
        THEN [res[o] EXCEPT !.status =
                IF res[o].consumed > 0 /\ ~res[o].unknown THEN "reconciled" ELSE "pending"]
        ELSE res[o]]
  /\ crashed' = FALSE
  /\ act' = "recover"
  /\ UNCHANGED <<limit, log, evOp, expired, provider, session, shares, breach>>

\* Shares may move between phases. The total and the protected share never shrink.
Redistribute ==
  /\ \E s \in [Phases -> 0..MaxLimit] :
       /\ SumOver(Phases, s) = SumOver(Phases, shares)
       /\ s["test"] >= shares["test"]
       /\ s # shares
       /\ shares' = s
  /\ act' = "agent"
  /\ UNCHANGED <<limit, res, log, evOp, crashed, expired, provider, session, breach>>

\* A person may set any limit. Lowering below consumed + held records a breach.
HumanSetLimit(l) ==
  /\ l \in 1..MaxLimit
  /\ limit' = l
  /\ shares' \in {s \in [Phases -> 0..MaxLimit] : SumOver(Phases, s) = l}
  /\ breach' = (breach \/ Used + Held > l)
  /\ act' = "human"
  /\ UNCHANGED <<res, log, evOp, crashed, expired, provider, session>>

\* An agent may only lower. A raise attempt is rejected (FKR-BUD-003): no change.
AgentSetLimit(l) ==
  /\ l \in 1..MaxLimit
  /\ act' = "agent"
  /\ IF l <= limit
     THEN /\ limit' = l
          /\ shares' \in {s \in [Phases -> 0..MaxLimit] : SumOver(Phases, s) = l}
          /\ breach' = (breach \/ Used + Held > l)
          /\ UNCHANGED <<res, log, evOp, crashed, expired, provider, session>>
     ELSE UNCHANGED <<limit, res, log, evOp, crashed, expired, provider, session, shares, breach>>

\* Provider or session switch: usage already consumed is untouched.
Switch ==
  /\ \/ /\ \E p \in Providers : provider' = p
        /\ session' = session
     \/ /\ \E s \in Sessions : session' = s
        /\ provider' = provider
  /\ act' = "agent"
  /\ UNCHANGED <<limit, res, log, evOp, crashed, expired, shares, breach>>

\* Import: union of events (existing ids win), minimum of limits. Never raises.
Import(b, bl) ==
  /\ b \in [Events -> 0..MaxTok] /\ bl \in 1..MaxLimit
  /\ LET lg == [e \in Events |-> IF log[e] # 0 THEN log[e] ELSE b[e]]
         nl == IF bl < limit THEN bl ELSE limit
     IN /\ log' = lg
        /\ limit' = nl
        /\ breach' = (breach \/ UsedOf(lg) + Held > nl)
        /\ IF nl = limit THEN shares' = shares
           ELSE shares' \in {s \in [Phases -> 0..MaxLimit] : SumOver(Phases, s) = nl}
  /\ act' = "sys"
  /\ UNCHANGED <<res, evOp, crashed, expired, provider, session>>

Next ==
  \/ \E o \in Ops, n \in 1..MaxTok : Reserve(o, n)
  \/ \E e \in Events, o \in Ops \cup {NoOp}, n \in 1..MaxTok, u \in BOOLEAN : Record(e, o, n, u)
  \/ \E o \in Ops, r \in BOOLEAN : Settle(o, r)
  \/ \E o \in Ops : HumanRelease(o)
  \/ \E o \in Ops : Expire(o)
  \/ Crash
  \/ Recover
  \/ Redistribute
  \/ \E l \in 1..MaxLimit : HumanSetLimit(l)
  \/ \E l \in 1..MaxLimit : AgentSetLimit(l)
  \/ Switch
  \/ \E b \in [Events -> 0..MaxTok], bl \in 1..MaxLimit : Import(b, bl)

Spec == Init /\ [][Next]_vars

(*************************** State invariants ******************************)

TypeOK ==
  /\ limit \in 1..MaxLimit
  /\ \A o \in Ops : res[o].status \in {"none", "active", "pending", "reconciled", "released"}
  /\ \A e \in Events : log[e] \in 0..MaxTok

\* Each op's consumed equals the sum of its linked events, so no event is counted twice.
NoDoubleConsume ==
  \A o \in Ops : res[o].status # "none" =>
    res[o].consumed = SumOver({e \in Events : evOp[e] = o}, log)

\* Without a recorded breach, consumed + held never exceeds the limit.
StrictNoOverbook == ~breach => Used + Held <= limit

\* Overrun beyond a reservation is always visible on the reservation.
OverrunRecorded ==
  \A o \in Ops :
    res[o].overrun = IF res[o].consumed > res[o].tokens THEN res[o].consumed - res[o].tokens ELSE 0

RedistributionConservesTotal == SumOver(Phases, shares) = limit

\* Right after Recover no active op is left expired: a second Recover changes nothing.
RecoverIdempotent ==
  act = "recover" => \A o \in Ops : ~(res[o].status = "active" /\ o \in expired)

(*************************** Action properties *****************************)

\* Only a person moves a hold to released.
UncertainNeverAutoReleased ==
  [][\A o \in Ops : (res'[o].status = "released" /\ res[o].status # "released") => act' = "human"]_vars

\* Only a person raises the limit.
NoSelfRaise == [][limit' > limit => act' = "human"]_vars

\* Provider or session switches leave consumed usage and limits unchanged.
SessionSwitchPreservesConsumed ==
  [][(provider' # provider \/ session' # session) =>
       (log' = log /\ evOp' = evOp /\ res' = res /\ limit' = limit)]_vars

\* A recorded event is never altered or removed; a replay has no effect.
DuplicateEventNoEffect ==
  [][\A e \in Events : log[e] # 0 => (log'[e] = log[e] /\ evOp'[e] = evOp[e])]_vars

\* Consumption of any op only changes when a new event is recorded.
ConsumedOnlyByNewEvents ==
  [][UsedOf(log') = Used => \A o \in Ops : res'[o].consumed = res[o].consumed]_vars

\* A pending hold only closes by known complete usage (or a person's release).
PendingClosesOnlyWhenKnown ==
  [][\A o \in Ops : (res[o].status = "pending" /\ res'[o].status = "reconciled") => ~res'[o].unknown]_vars

\* Changing the limit is the only way the total share changes.
SharesTotalOnlyWithLimit ==
  [][limit' = limit => SumOver(Phases, shares') = SumOver(Phases, shares)]_vars

=======================================================================
