# ADR-065 · Technology profile, adapters and levels of compatibility

- **Status**: Proposed.
- **Extends**: ADR-034 (technology-neutral skills), ADR-064. Their status does not change.

## Context

Foker assumed npm in several places that never said so: `foker init` took its checks from `package.json` only, wrote
"Strict TypeScript" in the rules of any project, and gave React, Next.js and TypeScript skills to a PHP site. Two parts
of the code recognised technologies, each with its own table, and neither could say what it did not know.

## Decision

1. **One profile.** `foker detect` describes the project: languages with their versions, frameworks, databases,
   servers, architecture, routes, entry points, commands, legacy signs, and what could not be determined. It is read
   only: no program of the project runs, no dependency is installed and no file is changed.
2. **Every fact has a status**, `detected` (a manifest or a file of its own says so) or `inferred` (deduced from the
   source), a confidence and its evidence. What is missing is listed as unknown instead of guessed.
3. **An adapter declares what Foker can really do with a language**: symbols, syntax, tests, lint, format, build and
   migration. Each capability says how it is done here, or why it cannot be. A language without an adapter is handled by
   the generic one: its files are read as text and its extension is reported as unknown.
4. **The level is computed, not written by hand.**

   | Level | Meaning |
   |---|---|
   | 0 | Unknown language: files, text search and Git only |
   | 1 | Recognised; no structural index |
   | 2 | Declarations and relations between files are indexed |
   | 3 | Indexed by grammar, and something can say that a change is wrong (syntax, tests, lint or build) |
   | 4 | Level 3, and at least one migration route that a test of this repository completes |

   Recognising an extension never gives more than level 1. A migration route counts only when a test proves it.
5. **The profile decides what a project receives.** `foker init` writes the checks of the commands it finds and the
   rules of the languages in use. An included skill can name its technologies in `metadata.foker-applies-to`; it is left
   out where none of them is used. With nothing detected, as in an empty folder, everything is offered as before.
6. **`builtin: syntax`** checks PHP, Python and Ruby with the interpreter of the machine, without running the file
   and without the configuration of the project. In a task it reads only the changed files. If the interpreter is not
   installed the check does not pass: it is reported as not run. JavaScript, TypeScript and Rust are parsed by the map.
7. **No secrets.** Sensitive files are listed by name and never opened. The profile stores paths, lines and names,
   not the text of the source. It is kept in `.foker/autofoker/technology.json`, only where Foker is already in use,
   and it is recomputed when a file or a manifest changes.

## Consequences

- When a project adopts React, the next `foker sync` adds its skills, and `foker sync --check` says so until then.
- A check whose program is not installed is not configured, and `foker init` names the program.
- Versions inferred from the source are ranges: old code may run on more versions than those it proves.
- `static-security` still covers JavaScript and TypeScript only.

## Alternatives rejected

- Asking a model: the answer would cost tokens, change between runs and have no evidence.
- Running the tools of the project (`composer show`, `php artisan about`): it executes code nobody has trusted yet.
- A plugin system for adapters: no third party needs one, and a table with tests is enough.
