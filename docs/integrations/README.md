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

A failed `foker sync` does not leave a partial result, and it never overwrites a change that somebody made meanwhile
([ADR-071](../adr/ADR-071-sync-never-replaces-a-name.md)). Before writing, it validates every target (inside the project
root, regular file or absent), checks that each file still has the content the plan was computed from, and stages all new
contents as temporary siblings. Then, file by file, it moves the current one aside (`<file>.<txid>.<n>.old`), gives the free
name to the new one without replacing anything, and compares what it moved.

- An edit saved between the comparison and the move is in the moved file: the run is undone, the edit goes back to its
  place and `FKR-SYN-002` asks you to run sync again. If somebody creates the file again meanwhile, theirs stays.
- The commit point is one atomic write in the journal (`.foker/sync-tx/journal.json`). Before it, a failure or a kill is
  undone; after it, it is finished. Until the next `foker sync` (or `foker language`) recovers it, a killed run can leave
  `.old`, `.new` and `.tmp` files and some files already changed.
- Recovery decides which targets were attempted from filesystem evidence. Targets that were not attempted are never
  touched, even if someone else changed them.
- When rollback or recovery leaves a file alone because someone else changed it, the content it would have restored is
  copied to `.foker/backups/sync-<txid>/<path>` and the error names the copy. If the copy fails, the journal is kept and
  `FKR-SYN-002` asks you to inspect `.foker/sync-tx/`.
- A program that opened a file before the run can write to it after it was moved aside. Foker compares each moved file
  once more before removing it; if it changed, the run ends well, and a warning names the copy in `.foker/backups/`. A
  write after that last comparison is lost: no portable system call can prevent it.
- For an instant a file has no name: a program that opens it then does not find it.
- Without hard links (FAT, some network mounts) the new file is written in its place with an exclusive copy. It never
  replaces a file, but it can be seen half written.
- The journal is treated as untrusted: recovery recomputes each target from its path against the real filesystem,
  requires temporaries to match the exact derived name, refuses any path that resolves outside the project, and
  never deletes names it did not derive itself.
- A `journal.json` that exists but cannot be read or does not pass full validation is never discarded: sync stops with `FKR-SYN-002` and leaves
  `.foker/sync-tx/` untouched for manual inspection.
- If a recovery has to skip files, the next `foker sync` fails once with `FKR-SYN-002` naming them, after
  cleaning up the journal; run it again afterwards.
- One lock file (`.foker/sync-tx/lock`), the same kind that the engine uses for tasks, serializes syncs: the second one
  gets `FKR-SYN-002` at once and changes nothing. A lock whose process is gone is taken over, whatever its age, also when
  another program has its pid now. One written under another host name (a container that was created again, a renamed
  computer) is not taken over, because its process cannot be checked: the error names the file to delete. The lock directory of 0.1.6-beta.7 and earlier is respected while its process lives.
- The holder removes the empty folder when it ends. A contender that was creating its file there gets an error that
  depends on the system (`ENOENT`; also `EPERM` on Windows and `EINVAL` on APFS). Foker looks at the folder and not at the code: if the folder is gone or is
  another one, it starts again; if it is the same one, the error is real and is shown as it is.
- On Windows, `rename` of a file that another process holds open without sharing it can fail; renames are retried a few times for
  `EPERM`/`EBUSY`/`EACCES` and the run then rolls back. The retry is unit-tested with injected failures and is
  exercised for real only by the Windows CI job.
- A write to a read-only target (owner write bit clear) is refused before any change with `FKR-INP-001`, because
  moving the file aside would otherwise bypass the permission. Deleting a read-only managed file still works.
- Existing files keep their mode when replaced or restored; new files get the process umask default.

#### Durability

- **Process termination** (kill, crash): recovered at the next sync. Tested with a real child process killed with
  `SIGKILL` after staging, in the middle of the commit and in the middle of a rollback (POSIX only).
- **OS crash or power loss**: no durability guarantee is claimed. File contents are fsynced before they are renamed
  and directories are fsynced on a best-effort basis (POSIX only) after the journal is published, after the commit
  renames and restores, and around the writing of the outcome. No test demonstrates persistence or ordering
  across a power cut, and disks or filesystems with volatile write caches, or that ignore fsync, can reorder or
  lose writes.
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
