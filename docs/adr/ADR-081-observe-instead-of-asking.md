# ADR-081: Observe the work instead of asking the model to administer it

- Status: proposed. Only decisions 1 and 2 are implemented.
- Date: 2026-12-28

## Context

A task was refused for files that were already changed, without a commit, when it began, although nobody touched them
afterwards. The refusal was deliberate (FTIE-4 adopts earlier changes, because a commit of the whole tree takes them), but
most tasks do not commit the whole tree. The model then sent the same work again, was refused again until the attempts ran
out, and the hook at the end of the session asked it to send it once more.

This is one case of something wider: the model spends calls on administering its tasks. Private trials point in the same
direction, but they are too few to state a general effect, so this document gives no figure and claims no saving.

## Decisions

1. **What the task did not do is not its fault.** A path that was already changed at `begin` and is still the same does
   not refuse the task. The sealed baseline keeps its exact mode and content, and what the index and `HEAD` hold for it. What cannot be proven to be the same (a
   submodule, a task that an earlier version began) keeps the strict answer. The path is named, stays under the policy and
   secret checks, and is not listed as work of the task. The strict mode with a mandatory commit does not change, because
   its commit takes the whole tree.
2. **The same refusal is not evaluated twice.** No attempt is spent, and the end of the session does not ask for it. Tasks
   with a mandatory commit and units of Autofoker keep their attempts, because running out of them is what calls a person.
3. **The hooks of the host write the record (not implemented in the product).** The baseline, the files of each tool
   call, the changes of others, the checks for an exact content and the recovery after a cut come from the start of the
   session, before and after a tool, and the end of the turn. The model gets text only when it has something to do.
4. **Explicit tasks stay for what needs them:** migrations, several units, mandatory commits, signed approvals. The task
   tools and skills are not offered by default in a project that uses none of this.
5. **Hypothesis, not a decision: two levels instead of five modes for a person,** observed work and planned work. No mode
   is removed; it needs its own evidence.

## Limits

- The record of a refusal is a file under `.foker/`. A process that can write there can make one submission wait until any
  file changes; it cannot make one pass.
- What a build writes (`dist`, `.next`, `.turbo`, `coverage`) is left out in a file that was clean at `begin`, also when it
  is staged or committed, as before this decision. Files that were already changed are compared exactly.
- Work without a commit that is gone is said, and a deleted file that no commit has waits for a person. The gate cannot
  tell who removed it, and it cannot bring it back.
- A change made by somebody else while a tool of the agent runs cannot be told apart from the change of that tool.
  The record says which call it was seen in, not who wrote it.
- Hooks are local and can be turned off by the person or missing in a host. Without them, the present commands remain.
- A hook is not a security boundary. The checks before a commit and in continuous integration stay.

## Alternatives

- Point corrections only (decisions 1 and 2): lower risk, and the model still administers each task.
- A minimal core that is written again: the same effect for the model, with the cost of a migration and of proving again
  the guarantees of the present core.

## Experimental observer

`experimental: { observer: true }` in `foker.config.yaml`, then `foker sync`. Off by default; without it nothing changes.
Claude Code only. The external launcher (ADR-066) is not supported yet and keeps the present behaviour.

- **Journal** (`packages/engine/src/observe/journal.ts`): each hook appends one line to the journal of its session, with
  what the disk shows at that moment (`git status` and the size, time and mode of the files). It loads Node built-ins
  only, takes no lock and has no state that a killed process can leave half written.
- **Meaning** (`fold.ts`): a pure function of the journal. A file is of the `agent` only when a tool that names it wrote it
  and both ends of the call were seen. A change during a command, or with an event missing, is `uncertain`. A change with
  no tool running is `outside`. What another session names is `other_session`. A missing event is an incident, and it is
  written in the closing.
- **Work** (`work.ts`): before the first tool that can write, a task is opened; when the turn ends it is submitted. It is
  the same task, with the same gates, trust and evidence. `verified` is only said with a completed task and its evidence.
  When a person has to decide, the person is told and the observer does not touch that task again; every later closing
  names it. A task that ended by hand is compared with the disk: if something changed since then, it is not `verified`.
- **Host** (`packages/cli/src/observe/claude-code.ts`): the only part that knows Claude Code. It never answers about a
  permission. The policy hooks stay as they are.
- `formal/core/Observer.tla` checks isolation, idempotence, lost and repeated events, killed hooks and sessions, that no
  permission is added and that nothing is said to be verified without evidence.

Limits: what a person writes in the file of an edit while that same call is running, for example while its permission is
pending, is taken as part of the edit; so is a change that `assume-unchanged` hides from Git; a subagent has the session of its parent, so their files are not told apart; a process that a command leaves running
makes later changes uncertain; files that Git ignores are not seen; two sessions in one folder check the same tree, so the
work of one can make the checks of the other fail. A turn that ends asks for the checks of the project, as a submission does.

## Consequences

Decisions 3 to 5 need a measured comparison before they are accepted. No saving is claimed here.
