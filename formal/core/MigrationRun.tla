---------------------------- MODULE MigrationRun ----------------------------
(***************************************************************************)
(* The life of a migration of `foker migrate`                              *)
(* (packages/autofoker/src/migration/run.ts), bounded model.               *)
(*                                                                         *)
(* The state of a migration has a copy in the original project (O) and,     *)
(* once started, another in the workspace (W); each folder has its own      *)
(* lock. start creates the workspace in steps; decide writes a decision of  *)
(* a person in the current copy; rollback closes the migration in both.     *)
(* Any command can be killed at any step and run again; a person can delete *)
(* the workspace. The current copy is the one of W while W exists.          *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "staleread"  rollback writes the copy it read before taking the lock   *)
(*                (before the fix)                                          *)
(*   "onecopy"    a rollback that was cut is taken as finished when it is   *)
(*                repeated, and only the current copy tells it (before)     *)
(*   "gitdir"     a workspace with a .git is taken as complete (before)     *)
(*   "losttasks"  the tasks that a cut start had created are not linked      *)
(*                (before)                                                  *)
(*   "staleitems" a workspace created again keeps the links to the tasks of  *)
(*                the deleted one and has no tasks (before)                  *)
(*   "wronghome"  a decision that waited for a start is saved in the copy    *)
(*                that is no longer the current one (before)                *)
(*   "duptasks"   a repeated start creates the tasks again                  *)
(*   "inplace"    the workspace is the original folder                      *)
(*   "reopen"      a start does not look at whether the migration was rolled back*)
(*   "leaklock"    a decision that is refused keeps the lock                *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Procs, MaxRuns, MaxCrash, MaxDelete, MaxDecide, Variant

None == "none"
\* A copy of the state. ws: the copy names the workspace; items: the increments are linked to tasks.
Copy(st, ws, items, dec) == [st |-> st, ws |-> ws, items |-> items, dec |-> dec]
Nothing == Copy("none", FALSE, FALSE, 0)

VARIABLES
  o, w,       \* the two copies
  tree,       \* workspace: none | partial (a .git and some files) | full
  tasks,      \* times that the tasks were created in the workspace
  lockO, lockW,
  pc, cmd, mem, \* process: step, command, copy in memory
  runs, crashes, deletes,
  origWritten, \* ground truth: a file of the original project was written
  closed,      \* ground truth: a rollback answered that the migration is closed
  decided,     \* ground truth: decisions that a command confirmed as saved
  aside        \* interrupted folders moved aside, never deleted
vars == <<o, w, tree, tasks, lockO, lockW, pc, cmd, mem, runs, crashes, deletes, origWritten, closed, decided, aside>>
work == <<tree, tasks, aside>>
bounds == <<runs, crashes, deletes>>
truth == <<origWritten, closed, decided>>

Init ==
  /\ o = Copy("planned", FALSE, FALSE, 0) /\ w = Nothing /\ tree = None /\ tasks = 0
  /\ lockO = None /\ lockW = None
  /\ pc = [p \in Procs |-> "idle"] /\ cmd = [p \in Procs |-> None] /\ mem = [p \in Procs |-> Nothing]
  /\ runs = 0 /\ crashes = 0 /\ deletes = 0
  /\ origWritten = FALSE /\ closed = FALSE /\ decided = 0 /\ aside = 0

Go(p, x) == pc' = [pc EXCEPT ![p] = x]
Exists == tree # None
Lost == o.ws /\ ~Exists
\* findMigration(): the workspace copy while it exists. After the fix, a rollback in either copy closes both.
Current ==
  LET c == IF Exists /\ o.ws /\ w.st # "none" THEN w ELSE o IN
  IF Variant # "onecopy" /\ (o.st = "rolled_back" \/ (Exists /\ w.st = "rolled_back")) THEN [c EXCEPT !.st = "rolled_back"] ELSE c
InW == Exists /\ o.ws /\ w.st # "none"

Start(p) ==
  /\ pc[p] = "idle" /\ runs < MaxRuns /\ runs' = runs + 1
  /\ \E c \in {"start", "rollback", "decide"} :
       /\ (c = "decide" => decided < MaxDecide)
       \* A decision chooses the folder before it waits for its lock.
       /\ cmd' = [cmd EXCEPT ![p] = IF c # "decide" THEN c ELSE IF InW THEN "decideW" ELSE "decideO"]
       /\ mem' = [mem EXCEPT ![p] = Current] \* read before any lock: used only by "staleread"
       /\ Go(p, IF c = "decide" THEN "dlock" ELSE "lockO")
  /\ UNCHANGED <<o, w, work, lockO, lockW, crashes, deletes, truth>>
LockO(p) ==
  /\ pc[p] = "lockO" /\ lockO = None /\ lockO' = p
  /\ Go(p, IF cmd[p] = "start" THEN "check" ELSE IF Variant \in {"staleread", "onecopy"} THEN "rbW" ELSE "rbO")
  /\ mem' = IF Variant = "onecopy" /\ cmd[p] = "rollback" THEN [mem EXCEPT ![p] = Current] ELSE mem
  /\ UNCHANGED <<o, w, work, lockW, cmd, bounds, truth>>

-----------------------------------------------------------------------------
(* startMigration(), under the lock of the original *)
Check(p) ==
  /\ pc[p] = "check"
  /\ LET c == Current IN
       /\ mem' = [mem EXCEPT ![p] = c]
       /\ Go(p, IF (c.st = "rolled_back" /\ Variant # "reopen") \/ (c.st = "started" /\ ~Lost) THEN "unlock" ELSE "starting")
  /\ UNCHANGED <<o, w, work, lockO, lockW, cmd, bounds, truth>>
Starting(p) ==
  /\ pc[p] = "starting"
  \* The tasks went away with the workspace: their links are not kept.
  /\ mem' = [mem EXCEPT ![p].st = "starting", ![p].ws = TRUE,
                        ![p].items = @ /\ (~Lost \/ Variant = "staleitems")]
  /\ o' = mem'[p]
  /\ Go(p, "tree")
  /\ UNCHANGED <<w, work, lockO, lockW, cmd, bounds, truth>>
\* git worktree add, or the copy: the folder and its .git appear before the files.
MakeTree(p) ==
  /\ pc[p] = "tree"
  /\ \/ /\ tree = None /\ tree' = "partial" /\ w' = Nothing /\ tasks' = 0 /\ UNCHANGED <<pc, aside>>
        /\ origWritten' = (origWritten \/ Variant = "inplace")
     \/ /\ tree = "partial" /\ Variant = "gitdir" /\ Go(p, "tasks") /\ UNCHANGED <<tree, w, tasks, aside, origWritten>>
     \/ /\ tree = "partial" /\ tree' = "full" /\ Go(p, "tasks") /\ UNCHANGED <<w, tasks, aside, origWritten>>
     \* What a cut start left half made is moved aside, never deleted, and made again.
     \/ /\ tree = "partial" /\ Variant # "gitdir" /\ aside < MaxCrash /\ aside' = aside + 1 /\ tree' = None
        /\ UNCHANGED <<pc, w, tasks, origWritten>>
     \/ /\ tree = "full" /\ Go(p, "tasks") /\ UNCHANGED <<tree, w, tasks, aside, origWritten>>
  /\ UNCHANGED <<o, lockO, lockW, cmd, mem, bounds, closed, decided>>
MakeTasks(p) ==
  /\ pc[p] = "tasks"
  /\ IF ~Exists THEN Go(p, "unlock") /\ UNCHANGED <<tasks, mem>> \* the folder went away: the command fails
     ELSE /\ Go(p, "saveW")
          /\ IF mem[p].items THEN UNCHANGED <<tasks, mem>>
             ELSE /\ tasks' = IF tasks = 0 \/ Variant = "duptasks" THEN tasks + 1 ELSE tasks
                  /\ mem' = [mem EXCEPT ![p].items = (tasks = 0 \/ Variant # "losttasks")]
  /\ UNCHANGED <<o, w, tree, aside, lockO, lockW, cmd, bounds, truth>>
SaveW(p) ==
  /\ pc[p] = "saveW"
  /\ IF ~Exists THEN Go(p, "unlock") /\ UNCHANGED <<w, mem>>
     ELSE mem' = [mem EXCEPT ![p].st = "started"] /\ w' = mem'[p] /\ Go(p, "saveO")
  /\ UNCHANGED <<o, work, lockO, lockW, cmd, bounds, truth>>
SaveO(p) ==
  /\ pc[p] = "saveO" /\ o' = mem[p] /\ Go(p, "unlock")
  /\ UNCHANGED <<w, work, lockO, lockW, cmd, mem, bounds, truth>>

-----------------------------------------------------------------------------
(* rollbackMigration(): the original first, then the workspace under its own lock *)
RbO(p) ==
  /\ pc[p] = "rbO" /\ o' = [o EXCEPT !.st = "rolled_back"] /\ lockO' = None
  /\ Go(p, IF InW THEN "rbLockW" ELSE "answer")
  /\ UNCHANGED <<w, work, lockW, cmd, mem, bounds, truth>>
RbLockW(p) ==
  /\ pc[p] = "rbLockW" /\ lockW = None /\ lockW' = p /\ Go(p, "rbW2")
  /\ UNCHANGED <<o, w, work, lockO, cmd, mem, bounds, truth>>
RbW2(p) ==
  /\ pc[p] = "rbW2" /\ w' = (IF Exists /\ w.st # "none" THEN [w EXCEPT !.st = "rolled_back"] ELSE w)
  /\ lockW' = None /\ Go(p, "answer")
  /\ UNCHANGED <<o, work, lockO, cmd, mem, bounds, truth>>
\* Before the fix: the copy in memory, to the workspace and then to the original.
RbW(p) ==
  /\ pc[p] = "rbW"
  /\ IF mem[p].st = "rolled_back" THEN Go(p, "answer") /\ UNCHANGED w
     ELSE w' = (IF Exists /\ mem[p].ws THEN [mem[p] EXCEPT !.st = "rolled_back"] ELSE w) /\ Go(p, "rbO1")
  /\ UNCHANGED <<o, work, lockO, lockW, cmd, mem, bounds, truth>>
RbO1(p) ==
  /\ pc[p] = "rbO1" /\ o' = [mem[p] EXCEPT !.st = "rolled_back"] /\ Go(p, "answer")
  /\ UNCHANGED <<w, work, lockO, lockW, cmd, mem, bounds, truth>>
Answer(p) ==
  /\ pc[p] = "answer" /\ closed' = TRUE /\ Go(p, "unlock")
  /\ UNCHANGED <<o, w, work, lockO, lockW, cmd, mem, bounds, origWritten, decided>>

-----------------------------------------------------------------------------
(* decide(): reads and writes the current copy under the lock of its folder *)
DLock(p) ==
  /\ pc[p] = "dlock"
  /\ IF cmd[p] = "decideW" THEN lockW = None /\ lockW' = p /\ UNCHANGED lockO ELSE lockO = None /\ lockO' = p /\ UNCHANGED lockW
  /\ Go(p, "dread")
  /\ UNCHANGED <<o, w, work, cmd, mem, bounds, truth>>
DRead(p) ==
  /\ pc[p] = "dread"
  /\ IF (lockW = p) # InW /\ Variant # "wronghome" THEN Go(p, IF Variant = "leaklock" THEN "idle" ELSE "unlock") /\ UNCHANGED mem \* the folder changed meanwhile: run it again
     ELSE mem' = [mem EXCEPT ![p] = Current] /\ Go(p, "dwrite")
  /\ UNCHANGED <<o, w, work, lockO, lockW, cmd, bounds, truth>>
DWrite(p) ==
  /\ pc[p] = "dwrite"
  /\ LET c == [mem[p] EXCEPT !.dec = @ + 1] IN
       IF lockW = p
         THEN IF Exists THEN w' = c /\ decided' = decided + 1 /\ UNCHANGED o ELSE UNCHANGED <<o, w, decided>>
         ELSE o' = c /\ decided' = decided + 1 /\ UNCHANGED w
  /\ Go(p, "unlock")
  /\ UNCHANGED <<work, lockO, lockW, cmd, mem, bounds, origWritten, closed>>

-----------------------------------------------------------------------------
Free(p) ==
  /\ lockO' = (IF lockO = p THEN None ELSE lockO) /\ lockW' = (IF lockW = p THEN None ELSE lockW)
  /\ Go(p, "idle") /\ cmd' = [cmd EXCEPT ![p] = None] /\ mem' = [mem EXCEPT ![p] = Nothing]
Unlock(p) == pc[p] = "unlock" /\ Free(p) /\ UNCHANGED <<o, w, work, bounds, truth>>
Crash(p) ==
  /\ pc[p] # "idle" /\ crashes < MaxCrash /\ crashes' = crashes + 1 /\ Free(p)
  /\ UNCHANGED <<o, w, work, runs, deletes, truth>>
\* A person deletes the workspace, with the copy and the decisions in it. Assumption: not during the instant in
\* which another command writes inside it with its lock (that lock would be deleted too).
Delete ==
  /\ Exists /\ lockW = None /\ deletes < MaxDelete /\ deletes' = deletes + 1
  /\ tree' = None /\ w' = Nothing /\ tasks' = 0 /\ decided' = o.dec
  /\ UNCHANGED <<o, lockO, lockW, pc, cmd, mem, runs, crashes, origWritten, closed, aside>>

Quiet == \A p \in Procs : pc[p] = "idle"
Done == Quiet /\ runs = MaxRuns /\ UNCHANGED vars
Step(p) == \/ LockO(p) \/ Check(p) \/ Starting(p) \/ MakeTree(p) \/ MakeTasks(p) \/ SaveW(p) \/ SaveO(p)
           \/ RbO(p) \/ RbLockW(p) \/ RbW2(p) \/ RbW(p) \/ RbO1(p) \/ Answer(p)
           \/ DLock(p) \/ DRead(p) \/ DWrite(p) \/ Unlock(p)
Next == (\E p \in Procs : Start(p) \/ Step(p) \/ Crash(p)) \/ Delete \/ Done
Spec == Init /\ [][Next]_vars
\* Fair: a live process runs on, and the person repeats the command.
LiveSpec == Spec /\ \A p \in Procs : WF_vars(Step(p)) /\ WF_vars(Start(p))
Symmetry == Permutations(Procs)
-----------------------------------------------------------------------------
Stages == {"none", "planned", "starting", "started", "rolled_back"}
TypeOK == o.st \in Stages /\ w.st \in Stages /\ tree \in {None, "partial", "full"}
\* The files of the original project are never written.
OriginalUntouched == ~origWritten
\* A migration that says "started" has a complete workspace, with its tasks created once and linked.
StartedIsComplete == (InW /\ w.st = "started") => (tree = "full" /\ tasks = 1 /\ w.items)
\* A closed migration is closed from both folders, whatever happens to the workspace.
RollbackIsFinal == (closed /\ Quiet) => (o.st = "rolled_back" /\ (InW => w.st = "rolled_back"))
\* A decision that a command confirmed is in the current copy.
DecisionsKept == Quiet => Current.dec >= decided
\* A workspace on disk is never forgotten by the original: the person can find it.
WorkspaceKnown == (Exists /\ Quiet) => o.ws
\* A closed migration is never worked on again.
NeverReopened == [][closed => ~(o.st = "rolled_back" /\ o'.st # "rolled_back")]_vars
\* A command that starts ends.
CommandsEnd == \A p \in Procs : (pc[p] # "idle") ~> (pc[p] = "idle")

WitnessResumed == ~(\E p \in Procs : pc[p] = "tree" /\ tree = "partial" /\ crashes > 0 /\ lockO = p)
WitnessLostRestart == ~(deletes > 0 /\ InW /\ w.st = "started")
WitnessHalfRollback == ~(Quiet /\ o.st = "rolled_back" /\ InW /\ w.st = "started")
WitnessDecidedInW == w.dec = 0
WitnessRolledBackStarted == ~(closed /\ InW /\ w.st = "rolled_back")
=============================================================================
