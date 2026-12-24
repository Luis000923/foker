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
4. The default run is diagnosis. Every rule states what was found, why it matters and how to solve it, in
   English and Spanish; ids, reasons and metric names are stable and the new JSON fields are additive.
5. Fixes come from a registry and have a class. `safe` cannot change behaviour and that is visible in the file
   (`lang`, `rel="noopener"` where no `rel` exists); `--fix` applies only these. `review` is deterministic but
   needs a person (charset, viewport, `.dockerignore`, removal of an unused dependency) and runs only when named
   with `--only`. A fixer that cannot show its precondition refuses and says why. Dependency removal requires
   high confidence (installed, no command, not injected by tools, no peer of any installed package, no mention
   in any file of the repository, no computed load, no workspace root) and never runs a package manager.
6. Fixes are reversible. Original bytes, modes and hashes are stored before the first write; `--restore` is all
   or nothing and refuses files changed since. Secret files and content the secret scanner flags are neither
   edited nor copied. `--dry-run` prints the diff and writes nothing.
7. Foker does not run the project's checks after a fix: they are commands of the project, bound to trust
   (ADR-056). The report names what to run. Everything without a fixer becomes a backlog task with scope,
   skills and criteria, so it passes the ledger and gates.
8. Planned Autofoker runs get the item `O01`. It compares against the errors recorded at planning, matched by
   rule and content; only new errors and explicitly configured thresholds block. The state keeps the hash of
   the record and the gate fails closed when it does not match, which detects accidents and silent edits, not
   an agent with write access to the whole state. Cancelling `O01` is the way out and requires the terminal
   confirmation of a person. `computePhase` treats `O01` as optional, so older runs are unaffected.

## Alternatives

- A separate trust record for measures: a second authorization system to keep consistent. Rejected.
- Bundling Lighthouse: heavy dependency with a browser and network. Rejected.
- Findings from a model: not reproducible and costs tokens. Rejected.
- Applying every deterministic fix with `--fix`: a viewport or a removed dependency can break a product while
  the edit itself is exact. Rejected in favour of explicit selection.
- `<title>` from `package.json`, `alt` or descriptions from file names: invented content. Rejected.
- Image dimensions, `loading="lazy"`, `defer`, `font-display`, SQL and Dockerfile rewrites: the effect cannot
  be proved from the files. Rejected.
- `git stash` or a commit as the undo mechanism: it touches the person's repository and index. Rejected.
- Running `npm install` or the checks automatically: executes project code and may use the network. Rejected.

## Consequences

Static rules are heuristics with a declared confidence and can miss or over-report. Not automatic yet: image,
font, CSS and JavaScript optimisation, backend and database changes, dead code removal, content-dependent SEO
and accessibility fixes, and validation after a fix. A removal can still break a project that loads a package
from outside the files Foker sees, which is why it needs selection. Backups stay under `.foker/`. Lighthouse and load tests
must be installed and configured by the project. No MCP tool is added.
Because measures share the binding of checks, editing a script that a measure runs also requires renewing the
trust before task gates run again.
