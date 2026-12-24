---
name: legacy-maintenance
description: Changes old, untested or undocumented code without altering what works. Use for projects that stay on their technology.
license: MIT
metadata:
  foker-skill-version: "1.0.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "development"
---

# legacy-maintenance

The project stays on its language, framework and versions. A migration is another request: never start one here.

## Procedure
1. Run `npx foker autofoker --legacy "<request>" --json`. It reads the project without running it: files that include
   each other, shared files, old functions, and whether there are tests.
2. Read the entry point of the request and follow its includes. Write down what the code does, including what looks
   wrong: another part can depend on it.
3. Record the behaviour before the change. Without tests, follow
   [references/characterization.md](references/characterization.md).
4. Change the smallest part that answers the request, in the style of the file. A shared file is changed only when
   the request needs it, and every page that uses it is checked again.
5. Use only what the installed version supports. Do not update dependencies, reformat files or change encodings and
   line endings without a request.
6. Report the old functions, unsafe queries and risks that you saw and did not touch.

If you cannot open a reference, run `npx foker skill show legacy-maintenance references/<file>.md`.

## Validation
The recorded behaviour is the same before and after, except for the requested change, which has its own check.

## Common mistakes
- Fixing behaviour that nobody reported while doing something else.
- Running an old version of a language or a database on the computer itself: use a container with synthetic data.
- Copying real data or credentials into a test.
