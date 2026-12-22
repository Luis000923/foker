---
name: release-management
description: "Prepares a handoff: runbook, changelog and final checks. Use when a version or MVP is ready to deliver."
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# release-management

## Procedure
1. Write `docs/RUNBOOK.md`: install, configure (variable names, no values), run, test and roll back.
2. Run each documented command from a clean checkout.
3. Summarize the changes by feature in `CHANGELOG.md`; mark breaking changes.
4. Run `npx foker autofoker --audit` and record the result, open findings included.
5. Do not publish or deploy: it requires the human.

## Validation
A new person starts the project by following only the runbook.

## Common mistakes
- Including secrets or internal URLs.
- Listing planned features as delivered.
