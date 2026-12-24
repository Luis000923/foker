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

Each included skill gets points from three sources: words of its domain in the request (es and en, plurals,
word stems and one typo in long words), what the task is about (a report, slowness, a phone layout, a payment…)
and the kind of task. Then relations apply: a narrower skill replaces the general one, documenting, testing or
reviewing outweighs the subject being documented or tested, and some skills bring a companion when something is
built. Weak evidence is dropped when another skill is clearly named. At most four, best first, each with its
reason. Trivial edits, translations and questions about how something works get none.

The vocabulary and the relations are data in `packages/autofoker/src/prompt/lexicon.ts`. A project skill takes
part through its `name` and `description`, goes first and needs no code change. `foker autofoker --tasks` uses
the same selection; skills and acceptance criteria that you write in a task file win.

## New products

"An app for my bakery" is not a task. The brief asks up to three plain questions, each with a safe default, and
points to `foker autofoker --plan`; `--tasks` creates nothing for it.

## Limits

- It is a deterministic first pass over words and patterns; the host model decides. A task with
  `skills_confident: false` or `kind_confident: false` tells the host to check.
- On wording it was not tuned on, about half of the expected skills are found (recall 0.48, precision 0.84 on
  the author's unseen groups). The last independent check of whole products found 1 of 3.
- Figures measured on the author's own corpus are optimistic ([measurements](benchmarks/prompt-engine.md)).
- Two things joined by "and" without a second verb ("a calendar page and a settings page") stay one task.
- A brief is longer than the request. The expected saving is fewer correction rounds, which is not measured.
- Secret redaction recognises known formats only: keep secrets out of requests.

## Archivos de entrada

`--file` busca la ruta desde el directorio donde estás. Foker rechaza con `FKR-POL-001`, sin abrirlo, un archivo
que coincida con `policy.secret_globs` (`.env`, `secrets/`…), también a través de un enlace. Lo mismo vale para
`autofoker --tasks-file` y `--answers`, `spec --answers`, `budget import`, `git-sanitizer test --path` y
`--bundle @archivo`.
