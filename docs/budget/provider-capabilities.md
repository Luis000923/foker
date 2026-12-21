# Provider capability matrix (Token Budget)

Consulted **2026-12-20**, official documentation only. Values: MEASURED (the provider reports it),
ESTIMATED, ENFORCEABLE, ADVISORY, UNAVAILABLE, NOT_VERIFIED (not confirmed in official docs).
No price figures are reproduced here: Foker uses the prices you declare in `foker/config/models.yaml`.

| Source | Input | Output | Cache read | Cache write | Reasoning | Cost | Pre-count | Pre-enforcement |
|---|---|---|---|---|---|---|---|---|
| Anthropic API | MEASURED | MEASURED | MEASURED | MEASURED | MEASURED | ESTIMATED | ESTIMATED (count_tokens) | ENFORCEABLE (max_tokens only) |
| Claude Code (subscription) | MEASURED (last turn) | MEASURED (last turn) | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | ESTIMATED | UNAVAILABLE | ADVISORY |
| Claude Code (API key, OpenTelemetry) | MEASURED | MEASURED | MEASURED | MEASURED | NOT_VERIFIED | ESTIMATED | UNAVAILABLE | ADVISORY |
| OpenAI API | MEASURED | MEASURED | MEASURED | NOT_VERIFIED | MEASURED | MEASURED (org Costs API, after the fact) | NOT_VERIFIED | NOT_VERIFIED |
| Codex CLI (`exec --json`) | MEASURED | MEASURED | MEASURED | NOT_VERIFIED | MEASURED | NOT_VERIFIED | UNAVAILABLE | NOT_VERIFIED |
| Gemini API | MEASURED | MEASURED | MEASURED | NOT_VERIFIED | MEASURED | ESTIMATED | NOT_VERIFIED | ADVISORY |
| Gemini CLI (telemetry) | MEASURED | MEASURED | MEASURED | NOT_VERIFIED | MEASURED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED |
| OpenCode | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED |
| MCP integrations | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | ADVISORY (hints) |
| Execution outside Foker | UNAVAILABLE unless reported | — | — | — | — | — | UNAVAILABLE | UNAVAILABLE |

What Foker itself enforces: reservations for operations it manages (Autofoker claims, `foker budget
reserve`) in `strict` mode. Everything else is ADVISORY: Foker records what hosts report.

## Inclusion rules used by the adapters (`normalize.ts`)

- **Anthropic**: `input_tokens` excludes `cache_read_input_tokens` and `cache_creation_input_tokens`;
  thinking is billed as output (`output_tokens_details.thinking_tokens` when present).
- **OpenAI** (Responses / Chat): `cached_tokens` is part of `input_tokens`/`prompt_tokens`;
  `reasoning_tokens` is assumed inside output tokens (NOT_VERIFIED in the official reference; confidence medium).
- **Codex CLI**: `turn.completed.usage` has `input_tokens`, `cached_input_tokens`, `output_tokens`,
  `reasoning_output_tokens`; Foker applies the OpenAI convention (NOT_VERIFIED for Codex; confidence medium).
- **Gemini**: `promptTokenCount` includes `cachedContentTokenCount`; `thoughtsTokenCount` is separate
  from `candidatesTokenCount` (both billed as output); `toolUsePromptTokenCount` is added to input.
- **MCP**: `sampling/createMessage` results carry no usage; there is no standard usage reporting.

Access modes: (1) direct API — usage per response; (2) subscription — no per-call bill, Foker never
invents one; (3) provider CLI — per-turn usage or telemetry; (4) sub-agents — reported by the host
only; (5) MCP — none; (6) outside Foker — unavailable unless exported by the user.

## Sources

- https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- https://platform.claude.com/docs/en/build-with-claude/extended-thinking
- https://platform.claude.com/docs/en/build-with-claude/token-counting
- https://code.claude.com/docs/en/statusline · https://code.claude.com/docs/en/monitoring-usage
- https://developers.openai.com/api/docs/guides/prompt-caching
- https://developers.openai.com/api/reference/resources/organization/subresources/audit_logs/subresources/usage
- https://learn.chatgpt.com/docs/non-interactive-mode (Codex `exec --json`)
- https://aistudio.google.com/api-reference/generate-content · https://aistudio.google.com/docs/tokens
- https://google-gemini.github.io/gemini-cli/docs/cli/telemetry.html
- https://opencode.ai/docs/
- https://modelcontextprotocol.io/specification/2025-11-25/client/sampling
