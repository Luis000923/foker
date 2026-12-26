---
name: technology-migration
description: Moves a project or a layer to another language, framework, version or database and proves it behaves the same. Use when the person asks to change technology.
license: MIT
metadata:
  foker-skill-version: "1.2.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# technology-migration

The original is the specification and is never changed. The person chooses the destination: never replace it.

## Procedure
1. Run `npx foker migrate --status --json`. Without a migration, plan one with
   `npx foker migrate "<request in the words of the person>"` and read `foker/migrations/<id>/PLAN.md`. Show the
   blockers, warnings and decisions to the person. Details: [references/planning.md](references/planning.md).
2. `npx foker migrate --start` creates the isolated workspace. Work only there. If `foker` is not found there,
   install the dependencies of the project first (`npm ci`): Git does not copy `node_modules`.
3. Record the original before writing code. Read the rules `Rxx` of the plan and the generated scenarios, correct them
   against the code, add what is missing, then `npx foker migrate --baseline`.
   Details: [references/verification.md](references/verification.md).
4. Take one increment at a time: `npx foker autofoker next`, `claim <id>`, the work, `npx foker task submit <task>`. Read the original code of each component before
   writing its replacement. Keep rules, messages, addresses and formats, also the odd ones: report those.
5. If the database or its data is involved, read [references/database.md](references/database.md) first.
6. Run `npx foker migrate --verify` after each increment. Each difference becomes a task: correct the new code. Never
   edit a scenario to make it pass.
7. Submit a task when its work is done, also when a check does not exist in this project (`npx foker validate --discover`
   lists them). The task then waits for a person with its work and its evidence. Never cancel it for that reason, never
   edit `foker.config.yaml` and never report an absent check as passed.
8. Fill `foker/migrations/<id>/trace.yaml` and run `npx foker migrate --trace`: no component without a destination.
9. Hand over the result of each component. Deploying, changing a domain and touching real data belong to a person.

After an interruption or to go back: [references/recovery.md](references/recovery.md). If you cannot open a reference,
run `npx foker skill show technology-migration references/<file>.md`.

## Validation
`npx foker migrate --status` tells what is implemented, verified, blocked and finished, and what is left. Say `VERIFIED` only
for components with that verdict; the others keep theirs: partially verified, failed, not tested or human review.

## Common mistakes
- Calling it complete because it compiles or starts.
- Translating line by line instead of using the destination as its documentation says.
- Adding features or a new design during the migration.
- Migrating code that is not used: ask a person to mark it as obsolete.
