---
name: dev-commands
description: "Uses foker dev to run specialized commands (analyze, debug, security, review…) with the minimum agent, model and context."
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "workflow"
---

# dev-commands

## Goal
Run a development command with the Foker brief.

## Inputs
Command name, goal, paths and mode (analyze, assist, execute).

## Outputs
Report in the command format and a closed run_id.

## Procedure
1. List commands with `npx foker dev commands` and help with `npx foker dev help <command>`.
2. Run `npx foker dev <command> [goal] [paths] --json`.
3. Follow the brief: agent, skills, facts, steps, format and completion criteria.
4. If the status is needs_authorization or blocked, stop and tell the human.
5. Close with `npx foker dev finish <run_id> --result success|failed|partial`.

## Validation
The report meets the brief's done criteria.

## Common mistakes
- Widening the mode or scope without being asked.
- Marking an execute as done without COMPLETED.
