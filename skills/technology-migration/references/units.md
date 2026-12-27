# The work of one unit

1. Before writing code, record the original: correct the generated scenarios against the code, add what is missing and
   run `npx foker migrate --baseline`. Details: [verification.md](verification.md).
2. Read the original code of what you replace. Keep rules, messages, addresses and formats, also the odd ones: report
   those. With a database, read [database.md](database.md) first.
3. Run `npx foker migrate --verify` when the unit is written. Correct the new code, never a scenario to make it pass.
4. Name in `foker/migrations/<id>/trace.yaml` the new files of each component. `trace_missing` of `--verify` says what
   is missing. Tests, manifests and the files of Foker need no line.
5. `npx foker autofoker finish <id> --message "<what changes>" --next --compact` submits, commits, closes the unit and
   gives the next one. If a check does not exist in this project, the task waits for a person: never cancel it for that,
   never edit `foker.config.yaml` and never report an absent check as passed.
