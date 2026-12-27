---
name: code-review
description: Reviews a diff for defects, security and missing tests. Use to check a change that someone else wrote.
license: MIT
metadata:
  foker-skill-version: "1.2.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# code-review

## Procedure
1. Read the task with `foker_task_get`: goal, scope and evidence. Then read the diff.
2. Look for behavior that breaks a requirement, unhandled errors, missing authorization, regressions in consumers (`foker_impact`) and untested paths.
3. Confirm each finding in the code before you report it. Mark what you could not confirm.
4. Report by severity: `file:line`, the input that fails, the fix.
5. New identifiers, comments and tests are in English unless the project or the user says otherwise.
6. Do not approve: Foker gates decide.
7. Only if the person asks about complexity or for an audit of it, read `references/complexity.md`.

## Validation
Every finding names a concrete failure. If there are none, say so and list what you did not review.

## Common mistakes
- Style opinions with no impact.
- Reviewing your own change.
