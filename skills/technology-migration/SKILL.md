---
name: technology-migration
description: Moves a project or a layer to another language, framework, version or database and proves it behaves the same. Use when the person asks to change technology.
license: MIT
metadata:
  foker-skill-version: "1.4.0"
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
3. `npx foker autofoker claim <id> --host <host> --compact` with the first unit of `pending`. The brief says what the
   unit holds, how to know that it is done, and who does it: with `run: self` do it yourself; with `run: delegate` pass
   its `handoff` command to its `agent`, with `model.pass` as the model when it has a value. If the brief has `how`,
   follow it and skip steps 4 to 8. If it has `already`, continue that work and do not repeat it.
4. Before writing code, record the original: correct the generated scenarios against the code, add what is missing and
   run `npx foker migrate --baseline`. Details: [references/verification.md](references/verification.md).
5. Read the original code of what you replace. Keep rules, messages, addresses and formats, also the odd ones: report
   those. With a database, read [references/database.md](references/database.md) first.
6. Run `npx foker migrate --verify` when the unit is written. Correct the new code, never a scenario to make it pass.
7. Name in `foker/migrations/<id>/trace.yaml` the new files of each component. `trace_missing` of `--verify` says what
   is missing. Tests, manifests and the files of Foker need no line.
8. `npx foker autofoker finish <id> --message "<what changes>" --next --compact` submits, commits, closes the unit and
   gives the next one. If a check does not exist in this project, the task waits for a person: never cancel it for that,
   never edit `foker.config.yaml` and never report an absent check as passed.
9. Hand over. Deploying, changing a domain and touching real data belong to a person.

After an interruption or to go back: [references/recovery.md](references/recovery.md). If you cannot open a reference,
run `npx foker skill show technology-migration references/<file>.md`.

## Validation
The `completion` of `finish` and `migrate --status` is the result: say that the migration is complete only with
`complete: true`. If not, tell the person what is open, blocked or waiting for a decision.

## Common mistakes
- Calling it complete because it compiles or starts.
- Translating line by line instead of using the destination as its documentation says.
- Adding features or a new design, or migrating code that is not used.
