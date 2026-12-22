# Agents for the Claude 5.6 generation: what was measured

Decision: [ADR-057](../adr/ADR-057-anthropic-5-6-agents.md). Date: 2026-12-22. Base: `a1cc40b`.

Reproduce without a model and without cost: `pnpm build && node scripts/bench-agents.ts`. Use `--out before.json` on
the base and `--compare before.json` on the change.

## Measured, deterministic

| Metric | Before | After | Change |
|---|---|---|---|
| Rows of the responsibility matrix routed as requested | 9/14 | 14/14 | +5 |
| 17 generated agents, bytes | 28,556 | 30,133 | +5.5 % |
| 37 `SKILL.md` files, bytes | 32,841 | 34,870 | +6.2 % |
| 37 skill descriptions, bytes always in context | 3,191 | 3,899 | +22.2 % |
| `autofoker` skill for a new project, bytes read | 4,218 | 4,108 | −2.6 % |
| `autofoker` skill for an existing project or resume, bytes read | 4,218 | 4,388 | +4.0 % |
| Product sections in 15 claims of a sample plan, bytes read by the main session | 15,789 | 1,020 | −93.5 % |

The static text grew: agents say when to escalate and what to report, and every skill description says when to use it.
A subagent loads one agent file and only the skills of its brief, never the whole catalogue. The −25 % token target is
**not** met, and no total saving is claimed.

## Simulated

If the main session copies the product sections into the call, as the previous skill asked, it also writes those
15,789 bytes as output. With `--ref` it writes 1,020. The subagent reads the full brief in both cases. How faithfully
a real session followed the old instruction was not observed.

## Instruction language

Same text before and after the translation of ADR-052 (`git show 0b7147f`), five roles: Spanish 8,546 bytes, English
8,135 bytes (−4.8 %). These are bytes. Tokens with the current tokenizer were **not** measured: the count endpoint
needs credentials. The instructions stay in English for consistency, not because of a proven saving.

## Not measured

Real input, output and cache tokens, cost, time, repeated reads, retries, interventions and quality. They need paid
sessions, and no budget was authorized. To measure them, with a spending limit set first:

1. Prepare two copies of one project: base and change. Run `foker models use anthropic` in the second.
2. Run the same tasks at least five times per variant, for example: locate a function, fix a simple bug, add a
   component, add an endpoint, write tests, refactor several files.
3. Use `claude -p "<task>" --output-format json --max-budget-usd <limit>` and keep the reported usage and cost.
4. Compare cost per task that Foker marks `COMPLETED`, not cost per request.
