# Continue or go back

## Continue
`npx foker migrate --resume` works from the original or from the workspace. It shows the stage, the increments and the
next command. A `--start` that was interrupted finishes with `--start`. Do not repeat a finished increment.

- `The original changed since the plan`: compare those files and bring the change to the new code, or plan again.
- `The workspace is missing`: `--start` creates it again; the code that was only there is lost. Commit each increment.
- The verification is old: run it again before saying anything about the result.

## Go back
Three different things:
- **Files.** The original never changed. `npx foker migrate --rollback` closes the migration and keeps the workspace;
  it prints how to delete it. A person decides that.
- **Code.** `npx foker migrate --checkpoint "<note>"` before a risky step; `npx foker migrate --restore CP-002` to go back.
  It saves what there is first and checks every file. Files listed as conflicts were changed by somebody else: ask.
  Repeat a restore that was cut. Its lost work returns as tasks.
- **Data.** Foker does not restore databases. It takes a backup that was tested before the change.

Do not promise to undo something that nobody tried to undo.
