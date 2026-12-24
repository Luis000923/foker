------------------------------- MODULE SyncTx -------------------------------
(***************************************************************************)
(* The journaled multi-file write of `foker sync`                          *)
(* (packages/cli/src/sync-transaction.ts), bounded model.                  *)
(*                                                                         *)
(* A transaction saves the previous contents, publishes a journal, stages   *)
(* the new contents next to the targets, marks the journal "committing" and *)
(* replaces one target at a time (a delete renames the target to a          *)
(* tombstone). Removing the journal is the commit point. A failure or a     *)
(* crash is undone from the evidence on disk: a temporary that still exists *)
(* or a missing tombstone mean "not attempted". A person can edit a target  *)
(* at any moment and never takes the lock.                                  *)
(* The lock is atomic here: FileLock.tla checks it.                         *)
(*                                                                         *)
(* Accepted limitation (no compare-and-swap in a filesystem): an edit that  *)
(* lands between the last comparison and the rename is overwritten. Window  *)
(* = TRUE allows it and must then violate EditKept.                         *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "agelock"     a lock older than one hour is taken from a live process  *)
(*                 (before the fix)                                         *)
(*   "nocompare"   the target is not compared before it is replaced         *)
(*   "blindrestore" the rollback restores without comparing                 *)
(*   "nopreserve"  an original that cannot be put back is dropped           *)
(*   "norecover"   the next sync does not look at the journal               *)
(*   "earlycommit" the journal is removed before the last target            *)
(*   "cleanfirst"  the evidence is deleted before the journal              *)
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
\* Contents: 1 the original; 10 + t the output of transaction t; 100 + e the edit number e.
Out(x, t) == IF t \in Deletes THEN Absent ELSE 10 + x
IsEdit(v) == v > 100
None == "none"
NoJournal == [st |-> "none", tx |-> 0, prev |-> [t \in Targets |-> Absent]]

VARIABLES
  cur,     \* content of each target
  journal, tmp, bak, tomb, \* on disk, of the transaction in the journal
  kept,    \* contents copied to .foker/backups
  lock, pc, tx, i, fail,   \* process: step, transaction, target at hand, undoing a failure
  base,    \* contents that the plan was computed from
  nextTx, faults, edits,
  expect,  \* ground truth: what each target must hold when nothing is in progress
  touched, \* targets that a person edited during the open transaction
  owed,    \* originals that must survive somewhere if the transaction is undone
  clobber  \* ground truth: a rename replaced an edit that nobody had read
vars == <<cur, journal, tmp, bak, tomb, kept, lock, pc, tx, i, fail, base, nextTx, faults, edits, expect, touched, owed, clobber>>
ghost == <<expect, touched, owed, clobber>>
art == <<tmp, bak, tomb>>
count == <<nextTx, faults, edits>>
N == Cardinality(Targets)

Orig(t) == IF t \in News THEN Absent ELSE 1
Init ==
  /\ cur = [t \in Targets |-> Orig(t)] /\ journal = NoJournal
  /\ tmp = {} /\ bak = [t \in Targets |-> Absent] /\ tomb = [t \in Targets |-> Absent] /\ kept = {}
  /\ lock = None /\ pc = [p \in Procs |-> "idle"] /\ tx = [p \in Procs |-> 0] /\ i = [p \in Procs |-> 0]
  /\ fail = [p \in Procs |-> FALSE] /\ base = [p \in Procs |-> [t \in Targets |-> Absent]]
  /\ nextTx = 1 /\ faults = 0 /\ edits = 0
  /\ expect = [t \in Targets |-> Orig(t)] /\ touched = {} /\ owed = {} /\ clobber = FALSE

Go(p, x) == pc' = [pc EXCEPT ![p] = x]
New(p, t) == Out(journal.tx, t)
Prev(t) == journal.prev[t]

\* The plan reads the targets without the lock.
Plan(p) ==
  /\ pc[p] = "idle" /\ nextTx <= MaxTx /\ nextTx' = nextTx + 1
  /\ tx' = [tx EXCEPT ![p] = nextTx] /\ base' = [base EXCEPT ![p] = cur] /\ fail' = [fail EXCEPT ![p] = FALSE]
  /\ i' = [i EXCEPT ![p] = 0]
  /\ Go(p, "lock") /\ UNCHANGED <<cur, journal, art, kept, lock, faults, edits, ghost>>
\* Somebody runs sync once more after an interruption: with a journal on disk it only recovers.
Retry(p) ==
  /\ pc[p] = "idle" /\ nextTx > MaxTx /\ journal.st # "none"
  /\ tx' = [tx EXCEPT ![p] = 0] /\ fail' = [fail EXCEPT ![p] = FALSE] /\ i' = [i EXCEPT ![p] = 0]
  /\ Go(p, "lock") /\ UNCHANGED <<cur, journal, art, kept, lock, base, count, ghost>>
\* A busy lock ends the command (waitMs 0).
Lock(p) ==
  /\ pc[p] = "lock"
  /\ IF Variant = "refuse" /\ journal.st # "none" THEN Go(p, "idle") /\ UNCHANGED <<lock, i>>
     ELSE IF lock = None \/ (Variant = "agelock" /\ lock # p)
       THEN /\ lock' = p
            /\ Go(p, IF journal.st = "none" \/ Variant = "norecover" THEN "validate" ELSE "rollback")
            /\ i' = [i EXCEPT ![p] = N]
       ELSE Go(p, "idle") /\ UNCHANGED <<lock, i>>
  /\ UNCHANGED <<cur, journal, art, kept, tx, fail, base, count, ghost>>

\* Nothing was written yet: a target that differs from the plan ends the command.
Validate(p) ==
  /\ pc[p] = "validate"
  /\ IF tx[p] # 0 /\ cur = base[p] THEN Go(p, "journal") /\ touched' = {} ELSE Go(p, "unlock") /\ UNCHANGED touched
  /\ UNCHANGED <<cur, journal, art, kept, lock, tx, i, fail, base, count, expect, owed, clobber>>
\* Backups first, then the journal that names them (one atomic rename).
Publish(p) ==
  /\ pc[p] = "journal"
  /\ bak' = [t \in Targets |-> IF t \in Deletes THEN Absent ELSE base[p][t]]
  /\ journal' = IF Variant = "nojournal" THEN journal ELSE [st |-> "staging", tx |-> tx[p], prev |-> base[p]]
  \* Evidence is named after its transaction: what an older one left behind is never taken for its own.
  /\ tmp' = {} /\ tomb' = [t \in Targets |-> Absent]
  /\ i' = [i EXCEPT ![p] = 1] /\ Go(p, "stage")
  /\ UNCHANGED <<cur, kept, lock, tx, fail, base, count, ghost>>
Stage(p) ==
  /\ pc[p] = "stage"
  /\ IF i[p] <= N
       THEN /\ tmp' = IF i[p] \in Deletes THEN tmp ELSE tmp \cup {i[p]}
            /\ i' = [i EXCEPT ![p] = @ + 1] /\ UNCHANGED <<pc, journal>>
       ELSE /\ journal' = IF Variant = "nojournal" THEN journal ELSE [journal EXCEPT !.st = "committing"]
            /\ i' = [i EXCEPT ![p] = 1] /\ Go(p, "compare") /\ UNCHANGED tmp
  /\ UNCHANGED <<cur, bak, tomb, kept, lock, tx, fail, base, count, ghost>>
Compare(p) ==
  /\ pc[p] = "compare"
  /\ IF i[p] > N \/ (Variant = "earlycommit" /\ i[p] = N) THEN Go(p, IF Variant = "cleanfirst" THEN "rclean" ELSE "commit") /\ UNCHANGED <<i, fail>>
     ELSE IF cur[i[p]] = base[p][i[p]] \/ Variant = "nocompare" THEN Go(p, "replace") /\ UNCHANGED <<i, fail>>
     ELSE Go(p, "rollback") /\ i' = [i EXCEPT ![p] = N] /\ fail' = [fail EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<cur, journal, art, kept, lock, tx, base, count, ghost>>
Replace(p) ==
  /\ pc[p] = "replace"
  /\ LET t == i[p] IN
       /\ clobber' = (clobber \/ (IsEdit(cur[t]) /\ cur[t] # base[p][t]))
       /\ cur' = [cur EXCEPT ![t] = Out(tx[p], t)]
       /\ IF t \in Deletes THEN tomb' = [tomb EXCEPT ![t] = cur[t]] /\ UNCHANGED tmp
                           ELSE tmp' = tmp \ {t} /\ UNCHANGED tomb
       /\ i' = [i EXCEPT ![p] = @ + 1]
  /\ Go(p, IF Variant = "earlycommit" /\ i[p] = N THEN "clean" ELSE "compare")
  /\ UNCHANGED <<journal, bak, kept, lock, tx, fail, base, count, expect, touched, owed>>
\* rm journal.json: from here on the new contents are the truth.
Commit(p) ==
  /\ pc[p] = "commit" /\ journal' = NoJournal
  /\ expect' = [t \in Targets |-> IF t \in touched THEN expect[t] ELSE Out(tx[p], t)]
  /\ owed' = {}
  /\ Go(p, IF Variant = "earlycommit" /\ i[p] = N THEN "replace" ELSE "clean")
  /\ UNCHANGED <<cur, art, kept, lock, tx, i, fail, base, count, touched, clobber>>

-----------------------------------------------------------------------------
(* rollbackEntries(), for a failure of this run and for the journal of a killed one *)
Keep(v) == IF v = Absent \/ Variant = "nopreserve" THEN kept ELSE kept \cup {v}
Rollback(p) ==
  /\ pc[p] = "rollback"
  /\ LET t == i[p] IN
     IF t = 0 \/ journal.st = "staging" \/ journal.st = "none"
       THEN Go(p, "rdone") /\ UNCHANGED <<cur, tomb, kept, i>>
     ELSE IF t \in Deletes
       THEN /\ IF tomb[t] = Absent THEN UNCHANGED <<cur, tomb, kept>>
               ELSE IF cur[t] # Absent THEN kept' = Keep(tomb[t]) /\ UNCHANGED <<cur, tomb>>
               ELSE cur' = [cur EXCEPT ![t] = tomb[t]] /\ tomb' = [tomb EXCEPT ![t] = Absent] /\ UNCHANGED kept
            /\ i' = [i EXCEPT ![p] = @ - 1] /\ UNCHANGED pc
     ELSE IF t \in tmp THEN i' = [i EXCEPT ![p] = @ - 1] /\ UNCHANGED <<cur, tomb, kept, pc>>
     ELSE IF cur[t] = New(p, t) \/ Variant = "blindrestore"
       THEN Go(p, "restore") /\ UNCHANGED <<cur, tomb, kept, i>>
     ELSE /\ kept' = IF cur[t] # Prev(t) THEN Keep(bak[t]) ELSE kept
          /\ i' = [i EXCEPT ![p] = @ - 1] /\ UNCHANGED <<cur, tomb, pc>>
  /\ UNCHANGED <<journal, tmp, bak, lock, tx, fail, base, count, ghost>>
\* rename of the staged restore, or rm of a file that did not exist before
Restore(p) ==
  /\ pc[p] = "restore"
  /\ LET t == i[p] IN
       /\ clobber' = (clobber \/ (IsEdit(cur[t]) /\ cur[t] # Prev(t)))
       /\ cur' = [cur EXCEPT ![t] = bak[t]]
  /\ i' = [i EXCEPT ![p] = @ - 1] /\ Go(p, "rollback")
  /\ UNCHANGED <<journal, art, kept, lock, tx, fail, base, count, expect, touched, owed>>
\* Only in the variant "cleanfirst".
RClean(p) ==
  /\ pc[p] = "rclean" /\ tmp' = {} /\ tomb' = [t \in Targets |-> Absent] /\ bak' = [t \in Targets |-> Absent]
  /\ Go(p, "commit") /\ UNCHANGED <<cur, journal, kept, lock, tx, i, fail, base, count, ghost>>
RDone(p) ==
  /\ pc[p] = "rdone" /\ journal' = NoJournal
  /\ Go(p, "clean") /\ fail' = [fail EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<cur, art, kept, lock, tx, i, base, count, ghost>>
\* Temporaries, tombstones and backups go after the journal.
Clean(p) ==
  /\ pc[p] = "clean" /\ tmp' = {} /\ tomb' = [t \in Targets |-> Absent] /\ bak' = [t \in Targets |-> Absent]
  /\ Go(p, "unlock") /\ UNCHANGED <<cur, journal, kept, lock, tx, i, fail, base, count, ghost>>
Unlock(p) ==
  /\ pc[p] = "unlock" /\ lock' = (IF lock = p THEN None ELSE lock) /\ Go(p, "idle")
  /\ UNCHANGED <<cur, journal, art, kept, tx, i, fail, base, count, ghost>>

-----------------------------------------------------------------------------
Crash(p) ==
  /\ pc[p] \notin {"idle", "lock"} /\ faults < MaxFaults /\ faults' = faults + 1
  /\ lock' = (IF lock = p THEN None ELSE lock) /\ Go(p, "idle")
  /\ UNCHANGED <<cur, journal, art, kept, tx, i, fail, base, nextTx, edits, ghost>>
\* A step fails (disk full, permissions) and the process undoes its own work.
Fail(p) ==
  /\ pc[p] \in {"stage", "replace"} /\ faults < MaxFaults /\ faults' = faults + 1
  /\ Go(p, "rollback") /\ i' = [i EXCEPT ![p] = N]
  /\ UNCHANGED <<cur, journal, art, kept, lock, tx, fail, base, nextTx, edits, ghost>>
Racing(t) == \E p \in Procs : pc[p] \in {"replace", "restore"} /\ i[p] = t
Edit(t) ==
  /\ edits < MaxEdits /\ edits' = edits + 1 /\ (Window \/ ~Racing(t))
  /\ cur' = [cur EXCEPT ![t] = 101 + edits] /\ expect' = [expect EXCEPT ![t] = 101 + edits]
  /\ touched' = touched \cup {t}
  \* The person replaced the output of an open transaction and never saw the original.
  /\ owed' = IF journal.st = "committing" /\ cur[t] = Out(journal.tx, t) /\ cur[t] # Prev(t) /\ Prev(t) # Absent
               THEN owed \cup {Prev(t)} ELSE owed
  /\ UNCHANGED <<journal, art, kept, lock, pc, tx, i, fail, base, nextTx, faults, clobber>>

Quiet == lock = None /\ journal.st = "none"
Done == nextTx > MaxTx /\ (\A p \in Procs : pc[p] = "idle") /\ UNCHANGED vars
Step(p) == \/ Lock(p) \/ Validate(p) \/ Publish(p) \/ Stage(p) \/ Compare(p) \/ Replace(p) \/ Commit(p)
           \/ Rollback(p) \/ Restore(p) \/ RClean(p) \/ RDone(p) \/ Clean(p) \/ Unlock(p)
Next == \/ \E p \in Procs : Plan(p) \/ Retry(p) \/ Step(p) \/ Crash(p) \/ Fail(p)
        \/ \E t \in Targets : Edit(t)
        \/ Done
Spec == Init /\ [][Next]_vars
\* Fair: a live process runs on, and somebody runs sync again after an interruption.
LiveSpec == Spec /\ \A p \in Procs : WF_vars(Step(p)) /\ WF_vars(Plan(p)) /\ WF_vars(Retry(p))
Symmetry == Permutations(Procs)
-----------------------------------------------------------------------------
TypeOK == /\ journal.st \in {"none", "staging", "committing"} /\ tmp \subseteq Targets
          /\ \A p \in Procs : i[p] \in 0..(N + 1)
InTx(p) == pc[p] \notin {"idle", "lock"}
MutualExclusion == \A p, q \in Procs : InTx(p) /\ InTx(q) => p = q
\* When nothing is in progress every target holds the whole result of the last committed sync, or the edit of a person.
AllOrNothing == Quiet => cur = expect
\* An edit that no plan had read is never replaced.
EditKept == ~clobber
\* The original of a target that could not be put back is kept in .foker/backups.
OriginalsKept == Quiet => owed \subseteq kept
\* Nothing changes before the journal says "committing".
StagingIsHarmless == journal.st = "staging" => cur = expect
\* Every change to a target can be undone: a published journal covers it.
JournalCoversChanges == cur # expect => journal.st = "committing"
\* An interrupted sync is always recovered by a later one.
InterruptedIsRecovered == (journal.st # "none") ~> (journal.st = "none")

WitnessCommitted == ~(Quiet /\ \A t \in Targets : cur[t] = Out(1, t))
WitnessHalfApplied == ~(lock = None /\ journal.st = "committing" /\ \E t, u \in Targets : cur[t] = Out(journal.tx, t) /\ cur[u] = Prev(u) /\ Prev(u) # Out(journal.tx, u))
WitnessRestored == ~(\E p \in Procs : pc[p] = "restore" /\ ~fail[p])
WitnessPreserved == kept = {}
WitnessEditDuring == ~(touched # {} /\ journal.st = "committing")
=============================================================================
