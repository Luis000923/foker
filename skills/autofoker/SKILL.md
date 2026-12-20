---
name: autofoker
description: "Orquesta Autofoker de la idea al MVP o sobre un proyecto existente con agentes especializados. Úsala con /autofoker y sus modos --full, --plan, --design, --tasks, --resume, --audit, --fix, --status y --cost."
license: MIT
metadata:
  foker-skill-version: "1.1.0"
  foker-contract: "foker.skill.yaml"
  foker-category: "management"
---

# autofoker

## Objetivo
Llevar una idea a un MVP verificado delegando cada tarea en su agente y modelo, sin dar nada por hecho sin evidencia.

## Entradas
Idea de la persona o `foker/project/project.answers.json`; modo pedido.

## Salidas
PROJECT.md, ARCHITECTURE.md, PLAN.md, BACKLOG.md, prototipo y tareas COMPLETED en el ledger.

## Procedimiento
1. Ejecuta `foker autofoker --status --json`. Si no hay ejecución, empieza por el descubrimiento.
2. Descubrimiento: agrupa preguntas en 4 rondas (identidad y público; funcionalidades y roles; diseño; tecnología, alcance y criterios). No preguntes lo ya conocido; ofrece defaults. En `--full` haz solo una ronda con lo imprescindible.
3. Escribe las respuestas como `autofoker-project/v1` en un archivo y ejecuta `foker autofoker --plan --answers <archivo>`. En modo guiado muestra el plan y espera confirmación. Si falla con `FKR-INP-001` «Existen con otro contenido» y solo lista `foker/design-tokens.json` o `tokens.css` de un proyecto recién creado con la plantilla, repite con `--force` (guarda copia en `.foker/backups/`); si lista otros archivos, pregunta a la persona.
4. Commitea el plan (`git add -A && git commit -m plan`) antes del primer `claim`, y cada tarea COMPLETED antes del siguiente: la validación compara contra el commit inicial de la tarea.
5. Bucle: `foker autofoker next --json` → por cada elemento `foker autofoker claim <id> --host <anfitrión> --json` → delega el brief en el subagente `agent` con el modelo `decision.host_model` si existe → `foker autofoker reconcile`.
6. Con D02 listo: `foker autofoker approve-design --gate`. En modo guiado la persona aprueba con TTY; en `--full` basta el gate.
7. Tras el desarrollo y en cada hito: `foker autofoker --audit`; las tareas `Fxx` entran al bucle.
8. Si un modelo falla por límite: `foker autofoker model-error <id> --reason <texto>` y vuelve a reclamar.
9. Registra el consumo que informe el anfitrión con `foker autofoker usage …`. Informa progreso en 3 líneas: fase, hechas/total, bloqueos.
10. Termina cuando `--status` indique fase `done`. Para ante cualquier acción crítica y pide a la persona.

## Existing projects, task lists and resume (ADR-054)
- Existing project: run `foker autofoker --analyze --json` before planning. It is read-only. Do not ask what it already answers.
- `/autofoker --tasks "<list>"`: run `foker autofoker --tasks "<list>" --host <host> --json`. Foker splits, deduplicates, orders and checks cycles. Use `--tasks-file tasks.yaml` for ids, deps, scope and acceptance. Then follow step 5.
- No answers and no tasks: `--plan` returns `needs_answers` with grouped `questions`. Ask only those, in one message. `REQUIREMENTS.md` is optional (`foker requirements init`).
- `/autofoker --resume`: run `foker autofoker --resume --host <host>`. Read only the handoff it prints and do its `Next action`. Add the `--session <id>` it gives to every later `foker autofoker` command; a refusal saying the session lost ownership means another session took over: stop writing. Exit 6 means a decision (for example `--takeover`): show `decisions_needed` to the person and wait.
- Never restart an item listed as in flight. Never re-run a done item; for stale evidence run `foker task verify <task_id>`.
- Before you stop for a usage limit or a break: `foker autofoker pause --note "<why>"`. Checkpoints are also automatic.
- Record a technical decision with `foker autofoker decide "<text>"`. Pause, unpause or cancel one item with `pause|unpause|cancel <id>`.
- `execution.mode: single` in `foker/config/models.yaml` means one agent with the session model and one task at a time.

## Validación
`foker autofoker --status` en fase done; todas las tareas con `evidence_hash`.

## Errores comunes
- Editar `.foker/autofoker/state.json` a mano.
- Dar por hecha una tarea porque el subagente lo dice.
- Lanzar en paralelo tareas que `next` no devolvió juntas.
