# ADR-058: Smart Prompt Engine

Status: Proposed

## Context

Issue #21: people without technical knowledge write short, ambiguous requests. Foker cannot call a model
(ADR-016), and included or project skills are easy to leave unused.

## Decision

1. `packages/autofoker/src/prompt/` is a pure, deterministic function from a request and project facts to
   `foker.prompt/1`. A loader gathers the facts, read-only and bounded.
2. Included skills are scored by evidence: a lexicon of each domain (es/en, light stemming, one typo in long
   words), the facets and kind of the task, and relations between skills declared as data. A cutoff relative to
   the leading skill decides how many, at most four. A description with no order and no recognised subject is
   taken as a weak failure report. Project skills are scored by their own name and description and go first. A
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
  ([measurements](../benchmarks/prompt-engine.md)). Later changes have no independent measurement.
- The first-match rule chain used until then was replaced: it returned too few skills and could not combine
  signals. On the author's development requests, groups not looked at while tuning went from 0.81/0.35 to
  0.84/0.48 (precision/recall), tuned groups to 0.95/0.99. More vocabulary does not close that gap; the
  fallback to the host model answers it.
- Reserved measurement of the evidence-based selection: pending.
  <!-- RESERVED-RESULTS -->
- A new included skill or word is a data change in `lexicon.ts`. Floors are pinned by a test over a labelled
  corpus with a held-out third.

## Alternatives discarded

- Calling a model to rewrite the request: against ADR-016, costs tokens and is not reproducible.
- Weighting only the words of each `SKILL.md`: the descriptions are too short to carry es/en wording.
- Embeddings or a local classifier: a new dependency and model files, and no reasons to show.
- Only documenting a prompt-writing skill: nothing to verify and no gain for `--tasks`.
- An MCP tool: `tools/list` has a hard token budget.
