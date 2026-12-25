# ADR-070 · Who takes an item out of a pause

- **Status**: Proposed.
- **Extends**: ADR-048 (signed authorizations), ADR-054 (sessions and pauses), ADR-068 (formal verification).

## Context

Only a person resumes a paused item. That rule lived in the command line: the function that changes the state,
`unpauseItem()`, did not look at its caller, so a script that imported the package, or a command that removed the agent
markers from its environment, resumed what a person had stopped. Other ways led to the same place: an agent could cancel
the item and add it again, and a new plan could replace a paused item with a pending one.

## Decision

1. The decision is made in `packages/autofoker/src/resume.ts`, in the only function that takes an item out of `paused`.
   Every entry point goes through it. No argument says who is calling.
2. **With an authorization registry**, only a signature counts: operation `item.resume`, bound to the digest of that
   exact pause, with an expiry, used once. Whoever may sign `task.unblock` may sign it, so existing registries need no
   change. A registry that cannot be verified is an error, never a project without one.
3. **Without a registry**, Foker observes its own process: the agent markers of its environment and, on Linux, of the
   processes above it (names only, never values), CI, and the terminal. An agent, a script and anything that cannot be
   told apart are refused. A person at a terminal must also confirm.
4. Everything is checked again under the lock of the run: an answer about one pause does not lift a later one.
5. The record is written before the change. `item.unpaused` says who decided, with which assurance, and which pause was
   lifted; `item.unpause_refused` says why not.
6. An agent cannot cancel an item that a person paused, nor make that pause its own. A person who pauses what an agent
   had paused makes it theirs. A new plan keeps the pauses.

## Limits

- Without a registry this is evidence (L1), not authentication. A program of the same user that detaches from its session
  and opens a pseudo-terminal looks like a person, and whoever can write `.foker/autofoker/state.json` needs no command.
  Outside Linux the processes above are not read. The registry removes the first limit, not the second.
- Cancelling needs a terminal, not a signature, even with a registry: it stops work and starts none.
- The rule is about the item. An agent that may add tasks can still add another one with other words.

## Consequences

`foker autofoker unpause` without a terminal now exits with 6 and `needs: person`, also outside agent sessions. Automation
that resumed items must use a signature. The models are `Resume` (who decides) and `RunControl` (what happens to the
item).
