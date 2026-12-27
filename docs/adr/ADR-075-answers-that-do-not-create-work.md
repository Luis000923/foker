# ADR-075 · Answers that do not create work

- **Status**: Proposed.
- **Extends**: ADR-066 (Foker outside the project), ADR-072, ADR-073 and ADR-074. Their status does not change.

## Context

A real run of a small migration needed 13 commands of Foker where a simulation had needed 5. Four causes were in Foker:

1. `migrate --verify --compact` printed 12,082 characters for one wrong route. Each step that went through it was a
   difference, in several fields.
2. `finish` would not commit `.env.example`, a template without values. The agent deleted it and corrected the trace that
   named it; from then on the files were not the accepted ones, and no command of Foker could go on.
3. `foker language es` rewrote four versioned files, so the next `claim` refused to start.
4. The agent read the skill and a reference before the claim, whose answer holds the same procedure.

## Decision

1. **One fault is told once.** The answer has the first difference of each scenario, grouped by address and change, the
   components, how many later steps differ and the next step. Every difference stays in the file of `ref`, one line each,
   to be searched and not read. The file of a comparison has its own name, so `--status` does not write over it.
2. **A template is judged by its content.** Only `.env.example`, `.env.*.sample` and similar names are read, only when
   nothing but the default `.env.*` protects them, and every value has to be empty, a placeholder, a local address or a
   plain setting. Comments are read too: a name with a value, a word that mixes letters and digits, or anything beside a
   secret variable is reported. The check runs again on the staged content, which is what is committed. Anything else, and every other
   secret path, still waits for a person. The answer names the variable and never its value.
   The copy of a migration has the templates of the original that pass the same check.
3. **Work that was accepted and then edited can be checked again.** If the unit left it
   uncommitted, nothing was claimed or committed since and nothing else is in progress, `finish` opens a new task over the same scope and starting commit. It inherits no approval. `validation`,
   `state` and `commit` are separate facts in the answer, and the event `item.committed` links the task, the commit and
   the templates that were looked at.
4. **The language of a person is theirs.** `foker language es` writes `.foker/personal.json`, which Git ignores. It is
   above the language of the project, which changes only with `--project`.
5. **A procedure has one source.** `how` is the list of `references/small.md` of the skill, with its version in
   `how_from`. Where a migration is open, the session start and `migrate --status` name the claim and say that the skill
   is not needed. A brief without `how` still names the skill and its references.

## Consequences

- `foker language es` no longer changes the files of the project: a script that relied on it adds `--project`.
- A host without a start hook reads the language only from the project. There, the answer of `foker language` and the
  messages of the commands follow the person, and the instructions of the host follow the project.
- What is edited while accepted work waits for its commit is taken as part of it, whoever wrote it: the gates check it
  all again, and the scope still applies.
- A real password that is an ordinary word under a name that does not sound secret passes the check of a template, as it
  passes the secret scan of any other file.
- The commands and characters saved were measured by replaying the recorded run without a model. What a model saves is
  not known until it is measured with one.

## Alternatives

- Accepting any `.example`: a copied `.env` would pass.
- Committing the edited files because the task was accepted: they are not the files that the gates saw.
- Letting `claim` ignore the files of `foker language`: they would enter the commit of the task.
