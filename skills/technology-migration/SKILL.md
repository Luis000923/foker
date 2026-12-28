---
name: technology-migration
description: Moves a project or a layer to another language, framework, version or database and proves it behaves the same. Use to plan one; to go on with one, run `foker migrate --status`, which gives the next command.
license: MIT
metadata:
  foker-skill-version: "1.7.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# technology-migration

The original is the specification and is never changed. The person chooses the destination: never replace it.

## Procedure
Add `--compact` to every `npx foker` command: one line with what you need, and `ref` names the file with the rest.

1. `npx foker migrate --status --compact`. Without a migration, plan one with
   `npx foker migrate "<request in the words of the person>"`, show its blockers, warnings and decisions, then
   `npx foker migrate --start`. Details: [references/planning.md](references/planning.md).
2. Work only in the workspace. If `foker` is not found there, install the dependencies first (`npm ci`).
3. `npx foker autofoker claim <id> --compact` with the first unit of `pending`. The brief says what the unit holds,
   how to know that it is done, and who does it.
   - It has `how`: that is the whole procedure. Follow it and read nothing else of this skill.
   - `run: delegate`: pass its `handoff` command to its `agent`, with `model.pass` as the model when it has a value.
   - `run: self` without `how`: follow [references/units.md](references/units.md).
   - It has `already`: continue that work and do not repeat it.
4. Hand over. Deploying, changing a domain and touching real data belong to a person.

After an interruption or to go back: [references/recovery.md](references/recovery.md). If you cannot open a reference,
run `npx foker skill show technology-migration references/<file>.md`.

## Validation
The `completion` of `finish` and `migrate --status` is the result: say that the migration is complete only with
`complete: true`. If not, tell the person what is open, blocked or waiting for a decision.

## Common mistakes
- Calling it complete because it compiles or starts.
- Translating line by line instead of using the destination as its documentation says.
- Adding features or a new design, or migrating code that is not used.
