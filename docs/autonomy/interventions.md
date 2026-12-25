# Human interventions in an autonomous run

Audit of every point where a Foker run stops for a person, from install to delivery (issue #24, second phase).
Each point is classified, and the change in this phase is stated. Classification:

- **REQUIRED_HUMAN**: a person must decide; the agent never does it for them.
- **PREAUTHORIZABLE**: a person may decide in advance, bounded (grant or bundle).
- **AUTOMATICALLY_RESOLVABLE**: safe, deterministic, already authorized; Foker resolves it.
- **PREVENTABLE**: it can be detected before work is wasted.
- **RECOVERABLE**: state survives; the run resumes without losing work.
- **UNNECESSARY**: the stop adds no safety; removed.
- **UNKNOWN**: not enough evidence; the block is kept.

Token cost is qualitative: *high* means the agent loses finished work or context and redoes it; *low* means one
command.

| ID | Point (where) | Class | Cause | Frequency | Risk if automated | Reversible | Cost before | Change in this phase |
|---|---|---|---|---|---|---|---|---|
| INT-01 | Trust missing at `task submit` (`tasks/gates.ts`, FKR-POL-010) | REQUIRED_HUMAN, PREVENTABLE | Trust was checked only at submit; claim and begin never looked | Every new project and every change of a validation script | Arbitrary command execution | Yes | High: implementation done, then blocked | Read-only `trustPreflight` at session start, `doctor`, `task begin` and `autofoker claim`; the person learns before any file changes. Submit stays BLOCKED without trust |
| INT-02 | `task unblock` (`authz/model.ts`, humanOnly) | REQUIRED_HUMAN | BLOCKED needs a human judgement | Per blocked task | Bypass of every gate | Yes | Low | Unchanged; grouped in `foker autonomy pending` |
| INT-03 | `foker trust` needs a TTY | REQUIRED_HUMAN | Confirmation must come from a person | Once per command set | Self-granted trust | Yes | Low | The installer offers the existing interactive flow only with a real TTY, outside agent sessions and CI, never with `--yes` |
| INT-04 | Trust in enforced mode (signed challenge, ADR-050) | REQUIRED_HUMAN | Identity-bound decision | Rare | Forged identity | Yes | Low | Unchanged; preflight prints the signed command |
| INT-05 | Creating approval grants (`approvals grant`, TTY) | REQUIRED_HUMAN | A person delegates bounded approvals | Per batch of work | Unbounded approval | Yes (revoke) | Low | Bundles: one confirmation for several bounded entries; `approvals propose` builds the bundle from pending tasks; `foker autonomy` may add planned items with an exact-file scope (one entry per item, one use, exact paths, reserved for the task begun for that item with the same description and scope) so later approvals of the same kind are decided in the same review |
| INT-06 | `task approve` for dependency/approval-path changes | REQUIRED_HUMAN, PREAUTHORIZABLE | Category needs a reviewer | Per such task | Unreviewed change | Yes | Medium | Covered by a matching, unexpired grant or bundle entry with uses left |
| INT-07 | Approval in enforced mode | REQUIRED_HUMAN | Signed approval | Rare | Forged approval | Yes | Low | Unchanged; no grants in enforced |
| INT-08 | Stale lease after a crash | RECOVERABLE | Process died holding the lease | Occasional | Two owners | Yes | Medium | Unchanged (ADR-054 epochs); modelled in `Autonomy.tla` |
| INT-09 | Check cannot run (signal, timeout) | AUTOMATICALLY_RESOLVABLE when transient, else UNKNOWN | Flaky process or environment | Occasional | Masking a real failure | Yes | Medium | Proposed retry: the agent re-runs the declared check inside its claimed task and resubmits (once); the engine runs nothing, so submit gates judge any change |
| INT-10 | Protected or secret path touched | REQUIRED_HUMAN | Policy | Rare | Secret exposure | Partly | Low | Unchanged; recovery never writes there and fails closed |
| INT-11 | Baseline tampered | REQUIRED_HUMAN | Integrity | Rare | Hidden change | Yes | Low | Unchanged |
| INT-12 | Budget raise (FKR-BUD-003) | REQUIRED_HUMAN | Spending decision | Per exhausted budget | Overspend | No | Low | Grouped in `autonomy pending`; recoveries never use protected QA shares; after the raise `reconcile` re-queues items the budget refused in this run, once dependencies, trust, state and the remaining budget are checked again (never paused, cancelled or otherwise blocked items); between a sufficient raise and that `reconcile`, `autonomy` shows the item as the agent's next step (`foker autofoker reconcile`), not as a new decision for the person, while a raise still too small keeps the decision with the person |
| INT-13 | Budget release of uncertain reservations | REQUIRED_HUMAN | Usage unknown | Rare | Undercount | No | Low | Unchanged |
| INT-14 | Concurrent session (`--takeover`) | PREVENTABLE | Another session holds the run | Provider switch | Two owners | Yes | Low | Unchanged; `autonomy status` shows the holder |
| INT-15 | Branch changed (`--accept-changes`) | PREVENTABLE | Resume on a moved branch | Occasional | Lost work | Yes | Low | Unchanged |
| INT-16 | Provider switch | RECOVERABLE | Session ends | Per switch | Two owners | Yes | Medium | Checkpoint carries the next ready item and the pending human decisions |
| INT-17 | Stale generated artifacts / pending build | AUTOMATICALLY_RESOLVABLE | `generate-check` fails or TS6305 | Frequent in monorepos | Writes outside scope if the engine ran it | Yes | Medium | Diagnosis proposes the declared `generate`/`build` check for the agent to run inside its own task; scope and gates apply at submit |
| INT-18 | Evidence stale after another change | AUTOMATICALLY_RESOLVABLE | Files changed after validation | Frequent | Approving outdated evidence | Yes | Medium | When the evidence no longer matches its record, `resolveTask` applies the approval gate's own invalidation (back to RUNNING, nothing approved) so the agent revalidates before a person is asked; otherwise proposes `foker task verify` (not in enforced) |
| INT-19 | Dependent task of a blocked task | PREVENTABLE | It used to stop or fail the run | Per block | None | Yes | High: run stopped | Marked `waiting` with reason; independent items continue |
| INT-20 | Install: language question | REQUIRED_HUMAN (once) | User preference | Once | None | Yes | Low | Unchanged; skipped without TTY |
| INT-21 | Init and recognition | none | Zero-config, no prompts | — | — | — | — | No stop found |
| INT-22 | Requirements clarification | REQUIRED_HUMAN when ambiguous | Product decision | Per ambiguity | Wrong feature | Yes | Medium | Unchanged; not in scope of this phase |

Every stopped item records why and who caused it (`stop` in the Autofoker state), and `foker autonomy status`
groups stopped items by cause:

- `person_request`: a pause or cancellation confirmed by the person in an interactive terminal outside agent
  sessions and CI;
- `agent_cancel`: an agent session marker or an MCP client;
- `unconfirmed_request`: a script, CI, a declined confirmation or an older record, never reported as the person;
- `security_policy`: a gate or a required approval blocked the task;
- `budget`: the Token Budget refused the claim;
- `interrupted`: Foker itself ended the task.

A task cancellation keeps its origin in the hash-chained ledger reason (`cancel:agent:<host>`, `cancel:terminal`).
The record is declarative (L0): it authorizes nothing and changes no gate. `unpause` is the person's decision, and it is
checked where the state changes, not in the command line ([ADR-070](../adr/ADR-070-who-leaves-a-pause.md)): with an
authorization registry it needs a signature (`item.resume`); without one, a terminal outside any agent session and a
confirmation. An agent that detaches from its session and opens a terminal of its own cannot be told from a person
without a registry.

Nothing was classified UNNECESSARY: every remaining stop protects trust, scope, identity or spending. The phase
reduces *avoidable* interventions by detecting them earlier (INT-01), grouping them (INT-05, INT-06,
`autonomy pending`) and resolving safe cases (INT-09, INT-17, INT-18, INT-19); it does not remove mandatory ones.

Limits of this audit: frequencies come from the code paths and the benchmark scenario mix, not from field
telemetry; token costs are qualitative. See [benchmark.md](benchmark.md) and
[formal-verification.md](formal-verification.md).
