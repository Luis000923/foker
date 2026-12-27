# ADR-080 · A unit keeps its id when the plan changes

- **Status**: Proposed.
- **Extends**: ADR-078 and ADR-079. Their status does not change.
- **Not implemented**: this is a proposal for issue #120.

## Context

`buildBacklog` numbers units by position (`packages/engine/src/requirements/render.ts:72`) and writes the id in each check (`:78`). `reconcilePlan` compares by that id (`replan.ts:97`).

Trace: entities A, B; pages `/`, `/x`; sign-in and SEO. `T02` A, `T03` B, `T04` sign-in, `T05` `/`, `T06` `/x`, `T07` SEO, all done. The table was read from the code.

| Change | ADR-079 | This ADR |
|---|---|---|
| Entity C between A and B | B, sign-in, both pages and SEO start again; Q01, S01 too | Only C (`T08`) is new; Q01, S01, O01, L01 open |
| Pages change order | Both pages and SEO start again | Nothing starts again |
| Entity inserted while `/x` is claimed | Refused as `busy` (`replan.ts:147-155`) | Accepted |
| `/x` cancelled, pages reordered | Stays cancelled under another id | Stays cancelled under its id |
| Fields of A change | A starts again | The same |

Measured with `reconcilePlan` over a run of 15 finished units: an entity in the middle leaves 10 units to do, an entity at
the end 9, a page at the end 6, and two pages in the other order 7. With this decision the first three should leave 5 (the
new unit, quality, security, performance and delivery) and the last one none.

Where the id is used:

- **Claim**: `client_token` is `autofoker-<id>-<escalations>-<attempts>[-r<budget_requeues>]` (`workflow.ts:817-820`). A follow-up task uses `autofoker-<id>-after-<task>` (`:1884`). The task also stores `item_id` and a description that begins with the id (`:797`, `:915`).
- **Approvals**: a grant binds id, description and scope (`packages/engine/src/resolve/grants.ts:73-93`). An authorization to resume binds id, title and pause (`resume.ts:59-71`).
- **Budget**: reservations count by task, not by unit (`budget/ledger.ts:128`).
- **Session checkpoints**: they compare id, status, task and evidence (`continuity.ts:262-270`).
- **Migrations**: `workspace.items` points at tasks added with `addTasks`, so `U##`. They are found again by title (`migration/run.ts:599-607`). Not affected.

## Decision

Four concepts, each with a place that exists today:

| Concept | Where |
|---|---|
| Identity | `id`, never recalculated while the unit is in the state |
| Position | Order of `items`, and the graph |
| Revision of the requirements | The stored content, compared whole by `same` (`replan.ts:49`) |
| Attempt | `task_id` and the token of the claim |

A new pure function, `keepIds(plan, state, usedIds)`, runs in `planProject` after `planItems` and before `mergeSiblings`, so the documents show the final ids.

1. A planned `T##` takes the id of the stored plan unit with the same agent and name. The name is what `nameOf` gives today: entity, path of the page, sign-in, integration.
2. With several units of one name, equal content pairs first, then the stored order. Duplicate entities are possible: only routes are checked (`packages/engine/src/requirements/model.ts:281-285`).
3. **Files never give an id.** `/p` and `/p/[id]` share files. Files only carry a pause or a dependency, as today.
4. Parts of a joined unit take their ids from `joined`, only where `joinedOwners` trusts them. The stored host stays the host and the parts keep the stored order. Otherwise a reorder would change the host, title and checks.
5. A new unit takes the highest number plus one, over the state, its `joined` lists and the `item_id` of the ledger. After 999, the lowest number free in all three.
6. Ids change in one pass in `id`, `deps` and the prefix `AC-<id>-`. Successive replacements would break a swap.
7. Same id does not mean same work. If the content changed, the unit starts from zero with a new token (`replan.ts:200`).
8. `applyPlan` repeats the function under the lock. If an id would change, another plan came first: refuse and write nothing.
9. The digest of a pause also covers title, scope and checks. Today it does not, so an authorization can survive a change of the checks.

People still type `claim T03`, and it means the same work after a new plan. New units can appear out of numeric order in `BACKLOG.md`.

## Rejected options

- **(0) Only ADR-079**: a change of order invalidates finished work.
- **(2) Semantic identity as the id**: the schema wants `^[A-Z][0-9]{2,3}$`, people cannot type it easily, duplicates collide, and a rename looks like other work. The name is good for *finding* a unit, not for *being* its id.
- **(3) Id plus revision number**: the stored content already answers "did it change?". A number can disagree with it, and older versions refuse the property.
- **(4) `uid`, `order` and `version` as fields**: the same separation, at the cost of the schema, all readers, and every upgraded run closed to older versions.
- **(5) Hybrid**: this decision is one, option 1 found by the name of option 2, without fields.

## Migration

Stored ids already have the right form, so no run is converted.

| Step | What | Way back |
|---|---|---|
| Expand | Add `keepIds` and its tests, not used | Revert |
| Read both | `mergeSiblings` keeps host and order; `reconcilePlan` accepts ids that are not positions | Revert; the state did not change |
| Write new | `planProject` uses `keepIds`; `applyPlan` checks it | Revert; the state is still valid. The ADR-079 code repeats work or refuses, but keeps stops |
| Contract | Remove dead rules of `replan.ts` | Revert; no data is touched |

**Compatibility with beta.7 and beta.8**

- *Their run, opened here*: same ids, nothing to convert.
- *Our run, opened there*: it validates, because there is no new property. Runs with `joined` are still refused with `FKR-CFG-001` (ADR-078, lines 118-120).
- *Our run, and `--plan` there*: **dangerous.** beta.8 pairs by position (its `packages/autofoker/src/workflow.ts:228-250`). If the ids do not match, a cancelled unit comes back as `pending`. beta.8 already does that when requirements change. The new part: it can now happen with the *same* requirements.

## Rules of `replan.ts`

- **Disappear**: moving a whole stopped unit to a free id (part of `moved`, `:130-145`); `sameWork` and the change of id in `afterCancel` (`:56`, `:170-172`); the replacement of ids in `next_action` for whole units.
- **Stay**: `same`, `fresh`, `again`, `busy`, the count of requeues, a cancellation that waits for a person, `follow`, tasks of the person, what a paused unit waits for, the performance gate. Also the loop of the claim over old tasks (`workflow.ts:925-939`): it protects older runs and ids that left the state.
- **At risk**: `heirsOf` by files. Its preference for the same id (`:78`) will rarely apply after a rename, so more than one heir is possible. Also `partly` (`:136`) and the numeric filter of `joinedOwners`.

## Consequences

- An entity inserted *first* still opens the sign-in, because it waits for the first entity (`planner.ts:148`). A change of order alone does not.
- A renamed entity is new work. A task of the person that waited for the unfinished one is paused, as today.
- A unit that left the plan and comes back has a new id, unless it was kept paused or cancelled.
- If a unit was never claimed and left the plan, its number can be used again. Nothing was approved or proven with it.
- The ready list breaks ties by id (`workflow.ts:369`), so new units go last among equals.

## Evidence required

1. Any permutation of entities, pages or integrations: `added`, `reopened`, `busy` and `to_confirm` are empty, and each unit keeps status, task and evidence.
2. An insertion or removal changes no id of the other units.
3. If title, agent, kind, scope or checks change, the unit is not `done` and its next token is new.
4. Cancelled or paused work never becomes ready without a person.
5. `keepIds` twice gives the same result; ids are unique; each check has the id of its unit.
6. Swaps, two units of one name, joined units in another order, a part that leaves, number 999.
7. A grant, and an authorization to resume, do not survive changed work.
8. Two plans at once: the second is refused and writes nothing.
9. The real commands of beta.7 and beta.8 over an upgraded run, in both directions.

Add 1-5 to the seeded sequences of `replan.test.ts`, which already reverse and insert pages. Some expectations change: one says a returning unit "gets its place back" (`:352-363`).

`RunControl` needs no change. `docs/formal/traceability.md:63,123` name `claimToken` and a claim, not positions.

## Size

- **New**: `packages/autofoker/src/plan-ids.ts` and its test.
- **Changed**: `workflow.ts` (two functions), `simplicity.ts` (`mergeSiblings`), `replan.ts` (gets smaller), `resume.ts` (the digest), `messages.ts` (one refusal).
- **Tests**: `replan`, `simplicity`, `resume`, and perhaps `whole-plan`.
- **Documents**: this ADR, and notes in ADR-078 and ADR-079.
- **Not changed**: schemas, engine, ledger, budget, migrations, crates.

## Risks

- A wrong pairing would give finished work to another unit. `same` still protects it: different content starts from zero.
- An authorization to resume that is pending during the upgrade must be signed again.

## Questions for the owner

1. Should an upgraded run be closed to older versions? A new property would stop beta.8 from bringing cancelled work back, but it stops every command there. I recommend no: warn against `--plan` in older versions.
2. Can new units appear out of numeric order in the documents?
3. Is a renamed page or entity new work? I recommend yes.
4. Must a material change ask for the design approval again? ADR-079 left it apart, and so does this ADR.

## If only one increment is accepted

Do "read both" and "write new" together: `keepIds`, the stable host in `mergeSiblings`, the check in `applyPlan`, and properties 1-5. **Do not touch `replan.ts`**: its rules for moved ids stay as a safety net. That gives every gain in the table. The digest of the pause is a separate small fix, useful even if this ADR is rejected.

## Not verified

- The behaviour of beta.7 when it plans over such a run, and the commands of both older versions over a real one.
- Whether a program outside the repository reads `T##` as a position.
