# Host capability matrix for Autofoker continuity

Research for ADR-054, from official documentation only (consulted 2026-12-19). Classes: **NATIVE**,
**SUPPORTED**, **PARTIAL**, **UNSUPPORTED**, **NOT_VERIFIED** (no official page found or read). Nothing
here is a Foker test result: it says what each host offers, not what Foker verified on it.

## Consequence for Foker

- The portable layer is the shell: every host that can run `foker autofoker --resume --host <host>`
  can continue a run. `/autofoker --resume` is the same command behind a host slash command or skill.
- Slash commands with arguments exist natively in Claude Code, Gemini CLI and OpenCode. For Codex,
  Antigravity and Devin no custom CLI command was verified: use the CLI command or the `autofoker` skill.
- Only Claude Code documents session start/end hooks. Foker therefore checkpoints after every
  state-changing command and never depends on an end event.
- MCP prompts are the only provider-neutral command surface in the protocol; resume, approvals and
  sub-agents stay host responsibilities.

## Matrix

| Capability | Claude Code | Codex CLI | Gemini CLI | OpenCode | Antigravity | Devin | MCP |
|---|---|---|---|---|---|---|---|
| Instruction discovery | SUPPORTED (CLAUDE.md; AGENTS.md read in its place) | NATIVE (AGENTS.override.md, AGENTS.md, fallback names, 32 KiB) | NATIVE (GEMINI.md; AGENTS.md via `context.fileName`) | NOT_VERIFIED | NATIVE (AGENTS.md, GEMINI.md, `.agents/rules`) | SUPPORTED (AGENTS.md, first 16 KiB) | UNSUPPORTED |
| Sub-agents | NATIVE (`.claude/agents/*.md`) | NOT_VERIFIED | NOT_VERIFIED | NATIVE (`mode: subagent`) | NOT_VERIFIED | NOT_VERIFIED | UNSUPPORTED |
| Skills | NATIVE (`.claude/skills/<n>/SKILL.md`) | NATIVE (`.agents/skills/<n>/SKILL.md`) | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | UNSUPPORTED |
| Custom slash command with args | NATIVE (`$ARGUMENTS`, `$N`) | NOT_VERIFIED (CLI) | NATIVE (`.gemini/commands/*.toml`, `{{args}}`) | NATIVE (`.opencode/commands/*.md`, `$ARGUMENTS`) | NOT_VERIFIED | NOT_VERIFIED | NATIVE (prompts/list, prompts/get) |
| Start/end events | NATIVE (SessionStart, SessionEnd hooks) | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | UNSUPPORTED |
| Own session resume | SUPPORTED (SessionStart source `resume`) | NATIVE (`codex resume`, `codex exec resume --last`) | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | UNSUPPORTED |
| Delegation | NATIVE | NOT_VERIFIED | NOT_VERIFIED | SUPPORTED (subagent tool) | NOT_VERIFIED | NOT_VERIFIED | UNSUPPORTED |
| Per-agent model | NATIVE (`model:` alias/inherit/id; the call parameter takes only an alias) | NOT_VERIFIED | NOT_VERIFIED | NATIVE (command > agent > session) | NOT_VERIFIED | NOT_VERIFIED | UNSUPPORTED |
| Approvals | NATIVE (permission modes, PermissionRequest hook) | NATIVE (`-a`, `-s` sandbox modes) | NOT_VERIFIED | NATIVE (allow/ask/deny rules) | NOT_VERIFIED | NOT_VERIFIED | UNSUPPORTED |
| Context transfer between providers | UNSUPPORTED | UNSUPPORTED | UNSUPPORTED | UNSUPPORTED | UNSUPPORTED | UNSUPPORTED | UNSUPPORTED |

No host documents importing another provider's session. Foker's checkpoint and handoff fill that gap
without reading any host's private storage.

## Sources

- https://code.claude.com/docs/en/memory
- https://code.claude.com/docs/en/hooks
- https://code.claude.com/docs/en/sub-agents
- https://code.claude.com/docs/en/slash-commands
- https://learn.chatgpt.com/docs/agent-configuration/agents-md
- https://learn.chatgpt.com/docs/build-skills
- https://learn.chatgpt.com/docs/developer-commands?surface=cli
- https://geminicli.com/docs/cli/gemini-md/
- https://geminicli.com/docs/cli/custom-commands/
- https://opencode.ai/docs/commands/
- https://opencode.ai/docs/agents/
- https://antigravity.google/docs/rules.md
- https://docs.devin.ai/onboard-devin/agents-md.md
- https://modelcontextprotocol.io/docs/concepts/prompts

Some pages were truncated or redirected during research (Claude Code hooks and sub-agents, Codex
developer commands). Re-verify before relying on a NOT_VERIFIED cell.
