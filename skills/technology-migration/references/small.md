# A small migration, done by one agent

One unit holds the whole migration. `npx foker autofoker claim` gives this list as `how`, with the names of the
migration in place: with it at hand, do not read this file.

1. Read foker/migrations/<migration>/PLAN.md and the original code. The original is the specification: keep its rules,
   messages, addresses and formats, and never change it. With a database, read this first and never change its tables:
   `npx foker skill show technology-migration references/database.md`.
2. Correct foker/migrations/<migration>/scenarios.yaml against that code: the normal case, invalid input, an empty
   result, something missing, no permission. If it writes data, also several requests at once: the file has the
   example. Synthetic data only.
3. Start the original on this computer and run
   `npx foker migrate --baseline --source-url http://127.0.0.1:PORT --compact` before writing code. Never connect to
   production or use real credentials.
4. Write the new application here with its tests. Data in a file: test also an empty file. Data that
   requests at once lose is corrected here even if the original loses it too. Start it with the same data and run
   `npx foker migrate --verify --target-url http://127.0.0.1:PORT --compact`.
5. Correct the code and never a scenario to make it pass. `problems` has the first difference of each kind; for one
   more, search its scenario in the file of `ref`. If the answer has trace_missing, name the new files in
   foker/migrations/<migration>/trace.yaml.
6. Close it with `npx foker autofoker finish <unit> --message "<what changes>" --next --compact`. It submits, commits
   and gives the final state: no other command is needed. If it says not_committed, solve that and repeat it.
7. If a check does not exist, the task waits for a person: never report it as passed, cancel the task for it or edit
   `foker.config.yaml`.
8. Say that it is complete only with `complete: true`. Deploying, changing a domain and touching real data belong to a
   person.
