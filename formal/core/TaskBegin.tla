----------------------------- MODULE TaskBegin -----------------------------
(***************************************************************************)
(* Creating a task (TaskStore.begin, list and recover in                   *)
(* packages/engine/src/tasks/index.ts and journal.ts), bounded model.      *)
(*                                                                         *)
(* begin() runs under begin.lock: it looks for a task with the same client  *)
(* token and, if there is none, writes the first transaction of a new task: *)
(* intent, ledger event, record, anchor, removal of the intent. Other       *)
(* commands list the tasks at any time; for every task they find they take  *)
(* the lock of the task and recover its journal. A later transition (here a *)
(* cancel) also writes the anchor. Any process can be killed at any step;   *)
(* the locks of a killed process are recovered (FileLock.tla).              *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "nolock"   begin writes without the lock of the task (before the fix,  *)
(*              together with "hidden")                                     *)
(*   "hidden"   a task whose creation was cut before its record existed is   *)
(*              not listed nor recovered (before the fix)                   *)
(*   "notoken"  begin does not look for the client token                    *)
(*   "nobeginlock" the token is looked up without begin.lock                 *)
(*   "forget"      recovery drops an intent without reading the ledger      *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Creators,  \* processes that run begin with the same client token
          Readers,   \* processes that list or change tasks
          Slots,     \* task ids; begin takes a new one
          MaxRuns,   \* commands in one behaviour
          MaxCrash,
          Variant

Procs == Creators \cup Readers
None == "none"

VARIABLES
  intent,   \* slot -> none | torn | begin | cancel
  ledger,   \* slot -> number of complete events: 0, 1 (begin) or 2 (cancel)
  record,   \* slot -> last event that the record shows (0: no file)
  anchor,   \* slot -> last event that the anchor names
  beginLock, taskLock,
  used,     \* slots given to a begin
  pc, slot, todo, after, \* process: step, task at hand, tasks still to visit, where to go after the visits
  runs, crashes,
  answered, \* slots that a begin returned as the task of the token
  failed    \* a command failed with an internal error (ENOENT while closing the transaction)
vars == <<intent, ledger, record, anchor, beginLock, taskLock, used, pc, slot, todo, after, runs, crashes, answered, failed>>
files == <<intent, ledger, record, anchor>>
rest == <<used, runs, crashes, answered, failed>>

Init ==
  /\ intent = [s \in Slots |-> None] /\ ledger = [s \in Slots |-> 0]
  /\ record = [s \in Slots |-> 0] /\ anchor = [s \in Slots |-> 0]
  /\ beginLock = None /\ taskLock = [s \in Slots |-> None]
  /\ used = {} /\ pc = [p \in Procs |-> "idle"] /\ slot = [p \in Procs |-> None]
  /\ todo = [p \in Procs |-> {}] /\ after = [p \in Procs |-> "end"]
  /\ runs = 0 /\ crashes = 0 /\ answered = {} /\ failed = FALSE

Go(p, x) == pc' = [pc EXCEPT ![p] = x]

\* What a directory listing finds: the records and, after the fix, the intents of tasks without a record.
Found == {s \in Slots : record[s] > 0 \/ (Variant \notin {"hidden", "nolock"} /\ intent[s] # None)}

-----------------------------------------------------------------------------
(* begin *)
BeginLock(p) ==
  /\ p \in Creators /\ pc[p] = "idle" /\ runs < MaxRuns /\ runs' = runs + 1
  /\ IF Variant = "nobeginlock" THEN UNCHANGED beginLock ELSE beginLock = None /\ beginLock' = p
  /\ Go(p, "names") /\ after' = [after EXCEPT ![p] = "lookup"]
  /\ UNCHANGED <<files, taskLock, used, slot, todo, crashes, answered, failed>>

\* list(): the names first, then one task after the other.
Names(p) ==
  /\ pc[p] = "names" /\ todo' = [todo EXCEPT ![p] = Found] /\ Go(p, "visit")
  /\ UNCHANGED <<files, beginLock, taskLock, slot, after, rest>>

Visit(p) ==
  /\ pc[p] = "visit"
  /\ IF todo[p] = {}
       THEN Go(p, after[p]) /\ UNCHANGED <<taskLock, slot, todo>>
       ELSE \E s \in todo[p] :
              /\ taskLock[s] = None /\ taskLock' = [taskLock EXCEPT ![s] = p]
              /\ slot' = [slot EXCEPT ![p] = s] /\ todo' = [todo EXCEPT ![p] = @ \ {s}]
              /\ Go(p, "recover")
  /\ UNCHANGED <<files, beginLock, after, rest>>

\* recoverTaskJournal(): decide from the ledger, then write the record, the anchor and remove the intent.
EventOf(s) == IF intent[s] = "cancel" THEN 2 ELSE 1
Recover(p) ==
  /\ pc[p] = "recover"
  /\ LET s == slot[p] IN
       Go(p, IF intent[s] = None THEN "visited"
             ELSE IF intent[s] # "torn" /\ ledger[s] = EventOf(s) /\ Variant # "forget" THEN "rrecord" ELSE "rclose")
  /\ UNCHANGED <<files, beginLock, taskLock, slot, todo, after, rest>>
RRecord(p) ==
  /\ pc[p] = "rrecord" /\ record' = [record EXCEPT ![slot[p]] = ledger[slot[p]]] /\ Go(p, "ranchor")
  /\ UNCHANGED <<intent, ledger, anchor, beginLock, taskLock, slot, todo, after, rest>>
RAnchor(p) ==
  /\ pc[p] = "ranchor" /\ anchor' = [anchor EXCEPT ![slot[p]] = ledger[slot[p]]] /\ Go(p, "rclose")
  /\ UNCHANGED <<intent, ledger, record, beginLock, taskLock, slot, todo, after, rest>>
\* unlink of a file that is gone fails (ENOENT).
Close(p, next) ==
  LET s == slot[p] IN
  /\ intent' = [intent EXCEPT ![s] = None]
  /\ IF intent[s] = None THEN failed' = TRUE /\ Go(p, "abort") ELSE UNCHANGED failed /\ Go(p, next)
  /\ UNCHANGED <<ledger, record, anchor, beginLock, taskLock, slot, todo, after, used, runs, crashes, answered>>
RClose(p) == pc[p] = "rclose" /\ Close(p, "visited")

\* The visit is over: a reader may also cancel the task under the same lock.
Visited(p) ==
  /\ pc[p] = "visited"
  /\ \/ /\ taskLock' = [taskLock EXCEPT ![slot[p]] = None] /\ Go(p, "visit") /\ UNCHANGED after
     \/ /\ p \in Readers /\ record[slot[p]] = 1 /\ Go(p, "intent") /\ UNCHANGED <<taskLock, after>>
  /\ UNCHANGED <<files, beginLock, slot, todo, rest>>

Lookup(p) ==
  /\ pc[p] = "lookup"
  /\ LET mine == {s \in Slots : record[s] > 0} IN
       IF mine # {} /\ Variant # "notoken"
         THEN \E s \in mine : answered' = answered \cup {s} /\ Go(p, "end") /\ UNCHANGED <<used, slot, taskLock>>
         ELSE \E s \in Slots \ used :
                /\ used' = used \cup {s} /\ slot' = [slot EXCEPT ![p] = s]
                /\ IF Variant = "nolock" THEN UNCHANGED taskLock ELSE taskLock' = [taskLock EXCEPT ![s] = p]
                /\ Go(p, "intent") /\ UNCHANGED answered
  /\ UNCHANGED <<files, beginLock, todo, after, runs, crashes, failed>>

-----------------------------------------------------------------------------
(* writeTaskTransaction(), used by begin and by the cancel of a reader *)
Kind(p) == IF p \in Creators THEN "begin" ELSE "cancel"
Num(p) == IF p \in Creators THEN 1 ELSE 2
Intent(p) ==
  /\ pc[p] = "intent" /\ intent' = [intent EXCEPT ![slot[p]] = Kind(p)] /\ Go(p, "append")
  /\ UNCHANGED <<ledger, record, anchor, beginLock, taskLock, slot, todo, after, rest>>
Append1(p) ==
  /\ pc[p] = "append" /\ ledger' = [ledger EXCEPT ![slot[p]] = @ + 1] /\ Go(p, "record")
  /\ UNCHANGED <<intent, record, anchor, beginLock, taskLock, slot, todo, after, rest>>
Record(p) ==
  /\ pc[p] = "record" /\ record' = [record EXCEPT ![slot[p]] = Num(p)] /\ Go(p, "anchor")
  /\ UNCHANGED <<intent, ledger, anchor, beginLock, taskLock, slot, todo, after, rest>>
Anchor(p) ==
  /\ pc[p] = "anchor" /\ anchor' = [anchor EXCEPT ![slot[p]] = Num(p)] /\ Go(p, "close")
  /\ UNCHANGED <<intent, ledger, record, beginLock, taskLock, slot, todo, after, rest>>
CloseTxn(p) == pc[p] = "close" /\ Close(p, "written")
Written(p) ==
  /\ pc[p] = "written"
  /\ answered' = IF p \in Creators THEN answered \cup {slot[p]} ELSE answered
  /\ taskLock' = [s \in Slots |-> IF taskLock[s] = p THEN None ELSE taskLock[s]]
  /\ Go(p, IF p \in Creators THEN "end" ELSE "visit")
  /\ UNCHANGED <<files, beginLock, slot, todo, after, used, runs, crashes, failed>>

ReaderStart(p) ==
  /\ p \in Readers /\ pc[p] = "idle" /\ runs < MaxRuns /\ runs' = runs + 1 /\ Go(p, "names")
  /\ after' = [after EXCEPT ![p] = "end"]
  /\ UNCHANGED <<files, beginLock, taskLock, used, slot, todo, crashes, answered, failed>>

Release(p) ==
  /\ beginLock' = IF beginLock = p THEN None ELSE beginLock
  /\ taskLock' = [s \in Slots |-> IF taskLock[s] = p THEN None ELSE taskLock[s]]
  /\ slot' = [slot EXCEPT ![p] = None] /\ todo' = [todo EXCEPT ![p] = {}]
  /\ after' = [after EXCEPT ![p] = "end"] /\ Go(p, "idle")
End(p) == pc[p] \in {"end", "abort"} /\ Release(p) /\ UNCHANGED <<files, rest>>

\* Killed. A cut while the intent is written leaves it incomplete: it was never synced and nothing else was done.
Crash(p) ==
  /\ pc[p] # "idle" /\ crashes < MaxCrash /\ crashes' = crashes + 1
  /\ \/ UNCHANGED intent
     \/ pc[p] = "intent" /\ intent' = [intent EXCEPT ![slot[p]] = "torn"]
  /\ Release(p) /\ UNCHANGED <<ledger, record, anchor, used, runs, answered, failed>>

Quiet == \A p \in Procs : pc[p] = "idle"
Done == Quiet /\ runs = MaxRuns /\ UNCHANGED vars

Step(p) == \/ Names(p) \/ Visit(p) \/ Recover(p) \/ RRecord(p) \/ RAnchor(p) \/ RClose(p) \/ Visited(p)
           \/ Lookup(p) \/ Intent(p) \/ Append1(p) \/ Record(p) \/ Anchor(p) \/ CloseTxn(p) \/ Written(p) \/ End(p)
Next == \/ \E p \in Procs : BeginLock(p) \/ ReaderStart(p) \/ Step(p) \/ Crash(p)
        \/ Done
Spec == Init /\ [][Next]_vars
\* Fair: a live process runs on, and the person retries the begin. Crashes are bounded and never fair.
LiveSpec == Spec /\ \A p \in Procs : SF_vars(Step(p)) /\ SF_vars(BeginLock(p))
Symmetry == Permutations(Creators) \cup Permutations(Readers) \cup Permutations(Slots)
-----------------------------------------------------------------------------
TypeOK == /\ intent \in [Slots -> {None, "torn", "begin", "cancel"}]
          /\ \A s \in Slots : ledger[s] \in 0..2 /\ record[s] \in 0..2 /\ anchor[s] \in 0..2
Committed == {s \in Slots : ledger[s] > 0}
\* One client token, one task: also when the first attempt was cut anywhere.
OneTaskPerToken == Cardinality({s \in Slots : record[s] > 0}) <= 1 /\ Cardinality(answered) <= 1
\* The ledger is the only truth: a task in it is visible, or its journal is still there and a command will find it.
CommittedIsReachable == \A s \in Committed : record[s] > 0 \/ intent[s] # None
CommittedIsFound == Quiet => \A s \in Committed : s \in Found
\* Without a pending journal the three files agree, so no later command reads an old anchor.
FilesAgree == \A s \in Slots :
  (intent[s] = None /\ taskLock[s] = None /\ (\A p \in Procs : slot[p] # s \/ pc[p] \in {"idle", "end", "abort"}))
     => record[s] = ledger[s] /\ anchor[s] = ledger[s]
\* No command fails because another one closed its transaction.
NoStolenJournal == ~failed
\* Somebody that retries the begin gets the task.
BeginAnswers == (runs > 0 /\ \E p \in Creators : pc[p] = "names") ~> (answered # {} \/ crashes > 0)

WitnessRolledForward == ~(\E p \in Procs : pc[p] = "rrecord" /\ record[slot[p]] = 0)
WitnessRolledBack == ~(\E p \in Procs : pc[p] = "rclose" /\ ledger[slot[p]] = 0)
WitnessTornIntent == ~(\E s \in Slots : intent[s] = "torn")
WitnessRetryFinds == ~(crashes > 0 /\ answered # {} /\ Cardinality(used) = 1 /\ \E p \in Creators : pc[p] = "end")
=============================================================================
