# New project: discovery, plan and design

1. Discovery: group questions into 4 rounds (identity and audience; features and roles; design; technology, scope and
   criteria). Do not ask what is already known; offer defaults. With `--full`, do a single round with the essentials.
2. Write the answers as `autofoker-project/v1` in a file and run `npx foker autofoker --plan --answers <file>`. It
   creates PROJECT.md, ARCHITECTURE.md, PLAN.md, BACKLOG.md and the prototype. In guided mode, show the plan and wait
   for confirmation.
3. If it fails with `FKR-INP-001` "Existen con otro contenido" and lists only `foker/design-tokens.json` or
   `tokens.css` of a project just created from the template, repeat with `--force` (it keeps a copy in
   `.foker/backups/`). If it lists other files, ask the human.
4. No answers and no tasks: `--plan` returns `needs_answers` with grouped `questions`. Ask only those, in one message.
   `REQUIREMENTS.md` is optional (`npx foker requirements init`).

Then go back to the loop in `SKILL.md`.

Reference images: run `npx foker vision scan`, then `npx foker vision show <image>` before you open one. After you look
at an image, store it with `npx foker vision note`; check captures with `npx foker vision compare`.
