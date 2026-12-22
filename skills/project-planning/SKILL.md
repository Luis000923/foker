---
name: project-planning
description: Orders a backlog into waves with a critical path. Use after the backlog exists or when requirements change.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# project-planning

## Procedure
1. Read `BACKLOG.md` and `PLAN.md`. Check that each dependency is real: the task uses its result.
2. Group into waves: tasks with no dependency between them and no shared files.
3. Put the riskiest assumption early. Name the critical path and its risks.
4. If requirements change, replan with `npx foker autofoker --plan --force` (it keeps a copy).

## Validation
No cycles, and the critical path matches `PLAN.md`.

## Common mistakes
- Parallel tasks with overlapping scopes.
- Dependencies added "just in case": they serialize the work.
