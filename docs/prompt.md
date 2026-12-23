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
Answer with `--answer id=value`, repeatable. Questions with a safe default do not block.

## Skills

Included and project skills are scored from their name, description and category, with an es/en synonym table.
At most four per task. A project skill takes part through its `description`: no code change is needed.
`foker autofoker --tasks` uses the same selection; skills and acceptance criteria that you write in a task file win.

## Limits

- It matches words, not meaning. Read the brief before handing it over, and ignore a skill that does not apply.
- On the labelled corpus about one in two selected skills is not one a person would have chosen
  ([measurements](benchmarks/prompt-engine.md)).
- A brief is longer than the request. The expected saving is fewer correction rounds, which is not measured.
- Secret redaction recognises known formats only: keep secrets out of requests.
