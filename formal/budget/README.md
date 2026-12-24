# Token Budget model (issue #26)

Bounded TLA+ model of `BudgetLedger` (`packages/autofoker/src/budget/ledger.ts`), checked with TLC.
It is a development tool: neither Java nor TLC is a dependency of Foker or of its npm packages.

Bounded model checking explores every reachable state for the constants in the `.cfg` files. It
is **not** a proof of the TypeScript code: the model abstracts the code, and only the bounds below
were explored. Conformance tests (`packages/autofoker/test/budget-model.test.ts`) run the same
operations against the real ledger.

## Run

```sh
pnpm verify:formal:fast            # FAST: every pull request, local development
pnpm verify:formal                 # STANDARD: integrations into main
pnpm verify:formal:deep            # DEEP: weekly, manual
pnpm verify:formal:release         # RELEASE: before publishing
pnpm verify:formal -- --profile extended   # larger bounds that have not finished yet (hours)
pnpm verify:formal -- --fetch      # first time: download the pinned jar with curl, verify sha256, publish atomically
pnpm verify:formal -- --only BudgetCore.cfg --json report.json
```

`scripts/verify-formal.mjs` needs Java 11+ and `tla2tools.jar` v1.8.0 pinned in
`formal/tlc.lock.json` (official GitHub release asset, sha256 from the release digest). The jar is
looked up in `TLA2TOOLS_JAR`, then `~/.cache/foker-tools/tla/v1.8.0/tla2tools.jar`. A jar with
another checksum is refused (exit 4); missing tools exit 3 with instructions (`--optional`: exit 0
and print `NOT_VERIFIED`). Limits: `FOKER_TLC_XMX` (heap, default 4g), `FOKER_TLC_TIMEOUT`
(seconds per check, default of the profile), `FOKER_TLC_WORKERS`. The JSON report records state counts,
depth, time and the peak resident memory of each TLC process (Linux).

CI (`.github/workflows/formal.yml`) runs FAST on pull requests, STANDARD on pushes to `main`, DEEP every week and the
chosen profile on manual dispatch. Limits and measures: [docs/formal/README.md](../../docs/formal/README.md).

## Models

| Module | What it models |
| --- | --- |
| `Budget.tla` | the ledger: lock, two-step reserve, record, torn record, settle, human release, TTL, crash/recover, compaction, older compaction + migration, provider/session switch, shares, limits |
| `BudgetMulti.tla` | several concurrent reservations of one agent (project + agent scopes) and the adaptive claim gate, planned outside the lock as in `reserveClaim()` |
| `BudgetFeasible.tla` | the adaptive claim policy of one run: work items with conservative estimates, dependencies and QA items; deferral only when not feasible (single item below the threshold, priority walk at or above it), QA reserve, defer and resume, idempotent completion with evidence |
| `BudgetImport.tla` | export/import between ledgers with compaction; token and money totals, unknown costs, limits that only narrow (the report cost split is tested in TypeScript) |

The three modules have different domains: a result of one is not a result of another.

## Checks and profiles

| Config | Spec | Expected | FAST | STANDARD | DEEP | Domain |
| --- | --- | --- | :-: | :-: | :-: | --- |
| `BudgetFast.cfg` | Budget | no error | x | x | | 2 agents, 2 events, 1 session, limits up to 1 |
| `BudgetUpgradeFast.cfg` | Budget | no error | x | x | | as above, with older compaction + migration |
| `BudgetShares.cfg` | Budget | no error | x | x | x | phase shares only (3 units) |
| `BudgetStandard.cfg` | Budget | no error | | x | | 2 agents, 2 events, 1 session, limits up to 2 |
| `BudgetLive.cfg` | Budget | no error | | x | x | progress under fairness (1 session, 1 event) |
| `BudgetCore.cfg` | Budget | no error | | | x | 2 agents, 2 events, 2 sessions, limits up to 2 |
| `BudgetUpgrade.cfg` | Budget | no error | | | x | core domain with older compaction + migration |
| `BudgetImportFast.cfg` | BudgetImport | no error | x | x | | 2 ledgers, 2 events, costs 0..2 or unknown |
| `BudgetImport.cfg` | BudgetImport | no error | | | x | 2 ledgers, 3 events |
| `BudgetMulti.cfg` | BudgetMulti | no error | | x | x | 3 operations of one agent (1 QA), 2 events, strict |
| `BudgetMultiAdaptive.cfg` | BudgetMulti | no error | | x | x | same agent, adaptive gate, 1 event |
| `BudgetFeasibleFast.cfg` | BudgetFeasible | no error | x | x | | 3 items (1 QA), costs 1..3, limits {3, 5, 9} |
| `BudgetFeasible.cfg` | BudgetFeasible | no error | | x | x | 4 items (1 QA), costs 1..4, limits {5, 9, 10, 16} |
| `BudgetFeasibleWide.cfg` | BudgetFeasible | no error | | | x | 5 items (2 QA), costs 1..3, limits {6, 10, 14} |
| `BudgetFeasibleLive.cfg` | BudgetFeasible | no error | x | x | x | progress under weak fairness: 3 items, costs 1..2 |
| `BudgetFeasibleThreshold.cfg` | BudgetFeasible | violates `NoPrematureDefer` | x | x | x | the previous rule: deferral at 90 % even when everything fits |
| `BudgetFeasibleNoReserve.cfg` | BudgetFeasible | violates `QAReserveKept` | x | x | x | a policy that ignores the QA reserve |
| `BudgetPreFix.cfg` | Budget | violates `UnknownStaysUnknown` | x | x | x | regression: the compaction bug TLC found |
| `BudgetNoLock.cfg` | Budget | violates `GrantFits` | x | x | x | without the lock two agents reserve the same budget |
| `BudgetMultiNoLock.cfg` | BudgetMulti | violates `NoOverbook` | x | x | x | without the lock one agent's workers overbook |
| `BudgetImportNoCheck.cfg` | BudgetImport | violates `NoDoubleCount` | x | x | x | an import that ignores compacted ids double counts |
| `Budget.cfg`, `BudgetWide.cfg` | Budget | no error | | | | `extended` only: larger bounds, never completed |

Every profile checks the same invariants and properties per model (a test compares the `.cfg`
lists); profiles differ only in the size of the domains, so FAST and STANDARD do not cover the
behaviours that need two sessions (session switch with different limits), limits of 2 with
2 sessions, or a third event in an import. A check that should fail and passes
(`MISSED_VIOLATION`) fails the run: every model must keep detecting the bug it was built to detect.

## Bounds

See the constants in each `.cfg`; results, state counts and times are in
[docs/budget/formal-verification.md](../../docs/budget/formal-verification.md). `View` drops the
ghost step labels (`act`, `actor`) from the fingerprint; TLC still checks every transition.

## Correspondence with the code

| Model | TypeScript |
| --- | --- |
| atomic actions, `lock` | `BudgetLedger.locked()` → engine `withLock` on `.foker/budget/budget.lock` |
| `Begin` + `Commit` | `reserve()`: limits of the scope chain, strict grant, relink of earlier usage |
| `Record` | `record()`: idempotent by event id, compacted ids are duplicates, overrun recorded |
| `RecordTorn` | crash between the log append and `saveState` in `record()` |
| `Relink` | `relink()`: consumption from log events plus `state.compacted.ops` |
| `Settle` | `settle()` |
| `HumanRelease` | `release({ human: true })`; the CLI asks a person (`FKR-BUD-003` otherwise) |
| `Expire`, `Crash`, `Recover` | reservation TTL, stale lock break, `recover()` |
| `Compact` | `compact()`: folds events into totals and per-operation tallies |
| `LegacyCompact` | a state compacted before tallies existed + `migrateCompactedOps()` on the next read |
| `Switch` | provider or session change, Autofoker handoff and resume (no ledger write) |
| `Redistribute`, `HumanAllocate` | `configure()` with `reducesProtection` |
| `SetLimit` | `setLimit()`: effective-limit comparison, human for raises |

## Properties and the requested invariants

| # | Requirement | Property |
| --- | --- | --- |
| 1 | a reservation is not consumed twice | `NoDoubleConsume` |
| 2 | a repeated event adds nothing | `DuplicateEventNoEffect`, `UsedOnlyGrowsByNewEvents` |
| 3 | two agents cannot reserve the same budget | `GrantFits`, `NoOverbook`, `MutualExclusion` |
| 4 | redistribution keeps the authorized total | `RedistributionConservesTotal` |
| 5 | a child respects its parents | `ChildWithinParent`, `GrantFits` |
| 6 | no agent raises its own limits | `NoSelfRaise` |
| 7 | switching provider keeps usage | `SwitchPreservesBudget` |
| 8 | resuming a session does not reset the budget | `SwitchPreservesBudget`, `RecoverPreservesBudget` |
| 9 | reconciliation is idempotent | `SettleIdempotent`, `RecoverIdempotent` |
| 10 | unknown usage never becomes zero | `UnknownStaysUnknown`, `PendingNeedsEvidenceOrPerson` |
| 11 | a pending reservation needs evidence or a person | `PendingNeedsEvidenceOrPerson` |
| 12 | compaction keeps the accounting | `CompactionPreservesAccounting`, `NoDoubleConsume` |
| 13 | a real overrun stays recorded | `OverrunRecorded`, `OverrunPersists` |
| 14 | QA shares are not removed without authorization | `QASharesProtected` |
| 15 | no over-reservation by the claim policy | `NoOverReserve` (`BudgetFeasible`) |
| 16 | usage is conserved and recorded once, with its evidence | `Conservation`, `Idempotent`, `EvidenceKept` (`BudgetFeasible`) |
| 17 | testing and review are protected | `QANeverDeferred`, `QAReserveKept` (`BudgetFeasible`) |
| 18 | the 90 % threshold alone never defers work that fits | `NoPrematureDefer` (`BudgetFeasible`) |
| 19 | deferral and resumption are coherent | `ResumeCoherent` (`BudgetFeasible`) |
| 20 | no permanent block when the plan fits; the run always settles | `AllDoneWhenFits`, `Settles` (`BudgetFeasibleLive.cfg`, weak fairness) |
| — | progress | `ReserveFinishes`, `CrashRecovered` (`LiveSpec`, weak/strong fairness) |

## Counterexamples found

1. The first pilot model did not parse (it had never been run). Rewritten.
2. Implementation bug (`BudgetPreFix.cfg`): usage with unknown counts reported before its
   reservation (out of order) and then compacted was forgotten by `relink`, so the reservation
   looked known and could reconcile; an open reservation also lost compacted consumption, which
   enlarged its hold. Fixed with per-operation compacted tallies (`state.compacted.ops`); regression
   tests in `budget-ledger.test.ts` ("TLC counterexamples") fail without the fix.
3. Model error: `GrantFits` first required no overbooking in any scope after a grant. A person
   lowering another session's limit makes that false without any fault in the grant. The property
   now checks the grant's own chain.

4. Independent review (Codex): the fixed model assumed every compacted event had a tally, so it could
   not show that a state compacted by the earlier code lost usage after the upgrade. The code now
   rebuilds tallies from the reservations (`migrateCompactedOps`) and the model has `LegacyCompact`
   (`BudgetUpgrade.cfg`); with the pre-fix relink that configuration violates `NoDoubleConsume`.
   Usage folded by the older code for an operation that had no reservation yet cannot be attributed:
   it stays in the totals (`LegacyUsageCounted`) and `compacted.ops_partial` declares the gap.

## Not modelled (technical debt)

- Cost limits as limits (money is modelled as totals and the report split in `BudgetImport.tla`,
  not as a reservation constraint); task, model and provider scopes beyond project, session and
  agent (conformance tests cover them).
- Real TTL clocks, torn log tails and checksums, schema validation of bundles (TypeScript tests).
- Estimates (the optimistic floor of an adaptive reservation), retries and phases other than "QA or
  not" in `BudgetMulti.tla`; the context and command-output caps of adaptive mode (they do not change
  ledger state).
- In adaptive mode the plan is read outside the lock: `BudgetMulti.tla` confirms the gate's own
  guarantees (QA never deferred or shrunk, never grows) but adaptive is not an enforcement mode;
  only strict refuses a reservation that does not fit.
- `BudgetFeasible.tla` assumes actual usage never exceeds the conservative estimate (overruns are
  modelled in `Budget.tla`, not here), a fixed budget, one run, and priority by dependents then id
  (the code also orders essential kinds and declared priority first, and judges `fix`/`security` items alone on their conservative need instead of the walk; both checks keep the QA reserve). The cumulative walk uses the
  same `max(expected, conservative)` need as the code only through `cons`; uncertainty beyond that
  bound is not modelled. Progress (`AllDoneWhenFits`) is checked only on the small live domain.
- Combining the four modules into one model, and larger bounds (`extended` profile).
