# ADR-067 · Assisted migration and legacy work

- **Status**: Proposed.
- **Extends**: ADR-054 (existing projects), ADR-065. Their status does not change.

## Context

People ask an agent to "move this to Laravel" or to "change one thing in this old code". The agent writes code that
starts and calls it finished. Nobody recorded what the original did, so nobody knows what was lost.

## Decision

1. **Two different requests.** `--legacy` keeps the technology: it explains the code, adds a task that records the
   behaviour and only then the change. It never proposes a migration. `foker migrate` (or `--migrate`) exists only
   because the person asked to change technology.
2. **The person chooses each layer.** A name that Foker does not know, or two destinations for one layer, is an error.
   A technology is never replaced by a similar one. Incompatibilities are listed with alternatives.
3. **The plan is made by rules, without a model.** Components come from reading the files. Each one gets a strategy
   (reusable, adaptable, reimplementation, human decision, no equivalent, obsolete), a risk and a way to validate it.
   What the rules cannot read goes to a person. Only a person, in a terminal, settles those rows or declares that
   something is obsolete.
4. **The original is never written**, except `foker/migrations/<id>/` with the plan, and the state in `.foker/`. Work
   happens in a sibling folder: a Git worktree, or a copy without Git. Files that can hold secrets are not copied.
   Hooks of the repository do not run while the folder is created.
5. **Equivalence is measured.** Scenarios are requests that both applications answer. The answers of the original are
   recorded first. The result per component is `VERIFIED`, `PARTIALLY_VERIFIED`, `FAILED`, `NOT_TESTED` or
   `REQUIRES_HUMAN_REVIEW`, and the total is never better than what the components allow. An accepted difference needs
   a person. The result is out of date when the code changes.
6. **Only this computer.** Requests go to loopback addresses and redirects are not followed to other places.
7. **No new agents, ledger or recovery.** Increments are tasks of the existing ledger, done by existing roles. Two
   skills carry the method and load their references when needed. The candidates of the request (technology detector,
   migration architect, dependency mapper and others) would repeat `foker detect`, `foker-architect`, `foker-database`
   and `foker-qa` with another name.
8. **Databases stay in the hands of the person.** Foker connects to none. The skill explains how to compare schemas
   and rows. `--rollback` closes the migration, says how to delete the workspace, and says that data is not restored.
9. **A route is announced only with a demonstration** that runs from the plan to the comparison, and that detects a
   defect put there on purpose (`scripts/demo-migrations.mjs`).

`packages/autofoker/src/migrate.ts` is older and different: it upgrades the state files of Autofoker.

## Consequences

- Any pair of technologies can be planned. For most of them only the verification of the project says if it worked.
- Requests do not show what happens after a click. A scenario can compare two files written by the same browser script
  of the project; the report says that this evidence comes from files.
- Somebody has to be able to start the original. If not, its components stay as not tested.

## Alternatives rejected

- Translating code by rules: it works for syntax and fails for frameworks.
- Comparing complete HTML: a framework adds tokens and attributes that nobody sees. Text, address, metadata, forms and
  data are compared instead, and each scenario chooses.
- Deleting the workspace on rollback: it can hold the only copy of the work.
