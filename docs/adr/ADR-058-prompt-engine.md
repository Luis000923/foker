# ADR-058: Smart Prompt Engine

Status: Proposed. Point 2 is replaced by [ADR-063](ADR-063-trained-skill-classifier.md).

## Context

Issue #21: people without technical knowledge write short, ambiguous requests. Foker cannot call a model
(ADR-016), and included or project skills are easy to leave unused.

## Decision

1. `packages/autofoker/src/prompt/` is a pure, deterministic function from a request and project facts to
   `foker.prompt/1`. A loader gathers the facts, read-only and bounded.
2. Included skills are chosen by decomposing the request: kind of speech, action, object and qualities, each a
   class of general es/en vocabulary, combined by rules and relations declared as data. The kind of speech
   decides which skills are possible; a description with no order and nothing recognised is taken as a weak
   failure report. At most four. Project skills are scored by their own name and description and go first. A
   whole new product is its own kind and goes to `foker autofoker --plan`, not to the backlog.
3. It reuses the task parser and classifier (ADR-054), recognition, `listSkills`, `protect.ts` and the injection
   heuristic of the requirements assistant. No new dependency, model call or MCP tool.
4. The request is quoted verbatim (redacted) and never rewritten. Added lines are constraints on the requested
   work, each with its reason. A cosmetic request gets none.
5. Questions are limited to three and only block when there is no safe default.
6. `foker prompt` exposes it; `foker autofoker --tasks` uses the same skill selection and criteria without
   changing ids, order or explicit fields.

## Consequences

- Results are reproducible and testable, and cost no tokens to produce.
- Understanding is lexical (patterns, not meaning): a request worded outside them gets no skill or the wrong
  one, and only Spanish and English are read. The host agent remains responsible for judgment.
- The engine is a deterministic first pass and the host model decides: where a task has no skill, only weak
  evidence or no action verb, the JSON and the brief say so.
- Independent blind measurement of `be346a2` by a reviewer who did not write the engine: precision 0.97, recall
  0.85 on categories known to the author; precision 0.86, recall 0.50 on 24 fully new requests
  ([measurements](../benchmarks/prompt-engine.md)). The current selection is measured below.
- Two earlier mechanisms did not generalise. A first-match rule chain measured 0.60/0.32 (precision/recall) on
  blind set 4, and per-skill word lists 0.63/0.49, against 0.95/0.99 on the requests they were tuned on.
- The decomposition gave 0.88/0.84 on 80 control requests written by its author before the code, which is not
  an independent measurement.
- Independent measurement on 60 unseen requests: precision 0.66, recall 0.44, F1 0.53 (before: 0.54, 0.24, 0.33).
  That was before the safety fixes for
  orders and money. The goals of 0.85 and 0.80 are not met. Accepting this ADR means accepting a suggestion, not a reliable selection.
- A new included skill needs labelled requests and training again (ADR-063). Floors are pinned by a test over a labelled
  corpus with a held-out third.

## Alternatives discarded

- Calling a model to rewrite the request: against ADR-016, costs tokens and is not reproducible.
- A list of words per skill: copied wording scores well where it was copied from and nowhere else.
- Weighting only the words of each `SKILL.md`: the descriptions are too short to carry es/en wording.
- Embeddings or a local classifier: a new dependency and model files, and no reasons to show.
- Only documenting a prompt-writing skill: nothing to verify and no gain for `--tasks`.
- An MCP tool: `tools/list` has a hard token budget.
