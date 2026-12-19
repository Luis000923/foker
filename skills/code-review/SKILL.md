---
name: code-review
description: Reviews a diff against requirements, project rules and risks; produces actionable comments without approving changes.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# code-review

## Goal
Catch defects before the gates.

## Inputs
`task_id` and diff.

## Outputs
Comments per file and line.

## Procedure
1. Read the task with `foker_task_get` and its scope.
2. Review correctness, error handling, security and tests.
3. Cite file:line and propose the fix.
4. Do not approve: Foker gates decide.
5. New identifiers, comments and tests follow the English-First Code Policy: English by default; do not mass-translate legacy code. Exceptions: localized UI text, user-requested content, proper nouns, external APIs, legacy contracts, legal texts.

## Validation
Every comment is verifiable.

## Common mistakes
- Style opinions with no impact.
- Approving your own changes.
