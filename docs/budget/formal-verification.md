# Token Budget: formal verification (TLA+/TLC)

Results of bounded model checking of `formal/budget/Budget.tla` (issue #26). This is model checking of
a finite model of the ledger, not a proof of the TypeScript code. How to run it and the mapping from
model actions to code: [formal/budget/README.md](../../formal/budget/README.md).

## Tooling

| Item | Value |
| --- | --- |
| TLC | `tla2tools.jar` v1.8.0, TLC2 Version 2026.12.16.022133 (rev 7c00e6c) |
| Source | official release <https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0>, published 2026-12-16 |
| Integrity | sha256 `b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7` (GitHub asset digest), pinned in `formal/tlc.lock.json`; no SLSA attestation published for the asset |
| Java | OpenJDK 27.0.1.1 (local), Temurin 21 (CI runner) |
| Machine | 16 cores, `-Xmx6g`, `-XX:+UseParallelGC`, BFS, `-workers auto` |
| Date | 2026-12-20 |

## Results (`pnpm verify:formal`, profile `ci`)

| Config | Expected | Result | States generated | Distinct | Depth | Time |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `BudgetCore.cfg` | no error | no error, state graph complete | 400,829,528 | 6,734,516 | 23 | 1311.2 s |
| `BudgetShares.cfg` | no error | no error, complete | 380 | 20 | 1 | 0.9 s |
| `BudgetUpgrade.cfg` | no error | no error, complete | 89,047,144 | 2,373,888 | 19 | 274.3 s |
| `BudgetLive.cfg` | no error | no error, complete (liveness) | 6,082,408 | 157,583 | 15 | 63.8 s |
| `BudgetPreFix.cfg` | violation | violates `UnknownStaysUnknown` (expected) | 44,925 | 6,972 | 8 | 3.9 s |
| `BudgetNoLock.cfg` | violation | violates `GrantFits` (expected) | 7,360 | 1,093 | 7 | 2.9 s |

Final run of the committed model, 2026-12-21, total about 28 minutes.

With several workers, the state counts of the two runs that stop at a violation vary between runs
(for example 28,811 generated at depth 7 and 44,925 at depth 8 for `BudgetPreFix.cfg`); the violated property does not.

Peak resident memory of the Java process: about 2.1 GB for the first runs and up to about 5 GB for
the larger, incomplete runs below (sampled with `ps`; TLC also spills its state queue to disk).

Bounds of `BudgetCore.cfg`: 2 agents, 2 usage events, 2 sessions, 1 provider, limits 1..2, 1 token
per reservation or event (unknown events report 0..1 known tokens), groups `ledger` and `limits`,
symmetry over agents, events and sessions. `BudgetUpgrade.cfg` uses the core bounds with groups `ledger` and `upgrade` (older compaction plus
migration). `BudgetShares.cfg` checks the independent `shares` group
(3 phases, 3 share units, testing and review protected). `BudgetLive.cfg`: 2 agents, 1 event,
1 session, no symmetry, `LiveSpec` with weak fairness on finishing a started reserve and strong
fairness on `Recover`.

## Larger bounds: not completed

| Config | Bounds beyond core | Explored before timeout | Result |
| --- | --- | --- | --- |
| `Budget.cfg` | 2 providers, 2 tokens, shares on | 476,484,122 generated, 15,529,795 distinct, depth 9, 40 min | no violation found, **incomplete** |
| `BudgetWide.cfg` | also limits up to 3 | 348,230,631 generated, 13,577,988 distinct, depth 8, 25 min | no violation found, **incomplete** (earlier model revision) |

These runs are not a verification: they only show that no violation exists within the explored
prefix. `pnpm verify:formal -- --full` runs them with the configured timeout.

## Counterexamples

1. **Implementation bug** (found with the model of the pre-fix code). Trace, depth 5: agent `a1`
   records a usage event with unknown counts for its operation before reserving (out of order); the
   event is compacted; `a1` reserves. `relink` read only the live log, so the reservation lost the
   unknown flag (and, for open reservations, compacted consumption, enlarging the hold). Invariant
   `UnknownStaysUnknown` violated. Fix: `compact()` keeps per-operation tallies in
   `state.compacted.ops` and `relink()` adds them. Two regression tests fail without the fix
   (`expected false to be true`, `expected 2 to be 42`) and pass with it.
2. **Model error**: `GrantFits` first required no overbooking in any scope after a grant. Trace: a
   person lowers session `s1` below its usage (a recorded breach); agent `a2` then reserves in `s2`,
   which fits. The grant is correct; the property was too strong and now checks the grant's own
   chain. No invariant was weakened to make a run pass: `NoOverbook` still checks every scope while no
   breach is recorded.
3. The first pilot model (before this work) did not parse; it had never been run.
4. Independent review (Codex, after the runs above): states compacted by the earlier code had no
   per-operation tallies and the model assumed they always existed. Fixed in code
   (`migrateCompactedOps`, regression test) and in the model (`LegacyCompact`, `BudgetUpgrade.cfg`).
   With the pre-fix relink, `BudgetUpgrade.cfg` violates `NoDoubleConsume` (6,331 states generated).

## What this does not cover

Money and cost limits, task/agent/model scopes, export/import, torn log lines and checksums,
wall-clock TTLs, more than one reservation per agent, adaptive planning, larger bounds. The real
ledger is covered for these by unit, randomized conformance and multi-process tests
(`packages/autofoker/test/budget-*.test.ts`).
