# ADR-076 · Requests at once in a migration

- **Status**: Proposed.
- **Extends**: ADR-072 (closing a migration) and ADR-073 (proportionate execution). Their status does not change.

## Context

The scenarios of a migration send one request after another. In a real migration both applications lost appointments when
several people asked for one at the same moment, the new one also answered 500, and `migrate --verify` said `VERIFIED`.
The procedure asked the agent to test it by hand, and nothing recorded whether that was done.

## Decision

1. **A scenario can send a burst.** `concurrent` repeats one request from several visitors at once, in several rounds, and
   then reads the data. It has to say how the data is known to be right: each accepted request appears once (`each`), an
   exact count of answers (`statuses`) or a text that must be there (`shows`). Only addresses of this computer are
   accepted, as for any other scenario; at most 50 requests at once and 20 rounds.
2. **Both applications receive the same burst**, after the other scenarios because it changes data: the original in
   `--baseline`, the new one in `--verify`.
3. **Two answers, never one.** `classification` compares both applications: `EXISTING_DEFECT`,
   `INTRODUCED_REGRESSION`, `IMPROVED_BEHAVIOR`, `EQUIVALENT`, `INCONCLUSIVE` or `NOT_APPLICABLE`. `integrity` says
   whether the data of each one is right. A loss that the original had too is equivalent, and its scenario is
   `REQUIRES_HUMAN_REVIEW`: the migration is not `VERIFIED` until it is corrected or a person decides.
4. **It is asked for only where it matters.** If the original accepted a request that writes and no scenario sends a
   burst, the result is `INCONCLUSIVE` and the migration `PARTIALLY_VERIFIED`, unless `no_concurrency` says why it does
   not apply. A site that only reads pays nothing. Migrations planned before this version go on with the old rule.
5. **Foker does the work, not the model.** The short answer has one line about it; the counts stay in the file of `ref`.
   They never hold what an application answered.

## Consequences

- Races are luck. A burst without faults does not prove that there are none, and one application can show a fault that the
  other also has and did not show. The loss or repetition that the original showed once is therefore remembered while the
  scenarios are the same. A loss reported as new may still be an old one: the data has to be corrected in both cases.
- A server that handles one request at a time cannot show a race. The draft of the scenarios says how to start PHP with
  several workers; Foker cannot check it.
- It does not measure performance, nor what happens between several servers or with a shared cache.

## Alternatives

- Deriving the burst from the forms alone: Foker cannot know which text shows that the data is right, and a guess would
  report false losses.
- Making `EXISTING_DEFECT` a failure: the new application does behave as the original, and changing that belongs to a person.
- Leaving it in the instructions: it had been there, and nobody could tell whether it was done.
