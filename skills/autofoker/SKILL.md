---
name: autofoker
description: "Orchestrates Autofoker from idea to MVP, or on an existing project, with specialized agents. Use with /autofoker and its modes --full, --plan, --design, --tasks, --resume, --audit, --fix, --status and --cost."
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# autofoker

## Goal
Take an idea to a verified MVP, delegating each task to its agent and model, and assuming nothing is done without evidence.

## Inputs
The human's idea or `foker/project/project.answers.json`; requested mode.

## Outputs
PROJECT.md, ARCHITECTURE.md, PLAN.md, BACKLOG.md, prototype and COMPLETED tasks in the ledger.

## Procedure
1. Run `foker autofoker --status --json`. If there is no run, start with discovery.
2. Discovery: group questions into 4 rounds (identity and audience; features and roles; design; technology, scope and criteria). Do not ask what is already known; offer defaults. With `--full`, do a single round with the essentials.
3. Write the answers as `autofoker-project/v1` in a file and run `foker autofoker --plan --answers <file>`. In guided mode, show the plan and wait for confirmation. If it fails with `FKR-INP-001` "Existen con otro contenido" and lists only `foker/design-tokens.json` or `tokens.css` of a project just created from the template, repeat with `--force` (keeps a copy in `.foker/backups/`); if it lists other files, ask the human.
4. Commit the plan (`git add -A && git commit -m plan`) before the first `claim`, and each COMPLETED task before the next: validation compares against the task's initial commit.
5. Loop: `foker autofoker next --json` → for each item `foker autofoker claim <id> --host <host> --json` → delegate the brief to the `agent` subagent with model `decision.host_model` if present → `foker autofoker reconcile`.
6. With D02 ready: `foker autofoker approve-design --gate`. In guided mode the human approves with a TTY; with `--full` the gate is enough.
7. After development and at each milestone: `foker autofoker --audit`; `Fxx` tasks enter the loop.
8. If a model fails on a limit: `foker autofoker model-error <id> --reason <text>` and claim again.
9. Record the usage the host reports with `foker autofoker usage …`. Report progress in 3 lines: phase, done/total, blockers.
10. Finish when `--status` reports phase `done`. Stop before any critical action and ask the human.

## Existing projects, task lists and resume (ADR-054)
- Existing project: run `foker autofoker --analyze --json` before planning. It is read-only. Do not ask what it already answers.
- `/autofoker --tasks "<list>"`: run `foker autofoker --tasks "<list>" --host <host> --json`. Foker splits, deduplicates, orders and checks cycles. Use `--tasks-file tasks.yaml` for ids, deps, scope and acceptance. Then follow step 5.
- No answers and no tasks: `--plan` returns `needs_answers` with grouped `questions`. Ask only those, in one message. `REQUIREMENTS.md` is optional (`foker requirements init`).
- `/autofoker --resume`: run `foker autofoker --resume --host <host>`. Read only the handoff it prints and do its `Next action`. Add the `--session <id>` it gives to every later `foker autofoker` command; a refusal saying the session lost ownership means another session took over: stop writing. Exit 6 means a decision (for example `--takeover`): show `decisions_needed` to the person and wait.
- Never restart an item listed as in flight. Never re-run a done item; for stale evidence run `foker task verify <task_id>`.
- Before you stop for a usage limit or a break: `foker autofoker pause --note "<why>"`. Checkpoints are also automatic.
- Record a technical decision with `foker autofoker decide "<text>"`. Pause, unpause or cancel one item with `pause|unpause|cancel <id>`.
- `execution.mode: single` in `foker/config/models.yaml` means one agent with the session model and one task at a time.

## Validation
`foker autofoker --status` in phase done; every task has `evidence_hash`.

## Common mistakes
- Editing `.foker/autofoker/state.json` by hand.
- Treating a task as done because the subagent says so.
- Launching in parallel tasks that `next` did not return together.
