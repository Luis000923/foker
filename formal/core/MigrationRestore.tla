--------------------------- MODULE MigrationRestore ---------------------------
(***************************************************************************)
(* The recoverable states of the workspace of a migration                   *)
(* (packages/autofoker/src/migration/recover.ts), bounded model.            *)
(*                                                                         *)
(* A checkpoint is a list of files with the hash of each content; the       *)
(* contents are stored apart, once. A restore saves what there is, writes   *)
(* a journal, changes the files one by one, reads everything again, gives   *)
(* back as new tasks the finished work that the files lost, and removes     *)
(* the journal. Any command can be cut at any write (killed, or without     *)
(* disk) and run again; somebody else can edit the files at any moment.     *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:              *)
(*   "latetasks"  the journal goes before the tasks are written (before)     *)
(*   "listfirst"  the list of a checkpoint is written before its contents   *)
(*   "dropcontent" pruning removes the contents before the lists            *)
(*   "forgetsaved" pruning does not look at the journal                     *)
(*   "nosave"     a restore does not save what there is                     *)
(*   "overwrite"  a restore writes over what somebody else changed          *)
(*   "trust"      a restore says that it is complete without reading again   *)
(*   "nodamage"   the contents are not checked before the first change      *)
(*   "noheal"     a repeated restore does not look at the contents of the     *)
(*                state before it (before)                                   *)
(*   "abort"      a restore stops at the first file that somebody changed     *)
(*   "stuck"      a restore with a conflict keeps the journal               *)
(* Assumption: nobody edits a file between the check of that file and its   *)
(* rename; the file system gives no way to exclude it.                      *)
(* Bounded model checking of a design, not a proof of the TypeScript code.  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Procs, Files, MaxCp, Keep, MaxRuns, MaxCrash, MaxEdit, MaxDamage, Variant

\* Contents of a file. 1: as copied. 2: as developed. 3: by somebody else.
Absent == 0
Contents == 0..3
Ids == 1..MaxCp
NoList == [f |-> [x \in Files |-> Absent], done |-> FALSE, ok |-> FALSE]
NoJournal == [target |-> 0, saved |-> 0]
Idle == "idle"

VARIABLES
  tree,     \* files of the workspace
  lists,    \* id -> list of a checkpoint; ok: it exists
  blobs,    \* contents that the store has
  journal,
  done,     \* the ledger says that the work of an increment is finished: it made the contents 2
  redo,     \* its work is again in the ledger, as a new task
  lock, pc, want, save, seen, \* process: step, checkpoint wanted, checkpoint saved, what it read
  runs, crashes, edits, damages,
  taken,    \* ground truth: a restore removed finished work from the files
  answer,   \* ground truth: last answer of a restore: none | complete | false (it said complete and it was not)
  lost      \* ground truth: a content of somebody else was destroyed without a copy
vars == <<tree, lists, blobs, journal, done, redo, lock, pc, want, save, seen, runs, crashes, edits, damages, taken, answer, lost>>
disk == <<tree, lists, blobs, journal, done, redo>>
bounds == <<runs, crashes, edits, damages>>
truth == <<taken, answer, lost>>
mine == <<want, save, seen>>

Init ==
  /\ tree = [x \in Files |-> 1]
  /\ lists = [i \in Ids |-> IF i = 1 THEN [f |-> [x \in Files |-> 1], done |-> FALSE, ok |-> TRUE] ELSE NoList]
  /\ blobs = {1} /\ journal = NoJournal /\ done = FALSE /\ redo = FALSE
  /\ lock = Idle /\ pc = [p \in Procs |-> Idle]
  /\ want = [p \in Procs |-> 0] /\ save = [p \in Procs |-> 0] /\ seen = [p \in Procs |-> [x \in Files |-> Absent]]
  /\ runs = 0 /\ crashes = 0 /\ edits = 0 /\ damages = 0
  /\ taken = FALSE /\ answer = "none" /\ lost = FALSE

Go(p, x) == pc' = [pc EXCEPT ![p] = x]
Used(i) == {lists[i].f[x] : x \in Files} \ {Absent}
Listed == {i \in Ids : lists[i].ok}
Last == IF Listed = {} THEN 0 ELSE CHOOSE i \in Listed : \A j \in Listed : j <= i
Usable(i) == lists[i].ok /\ Used(i) \subseteq blobs

\* An agent finishes the increment: all its files at once, before anybody restores.
Develop ==
  /\ ~done /\ lock = Idle /\ journal = NoJournal /\ \A x \in Files : tree[x] = 1
  /\ tree' = [x \in Files |-> 2] /\ done' = TRUE
  /\ UNCHANGED <<lists, blobs, journal, redo, lock, pc, mine, bounds, truth>>
\* Somebody else writes a file, with no lock. A content that was only there is theirs to lose.
Edit(x) ==
  /\ edits < MaxEdit /\ edits' = edits + 1 /\ tree[x] # 3 /\ tree' = [tree EXCEPT ![x] = 3]
  /\ UNCHANGED <<lists, blobs, journal, done, redo, lock, pc, mine, runs, crashes, damages, truth>>
\* A content of the store is lost (bad disk, a person cleaning).
Damage(c) ==
  /\ damages < MaxDamage /\ c \in blobs /\ lock = Idle /\ damages' = damages + 1 /\ blobs' = blobs \ {c}
  /\ UNCHANGED <<tree, lists, journal, done, redo, lock, pc, mine, runs, crashes, edits, truth>>

-----------------------------------------------------------------------------
Start(p) ==
  /\ pc[p] = Idle /\ runs < MaxRuns /\ lock = Idle /\ runs' = runs + 1 /\ lock' = p
  /\ \/ /\ journal = NoJournal /\ Last < MaxCp \* createCheckpoint refuses while a restore is pending
        /\ want' = [want EXCEPT ![p] = 0] /\ seen' = [seen EXCEPT ![p] = tree] /\ Go(p, "contents") /\ UNCHANGED save
     \/ \E i \in Listed :
          /\ journal.target \in {0, i} /\ (journal # NoJournal \/ Last < MaxCp)
          /\ (Usable(i) \/ Variant = "nodamage")
          /\ want' = [want EXCEPT ![p] = i]
          /\ IF journal # NoJournal
               THEN /\ save' = [save EXCEPT ![p] = journal.saved] /\ Go(p, IF Variant = "noheal" THEN "apply" ELSE "heal")
                    /\ seen' = [seen EXCEPT ![p] = lists[journal.saved].f]
               ELSE /\ UNCHANGED save /\ seen' = [seen EXCEPT ![p] = tree]
                    /\ Go(p, IF Variant = "nosave" THEN "journal" ELSE "contents")
  /\ UNCHANGED <<disk, crashes, edits, damages, truth>>

\* write(): the contents one by one, then the list.
Contents1(p) ==
  /\ pc[p] = "contents"
  /\ LET missing == {seen[p][x] : x \in Files} \ (blobs \cup {Absent}) IN
       IF missing = {} \/ Variant = "listfirst" THEN Go(p, "list") /\ UNCHANGED <<blobs, lock>>
       ELSE \E c \in missing :
              \* The file changed while it was copied: the command ends with an error.
              IF \E x \in Files : tree[x] = c THEN blobs' = blobs \cup {c} /\ UNCHANGED <<pc, lock>>
              ELSE Go(p, Idle) /\ lock' = Idle /\ UNCHANGED blobs
  /\ UNCHANGED <<tree, lists, journal, done, redo, mine, bounds, truth>>
List(p) ==
  /\ pc[p] = "list"
  /\ lists' = [lists EXCEPT ![Last + 1] = [f |-> seen[p], done |-> done /\ ~redo, ok |-> TRUE]]
  /\ save' = [save EXCEPT ![p] = Last + 1]
  /\ Go(p, IF Variant = "listfirst" THEN "after" ELSE IF want[p] = 0 THEN "prune" ELSE "journal")
  /\ UNCHANGED <<tree, blobs, journal, done, redo, lock, want, seen, bounds, truth>>
After(p) == \* only "listfirst"
  /\ pc[p] = "after" /\ blobs' = blobs \cup ({seen[p][x] : x \in Files} \ {Absent})
  /\ Go(p, IF want[p] = 0 THEN "prune" ELSE "journal")
  /\ UNCHANGED <<tree, lists, journal, done, redo, lock, mine, bounds, truth>>
Journal(p) ==
  /\ pc[p] = "journal" /\ journal' = [target |-> want[p], saved |-> save[p]] /\ Go(p, "apply")
  /\ UNCHANGED <<tree, lists, blobs, done, redo, lock, mine, bounds, truth>>

\* A repeated restore: what the way back lost and is still in its file is saved again.
Heal(p) ==
  /\ pc[p] = "heal" /\ Go(p, "apply")
  /\ blobs' = blobs \cup {seen[p][x] : x \in {y \in Files : tree[y] = seen[p][y] /\ tree[y] # Absent}}
  /\ UNCHANGED <<tree, lists, journal, done, redo, lock, mine, bounds, truth>>

\* One file at a time. A file that is neither the one saved nor the one wanted belongs to somebody else.
\* Neither is a file replaced when its content is not in the store: there would be no way back.
Pending(p) == {x \in Files : /\ tree[x] # lists[want[p]].f[x]
                             /\ \/ Variant = "overwrite"
                                \/ tree[x] = seen[p][x] /\ (tree[x] \in blobs \cup {Absent} \/ Variant = "noheal")}
Apply(p) ==
  /\ pc[p] = "apply"
  /\ IF Variant = "abort" /\ \E x \in Files : tree[x] \notin {seen[p][x], lists[want[p]].f[x]}
       THEN Go(p, Idle) /\ lock' = Idle /\ UNCHANGED <<tree, taken, lost>>
     ELSE IF Pending(p) = {} THEN Go(p, "verify") /\ UNCHANGED <<tree, taken, lost, lock>>
     ELSE \E x \in Pending(p) :
            LET c == lists[want[p]].f[x] IN
            IF c # Absent /\ c \notin blobs THEN Go(p, Idle) /\ lock' = Idle /\ UNCHANGED <<tree, taken, lost>>
            ELSE /\ tree' = [tree EXCEPT ![x] = c] /\ UNCHANGED <<pc, lock>>
                 /\ taken' = (taken \/ (tree[x] = 2 /\ done /\ ~redo /\ ~lists[want[p]].done))
                 /\ lost' = (lost \/ (tree[x] = 3 /\ 3 \notin blobs))
  /\ UNCHANGED <<lists, blobs, journal, done, redo, mine, bounds, answer>>
Verify(p) ==
  /\ pc[p] = "verify"
  /\ answer' = IF tree = lists[want[p]].f THEN "complete" ELSE IF Variant = "trust" THEN "false" ELSE "partial"
  /\ IF Variant = "stuck" /\ tree # lists[want[p]].f THEN Go(p, Idle) /\ lock' = Idle
     ELSE Go(p, IF Variant = "latetasks" THEN "forget" ELSE "tasks") /\ UNCHANGED lock
  /\ UNCHANGED <<disk, mine, bounds, taken, lost>>
Undone(p) == save[p] # 0 /\ lists[save[p]].done /\ ~lists[want[p]].done
Tasks(p) ==
  /\ pc[p] = "tasks" /\ redo' = (redo \/ Undone(p))
  /\ IF Variant = "latetasks" THEN Go(p, "prune") ELSE Go(p, "forget")
  /\ UNCHANGED <<tree, lists, blobs, journal, done, lock, mine, bounds, truth>>
Forget(p) ==
  /\ pc[p] = "forget" /\ journal' = NoJournal /\ Go(p, IF Variant = "latetasks" THEN "tasks" ELSE "prune")
  /\ UNCHANGED <<tree, lists, blobs, done, redo, lock, mine, bounds, truth>>

\* prune(): the lists first and then the contents that no list names. The journal is looked at because a restore that
\* was cut needs its two checkpoints; "forgetsaved" also prunes before the journal goes, as a new command would.
Old == {i \in Listed : Cardinality({j \in Listed : j > i}) >= Keep
                        /\ (Variant = "forgetsaved" \/ i \notin {journal.target, journal.saved})}
Prune(p) ==
  /\ pc[p] = "prune" \/ (Variant = "forgetsaved" /\ pc[p] = "apply" /\ Old # {})
  /\ IF Variant = "dropcontent"
       THEN LET kept == UNION {Used(i) : i \in Listed \ Old} IN
            /\ blobs' = blobs \cap kept /\ UNCHANGED lists /\ Go(p, "lists")
       ELSE IF Old # {}
              THEN \E i \in Old : lists' = [lists EXCEPT ![i] = NoList] /\ UNCHANGED <<blobs, pc>>
              ELSE blobs' = blobs \cap UNION {Used(i) : i \in Listed} /\ UNCHANGED lists /\ Go(p, "end")
  /\ UNCHANGED <<tree, journal, done, redo, lock, mine, bounds, truth>>
PruneLists(p) == \* only "dropcontent"
  /\ pc[p] = "lists" /\ lists' = [i \in Ids |-> IF i \in Old THEN NoList ELSE lists[i]] /\ Go(p, "end")
  /\ UNCHANGED <<tree, blobs, journal, done, redo, lock, mine, bounds, truth>>
End(p) ==
  /\ pc[p] = "end" /\ Go(p, Idle) /\ lock' = Idle
  /\ UNCHANGED <<disk, mine, bounds, truth>>
Crash(p) ==
  /\ pc[p] # Idle /\ crashes < MaxCrash /\ crashes' = crashes + 1 /\ Go(p, Idle) /\ lock' = Idle
  /\ UNCHANGED <<disk, mine, runs, edits, damages, truth>>

Quiet == \A p \in Procs : pc[p] = Idle
Done == Quiet /\ UNCHANGED vars
Step(p) == \/ Contents1(p) \/ List(p) \/ After(p) \/ Journal(p) \/ Heal(p) \/ Apply(p) \/ Verify(p) \/ Tasks(p) \/ Forget(p)
           \/ Prune(p) \/ PruneLists(p) \/ End(p)
Next == \/ \E p \in Procs : Start(p) \/ Step(p) \/ Crash(p)
        \/ Develop \/ (\E x \in Files : Edit(x)) \/ (\E c \in Contents : Damage(c)) \/ Done
Spec == Init /\ [][Next]_vars
\* Fair: a live process runs on, and the person repeats the restore that status names.
Repeat(p) == journal # NoJournal /\ Start(p)
LiveSpec == Spec /\ \A p \in Procs : WF_vars(Step(p)) /\ WF_vars(Repeat(p))
Symmetry == Permutations(Procs) \cup Permutations(Files)
-----------------------------------------------------------------------------
TypeOK ==
  /\ tree \in [Files -> Contents] /\ blobs \subseteq Contents /\ lock \in Procs \cup {Idle}
  /\ journal.target \in 0..MaxCp /\ journal.saved \in 0..MaxCp /\ answer \in {"none", "complete", "partial", "false"}
\* A checkpoint that is listed has all its contents, whatever was cut.
ListedIsWhole == damages = 0 => \A i \in Listed : Used(i) \subseteq blobs
\* A restore that was cut can be finished: its two checkpoints are there.
JournalIsUsable == journal # NoJournal => {journal.target, journal.saved} \subseteq Listed
\* "Complete" was read from the files.
CompleteIsTrue == answer # "false"
\* What somebody else wrote is in its file or in a checkpoint.
OthersKept == ~lost
\* Finished work that a restore took away is in the ledger again before the restore is over.
WorkIsGivenBack == (taken /\ journal = NoJournal /\ Quiet) => redo
\* Before the first change, everything that the restore needs was read.
NothingHalfDone == [][\A p \in Procs : (pc[p] = "apply" /\ pc'[p] = Idle) => (damages > 0 \/ crashes' > crashes)]_vars
CheckedBefore == [][\A p \in Procs : (pc[p] = Idle /\ pc'[p] # Idle /\ want'[p] # 0) => Usable(want'[p])]_vars
\* A restore that is not cut ends, also when it finds the changes of somebody else, and one that was cut ends when it
\* is repeated. The bound of the model may leave no run to repeat a cut one.
RestoreEnds == (journal # NoJournal) ~> (journal = NoJournal \/ (runs = MaxRuns /\ crashes > 0))

WitnessResumed == ~(\E p \in Procs : pc[p] = "apply" /\ crashes > 0 /\ journal # NoJournal)
WitnessConflict == answer # "partial"
WitnessGivenBack == ~redo
WitnessPruned == lists[1].ok
WitnessUndone == ~(answer = "complete" /\ \E p \in Procs : pc[p] = "verify" /\ want[p] > 1 /\ runs > 2)
===============================================================================
