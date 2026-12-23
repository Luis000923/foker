# ADR-059 · Performance Engine

- Status: Proposed
- Date: 2026-12-23
- Related: ADR-043 (Autofoker), ADR-054 (task lists), ADR-056 (trust bound to commands)

## Context

Foker verifies that a product works and is safe, not that it is efficient (issue #22). Optimisation claims
must be reproducible, and measuring usually means executing project commands.

## Decision

1. A module of `@foker/engine` (`performance/`) analyses the project statically, bounded and read-only, and
   reports `foker.performance/1` findings and metrics. No new dependency, no network, no model call.
2. Real measurements come only from `performance.measures`: commands of the project. They are added to the
   effective validation configuration (`validation.measures`) only when declared, so `commandsHash`,
   `config_digest` and the command binding cover them like checks, and projects without measures keep their
   hash and trust records. Each measure re-checks trust immediately before it runs.
3. Thresholds are deterministic. By default `foker optimize` fails only on findings of severity `error`. A
   configured limit with missing or partial data fails.
4. `--fix` only adds `<html lang>`, in tracked, unmodified HTML files. Image dimensions were tried and
   removed: no textual check proves that no stylesheet sizes an image. Everything else becomes a backlog task
   with scope, skills and criteria, so it passes the ledger and gates.
5. Planned Autofoker runs get the item `O01`. It compares against the errors recorded at planning, matched by
   rule and content; only new errors and explicitly configured thresholds block. The state keeps the hash of
   the record and the gate fails closed when it does not match, which detects accidents and silent edits, not
   an agent with write access to the whole state. Cancelling `O01` is the way out and requires the terminal
   confirmation of a person. `computePhase` treats `O01` as optional, so older runs are unaffected.

## Alternatives

- A separate trust record for measures: a second authorization system to keep consistent. Rejected.
- Bundling Lighthouse: heavy dependency with a browser and network. Rejected.
- Findings from a model: not reproducible and costs tokens. Rejected.

## Consequences

Static rules are heuristics with a declared confidence and can miss or over-report. Lighthouse and load tests
must be installed and configured by the project. No MCP tool is added.
Because measures share the binding of checks, editing a script that a measure runs also requires renewing the
trust before task gates run again.
