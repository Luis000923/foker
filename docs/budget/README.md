# Foker Token Budget

Token Budget makes AI consumption a measurable, limited resource inside Foker ([ADR-055](../adr/ADR-055-token-budget.md)).
It works locally, offline and without spending model tokens. Projects without a budget keep working as
before: the default mode is `observe`.

## What it does and what it cannot do

- **Measures** what hosts report (`foker autofoker usage`, `foker budget record`) in one normalized,
  idempotent log. Foker does not see provider calls: anything not reported is not counted.
- **Enforces** limits only for operations Foker manages: Autofoker claims and explicit reservations.
  A host can still call a model directly; for those calls budgets are advisory.
- **Never invents** numbers: a missing count is `null` (unknown), subscription usage gets no billed
  amount, catalog prices produce costs labelled `ESTIMATED`.

Provider-by-provider capabilities and sources: [provider-capabilities.md](provider-capabilities.md).

## Quick start

```bash
foker budget set --project 500000          # project limit (tokens)
foker budget set --session 100000          # default limit for every session
foker budget set --task 30000              # default limit for every task
foker budget set --mode strict             # reject managed operations without budget
foker budget status --json
foker budget report --by-agent --by-provider
foker autofoker --budget 50000 --tasks "Create authentication"   # run budget
```

Raising or removing a limit, relaxing the mode, excluding cache reads, shrinking protected phases,
releasing an uncertain reservation and approving an increase need an interactive confirmation by a
person (`FKR-BUD-003` otherwise). Lowering a limit never needs one. An approved increase raises a
budget only: it does not authorize code changes, commands or wider permissions.

## Scopes and limits

`project` → `session:<id>` → `task:<id>` → `agent:<id>` (plus `provider:<p>`, `model:<m>` and
`task:<id>/phase:<phase>`). Every limit of the chain must hold, so a child can never widen its parent.
Each usage event is added once to each scope of its chain; totals by provider or model never mix
prices. `foker/config/models.yaml` `budget` still applies as the project ceiling and a local limit can
only narrow it. `foker budget explain --scope task:<id>` shows which limit binds.

## Modes

| Mode | Effect |
|---|---|
| `off` | No reservations; usage is still recorded. |
| `observe` (default) | Records and reports; never intervenes. |
| `advisory` | Warns about shortfalls and exhaustion risk. |
| `adaptive` | Currently behaves like `advisory`. Phase redistribution (shared pool with protected floors), effective-cost routing and the alternatives listed by `foker budget request` apply in every mode; mode-specific automatic strategies are future work. |
| `strict` | Rejects managed operations without budget (`FKR-BUD-001`). |

## Reservations

Estimate → check limits → reserve → execute → record usage → reconcile → release. A reservation
holds `tokens − consumed` while active. If usage is unknown at the end it stays
`pending_reconciliation` and keeps its hold until usage arrives or a person releases it. If the
provider reports more than was reserved, the full amount and the overrun are recorded and later
reservations see the negative remainder. Expired reservations (crashed process) become pending, never
free (`foker budget recover`). Reusing an operation id for other terms is refused.

## Estimates versus measurements

`foker budget estimate` and Autofoker claims use a deterministic heuristic (context, files, symbols,
dependencies, kind, complexity, risk, tests, agents, retry history) with optimistic, expected and
conservative values. After five reconciled tasks of a kind it calibrates with the median real/estimated
ratio. Estimates are labelled `heuristic` or `calibrated`; they are not predictions. Reports show the
absolute and relative estimation error from reconciled reservations.

## Phases

Optional allocation (`foker budget set --allocation default`): exploration 6 %, planning 10 %,
implementation 48 %, testing 16 %, review 10 %, contingency 10 %. These are starting hypotheses,
adapted by complexity, risk and context. Testing and review shares are protected: other phases cannot
borrow them, so validation is never starved.

## Waste detection and context reuse

The activity log (`.foker/budget/activity.jsonl`, hashes and counts only) feeds rules for repeated
reads of unchanged files, duplicate queries, full context rebuilds, identical retries without
progress, redundant delegations, oversized contexts, repeated validations and planning, expensive
models on simple work and long tool results. Findings are `confirmed` or `suspected`; an independent
second review is marked `justified`, not waste. `foker context --session <id>` replaces content already
delivered unchanged in that session with a short reference; an edit invalidates it; rules, acceptance
criteria, task scope and core files are always sent in full.

## Cross-provider continuity

The Autofoker run budget lives in `session:autofoker-<run>` and survives host, provider and session
switches; the handoff shows it. Switching provider never resets the budget, and reports split usage by
provider and model.

## Persistence and recovery

```
.foker/budget/
  state.json      limits, mode, settings, reservations, requests, history (atomic, versioned)
  usage.jsonl     usage events, append-only with fsync and a checksum per line
  activity.jsonl  activity metadata for waste detection
  context/        per-session delivered-content references
  recovered/      interrupted final lines set aside for inspection
```

Writes happen under one lock, so two processes never spend the same budget. A torn last line is set
aside; an edited line fails its checksum, is not counted and blocks strict mode. `foker budget compact`
folds old events into totals (crash-safe: state first, ids skipped on read). `foker budget export` and
`import` move ledgers between machines: an import adds usage and can only narrow limits.

## Privacy

Events and reports hold metadata only: ids, model and provider names, counts, costs and hashes. No
prompts, responses, reasoning or secrets. Free text in requests is redacted and bounded.

## Reading the report

`foker budget report` separates confirmed (provider-reported) from estimated usage and cost, lists
events with unknown counts, pending reconciliation, overruns, consumption by agent/provider/model/task,
waste findings (confirmed versus suspected) and a projection of remaining consumption. Measured savings
and projected savings are reported separately; a projection is never presented as a measurement.

## Formal model and benchmark

- `formal/budget/` holds a TLA+ pilot (dev only, not needed to use Foker); run it with
  `node scripts/check-budget-model.mjs` when `tla2tools.jar` is available. Status in this release:
  NOT_VERIFIED (TLC not run). Randomized and multi-process conformance tests check the same invariants
  against the real ledger.
- `pnpm bench:budget` replays a deterministic simulated workload over real repository files:
  [docs/benchmarks/token-budget.md](../benchmarks/token-budget.md). It is not a provider measurement.
