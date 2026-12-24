# Prompt engine (`foker prompt`)

Turns a plain request, in Spanish or English, into a compact brief that the host agent executes. It runs on your
machine, is deterministic and calls no model (ADR-016, [ADR-058](adr/ADR-058-prompt-engine.md)).

```sh
foker prompt "Add a login page and write tests for it"
foker prompt --file request.txt --json
echo "Añade pagos a la tienda" | foker prompt -
foker prompt "add payments" --answer payment="Stripe, one-off" --tasks
```

Without `--tasks` the command writes nothing.

## What the brief contains (`foker.prompt/1`)

| Field | Content |
|---|---|
| `original` | Your request as written, with secrets redacted and control characters removed |
| `language` | Detected language of the request (`es`/`en`) |
| `tasks[]` | Kind, agent, priority, dependencies, skills with their reason, existing paths to look at, criteria |
| `criteria[]` | `requested` (your words), `project` (configured validation checks or test scripts), `quality` |
| `quality[]` | Security, accessibility, design, performance, scalability and quality constraints that apply, with why |
| `assumptions[]` | Reversible defaults taken from the project |
| `questions[]` | At most three, only when indispensable |
| `ready` | `false` when a question has no safe default |
| `tokens` | Estimated tokens of the request and of the brief |

The brief and its messages follow `foker language` (Spanish by default). The command never runs project code; it
only lists the checks your configuration already declares.

## Questions

Foker asks when the request names no action or object, when it deletes something without saying what, or when it
creates payments, sign-in or a data migration and neither the request nor the project requirements decide how.

A destructive request is decided by the direct object of its verb:

- clearly stored data, an environment, a server, a backup or git history: it asks and is not ready, unless the
  request says which items and how they can be recovered;
- clearly interface, code, style, text or support for something: nothing;
- anything else: it does not stop, and the brief says "If this deletes stored data, confirm what and the recovery
  with the person first."

Recognition is by wording, so it can miss a case: it is not a safety control. An answer to that question must name
something; "yes", "all", "I don't know" or a refusal keeps it open. Answer with `--answer id=value`, repeatable
(16 KiB each, like the request). Questions with a safe default do not block.

Code blocks, indented code and stack traces never become tasks; they stay in the request shown in the brief.

## Skills

A small classifier chooses the included skills ([ADR-063](adr/ADR-063-trained-skill-classifier.md)). It is a table
of weights for words, word pairs and pieces of words, learnt from 3,091 labelled requests in Spanish and English. It
runs on your computer, in about a millisecond, without a model call, a download or a dependency. Each choice shows the
words that weighed most. A choice that is less certain is marked weak, and nothing is chosen when nothing is likely
enough. At most four, best first.

One rule does not depend on the weights: code about payments, refunds or billing also gets `secure-coding`
(for refunds and billing, not in refactors, schemas, tests or documents). To train again:
`pnpm build && node scripts/train-prompt-skills.ts`, with the requests in `bench/prompt/train/`. A project skill takes
part through its `name` and `description`, goes first and needs no code change. `foker autofoker --tasks` uses
the same selection; skills and acceptance criteria that you write in a task file win.

## New products

"An app for my bakery" is not a task. The brief asks up to three plain questions, each with a safe default, and
points to `foker autofoker --plan`; `--tasks` creates nothing for it.

## Limits

- It is a deterministic first pass over words and patterns; the host model decides. A task with
  `skills_confident: false` or `kind_confident: false` tells the host to check.
- On 160 requests by authors whose requests it was not trained on, 0.83 of the skills it chose were right and it found
  0.88 of the expected ones (F1 0.85). Those authors are AI agents that followed one labelling guide, not real users.
- Its weakest cases are factual questions about the project, which sometimes get a skill, and very short reports.
- Figures measured on the author's own corpus are optimistic ([measurements](benchmarks/prompt-engine.md)).
- Two things joined by "and" without a second verb ("a calendar page and a settings page") stay one task.
- A brief is longer than the request. The expected saving is fewer correction rounds, which is not measured.
- Secret redaction recognises known formats only: keep secrets out of requests.

## Archivos de entrada

`--file` busca la ruta desde el directorio donde estás. Foker rechaza con `FKR-POL-001`, sin abrirlo, un archivo
que coincida con `policy.secret_globs` (`.env`, `secrets/`…), también a través de un enlace. Lo mismo vale para
`autofoker --tasks-file` y `--answers`, `spec --answers`, `budget import`, `git-sanitizer test --path` y
`--bundle @archivo`.
