---
name: git-workflow
description: Writes commit messages, branch names and pull request text. Use when preparing changes for review.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "lifecycle"
---

# git-workflow

## Procedure
1. Read the convention from the recent history (for example Conventional Commits) and follow it.
2. Read the staged diff. Group only related changes; leave out secrets and unrelated files.
3. Write the subject in the imperative; explain why in the body.
4. In a pull request, state what changed, how it was tested and what was not.
5. Push, reset, rebase, force and cherry-pick need the human's confirmation.

## Validation
The message describes only the included diff.

## Common mistakes
- Claiming tests that were not run.
- `git add -A` with unreviewed files.
