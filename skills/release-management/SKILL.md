---
name: release-management
description: "Prepares the MVP handoff: run instructions, release notes and final checks."
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# release-management

## Goal
MVP runnable by someone else.

## Inputs
Autofoker state and final audit.

## Outputs
`docs/RUNBOOK.md` and `CHANGELOG.md`.

## Procedure
1. Document install, configure variables (no values), run and test.
2. Summarize changes by feature.
3. Run `foker autofoker --audit` and record the result.
4. Do not publish to production: it requires the human.

## Validation
A new person starts the MVP by following the RUNBOOK.

## Common mistakes
- Including secrets or internal URLs.
- Publishing without authorization.
