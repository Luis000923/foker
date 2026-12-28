# ADR-080 · Fewer turns, and a delivery that starts

- **Status**: Proposed.
- **Extends**: ADR-056 (trust), ADR-073 (proportionate execution) and the migration ADRs. Their status does not change.

## Context

A paid run of beta.9 moved a small Node service to FastAPI twice: once with Claude Code alone and once with Foker. Both
passed every held-out check. Foker needed 19 calls to the model and 8 were enough without it, and it cost 1.6 times
more. The trace of the run says why:

- AUTO chose `light` and still made two units, so the agent claimed, submitted and committed twice.
- With two units the brief did not bring the procedure: the agent read the skill and two of its references, one by one.
- `shows` looked for a piece of JSON as text in an answer whose keys Foker had sorted. A right answer was `VIOLATED` for
  both applications, and the agent spent four calls reading the code of Foker to find out.
- Comparing, submitting and closing were separate commands although nothing had to be decided between them.
- The product worked, and `npm start` still named the file that the migration had removed. Nothing looked at it.

## Decision

1. **JSON is compared as data.** `shows` takes a text, `{ text }` for exact text, or `{ path, equals | contains | exists,
   unordered }`. The order of keys means nothing; the order of an array, `null`, a missing field and a type do. A check
   that fails gives `path`, `expected`, `actual` and `reason`, with private fields hidden. A burst that an earlier
   version recorded with a false `shows` is not used as evidence: the baseline has to be repeated.
2. **One unit when a cut protects nothing.** `light` keeps data and access apart, because they can be reviewed and
   restored alone. Without them there is one unit. The plan says why in `execution.units`.
3. **The brief is the procedure.** It brings the steps, the small documents that they edit and how to read the code:
   `direct` for a few small files, `context` when there is more. `skill show` answers with that pointer while the unit
   is open, and with `--full` shows the skill. This comes from the ledger and the version of the skill: Foker does not
   guess what is still in the context of an agent, so a compaction loses nothing.
4. **`autofoker finish` goes on until something needs a decision.** With `--source-url` and `--target-url` it records the
   original, compares, submits, commits and tries the delivery. It uses the same functions, locks, gates and trust as the
   separate commands, which stay.
5. **A delivery has to start.** With the last unit, a documented command that this work broke is refused before the
   submission. `delivery` in the configuration says how to install and start the product. Foker clones the commit to an
   empty folder and does it. These are commands of a person: they enter the command hash and binding, and without
   `foker trust` nothing runs and the state is `NOT_RUN`, never a pass. A migration whose commit was tried and does not
   start is not `complete`. What passed is not repeated for the same commit and commands.

## Consequences

- `foker context` is not required. For the seven files of that run a direct read costs less than a pack.
- `delivery` is optional, so that projects that work today do not change. Without it `finish` says that nobody tried it.
- `finish` tries the delivery with the last unit. When the units that were left are cancelled instead, nothing tries it:
  run `foker validate --delivery`.
- Foker stops the command that it started. It cannot stop a process that left it: the delivery fails and names the port.
- Installing runs the scripts of the dependencies unless the project turns them off, as in any installation.
- `MigrationFinish` has two properties more: `FailedIsNotComplete` and `OldTrialIsIgnored`.
- The saving in calls was measured by replaying the commands without a model. Its price needs a paid run, and none was
  made.
