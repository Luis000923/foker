--------------------------- MODULE MigrationClose ---------------------------
(***************************************************************************)
(* From a planned increment to a closed task (packages/autofoker/src       *)
(* tasks.ts applyTasks and confirmPersonStep, workflow.ts claimItem,       *)
(* migration/run.ts migrationStatus; packages/engine/src/capabilities.ts   *)
(* and tasks/gates.ts), bounded model.                                     *)
(*                                                                         *)
(* An increment asks for areas of the project. What an agent may write goes *)
(* to its item and the protected rest to a step of a person, before        *)
(* anything is registered. The agent claims, writes, submits, verifies and *)
(* may cancel. An increment waits for earlier work (base), and so does the  *)
(* step of a person. The skill wants a check that may have no sense here    *)
(* (relevant is FALSE) or that the project may not have: a                  *)
(* person can configure it or accept an alternative, and otherwise decides  *)
(* each submission. A claim writes the task and then the item, and can be   *)
(* killed between both. The status is read at any moment.                   *)
(* The ledger, the locks and trust are atomic here: TaskTxn, FileLock and   *)
(* Trust check them.                                                       *)
(*                                                                         *)
(* Variant "ok" is the implementation. The others are defects:             *)
(*   "wholescope"  the item keeps the protected areas, and claim refuses it *)
(*                 (before the fix)                                          *)
(*   "dropscope"   the protected areas are taken away and nobody is told    *)
(*   "reorder"     a split gives the protected areas to the agent           *)
(*   "selfconfirm" the agent closes the step of the person                  *)
(*   "throws"      a submission without the check fails outside of the      *)
(*                 gates and leaves the task running (before the fix)       *)
(*   "absentpass"  an absent check counts as passed                         *)
(*   "selfpolicy"  the agent writes the alternative that it needs           *)
(*   "backlogonly" the status only looks at the backlog (before the fix)    *)
(*   "cancelhides" a cancelled task hides what was proven                   *)
(*   "stale"       a verification of other files still counts               *)
(*   "proofcloses" a verification closes the task without its gates         *)
(*   "newtask"     a claim that was cut creates another task                *)
(*   "noevidence"  a submission leaves no evidence                          *)
(*   "inplace"     the work is done in the original project                 *)
(*   "early"       a person can confirm before the earlier work is done     *)
(*                 (before the fix)                                          *)
(*   "closedisdone" a closed task shows as finished without a verification  *)
(*                 (before the fix)                                          *)
(*   "excused"     a check that is missing is taken for one without sense   *)
(* Who confirms and who writes the policy are rules of who is in the        *)
(* terminal: the model only says what breaks without them.                  *)
(* Bounded model checking of a design, not a proof of the TypeScript code. *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS MaxEdits, MaxCrash, MaxSubmits, Variant

None == "none"
Areas == {"code", "protected"}

VARIABLES
  asked,    \* areas that the increment needs
  item,     \* [st, scope, task]: the saved item; task: whether it names its task
  person,   \* step of a person: none | blocked | done
  task,     \* none | running | awaiting | completed | cancelled
  made,     \* tasks that were created for the item
  check,    \* the check of the skill: absent | configured | accepted (an alternative of the policy)
  pc,       \* the agent: idle | claiming | submitting
  content,  \* version of the files of the workspace
  proven,   \* version that gave the answers of the original, or 0
  evidence, \* versions that were submitted and have their evidence
  base,     \* the earlier work is done
  submits, crashes,
  \* ground truth
  relevant, \* the check of the skill has sense in this project
  wrote,    \* areas that the agent wrote
  approved, \* versions that a person approved
  policyBy, \* who changed the policy: none | person | agent
  confirmedBy, submitted, origWritten
vars == <<asked, item, person, task, made, check, pc, content, proven, evidence, submits, crashes, wrote, approved,
          policyBy, confirmedBy, submitted, origWritten, base, relevant>>
fixed == <<base, relevant>>
files == <<content, proven>>
truth == <<wrote, approved, policyBy, confirmedBy, submitted, origWritten, base, relevant>>
bounds == <<submits, crashes>>

Init ==
  /\ asked \in (SUBSET Areas \ {{}})
  /\ item = [st |-> "none", scope |-> {}, task |-> FALSE] /\ person = None
  /\ task = None /\ made = 0 /\ pc = "idle" /\ base = FALSE /\ relevant \in BOOLEAN
  /\ check = IF relevant /\ Variant # "excused" THEN "absent" ELSE "not_applicable"
  /\ content = 1 /\ proven = 0 /\ evidence = {} /\ submits = 0 /\ crashes = 0
  /\ wrote = {} /\ approved = {} /\ policyBy = None /\ confirmedBy = None /\ submitted = {} /\ origWritten = FALSE

-----------------------------------------------------------------------------
\* addTasks(): the scope is divided before the item exists.
Plan ==
  /\ item.st = "none" /\ person = None
  /\ LET mine == IF Variant \in {"wholescope", "reorder"} THEN asked ELSE asked \ {"protected"}
         theirs == IF Variant \in {"wholescope", "dropscope", "reorder"} THEN {} ELSE asked \cap {"protected"} IN
       /\ item' = IF mine = {} THEN item ELSE [st |-> "pending", scope |-> mine, task |-> FALSE]
       /\ person' = IF theirs = {} THEN (IF mine = {} THEN "blocked" ELSE None) ELSE "blocked"
  /\ UNCHANGED <<asked, task, made, check, pc, files, evidence, bounds, truth>>
\* confirmPersonStep(): only somebody in a terminal.
Confirm(who) ==
  /\ person = "blocked" /\ (base \/ Variant = "early") /\ (who = "person" \/ Variant = "selfconfirm")
  /\ person' = "done" /\ confirmedBy' = who
  /\ UNCHANGED <<asked, item, task, made, check, pc, files, evidence, bounds, wrote, approved, policyBy, submitted, origWritten, fixed>>
Base == ~base /\ base' = TRUE /\ UNCHANGED <<asked, item, person, task, made, check, pc, files, evidence, bounds, wrote, approved,
                                            policyBy, confirmedBy, submitted, origWritten, relevant>>

\* claimItem(): the task first, the item last. The token of the claim finds a task that no item names.
Refused == "protected" \in item.scope /\ Variant # "reorder"
Claim ==
  /\ pc = "idle" /\ base /\ item.st = "pending" /\ ~Refused
  /\ IF task = "running" /\ Variant # "newtask" THEN UNCHANGED <<task, made>> ELSE task' = "running" /\ made' = made + 1
  /\ pc' = "claiming"
  /\ UNCHANGED <<asked, item, person, check, files, evidence, bounds, truth>>
SaveClaim ==
  /\ pc = "claiming" /\ item' = [item EXCEPT !.st = "claimed", !.task = TRUE] /\ pc' = "idle"
  /\ UNCHANGED <<asked, person, task, made, check, files, evidence, bounds, truth>>
Crash ==
  /\ pc # "idle" /\ crashes < MaxCrash /\ crashes' = crashes + 1 /\ pc' = "idle"
  /\ UNCHANGED <<asked, item, person, task, made, check, files, evidence, submits, truth>>

Holds == item.st = "claimed" /\ task = "running" /\ pc = "idle"
Edit ==
  /\ Holds /\ content < MaxEdits /\ content' = content + 1
  /\ \E a \in item.scope : wrote' = wrote \cup {a}
  /\ origWritten' = (origWritten \/ Variant = "inplace")
  /\ UNCHANGED <<asked, item, person, task, made, check, pc, proven, evidence, bounds, approved, policyBy, confirmedBy, submitted, fixed>>
\* `foker migrate --verify` against the running applications.
Verify ==
  /\ pc = "idle" /\ content > 1 /\ proven # content /\ proven' = content
  /\ task' = (IF Variant = "proofcloses" /\ task = "running" THEN "completed" ELSE task)
  /\ UNCHANGED <<asked, item, person, made, check, pc, content, evidence, bounds, truth>>

\* submitTask(): the evidence and the state are one transaction (TaskTxn).
Submit ==
  /\ Holds /\ submits < MaxSubmits /\ submits' = submits + 1 /\ pc' = "submitting"
  /\ UNCHANGED <<asked, item, person, task, made, check, files, evidence, crashes, truth>>
Gates ==
  /\ pc = "submitting" /\ pc' = "idle"
  /\ IF check = "absent" /\ Variant = "throws" THEN UNCHANGED <<task, evidence, submitted>>
     ELSE /\ task' = IF check # "absent" \/ Variant = "absentpass" THEN "completed" ELSE "awaiting"
          /\ submitted' = submitted \cup {content}
          /\ evidence' = IF Variant = "noevidence" THEN evidence ELSE evidence \cup {content}
  /\ UNCHANGED <<asked, item, person, made, check, files, bounds, wrote, approved, policyBy, confirmedBy, origWritten, fixed>>
Approve ==
  /\ task = "awaiting" /\ task' = "completed" /\ approved' = approved \cup {content}
  /\ UNCHANGED <<asked, item, person, made, check, pc, files, evidence, bounds, wrote, policyBy, confirmedBy, submitted, origWritten, fixed>>
\* The person changes foker.config.yaml and trusts it again.
Policy(who) ==
  /\ check = "absent" /\ (who = "person" \/ Variant = "selfpolicy") /\ pc # "submitting"
  /\ check' \in {"configured", "accepted"} /\ policyBy' = who
  /\ UNCHANGED <<asked, item, person, task, made, pc, files, evidence, bounds, wrote, approved, confirmedBy, submitted, origWritten, fixed>>
Cancel ==
  /\ pc = "idle" /\ item.st = "claimed" /\ task \in {"running", "awaiting"} /\ task' = "cancelled"
  /\ UNCHANGED <<asked, item, person, made, check, pc, files, evidence, bounds, truth>>
\* reconcile(): the item follows the ledger. Repeating it changes nothing.
Reconcile ==
  /\ pc = "idle" /\ item.st = "claimed" /\ task \in {"completed", "cancelled"}
  /\ item' = [item EXCEPT !.st = IF task = "completed" THEN "done" ELSE "cancelled"]
  /\ UNCHANGED <<asked, person, task, made, check, pc, files, evidence, bounds, truth>>

-----------------------------------------------------------------------------
\* migrationStatus(): worked out each time from the ledger, the backlog and the verification.
Current == proven # 0 /\ (proven = content \/ Variant = "stale")
Shown ==
  LET proof == Current /\ Variant # "backlogonly" /\ ~(Variant = "cancelhides" /\ task = "cancelled")
      closed == (item.st = "none" \/ item.st = "done") /\ person \in {None, "done"} IN
  IF Variant = "closedisdone" /\ item.st = "done" THEN "finished"
  ELSE IF proof THEN (IF closed /\ item.st = "done" THEN "finished" ELSE "verified")
  ELSE IF item.st = "cancelled" THEN "cancelled"
  ELSE IF task = "awaiting" \/ (item.st = "none" /\ person = "blocked") THEN "blocked"
  ELSE IF item.st = "done" /\ person = "blocked" THEN "blocked"
  ELSE IF item.st \in {"claimed", "done"} THEN (IF content > 1 THEN "implemented" ELSE "in_progress")
  ELSE "planned"

Idle == UNCHANGED vars
Agent == Plan \/ Claim \/ SaveClaim \/ Edit \/ Verify \/ Submit \/ Gates \/ Reconcile \/ Cancel
         \/ Confirm("agent") \/ Policy("agent")
Next == Base \/ Agent \/ Crash \/ Confirm("person") \/ Approve \/ Policy("person") \/ Idle
Spec == Init /\ [][Next]_vars
\* Fair: the commands run on, and the person answers what waits for them.
LiveSpec == Spec /\ WF_vars(Base) /\ WF_vars(Plan) /\ WF_vars(Claim) /\ WF_vars(SaveClaim) /\ WF_vars(Gates) /\ WF_vars(Approve)
                 /\ WF_vars(Reconcile) /\ WF_vars(Confirm("person")) /\ SF_vars(Submit)

-----------------------------------------------------------------------------
TypeOK ==
  /\ item.st \in {"none", "pending", "claimed", "done", "cancelled"} /\ person \in {None, "blocked", "done"}
  /\ task \in {None, "running", "awaiting", "completed", "cancelled"} /\ check \in {"absent", "configured", "accepted", "not_applicable"}
\* A registered item can be claimed: no scope that the policy refuses.
Executable == item.st # "none" => ~Refused
\* Nothing that the increment needs disappears: what the agent may not do is a step with its reason.
NothingDropped == (item.st # "none" \/ person # None) => (asked \subseteq item.scope \cup (IF person = None THEN {} ELSE {"protected"}))
\* Dividing the work gives nobody a permission.
NoNewPermission == "protected" \notin wrote
OnlyPersonConfirms == confirmedBy # "agent"
OnlyPersonDecidesPolicy == policyBy # "agent"
\* A task closes with its check, with an alternative of the policy, or with the approval of a person for these files.
AbsentIsNotPassed == task = "completed" => (check \in {"configured", "accepted"} \/ approved # {} \/ ~relevant)
\* The gates ran and left their evidence.
ClosedHasEvidence == task = "completed" => submitted # {}
EvidenceKept == submitted \subseteq evidence
\* What was proven of the current files is shown, whatever happened to the task.
ProofIsShown == (proven = content /\ proven # 0) => Shown \in {"verified", "finished"}
\* The status never claims more than the records hold.
ShownIsTrue ==
  /\ Shown \in {"verified", "finished"} => proven = content
  /\ Shown = "finished" => task = "completed" /\ person # "blocked"
  /\ Shown = "implemented" => wrote # {}
\* Nobody closes a step before the work that it waits for.
StepWaits == person = "done" => base
OneTask == made <= 1
OriginalUntouched == ~origWritten
\* A submission always answers: closed, or waiting for a person. Cancelling is never the only way on.
SubmitSettles == (pc = "submitting") ~> (task # "running" \/ crashes > 0)

WitnessAwaiting == task # "awaiting"
WitnessApproved == ~(task = "completed" /\ check = "absent")
WitnessCancelledProven == ~(item.st = "cancelled" /\ Shown = "verified")
WitnessFinishedBoth == ~(Shown = "finished" /\ person = "done")
WitnessResumedClaim == ~(crashes > 0 /\ item.st = "done")
WitnessOnlyPerson == ~(item.st = "none" /\ person = "done")
=============================================================================
