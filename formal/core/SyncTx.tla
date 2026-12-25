------------------------------- MODULE SyncTx -------------------------------
(***************************************************************************)
(* The journaled multi-file write of `foker sync`                          *)
(* (packages/cli/src/sync-transaction.ts), bounded model.                  *)
(*                                                                         *)
(* A transaction publishes a journal, stages the new contents next to the   *)
(* targets, marks the journal "committing" and changes one target at a      *)
(* time: compare it, move the file aside, give the free name to the new     *)
(* file (never over another one) and compare what was moved. Writing        *)
(* "committed" in the journal is the commit point; what was moved aside is   *)
(* compared again and removed after it. A failure or a crash is undone from  *)
(* the evidence on disk with the same steps in the other direction.         *)
(* A person, an editor or an agent never takes the lock. At any moment it    *)
(* saves a target by its name (Edit) or through a handle that it opened      *)
(* before the file was moved (Late).                                        *)
(* The lock is atomic here: FileLock.tla checks it. Giving a file its name   *)
(* back is one step here and a link plus an unlink in the code: both names   *)
(* are the same file in between.                                            *)
(*                                                                         *)
(* Accepted limitation: a write through an old handle that lands between     *)
(* the last comparison of the moved file and its removal is lost. Window =   *)
(* TRUE allows it and must then violate EditKept.                            *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "agelock"     a lock older than one hour is taken from a live process  *)
(*                 (before the fix)                                         *)
(*   "overwrite"   the new file is renamed over the target after the last   *)
(*                 comparison (before the fix)                              *)
(*   "undoover"    the rollback renames the original over the target        *)
(*                 (before the fix)                                         *)
(*   "nocompare"   nothing is compared before the commit point              *)
(*   "nolook"      what was moved aside is removed without a last look       *)
(*   "nopreserve"  an original that cannot be put back is dropped           *)
(*   "norecover"   the next sync does not look at the journal               *)
(*   "earlycommit" the commit point comes before the last target            *)
(*   "cleanfirst"  the evidence is deleted before the commit point          *)
(*   "nojournal"   targets are replaced without a published journal         *)
(*   "refuse"      a journal left behind stops every later sync             *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS Procs,
          Targets,   \* 1..n, replaced in this order
          Deletes, News, \* targets that a sync deletes / that do not exist before
          MaxTx, MaxFaults, MaxEdits, Window, Variant
ASSUME Deletes \cap News = {} /\ Deletes \cup News \subseteq Targets

Absent == 0
\* Contents: t the original; 10 * x + t the output of transaction x; 100 + e the edit number e.
Out(x, t) == IF t \in Deletes THEN Absent ELSE 10 * x + t
None == "none"
NoJournal == [st |-> "none", tx |-> 0, prev |-> [t \in Targets |-> Absent]]
Nothing == [t \in Targets |-> Absent]

VARIABLES
  cur,     \* content of each target
  journal, tmp, old, aside, \* on disk, of the transaction in the journal: staged, moved aside by it, by its rollback
  kept,    \* contents in .foker/backups
  lock, pc, tx, i, fail,   \* process: step, transaction, target at hand, undoing a failure
  base,    \* contents that the plan was computed from
  nextTx, faults, edits,
  expect,  \* ground truth: what each target must hold when nothing is in progress
  touched, \* targets saved by their name during the open transaction
  owed,    \* originals that must survive somewhere if the transaction is undone
  live     \* ground truth: edits that nobody replaced knowing them
vars == <<cur, journal, tmp, old, aside, kept, lock, pc, tx, i, fail, base, nextTx, faults, edits, expect, touched, owed, live>>
ghost == <<expect, touched, owed, live>>
art == <<tmp, old, aside>>
count == <<nextTx, faults, edits>>
N == Cardinality(Targets)

Orig(t) == IF t \in News THEN Absent ELSE t
Init ==
  /\ cur = [t \in Targets |-> Orig(t)] /\ journal = NoJournal
  /\ tmp = {} /\ old = Nothing /\ aside = Nothing /\ kept = {}
  /\ lock = None /\ pc = [p \in Procs |-> "idle"] /\ tx = [p \in Procs |-> 0] /\ i = [p \in Procs |-> 0]
  /\ fail = [p \in Procs |-> FALSE] /\ base = [p \in Procs |-> Nothing]
  /\ nextTx = 1 /\ faults = 0 /\ edits = 0
  /\ expect = [t \in Targets |-> Orig(t)] /\ touched = {} /\ owed = {} /\ live = {}

Go(p, x) == pc' = [pc EXCEPT ![p] = x]
At(p, n) == i' = [i EXCEPT ![p] = n]
New(t) == Out(journal.tx, t)
Prev(t) == journal.prev[t]
Abort(p) == Go(p, "rollback") /\ At(p, N) /\ fail' = [fail EXCEPT ![p] = TRUE]

\* The plan reads the targets without the lock.
Plan(p) ==
  /\ pc[p] = "idle" /\ nextTx <= MaxTx /\ nextTx' = nextTx + 1
  /\ tx' = [tx EXCEPT ![p] = nextTx] /\ base' = [base EXCEPT ![p] = cur] /\ fail' = [fail EXCEPT ![p] = FALSE]
  /\ At(p, 0)
  /\ Go(p, "lock") /\ UNCHANGED <<cur, journal, art, kept, lock, faults, edits, ghost>>
\* Somebody runs sync once more after an interruption: with a journal on disk it only recovers.
Retry(p) ==
  /\ pc[p] = "idle" /\ nextTx > MaxTx /\ journal.st # "none"
  /\ tx' = [tx EXCEPT ![p] = 0] /\ fail' = [fail EXCEPT ![p] = FALSE] /\ At(p, 0)
  /\ Go(p, "lock") /\ UNCHANGED <<cur, journal, art, kept, lock, base, count, ghost>>
\* A busy lock ends the command (waitMs 0).
Decided == journal.st \in {"committed", "reverted"}
Lock(p) ==
  /\ pc[p] = "lock"
  /\ IF Variant = "refuse" /\ journal.st # "none" THEN Go(p, "idle") /\ UNCHANGED <<lock, i>>
     ELSE IF lock = None \/ (Variant = "agelock" /\ lock # p)
       THEN /\ lock' = p
            /\ Go(p, IF journal.st = "none" \/ Variant = "norecover" THEN "validate" ELSE IF Decided THEN "finish" ELSE "rollback")
            /\ At(p, IF Decided THEN 1 ELSE N)
       ELSE Go(p, "idle") /\ UNCHANGED <<lock, i>>
  /\ UNCHANGED <<cur, journal, art, kept, tx, fail, base, count, ghost>>

\* Nothing was written yet: a target that differs from the plan ends the command.
Validate(p) ==
  /\ pc[p] = "validate"
  /\ IF tx[p] # 0 /\ cur = base[p] THEN Go(p, "journal") /\ touched' = {} ELSE Go(p, "unlock") /\ UNCHANGED touched
  /\ UNCHANGED <<cur, journal, art, kept, lock, tx, i, fail, base, count, expect, owed, live>>
Publish(p) ==
  /\ pc[p] = "journal"
  /\ journal' = IF Variant = "nojournal" THEN journal ELSE [st |-> "staging", tx |-> tx[p], prev |-> base[p]]
  \* Evidence is named after its transaction: what an older one left behind is never taken for its own.
  /\ tmp' = {} /\ old' = Nothing /\ aside' = Nothing
  /\ At(p, 1) /\ Go(p, "stage")
  /\ UNCHANGED <<cur, kept, lock, tx, fail, base, count, ghost>>
Stage(p) ==
  /\ pc[p] = "stage"
  /\ IF i[p] <= N
       THEN /\ tmp' = IF i[p] \in Deletes THEN tmp ELSE tmp \cup {i[p]}
            /\ At(p, i[p] + 1) /\ UNCHANGED <<pc, journal>>
       ELSE /\ journal' = IF Variant = "nojournal" THEN journal ELSE [journal EXCEPT !.st = "committing"]
            /\ At(p, 1) /\ Go(p, "compare") /\ UNCHANGED tmp
  /\ UNCHANGED <<cur, old, aside, kept, lock, tx, fail, base, count, ghost>>

Same(p, v, t) == v = base[p][t] \/ Variant = "nocompare"
Compare(p) ==
  /\ pc[p] = "compare"
  /\ LET t == i[p] IN
     IF t > N \/ (Variant = "earlycommit" /\ t = N)
       THEN Go(p, IF Variant = "cleanfirst" THEN "early" ELSE "final") /\ UNCHANGED <<i, fail>>
     ELSE IF t \in Deletes /\ base[p][t] = Absent THEN At(p, t + 1) /\ UNCHANGED <<pc, fail>>
     ELSE IF ~Same(p, cur[t], t) THEN Abort(p)
     ELSE Go(p, IF Variant = "overwrite" THEN "over" ELSE IF base[p][t] = Absent THEN "place" ELSE "displace")
          /\ UNCHANGED <<i, fail>>
  /\ UNCHANGED <<cur, journal, art, kept, lock, tx, base, count, ghost>>
\* rename of the target to a free name: whatever it holds now is kept, seen or not.
Displace(p) ==
  /\ pc[p] = "displace"
  /\ LET t == i[p] IN
     /\ old' = [old EXCEPT ![t] = cur[t]] /\ cur' = [cur EXCEPT ![t] = Absent]
     /\ Go(p, IF t \in Deletes THEN "check" ELSE "place")
  /\ UNCHANGED <<journal, tmp, aside, kept, lock, tx, i, fail, base, count, ghost>>
\* link: fails when somebody took the name meanwhile.
Place(p) ==
  /\ pc[p] = "place"
  /\ LET t == i[p] IN
     IF cur[t] # Absent THEN Abort(p) /\ UNCHANGED <<cur, tmp>>
     ELSE cur' = [cur EXCEPT ![t] = Out(tx[p], t)] /\ tmp' = tmp \ {t} /\ Go(p, "check") /\ UNCHANGED <<i, fail>>
  /\ UNCHANGED <<journal, old, aside, kept, lock, tx, base, count, ghost>>
Check(p) ==
  /\ pc[p] = "check"
  /\ LET t == i[p] IN
     IF Same(p, old[t], t)
       THEN Go(p, IF Variant = "earlycommit" /\ t = N THEN "finish" ELSE "compare")
            /\ At(p, IF Variant = "earlycommit" /\ t = N THEN 1 ELSE t + 1) /\ UNCHANGED fail
       ELSE Abort(p)
  /\ UNCHANGED <<cur, journal, art, kept, lock, tx, base, count, ghost>>
\* Only in the variant "overwrite".
Over(p) ==
  /\ pc[p] = "over"
  /\ cur' = [cur EXCEPT ![i[p]] = Out(tx[p], i[p])] /\ old' = [old EXCEPT ![i[p]] = base[p][i[p]]] /\ tmp' = tmp \ {i[p]}
  /\ At(p, i[p] + 1) /\ Go(p, "compare")
  /\ UNCHANGED <<journal, aside, kept, lock, tx, fail, base, count, ghost>>
\* Every moved file once more, for the programs that still had it open.
Final(p) ==
  /\ pc[p] = "final"
  /\ IF \A t \in Targets : old[t] = Absent \/ Same(p, old[t], t) THEN Go(p, "commit") /\ UNCHANGED <<i, fail>> ELSE Abort(p)
  /\ UNCHANGED <<cur, journal, art, kept, lock, tx, base, count, ghost>>
\* The journal says "committed": from here on the new contents are the truth.
Commit(p) ==
  /\ pc[p] = "commit"
  /\ journal' = IF Variant = "nojournal" THEN journal ELSE [journal EXCEPT !.st = "committed"]
  /\ expect' = [t \in Targets |-> IF t \in touched THEN expect[t] ELSE Out(tx[p], t)]
  /\ owed' = {} /\ live' = live \ {base[p][t] : t \in Targets}
  /\ IF Variant = "earlycommit" /\ i[p] = N THEN Go(p, "displace") /\ UNCHANGED i ELSE Go(p, "finish") /\ At(p, 1)
  /\ UNCHANGED <<cur, art, kept, lock, tx, fail, base, count, touched>>

-----------------------------------------------------------------------------
(* rollbackEntries(), for a failure of this run and for the journal of a killed one *)
Keep(S) == kept \cup (IF Variant = "nopreserve" THEN {} ELSE S \ {Absent})
\* What existed is told from the journal: a person may have created a "new" file before the plan. A delete of a file
\* that does not exist has no entry.
Attempted(t) == IF Prev(t) = Absent THEN t \notin tmp \cup Deletes ELSE old[t] # Absent
NextTarget(p) == At(p, i[p] - 1) /\ Go(p, "rollback")
\* The name belongs to somebody else: the previous content goes to the backups.
Yield(p, t, more) == kept' = Keep({old[t]} \cup more) /\ old' = [old EXCEPT ![t] = Absent] /\ NextTarget(p)
Rollback(p) ==
  /\ pc[p] = "rollback"
  /\ LET t == i[p] IN
     IF t = 0 \/ journal.st # "committing" THEN Go(p, "revert") /\ UNCHANGED <<old, kept, i>>
     ELSE IF aside[t] # Absent THEN Go(p, "judge") /\ UNCHANGED <<old, kept, i>>
     ELSE IF ~Attempted(t) THEN NextTarget(p) /\ UNCHANGED <<old, kept>>
     ELSE IF t \in Deletes THEN Go(p, "putback") /\ UNCHANGED <<old, kept, i>>
     ELSE IF Variant = "undoover" /\ cur[t] = New(t) THEN Go(p, "undoover") /\ UNCHANGED <<old, kept, i>>
     ELSE IF cur[t] = New(t) THEN Go(p, "undo") /\ UNCHANGED <<old, kept, i>>
     ELSE IF cur[t] = Absent /\ t \in tmp THEN Go(p, "putback") /\ UNCHANGED <<old, kept, i>>
     ELSE IF cur[t] = Prev(t) THEN NextTarget(p) /\ UNCHANGED <<old, kept>>
     ELSE Yield(p, t, {})
  /\ UNCHANGED <<cur, journal, tmp, aside, lock, tx, fail, base, count, ghost>>
\* The new content is moved aside, and with it an edit that landed after the comparison.
Undo(p) ==
  /\ pc[p] = "undo"
  /\ aside' = [aside EXCEPT ![i[p]] = cur[i[p]]] /\ cur' = [cur EXCEPT ![i[p]] = Absent] /\ Go(p, "judge")
  /\ UNCHANGED <<journal, tmp, old, kept, lock, tx, i, fail, base, count, ghost>>
Judge(p) ==
  /\ pc[p] = "judge"
  /\ LET t == i[p] IN
     IF aside[t] = New(t) THEN Go(p, "putback") /\ UNCHANGED <<cur, old, aside, kept, i>>
     ELSE /\ cur' = IF cur[t] = Absent THEN [cur EXCEPT ![t] = aside[t]] ELSE cur
          /\ aside' = [aside EXCEPT ![t] = Absent]
          /\ Yield(p, t, IF cur[t] = Absent THEN {} ELSE {aside[t]})
  /\ UNCHANGED <<journal, tmp, lock, tx, fail, base, count, ghost>>
PutBack(p) ==
  /\ pc[p] = "putback"
  /\ LET t == i[p] IN
     IF cur[t] = Absent
       THEN cur' = [cur EXCEPT ![t] = old[t]] /\ old' = [old EXCEPT ![t] = Absent] /\ NextTarget(p) /\ UNCHANGED kept
     ELSE IF cur[t] = Prev(t) \/ Prev(t) = Absent THEN NextTarget(p) /\ UNCHANGED <<cur, old, kept>>
     ELSE Yield(p, t, {}) /\ UNCHANGED cur
  /\ UNCHANGED <<journal, tmp, aside, lock, tx, fail, base, count, ghost>>
\* Only in the variant "undoover".
UndoOver(p) ==
  /\ pc[p] = "undoover" /\ cur' = [cur EXCEPT ![i[p]] = old[i[p]]] /\ old' = [old EXCEPT ![i[p]] = Absent]
  /\ NextTarget(p) /\ UNCHANGED <<journal, tmp, aside, kept, lock, tx, fail, base, count, ghost>>
Revert(p) ==
  /\ pc[p] = "revert"
  /\ journal' = IF journal.st = "none" THEN journal ELSE [journal EXCEPT !.st = "reverted"]
  /\ Go(p, "finish") /\ At(p, 1)
  /\ UNCHANGED <<cur, art, kept, lock, tx, fail, base, count, ghost>>

-----------------------------------------------------------------------------
(* finish(): the outcome is decided, only leftovers remain *)
Known(t) == old[t] \in {Absent, Prev(t)} /\ aside[t] \in {Absent, New(t)}
Finish(p) ==
  /\ pc[p] = "finish"
  /\ LET t == i[p] IN
     IF t > N THEN Go(p, "rdone") /\ UNCHANGED <<old, aside, kept>>
     ELSE IF Known(t) \/ Variant \in {"nolook", "nojournal"} THEN Go(p, "drop") /\ UNCHANGED <<old, aside, kept>>
     ELSE /\ kept' = Keep({old[t], aside[t]} \ {Prev(t), New(t)}) /\ old' = [old EXCEPT ![t] = Absent]
          /\ aside' = [aside EXCEPT ![t] = Absent] /\ Go(p, "drop")
  /\ UNCHANGED <<cur, journal, tmp, lock, tx, i, fail, base, count, ghost>>
Drop(p) ==
  /\ pc[p] = "drop"
  /\ LET t == i[p] IN tmp' = tmp \ {t} /\ old' = [old EXCEPT ![t] = Absent] /\ aside' = [aside EXCEPT ![t] = Absent]
  /\ At(p, i[p] + 1) /\ Go(p, "finish")
  /\ UNCHANGED <<cur, journal, kept, lock, tx, fail, base, count, ghost>>
RDone(p) ==
  /\ pc[p] = "rdone" /\ journal' = NoJournal /\ Go(p, "unlock")
  /\ UNCHANGED <<cur, art, kept, lock, tx, i, fail, base, count, ghost>>
\* Only in the variant "cleanfirst".
Early(p) ==
  /\ pc[p] = "early" /\ tmp' = {} /\ old' = Nothing /\ Go(p, "commit")
  /\ UNCHANGED <<cur, journal, aside, kept, lock, tx, i, fail, base, count, ghost>>
Unlock(p) ==
  /\ pc[p] = "unlock" /\ lock' = (IF lock = p THEN None ELSE lock) /\ Go(p, "idle")
  /\ UNCHANGED <<cur, journal, art, kept, tx, i, fail, base, count, ghost>>

-----------------------------------------------------------------------------
Crash(p) ==
  /\ pc[p] \notin {"idle", "lock"} /\ faults < MaxFaults /\ faults' = faults + 1
  /\ lock' = (IF lock = p THEN None ELSE lock) /\ Go(p, "idle")
  /\ UNCHANGED <<cur, journal, art, kept, tx, i, fail, base, nextTx, edits, ghost>>
\* A step fails (disk full, permissions, a file held open on Windows) and the process undoes its own work.
Fail(p) ==
  /\ pc[p] \in {"stage", "displace", "place"} /\ faults < MaxFaults /\ faults' = faults + 1 /\ Abort(p)
  /\ UNCHANGED <<cur, journal, art, kept, lock, tx, base, nextTx, edits, ghost>>
E == 101 + edits
\* A save by name, in place or with a rename: possible at any moment, also while the name is free.
Edit(t) ==
  /\ edits < MaxEdits /\ edits' = edits + 1
  /\ cur' = [cur EXCEPT ![t] = E] /\ expect' = [expect EXCEPT ![t] = E]
  /\ touched' = touched \cup {t} /\ live' = (live \ {cur[t]}) \cup {E}
  \* The person replaced the output of an open transaction, or found no file, and never saw the original.
  /\ owed' = IF journal.st = "committing" /\ old[t] = Prev(t) /\ cur[t] \in {New(t), Absent} THEN owed \cup ({Prev(t)} \ {Absent}) ELSE owed
  /\ UNCHANGED <<journal, art, kept, lock, pc, tx, i, fail, base, nextTx, faults>>
\* A save through a handle opened before the file was moved.
Dropping(t) == \E p \in Procs : pc[p] = "drop" /\ i[p] = t
Late(t) ==
  /\ edits < MaxEdits /\ edits' = edits + 1 /\ (Window \/ ~Dropping(t))
  /\ \/ /\ old[t] # Absent /\ old' = [old EXCEPT ![t] = E] /\ UNCHANGED aside
        /\ live' = (live \ {old[t]}) \cup {E} /\ owed' = owed \ {old[t]}
        /\ expect' = IF journal.st = "committing" THEN [expect EXCEPT ![t] = E] ELSE expect
     \/ /\ aside[t] # Absent /\ aside' = [aside EXCEPT ![t] = E] /\ UNCHANGED <<old, owed>>
        /\ live' = (live \ {aside[t]}) \cup {E} /\ UNCHANGED expect
  /\ UNCHANGED <<cur, journal, tmp, kept, lock, pc, tx, i, fail, base, nextTx, faults, touched>>

Quiet == lock = None /\ journal.st = "none"
Done == nextTx > MaxTx /\ (\A p \in Procs : pc[p] = "idle") /\ UNCHANGED vars
Step(p) == \/ Lock(p) \/ Validate(p) \/ Publish(p) \/ Stage(p) \/ Compare(p) \/ Displace(p) \/ Place(p) \/ Check(p)
           \/ Over(p) \/ Final(p) \/ Commit(p) \/ Rollback(p) \/ Undo(p) \/ Judge(p) \/ PutBack(p) \/ UndoOver(p)
           \/ Revert(p) \/ Finish(p) \/ Drop(p) \/ RDone(p) \/ Early(p) \/ Unlock(p)
Next == \/ \E p \in Procs : Plan(p) \/ Retry(p) \/ Step(p) \/ Crash(p) \/ Fail(p)
        \/ \E t \in Targets : Edit(t) \/ Late(t)
        \/ Done
Spec == Init /\ [][Next]_vars
\* Fair: a live process runs on, and somebody runs sync again after an interruption.
LiveSpec == Spec /\ \A p \in Procs : WF_vars(Step(p)) /\ WF_vars(Plan(p)) /\ WF_vars(Retry(p))
Symmetry == Permutations(Procs)
-----------------------------------------------------------------------------
TypeOK == /\ journal.st \in {"none", "staging", "committing", "committed", "reverted"} /\ tmp \subseteq Targets
          /\ \A p \in Procs : i[p] \in 0..(N + 1)
InTx(p) == pc[p] \notin {"idle", "lock"}
MutualExclusion == \A p, q \in Procs : InTx(p) /\ InTx(q) => p = q
\* The target holds what it must, or one of the edits when a person made two at once.
Right(t) == cur[t] = expect[t] \/ cur[t] \in live
\* When nothing is in progress every target holds the whole result of the last committed sync, or the edit of a person.
AllOrNothing == Quiet => \A t \in Targets : Right(t)
OnDisk == kept \cup UNION {{cur[t], old[t], aside[t]} : t \in Targets}
\* An edit that no plan had read is never destroyed: it is in its file, or in a copy that the command names.
EditKept == live \subseteq OnDisk
\* When nothing is in progress it is in its file or in the backups, not under a temporary name.
NothingStranded == Quiet => live \subseteq kept \cup {cur[t] : t \in Targets}
\* The original of a target that could not be put back is kept in .foker/backups.
OriginalsKept == Quiet => owed \subseteq kept
\* Nothing changes before the journal says "committing".
StagingIsHarmless == journal.st = "staging" => \A t \in Targets : Right(t)
\* Every change to a target can be undone: a published journal covers it.
JournalCoversChanges == (\E t \in Targets : ~Right(t)) => journal.st = "committing"
\* An interrupted sync is always recovered by a later one.
InterruptedIsRecovered == (journal.st # "none") ~> (journal.st = "none")

WitnessCommitted == ~(Quiet /\ \A t \in Targets : cur[t] = Out(1, t))
WitnessHalfApplied == ~(lock = None /\ journal.st = "committing" /\ \E t, u \in Targets : cur[t] = New(t) /\ cur[u] = Prev(u) /\ Prev(u) # New(u))
WitnessRestored == ~(\E p \in Procs : pc[p] = "putback" /\ ~fail[p])
WitnessPreserved == kept = {}
WitnessEditInGap == ~(\E p \in Procs : pc[p] = "place" /\ cur[i[p]] > 100)
WitnessEditUnseen == ~(\E p \in Procs : pc[p] = "place" /\ old[i[p]] > 100 /\ old[i[p]] # base[p][i[p]])
WitnessLateKept == ~(journal.st = "committed" /\ \E e \in kept : e > 100)
=============================================================================
