# Review of complexity

Adapted from `ponytail-review` and `ponytail-audit` of DietrichGebert/ponytail (MIT); see NOTICE of Foker.

Correct and safe come first. Then look for code that should not exist or should be smaller:

- **delete**: dead code, options nobody sets, features nobody asked for, changes outside the task.
- **reuse**: the project already has it. Name the path; find it with `foker_search`.
- **native**: the standard library, the platform or an installed dependency does it.
- **early**: an abstraction, wrapper or layer without a second user or a contract that needs it.
- **merge**: near copies that must change together.

Each finding needs the lines, what it costs, the smallest fix and how to check it. Confirm with `foker_impact` that
nothing uses what you propose to remove. The number of lines is not a reason.

Not findings: validation, authorization, error handling, recovery, accessibility, tests, a public contract, or a
maintained library for something delicate. If the change is already as small as it can be, say so.

Review only the diff and what depends on it. Read the whole repository only when the person asks for an audit; then
order the findings by how much they remove and change no code.
