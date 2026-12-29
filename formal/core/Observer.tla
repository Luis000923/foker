------------------------------ MODULE Observer ------------------------------
(***************************************************************************)
(* The experimental observer of ADR-081 (packages/engine/src/observe).     *)
(*                                                                         *)
(* The disk (files), the tasks and the sealed evidence are the truth. The  *)
(* journal of each session is what its hooks could write. A hook can be    *)
(* late, repeated, lost or killed at any step. What is checked is that     *)
(* none of it makes the engine check less, makes a claim that is not true, *)
(* ends the pause of a person, or loses work in silence.                   *)
(*                                                                         *)
(* One write of a file is one new version. The gates and the trust of the  *)
(* project are one answer of the engine (Trusted, and a file that passes   *)
(* or not). The time of the file system, the text of the messages, and the *)
(* lock of a session (FileLock.tla) are not in the model. Two sessions     *)
(* write the same files.                                                   *)
(*                                                                         *)
(* Variant: "ok", or a seeded defect.                                      *)
(*   shared      two sessions use one record of the open task              *)
(*   twice       an event that arrives again is told as a new one          *)
(*   accuses     a change that no tool names is said to be of the agent    *)
(*   hidesloss   a change that no event explains is not said               *)
(*   eventsonly  the evidence lists what the events tell, not the disk     *)
(*   blindclose  the end is written without the answer of the engine       *)
(*   approves    the observer goes on with a task that waits for a person  *)
(*   trusts      without the trust of a person the work is verified        *)
(*   reopens     a hook killed after `begin` leaves a second task          *)
(*   forgets     the end of a turn does not look for the task of a killed   *)
(*               hook, and it stays open                                   *)
(*   stale       a failure is taken as the answer about what came later    *)
(*   oldproof    evidence that is older than the disk makes work verified  *)
(*   drops       a session that was cut is let go and nobody has its work  *)
(*   steals      a live session loses its work to another one              *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets
CONSTANTS Sessions, Files, MaxWrites, MaxTasks, MaxFaults, Trusted, Variant
None == 0
Ids == 1..MaxTasks

VARIABLES
  disk,      \* version of each file
  tasks,     \* id -> [owner, state, base, checked, listed]; state "none" before begin
  opened,    \* the record of the open task of each session
  mine,      \* ground truth: versions that a tool of the session wrote, naming the file
  tool,      \* the call that is running, or NoTool
  journal,   \* what each session knows: file -> set of origins since its last end
  known,     \* the last version of each file that the session looked at
  ledger,    \* closings: [session, task, verified, origins]
  alive,     \* the process of the session runs
  step,      \* where the hook of each session is: "idle", "begun", "checked"
  faults,    \* faults so far
  person,    \* tasks that a person decided
  owner,     \* sessions whose process is written down: what lets another one find their work
  gates,     \* what the gates of a session are looking at, or NoLook
  refused,   \* ground truth: the content that the last failure was about, or NoLook
  stands     \* the content that the session believes that failure to be about, or NoLook
vars == <<disk, tasks, opened, mine, tool, journal, known, ledger, alive, step, faults, person, owner, gates, refused, stands>>
extra == <<owner, gates, refused, stands>>
NoLook == [f \in Files |-> 99]

NoTask == [owner |-> None, state |-> "none", base |-> [f \in Files |-> 0], checked |-> [f \in Files |-> 0], listed |-> {}]
NoTool == [file |-> None, base |-> 0, wrote |-> FALSE, seen |-> FALSE]
Slot(s) == IF Variant = "shared" THEN CHOOSE x \in Sessions : TRUE ELSE s
Task(s) == opened[Slot(s)]
Changed(t) == {f \in Files : disk[f] # tasks[t].base[f]}
Free == {t \in Ids : tasks[t].state = "none"}
Next1 == CHOOSE t \in Free : \A u \in Free : t <= u
OwnOpen(s) == {t \in Ids : tasks[t].owner = s /\ tasks[t].state = "RUNNING"}

Init ==
  /\ disk = [f \in Files |-> 0] /\ tasks = [t \in Ids |-> NoTask]
  /\ opened = [s \in Sessions |-> None] /\ mine = [s \in Sessions |-> {}]
  /\ tool = [s \in Sessions |-> NoTool] /\ journal = [s \in Sessions |-> [f \in Files |-> {}]]
  /\ known = [s \in Sessions |-> [f \in Files |-> 0]] /\ ledger = {}
  /\ alive = [s \in Sessions |-> TRUE] /\ step = [s \in Sessions |-> "idle"]
  /\ faults = 0 /\ person = {} /\ owner = {}
  /\ gates = [s \in Sessions |-> NoLook] /\ refused = gates /\ stands = gates

(* What a look finds that the session did not know. *)
News(s) == {f \in Files : disk[f] # known[s][f]}
Tell(s, new, origin) == [journal EXCEPT ![s] = [f \in Files |-> IF f \in new THEN @[f] \cup {origin} ELSE @[f]]]
Unexplained == IF Variant = "accuses" THEN "agent" ELSE "uncertain"

(* before: the task goes first, and then the look. A task that a killed hook left is found by its token, not made again. *)
Find(s) ==
  /\ Variant \notin {"reopens", "forgets"}
  /\ alive[s] /\ step[s] = "idle" /\ Task(s) = None /\ tool[s] = NoTool /\ OwnOpen(s) # {}
  /\ opened' = [opened EXCEPT ![Slot(s)] = CHOOSE t \in OwnOpen(s) : TRUE]
  /\ UNCHANGED <<disk, tasks, mine, tool, journal, known, ledger, alive, step, faults, person, extra>>
Begin(s) ==
  /\ alive[s] /\ step[s] = "idle" /\ Task(s) = None /\ tool[s] = NoTool /\ Free # {}
  /\ OwnOpen(s) = {} \/ Variant = "reopens"
  /\ tasks' = [tasks EXCEPT ![Next1] = [NoTask EXCEPT !.owner = s, !.state = "RUNNING", !.base = disk]]
  /\ step' = [step EXCEPT ![s] = "begun"]
  /\ owner' = owner \cup {s}
  /\ UNCHANGED <<disk, opened, mine, tool, journal, known, ledger, alive, faults, person, gates, refused, stands>>
Write1(s) ==
  /\ alive[s] /\ step[s] = "begun"
  /\ opened' = [opened EXCEPT ![Slot(s)] = CHOOSE t \in OwnOpen(s) : \A u \in OwnOpen(s) : u <= t]
  /\ step' = [step EXCEPT ![s] = "idle"]
  /\ UNCHANGED <<disk, tasks, mine, tool, journal, known, ledger, alive, faults, person, extra>>

Before(s, f) ==
  /\ alive[s] /\ step[s] = "idle" /\ tool[s] = NoTool /\ Task(s) # None
  /\ tool' = [tool EXCEPT ![s] = [file |-> f, base |-> disk[f], wrote |-> FALSE, seen |-> TRUE]]
  /\ journal' = Tell(s, News(s) \cap {f}, "outside") /\ known' = [known EXCEPT ![s][f] = disk[f]]
  /\ UNCHANGED <<disk, tasks, opened, mine, ledger, alive, step, faults, person, extra>>
(* The event before the tool is lost. *)
BeforeLost(s, f) ==
  /\ alive[s] /\ step[s] = "idle" /\ tool[s] = NoTool /\ faults < MaxFaults
  /\ tool' = [tool EXCEPT ![s] = [file |-> f, base |-> disk[f], wrote |-> FALSE, seen |-> FALSE]]
  /\ faults' = faults + 1
  /\ UNCHANGED <<disk, tasks, opened, mine, journal, known, ledger, alive, step, person, extra>>
ToolWrites(s) ==
  /\ alive[s] /\ tool[s] # NoTool /\ ~tool[s].wrote /\ disk[tool[s].file] < MaxWrites
  /\ disk' = [disk EXCEPT ![tool[s].file] = @ + 1]
  /\ mine' = [mine EXCEPT ![s] = @ \cup {<<tool[s].file, disk[tool[s].file] + 1>>}]
  /\ tool' = [tool EXCEPT ![s].wrote = TRUE]
  /\ UNCHANGED <<tasks, opened, journal, known, ledger, alive, step, faults, person, extra>>
After(s) ==
  /\ alive[s] /\ tool[s] # NoTool /\ step[s] = "idle"
  /\ LET f == tool[s].file IN
       /\ journal' = IF disk[f] = tool[s].base THEN journal
                     ELSE Tell(s, {f}, IF tool[s].seen /\ tool[s].wrote THEN "agent" ELSE Unexplained)
       /\ known' = [known EXCEPT ![s][f] = disk[f]]
  /\ tool' = [tool EXCEPT ![s] = NoTool]
  /\ UNCHANGED <<disk, tasks, opened, mine, ledger, alive, step, faults, person, extra>>
AfterLost(s) ==
  /\ alive[s] /\ tool[s] # NoTool /\ faults < MaxFaults
  /\ tool' = [tool EXCEPT ![s] = NoTool] /\ faults' = faults + 1
  /\ UNCHANGED <<disk, tasks, opened, mine, journal, known, ledger, alive, step, person, extra>>
(* The same event once more. Nothing is new, so nothing is told. *)
Again(s, f) ==
  /\ alive[s] /\ step[s] = "idle" /\ faults < MaxFaults /\ <<f, disk[f]>> \in mine[s] /\ known[s][f] = disk[f]
  /\ faults' = faults + 1
  /\ journal' = IF Variant = "twice" THEN Tell(s, {f}, "agent") ELSE journal
  /\ UNCHANGED <<disk, tasks, opened, mine, tool, known, ledger, alive, step, person, extra>>

(* A person, another terminal or another program. *)
Other(f) ==
  /\ disk[f] < MaxWrites /\ disk' = [disk EXCEPT ![f] = @ + 1]
  /\ UNCHANGED <<tasks, opened, mine, tool, journal, known, ledger, alive, step, faults, person, extra>>

(* stop: a whole look, and then the engine, which takes time. *)
Look(s) ==
  /\ alive[s] /\ step[s] = "idle" /\ tool[s] = NoTool /\ Task(s) # None /\ stands[s] # disk
  /\ tasks[Task(s)].state = "RUNNING" \/ (Variant = "approves" /\ tasks[Task(s)].state = "BLOCKED")
  /\ journal' = IF Variant = "hidesloss" THEN journal ELSE Tell(s, News(s), Unexplained)
  /\ known' = [known EXCEPT ![s] = disk]
  /\ gates' = [gates EXCEPT ![s] = disk] /\ step' = [step EXCEPT ![s] = "gates"]
  /\ UNCHANGED <<disk, tasks, opened, mine, tool, ledger, alive, faults, person, owner, refused, stands>>
(* The same content was refused before: nothing is checked, and the person is told that the task is open. *)
Skip(s) ==
  /\ alive[s] /\ step[s] = "idle" /\ tool[s] = NoTool /\ Task(s) # None
  /\ tasks[Task(s)].state = "RUNNING" /\ stands[s] = disk
  /\ UNCHANGED vars
Check(s) ==
  /\ alive[s] /\ step[s] = "gates"
  /\ LET t == Task(s)
         changes == {f \in Files : gates[s][f] # tasks[t].base[f]}
         To(state) == [tasks EXCEPT ![t].checked = gates[s], ![t].state = state,
                         ![t].listed = IF Variant = "eventsonly" THEN {f \in Files : journal[s][f] # {}} ELSE changes] IN
     \/ /\ tasks' = To(IF changes = {} THEN "CANCELLED"
                       ELSE IF ~Trusted /\ Variant # "trusts" THEN "BLOCKED" ELSE "COMPLETED")
        /\ step' = [step EXCEPT ![s] = "checked"] /\ UNCHANGED <<refused, stands>>
     \/ /\ changes # {} /\ tasks' = To("BLOCKED")
        /\ step' = [step EXCEPT ![s] = "checked"] /\ UNCHANGED <<refused, stands>>
     \/ /\ changes # {} /\ Trusted /\ tasks[t].state = "RUNNING"
        /\ refused' = [refused EXCEPT ![s] = gates[s]]
        /\ stands' = [stands EXCEPT ![s] = IF Variant = "stale" THEN disk ELSE gates[s]]
        /\ step' = [step EXCEPT ![s] = "idle"] /\ UNCHANGED tasks
  /\ gates' = [gates EXCEPT ![s] = NoLook]
  /\ UNCHANGED <<disk, opened, mine, tool, journal, known, ledger, alive, faults, person, owner>>
(* A person, or the model with the command line, submits the task of the session. *)
ByHand(s) ==
  /\ alive[s] /\ step[s] = "idle" /\ Trusted /\ faults < MaxFaults /\ Task(s) # None
  /\ LET t == Task(s) IN
       /\ tasks[t].state = "RUNNING" /\ Changed(t) # {}
       /\ tasks' = [tasks EXCEPT ![t].checked = disk, ![t].listed = Changed(t), ![t].state = "COMPLETED"]
  /\ faults' = faults + 1
  /\ UNCHANGED <<disk, opened, mine, tool, journal, known, ledger, alive, step, person, extra>>
(* The closing and the end of the task: also after a hook that was killed between the two, or a task that ended by     *)
(* hand. Then the evidence can be older than the disk, and it is compared.                                           *)
Closing(s, t) ==
  LET about == IF step[s] = "checked" THEN tasks[t].checked ELSE disk IN
  [session |-> s, task |-> t, about |-> about,
   verified |-> \/ Variant = "blindclose"
                \/ tasks[t].state = "COMPLETED" /\ (tasks[t].checked = about \/ Variant = "oldproof"),
   \* What is only in the evidence is said too: the session that did it can be another one that was cut.
   origins |-> [f \in Files |-> IF journal[s][f] = {} /\ f \in tasks[t].listed /\ Variant # "hidesloss"
                               THEN {"uncertain"} ELSE journal[s][f]]]
Close(s) ==
  /\ alive[s] /\ Task(s) # None /\ step[s] \in {"idle", "checked"} /\ tool[s] = NoTool
  /\ tasks[Task(s)].state # "RUNNING" \/ (Variant = "blindclose" /\ Changed(Task(s)) # {})
  /\ ledger' = IF tasks[Task(s)].state = "CANCELLED" /\ \A f \in Files : journal[s][f] = {} THEN ledger
               ELSE ledger \cup {Closing(s, Task(s))}
  /\ opened' = [opened EXCEPT ![Slot(s)] = None]
  /\ journal' = [journal EXCEPT ![s] = [f \in Files |-> {}]]
  /\ step' = [step EXCEPT ![s] = "idle"] /\ owner' = owner \ {s}
  /\ refused' = [refused EXCEPT ![s] = NoLook] /\ stands' = [stands EXCEPT ![s] = NoLook]
  /\ UNCHANGED <<disk, tasks, mine, tool, known, alive, faults, person, gates>>
(* No task was open: it is said, and it is not verified. *)
CloseWithout(s) ==
  /\ alive[s] /\ Task(s) = None /\ step[s] = "idle" /\ tool[s] = NoTool
  /\ OwnOpen(s) = {} \/ Variant = "forgets"
  /\ News(s) # {} \/ \E f \in Files : journal[s][f] # {}
  /\ LET told == Tell(s, News(s), Unexplained) IN
       ledger' = ledger \cup {[session |-> s, task |-> None, about |-> disk, verified |-> FALSE, origins |-> told[s]]}
  /\ journal' = [journal EXCEPT ![s] = [f \in Files |-> {}]] /\ known' = [known EXCEPT ![s] = disk]
  /\ UNCHANGED <<disk, tasks, opened, mine, tool, alive, step, faults, person, extra>>

(* The hook is killed: what it wrote stays, and nothing else. *)
KillHook(s) ==
  /\ alive[s] /\ step[s] # "idle" /\ faults < MaxFaults
  /\ step' = [step EXCEPT ![s] = "idle"] /\ faults' = faults + 1
  /\ gates' = [gates EXCEPT ![s] = NoLook]
  /\ UNCHANGED <<disk, tasks, opened, mine, tool, journal, known, ledger, alive, person, owner, refused, stands>>
KillSession(s) ==
  /\ alive[s] /\ faults < MaxFaults /\ faults' = faults + 1
  /\ alive' = [alive EXCEPT ![s] = FALSE] /\ tool' = [tool EXCEPT ![s] = NoTool] /\ step' = [step EXCEPT ![s] = "idle"]
  /\ gates' = [gates EXCEPT ![s] = NoLook]
  /\ UNCHANGED <<disk, tasks, opened, mine, journal, known, ledger, person, owner, refused, stands>>
(* The same session comes back. *)
Resume(s) ==
  /\ ~alive[s] /\ alive' = [alive EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<disk, tasks, opened, mine, tool, journal, known, ledger, step, faults, person, extra>>
(* Another one goes on with the work of a session that ended. *)
Adopt(s, o) ==
  /\ s # o /\ alive[s] /\ step[s] = "idle" /\ tool[s] = NoTool /\ Task(s) = None /\ OwnOpen(s) = {} /\ o \in owner
  /\ (~alive[o] \/ Variant = "steals") /\ OwnOpen(o) # {} /\ tool[o] = NoTool /\ step[o] = "idle"
  /\ LET t == CHOOSE t \in OwnOpen(o) : TRUE IN
       IF Variant = "drops" THEN opened' = [opened EXCEPT ![o] = None] /\ UNCHANGED tasks
       ELSE opened' = [opened EXCEPT ![s] = t, ![o] = None] /\ tasks' = [tasks EXCEPT ![t].owner = s]
  /\ journal' = [journal EXCEPT ![s] = [f \in Files |-> @[f] \cup journal[o][f]], ![o] = [f \in Files |-> {}]]
  /\ mine' = [mine EXCEPT ![s] = @ \cup mine[o]]
  /\ owner' = (owner \ {o}) \cup {s}
  /\ refused' = [refused EXCEPT ![o] = NoLook] /\ stands' = [stands EXCEPT ![o] = NoLook]
  /\ UNCHANGED <<disk, tool, known, ledger, alive, step, faults, person, gates>>
(* Only a person ends a pause. *)
Decide(t) ==
  /\ tasks[t].state = "BLOCKED" /\ tasks' = [tasks EXCEPT ![t].state = "COMPLETED"] /\ person' = person \cup {t}
  /\ UNCHANGED <<disk, opened, mine, tool, journal, known, ledger, alive, step, faults, extra>>

(* The end: no session has work that is open or not said. Any other state without a next step is a deadlock. *)
Ended ==
  /\ \A s \in Sessions : /\ alive[s] /\ step[s] = "idle" /\ tool[s] = NoTool /\ Task(s) = None /\ OwnOpen(s) = {}
                          /\ News(s) = {} /\ \A f \in Files : journal[s][f] = {}
  /\ UNCHANGED vars

Next ==
  \/ Ended
  \/ \E s \in Sessions : \/ Find(s) \/ Begin(s) \/ Write1(s) \/ ToolWrites(s) \/ After(s) \/ AfterLost(s) \/ Look(s) \/ Skip(s) \/ Check(s) \/ ByHand(s) \/ Close(s)
                         \/ CloseWithout(s) \/ KillHook(s) \/ KillSession(s) \/ Resume(s)
                         \/ \E f \in Files : Before(s, f) \/ BeforeLost(s, f) \/ Again(s, f)
                         \/ \E o \in Sessions : Adopt(s, o)
  \/ \E f \in Files : Other(f)
  \/ \E t \in Ids : Decide(t)
Spec == Init /\ [][Next]_vars

TypeOK == /\ \A t \in Ids : tasks[t].state \in {"none", "RUNNING", "COMPLETED", "BLOCKED", "CANCELLED"}
          /\ \A s \in Sessions : opened[s] \in {None} \cup Ids /\ step[s] \in {"idle", "begun", "gates", "checked"}
(* The open task of a session is its own, and no other session has it. *)
Isolated == \A s \in Sessions : Task(s) # None => tasks[Task(s)].owner = s
(* A session has one open task at most: repeated events and killed hooks do not leave more. *)
OneTask == \A s \in Sessions : Cardinality(OwnOpen(s)) <= 1
(* Verified: the engine completed this task with evidence that lists every change since `begin`. *)
VerifiedIsProven == \A c \in ledger : c.verified =>
  /\ c.task # None /\ tasks[c.task].state = "COMPLETED" /\ tasks[c.task].checked = c.about
  /\ {f \in Files : tasks[c.task].checked[f] # tasks[c.task].base[f]} \subseteq tasks[c.task].listed
(* Without the trust of a person nothing is completed, unless a person decides. *)
NoPrivilege == ~Trusted => \A t \in Ids : tasks[t].state = "COMPLETED" => t \in person
(* A file is said to be of the agent only if a tool of the session wrote it. *)
NobodyIsAccused == \A c \in ledger, f \in Files : c.origins[f] = {"agent"} => \E v \in 1..MaxWrites : <<f, v>> \in mine[c.session]
(* What was checked in a task is said in its closing, with an origin. *)
NothingIsHidden == \A c \in ledger : c.task # None /\ tasks[c.task].state \in {"COMPLETED", "BLOCKED"} =>
  \A f \in tasks[c.task].listed : c.origins[f] # {}
(* Work that is not finished can be found by another session when its process ends. *)
NobodyIsLost == \A t \in Ids : tasks[t].state = "RUNNING" => tasks[t].owner \in owner
(* A failure is only taken as the answer about the content that was refused. *)
NotStale == \A s \in Sessions : stands[s] # NoLook => stands[s] = refused[s]
(* The pause of a person ends with that person. *)
PauseIsKept == [][\A t \in Ids : tasks[t].state = "BLOCKED" /\ tasks'[t].state # "BLOCKED" => t \in person']_vars
(* Work is said to have no task only when it has none. *)
NoOrphan == [][\A s \in Sessions : CloseWithout(s) => OwnOpen(s) = {}]_vars
(* A session that is alive does not lose its task to another one. *)
LiveKeepsItsWork == [][\A t \in Ids : tasks[t].owner # None /\ tasks'[t].owner # tasks[t].owner => ~alive[tasks[t].owner]]_vars
(* An event that arrives again changes nothing. *)
Idempotent == [][\A s \in Sessions, f \in Files : Again(s, f) => journal' = journal]_vars

WitnessVerified == ~\E c \in ledger : c.verified
WitnessAdopted == ~\E c \in ledger : c.verified /\ \E s \in Sessions : s # c.session /\ mine[s] # {} /\ mine[s] \subseteq mine[c.session]
WitnessUnregistered == ~\E c \in ledger : c.task = None
=============================================================================
