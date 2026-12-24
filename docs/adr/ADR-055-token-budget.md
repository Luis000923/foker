# ADR-055 · Token Budget: hierarchical budgets, reservations and normalized usage

- **Status**: Proposed (issue #26). Implemented in `main`, included in 0.1.6; acceptance pending
- **Extends**: ADR-043 (Autofoker, `usage`), ADR-054 (continuity), ADR-051 (human decisions).
- **Guide**: [docs/budget/README.md](../budget/README.md) · provider matrix: [docs/budget/provider-capabilities.md](../budget/provider-capabilities.md)

## Context

Autofoker recorded host-reported usage in `.foker/autofoker/usage.jsonl` and the router blocked claims
when `models.yaml` `budget.max_tokens` was exceeded. There were no per-session, per-task or per-agent
limits, no reservations (two agents could spend the same remaining budget), unknown counts were stored
as zero, cache and reasoning categories were not distinguished, and costs were floats.

## Decision

1. **One module, one log.** `packages/autofoker/src/budget/` (no new package). The usage log
   `.foker/budget/usage.jsonl` (`foker.budget.usage/1`) is the single source of consumption; the old
   `.foker/autofoker/usage.jsonl` is read as legacy events with content-derived ids and never rewritten.
   `recordUsage`, `spentSoFar`, `costReport` and the router now read the ledger.
2. **Normalized, non-overlapping categories.** `input` (no cache), `output` (includes reasoning),
   `cache_read`, `cache_write`, `reasoning` (informational subset of output, never added again).
   Adapters per provider subtract overlaps once (Anthropic, OpenAI, Codex, Gemini). A missing count is
   `null` (unknown), never zero. Each event carries measurement source (`PROVIDER_REPORTED`,
   `LOCALLY_MEASURED`, `ESTIMATED`, `UNKNOWN`), confidence, billing (`api`/`subscription`/`unknown`)
   and a pricing version. Metadata only: no prompts, responses, reasoning or secrets.
3. **Idempotency.** Events are deduplicated by `event_id` (the caller's provider request id, or the
   content when `at` is pinned). The same id with different content is refused. Each line carries a
   checksum; torn tails are set aside in `recovered/`, edited lines are not counted and block strict mode.
4. **Hierarchical scopes.** `project`, `session:<id>`, `task:<id>`, `agent:<id>`, `provider:<p>`,
   `model:<m>`, `task:<id>/phase:<p>`. An event adds once to each distinct key of its chain; every limit
   of the chain must hold, so a child never widens its parent. Defaults per kind (session/task/agent).
   `models.yaml` `budget` remains the project ceiling: a local limit can only narrow it.
5. **Reservations.** Estimate → check → reserve (under the ledger lock) → execute → record →
   reconcile → release. A hold is `tokens − consumed` while `active` or `pending_reconciliation`.
   Unknown usage keeps the hold (`pending_reconciliation`); only a person releases it. Overruns are
   recorded in full and every later reservation in that scope sees the negative remainder.
6. **Modes.** `off`, `observe` (default; no intervention), `advisory` and `adaptive` (warn, never
   block), `strict` (reject with FKR-BUD-001). Foker can only enforce operations it manages (claims,
   reservations); host-initiated calls are observed when reported.
7. **Human-only widening.** Raising or removing a limit, relaxing the mode, excluding cache reads,
   releasing an uncertain hold and approving an increase request need an interactive confirmation
   (FKR-BUD-003 otherwise). Lowering is always allowed. An approval raises a budget only; it grants no
   permission to change code, run commands or widen scope.
8. **Money.** Exact decimals (bigint, 1e-15 units). Costs are per currency; subscriptions never get a
   fictitious billed amount; catalog prices produce `ESTIMATED` costs with a pricing version.
9. **Phases.** Optional allocation (default hypothesis 6/10/48/16/10/10 %), adapted by complexity, risk
   and context. Testing and review shares are protected: other phases cannot borrow them.
10. **Persistence.** `state.json` (atomic, versioned) + `usage.jsonl` (append with fsync) under one lock;
    bounded reservations/history; compaction folds old events into totals and is crash-safe (state
    first, ids skipped on read). Export/import bundles add usage and only narrow limits.
11. **Integration.** Autofoker claims reserve `claim-<task_id>` in the run scope
    (`session:autofoker-<created_at>`, which survives host and provider switches); reconcile settles;
    the handoff carries the run budget; the router ranks by expected effective cost when retry rates are
    known (never below the required tier, never over a person's preference). `foker context --session`
    sends references for unchanged content already delivered in that session.

## Consequences

- Projects without a budget behave as before (observe). The CLI gains `foker budget …` and
  `foker autofoker --budget N`. New error codes FKR-BUD-001..003.
- A formal TLA+ model lives in `formal/budget/` (dev only). CI checks it with a pinned TLC
  (`.github/workflows/formal.yml`): `standard` on pull requests and `fast` on pushes to `main` that touch
  the model, the runner, the ledger or its types, and `exhaustive` weekly. It is bounded model checking of
  the model, not a proof of the code; conformance is also tested against the real ledger.
  (Since [ADR-068](ADR-068-formal-verification.md): `fast` on pull requests, `standard` on `main`, `deep` weekly.)
- Limits: provider totals are as reported; Foker cannot stop a host from calling a model directly.

## Amendment: adaptive effects that were advice only (issue #26 follow-up)

Every effect is either applied by a Foker operation with numeric evidence, or stays advice with a reason.

- **`reclaim_reservations` stays advice.** The only automatic release that is safe is the settlement that
  already exists: `reconcile` closes the claim of a finished task with complete usage. Releasing anything
  else is a guess: a cancelled, blocked or missing task record does not prove that its agent ended, and
  complete events do not prove that usage is complete, so late usage could exceed the limit after the freed
  tokens were spent again. The claim under pressure names the held tokens and the exact command instead
  (`foker autofoker reconcile`, or `foker budget release <id>` for a person).
- **`prefer_cheaper` is applied** at claim by the router's own eligibility rules. It is narrow: the router
  already ranks by effective price once it has retry data.
- **`avoid_delegations` stays advice.** Foker launches no agent: a claim returns a brief and the host
  decides who runs it, which Foker cannot observe (`external_unobservable`). Returning fewer items from
  `next` would only serialise the same delegations, and an `inline` mark is a request with nothing to
  measure. Claiming it as applied would be a fake effect.
- **`redistribute_shares` stays advice.** The only enforced phase share is the protected testing/review
  floor. Unprotected phases have no sub-limit, so each can already use all the unprotected headroom of its
  task: moving a share between them changes no admission decision (test `budget-adaptive-advice`). The only
  binding phase limits are the protected ones, which must not shrink, and explicit limits a person set,
  which only a person raises.
- **`handoff` stays advice**: its content is indispensable and is never trimmed.

Modes `off`, `observe`, `advisory` and `strict` are unchanged.
