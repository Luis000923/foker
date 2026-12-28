# A small migration, done by one agent

One unit holds the whole migration. `npx foker autofoker claim` gives this list as `how`, with the names of the
migration in place: with it at hand, do not read this file.

1. Read the original code as `read` says. `documents` already has the files of foker/migrations/<migration>/ that you
   edit; foker/migrations/<migration>/PLAN.md is there only for a doubt. The original is the specification: keep its
   rules, messages, addresses and formats, and never change it. With a database, read this first and never change its
   tables: `npx foker skill show technology-migration references/database.md`.
2. Correct foker/migrations/<migration>/scenarios.yaml against that code: the normal case, invalid input, an empty
   result, something missing, no permission. If it writes data, also several requests at once: the file has the
   example. `shows` reads JSON as data: `{ path: order.total, equals: 25 }`, or a piece of it in any order of keys.
   Synthetic data only: never connect to production or use real credentials.
3. Write the new application here with its tests. Data in a file: test also an empty file. Data that requests at once
   lose is corrected here even if the original loses it too. Correct the commands that this leaves broken, as
   `scripts.start` of package.json: only its dependencies need an approval.
4. Name the new files in foker/migrations/<migration>/trace.yaml, and write what a person has to know in
   foker/migrations/<migration>/HANDOVER.md: how to install, start and go back, and the differences.
5. Start both applications with fresh data and close with one command. It records the original, compares, submits,
   commits and tries the delivery, and stops at the first thing that needs you:
   `npx foker autofoker finish <unit> --source-url http://127.0.0.1:PORT --target-url http://127.0.0.1:PORT --message "<what changes>" --next --compact`.
6. If it stops, correct the code and never a scenario to make it pass. `problems` and `checks` say the place, the
   expected value and the one that came: never look for it in the code of Foker. If it says not_committed, solve that.
   Then repeat the command, with fresh data.
7. If a check does not exist, the task waits for a person: never report it as passed, cancel the task for it or edit
   `foker.config.yaml`.
8. Say that it is complete only with `complete: true`, and that it installs and starts from nothing only with
   `delivery.state: VERIFIED`; with NOT_RUN, say that nobody tried it. Deploying, changing a domain and touching real
   data belong to a person.
