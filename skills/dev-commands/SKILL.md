---
name: dev-commands
description: Runs a Foker developer command (analyze, debug, review, security…) from its brief. Use for /foker or `foker dev`.
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "workflow"
---

# dev-commands

## Procedure
1. Find the command with `npx foker dev commands`; see its use with `npx foker dev help <command>`.
2. Run `npx foker dev <command> [goal] [paths] --json`.
3. Follow the brief: agent, skills, facts, steps, format and done criteria. Do not look up again what `facts` answers.
4. If `status` is `needs_authorization` or `blocked`, stop and tell the human.
5. Close with `npx foker dev finish <run_id> --result success|failed|partial`.

## Validation
The report meets the done criteria and the run is closed.

## Common mistakes
- Widening the mode or scope without being asked.
- Reporting an `execute` run as done without COMPLETED.
