# ADR-058: Smart Prompt Engine

Status: Proposed

## Context

Issue #21: people without technical knowledge write short, ambiguous requests. Foker cannot call a model
(ADR-016), and included or project skills are easy to leave unused.

## Decision

1. `packages/autofoker/src/prompt/` is a pure, deterministic function from a request and project facts to
   `foker.prompt/1`. A loader gathers the facts, read-only and bounded.
2. It reuses the task parser and classifier (ADR-054), recognition, `listSkills`, `protect.ts` and the injection
   heuristic of the requirements assistant. No new dependency, model call or MCP tool.
3. The request is quoted verbatim (redacted) and never rewritten. Added lines are constraints on the requested
   work, each with its reason. A cosmetic request gets none.
4. Questions are limited to three and only block when there is no safe default.
5. `foker prompt` exposes it; `foker autofoker --tasks` uses the same skill selection and criteria without
   changing ids, order or explicit fields.

## Consequences

- Results are reproducible and testable, and cost no tokens to produce.
- Understanding is lexical: precision is moderate and the host agent remains responsible for judgment.
- New vocabulary is a data change in the synonym table. Quality floors are pinned by a test over a labelled
  corpus with a held-out third.

## Alternatives discarded

- Calling a model to rewrite the request: against ADR-016, costs tokens and is not reproducible.
- Only documenting a prompt-writing skill: nothing to verify and no gain for `--tasks`.
- An MCP tool: `tools/list` has a hard token budget.
