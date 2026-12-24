# ADR-068 · Formal verification of the critical mechanisms

- **Status**: Proposed.
- **Extends**: ADR-055 (its model of the budget stays). Changes which profile CI runs on each event.

## Context

Foker had TLA+ models of the budget and of autonomy. Nothing modelled the locks, the transaction journal, the signed
approvals, `foker sync`, the installer, the migrations, or how tasks are created and claimed. The runner did not notice
actions that never happen, and nothing joined a model to the code that it stands for.

## Decision

1. **Small models, one per mechanism**, in `formal/core/`. Each manifest names the source files that it stands for.
2. **Passing is not enough.** Every property has at least one mutant (a known defect that must violate it), and every
   model has witnesses (interesting states that must be reachable). An action that never happens fails the profile.
3. **Four profiles** (`formal/profiles.json`): `fast` on pull requests that touch modelled code, `standard` on
   integrations into `main`, `deep` every week, `release` before publishing. All of them check the same properties;
   the size of the domains changes, and temporal properties keep small ones. No profile drops an invariant to finish sooner.
4. **A counterexample is classified first**: wrong model or real defect. A real defect is reproduced by a failing test
   and fixed; it stays as a mutant and as a regression test. Traces are kept in `formal/core/traces/`.
5. **[Traceability](../formal/traceability.md)** joins requirement, property, mutants, code and tests. A test compares
   the table with the manifests and checks that the code and the tests it names exist.
6. **TLC and Java stay internal.** No package contains or needs them and no distributed agent mentions them.

## Consequences

- A change to a modelled mechanism needs a look at its model; CI runs `fast` on that pull request.
- The result is a complete exploration of a bounded model, not a proof of the TypeScript code. The limits are in
  [docs/formal/README.md](../formal/README.md#limits).
- `exhaustive` and `--full` stay as aliases of `deep`.

## Rejected

- One model of all of Foker: its state space does not end and a counterexample would be unreadable.
- Symmetry in configurations with liveness properties: TLC does not guarantee the result. Only the configurations for
  invariants and action properties use it.
