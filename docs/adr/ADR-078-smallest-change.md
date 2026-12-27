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
3. **Twins are one unit, when the requirements show that they are plain.** Planned entities and public pages with the
   same role, kind, tier, dependencies, context, skills and priority are joined, up to six scopes. The scope and the
   checks are the union. A name cannot show that a unit is safe, so `plainUnits` reads what the person declared, and what
   is not declared counts as delicate:
   - when the product has an integration, a notification, a permission, a role that the person declared, a security rule,
     an administration panel, or a requirement in one of the lists of free text (`features`, `secondary_features`,
     `constraints`, `non_functional`, `acceptance`), no unit is joined, because Foker cannot tell which ones they speak
     about. This is most products. `idea`, `problem`, `goals`, `audience` and `future` are not read: every product has an
     idea and a problem, and they give no check of a unit;
   - an entity is plain when every word of its name is in a closed list of published content (`Post`, `Topic`), it
     declares its fields, and all are in a closed list of content fields. `Patient`, `Employee` or `Transaction` stay
     apart, and so does any name, owner, reference, amount or field that Foker does not know;
   - a page is plain when every entity of the product is, it is declared public, and every word of its path and purpose
     is in a closed list of words of reading.

   What Foker adds by default is not a declaration. The three lists only say what may be joined, so a missing word costs a
   unit and never a check. A joined unit has one task whose scope is the union of its parts: the same agent, tier and
   role would have written each of them. Scopes, checks, approvals and protected paths are those of the parts, and no
   data is shared, because each part keeps its own file. Preparation, approval, quality, security and delivery stay as
   they are.
4. **A run keeps its cut.** Each joined unit stores the ids it took in (`joined`), and a new plan joins those and no
   others. Changing the setting, or adding a page at the end, does not open finished units again. If a requirement makes
   a part delicate, the unit is cut and its parts start from zero (ADR-079). They keep its pause, and the tasks of the
   person that waited for it wait for all of them.
5. **One rule in the brief of code**, adapted from Ponytail: 415 characters, once for each unit, and none at the start.
   It says what may never be cut. The line about cryptography (76 more) is left out only for planned entities and public
   pages without a known risk in their title, scope or checks.
6. **Review of complexity on request.** The skill `code-review` names a reference that is read only when a person asks.
   This part is always available, because it does nothing until then.

## Limits that do not change

The setting is read by the planner, the task lists and the text of the brief. No gate, scope check, approval, trust
binding, dependency check or ledger reads it. A dependency that Foker blocks stays blocked.

## Relation with Foker Compact

None in the code, and each setting works without the other. This decision changes which units there are and what a brief
says. [Foker Compact](ADR-077-foker-compact.md) shortens the output of programs that a person or an agent sends through
it: it does not change plans or briefs. A brief sent through it with both settings on keeps the rule, the steps and the
criteria whole.

## Evidence

`node scripts/bench-simplicity.ts` runs no model. In thirteen scenarios the units go from 77 to 70 (−9 %), and every
title, scope and check is still there. The two applications, with an administrator by default and no declared fields, join
nothing. Before these rules the units went down by 25 %: most of that saving was given up. The scenarios were written by
the author of the change, so the percentages describe them and not real projects.

The rule adds 19,800 characters to all the briefs of code of the thirteen scenarios, about 4,950 tokens at four
characters each. Net characters of all the briefs of a run, measured once apart from the script: a plan in an empty
project and the length of what `buildBrief` returns, as JSON, for each unit that is not an approval:

| Project | Briefs | Characters, off | Characters, balanced | Rule |
| --- | --- | --- | --- | --- |
| Four content entities and four public pages | 17 to 12 | 34,249 | 26,994 (−21 %) | 5 times, 2,152 |
| Application with orders, invoices and sessions | 14 to 14 | 28,090 | 31,324 (+12 %) | 7 times, 3,213 |

So the setting costs context in a project that joins nothing, which is most of them. A brief is also read again in the
calls that follow it, and that depends on the host.

Sending the rule once for each session was studied and not done. A delegated unit has an agent with a context of its own,
which does not know what its orchestrator read. In a unit that the session does itself the rule is repeated, but no host
tells Foker that an earlier brief is still in its context after a compaction. No other instruction of Foker says the same.
Documents, tests, security, design and approval units do not get the rule.

`packages/autofoker/test/replan.test.ts` runs its seeded sequences with the setting off and on, and
checks that those with the setting on do have joined units.

Not known until a paid run is authorized: cost, tokens, quality, and whether agents follow the rule.

## Older versions

Checked with the real commands of 0.1.6-beta.7 and beta.8 on temporary projects:

- **An older run in this version**: opens, and keeps its units and what was done, with the setting off or on. The older
  version can still open it afterwards.
- **A run with joined units in an older version**: every command stops with `FKR-CFG-001` and names the property. The
  state and the ledger do not change. `--plan` of those versions writes `PLAN.md` and `BACKLOG.md` before it stops, with
  a copy in `.foker/backups/`. This version refuses first.
- **`execution.simplicity` in an older version**: `claim` stops with `FKR-CFG-001` until a person removes the line.

To recover, go back to this version and repeat `foker autofoker --plan`: it writes the documents again and changes no
unit. Nothing has to be deleted. Turning the setting off does not separate the units of a run, so to work with an older
version finish the run first. There is no conversion of the state: cutting finished units would need evidence that
nobody recorded for each part.

## Consequences

- Changing or removing one part of a finished joined unit opens all of it again. Apart, only that part would open.
- If a paused or cancelled joined unit loses a part, that part stays as a record with the scope of the whole unit. It is
  wider than the part needs, and never wider than what the unit had.
- Work that joins a paused or cancelled unit waits with it for the person.
- A joined unit that fails is repeated whole, and its parts cannot go in parallel.
- The host has fewer hand-overs, and each code brief is up to 492 characters longer.
- Text from Ponytail is under MIT; the notice is in `NOTICE`. It is not updated automatically.
