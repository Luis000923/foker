---
name: task-decomposition
description: Splits a feature into small tasks with scope, agent, tests and dependencies.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# task-decomposition

## Goal
Tasks that fit one Foker task with bounded scope.

## Inputs
Requirement or feature.

## Outputs
Backlog items.

## Procedure
1. Separate data, API, interface and tests.
2. Give each task a scope of a few globs without needless overlap.
3. Assign the agent by responsibility, not convenience.
4. Define binary tests per task.

## Validation
Every task has scope, agent, dependencies and a test.

## Common mistakes
- "Do the whole module" tasks.
- `**/*` scopes.
