---
name: task-decomposition
description: Splits a feature into small tasks with scope, agent, tests and dependencies. Use when work does not fit one Foker task.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# task-decomposition

## Procedure
1. Do not split work that one agent can finish in one task: each handoff costs context.
2. Cut where a result can be tested alone. Separate data, API, interface and tests when they change for different reasons.
3. Give each task a scope of a few globs. Tasks that may run in parallel share no files.
4. Assign the agent by responsibility. The author of a change does not validate it.
5. Define binary acceptance criteria and only the dependencies whose result the task uses.

## Validation
Every task has scope, agent, dependencies and a test.

## Common mistakes
- "Do the whole module" tasks and `**/*` scopes.
