------------------------------ MODULE SyncLock ------------------------------
(***************************************************************************)
(* The folder around the lock of `foker sync`                              *)
(* (packages/cli/src/sync-transaction.ts acquireLock, releaseLock),         *)
(* bounded model.                                                          *)
(*                                                                         *)
(* The lock is a file of `.foker/sync-tx`. A contender makes the folder,    *)
(* writes a temporary file in it and links it as the lock. The holder       *)
(* cleans what ended processes left there, and whoever finishes, also a     *)
(* refused one, removes the folder when it is empty. So the folder can      *)
(* disappear between any two steps of a contender.                          *)
(* Taking the lock of an owner that ended is one step here: FileLock.tla    *)
(* checks that protocol.                                                    *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "sweeplive" the holder also deletes the files of live contenders       *)
(*               (0.1.6-beta.7 and older)                                   *)
(*   "noretry"   a contender whose folder is gone reports the error of the  *)
(*               system: EINVAL on macOS, ENOENT elsewhere (the same)       *)
(*   "forced"    the folder is removed with what it has                     *)
(*   "untidy"    a refused contender leaves the folder                      *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS Procs,
          MaxRun,    \* runs of the command in one behaviour
          MaxCrash,
          Variant

Runs == 1..MaxRun

VARIABLES folder,  \* the folder exists
          temps,   \* runs whose temporary file is in the folder
          lock,    \* run that the lock file names, 0 without a file
          pc, run, next, crashes
vars == <<folder, temps, lock, pc, run, next, crashes>>

Init ==
  /\ folder = FALSE /\ temps = {} /\ lock = 0
  /\ pc = [p \in Procs |-> "off"] /\ run = [p \in Procs |-> 0]
  /\ next = 1 /\ crashes = 0

Go(p, where) == pc' = [pc EXCEPT ![p] = where]
Alive(r) == \E p \in Procs : pc[p] # "off" /\ run[p] = r

Start(p) ==
  /\ pc[p] = "off" /\ next <= MaxRun
  /\ run' = [run EXCEPT ![p] = next] /\ next' = next + 1 /\ Go(p, "folder")
  /\ UNCHANGED <<folder, temps, lock, crashes>>

MakeFolder(p) ==
  /\ pc[p] = "folder" /\ folder' = TRUE /\ Go(p, "temp")
  /\ UNCHANGED <<temps, lock, run, next, crashes>>

\* The system refuses to create a file in a folder that is gone. The folder, not the code of the error, says so.
WriteTemp(p) ==
  /\ pc[p] = "temp"
  /\ IF folder
       THEN temps' = temps \cup {run[p]} /\ Go(p, "link")
       ELSE UNCHANGED temps /\ Go(p, IF Variant = "noretry" THEN "raw" ELSE "folder")
  /\ UNCHANGED <<folder, lock, run, next, crashes>>

\* link(temporary, lock): fails when somebody deleted the temporary or a live run has the lock.
Link(p) ==
  /\ pc[p] = "link"
  /\ IF run[p] \notin temps THEN UNCHANGED lock /\ Go(p, "raw")
     ELSE IF lock = 0 \/ ~Alive(lock) THEN lock' = run[p] /\ Go(p, "taken")
     ELSE UNCHANGED lock /\ Go(p, "refused")
  /\ UNCHANGED <<folder, temps, run, next, crashes>>

DropTemp(p) ==
  /\ pc[p] \in {"taken", "refused"}
  /\ temps' = temps \ {run[p]}
  /\ Go(p, IF pc[p] = "taken" THEN "clean" ELSE IF Variant = "untidy" THEN "end" ELSE "tidy")
  /\ UNCHANGED <<folder, lock, run, next, crashes>>

\* removeAbandonedLockFiles
Clean(p) ==
  /\ pc[p] = "clean"
  /\ temps' = IF Variant = "sweeplive" THEN {} ELSE {r \in temps : Alive(r)}
  /\ Go(p, "work") /\ UNCHANGED <<folder, lock, run, next, crashes>>

Release(p) ==
  /\ pc[p] = "work" /\ lock' = (IF lock = run[p] THEN 0 ELSE lock) /\ Go(p, "tidy")
  /\ UNCHANGED <<folder, temps, run, next, crashes>>

\* rmdir: refused while the folder has files.
Tidy(p) ==
  /\ pc[p] = "tidy" /\ Go(p, "end")
  /\ IF Variant = "forced" THEN folder' = FALSE /\ temps' = {} /\ lock' = 0
     ELSE folder' = (folder /\ (temps # {} \/ lock # 0)) /\ UNCHANGED <<temps, lock>>
  /\ UNCHANGED <<run, next, crashes>>

End(p) ==
  /\ pc[p] = "end" /\ Go(p, "off") /\ UNCHANGED <<folder, temps, lock, run, next, crashes>>

Crash(p) ==
  /\ pc[p] \notin {"off", "raw"} /\ crashes < MaxCrash /\ crashes' = crashes + 1 /\ Go(p, "off")
  /\ UNCHANGED <<folder, temps, lock, run, next>>

Done == next > MaxRun /\ (\A p \in Procs : pc[p] = "off") /\ UNCHANGED vars

Step(p) == \/ MakeFolder(p) \/ WriteTemp(p) \/ Link(p) \/ DropTemp(p) \/ Clean(p) \/ Release(p) \/ Tidy(p) \/ End(p)
Next == (\E p \in Procs : Start(p) \/ Step(p) \/ Crash(p)) \/ Done

Spec == Init /\ [][Next]_vars
\* Fair: a live process keeps running.
LiveSpec == Spec /\ \A p \in Procs : WF_vars(Step(p))
Symmetry == Permutations(Procs)
-----------------------------------------------------------------------------
Holds(p) == pc[p] \in {"taken", "clean", "work"}

TypeOK ==
  /\ folder \in BOOLEAN /\ temps \subseteq Runs /\ lock \in 0..MaxRun /\ next \in 1..(MaxRun + 1)
  /\ (temps # {} \/ lock # 0) => folder
\* Two live runs never work at the same time, and the lock names the one that does.
MutualExclusion == \A p, q \in Procs : Holds(p) /\ Holds(q) => p = q
HolderKeepsLock == \A p \in Procs : Holds(p) => lock = run[p] /\ folder
\* A contender gets the lock or a refusal, never an error that says nothing about the lock.
NoUnknownError == \A p \in Procs : pc[p] # "raw"
\* Nothing stays in the project when nobody runs and nobody was killed.
NothingLeft == (crashes = 0 /\ \A p \in Procs : pc[p] = "off") => ~folder

ContenderFinishes == \A p \in Procs : (pc[p] = "folder") ~> (pc[p] \in {"work", "off"})

\* Reachability: each of these must be violated.
WitnessFolderGone == ~(\E p \in Procs : pc[p] = "temp" /\ ~folder)
WitnessRefused == ~(\E p \in Procs : pc[p] = "refused")
WitnessAbandonedCleaned == ~(\E p \in Procs : pc[p] = "clean" /\ \E r \in temps : ~Alive(r))
=============================================================================
