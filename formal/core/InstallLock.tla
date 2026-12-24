---------------------------- MODULE InstallLock ----------------------------
(***************************************************************************)
(* The lock of the installer (packages/install/src/state.ts acquireLock),   *)
(* bounded model. The highest lock.<n> is the lock: a process links n + 1    *)
(* when n is released or its owner ended, lists again and gives up if there *)
(* is a higher one. Every step can be interleaved or killed. A process that *)
(* ended can have its pid reused by another program.                        *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "pidonly"   a reused pid keeps an abandoned lock (before the fix)      *)
(*   "norelist"  the directory is not listed again after the link           *)
(*   "overwrite" the generation is replaced instead of linked               *)
(*   "steal"     the lock is taken from a live owner                        *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
\* Bounded generations and process starts; token identity abstracts PID and start time.
\* pidUse[t] = -1 represents an unrelated live process reusing owner t PID.
\* The source currently implements pidonly; ok models the start-time check.
\* File reads, links, directory listings, individual deletes and renames are steps.
\* Crashes can occur between any steps. Other I/O failures and timeouts are omitted.
EXTENDS Integers, FiniteSets, TLC
CONSTANTS Procs, MaxGen, MaxTok, Variant
Gens == 1..MaxGen
Toks == 1..MaxTok
VARIABLES files, pc, tok, nextTok, seen, own, pidUse, recreated, taken
vars == <<files, pc, tok, nextTok, seen, own, pidUse, recreated, taken>>
\* files maps generation to 0 (absent), -1 (released), or an owner token.
Alive(t) == t \in Toks /\ \E p \in Procs : tok[p] = t /\ pc[p] # "off"
Free(g) == files[g] = -1 \/ (files[g] \in Toks /\
  (Variant = "steal" \/ IF Variant = "pidonly" THEN pidUse[files[g]] = 0 ELSE ~Alive(files[g])))
Present == {g \in Gens : files[g] # 0}
Max(s) == IF s = {} THEN 0 ELSE CHOOSE x \in s : \A y \in s : y <= x
Init == /\ files = [g \in Gens |-> 0]
 /\ pc = [p \in Procs |-> "off"] /\ tok = [p \in Procs |-> 0]
 /\ nextTok = 1 /\ seen = [p \in Procs |-> {}] /\ own = [p \in Procs |-> 0]
 /\ pidUse = [t \in Toks |-> 0] /\ recreated = FALSE /\ taken = FALSE
Go(p, x) == pc' = [pc EXCEPT ![p] = x]
Start(p) == /\ pc[p] = "off" /\ nextTok <= MaxTok
 /\ tok' = [tok EXCEPT ![p] = nextTok] /\ pidUse' = [pidUse EXCEPT ![nextTok] = nextTok]
 /\ nextTok' = nextTok + 1 /\ Go(p, "list")
 /\ UNCHANGED <<files, seen, own, recreated, taken>>
List(p) == /\ pc[p] = "list" /\ seen' = [seen EXCEPT ![p] = Present]
 /\ Go(p, "free") /\ UNCHANGED <<files, tok, nextTok, own, pidUse, recreated, taken>>
Decide(p) == /\ pc[p] = "free"
 /\ Go(p, IF Max(seen[p]) = 0 \/ Free(Max(seen[p])) THEN "link" ELSE "list")
 /\ UNCHANGED <<files, tok, nextTok, seen, own, pidUse, recreated, taken>>
Link(p) == /\ pc[p] = "link" /\ Max(seen[p]) < MaxGen
 /\ LET g == Max(seen[p]) + 1 IN
  /\ IF files[g] = 0 \/ Variant = "overwrite"
      THEN /\ files' = [files EXCEPT ![g] = tok[p]] /\ own' = [own EXCEPT ![p] = g]
           /\ taken' = (taken \/ (Max(seen[p]) # 0 /\ files[Max(seen[p])] \in Toks /\ ~Alive(files[Max(seen[p])])))
           /\ Go(p, IF Variant = "norelist" THEN "delete" ELSE "relist")
      ELSE /\ UNCHANGED <<files, own, taken>> /\ Go(p, "list")
 /\ UNCHANGED <<tok, nextTok, seen, pidUse, recreated>>
Relist(p) == /\ pc[p] = "relist"
 /\ Go(p, IF \E g \in Present : g > own[p] THEN "withdraw" ELSE "delete")
 /\ UNCHANGED <<files, tok, nextTok, seen, own, pidUse, recreated, taken>>
Delete(p) == /\ pc[p] = "delete"
 /\ (IF seen[p] = {} THEN Go(p, "cs") /\ UNCHANGED <<seen, files>>
    ELSE \E g \in seen[p] : /\ files' = [files EXCEPT ![g] = 0]
      /\ seen' = [seen EXCEPT ![p] = @ \ {g}] /\ UNCHANGED pc)
 /\ UNCHANGED <<tok, nextTok, own, pidUse, recreated, taken>>
Leave(p) == /\ pc[p] = "cs" /\ Go(p, "release")
 /\ UNCHANGED <<files, tok, nextTok, seen, own, pidUse, recreated, taken>>
Release(p) == /\ pc[p] \in {"release", "withdraw"}
 /\ files' = [files EXCEPT ![own[p]] = -1]
 /\ recreated' = (recreated \/ (files[own[p]] = 0 /\ \E g \in Present : g > own[p]))
 /\ Go(p, IF pc[p] = "withdraw" THEN "list" ELSE "end")
 /\ UNCHANGED <<tok, nextTok, seen, own, pidUse, taken>>
End(p) == /\ pc[p] = "end" /\ Go(p, "off")
 /\ pidUse' = [pidUse EXCEPT ![tok[p]] = 0]
 /\ UNCHANGED <<files, tok, nextTok, seen, own, recreated, taken>>
Crash(p) == /\ pc[p] # "off" /\ Go(p, "off")
 /\ pidUse' = [pidUse EXCEPT ![tok[p]] = 0]
 /\ UNCHANGED <<files, tok, nextTok, seen, own, recreated, taken>>
Reuse(t) == /\ pidUse[t] = 0 /\ t < nextTok /\ ~Alive(t)
 /\ pidUse' = [pidUse EXCEPT ![t] = -1]
 /\ UNCHANGED <<files, pc, tok, nextTok, seen, own, recreated, taken>>
Step(p) == List(p) \/ Decide(p) \/ Link(p) \/ Relist(p) \/ Delete(p) \/ Leave(p) \/ Release(p) \/ End(p)
Next == (\E p \in Procs : Start(p) \/ Step(p) \/ Crash(p)) \/ (\E t \in Toks : Reuse(t))
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ \A p \in Procs : WF_vars(Step(p)) /\ WF_vars(Start(p))
Critical(p) == pc[p] \in {"cs", "release"}
TypeOK == /\ files \in [Gens -> {-1, 0} \cup Toks] /\ pc \in [Procs -> {"off", "list", "free", "link", "relist", "delete", "cs", "release", "withdraw", "end"}]
 /\ tok \in [Procs -> 0..MaxTok] /\ own \in [Procs -> 0..MaxGen] /\ seen \in [Procs -> SUBSET Gens]
 /\ pidUse \in [Toks -> {-1, 0} \cup Toks] /\ nextTok \in 1..(MaxTok+1) /\ recreated \in BOOLEAN /\ taken \in BOOLEAN
MutualExclusion == \A p, q \in Procs : Critical(p) /\ Critical(q) => p = q
HolderIsHighest == \A p, q \in Procs : Critical(p) /\ Critical(q) /\ p # q => ~(own[q] > own[p] /\ files[own[q]] = tok[q])
\* Progress is conditional on a contender continuing and space remaining in the bound.
\* The all-off alternative accounts for the finite number of starts.
AbandonedRecovered == \A t \in Toks : (\E g \in Gens : files[g] = t /\ ~Alive(t)) ~> (~(\E g \in Gens : files[g] = t) \/ (\A p \in Procs : pc[p] = "off") \/ Max(Present) = MaxGen)
WitnessRecreated == ~recreated
WitnessTakeover == ~taken
WitnessPidReused == ~(\E t \in Toks : pidUse[t] = -1 /\ \E g \in Gens : files[g] = t)
=============================================================================
