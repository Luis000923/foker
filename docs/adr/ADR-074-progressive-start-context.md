# ADR-074 · A small start, and the rest when it is needed

- **Status**: Proposed.
- **Extends**: ADR-057 (models of each agent), ADR-067 and ADR-072 (migrations) and ADR-073 (proportionate execution).
  Their status does not change.

## Context

What a session starts with is read again in each of its calls. `scripts/measure-start.mjs` runs the real Claude Code in a
sandbox against a stub, with no network and no model, and keeps the exact request. In an empty project, Foker added
13,221 characters: 6,138 for the list of agents, 4,669 for the list of skills, 301 for the names of its tools and 2,113
for instructions. A host that does not defer tools also receives 9,633 characters of schemas.

In a recorded run with several agents, the main session cost 0.992 USD of 2.189. Its own transcript says where: 0.168 in
writing the hand-overs, 0.159 in reading the output of Foker, 0.165 in the start context read 18 times, and 0.016 in code
of the product.

## Decision

1. **The start holds what is needed to begin**: who Foker is, the rules that protect the project, and how to find the
   rest. A procedure lives in its skill and a detail in its reference.
2. **Only mechanisms that the host documents.** In Claude Code, `skillOverrides` with `name-only` lists a skill by its
   name and it can still be called; `mcp__foker__*` names the tools of an agent. Codex already leaves out descriptions
   when the list is long. OpenCode can only hide a skill by denying it, so nothing changes there.
3. **The short form never widens a permission.** Only roles that already have a shell use `mcp__foker__*`, because the
   commands gave them the same tools behind the same gates. A role that cannot write keeps its exact list.
4. **A default gives way to the person.** A setting can be `soft`: if the person wrote another value, it is not a
   conflict and Foker stops owning it. Deleting the key is not another value: `foker sync` writes it again. To see the
   description of a skill, set it to `on`. Settings that protect something are never soft.
5. **The published input of a tool keeps its shape and leaves out lengths and patterns.** The server validates against
   the whole schema, as before.
6. **`--compact` never prints more than the text for people.** A command whose text says everything can declare it, and
   the shorter of the two is printed. Errors and warnings go in both. So the answer can be text and not JSON for
   `doctor`, `context` and `prompt`.
7. **A migration of one unit that does not move data has its whole procedure in its brief** (`how`), and `--verify` says what the trace lacks. Five
   commands take the place of seven. Units that go to another agent keep the skill, because they need its references.
8. **Proven work survives an interruption.** When a comparison fails but more components are proven than in any saved
   state, Foker saves a `progress` checkpoint. It saves nothing if the files changed since they were compared. `--status`
   says which components are proven, which fail and which are left, and calls them proven only while the files are the
   same. The brief of a started unit names the files that already changed and the gates that stopped it.
9. **The mode can go up with what is seen.** `auto` also looks at the lines that a started unit has added since its claim, and work
   that only changes words is `direct` in a file of any size, unless it touches a risk.
10. **A cheaper model for the main session is a suggestion.** The plan names it with the share of the list price. Foker
    never changes the model of a session, and says nothing if the project prefers quality.
11. **The cost report adds groups and an experimental limit** for the share of administrative work. The limit informs. It
    stops nothing, and tokens and money are shown apart.

## Evidence

| Characters added at the start | Before | Now |
| --- | --- | --- |
| Client that defers tools | 13,221 | 5,914 (−55 %) |
| Client that does not | 22,489 | 14,166 (−37 %) |

What was left out can be asked for: a search in the list of skills returns between 500 and 1,100 characters, the whole
list 5,000, and a skill between 900 and 3,200. A session that reads the whole list and one skill has spent again most of
the saving, once.

`packages/autofoker/test/auto-corpus.json` holds 32 pieces of work of 16 kinds. The rules before chose an accepted mode in
15 of 18 cases of design and 12 of 14 reserved ones; now 18 and 13. The same author wrote both sets, so the reserved one
is not blind. The case that fails gets more process than it needs.

These are measures of text and of a simulated agent. **No model has run with this version, so neither the tokens of a
whole session nor the money have been shown to go down.**

## Consequences

- An agent sees the name of a skill and not when to use it. The three that lead to the others keep their description.
- The skill `code-review` of Foker hides the one that Claude Code brings with the same name. That was so before.
- A state of recovery for progress takes disk; at most one more is kept besides the last twelve and the last verified one.
- The formal model of checkpoints does not change: it already allows one at any moment, whatever its reason, and keeping
  one more removes no transition.

## Alternatives rejected

- Installing fewer agents or skills: it takes capabilities away from who uses them.
- Descriptions behind a private protocol of Foker: no host would understand it.
- Choosing the cheaper model without asking.
