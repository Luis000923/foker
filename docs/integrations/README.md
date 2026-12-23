# Integraciones con agentes anfitriones

Para publicar solo checks y recuperar logs sin instalar roles ni permisos, ver
[ejecución desde agentes](execution.md): instalación reversible, matriz, pruebas y límites.

Resumen de FOKER-SPEC §14. `foker sync` genera la configuración nativa de cada anfitrión de forma
determinista; `foker sync --check` falla (exit 1) si algo difiere, útil en CI.

Ninguna clave API de IA es obligatoria. Usa la sesión de tu suscripción del anfitrión;
Foker no llama a LLMs. La paridad cubre infraestructura y contenido normativo;
los resultados y límites del modelo dependen del anfitrión y la suscripción.

```sh
pnpm exec foker init --targets codex
pnpm exec foker sync --target codex
pnpm exec foker doctor
```

| Elemento | Claude Code | OpenCode | Google Antigravity | Codex CLI |
|---|---|---|---|---|
| Reglas normativas | bloque `AGENTS.md`, importado por `CLAUDE.md` | bloque `AGENTS.md` | bloque `AGENTS.md` y regla always_on | bloque `AGENTS.md` |
| MCP: mismo catálogo completo de Foker | `.mcp.json` | `opencode.json` | `.agents/mcp_config.json` | `.codex/config.toml`, `[mcp_servers.foker]` |
| Mismas skills | `.claude/skills/` | `.agents/skills/` | `.agents/skills/` | `.agents/skills/` |
| Mismos cuerpos de roles | `.claude/agents/` | `.opencode/agents/` | reglas model_decision | `.codex/agents/*.toml`, registrados en `[agents."<rol>"]` |
| Claves API exigidas por Foker | ninguna | ninguna | ninguna | ninguna |
| Sesión en doctor | `claude auth status` si disponible | manual | manual | `codex login status` |
| Permisos C1 | permissions.deny | permission | sin mecanismo verificado | sandbox por rol; ejecución pendiente |
| Hooks | PreToolUse y Stop | — | — | — |
| Flujo real por suscripción | PENDIENTE FKR-070 | PENDIENTE FKR-070 | PENDIENTE FKR-070 | PENDIENTE FKR-070 |

## Flujo corto (ADR-031 fase 2)

`foker_task_begin` con descripción, alcance y `context: true` (defaults) u objeto
`{budget_tokens?, anchors?, intent?}` → editar → `foker_task_submit`.
Submit ejecuta checks y gates: dos llamadas MCP obligatorias. `foker_check` es opcional
para feedback intermedio y `foker_search` cuando el pack no basta.

El pack ya contiene el código objetivo: no releas esos archivos salvo aviso de omisión.
`structuredContent` incluye `rendered`; `content[0]` entrega el mismo código en texto.
`foker_context` devuelve la proyección compacta por defecto; `explain=true` devuelve el pack
completo. Si begin devuelve `context_error`, la tarea existe: conserva `task_id` y recupera
el contexto con `foker_context` o reintenta begin con el mismo `client_token` y otras opciones
`context`. Esas opciones no cambian la identidad de la tarea ni el ledger.

Los cuatro targets comparten instrucciones y rol Implementer. El cuerpo incluido se
proyecta en `packages/integrations` para actualizar los bloques sin modificar `roles/`.

## Qué toca `sync` y qué no

- Markdown: solo el contenido entre `<!-- foker:begin v1 -->` y `<!-- foker:end -->`; el resto del
  archivo se conserva byte a byte (REQ-PRJ-002).
- TOML de Codex: solo el bloque `# foker:begin v1` … `# foker:end`; conserva el texto externo.
  Las tablas de Foker fuera del bloque producen conflicto incluso con `--force`.
- JSON: solo las claves y elementos de lista que generó; el resto se conserva. Las reescribe con
  formato estable (2 espacios). `opencode.json` con comentarios no se toca: se informa conflicto.
- Archivos generados (skills, roles, reglas): llevan `<!-- generado por foker sync; no editar -->`.
- `foker/sync-manifest.json` (versionado) registra qué generó cada vez, para actualizar o retirar sus
  entradas sin tocar las del usuario. No contiene fechas.
- Si una parte gestionada se editó a mano, `sync` no escribe nada y devuelve `FKR-SYN-001`;
  `foker sync --force` la regenera.

### Transactional apply and its limits

A failed `foker sync` does not leave a partial result. Before writing, it validates every target (inside the
project root, regular file or absent) and checks that each file still has the content the plan was computed
from; then it stages all new contents as temporary siblings and saves the previous ones under
`.foker/sync-tx/`. Files are replaced one by one with `rename`; if a step fails, the replaced files are
restored in reverse order and created files and directories are removed.

- `rename` is atomic per file only. Atomicity across files comes from the journal and the rollback, not from
  the filesystem: after a power loss or a kill in mid-commit, the tree stays inconsistent until the next
  `foker sync` (or `foker language`) recovers it from the journal. Removing the journal is the commit point.
- Each target is compared right before it is replaced. Rollback restores only files whose content is exactly
  what this run wrote; it detects and skips files whose content differs and reports them. A write landing
  between the final check and the `rename` (replace or restore) cannot be detected, because the filesystem
  offers no compare-and-swap.
- Recovery decides which targets were attempted from filesystem evidence: a write whose temporary file still
  exists was not attempted; a delete moves the file to a tombstone inside `.foker/sync-tx/`, so a missing
  tombstone means it was not attempted. Targets that were not attempted are never touched, even if someone
  else changed them. Deleting managed files therefore needs `.foker/` on the same filesystem as the project.
- Rollback and recovery restore first, then remove the journal, and only then delete temporaries, tombstones and
  backups, so an interrupted cleanup can still be recovered.
- When rollback or recovery skips a file because someone else changed it, the content it would have restored is copied to
  `.foker/backups/sync-<txid>/<path>` before the journal is removed, and the error names the copy. If the copy fails,
  the journal is kept and `FKR-SYN-002` asks you to inspect `.foker/sync-tx/`.
- The journal is treated as untrusted: recovery recomputes each target from its path against the real filesystem,
  requires temporaries to match the exact derived name, refuses any path that resolves outside the project, and
  never deletes names it did not derive itself.
- A `journal.json` that exists but cannot be read or does not pass full validation is never discarded: sync stops with `FKR-SYN-002` and leaves
  `.foker/sync-tx/` untouched for manual inspection.
- If a recovery has to skip files, the next `foker sync` fails once with `FKR-SYN-002` naming them, after
  cleaning up the journal; run it again afterwards.
- An atomic lock directory (`.foker/sync-tx/lock`) serializes syncs (`FKR-SYN-002` when another one is running);
  a lock whose process is gone, or that is older than one hour, is taken over.
- On Windows, `rename` over a file that another process holds open can fail; renames are retried a few times for
  `EPERM`/`EBUSY`/`EACCES` and the run then rolls back. The retry is unit-tested with injected failures and is
  exercised for real only by the Windows CI job.
- A write to a read-only target (owner write bit clear) is refused before any change with `FKR-INP-001`, because a
  replacement by `rename` would otherwise bypass the permission. Deleting a read-only managed file still works.
- Existing files keep their mode when replaced or restored; new files get the process umask default.

#### Durability

- **Process termination** (kill, crash): recovered at the next sync. Tested with a real child process killed with
  `SIGKILL` after staging, in the middle of the commit and in the middle of a rollback (POSIX only).
- **OS crash or power loss**: no durability guarantee is claimed. File contents are fsynced before they are renamed
  and directories are fsynced on a best-effort basis (POSIX only) after the journal is published, after the commit
  renames and restores, and around the removal of `journal.json`. No test demonstrates persistence or ordering
  across a power cut, and disks or filesystems with volatile write caches, or that ignore fsync, can reorder or
  lose writes. The lock owner file is not fsynced.
- `--check` and `--dry-run` write nothing, not even `.foker/sync-tx/`.

## Notas por anfitrión

- **Codex**: CLI 0.159.3 comprobado sin red. Abre el proyecto como confiable para cargar
  `.codex/config.toml`. Los roles usan `description`/`config_file`, con `developer_instructions`
  y `sandbox_mode` en cada archivo. No se fija modelo ni se habilitan features automáticamente.
  Con Codex 0.178 y un modelo simulado, un subagente se invoca con su rol pero hereda los permisos de la
  sesión: el `sandbox_mode` del rol no se aplicó. El hook `.codex/hooks.json` llama a `foker policy check --hook
  codex`; hay que confiarlo en `/hooks`. La sesión con un modelo real sigue pendiente; consulta el checklist.
- **Claude Code**: los hooks llaman a `npx --no-install foker policy check --hook claude-code`; con
  `PreToolUse` niega ediciones de rutas protegidas, rutas fuera del proyecto y comandos git
  destructivos; con `Stop` recuerda enviar las tareas `RUNNING` (una sola vez por parada).
- **OpenCode**: lee también `.claude/skills/`; si se generan ambos anfitriones puede ver skills
  duplicadas (RIESGO R-10, pendiente de verificar). Un permiso escrito como acción (`"edit": "ask"`) se
  convierte en `{"*": "ask", …}` sin cambiar su efecto. Validado contra `https://opencode.ai/config.json`.
- **Antigravity**: `.agents/hooks.json` llama a `foker policy check --hook antigravity`, sin sesión real
  verificada; la garantía son las capas C2–C4 (R-11). La regla `foker.md` cabe en 24 KB.

Verificación manual por release: [verification.md](verification.md).

Los assets de skills se copian y comparan por bytes; solo `SKILL.md` recibe la nota de generado.
Las listas JSON registran únicamente los elementos añadidos por Foker o ya gestionados.
Una propiedad intermedia incompatible produce un conflicto y no se aplica el plan.

`doctor` respeta `--config` en todo el diagnóstico. Con `--fix --dry-run` devuelve
`proposed` sin aplicar reparaciones; verifica las reglas efectivas de Git (o las líneas
en orden con sus negaciones cuando Git no puede consultarlas).
`init` deduplica los targets y planifica `--dry-run` con la configuración propuesta,
incluso al reemplazar una configuración existente mediante `--force`.
