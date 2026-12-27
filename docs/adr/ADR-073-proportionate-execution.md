# ADR-073 · Proportionate execution

- **Status**: Proposed.
- **Extends**: ADR-043 (Autofoker), ADR-057 (models of each agent), ADR-067 and ADR-072 (migrations). Their status does
  not change.

## Context

Three recorded runs migrated the same small application (about 1,040 tokens of source) with the same result:

| Run | Cost | Model calls | Tokens |
| --- | --- | --- | --- |
| Client alone | 0.783 USD | 9 | 359,970 |
| Foker, one agent | 1.423 USD | 18 | 1,109,213 |
| Foker, several agents | 2.189 USD | 59 | 2,771,569 |

It is one run of each, so the size of the difference is not proven. Its causes can be read in the records: seven units
with a claim, a brief, a submission, a commit and a check each; records written by hand; JSON made for programs; prompts
that repeated what the ledger already had; a deliberate fault that became six tasks; a cache of a test runner that made a
proof old. The router also chose the most expensive model for every unit, because it counted the globs of the default
scope as a wide task, and the agent ignored that choice without anybody noticing.

## Decision

1. **One engine, four modes.** `packages/autofoker/src/execution-policy.ts` has `direct`, `light`, `standard` and
   `advanced`, and `auto` chooses. A mode decides where the work is cut, who does it and who reviews it. Scopes,
   protected paths, trust, gates, ledger and evidence are the same in all of them.

   | Mode | Cut | Delegates | Review |
   | --- | --- | --- | --- |
   | `direct` | nowhere | never | deterministic checks |
   | `light` | before what is risky | never | deterministic checks |
   | `standard` | by size | when it is cheaper | deterministic checks |
   | `advanced` | at each layer and kind of work | always | independent agent |

2. **`auto` starts from size and only goes up**, for risk, for what nobody decided, for several layers and for each
   failure. A person can name a mode with `--mode` or with `execution.policy` in `foker/config/models.yaml`.
3. **Delegating has to pay for itself.** A subagent starts with some 12,000 tokens and returns a report. In `standard`
   it is used when the prices of the catalogue say that a cheaper model wins that back. Without prices there is no
   evidence of a saving, and the work stays where its context is.
4. **A default scope says where, not how much.** The router no longer counts it.
5. **The model of a delegation is checked.** A hook refuses a call that asks for another family than the claim. What the
   host does not tell is `UNKNOWN`. It is a check of cost, so a doubt lets the call through.
6. **One command closes a unit.** `foker autofoker finish` submits, commits what was validated, reconciles and can take
   the next unit. It adds no permission: nothing is committed unless the ledger says `COMPLETED` and
   the files are the ones that the gates accepted; sensitive files are left to a person, and with Git hooks that Foker did
   not write it does not commit.
7. **`--compact` is an output for agents**: one line, without empty fields, with errors, warnings, blocks and reasons
   whole. The complete answer stays in `.foker/out/` and `ref` names it. The output for people does not change.
8. **A rehearsal is not a result.** `migrate --verify --rehearsal` compares and saves nothing. A correction is added only
   when the unit that has to make it work is closed, and one that nobody took closes when its component is proven.
9. **Complete is a conjunction.** `completion` tells apart what is implemented, proven, closed, blocked and waiting for a
   person. The end of a session reminds once of the tasks that an agent can still close.
10. **Known caches do not make a proof old**, only when Git ignores them. Any other ignored file still does.
11. **Cost is read from what the client already keeps.** `foker autofoker --cost --transcript` returns numbers, sends
    nothing and stores nothing.

## Evaluation of the limits

One agent ended between 54,000 and 102,000 tokens of context for some 1,050 tokens of source, that is 35 to 75 for each
token of source over the start. `direct` ends at 1,500, where the worst case is near 130,000 tokens of context. `light`
ends at 4,000, where the best case is near 160,000. The plans of four applications:

| Application | Source | Components | Units before | Mode | Units now | With both limits halved | With both limits doubled |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `node-polls` | 1,105 | 2 | 6 | `direct` | 1 | `light` | `direct` |
| `turnos-php` | 1,043 | 6 | 7 | `direct` | 1 | `light` | `direct` |
| `pedidos-node` | 2,270 | 9 | 7 | `light` | 2 | `standard` | `direct` |
| `taller-python` | 7,931 | 38 | 10 | `standard` | 5 | `standard` | `light` |

These limits come from four small applications and three recorded runs. They are a starting point, not a calibration: a
paid run with this version has not been done.

## Consequences

- A small migration is one unit, so a failure repeats it whole. `auto` goes up a mode after each failure.
- Less review by agents in the small modes. The comparison with the original and the gates are the same.
- Plans made before keep their units and work as they did.
- The saving in money is an estimate until a comparable benchmark is run.

## Alternatives rejected

- Five engines: five places where a security control can be missing.
- Ignoring every file that Git ignores: some of them change what the application does.
- Forcing three models in each task: it pays three starts.
- Making `--json` shorter: programs depend on it.
