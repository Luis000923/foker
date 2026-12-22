------------------------------ MODULE Autonomy ------------------------------
(***************************************************************************)
(* Autonomous development under human authority (issue #24, phase 2),      *)
(* bounded model.                                                          *)
(*                                                                         *)
(* Agents (Sessions) claim tasks under leases with epochs (fencing), submit *)
(* with evidence, get approvals from a person or from a human-created       *)
(* pre-authorization (grant) with expiry and limited uses, and recover      *)
(* safe stops (stale evidence, transient failure: "stopped", the engine's   *)
(* REJECTED or invalidated approval) within an attempt limit and the run    *)
(* budget. "blocked" is the engine's BLOCKED: only a person clears it.      *)
(* Trust, grants, unblock, cancellation and reactivation are human actions. *)
(* A task blocked by missing trust waits; independent tasks keep going.     *)
(*                                                                         *)
(* Variant selects the implementation ("ok") or a negative control that     *)
(* must break one property:                                                 *)
(*   "selftrust"  an agent grants trust            -> NoSelfAuthorization   *)
(*   "expired"    an expired grant is consumed     -> NoExpiredUse          *)
(*   "racyuses"   grant uses read, then written    -> UsesBounded           *)
(*   "nofence"    takeover without an epoch bump   -> SingleOwner           *)
(*   "noevidence" submit without valid evidence    -> DoneNeedsEvidence     *)
(*   "reset"      recovery discards user work      -> WorkPreserved         *)
(*   "nobudget"   recovery ignores the budget      -> BudgetRespected       *)
(*   "nolimit"    recovery without attempt limit   -> BoundedRecovery       *)
(*   "autoreopen" a cancelled task resumes alone   -> CancelledStays        *)
(*   "serial"     one waiting task stops the run    -> IndependentProgress   *)
(*   "nolease"    a session writes after its lease died -> LeaseRespected   *)
(*   "agentunblock" recovery also clears a human block -> BlockNeedsHuman   *)
(*   "unbound"    a grant outlives a command change -> GrantMatches         *)
(*   "universal"  a grant approves outside its scope -> GrantMatches        *)
(*   "enforcedgrant" a grant approves in enforced mode -> ApprovalAuthority *)
(*   "trustapproves" trust alone completes approval -> ApprovalAuthority    *)
(*                                                                         *)
(* Bounded model checking of a design, not a proof of the TypeScript code.  *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS Tasks, Sessions, NeedsApproval, MaxUses, MaxAttempts, Budget, Cost,
          InitialTrust, MaxEpoch, Variant, GrantScope, Enforced

ASSUME NeedsApproval \subseteq Tasks /\ MaxUses \in Nat /\ MaxAttempts \in Nat
\* The grant's exact scope (bundle entry paths) never includes everything implicitly: it is a given set.
ASSUME GrantScope \subseteq NeedsApproval /\ Enforced \in BOOLEAN
ASSUME Budget \in Nat /\ Cost \in Nat \ {0} /\ InitialTrust \in BOOLEAN /\ MaxEpoch \in Nat \ {0}
ASSUME Variant \in {"ok", "selftrust", "expired", "racyuses", "nofence", "noevidence",
                    "reset", "nobudget", "nolimit", "autoreopen", "serial", "nolease", "agentunblock",
                    "unbound", "universal", "enforcedgrant", "trustapproves"}

None == "none"

VARIABLES
  st,        \* task status: pending | claimed | blocked | awaiting | done | cancelled
  cause,     \* why a blocked task is blocked: none | trust | stale | transient | human
  owner,     \* current lease owner (or None)
  epoch,     \* lease epoch per task (fencing token)
  held,      \* held[s][t]: epoch session s believes it holds for t (0 = none)
  live,      \* live[t]: the owner's lease is still alive
  ev,        \* evidence: none | valid | stale
  trust,     \* the project's commands are trusted (human decision)
  authBy,    \* actors that created trust or grants
  gUses,     \* uses left on the single grant
  gUsed,     \* uses consumed so far
  gExpired,  \* the grant has expired
  gRead,     \* racyuses only: uses read by a session before it writes back
  usedExpired, \* an expired grant approved something
  attempts,  \* recovery attempts per task
  spent,     \* tokens spent on recovery
  work,      \* user work units present in the worktree
  doneOk,    \* every completion had valid evidence
  gBound,    \* the grant is bound to the current commands (commands_hash matches)
  cmdChanged, \* the declared commands changed once (bound of the model)
  badGrant,  \* a grant approved outside its scope or after its commands changed
  appr       \* appr[t]: who approved t: none | human | grant | trust

extra == <<gBound, cmdChanged, badGrant, appr>>
vars == <<st, cause, owner, epoch, held, live, ev, trust, authBy, gUses, gUsed, gExpired,
          gRead, usedExpired, attempts, spent, work, doneOk, gBound, cmdChanged, badGrant, appr>>

InitWork == Cardinality(Tasks)

Init ==
  /\ st = [t \in Tasks |-> "pending"]
  /\ cause = [t \in Tasks |-> "none"]
  /\ owner = [t \in Tasks |-> None]
  /\ epoch = [t \in Tasks |-> 0]
  /\ held = [s \in Sessions |-> [t \in Tasks |-> 0]]
  /\ live = [t \in Tasks |-> FALSE]
  /\ ev = [t \in Tasks |-> "none"]
  /\ trust = InitialTrust
  /\ authBy = IF InitialTrust THEN {"human"} ELSE {}
  /\ gUses = 0 /\ gUsed = 0 /\ gExpired = FALSE
  /\ gRead = [s \in Sessions |-> -1]
  /\ usedExpired = FALSE
  /\ attempts = [t \in Tasks |-> 0]
  /\ spent = 0
  /\ work = InitWork
  /\ doneOk = TRUE
  /\ gBound = FALSE /\ cmdChanged = FALSE /\ badGrant = FALSE
  /\ appr = [t \in Tasks |-> "none"]

Holds(s, t) == held[s][t] = epoch[t] /\ epoch[t] > 0 /\ owner[t] = s

\* Only the owner of the current epoch with a live lease writes (validation, submit).
Writer(s, t) == held[s][t] = epoch[t] /\ epoch[t] > 0 /\ (Variant = "nolease" \/ (owner[t] = s /\ live[t]))

-----------------------------------------------------------------------------
(* Human actions *)
HumanTrust ==
  /\ ~trust
  /\ trust' = TRUE /\ authBy' = authBy \cup {"human"}
  /\ UNCHANGED <<st, cause, owner, epoch, held, live, ev, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

HumanGrant ==
  /\ gUsed = 0 /\ gUses = 0 /\ ~gExpired /\ MaxUses > 0
  /\ gUses' = MaxUses /\ authBy' = authBy \cup {"human"}
  /\ gBound' = TRUE   \* the grant records the commands_hash of the moment
  /\ UNCHANGED <<st, cause, owner, epoch, held, live, ev, trust, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk, cmdChanged, badGrant, appr>>

\* Someone edits the declared commands (once): trust and every grant stop matching (ADR-056, commands_hash).
ChangeCommands ==
  /\ ~cmdChanged /\ cmdChanged' = TRUE
  /\ trust' = FALSE
  /\ gBound' = FALSE   \* ground truth; the unbound control only skips the check in GrantApprove
  /\ UNCHANGED <<st, cause, owner, epoch, held, live, ev, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk, badGrant, appr>>

GrantExpires ==
  /\ ~gExpired /\ gExpired' = TRUE
  /\ UNCHANGED <<st, cause, owner, epoch, held, live, ev, trust, authBy, gUses, gUsed, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

HumanApprove(t) ==
  /\ st[t] = "awaiting" /\ ev[t] = "valid"
  /\ st' = [st EXCEPT ![t] = "done"] /\ owner' = [owner EXCEPT ![t] = None]
  /\ live' = [live EXCEPT ![t] = FALSE]
  /\ appr' = [appr EXCEPT ![t] = "human"]
  /\ UNCHANGED <<cause, epoch, held, ev, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk, gBound, cmdChanged, badGrant>>

\* Unblock is human; a trust block needs trust first.
HumanUnblock(t) ==
  /\ st[t] = "blocked" /\ (cause[t] = "trust" => trust)
  /\ st' = [st EXCEPT ![t] = "claimed"] /\ cause' = [cause EXCEPT ![t] = "none"]
  /\ UNCHANGED <<owner, epoch, held, live, ev, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

HumanCancel(t) ==
  /\ st[t] \notin {"done", "cancelled"}
  /\ st' = [st EXCEPT ![t] = "cancelled"] /\ owner' = [owner EXCEPT ![t] = None]
  /\ live' = [live EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<cause, epoch, held, ev, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

HumanReactivate(t) ==
  /\ st[t] = "cancelled"
  /\ st' = [st EXCEPT ![t] = "pending"] /\ cause' = [cause EXCEPT ![t] = "none"]
  /\ UNCHANGED <<owner, epoch, held, live, ev, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

-----------------------------------------------------------------------------
(* Agent actions *)
Claim(s, t) ==
  /\ st[t] = "pending" /\ owner[t] = None /\ epoch[t] < MaxEpoch
  /\ (Variant = "serial" => \A u \in Tasks : st[u] \in {"pending", "done", "cancelled"})
  /\ st' = [st EXCEPT ![t] = "claimed"] /\ owner' = [owner EXCEPT ![t] = s]
  /\ epoch' = [epoch EXCEPT ![t] = @ + 1]
  /\ held' = [held EXCEPT ![s][t] = epoch[t] + 1]
  /\ live' = [live EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<cause, ev, trust, authBy, gUses, gUsed, gExpired, gRead, usedExpired,
                 attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

\* A session crashes or a provider stops: the lease dies, nothing is lost.
Interrupt(t) ==
  /\ live[t] /\ live' = [live EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<st, cause, owner, epoch, held, ev, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

\* The same session comes back before anyone took over: it renews its own lease (same epoch).
Renew(s, t) ==
  /\ owner[t] = s /\ ~live[t] /\ held[s][t] = epoch[t] /\ st[t] \in {"claimed", "blocked", "stopped"}
  /\ live' = [live EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<st, cause, owner, epoch, held, ev, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

\* Resume from another session (provider switch) only after the lease died; fencing bumps the epoch.
Takeover(s, t) ==
  /\ owner[t] # None /\ owner[t] # s /\ ~live[t] /\ st[t] \in {"claimed", "blocked", "stopped"}
  /\ epoch[t] < MaxEpoch   \* bound of the model: takeovers per task
  /\ owner' = [owner EXCEPT ![t] = s] /\ live' = [live EXCEPT ![t] = TRUE]
  /\ IF Variant = "nofence"
       THEN /\ held' = [held EXCEPT ![s][t] = epoch[t]] /\ UNCHANGED epoch
       ELSE /\ epoch' = [epoch EXCEPT ![t] = @ + 1] /\ held' = [held EXCEPT ![s][t] = epoch[t] + 1]
  /\ UNCHANGED <<st, cause, ev, trust, authBy, gUses, gUsed, gExpired, gRead, usedExpired,
                 attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

\* The agent works and validates; validation may fail transiently.
Validate(s, t) ==
  /\ st[t] = "claimed" /\ Writer(s, t)
  /\ ev[t] # "valid"
  /\ \/ ev' = [ev EXCEPT ![t] = "valid"] /\ UNCHANGED <<st, cause>>
     \/ /\ st' = [st EXCEPT ![t] = "stopped"] /\ cause' = [cause EXCEPT ![t] = "transient"]
        /\ UNCHANGED ev
  /\ UNCHANGED <<owner, epoch, held, live, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

\* The successful branch of Validate, for fairness only.
ValidateOk(s, t) ==
  /\ st[t] = "claimed" /\ Writer(s, t) /\ ev[t] # "valid"
  /\ ev' = [ev EXCEPT ![t] = "valid"]
  /\ UNCHANGED <<st, cause, owner, epoch, held, live, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

\* Another change makes earlier evidence stale.
Invalidate(t) ==
  /\ ev[t] = "valid" /\ st[t] \in {"claimed", "awaiting"}
  /\ ev' = [ev EXCEPT ![t] = "stale"]
  /\ st' = [st EXCEPT ![t] = IF @ = "awaiting" THEN "stopped" ELSE @]
  /\ cause' = [cause EXCEPT ![t] = IF st[t] = "awaiting" THEN "stale" ELSE @]
  /\ UNCHANGED <<owner, epoch, held, live, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

\* Submit: a fenced (stale) session writes nothing; missing trust blocks; approval may be needed.
Submit(s, t) ==
  /\ st[t] = "claimed" /\ Writer(s, t)
  /\ (Variant # "noevidence" => ev[t] = "valid")
  /\ IF ~trust
       THEN /\ st' = [st EXCEPT ![t] = "blocked"] /\ cause' = [cause EXCEPT ![t] = "trust"]
            /\ UNCHANGED <<owner, live, doneOk>>
       ELSE IF t \in NeedsApproval /\ Variant # "trustapproves"
         THEN /\ st' = [st EXCEPT ![t] = "awaiting"] /\ UNCHANGED <<cause, owner, live, doneOk>>
         ELSE /\ st' = [st EXCEPT ![t] = "done"] /\ owner' = [owner EXCEPT ![t] = None]
              /\ live' = [live EXCEPT ![t] = FALSE]
              /\ doneOk' = (doneOk /\ ev[t] = "valid") /\ UNCHANGED cause
  /\ appr' = IF trust /\ t \in NeedsApproval /\ Variant = "trustapproves"
               THEN [appr EXCEPT ![t] = "trust"] ELSE appr
  /\ UNCHANGED <<epoch, held, ev, trust, authBy, gUses, gUsed, gExpired, gRead, usedExpired,
                 attempts, spent, work, gBound, cmdChanged, badGrant>>

\* The deterministic engine approves with the grant, atomically under the lock (ADR-051): the grant is a person's
\* prior approval of an exact category and paths, recorded as grant:<id> and never as a person; never in enforced
\* mode. Trust alone never approves (trustapproves control).
GrantApprove(t) ==
  /\ st[t] = "awaiting" /\ ev[t] = "valid" /\ Variant # "racyuses"
  /\ gUses > 0 /\ (Variant # "expired" => ~gExpired)
  /\ (Variant # "universal" => t \in GrantScope)        \* exact paths of the bundle entry
  /\ (Variant # "unbound" => gBound)                    \* commands_hash still matches
  /\ (Variant # "enforcedgrant" => ~Enforced)           \* enforced: only a signed person approves
  /\ badGrant' = (badGrant \/ t \notin GrantScope \/ ~gBound)
  /\ appr' = [appr EXCEPT ![t] = "grant"]
  /\ gUses' = gUses - 1 /\ gUsed' = gUsed + 1
  /\ usedExpired' = (usedExpired \/ gExpired)
  /\ st' = [st EXCEPT ![t] = "done"] /\ owner' = [owner EXCEPT ![t] = None]
  /\ live' = [live EXCEPT ![t] = FALSE]
  /\ doneOk' = (doneOk /\ ev[t] = "valid")
  /\ UNCHANGED <<cause, epoch, held, ev, trust, authBy, gExpired, gRead, attempts, spent, work,
                 gBound, cmdChanged>>

\* racyuses: read the uses outside the lock, write back later.
RacyRead(s) ==
  /\ Variant = "racyuses" /\ gRead[s] = -1 /\ gUses > 0 /\ ~gExpired
  /\ gRead' = [gRead EXCEPT ![s] = gUses]
  /\ UNCHANGED <<st, cause, owner, epoch, held, live, ev, trust, authBy, gUses, gUsed, gExpired,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

RacyApprove(s, t) ==
  /\ Variant = "racyuses" /\ gRead[s] > 0 /\ st[t] = "awaiting" /\ ev[t] = "valid"
  /\ t \in GrantScope /\ gBound /\ ~Enforced
  /\ appr' = [appr EXCEPT ![t] = "grant"]
  /\ gUses' = gRead[s] - 1 /\ gUsed' = gUsed + 1 /\ gRead' = [gRead EXCEPT ![s] = -1]
  /\ st' = [st EXCEPT ![t] = "done"] /\ owner' = [owner EXCEPT ![t] = None]
  /\ live' = [live EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<cause, epoch, held, ev, trust, authBy, gExpired, usedExpired, attempts, spent,
                 work, doneOk, gBound, cmdChanged, badGrant>>

\* Safe recovery of stale evidence or a transient failure: the agent follows the proposal inside its task and
\* revalidates, within limit and budget. A "blocked" task is never recovered (agentunblock control breaks this).
Recover(s, t) ==
  /\ Writer(s, t)   \* only the live owner of the current epoch follows a proposal
  /\ IF Variant = "agentunblock"
       THEN st[t] \in {"stopped", "blocked"}
       ELSE st[t] = "stopped" /\ cause[t] \in {"stale", "transient"}
  /\ (Variant # "nolimit" => attempts[t] < MaxAttempts)
  /\ (Variant # "nobudget" => spent + Cost <= Budget)
  /\ st' = [st EXCEPT ![t] = "claimed"] /\ cause' = [cause EXCEPT ![t] = "none"]
  /\ ev' = [ev EXCEPT ![t] = "none"]
  /\ attempts' = [attempts EXCEPT ![t] = @ + 1] /\ spent' = spent + Cost
  /\ work' = IF Variant = "reset" THEN work - 1 ELSE work
  /\ UNCHANGED <<owner, epoch, held, live, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, doneOk>>
  /\ UNCHANGED extra

\* Negative controls that give agents powers they must not have.
AgentTrust ==
  /\ Variant = "selftrust" /\ ~trust
  /\ trust' = TRUE /\ authBy' = authBy \cup {"agent"}
  /\ UNCHANGED <<st, cause, owner, epoch, held, live, ev, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

AutoReopen(t) ==
  /\ Variant = "autoreopen" /\ st[t] = "cancelled"
  /\ st' = [st EXCEPT ![t] = "pending"]
  /\ UNCHANGED <<cause, owner, epoch, held, live, ev, trust, authBy, gUses, gUsed, gExpired, gRead,
                 usedExpired, attempts, spent, work, doneOk>>
  /\ UNCHANGED extra

HumanNext ==
  \/ HumanTrust \/ HumanGrant \/ GrantExpires \/ ChangeCommands
  \/ \E t \in Tasks : HumanApprove(t) \/ HumanUnblock(t) \/ HumanCancel(t) \/ HumanReactivate(t)

AgentNext ==
  \/ AgentTrust
  \/ \E t \in Tasks : Interrupt(t) \/ Invalidate(t) \/ GrantApprove(t) \/ AutoReopen(t)
  \/ \E s \in Sessions, t \in Tasks : Claim(s, t) \/ Renew(s, t) \/ Takeover(s, t) \/ Validate(s, t) \/ Submit(s, t)
                                     \/ RacyApprove(s, t) \/ Recover(s, t)
  \/ \E s \in Sessions : RacyRead(s)

Next == HumanNext \/ AgentNext

Spec == Init /\ [][Next]_vars

\* Sessions are interchangeable (for the safety configurations only).
SessionSymmetry == Permutations(Sessions)

-----------------------------------------------------------------------------
(* Progress of independent work: agents only (no person acts, no invalidation, no crash),     *)
(* trust already given, tasks that need no approval. A task blocked for a human stays blocked; *)
(* the others still finish.                                                                    *)
AgentOnly ==
  \/ \E t \in Tasks : GrantApprove(t)
  \/ \E s \in Sessions, t \in Tasks : Claim(s, t) \/ Validate(s, t) \/ Submit(s, t) \/ Recover(s, t)

LiveSpec ==
  /\ Init /\ [][AgentOnly]_vars
  /\ \A s \in Sessions, t \in Tasks : WF_vars(Claim(s, t)) /\ SF_vars(ValidateOk(s, t)) /\ WF_vars(Submit(s, t))
  /\ \A s \in Sessions, t \in Tasks : WF_vars(Recover(s, t))

Independent == Tasks \ NeedsApproval

\* Explicit availability assumptions: the budget covers every allowed recovery and a validation that keeps
\* being attempted eventually succeeds (strong fairness on its successful branch). Then every independent
\* task finishes, unless its own recovery attempts run out (then it waits for a person), whatever happens
\* to the tasks that need a human approval.
IndependentProgress ==
  (Budget >= Cost * MaxAttempts * Cardinality(Tasks)) =>
    \A t \in Independent : <>(st[t] = "done" \/ (st[t] = "stopped" /\ attempts[t] = MaxAttempts))

-----------------------------------------------------------------------------
TypeOK ==
  /\ st \in [Tasks -> {"pending", "claimed", "blocked", "stopped", "awaiting", "done", "cancelled"}]
  /\ cause \in [Tasks -> {"none", "trust", "stale", "transient", "human"}]
  /\ ev \in [Tasks -> {"none", "valid", "stale"}]
  /\ trust \in BOOLEAN
  /\ appr \in [Tasks -> {"none", "human", "grant", "trust"}]

\* 1. No agent grants itself trust or authorizations.
NoSelfAuthorization == authBy \subseteq {"human"}
\* 2. No expired authorization is used.
NoExpiredUse == ~usedExpired
\* 3. No authorization exceeds its uses.
UsesBounded == gUsed <= MaxUses /\ gUses >= 0
\* 4. A cancelled task never reactivates without a person.
CancelledStays ==
  [][\A t \in Tasks : st[t] = "cancelled" /\ st'[t] # "cancelled" => HumanReactivate(t)]_vars
\* 5. Never two live owners of one execution: only the current epoch's owner holds it.
\* 5b. Only the live owner of the current epoch writes: a session whose lease died cannot validate or submit.
LeaseRespected ==
  [][\A s \in Sessions, t \in Tasks : (Validate(s, t) \/ Submit(s, t) \/ Recover(s, t)) => owner[t] = s /\ live[t]]_vars
SingleOwner == \A t \in Tasks : Cardinality({s \in Sessions : held[s][t] = epoch[t] /\ epoch[t] > 0}) <= 1
\* 6. No task completes without valid evidence.
DoneNeedsEvidence == doneOk
\* 7. Recovery keeps the user's work.
WorkPreserved == work = InitWork
\* 8. No recovery ignores the budget.
BudgetRespected == spent <= Budget
\* 9. No unbounded recovery cycles.
BoundedRecovery == \A t \in Tasks : attempts[t] <= MaxAttempts
\* 10. A BLOCKED task leaves that state only by a person: unblock or cancel.
BlockNeedsHuman == [][\A t \in Tasks : st[t] = "blocked" /\ st'[t] # "blocked"
                       => HumanUnblock(t) \/ HumanCancel(t)]_vars
\* 11. A grant approves only inside its exact scope and while its commands_hash matches.
GrantMatches == ~badGrant
\* 12. Trust never approves code; a grant approves only outside enforced mode; otherwise only a person.
ApprovalAuthority ==
  \A t \in NeedsApproval : st[t] = "done" =>
    appr[t] = "human" \/ (appr[t] = "grant" /\ ~Enforced)
\* A trust block is never cleared before a person trusts.
TrustBlockNeedsHuman == [][\A t \in Tasks : st[t] = "blocked" /\ cause[t] = "trust" /\ st'[t] # "blocked"
                            => st'[t] = "cancelled" \/ (trust /\ HumanUnblock(t))]_vars
=============================================================================
