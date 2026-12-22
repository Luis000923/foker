---
name: project-planning
description: Orders work into phases, parallel waves and critical path from the backlog.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# project-planning

## Goal
Executable plan with correct dependencies.

## Inputs
BACKLOG.md and PLAN.md.

## Outputs
Execution order and risks.

## Procedure
1. Check that each task has real, not implicit, dependencies.
2. Group into waves: tasks with no dependencies between them.
3. Identify the critical path and its risks.
4. Replan with `foker autofoker --plan --force` if requirements change.

## Validation
topoOrder has no cycles; the critical path matches PLAN.md.

## Common mistakes
- Circular dependencies.
- Parallelizing tasks with overlapping scopes.
