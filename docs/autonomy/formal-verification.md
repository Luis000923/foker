# Autonomy: formal verification (TLA+/TLC)

`formal/budget/Autonomy.tla` is a bounded model of an autonomous run under human authority. It reuses the Token
Budget toolchain: the pinned TLC jar, `scripts/verify-formal.mjs` and the profiles in `formal/budget/checks.json`
(see [the budget document](../budget/formal-verification.md) for tooling and profiles).

```sh
node scripts/verify-formal.mjs --profile fast        # < 2 min, every invariant and every negative control
node scripts/verify-formal.mjs --profile standard
node scripts/verify-formal.mjs --profile exhaustive
```

This is bounded model checking of a design, not a proof of the TypeScript code.

## What is modelled

| Model element | Code it stands for |
|---|---|
| `Claim`, `Renew`, `Takeover`, `epoch`, `held`, `live` | Session leases with epochs and `--takeover` fencing (ADR-054); a stale session cannot write |
| `Validate`, `Submit`, `ev` | Validation evidence and the submit gate; FKR-POL-010 blocks without trust |
| `HumanTrust`, `HumanUnblock`, `HumanApprove`, `HumanCancel`, `HumanReactivate` | Human-only operations (`authz/model.ts`, ADR-050/051) |
| `HumanGrant`, `GrantExpires`, `GrantApprove`, `gUses` | Approval grants and bundles: expiry, `max_uses` consumed under the store lock. A person may grant before the covered task is submitted (a bundle that also lists planned items), which `HumanGrant` already allows at any time |
| `GrantScope`, `gBound`, `ChangeCommands` | A grant covers an exact scope (the bundle entry paths) and is bound to the `commands_hash` of its creation; changing the declared commands unbinds every grant and the trust (ADR-056) |
| `Enforced`, `appr` | Who approved each task: a person, a grant (never in enforced mode) or, in a control, trust alone |
| `Recover`, `attempts`, `spent` | Recovery catalog: a `stopped` task (the engine's REJECTED, or an approval invalidated by stale evidence) is revalidated by the agent following a proposal, within the attempt limit and the run budget. A `blocked` task (the engine's BLOCKED) is never recovered |
| `Invalidate` | Evidence that becomes stale after another change; also the engine's re-run of the approval gate on edited evidence (`resolveTask` -> RUNNING, nothing approved) |
| `Interrupt` | A crash or provider stop: the lease dies, nothing is lost |

## Properties

| # | Property | Kind | Statement |
|---|---|---|---|
| 1 | `NoSelfAuthorization` | invariant | Only a person creates trust or grants |
| 2 | `NoExpiredUse` | invariant | An expired grant never approves |
| 3 | `UsesBounded` | invariant | Grant uses never exceed `MaxUses` |
| 4 | `CancelledStays` | action | A cancelled task leaves that state only by `HumanReactivate` |
| 5 | `SingleOwner`, `LeaseRespected` | invariant, action | At most one session holds the current epoch; only the live owner writes (validate, submit, follow a recovery proposal) |
| 6 | `DoneNeedsEvidence` | invariant | No task completes without valid evidence |
| 7 | `WorkPreserved` | invariant | Recovery never discards user work |
| 8 | `BudgetRespected` | invariant | Recovery spending never exceeds the budget |
| 9 | `BoundedRecovery` | invariant | Recovery attempts per task stay within the limit |
| 10 | `IndependentProgress` | liveness | Independent tasks finish while another waits for a person |
| 11 | `GrantMatches` | invariant | A grant approves only inside its exact scope and while its commands still match |
| 12 | `ApprovalAuthority` | invariant | A task that needs approval completes only by a person, or by a grant outside enforced mode; trust never approves |
| — | `BlockNeedsHuman` | action | A `blocked` task leaves that state only by `HumanUnblock` or `HumanCancel` |
| — | `TrustBlockNeedsHuman` | action | A trust block clears only after a person trusts and unblocks (or cancels) |

`IndependentProgress` holds under explicit assumptions, stated in the model: agents only (no person acts, no
crash, no invalidation), trust already given, a budget that covers every allowed recovery, and strong fairness
on successful validation (a check that keeps being retried eventually passes). An independent task may also end
stopped after its own attempts run out; it then waits for a person and never blocks the others.

## Negative controls

Each control enables one defect through `Variant` and must break exactly the named property. A control that
passed would show that the property is vacuous.

| Variant | Defect | Must violate |
|---|---|---|
| `selftrust` | An agent grants trust | `NoSelfAuthorization` |
| `expired` | An expired grant is consumed | `NoExpiredUse` |
| `racyuses` | Grant uses read outside the lock, written later | `UsesBounded` |
| `nofence` | Takeover without an epoch bump | `SingleOwner` |
| `nolease` | A session writes after its lease died | `LeaseRespected` |
| `agentunblock` | Recovery also clears a task that waits for a person | `BlockNeedsHuman` |
| `unbound` | A grant still approves after the commands changed | `GrantMatches` |
| `universal` | A grant approves a task outside its scope | `GrantMatches` |
| `enforcedgrant` | A grant approves in enforced mode | `ApprovalAuthority` |
| `trustapproves` | Trust alone completes a task that needs approval | `ApprovalAuthority` |
| `noevidence` | Submit without valid evidence | `DoneNeedsEvidence` |
| `reset` | Recovery discards user work | `WorkPreserved` |
| `nobudget` | Recovery ignores the budget | `BudgetRespected` |
| `nolimit` | Recovery without an attempt limit | `BoundedRecovery` |
| `autoreopen` | A cancelled task resumes by itself | `CancelledStays` |
| `serial` | One waiting task stops the whole run | `IndependentProgress` |

The `racyuses` and `nobudget` controls use domains where the defect is reachable (two tasks need an approval;
budget 1). The correct variant passes on those same domains.

## Results

TLC 2026.12.16 on 2026-12-21, 16-thread workstation. Every check finished with the expected verdict.

| Configuration | Profiles | Domain | Distinct states | Depth | Time |
|---|---|---|---|---|---|
| `AutonomyFast.cfg` | fast, standard | 2 tasks (1 needs approval), 2 sessions, epochs ≤ 2, 1 attempt, budget 2 | 903,280 | 26 | 13 s |
| `AutonomyStandard.cfg` | standard, exhaustive | 2 tasks, 2 sessions, epochs ≤ 3, 2 attempts, budget 3 | 7,162,864 | 34 | 98 s |
| `Autonomy.cfg` | exhaustive | 3 tasks (1 needs approval), 2 sessions, epochs ≤ 2, 1 attempt, budget 2 | 208,832,936 | 34 | 85 min 16 s (5 GB heap) |
| `AutonomyEnforced.cfg` | all | as `AutonomyFast`, `Enforced = TRUE` (no grant approves) | 887,320 | 26 | 13 s |
| `AutonomyLive.cfg` | all | `IndependentProgress`, 2 tasks, trust given | 289 | 11 | 2 s |
| 16 `AutonomyControl*.cfg` | all | as `AutonomyFast` | 97 – 561,630 | ≤ 14 | ≤ 3 s each |

An earlier exhaustive run, before `Renew` and `LeaseRespected` existed, also passed. An independent review then
found that the model let a session write after its lease died; the fix and the `nolease` control were added and
every configuration was run again. A later review found that `Recover` cleared a `blocked` task without a person;
the model now separates `stopped` (agent-recoverable) from `blocked` (human only), adds `BlockNeedsHuman` and the
`agentunblock` control. The final review also found that recovery had no lease guard and that grants carried no
scope, command binding or approval authority: `Recover` now needs the live fenced owner (covered by
`LeaseRespected`), grants carry `GrantScope` and `gBound`, enforced mode and the approving authority are modelled,
with `GrantMatches`, `ApprovalAuthority` and four more controls. Every configuration was run again (numbers above).

## Limits and correspondence

- Two sessions, two or three tasks, one grant, epochs up to 3, recovery attempts up to 2: larger domains were
  not run.
- Sessions are symmetric (`SYMMETRY`) in the safety configurations, not in the liveness one.
- A single grant stands for a bundle entry; categories, paths and exclusions are checked by unit tests
  (`resolve-bundle.test.ts`), not by the model.
- Recovery is abstract: every recovery is a proposal the agent executes inside its own task (the engine runs no
  recovery command); that the engine runs nothing and that proposals stop on a cycle is covered by
  `resolve-recovery.test.ts`.
- Budget reservations, phases and QA shares are modelled in `Budget.tla`/`BudgetFeasible.tla`; this model only
  charges recovery cost against a bound.
- Requirements, planning and the installer are outside the model.
