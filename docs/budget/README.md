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
| `adaptive` | Applies the adaptive plan below to managed operations (smaller reservations, deferral of non-essential work, checkpoint requests). |
| `strict` | Rejects managed operations without budget (`FKR-BUD-001`). |

## Adaptive plan

`planAdaptive` (`packages/autofoker/src/budget/adaptive.ts`) is a pure, deterministic function of the
utilization of the binding scope ((used + held) / limit, tightest limit of the chain). Levels and their
default thresholds (`settings.adaptive_thresholds`, hypotheses to tune with evidence):

| Utilization | Level | Strategies |
|---|---|---|
| < 60 % | `normal` | none |
| 60–80 % | `optimize` | reuse current context, drop redundant references, cap command output |
| 80–90 % | `reduce` | also smaller reservations, reclaim legitimately releasable reservations, avoid delegations |
| 90–100 % | `essential` | only essential and validation work is claimed; others are deferred (not failed); checkpoint |
| ≥ 100 % | `paused` | operations that do not fit are not started; checkpoint requested |

In `adaptive` the plan is applied to Autofoker claims; in `advisory` the same plan is only reported as
warnings. It never lowers testing or review shares, never truncates file content in the task scope
(caps apply to command output and logs only), never switches provider, never goes below the required
model tier, never releases an uncertain reservation (that still needs a person) and never raises a
budget. Raising a threshold is a loosening and needs a person; lowering is free.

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

Activity sources and their provenance (`source` on every activity event):

- `foker_managed`: Foker did or saw it itself — task creation, planning, context retrieval
  (`foker context --session`, with tokens delivered and saved), routing, claims (delegation) and
  retries, checkpoints, handoffs, validation runs, reconciliation.
- `host_reported`: a host reported it through `foker autofoker usage` or `foker budget record`.
- `external_unobservable`: declared gaps; work a host did without telling Foker is not visible.

A waste finding is `confirmed` only when Foker observed both sides of the repetition. Foker never
reads conversations, credentials or reasoning, and never intercepts provider traffic.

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

Every persisted structure has a versioned JSON Schema in `packages/schemas/schemas/`
(`budget-state`, `budget-usage-event`, `budget-bundle`, `budget-report`). State is migrated (missing
optional fields get defaults) and validated before use (`FKR-BUD-002` if invalid); an invalid usage line
is counted as a bad line, never as zero; an invalid bundle is refused.

## Privacy

Events and reports hold metadata only: ids, model and provider names, counts, costs and hashes. No
prompts, responses, reasoning or secrets. Free text in requests is redacted and bounded.

## Reading the report

`foker budget report` (core function `buildReport`, which the CLI only renders; `--json` prints the same
object) keeps every figure labelled by provenance:

- Usage reported by the provider (complete events), usage estimated (estimated events and open
  reservations) and usage unknown (events with a missing token category: counted as events, never added
  as zero).
- Cost confirmed (provider-reported amounts) apart from cost estimated (catalog prices, labelled
  `ESTIMATED`). An estimate is never billing, and subscription cost is never invented.
- Simulated savings (only when a benchmark or simulation source is passed in) and measured savings
  (only from reconciled data). Without a source both are `null` with a stated reason.
- Consumption by agent, provider, model, task and session (`--by-agent`, `--by-provider`, `--by-model`,
  `--by-task`, `--by-session`), waste findings (confirmed versus suspected), reservations by status
  (including pending and overrun), estimation error from reconciled reservations and a projection that
  is not a guarantee.

Cost flags: `foker autofoker --cost` is a boolean that prints the legacy usage and cost report,
`foker autofoker usage` records a cost with `--amount` and `--currency`, and every `foker budget`
subcommand uses `--cost-amount` and `--currency`. The names stay as they are because they are public
contracts; `--cost` is never a value flag.

## Formal model and benchmark

- `formal/budget/` holds a TLA+ model of the ledger, checked with TLC by `pnpm verify:formal`
  (development only: Java and TLC are not Foker dependencies). Bounded model checking of the model,
  not a proof of the code; results and limits in [formal-verification.md](formal-verification.md).
  Randomized and multi-process conformance tests run the same operations against the real ledger.
- `pnpm bench:budget` replays a deterministic simulated workload over real repository files:
  [docs/benchmarks/token-budget.md](../benchmarks/token-budget.md). It is not a provider measurement.
