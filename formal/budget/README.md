# Token Budget model (issue #26)

Bounded TLA+ abstraction of `BudgetLedger` (`packages/autofoker/src/budget/ledger.ts`).
It is a design aid. It does not prove the TypeScript code.

## Status

`NOT_VERIFIED` unless TLC was run. Run it with `node scripts/check-budget-model.mjs`;
the script prints `NOT_VERIFIED` (exit 0) when no TLA+ tools jar is available and never downloads one.
Passing TLC would mean `FORMALLY_CHECKED_MODEL` for the bounded constants in `Budget.cfg` only.

## Run TLC

```sh
# jar from TLA2TOOLS_JAR, else ~/.cache/tla/tla2tools.jar
TLA2TOOLS_JAR=/path/to/tla2tools.jar node scripts/check-budget-model.mjs
# or directly
cd formal/budget && java -cp /path/to/tla2tools.jar tlc2.TLC -config Budget.cfg Budget.tla
```

Constants: 2 ops (one per agent run), 2 events, 2 providers, 2 sessions, `MaxLimit` 3, `MaxTok` 2.

## Actions

Reserve, Record (idempotent by event id), Settle (known or unknown), HumanRelease, Expire, Crash,
Recover, Redistribute (phase shares), HumanSetLimit, AgentSetLimit (raises are rejected),
Switch (provider or session), Import (union of events, minimum of limits).

## Properties

| Name | Kind | Meaning |
| --- | --- | --- |
| NoDoubleConsume | invariant | op consumption equals the sum of its distinct linked events |
| StrictNoOverbook | invariant | consumed + held <= limit while no breach is recorded |
| OverrunRecorded | invariant | `overrun = max(0, consumed - tokens)` on every reservation |
| RedistributionConservesTotal | invariant | phase shares always sum to the limit |
| RecoverIdempotent | invariant | after Recover no active op is expired, so a second Recover is a no-op |
| DuplicateEventNoEffect | action | a recorded event is never changed; replays have no effect |
| ConsumedOnlyByNewEvents | action | consumption changes only when a new event is recorded |
| NoSelfRaise | action | the limit rises only on a human step |
| SessionSwitchPreservesConsumed | action | provider or session switch leaves usage, limit and holds untouched |
| UncertainNeverAutoReleased | action | a hold becomes released only on a human step |
| PendingClosesOnlyWhenKnown | action | pending becomes reconciled only with complete known usage |
| SharesTotalOnlyWithLimit | action | the share total changes only with the limit |

## What Foker controls and what it can only record

Foker controls: grants (strict mode refuses a reserve that does not fit), idempotency, who may raise
limits or release uncertain holds, recovery, and conservation of shares.

Foker cannot prevent: usage a provider reports above a reservation (`overrun`), usage recorded
without a reservation, or a limit lowered by a person below what is already consumed. These are
recorded (`overrun_tokens`, used > limit in `view`) and modelled by the ghost variable `breach`.
`StrictNoOverbook` therefore holds only while `breach` is false.

## Abstractions

- One project scope; session, task, agent and model scopes are not modelled. Conformance tests cover them.
- Cost limits, TTL clocks, torn log tails, compaction and file locking are not modelled
  (`Expire` is a nondeterministic TTL; the lock is atomic steps).
- Import does not link events to reservations, as in the code.
