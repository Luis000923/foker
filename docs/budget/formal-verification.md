# Token Budget: formal verification (TLA+/TLC)

Results of bounded model checking of `formal/budget/Budget.tla`, `BudgetMulti.tla` and `BudgetImport.tla` (issue #26). This is model checking of
a finite model of the ledger, not a proof of the TypeScript code. How to run it and the mapping from
model actions to code: [formal/budget/README.md](../../formal/budget/README.md).

Profiles, runner and the models of the other mechanisms: [docs/formal/README.md](../formal/README.md). The profile that
these results call DEEP was named `exhaustive` when they were measured. They were measured with the TLC of the table; the
pinned one is now the stable v1.7.4 ([why](../formal/README.md#tooling)).

## Tooling

| Item | Value |
| --- | --- |
| TLC | `tla2tools.jar` v1.8.0, TLC2 Version 2026.12.16.022133 (rev 7c00e6c) |
| Source | official release <https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0>, published 2026-12-16 |
| Integrity | sha256 `b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7` (GitHub asset digest), pinned in `scripts/verify-formal.mjs` and mirrored in `formal/tlc.lock.json` (they must match); no SLSA attestation published for the asset |
| Download | `--fetch` runs `curl` (HTTPS only, also on redirects) into a private temporary directory next to the destination, checks the sha256 and publishes with an atomic rename; an interrupted, truncated or corrupted download is never published and the temporary directory is always removed; concurrent fetches publish the same verified bytes |
| Java | OpenJDK 27.0.1.1 (local), OpenJDK 17 from Debian bookworm inside the pinned `rust:1.98.0-bookworm` CI container |
| Machine | 16 cores, `-Xmx6g`, `-XX:+UseParallelGC`, BFS, `-workers auto` |
| Date | 2026-12-21 (profiles run one after another on an otherwise idle machine) |

## Profiles

| Profile | Command | Where | Checks | Wall time (16 cores) | Peak RSS of one TLC process |
| --- | --- | --- | ---: | ---: | ---: |
| FAST | `pnpm verify:formal:fast` | pull requests, local development | 12 | 25 s | 2.2 GiB |
| STANDARD | `pnpm verify:formal` | integrations into `main` | 17 | 156 s | 2.4 GiB |
| DEEP | `pnpm verify:formal:deep` | weekly schedule, manual dispatch, before releases | 16 | 1682 s | 5.4 GiB |

The profiles check the same invariants and properties per model; they differ in domain size (see
[formal/budget/README.md](../../formal/budget/README.md)). A FAST or STANDARD result is a result for
its smaller domain only and is not equivalent to the DEEP one.

## Results, DEEP profile

| Config | Expected | Result | States generated | Distinct | Depth | Time | Peak RSS |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| `BudgetCore.cfg` | no error | no error, state graph complete | 400,829,528 | 6,734,516 | 23 | 1315.5 s | 5595 MiB |
| `BudgetUpgrade.cfg` | no error | no error, complete | 89,047,144 | 2,373,888 | 19 | 282.3 s | 3731 MiB |
| `BudgetLive.cfg` | no error | no error, complete (liveness, without step labels) | 605,350 | 17,833 | 14 | 5.9 s | 489 MiB |
| `BudgetShares.cfg` | no error | no error, complete | 380 | 20 | 1 | 0.8 s | - |
| `BudgetMulti.cfg` | no error | no error, complete | 21,353,940 | 2,287,532 | 16 | 24.5 s | 2493 MiB |
| `BudgetMultiAdaptive.cfg` | no error | no error, complete | 14,454,483 | 1,746,768 | 15 | 17.1 s | 2437 MiB |
| `BudgetImport.cfg` | no error | no error, complete | 19,041,856 | 1,357,120 | 12 | 35.7 s | 2720 MiB |
| `BudgetFeasible.cfg` | no error | no error, complete | 7,708,149 | 1,666,129 | 9 | 13.5 s | 2417 MiB |
| `BudgetFeasibleWide.cfg` | no error | no error, complete | 15,906,158 | 2,852,473 | 11 | 28.4 s | 2541 MiB |
| `BudgetFeasibleLive.cfg` | no error | no error, complete (liveness) | 2,927 | 949 | 7 | 1.0 s | 239 MiB |
| `BudgetFeasibleThreshold.cfg` | violation | violates `NoPrematureDefer` (expected) | 120,294 | 64,718 | 5 | 2.2 s | 620 MiB |
| `BudgetFeasibleNoReserve.cfg` | violation | violates `QAReserveKept` (expected) | 212 | 212 | 2 | 0.7 s | - |
| `BudgetPreFix.cfg` | violation | violates `UnknownStaysUnknown` (expected) | 27,103 | 4,531 | 7 | 1.6 s | 293 MiB |
| `BudgetNoLock.cfg` | violation | violates `GrantFits` (expected) | 7,472 | 1,053 | 6 | 1.5 s | 291 MiB |
| `BudgetMultiNoLock.cfg` | violation | violates `NoOverbook` (expected) | 288,339 | 32,796 | 5 | 2.1 s | 499 MiB |
| `BudgetImportNoCheck.cfg` | violation | violates `NoDoubleCount` (expected) | 30,311 | 7,363 | 5 | 1.3 s | 277 MiB |

## Results, FAST and STANDARD only

| Config | Profiles | States generated | Distinct | Depth | Time |
| --- | --- | ---: | ---: | ---: | ---: |
| `BudgetFast.cfg` | FAST, STANDARD | 1,127,792 | 28,992 | 17 | 4.4 s |
| `BudgetUpgradeFast.cfg` | FAST, STANDARD | 1,901,951 | 59,792 | 17 | 6.9 s |
| `BudgetImportFast.cfg` | FAST, STANDARD | 334,592 | 29,408 | 9 | 1.5 s |
| `BudgetFeasibleFast.cfg` | FAST, STANDARD | 20,747 | 6,302 | 7 | 1.4 s |
| `BudgetStandard.cfg` | STANDARD | 9,243,545 | 189,998 | 16 | 26.8 s |

With several workers, the state counts of runs that stop at a violation vary between runs; the
violated property does not. Peak RSS is sampled from `/proc/<pid>/status` (`VmHWM`) by the runner;
TLC also spills its state queue to disk. CI runner times will be longer (4 vCPU).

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
| `Budget.cfg` | 2 providers, 2 tokens | 2,263,795,373 generated, 41,259,391 distinct, depth 14, 355 min in Actions | no violation found, **incomplete** |
| `Budget.cfg` | 2 providers, 2 tokens, shares on | 476,484,122 generated, 15,529,795 distinct, depth 9, 40 min | no violation found, **incomplete** (earlier model revision) |
| `BudgetWide.cfg` | also limits up to 3 | 348,230,631 generated, 13,577,988 distinct, depth 8, 25 min | no violation found, **incomplete** (earlier model revision) |

These runs are not a verification: they only show that no violation exists within the explored
prefix. `pnpm verify:formal -- --profile extended` runs them with the configured timeout; they are not part of any gate.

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

5. `BudgetMulti.tla`, first run: `UnknownStaysUnknown` also required "not reconciled"; usage that
   arrives after a reconciliation keeps the reservation reconciled with the unknown flag set, as in
   `Budget.tla` and the code. The model was too strong; the requirement (unknown never becomes zero)
   is unchanged, and `ReconcileNeedsKnownUsage` checks the reconciliation step itself.
6. `BudgetMulti.tla`, first negative control: the reservation step also set `breach`, which made
   `NoOverbook` vacuous for overlapping reservations, so `BudgetMultiNoLock.cfg` found nothing.
   `breach` now records only real usage and `GrantFits` was added; the control now fails as it must.
7. Independent review (Codex): `BudgetImport.tla`'s cost-split property held by construction; it was
   removed instead of being reported as verified. The split is tested in TypeScript.
8. `BudgetFeasible.tla` (adaptive claim policy): the previous rule, which deferred every non-QA claim
   at 90 % utilization, violates `NoPrematureDefer` (`BudgetFeasibleThreshold.cfg`, a 10-token budget
   where 4 + 4 + 1 tokens of work fill it to 90 % with one item left that still fits). It is kept as a
   negative control. The first draft of the model checked feasibility at every level while the code
   checked it only at 90 %, so the code did not protect the QA reserve below the threshold; the code
   now defers a non-QA claim that alone would eat into the reserve at every level, and
   `BudgetFeasibleNoReserve.cfg` shows `QAReserveKept` is not vacuous.

## What this does not cover

Money and cost limits, task/agent/model scopes, export/import, torn log lines and checksums,
wall-clock TTLs, more than one reservation per agent, adaptive planning, larger bounds. The real
ledger is covered for these by unit, randomized conformance and multi-process tests
(`packages/autofoker/test/budget-*.test.ts`).

The autonomy model (leases, grants, recovery and human-only operations) is documented in
[docs/autonomy/formal-verification.md](../autonomy/formal-verification.md).
