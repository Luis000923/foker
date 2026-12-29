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

## Consequences

Decisions 3 to 5 need a measured comparison before they are accepted. No saving is claimed here.
