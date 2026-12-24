------------------------------ MODULE TaskTxn ------------------------------
(***************************************************************************)
(* Transitions of one task: the write-ahead journal, signed authorizations  *)
(* and their consumption (packages/engine/src/tasks/journal.ts, index.ts    *)
(* applyHuman, tasks/recover.ts, authz/replay.ts, integrity/approval.ts).   *)
(*                                                                         *)
(* A transition writes: intent, ledger event (the commit point), record,    *)
(* anchor, and removes the intent. An approval signed by a person binds the *)
(* ledger version and the validated content; it is spent through a marker   *)
(* created exclusively BEFORE the transition and closed after it. Every     *)
(* write is a step. A process can be killed at any step, a write can fail   *)
(* without killing it, the last write can be cut in half, a person can edit *)
(* the content or revoke the identity at any moment.                        *)
(* The task lock is atomic here: FileLock.tla checks it.                    *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "blindabort"   a failed operation is always recorded as aborted, also  *)
(*                  when its event reached the ledger (before the fix)      *)
(*   "nomarker"     the challenge is not spent before the transition, and   *)
(*                  the ledger version is not compared                      *)
(*   "latemarker"   the marker is written after the transition, not before   *)
(*   "noversion"    the signed ledger version is not compared               *)
(*   "nocontent"    the content is not compared with the signed one         *)
(*   "norevoke"     the identity is checked only before waiting             *)
(*   "expired"      the expiry is not checked                               *)
(*   "norecover"    the next command does not recover the journal           *)
(*   "forward"      recovery always completes the intent, also when the     *)
(*                  authorization was revoked meanwhile                    *)
(*   "keeptorn"     recovery leaves the half-written event in the ledger    *)
(*   "recordfirst"  the record is written before the event                  *)
(*   "nolock"      the commands do not take the task lock                   *)
(*   "overcut"     undoing a torn intent also cuts a committed event        *)
(*   "stucktorn"   a torn intent stops every command                        *)
(*   "openmarker"  recovery never closes an open marker                     *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Procs, Challenges, MaxEvents, MaxFaults, MaxEdits, Variant

None == "none"
NoIntent == [to |-> "-", ch |-> None, content |-> 0]
Torn == [to |-> "torn", ch |-> None, content |-> 0]
Unsigned == [len |-> 0, content |-> 0, to |-> "-"]
VARIABLES
  intent,  \* NoIntent, Torn or the event being written
  ledger,  \* sequence of events [to, ch, content]
  tail,    \* the last line of the ledger is incomplete
  record, anchor, \* number of events that each file shows
  content, \* version of the files of the task
  sealed,  \* content version that the current evidence validated
  issued,  \* challenge -> Unsigned or [len, content, to] it was signed for
  expired, \* challenges whose time passed
  marker,  \* challenge -> none | consuming | applied | aborted | invalidated
  revoked, \* the signing identity was revoked
  lock, pc, op, ch, seenId, \* process: step, transition, challenge, identity check made before the lock
  faults, edits,
  badUse   \* ground truth: an approval was applied that should not have been
vars == <<intent, ledger, tail, record, anchor, content, sealed, issued, expired, marker, revoked,
          lock, pc, op, ch, seenId, faults, edits, badUse>>
disk == <<intent, ledger, tail, record, anchor>>
auth == <<issued, expired, revoked>>
local == <<op, ch, seenId>>

\* The task exists and waits for an approval of content 0 (TaskBegin.tla checks how it is created).
Init ==
  /\ intent = NoIntent /\ tail = FALSE
  /\ ledger = <<[to |-> "AWAIT", ch |-> None, content |-> 0]>> /\ record = 1 /\ anchor = 1
  /\ content = 0 /\ sealed = 0
  /\ issued = [c \in Challenges |-> Unsigned] /\ expired = {}
  /\ marker = [c \in Challenges |-> None] /\ revoked = FALSE
  /\ lock = None /\ pc = [p \in Procs |-> "idle"] /\ op = [p \in Procs |-> None]
  /\ ch = [p \in Procs |-> None] /\ seenId = [p \in Procs |-> FALSE]
  /\ faults = 0 /\ edits = 0 /\ badUse = FALSE

State == ledger[Len(ledger)].to
RecState == ledger[record].to   \* what a command reads: the record
Go(p, x) == pc' = [pc EXCEPT ![p] = x]
InLedger(c) == \E i \in 1..Len(ledger) : ledger[i].ch = c

-----------------------------------------------------------------------------
(* People *)
Sign(c) ==
  /\ issued[c] = Unsigned /\ State = "AWAIT" /\ intent = NoIntent /\ ~revoked
  \* The person approves, or rejects: the task then works again and can ask for another approval.
  /\ \E to \in {"DONE", "RUNNING"} : issued' = [issued EXCEPT ![c] = [len |-> Len(ledger), content |-> sealed, to |-> to]]
  /\ UNCHANGED <<disk, content, sealed, expired, marker, revoked, lock, pc, local, faults, edits, badUse>>
Expire(c) ==
  /\ issued[c] # Unsigned /\ c \notin expired /\ expired' = expired \cup {c}
  /\ UNCHANGED <<disk, content, sealed, issued, marker, revoked, lock, pc, local, faults, edits, badUse>>
Withdraw(c) ==   \* invalidate(): the same exclusive marker, without any lock
  /\ issued[c] # Unsigned /\ marker[c] = None /\ marker' = [marker EXCEPT ![c] = "invalidated"]
  /\ UNCHANGED <<disk, content, sealed, auth, lock, pc, local, faults, edits, badUse>>
\* The revocation takes registry.lock, which an approval holds together with the task lock.
Revoke ==
  /\ ~revoked /\ lock = None /\ revoked' = TRUE
  /\ UNCHANGED <<disk, content, sealed, issued, expired, marker, lock, pc, local, faults, edits, badUse>>
Edit ==
  /\ edits < MaxEdits /\ edits' = edits + 1 /\ content' = 1 - content  \* also back to what it was
  /\ UNCHANGED <<disk, sealed, auth, marker, lock, pc, local, faults, badUse>>

-----------------------------------------------------------------------------
(* Commands *)
Start(p) ==
  /\ pc[p] = "idle"
  /\ \/ \E c \in Challenges : issued[c] # Unsigned /\ op' = [op EXCEPT ![p] = "approve"] /\ ch' = [ch EXCEPT ![p] = c]
     \/ \E o \in {"submit", "cancel", "status"} : op' = [op EXCEPT ![p] = o] /\ ch' = [ch EXCEPT ![p] = None]
  /\ seenId' = [seenId EXCEPT ![p] = ~revoked] /\ Go(p, "lock")
  /\ UNCHANGED <<disk, content, sealed, auth, marker, lock, faults, edits, badUse>>
Lock(p) ==
  /\ pc[p] = "lock" /\ (lock = None \/ Variant = "nolock") /\ lock' = p
  /\ Go(p, IF Variant = "norecover" THEN "decide" ELSE "recover")
  /\ UNCHANGED <<disk, content, sealed, auth, marker, local, faults, edits, badUse>>

\* recoverTaskJournal()
Recover(p) ==
  /\ pc[p] = "recover"
  /\ IF intent = NoIntent THEN Go(p, "decide") /\ UNCHANGED <<ledger, tail, badUse>>
     ELSE /\ tail' = (tail /\ Variant = "keeptorn")
          /\ LET committed == intent # Torn /\ ledger[Len(ledger)] = intent IN
             IF intent # Torn /\ ~committed /\ Variant = "forward"
               THEN /\ ledger' = Append(ledger, intent) /\ Go(p, "rrecord")
                    /\ badUse' = (badUse \/ (intent.ch # None /\ revoked))
               ELSE /\ ledger' = IF Variant = "overcut" /\ intent = Torn /\ Len(ledger) > 1
                                    THEN SubSeq(ledger, 1, Len(ledger) - 1) ELSE ledger
                    /\ UNCHANGED badUse
                    /\ Go(p, IF Variant = "stucktorn" /\ intent = Torn THEN "unlock"
                             ELSE IF committed THEN "rrecord" ELSE "rclose")
  /\ UNCHANGED <<intent, record, anchor, content, sealed, auth, marker, lock, local, faults, edits>>
RRecord(p) ==
  /\ pc[p] = "rrecord" /\ record' = Len(ledger) /\ Go(p, "ranchor")
  /\ UNCHANGED <<intent, ledger, tail, anchor, content, sealed, auth, marker, lock, local, faults, edits, badUse>>
RAnchor(p) ==
  /\ pc[p] = "ranchor" /\ anchor' = Len(ledger) /\ Go(p, "rclose")
  /\ UNCHANGED <<intent, ledger, tail, record, content, sealed, auth, marker, lock, local, faults, edits, badUse>>
RClose(p) ==
  /\ pc[p] = "rclose" /\ intent' = NoIntent /\ Go(p, "decide")
  /\ UNCHANGED <<ledger, tail, record, anchor, content, sealed, auth, marker, lock, local, faults, edits, badUse>>

\* recover.ts: a "consuming" marker is closed with what the ledger says, under the task lock.
Settle(p) ==
  /\ pc[p] = "decide" /\ op[p] = "status" /\ Variant # "openmarker"
  /\ \E c \in Challenges :
       /\ marker[c] = "consuming"
       /\ marker' = [marker EXCEPT ![c] = IF InLedger(c) THEN "applied" ELSE "aborted"]
  /\ UNCHANGED <<disk, content, sealed, auth, lock, pc, local, faults, edits, badUse>>

\* The candidate changed after the validation: nothing is approved and the task runs again (approval.ts).
Allowed(p) ==
  LET c == ch[p] IN
  /\ RecState = "AWAIT" /\ (Variant = "nocontent" \/ content = sealed)
  /\ (Variant \in {"nomarker", "latemarker"} \/ marker[c] = None)
  /\ (Variant \in {"noversion", "nomarker"} \/ issued[c].len = Len(ledger))
  /\ (Variant = "nocontent" \/ issued[c].content = sealed)
  /\ (Variant = "expired" \/ c \notin expired)
  /\ (IF Variant = "norevoke" THEN seenId[p] ELSE ~revoked)
Decide(p) ==
  /\ pc[p] = "decide" /\ Len(ledger) < MaxEvents
  /\ \/ /\ op[p] = "approve" /\ Allowed(p) /\ UNCHANGED sealed
        /\ Go(p, IF Variant \in {"nomarker", "latemarker"} THEN "intent" ELSE "marker") /\ UNCHANGED op
     \/ /\ op[p] = "approve" /\ RecState = "AWAIT" /\ content # sealed /\ Variant # "nocontent"
        /\ op' = [op EXCEPT ![p] = "reopen"] /\ Go(p, "intent") /\ UNCHANGED sealed
     \/ /\ op[p] = "submit" /\ RecState = "RUNNING" /\ sealed' = content /\ Go(p, "intent") /\ UNCHANGED op
     \/ /\ op[p] = "cancel" /\ RecState \in {"RUNNING", "AWAIT"} /\ Go(p, "intent") /\ UNCHANGED <<op, sealed>>
  /\ UNCHANGED <<disk, content, auth, marker, lock, ch, seenId, faults, edits, badUse>>
Refuse(p) ==
  /\ pc[p] = "decide"
  /\ Go(p, "unlock")
  /\ UNCHANGED <<disk, content, sealed, auth, marker, lock, local, faults, edits, badUse>>

\* createMarker(): O_EXCL. Withdraw may have won since the check.
Marker(p) ==
  /\ pc[p] = "marker"
  /\ IF marker[ch[p]] = None
       THEN marker' = [marker EXCEPT ![ch[p]] = "consuming"] /\ Go(p, "intent")
       ELSE UNCHANGED marker /\ Go(p, "unlock")
  /\ UNCHANGED <<disk, content, sealed, auth, lock, local, faults, edits, badUse>>

To(p) == CASE op[p] = "approve" -> issued[ch[p]].to [] op[p] = "cancel" -> "CANCELLED"
           [] op[p] = "reopen" -> "RUNNING" [] OTHER -> "AWAIT"
\* The event names what was validated, not what is on disk now.
Event(p) == [to |-> To(p), ch |-> IF op[p] = "approve" THEN ch[p] ELSE None, content |-> sealed]
Intent(p) ==
  /\ pc[p] = "intent" /\ intent' = Event(p) /\ Go(p, IF Variant = "recordfirst" THEN "record" ELSE "append")
  /\ UNCHANGED <<ledger, tail, record, anchor, content, sealed, auth, marker, lock, local, faults, edits, badUse>>
AppendEvent(p) ==
  /\ pc[p] = "append" /\ ledger' = Append(ledger, Event(p))
  \* Ground truth, from what the person signed.
  /\ badUse' = (badUse \/ (op[p] = "approve" /\
                 (\/ InLedger(ch[p]) \/ issued[ch[p]].len # Len(ledger) \/ issued[ch[p]].content # sealed
                  \/ revoked \/ marker[ch[p]] = "invalidated")))
  /\ Go(p, IF Variant = "recordfirst" THEN "anchor" ELSE "record")
  /\ UNCHANGED <<intent, tail, record, anchor, content, sealed, auth, marker, lock, local, faults, edits>>
Record(p) ==
  /\ pc[p] = "record" /\ record' = IF Variant = "recordfirst" THEN Len(ledger) + 1 ELSE Len(ledger)
  /\ Go(p, IF Variant = "recordfirst" THEN "append" ELSE "anchor")
  /\ UNCHANGED <<intent, ledger, tail, anchor, content, sealed, auth, marker, lock, local, faults, edits, badUse>>
Anchor(p) ==
  /\ pc[p] = "anchor" /\ anchor' = Len(ledger) /\ Go(p, "close")
  /\ UNCHANGED <<intent, ledger, tail, record, content, sealed, auth, marker, lock, local, faults, edits, badUse>>
Close(p) ==
  /\ pc[p] = "close" /\ intent' = NoIntent /\ Go(p, IF op[p] = "approve" THEN "settle" ELSE "unlock")
  /\ UNCHANGED <<ledger, tail, record, anchor, content, sealed, auth, marker, lock, local, faults, edits, badUse>>
MarkApplied(p) ==
  /\ pc[p] = "settle"
  /\ marker' = IF Variant = "nomarker" THEN marker ELSE [marker EXCEPT ![ch[p]] = "applied"]
  /\ Go(p, "unlock")
  /\ UNCHANGED <<disk, content, sealed, auth, lock, local, faults, edits, badUse>>
Unlock(p) ==
  /\ pc[p] = "unlock" /\ lock' = None /\ Go(p, "idle")
  /\ op' = [op EXCEPT ![p] = None] /\ ch' = [ch EXCEPT ![p] = None] /\ seenId' = [seenId EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<disk, content, sealed, auth, marker, faults, edits, badUse>>

-----------------------------------------------------------------------------
(* Faults *)
Writing == {"marker", "intent", "append", "record", "anchor", "close"}
Half(p) == \* what a cut write leaves
  \/ UNCHANGED <<intent, tail>>
  \/ pc[p] = "intent" /\ intent' = Torn /\ UNCHANGED tail
  \/ pc[p] = "append" /\ tail' = TRUE /\ UNCHANGED intent
Crash(p) ==
  /\ pc[p] \notin {"idle", "lock"} /\ faults < MaxFaults /\ faults' = faults + 1
  /\ Half(p) /\ lock' = None /\ Go(p, "idle")
  /\ op' = [op EXCEPT ![p] = None] /\ ch' = [ch EXCEPT ![p] = None] /\ seenId' = [seenId EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<ledger, record, anchor, content, sealed, auth, marker, edits, badUse>>
\* A write fails (disk full) and the process goes on: consume() closes the marker in its catch.
Fail(p) ==
  /\ pc[p] \in Writing /\ faults < MaxFaults /\ faults' = faults + 1 /\ Half(p)
  /\ Go(p, IF op[p] = "approve" /\ pc[p] # "marker" /\ Variant \notin {"nomarker", "latemarker"} THEN "caught" ELSE "unlock")
  /\ UNCHANGED <<ledger, record, anchor, content, sealed, auth, marker, lock, local, edits, badUse>>
\* The fix reads the ledger to know what happened; if it cannot, the marker stays "consuming".
Caught(p) ==
  /\ pc[p] = "caught" /\ Go(p, "unlock")
  /\ \/ marker' = [marker EXCEPT ![ch[p]] = IF InLedger(ch[p]) /\ Variant # "blindabort" THEN "applied" ELSE "aborted"]
     \/ UNCHANGED marker
  /\ UNCHANGED <<disk, content, sealed, auth, lock, local, faults, edits, badUse>>

Step(p) == \/ Lock(p) \/ Recover(p) \/ RRecord(p) \/ RAnchor(p) \/ RClose(p) \/ Decide(p) \/ Refuse(p) \/ Marker(p)
           \/ Intent(p) \/ AppendEvent(p) \/ Record(p) \/ Anchor(p) \/ Close(p) \/ MarkApplied(p) \/ Unlock(p) \/ Caught(p)
People == Edit \/ Revoke \/ \E c \in Challenges : Sign(c) \/ Expire(c) \/ Withdraw(c)
Next == People \/ \E p \in Procs : Start(p) \/ Step(p) \/ Settle(p) \/ Crash(p) \/ Fail(p)
Spec == Init /\ [][Next]_vars
\* Fair: a live process runs on and somebody runs `foker status` or `foker recover` again. Faults and people are not.
LiveSpec == Spec /\ \A p \in Procs : /\ WF_vars(Step(p)) /\ SF_vars(Settle(p))
                                     /\ WF_vars(Start(p)) /\ SF_vars(Start(p) /\ op'[p] = "status")
Symmetry == Permutations(Procs) \cup Permutations(Challenges)
-----------------------------------------------------------------------------
TypeOK == /\ record \in 1..MaxEvents /\ anchor \in 1..MaxEvents /\ Len(ledger) \in 1..MaxEvents
          /\ marker \in [Challenges -> {None, "consuming", "applied", "aborted", "invalidated"}]
\* The ledger is a legal history: nothing follows a final state, also after faults.
LegalHistory == \A i \in 1..(Len(ledger) - 1) :
  /\ ledger[i].to \notin {"DONE", "CANCELLED"}
  /\ ledger[i + 1].to = "AWAIT" => ledger[i].to = "RUNNING"
  /\ ledger[i + 1].to \in {"DONE", "RUNNING"} => ledger[i].to = "AWAIT"
\* After recovery every command decides on files that agree: no half transition is ever visible.
DecidesOnAgreement == \A p \in Procs : pc[p] = "decide" => (record = Len(ledger) /\ anchor = Len(ledger) /\ ~tail /\ intent = NoIntent)
\* The ledger is ahead of or equal to the other files: it is the only commit point.
LedgerFirst == record <= Len(ledger) /\ anchor <= Len(ledger)
\* Without an open journal nothing is half done.
NoSilentDamage == intent = NoIntent => (record = Len(ledger) /\ anchor = Len(ledger) /\ ~tail)
\* An authorization is applied at most once.
SingleUse == \A c \in Challenges : Cardinality({i \in 1..Len(ledger) : ledger[i].ch = c}) <= 1
\* It is applied only to the state and content that the person signed, not revoked nor withdrawn.
OnlyWhatWasSigned == ~badUse
\* An approval is spent before it has any effect.
SpentBeforeEffect == \A c \in Challenges : InLedger(c) => marker[c] # None
\* A closed marker tells the truth about the ledger.
MarkerTruthful == \A c \in Challenges : /\ marker[c] = "aborted" => ~InLedger(c)
                                        /\ marker[c] = "applied" => InLedger(c)
\* The ledger only grows.
LedgerAppendOnly == [][Len(ledger') >= Len(ledger) /\ SubSeq(ledger', 1, Len(ledger)) = ledger]_vars
\* An expired approval starts no transition.
NoExpiredStart == [][\A p \in Procs : (pc[p] = "decide" /\ op[p] = "approve" /\ pc'[p] \in {"marker", "intent"} /\ op'[p] = "approve")
                       => ch[p] \notin expired]_vars
\* An approval starts only while the files are the ones that were validated.
ApprovedIsCurrent == [][\A p \in Procs : (pc[p] = "decide" /\ op[p] = "approve" /\ pc'[p] \in {"marker", "intent"} /\ op'[p] = "approve")
                          => content = sealed]_vars
\* An interrupted transition is always finished or undone, and an interrupted consumption is closed.
JournalSettles == (intent # NoIntent) ~> (intent = NoIntent)
MarkerSettles == \A c \in Challenges : (marker[c] = "consuming") ~> (marker[c] # "consuming")

WitnessRollForward == ~(\E p \in Procs : pc[p] = "rrecord" /\ record < Len(ledger))
WitnessRollBack == ~(\E p \in Procs : pc[p] = "rclose" /\ intent # Torn /\ intent # ledger[Len(ledger)])
WitnessTornTail == ~tail
WitnessTornIntent == intent # Torn
WitnessApproved == State # "DONE"
WitnessRefusedReplay == ~(\E p \in Procs : pc[p] = "decide" /\ op[p] = "approve" /\ marker[ch[p]] = "aborted")
WitnessReopened == ~(\E i \in 1..Len(ledger) : ledger[i].to = "RUNNING")
WitnessFailedAfterCommit == ~(\E p \in Procs : pc[p] = "caught" /\ InLedger(ch[p]))
=============================================================================
