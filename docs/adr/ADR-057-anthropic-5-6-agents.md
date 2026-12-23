# ADR-057 · Agents for the Claude 5.6 generation

- Status: Proposed. Implemented in `main`, included in 0.1.6; acceptance pending
- Date: 2026-12-22
- Related: ADR-043 (Model Router), ADR-044 (Developer Commands), ADR-053 (installer), ADR-054 (continuity),
  ADR-055 (Token Budget)

## Context

Opus 5.6, Sonnet 5.6 and Haiku 5.5 need more than new ids. The audit of the distributed agents found:

1. The `autofoker` skill told the main session to pass `decision.host_model` to the subagent call. In Claude Code
   the `model` parameter of the Agent tool accepts only a family alias, so a full id could not be applied.
2. An alias in an agent file runs on the parent's version when both belong to the same family.
3. Tests, fixes, components and technical documentation were routed to the `economy` tier.
4. `foker-implementer` and `foker-reviewer` had no tier, so no catalogue could pin them.
5. `foker-orchestrator`, `foker-explorer` and `foker-analyst` were told to run commands without a shell tool.
6. Generated agents declared no `effort`, so a session at a high level could change what every subagent costs.
7. The main session copied the product sections of each brief into the subagent call as its own output.

## Decision

### Models

| Family | Tier | Work |
|---|---|---|
| `claude-haiku-5-5` | economy | `foker-reader`, `foker-explorer`, `foker-analyst`: read-only |
| `claude-sonnet-5-6` | standard | every role that writes, plus `foker-reviewer` |
| `claude-opus-5-6` | frontier (also serves advanced) | `foker-orchestrator`, `foker-architect`, `foker-security` |

- The ids, prices and limits live in one file, `packages/integrations/src/adapters/claude-models.ts`. A test fails
  if another source file contains a Claude model id. Router, planner and the other adapters stay neutral.
- The preset reaches a project through `foker models use anthropic`, or one question in `foker init`. Only a person
  at a terminal can authorize it. An agent session, CI or a non-interactive run writes nothing and exits with 6.
- An existing catalogue is the person's. The command refuses to change its Anthropic models without `--force`, which
  keeps a backup, comments, budget, other providers and valid preferences, and lists what it removes.
- `effort: medium` is written explicitly. It is the documented starting point for the three models.

### Routing

Writing code or tests is never `economy`. A refactor starts at `standard` and reaches `advanced` with a wide scope.
Risk, role floors, escalation and budget keep their rules. A model that fails moves only to an equal or stronger
authorized model, and the decision says so. Without one, the router blocks with `no-eligible`.

### Delegation

- `delegation` in the brief says how to launch the agent in Claude Code: `frontmatter` (omit the parameter),
  `parameter` (pass the alias; `exact: false` warns that the alias may run another version), `inherit`, or `declared`
  (only the agent file names a model). It compares the routed model with the one the generated file really declares,
  so a stale `foker sync` is noticed. A model that cannot be selected blocks with `no-eligible` before a task exists.
- `foker dev` binds each collaborator the same way.
- No generated agent has the `Agent` tool: delegation has one level and cannot loop. Retries stay bounded by
  `escalation.max_escalations` and the recovery gate of ADR-055.
- `foker-orchestrator` advises; the main session runs the commands. It gains no shell, so read-only stays enforced.
- `claim --ref` returns a `handoff` command instead of the product sections. The subagent runs it. A claimed
  item keeps the model of its claim, and `brief` repeats the trust and dependency notices.

### Skills

- All 37 skills were read in full and changed. None said when to use it, which is what a host reads to choose one, so
  every description now says what and when.
- Sections that repeated the description (goal, inputs, outputs) are gone. The space goes to checks a model does not
  do by itself: see the test fail, confirm a finding, say what was not reviewed, stop after two failed attempts.
- `autofoker` keeps the loop in `SKILL.md` and moves the start of a new project and the resume of an existing one to
  `references/`. `foker skill show autofoker references/<file>` serves hosts that cannot open the file.
- Names, commands, contracts, tools and permissions of the skills are unchanged.
- A copy in `foker/skills/` hides the included skill, so an existing project never received improvements. The
  installer, `foker init`, `foker skill install` and `foker skill update` now replace a copy whose digest matches a
  released version, with a backup. An edited copy is never touched. `foker sync` only warns.

## Sources and origin of each capability

Official pages read on 2026-12-22 with Claude Code 2.1.356 installed.

| Fact used | Kind | Source |
|---|---|---|
| Agent fields, model order, alias rule, nesting | Claude Code | code.claude.com/docs/en/sub-agents |
| Aliases, effort precedence, model restrictions | Claude Code | code.claude.com/docs/en/model-config |
| `MultiEdit` is a legacy name | Claude Code | code.claude.com/docs/en/permissions |
| Skill fields; fields accepted outside Claude Code | Claude Code | code.claude.com/docs/en/skills |
| Conciseness, what and when, progressive disclosure | API | platform.claude.com Agent Skills best practices |
| Ids, prices, context, effort defaults | API | platform.claude.com model and effort pages |
| Prompt guidance per model | API | platform.claude.com prompting guides |
| Tiers, router, budget, ledger, `delegation`, `--ref` | Foker | this repository |
| Which role uses which family | Recommendation | this ADR |

`cache_control`, structured outputs, compaction and server-side fallbacks belong to the API. Foker calls no model
and does not control them (ADR-016).

## Alternatives rejected

- **Aliases in the catalogue**: shorter, but the version depends on the parent session and on the platform.
- **Authorize the preset by default**: it would change the cost of existing sessions without a decision.
- **Give the orchestrator Bash and Agent**: it would work as `claude --agent`, but it removes the enforced limits.
- **`context: fork` or `model` in the skills**: the same files are exported to hosts that reject those fields, and
  the procedures need the conversation of the session that runs them.
- **`maxTurns`**: no measured value exists; a guess would cut valid work.

## Consequences

- Projects with a catalogue spend more on tests, fixes, components and documentation than before, by design. This
  applies to every provider: tiers are neutral. In Codex and OpenCode, `foker-implementer` and `foker-reviewer` also
  get the model of the `standard` tier instead of the session model. `agents.<role>` in the catalogue overrides it.
- After each release tag, a maintainer runs `scripts/generate-skill-history.mjs`; without it, copies made by that
  release would look edited and would not be refreshed.
- The generated agents are slightly longer (see the [benchmark](../benchmarks/anthropic-5-6-agents.md)).
- `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` and `CLAUDE_CODE_EFFORT_LEVEL` still win; `foker models` warns about them.
- Claude Code can still replace a model that an organization blocks. Foker cannot see it from outside the host.
- `actionOrigin` is the local L0 limit of ADR-048: a process that hides its markers can imitate a terminal.
- Behaviour with real models is not verified: it needs a paid run.
