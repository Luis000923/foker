------------------------------ MODULE FileLock ------------------------------
(***************************************************************************)
(* The lock file of packages/engine/src/tasks/storage.ts (acquireLock,     *)
(* reclaim, releaseLock, lockVerdict), bounded model.                      *)
(*                                                                         *)
(* A lock is a file created complete with link(). Its owner is a token with *)
(* pid, start time and boot. A lock whose owner ended is removed by a       *)
(* contender that first takes the RIGHT to remove it: another lock file     *)
(* named after the path and that exact owner. The right can be abandoned    *)
(* too and is reclaimed by the same rule, so files are keyed by a path:     *)
(* <<>> is the lock, Append(p, t) is the right to remove owner t from p.    *)
(*                                                                         *)
(* Each link, read and unlink is a step of its own; a process can be killed *)
(* between any two. Its pid can then be given to an unrelated process, also *)
(* after a reboot with the same start time (ticks count from the boot).     *)
(* The verdict (lockVerdict) is one step: a dead owner never comes back.    *)
(* Windows can refuse an unlink for longer than the retries (MaxFail): the  *)
(* file stays with a live owner, which tries again later (removeLater).     *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "ageonly"   an old lock of a live owner counts as abandoned           *)
(*   "noright"   removes the lock without the exclusive right              *)
(*   "nocheck"   holds the right but does not read the lock again          *)
(*   "moveaside" moves the lock away to look at it, puts it back (#65)     *)
(*   "blindrel"  releases without checking the token, after "ageonly"      *)
(*   "pidonly"   a live pid means a live owner, whoever has it now         *)
(*   "noboot"    does not compare the boot                                 *)
(*   "norightrec" an abandoned right is never reclaimed                    *)
(*   "anyhost"   breaks the lock of another host                           *)
(*   "empty"     creates the file first and writes the owner later         *)
(*   "nosweep"   does not try again to delete a file that Windows kept     *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANTS Procs,      \* process slots; a slot can run again after a crash
          Pids,       \* pids the system hands out
          MaxTok,     \* owners (one per process start) in one behaviour
          MaxDepth,   \* nesting of rights
          MaxReboot,
          MaxFail,    \* unlinks that Windows refuses
          Foreign,    \* TRUE: the lock starts held by another host
          Variant

ASSUME Foreign \in BOOLEAN /\ Cardinality(Pids) >= Cardinality(Procs)

Toks == 1..MaxTok
FTok == MaxTok + 1     \* the owner on another host: its process cannot be seen from here
EmptyTok == MaxTok + 2 \* a lock file without content
Free == 0
Other == -1            \* pid now of an unrelated process, with another start time
Twin == -2             \* the same after a reboot, with the same start time

VARIABLES files,   \* set of <<path, token>>
          pidUse,  \* pid -> token of the live process, Free, Other or Twin
          tpid,    \* token -> pid it was started with
          next,    \* next token
          reboots,
          boot,    \* token -> boot it belongs to
          pc, tok, stack, ok, aside,
          left,    \* process -> paths of its own files that it could not delete
          fails
Win == <<left, fails>>
vars == <<files, pidUse, tpid, next, reboots, boot, pc, tok, stack, ok, aside, left, fails>>

At(p) == IF \E f \in files : f[1] = p THEN (CHOOSE f \in files : f[1] = p)[2] ELSE 0
Put(p, t) == files \cup {<<p, t>>}
Del(p) == {f \in files : f[1] # p}

\* Ground truth, independent of the verdict of the code.
Alive(t) == t \in Toks /\ t < next /\ pidUse[tpid[t]] = t

\* lockVerdict() = "stale".
Stale(t) ==
  IF t = FTok THEN Variant = "anyhost"
  ELSE IF t = EmptyTok THEN FALSE  \* unknown owner: respected
  ELSE LET use == pidUse[tpid[t]] IN
    \/ Variant \in {"ageonly", "blindrel"}
    \/ Variant # "noboot" /\ boot[t] # reboots
    \/ use = Free
    \/ Variant # "pidonly" /\ use # t /\ use # Twin

Init ==
  /\ files = IF Foreign THEN {<<(<<>>), FTok>>} ELSE {}
  /\ pidUse = [p \in Pids |-> Free]
  /\ tpid = [t \in Toks |-> 0]
  /\ next = 1 /\ reboots = 0
  /\ boot = [t \in Toks |-> 0]
  /\ pc = [p \in Procs |-> "off"]
  /\ tok = [p \in Procs |-> 0]
  /\ stack = [p \in Procs |-> <<>>]
  /\ ok = [p \in Procs |-> FALSE]
  /\ aside = [p \in Procs |-> 0]
  /\ left = [p \in Procs |-> {}] /\ fails = 0

\* What a process had in memory goes with it. Start() sets all of it, so nothing can read what was there: keeping it
\* would only count the same state several times.
Forget(p) == /\ tok' = [tok EXCEPT ![p] = 0] /\ stack' = [stack EXCEPT ![p] = <<>>]
             /\ ok' = [ok EXCEPT ![p] = FALSE] /\ aside' = [aside EXCEPT ![p] = 0]
             /\ left' = [left EXCEPT ![p] = {}]

SysVars == <<pidUse, tpid, next, reboots, boot>>
Go(p, where) == pc' = [pc EXCEPT ![p] = where]

Start(p) ==
  /\ pc[p] = "off" /\ next <= MaxTok
  /\ \E pid \in Pids :
       /\ pidUse[pid] = Free
       /\ pidUse' = [pidUse EXCEPT ![pid] = next]
       /\ tpid' = [tpid EXCEPT ![next] = pid]
  /\ boot' = [boot EXCEPT ![next] = reboots]
  /\ tok' = [tok EXCEPT ![p] = next] /\ next' = next + 1
  /\ stack' = [stack EXCEPT ![p] = <<>>] /\ ok' = [ok EXCEPT ![p] = FALSE]
  /\ aside' = [aside EXCEPT ![p] = 0]
  /\ Go(p, "link") /\ UNCHANGED <<files, reboots>> /\ UNCHANGED Win

\* link(temporary, path)
Link(p) ==
  /\ pc[p] = "link"
  /\ IF At(<<>>) = 0
       THEN IF Variant = "empty"
              THEN files' = Put(<<>>, EmptyTok) /\ Go(p, "fill")
              ELSE files' = Put(<<>>, tok[p]) /\ Go(p, "cs")
       ELSE Go(p, "read") /\ UNCHANGED files
  /\ UNCHANGED <<SysVars, tok, stack, ok, aside>> /\ UNCHANGED Win

Fill(p) ==
  /\ pc[p] = "fill"
  /\ files' = Del(<<>>) \cup {<<(<<>>), tok[p]>>} /\ Go(p, "cs")
  /\ UNCHANGED <<SysVars, tok, stack, ok, aside>> /\ UNCHANGED Win

\* readLockOwner + verdict. Not stale (or gone): wait and try again.
ReadHolder(p) ==
  /\ pc[p] = "read"
  /\ LET h == At(<<>>) IN
       IF h # 0 /\ Stale(h)
         THEN /\ stack' = [stack EXCEPT ![p] = <<[path |-> <<>>, who |-> h]>>]
              /\ Go(p, CASE Variant = "noright" -> "check"
                         [] Variant = "moveaside" -> "move"
                         [] OTHER -> "right")
         ELSE UNCHANGED stack /\ Go(p, "link")
  /\ UNCHANGED <<files, SysVars, tok, ok, aside>> /\ UNCHANGED Win

Top(p) == stack[p][Len(stack[p])]
RightOf(f) == Append(f.path, f.who)
GiveUp(p) == stack' = [stack EXCEPT ![p] = <<>>] /\ Go(p, "link")

\* reclaim(): take the right, or reclaim the right of a holder that ended.
TakeRight(p) ==
  /\ pc[p] = "right"
  /\ LET f == Top(p)  r == RightOf(f)  h == At(r) IN
       IF h = 0
         THEN files' = Put(r, tok[p]) /\ Go(p, "check") /\ UNCHANGED stack
         ELSE /\ UNCHANGED files
              /\ IF Stale(h) /\ Variant # "norightrec" /\ Len(stack[p]) < MaxDepth
                   THEN stack' = [stack EXCEPT ![p] = Append(@, [path |-> r, who |-> h])] /\ Go(p, "right")
                   ELSE GiveUp(p)
  /\ UNCHANGED <<SysVars, tok, ok, aside>> /\ UNCHANGED Win

Check(p) ==
  /\ pc[p] = "check"
  /\ LET good == Variant = "nocheck" \/ At(Top(p).path) = Top(p).who IN
       /\ ok' = [ok EXCEPT ![p] = good]
       /\ Go(p, IF good THEN "unlink" ELSE "drop")
  /\ UNCHANGED <<files, SysVars, tok, stack, aside>> /\ UNCHANGED Win

\* unlink() removes whatever has that name now.
Unlink(p) ==
  /\ pc[p] = "unlink"
  /\ files' = Del(Top(p).path) /\ Go(p, "drop")
  /\ UNCHANGED <<SysVars, tok, stack, ok, aside>> /\ UNCHANGED Win

DropRight(p) ==
  /\ pc[p] = "drop"
  /\ files' = IF Variant = "noright" THEN files ELSE Del(RightOf(Top(p)))
  /\ IF Len(stack[p]) > 1 /\ ok[p]
       THEN stack' = [stack EXCEPT ![p] = SubSeq(@, 1, Len(@) - 1)] /\ Go(p, "right")
       ELSE GiveUp(p)
  /\ ok' = [ok EXCEPT ![p] = FALSE] /\ UNCHANGED <<SysVars, tok, aside>> /\ UNCHANGED Win

\* The version before #65: rename the lock away, look at it, put it back when it was not the one read.
MoveAway(p) ==
  /\ pc[p] = "move"
  /\ aside' = [aside EXCEPT ![p] = At(<<>>)] /\ files' = Del(<<>>) /\ Go(p, "putback")
  /\ UNCHANGED <<SysVars, tok, stack, ok>> /\ UNCHANGED Win
PutBack(p) ==
  /\ pc[p] = "putback"
  /\ files' = IF aside[p] \notin {0, Top(p).who} /\ At(<<>>) = 0 THEN Put(<<>>, aside[p]) ELSE files
  /\ aside' = [aside EXCEPT ![p] = 0] /\ GiveUp(p)
  /\ UNCHANGED <<SysVars, tok, ok>> /\ UNCHANGED Win

Leave(p) ==
  /\ pc[p] = "cs" /\ Go(p, "release")
  /\ UNCHANGED <<files, SysVars, tok, stack, ok, aside>> /\ UNCHANGED Win

\* releaseLock(): read the owner, then unlink.
Release(p) ==
  /\ pc[p] = "release"
  /\ Go(p, IF At(<<>>) = tok[p] \/ Variant = "blindrel" THEN "relunlink" ELSE "lost")
  /\ UNCHANGED <<files, SysVars, tok, stack, ok, aside>> /\ UNCHANGED Win
RelUnlink(p) ==
  /\ pc[p] = "relunlink"
  /\ files' = Del(<<>>) /\ Go(p, "end")
  /\ UNCHANGED <<SysVars, tok, stack, ok, aside>> /\ UNCHANGED Win

End(p) ==
  /\ pc[p] \in {"end", "lost"}
  /\ pidUse' = [pidUse EXCEPT ![tpid[tok[p]]] = Free] /\ Go(p, "off")
  /\ Forget(p) /\ UNCHANGED <<files, tpid, next, reboots, boot, fails>>

\* The deadline of acquireLock passed.
TimeOut(p) ==
  /\ pc[p] = "link" /\ At(<<>>) # 0 /\ Go(p, "end")
  /\ UNCHANGED <<files, SysVars, tok, stack, ok, aside>> /\ UNCHANGED Win

\* The same three steps when Windows refuses the unlink.
Refused(p) ==
  /\ fails < MaxFail /\ fails' = fails + 1
  /\ \/ /\ pc[p] = "relunlink" /\ left' = [left EXCEPT ![p] = @ \cup {<<>>}] /\ Go(p, "linger")
        /\ UNCHANGED <<stack, ok>>
     \/ /\ pc[p] = "unlink" /\ ok' = [ok EXCEPT ![p] = FALSE] /\ Go(p, "drop") /\ UNCHANGED <<stack, left>>
     \/ /\ pc[p] = "drop" /\ left' = [left EXCEPT ![p] = @ \cup {RightOf(Top(p))}] /\ GiveUp(p) /\ ok' = [ok EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<files, SysVars, tok, aside>>
\* removeLater(): the file is its own while it lives, so reading it and deleting it are one step.
Sweep(p) ==
  /\ Variant # "nosweep"
  /\ \E path \in left[p] :
       /\ files' = files \ {<<path, tok[p]>>} /\ left' = [left EXCEPT ![p] = @ \ {path}]
       /\ IF path = <<>> THEN Go(p, "end") ELSE UNCHANGED pc
  /\ UNCHANGED <<SysVars, tok, stack, ok, aside, fails>>

Running(p) == pc[p] # "off"

Crash(p) ==
  /\ Running(p) /\ pidUse' = [pidUse EXCEPT ![tpid[tok[p]]] = Free] /\ Go(p, "off")
  /\ Forget(p) /\ UNCHANGED <<files, tpid, next, reboots, boot, fails>>

PidReused(pid) ==
  /\ pidUse[pid] = Free /\ next > 1
  /\ \E t \in Toks : t < next /\ tpid[t] = pid
  /\ Cardinality({q \in Pids : pidUse[q] < 0}) < Cardinality(Pids) - Cardinality(Procs)
  \* Two starts never coincide within one boot: a twin needs an owner of an earlier one.
  /\ LET twin == \A t \in Toks : (t < next /\ tpid[t] = pid) => boot[t] < reboots IN
       \E use \in {Other} \cup (IF twin THEN {Twin} ELSE {}) : pidUse' = [pidUse EXCEPT ![pid] = use]
  /\ UNCHANGED <<files, tpid, next, reboots, boot, pc, tok, stack, ok, aside, left, fails>>

Reboot ==
  /\ reboots < MaxReboot /\ reboots' = reboots + 1
  /\ pidUse' = [p \in Pids |-> Free] /\ pc' = [p \in Procs |-> "off"]
  /\ tok' = [p \in Procs |-> 0] /\ stack' = [p \in Procs |-> <<>>] /\ ok' = [p \in Procs |-> FALSE]
  /\ aside' = [p \in Procs |-> 0] /\ left' = [p \in Procs |-> {}]
  /\ UNCHANGED <<files, tpid, next, boot, fails>>

\* Every process start of the bound was used and nobody runs.
Done == next > MaxTok /\ (\A p \in Procs : pc[p] = "off") /\ UNCHANGED vars

Step(p) == \/ Link(p) \/ Fill(p) \/ ReadHolder(p) \/ TakeRight(p) \/ Check(p) \/ Unlink(p) \/ DropRight(p)
           \/ MoveAway(p) \/ PutBack(p) \/ Leave(p) \/ Release(p) \/ RelUnlink(p) \/ End(p) \/ Refused(p)

Next == \/ \E p \in Procs : Start(p) \/ Step(p) \/ Sweep(p) \/ TimeOut(p) \/ Crash(p)
        \/ \E pid \in Pids : PidReused(pid)
        \/ Reboot \/ Done

Spec == Init /\ [][Next]_vars

\* Fair: a live process keeps running, and somebody runs a command again. Not fair: crashes, reboots, pid reuse.
\* No timeout here: a contender that keeps trying is the hypothesis of the progress property.
LiveNext == \/ \E p \in Procs : Start(p) \/ Step(p) \/ Sweep(p) \/ Crash(p)
            \/ \E pid \in Pids : PidReused(pid)
            \/ Reboot \/ Done
LiveSpec == Init /\ [][LiveNext]_vars /\ \A p \in Procs : WF_vars(Step(p)) /\ WF_vars(Start(p)) /\ WF_vars(Sweep(p))

Symmetry == Permutations(Procs) \cup Permutations(Pids)
-----------------------------------------------------------------------------
Critical(p) == pc[p] \in {"cs", "release", "relunlink"}

TypeOK ==
  /\ next \in 1..(MaxTok + 1) /\ reboots \in 0..MaxReboot
  /\ \A f \in files : f[2] \in 1..(MaxTok + 2) /\ Len(f[1]) <= MaxDepth
  /\ \A f, g \in files : f[1] = g[1] => f = g
\* At most one live process believes that it holds the lock.
MutualExclusion == \A p, q \in Procs : Critical(p) /\ Critical(q) => p = q
\* The file names the live holder for as long as it holds: nobody moves or removes it.
HolderKeepsLock == \A p \in Procs : Critical(p) => At(<<>>) = tok[p]
\* Two contenders never hold the same right to remove a lock.
RightIsExclusive == \A p, q \in Procs :
  (p # q /\ pc[p] \in {"check", "unlink"} /\ pc[q] \in {"check", "unlink"}) => RightOf(Top(p)) # RightOf(Top(q))
\* The lock of another host is never broken from here.
ForeignKept == Foreign => At(<<>>) = FTok
\* The lock of an owner that ended is recovered while somebody keeps trying, also if its pid lives again.
AbandonedRecovered == \A t \in Toks \cup {EmptyTok} :
  (At(<<>>) = t /\ ~Alive(t)) ~> (At(<<>>) # t \/ \A p \in Procs : pc[p] = "off")
\* A command that starts ends: it gets the lock or dies.
ContenderFinishes == \A p \in Procs : (pc[p] = "link") ~> (pc[p] \in {"cs", "off"})

\* What Windows does not let a live process delete goes away while it lives.
LeftoverRemoved == \A p \in Procs : (left[p] # {}) ~> (left[p] = {})

\* Reachability: each of these must be violated.
WitnessRefusedRight == ~(\E p, q \in Procs : p # q /\ left[p] # {} /\ pc[q] = "right" /\ At(RightOf(Top(q))) = tok[p])
WitnessReclaimed == ~(\E p \in Procs : pc[p] = "unlink" /\ Len(stack[p]) = 1)
WitnessRightReclaimed == ~(\E p \in Procs : pc[p] = "unlink" /\ Len(stack[p]) = 2)
WitnessPidReused == ~(\E t \in Toks : t < next /\ At(<<>>) = t /\ pidUse[tpid[t]] = Other)
WitnessTwin == ~(\E t \in Toks : t < next /\ At(<<>>) = t /\ pidUse[tpid[t]] = Twin)
WitnessStaleView == ~(\E p, q \in Procs : pc[p] = "check" /\ Critical(q))
=============================================================================
