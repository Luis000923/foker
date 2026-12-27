# ADR-078 · The smallest change that solves the task

- **Status**: Proposed. Experimental and off by default.
- **Extends**: ADR-043 (Autofoker), ADR-054 (task lists) and ADR-073 (proportionate execution). Their status does not
  change.
- **Source**: [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail), MIT, commit
  `c01848810e995f356b91dfcf5d1d24fa8c5dda67` (v5.4.0 and four commits).

## Context

ADR-073 chooses how much process a unit gets. Two sources of extra units were left, both measured with the real code:

- A request that ends in "and tests" became two units, and the second one had the title "tests".
- A plan for a new product has one unit for each entity and each route, although they differ only in the name.

Nothing told an agent that writes code to look first at what the project already has, except the frontend skill.

Ponytail is a set of instructions, hooks and commands for that. Its authors report 26 % less cost and 53 % fewer lines
than without a skill in 39 tasks with Opus 5.5, with the same correctness in the 18 tasks that check it. Those numbers
are theirs, on Claude Code without Foker, and were not repeated here.

## Options

| Option | Start context | Second source of rules | Hosts | Decision |
| --- | --- | --- | --- | --- |
| A. The whole plugin | Its rules in every session | Yes: levels, hooks, reply style, pull request flow | One plugin for each host | Rejected |
| B. Its skills, copied | Three more names | Yes, with overlaps with `code-review` and `autofoker` | All | Rejected |
| C. Its rules inside the skills of Foker | None | No, but it cannot be turned off or compared | All | Rejected as the only way |
| D. Deterministic cuts and one rule in the brief | None | No | All | **Chosen** |

## Decision

1. **One setting**: `execution.simplicity` in `foker/config/models.yaml`, `off` or `balanced`. Agents cannot edit that
   file. There is no command: a person changes one line. `strict` and `adaptive` were not added: ADR-073 already adapts
   to size and risk, and `strict` would only ask for more text.
2. **Tests belong to the work.** With `balanced`, "and tests" becomes a criterion of each unit of code of the request.
   It is all or nothing: if one unit cannot take it (a security review, a unit that the backlog already has, one without
   room), the tests stay a unit. The words are a closed list, so end-to-end tests, tests of something named and "fix the
   tests" stay a unit too. The unit that takes the tests keeps the scope that the person authorized, not a narrower
   proposal. A list in a file is not touched: a person cut it.
3. **Twins are one unit.** Planned entities and public pages with the same role, kind, tier, dependencies, context,
   skills and priority are joined, up to six scopes. The scope and the checks are the union. Private pages, integrations
   and sessions are never joined, nor is a title with a risk that the router knows or a common name of people, access or
   money. That list of names is lexical: a delicate entity with another name can be joined, with its checks intact.
   Preparation, approval, quality, security and delivery stay as they are.
4. **A run keeps its cut.** Each joined unit stores the ids it took in (`joined`), and a new plan joins those and no
   others. Changing the setting, or adding a page at the end, does not open finished units again. Work that leaves a
   joined unit keeps its pause.
5. **One rule in the brief of code**, adapted from Ponytail: 492 characters, once for each unit, and none at the start.
   It says what may never be cut.
6. **Review of complexity on request.** The skill `code-review` names a reference that is read only when a person asks.
   This part is always available, because it does nothing until then.

## Limits that do not change

The setting is read by the planner, the task lists and the text of the brief. No gate, scope check, approval, trust
binding, dependency check or ledger reads it. A dependency that Foker blocks stays blocked.

## Relation with Caveman

None in the code. This decision changes what is done; Caveman changes how text is represented. If its integration
compresses briefs, it must keep this rule and the acceptance criteria whole, as any other instruction. The setting works
without it.

## Evidence

`node scripts/bench-simplicity.ts` runs no model. In twelve scenarios the units go from 59 to 44 (−25 %), and every title,
scope and check is still there. Most of it is in the two applications (42 to 32). The scenarios were written by the author of the change, so the percentage describes these scenarios and not the work of real projects.

Not known until a paid run is authorized: cost, tokens, quality, and whether agents follow the rule.

## Consequences

- Changing or removing one part of a finished joined unit opens all of it again. Apart, only that part would open.
- A version of Foker before this one refuses a state with joined units, because it does not know `joined`. A run with
  the setting off does not have it.
- A joined unit that fails is repeated whole, and its parts cannot go in parallel.
- The host has fewer hand-overs, and each code brief is 492 characters longer.
- Text from Ponytail is under MIT; the notice is in `NOTICE`. It is not updated automatically.
