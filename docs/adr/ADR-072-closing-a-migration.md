# ADR-072 · How a migration closes

- **Status**: Proposed.
- **Extends**: ADR-067 (assisted migration), ADR-068 (formal verification). Their status does not change.

## Context

The first migration done by a real model produced an equivalent application, and Foker could not close one of its tasks.
The skill asked for checks that the project did not have, the plan gave scopes that `claim` refuses, the file that starts
the server was not in the plan, and the status said that nothing had been done. The agent cancelled its task.

## Decision

1. **An absent check is a result.** Each one has a state: not applicable, not configured, waiting for approval, missing
   tool, passed or failed. The `skill` gate answers `approval_required` when one is open, and the task waits with its
   work and its evidence. It never counts as passed.
2. **The project says what is enough.** `validation.alternatives` names the checks that stand for an absent one. It lives
   in `foker.config.yaml`, which is protected and part of the command hash, so a person writes it and trusts it. A
   command that a manifest declares is only a proposal.
3. **Scopes are divided before a task exists.** A glob with `!` takes paths out of a scope. A planned task keeps what an
   agent may write; what is only protected becomes a step of a person, blocked with its reason, that only a terminal
   confirms (`foker autofoker confirm`). Policies do not change. Older plans are narrowed when they are claimed.
4. **Tasks of a migration carry its skill**, so that a missing check is told when they are submitted.
5. **The start of the application belongs to the plan.** Manifests, deployment files, code and conventions are read.
   JavaScript is assigned to the browser or the server by who loads it. A file with code and no component is listed, and
   an entry that no component holds blocks the plan.
6. **The status is derived, not stored.** It joins the ledger, the backlog, the trace and the last verification of the
   current files. Verified and finished are different, and cancelling a task does not hide what was proven.
7. **What only a person can do is told at the start**: trust, uncommitted configuration, absent checks, and in a Node project the
   dependencies, because Git does not copy `node_modules` and Foker runs from there.

## Consequences

- With the policy approved once, an agent closes every task alone. Without it, a person reviews each one.
- A person can accept a weak alternative. The evidence says so.
- Addresses that a server computes in its code are not found; the plan holds the file, not each address.

## Alternatives rejected

- Dropping the checks from the skill: a missing test would pass unnoticed.
- Letting the agent write the commands that it finds: it would approve its own validation.
- Accepting the saved equivalence as the test check: the agent can write that file.
- An `exclude` field for scopes: it changes persisted structures that older versions read.
