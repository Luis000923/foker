# Plan a migration

## Request
Each layer is independent: language, front end, back end, database, style, authentication, package manager,
infrastructure, deployment and architecture. What the person does not name stays as it is.

- `npx foker migrate "PHP a Laravel conservando MySQL"`
- `npx foker migrate --frontend react --backend nestjs --db mysql`
- `npx foker migrate --from mysql --to postgresql --plan --dry-run`

An unknown or contradictory destination is an error. Ask the person; do not choose a similar one.

## Read the mapping
| Strategy | Meaning |
|---|---|
| `reusable` | Moves as it is |
| `adaptable` | Same idea, adapted to the destination |
| `reimplementation` | Written again from its behaviour |
| `human_decision` | Stop and ask: money, weak passwords, unreadable code |
| `no_equivalent` | The destination has nothing like it: propose options |
| `obsolete` | A person confirmed that nobody uses it |

A person settles a row in a terminal with `npx foker migrate --decide C05=adaptable --reason "<why>"`.

The inventory comes from rules that read files. Complete it by reading: business rules, scheduled jobs outside the
project, server configuration and what other systems call. Write what you find in the notes of `PLAN.md`.

`Route proven by a test of Foker: no` is normal. It means that only the verification of this project counts.

## Versions
Check the requirements of the destination in its official documentation, with the version that will be installed. If
the server of the person cannot run it, say so before starting.
