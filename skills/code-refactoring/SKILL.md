---
name: code-refactoring
description: Refactors without changing behavior, relying on existing tests.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# code-refactoring

## Goal
Simpler code with the same behavior.

## Inputs
Code and tests.

## Outputs
Structural changes.

## Procedure
1. Ensure tests cover the behavior before touching it.
2. Take small steps; run `foker_check` after each.
3. Do not mix refactoring with new functionality.

## Validation
The same tests pass before and after.

## Common mistakes
- Changing public API unnecessarily.
