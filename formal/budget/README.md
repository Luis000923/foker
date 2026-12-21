# Token Budget model (issue #26)

Bounded TLA+ model of `BudgetLedger` (`packages/autofoker/src/budget/ledger.ts`), checked with TLC.
It is a development tool: neither Java nor TLC is a dependency of Foker or of its npm packages.

Bounded model checking explores every reachable state for the constants in the `.cfg` files. It
is **not** a proof of the TypeScript code: the model abstracts the code, and only the bounds below
were explored. Conformance tests (`packages/autofoker/test/budget-model.test.ts`) run the same
operations against the real ledger.

## Run

```sh
pnpm verify:formal                 # every check in checks.json
pnpm verify:formal -- --fetch      # first time: download the pinned jar, verify sha256
pnpm verify:formal -- --only Budget.cfg --json report.json
```

`scripts/verify-formal.mjs` needs Java 11+ and `tla2tools.jar` v1.8.0 pinned in
`formal/tlc.lock.json` (official GitHub release asset, sha256 from the release digest). The jar is
looked up in `TLA2TOOLS_JAR`, then `~/.cache/foker-tools/tla/v1.8.0/tla2tools.jar`. A jar with
another checksum is refused (exit 4); missing tools exit 3 with instructions (`--optional`: exit 0
and print `NOT_VERIFIED`). Limits: `FOKER_TLC_XMX` (heap, default 4g), `FOKER_TLC_TIMEOUT`
(seconds per check, default 1800), `FOKER_TLC_WORKERS`.

CI (`.github/workflows/formal.yml`) runs it only when the model, the ledger or the script change.

## Checks

| Config | Expected | Purpose |
| --- | --- | --- |
| `BudgetCore.cfg` | no error | core bounds: every invariant and action property, exhaustive |
| `BudgetShares.cfg` | no error | phase shares (independent group): conservation and QA protection |
| `BudgetUpgrade.cfg` | no error | state compacted by the older code, then migrated |
| `BudgetLive.cfg` | no error | progress under fairness (smaller bounds, no symmetry) |
| `BudgetPreFix.cfg` | violates `UnknownStaysUnknown` | regression: the compaction bug TLC found |
| `BudgetNoLock.cfg` | a violation | sanity: without the lock two agents reserve the same budget |

A check that should fail and passes (`MISSED_VIOLATION`) fails the run: the model must keep
detecting the bugs it was built to detect. `--full` adds `Budget.cfg` and `BudgetWide.cfg` (larger
bounds; they did not finish within 40 minutes on 16 cores).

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

## Not modelled

Cost limits and money, task/agent/model scopes (conformance tests cover them), real TTL clocks,
torn log tails and checksums, export/import bundles, more than one reservation per agent, adaptive
planning. Larger bounds were not explored.
