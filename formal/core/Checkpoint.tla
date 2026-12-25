---------------------------- MODULE Checkpoint -----------------------------
(***************************************************************************)
(* Checkpoints of an Autofoker run: numbering, chain, retention and the     *)
(* recovery point (packages/autofoker/src/checkpoint.ts writeCheckpoint,    *)
(* readCheckpoints and prune), bounded model.                               *)
(*                                                                         *)
(* A checkpoint is one file, written with a rename, that names the one that *)
(* its writer took as the latest (prev). Then the retention removes the old *)
(* ones, file by file, except the pauses. The process can die between two   *)
(* files, a removal can fail (the file is open on Windows), and a file can  *)
(* be damaged or lost by something else. The next resume starts from the    *)
(* latest checkpoint that the reader trusts. Writers hold a lock: FileLock. *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "prevonly"  a checkpoint is good only next to the one before it: after *)
(*               a damaged file every later one is refused (before the fix) *)
(*   "nochain"   any readable file is trusted                               *)
(*   "headless"  a file without prev is always the start of a chain         *)
(*   "strict"    without a linked file there is no recovery point at all   *)
(*   "reuse"     the number of a damaged file is used again                 *)
(*   "pauses"    the retention removes the pauses too                       *)
(*   "keepone"   the retention keeps only the newest                        *)
(*   "first"     the retention runs before the new file is written, and     *)
(*               counts it                                                  *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxSeq, Retain, MaxFault, MaxCrash, Variant
Seqs == 1..MaxSeq
Max(S) == CHOOSE x \in S : \A y \in S : y <= x

VARIABLES
  file,    \* seq -> [st: none | ok | bad, prev, pause]; the content of a file is its number
  doomed,  \* files that the running retention still has to remove
  busy,    \* a writer is between its write and the end of its retention
  todo,    \* variant "first": the file that is written after the retention
  crashes, faults,
  planted, \* ground truth: files that no writer made
  newest,  \* ground truth: last file that a writer finished, 0 when something damaged it or lost it or the one before
  paused   \* ground truth: pauses that nothing damaged or lost
vars == <<file, doomed, busy, todo, crashes, faults, planted, newest, paused>>
Nothing == [st |-> "none", prev |-> 0, pause |-> FALSE]

Init == /\ file = [s \in Seqs |-> Nothing] /\ doomed = {} /\ busy = FALSE /\ todo = 0 /\ crashes = 0 /\ faults = 0
        /\ planted = {} /\ newest = 0 /\ paused = {}
-----------------------------------------------------------------------------
(* readCheckpoints *)
Present == {s \in Seqs : file[s].st # "none"}
Good == {s \in Seqs : file[s].st = "ok"}
\* First of its chain, or linked to a file that is here (anchored in the code).
Anchored(s) ==
  LET p == file[s].prev IN
  IF Variant = "prevonly" THEN p = 0 \/ (p = s - 1 /\ p \in Good)
  ELSE IF p = 0 THEN s = 1 \/ Variant = "headless" \/ (s - 1) \in Present \ Good
  ELSE IF s - 1 \in Good THEN p \in Good ELSE s - 1 \in Present
Accepted == {s \in Good : Anchored(s) \/ (s - 1) \notin Good}
Read == LET anc == {s \in Accepted : Anchored(s)} IN
        IF Variant = "nochain" THEN Good ELSE IF anc = {} THEN (IF Variant = "strict" THEN {} ELSE Accepted) ELSE {s \in Accepted : s <= Max(anc)}
\* The newest of Read, without building it: the last linked one, or the last one when none is linked.
Latest == IF Variant = "nochain" THEN Max(Good \cup {0})
          ELSE LET anc == {s \in Good : Anchored(s)} IN
               IF anc # {} THEN Max(anc) ELSE IF Variant = "strict" THEN 0 ELSE Max(Accepted \cup {0})
-----------------------------------------------------------------------------
(* writeCheckpoint and prune, under the lock *)
NextSeq == IF Variant = "reuse" THEN Latest + 1 ELSE IF Present = {} THEN 1 ELSE Max(Present) + 1
Keep == IF Variant = "keepone" THEN 1 ELSE Retain
Newest(S, n) == {s \in S : Cardinality({x \in S : x > s}) < n}
Old(S, pauses) == {s \in S \ Newest(S, Keep) : s \notin pauses \/ Variant = "pauses"}
Pauses == {s \in Seqs : file[s].pause}
Write ==
  /\ ~busy /\ NextSeq \in Seqs /\ busy' = TRUE
  /\ \E p \in BOOLEAN :
       /\ file' = [file EXCEPT ![NextSeq] = [st |-> "ok", prev |-> Latest, pause |-> p]]
       /\ IF Variant = "first" THEN todo' = NextSeq ELSE todo' = 0
       /\ doomed' = Old(Read \cup {NextSeq}, IF p THEN Pauses \cup {NextSeq} ELSE Pauses)
       /\ paused' = (IF p THEN paused \cup {NextSeq} ELSE paused)
  /\ newest' = NextSeq /\ UNCHANGED <<crashes, faults, planted>>
\* From the newest of the old ones to the oldest. A removal that fails leaves the file for the next write.
Prune ==
  /\ busy /\ doomed # {} /\ LET s == Max(doomed) IN
       /\ doomed' = doomed \ {s}
       /\ \/ file' = [file EXCEPT ![s] = Nothing] /\ UNCHANGED faults
          \/ faults < MaxFault /\ faults' = faults + 1 /\ UNCHANGED file
  /\ UNCHANGED <<busy, todo, crashes, planted, newest, paused>>
Finish == busy /\ doomed = {} /\ busy' = FALSE /\ todo' = 0 /\ UNCHANGED <<file, doomed, crashes, faults, planted, newest, paused>>
Crash ==
  /\ busy /\ crashes < MaxCrash /\ crashes' = crashes + 1 /\ busy' = FALSE /\ doomed' = {} /\ todo' = 0
  /\ IF todo # 0 THEN file' = [file EXCEPT ![todo] = Nothing] ELSE UNCHANGED file
  /\ UNCHANGED <<faults, planted, newest, paused>>
-----------------------------------------------------------------------------
(* Faults from outside *)
Fault == faults < MaxFault /\ faults' = faults + 1
\* A checkpoint whose file before it was lost cannot be told from a planted one: it is no longer expected. Nor is one
\* that named an older file, because the one before it was isolated, once that older file is damaged as well.
Harm(s, to) == /\ file' = [file EXCEPT ![s] = to] /\ newest' = (IF newest = s \/ (to = Nothing /\ newest = s + 1) \/ (newest # 0 /\ s # newest - 1 /\ file[newest].prev = s) THEN 0 ELSE newest)
               /\ paused' = paused \ {s}
Damage == /\ Fault /\ ~busy /\ \E s \in Good : Harm(s, [file[s] EXCEPT !.st = "bad"])
          /\ UNCHANGED <<doomed, busy, todo, crashes, planted>>
Lose == /\ Fault /\ ~busy /\ \E s \in Present : Harm(s, Nothing)
        /\ UNCHANGED <<doomed, busy, todo, crashes, planted>>
\* A file that no writer made: far ahead, naming a real predecessor, or anywhere and naming none.
Plant ==
  /\ Fault /\ ~busy /\ planted = {} /\ Present # {}
  /\ \E s \in (Max(Present) + 1)..MaxSeq, p \in Present \cup {0} :
       /\ p = 0 \/ s > Max(Present) + 1
       /\ file' = [file EXCEPT ![s] = [st |-> "ok", prev |-> p, pause |-> FALSE]] /\ planted' = {s}
  /\ UNCHANGED <<doomed, busy, todo, crashes, newest, paused>>
Next == Write \/ Prune \/ Finish \/ Crash \/ Damage \/ Lose \/ Plant
Spec == Init /\ [][Next]_vars
-----------------------------------------------------------------------------
TypeOK == /\ \A s \in Seqs : file[s].st \in {"none", "ok", "bad"} /\ file[s].prev < s
          /\ doomed \subseteq Seqs /\ newest \in 0..MaxSeq
\* The recovery point is the last checkpoint that was written, whatever happened to the ones before it.
NewestIsUsed == (newest # 0 /\ planted = {}) => Latest = newest
\* A pause that nothing damaged is never removed.
PausesKept == \A s \in paused : file[s].st = "ok"
\* While a file can be read there is a recovery point.
AlwaysAPoint == Good # {} => Latest # 0
\* A damaged file stays: it is the evidence of what happened, and its number is not used again.
DamageIsKept == [][\A s \in Seqs : file[s].st = "bad" => (file'[s].st = "bad" \/ faults' > faults)]_vars
\* A file that no writer made is not the recovery point when nothing else is wrong.
\* With the start of the history damaged as well, it looks like history that the retention shortened: a known limit.
PlantedIsRefused == (planted # {} /\ faults = 1 /\ newest < Max(planted)) => Latest \notin planted
\* One damaged file leaves a recovery point near the end: the retention never leaves a single checkpoint.
OneFaultIsNotAll == (~busy /\ faults = 0 /\ crashes = 0 /\ Cardinality(Present) > 0 /\ Max(Present) >= 2) => Cardinality(Good) >= 2

WitnessGoesOnAfterDamage == ~(newest # 0 /\ \E s \in Seqs : file[s].st = "bad" /\ s < newest)
WitnessOldPause == ~(\E s \in paused : s < MaxSeq /\ file[s + 1].st = "none" /\ s + 2 < newest)
WitnessCutRetention == ~(~busy /\ crashes > 0 /\ Cardinality(Good) > Retain /\ paused = {})
WitnessFallsBack == ~(newest = 0 /\ Latest # 0)
=============================================================================
