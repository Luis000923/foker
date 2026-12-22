---
name: code-refactoring
description: Restructures code without changing behavior. Use for cleanup, extraction, renames or removing duplication.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# code-refactoring

## Procedure
1. Check that tests cover the behavior; if not, add them first and see them pass.
2. Find the consumers with `foker_impact` before you move or rename a symbol.
3. Take small steps and run `foker_check` after each one.
4. Leave out new functionality and bug fixes: report them separately.

## Validation
The same tests pass before and after, without edits to their assertions.

## Common mistakes
- Changing a public API without need.
- Adding an abstraction with a single user.
