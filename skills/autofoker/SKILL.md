---
name: autofoker
description: "Takes an idea or an existing project to finished tasks with Autofoker. Use with /autofoker and its modes (--full, --plan, --tasks, --resume, --migrate, --legacy, --audit, --status)."
license: MIT
metadata:
  foker-skill-version: "1.6.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# autofoker

Take the work to COMPLETED tasks in the Foker ledger. Nothing is done without that evidence.

## Procedure
1. Run `npx foker autofoker --status --compact`, then read only the file your case needs:
   - No run and no code yet, or `--full`, `--plan`, `--design`: [references/new-project.md](references/new-project.md).
   - Existing project, `--tasks`, `--resume`, or an interrupted run: [references/existing-project.md](references/existing-project.md).

   - `--legacy "<request>"` (old code that keeps its technology): use the skill `legacy-maintenance`.
   - `--migrate "<request>"` (another language, framework, version or database): use the skill `technology-migration`. Never start one that nobody asked for.

   If you cannot open it, run `npx foker skill show autofoker references/<file>.md`.
   A person who does not know Foker: pass their sentence, `npx foker autofoker "<sentence>"`. It chooses the work and says what it understood.
   For a vague or non-technical request, run `npx foker prompt "<request>"` first: it returns tasks, skills, criteria and the questions that block. Ask the person only those, then add the tasks with `--tasks`.
2. Commit the plan before the first `claim`: validation compares against the task's initial commit. Review `git status` first; never commit secrets.
3. Loop until `next` returns no items. `--compact` gives one line with what you need; `ref` names the file with the rest.
   1. `npx foker autofoker next --compact`. Run in parallel only items that it returned together.
   2. `npx foker autofoker claim <id> --host <host> --compact`.
   3. With `run: self`, do it here. With `run: delegate`, launch its `agent` by reference: send only `id`, `task_id`, the `handoff` command (it prints the full brief) and any `notice`. If the agent has no shell, pass the brief.
   4. `npx foker autofoker finish <id> --message "<what changes>" --compact` submits, commits and reconciles. After a subagent that submitted its task, the same command commits and closes it.
4. Model: in Claude Code, pass `model.pass` as the call's `model` only when it has a value (the agent file already pins the rest). Another model than the assigned one is refused. In other hosts, use the expected model if the host can select it.
5. `mode` says how much process the unit deserves. Do not add agents, plans or reviews to a `direct` or `light` one.
6. Never let the author of a change be its only validation: the gates run always, and `advanced` work also gets `foker-qa`.
7. If a model fails on a limit or is unavailable: `npx foker autofoker model-error <model> --reason <text>` and claim again. The router only moves to an equal or stronger authorized model; if it blocks, ask the human.
8. For a conflict or a repeated failure, ask `foker-orchestrator` for a decision with the evidence. It advises; you run the commands.
9. Never delegate the design approval `D02`: run `npx foker autofoker approve-design --gate` yourself. In guided mode a person approves in a terminal; with `--full` the gate is enough. Visual work waits for it.
10. At each milestone run `npx foker autofoker --audit`; its `Fxx` tasks enter the loop. `--optimize` on an existing project saves a performance baseline and adds one task per area. In a planned run `O01` fails only on new errors and configured thresholds; the fixes it queues run first. Only a person cancels `O01`: never try.
11. Record the usage the host reports with `npx foker autofoker usage …`. Report progress in 3 lines: phase, done/total, blockers.

Stop and ask the human before spending, production, irreversible deletions, credentials or Foker approvals. `--full` does not change this. Never clear a pause that a person set.

## Validation
`npx foker autofoker --status` reports phase `done`, and every task has `evidence_hash`.

## Common mistakes
- Editing `.foker/autofoker/state.json` by hand.
- Treating a task as done because the subagent says so.
