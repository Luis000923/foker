---
name: git-workflow
description: Prepares commits, branches and pull requests following repository conventions.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "lifecycle"
---

# git-workflow

## Goal
Clean, reviewable history.

## Inputs
Diff, recent history, detected convention.

## Outputs
Commit message, branch name or PR description.

## Procedure
1. Read the convention from the history (for example Conventional Commits).
2. Group only related changes.
3. Write in the imperative and explain why.
4. The human confirms destructive or publishing operations.

## Validation
The message describes only the included diff.

## Common mistakes
- Mixing unrelated changes.
- Running git push, reset or cherry-pick without confirmation.
