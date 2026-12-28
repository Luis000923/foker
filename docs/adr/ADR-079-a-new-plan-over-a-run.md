# ADR-079 · A new plan over a run that already began

- **Status**: Proposed.
- **Extends**: ADR-043 (Autofoker) and ADR-054 (task lists). Their status does not change.

## Context

`foker autofoker --plan` can be repeated when the requirements change. The old code kept a stored unit when its title,
scope and agent were the same, with everything it had, also its dependencies and checks. Unit ids are positions in the
plan. Reproduced on `main` at `9b0eb58`:

- A public page that became private kept its dependencies and checks: it did not wait for the authentication, and it
  stayed `done` if it was.
- With fewer units, `Q01` and `S01` kept ids that no longer existed and were never ready. With one more page, they
  stayed `done` without having seen it.
- The token of a claim holds the id. A unit that came back got its old `COMPLETED` task and was `done` with no work.
  Other work with that id could never be claimed (`client_token usado con otra entrada`).
- The tasks that the person had added disappeared.
- A unit in progress could change under its agent, and its task had no unit any more.

## Decision

`reconcilePlan` (`packages/autofoker/src/replan.ts`) is a pure function. **The new plan decides the graph and what has
to be proven. The stored state only gives what was done, stopped or asked for apart from the plan.**

1. A stored unit is the same work only if its title, agent, kind, scope and checks are the same. If not, it starts from
   zero. Dependencies always come from the new plan.
2. A finished unit opens again when something that it waits for directly starts from zero. Quality, security,
   performance and delivery open again when a unit that they waited for changes or leaves, or when there is one that they
   never waited for.
3. Tasks of the person and findings of the audit stay. Their dependencies follow the unit to its new id. A unit is found
   by its name (the path of a page, the name of an entity), and by its files only if that name is new, because two pages
   can share files. If the unit left the plan
   verified, the condition is met. If it left without that, the task is paused with the reason, and a person decides.
   Nothing is dropped in silence.
4. A plan that changes or drops a unit with a live task is refused before anything is written, also if that unit is
   paused. The exception is a paused unit that the new plan does not have: it stays with its task (rule 6). If
   other work takes its files, the plan is refused too. The person finishes or cancels the unit and plans again. The
   next rule says what a cancelled unit does.
5. **A cancellation is never permission to run.** Foker cancels tasks by itself, never units, so each cancelled unit is
   somebody's decision. The same work stays cancelled, whatever its id. If the plan changes that work, what a quality,
   security or delivery unit covers, or brings the work back after a plan without it, Foker cannot know if it is wanted
   again: the unit waits in a pause that only a person lifts (ADR-070), with the cause and author of the cancellation.
   The plan lists those units in `to_confirm`. A cancelled or paused unit that the plan does not name stays, also when
   other work takes its files. The same holds outside the plan: a task that a person cancelled and somebody asks for
   again (`--tasks`, an analysis of performance, a check of a migration) waits for a person, until a person takes that
   cancellation back (rule 10). The performance gate does
   not queue a cancelled area again, and stays cancelled always.
6. A pause goes with the work when its id changes. A paused unit that the new plan does not have stays paused, under a
   free id if other work has its own.
7. A claim never takes a finished or failed task, nor one of other work. A unit that starts from zero does not get the
   cancelled task of the unit before it. If its id was out of the plan in between, the first claim finds that task and
   leaves the unit paused: a person cancelled it, so a person lets it go on.
8. A stored state with loose dependencies, from an older version, says so (`depends_on_missing`). Planning again repairs
   it.
9. A review (`Q`, `S`, `O`, `L`) says nothing about work that finishes after it. When a unit of the plan (`T`), a task of
   a person or a fix of the audit becomes done, each finished review starts from zero: it loses its task and evidence,
   the ledger keeps both, and the next claim makes a new task. A review that has a task then does not end with it: it
   starts again when that task is accepted, also if the log no longer has the claim of that task. A paused or cancelled review is not touched. No dependency is added, because
   the unit is already done, so there is no new cycle or missing id. The design approval (`D02`) is not reopened.
10. The permission of a person lasts. Once a person resumed the work that waited because of a cancellation, that
   cancellation no longer pauses the same request. A later cancellation does. Other work that the same cancellation
   stopped, such as what waited for the unit or the other parts of a joined one, still waits for a person. The record is the `item.unpaused` event,
   which only `unpause` writes, and `unpause` refuses agents. A signed authorization names the work that the person saw
   (title, scope, criteria and checks): if a plan changes it, the signature no longer lifts the pause.

The result has unique ids, no loose dependency and no cycle: `topoOrder` checks it, and an error saves nothing.

## Consequences

- Ids still are positions. A unit inserted before others makes the later ones start from zero, as before. Now quality
  and security open again too. It repeats work and never skips it.
- Changing the fields of an entity opens that entity again, and what waits for it directly.
- A version of Foker that writes the checks with other words opens those units at the next `--plan`.
- The approval of the design is not asked for again when a page is added. That was so before, and it is a decision of
  its own.

## Evidence

`packages/autofoker/test/replan.test.ts` has each case above, some over real tasks, and 150 seeded sequences of changes,
work, pauses, claims and tasks of the person, with the graph checked after each step by code that does not use
`reconcilePlan`. With the logic of `main` those cases fail.
`packages/autofoker/test/review.test.ts` has rules 9 and 10, and the seeded sequences check that in a finished run each
done review is newer than each finished unit. `packages/cli/test/cancelled-work.test.ts` follows a cancellation through
a gate that fails, a migration that is restored twice and a plan that is killed at each one of its writes. Random sequences are tests, not a proof.

The TLA+ model `RunControl` has the claim of one unit and no plan. It was not extended: the change of a plan happens in
one step under the lock of the state, so there is no interleaving to explore, and a model would repeat the function.
