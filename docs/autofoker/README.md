# Autofoker · Guía de uso

Autofoker lleva una idea a un MVP con un equipo de agentes especializados. Foker no ejecuta el LLM
(ADR-001): el anfitrión (Claude Code, Codex, OpenCode…) conduce a los subagentes y Foker aporta el
estado, el reparto sin conflictos, el Model Router y los gates que deciden cuándo algo está hecho.
Diseño completo: [ARCHITECTURE.md](ARCHITECTURE.md) · Decisión: [ADR-043](../adr/ADR-043-autofoker.md). Proyectos existentes, tareas y continuidad entre proveedores: [CONTINUITY.md](CONTINUITY.md) ([ADR-054](../adr/ADR-054-proyectos-existentes-tareas-y-continuidad.md)).

## Inicio rápido

```bash
foker sync                       # exporta los 10 roles y las skills al anfitrión
foker autofoker                  # entrevista guiada (TTY) → documentos, plan y prototipo
git add -A && git commit -m plan  # commitea el plan antes de reclamar
foker autofoker next             # tareas listas sin solape de archivos
foker autofoker claim P01        # elige modelo, crea la tarea Foker y devuelve el brief
foker autofoker reconcile        # sincroniza con el ledger: COMPLETED con evidencia → hecho
foker autofoker finish P01 --message "feat: …" --next   # envía, hace el commit, sincroniza y reclama la siguiente
```

`claim` exige que no haya cambios sin commitear fuera del alcance de la tarea. El Baseline Integrity
Gate (FTIE-4) valida contra el alcance todo lo que difiere del commit inicial de la tarea, así que el
plan sin commitear o el trabajo de otra tarea terminada sin commitear la dejarían `BLOCKED`. Commitea
el plan y cada tarea completada antes del siguiente `claim`.

Sin TTY, la entrevista no se ejecuta: el orquestador escribe las respuestas
(`autofoker-project/v1`) y llama a `foker autofoker --plan --answers respuestas.yaml`. Sin respuestas,
el comando sale con código 6 y `needs_answers: true`.

## Modos

| Modo | Qué hace |
|---|---|
| (sin flag) | Descubre y planifica la primera vez; después reanuda |
| `--plan` | Solo genera `foker/project/{PROJECT,PLAN,BACKLOG,ARCHITECTURE}.md` y el prototipo |
| `--design` | Regenera el prototipo y muestra el gate de diseño |
| `--full` | Autónomo: el diseño se aprueba con el gate determinista; las acciones críticas siguen parando |
| `--resume` | Valida la continuidad (repositorio, sesión, ledger), reconcilia e imprime un handoff mínimo; sirve para continuar desde otro proveedor ([CONTINUITY.md](CONTINUITY.md)) |
| `--tasks "…"` / `--tasks-file` | Añade tareas en lenguaje natural o lista estructurada: duplicados, dependencias, ciclos y orden deterministas |
| `--analyze` | Reconocimiento de solo lectura de un proyecto existente (lenguajes, frameworks, tests, workspaces, git) |
| `--audit` | Secretos, seguridad y dependencias → tareas `Fxx` asignadas a Security, Lifecycle o QA |
| `--fix` | Reconcilia y prioriza las correcciones pendientes |
| `--status` | Fase, progreso, listas, retenidas, bloqueadas |
| `--cost` | Tokens y costes registrados por agente, tarea y modelo |
| `--cost --transcript last` | Reparto del gasto de la última sesión de Claude Code: agentes, modelos, trabajo administrativo. Lee en tu equipo la transcripción que ya guarda el cliente y solo devuelve números |

## Paso a paso con `/autofoker --full`

La entrada normal es `/autofoker` dentro del agente anfitrión: es la skill `autofoker` que exporta
`foker sync`. En Claude Code se invoca como `/autofoker`; en Codex y OpenCode se carga por nombre. Hace
las mismas operaciones que `foker autofoker …` en la terminal.

**Antes de empezar (una vez, lo haces tú):**

1. Crea el proyecto con Foker: `npx foker init mi-web --template nextjs-turbo --targets claude-code`,
   y después `cd mi-web && pnpm install`.
2. Ejecuta `npx foker trust` en una terminal interactiva. Los agentes no pueden hacerlo por ti.
3. Ejecuta `npx foker sync`, para que el agente reciba la skill `/autofoker`, los 10 roles y las reglas.
4. (Opcional) Ejecuta `npx foker models use anthropic` en tu terminal, o declara tus modelos en `foker/config/models.yaml`. Si lo dejas vacío, cada subagente usa el
   modelo de tu sesión y el brief solo recomienda un nivel.
5. Inicializa Git y haz un commit limpio del estado inicial: `git init && git add -A && git commit -m "init"`.

**Lanzarlo.** Abre el proyecto en el agente y escribe tu idea junto al modo:

```text
/autofoker --full Una web de reservas para una clínica dental: agenda, recordatorios por email y panel admin
```

**Qué hace el agente, en orden:**

| # | Fase | Qué ocurre | Quién decide |
|---|---|---|---|
| 1 | Descubrimiento | Una sola ronda de preguntas, solo lo imprescindible; el resto usa defaults documentados en `PLAN.md` | agente |
| 2 | Plan | Genera `foker/project/PROJECT.md`, `ARCHITECTURE.md`, `PLAN.md` y `BACKLOG.md` | Foker |
| 3 | Diseño | Crea un prototipo navegable en `foker/project/design/`; `approve-design --gate` lo aprueba si pasa el gate determinista | gate |
| 4 | Desarrollo | Bucle `next` → `claim` → subagente implementa → `submit` → `reconcile`, por oleadas sin solape de archivos | agentes + checks |
| 5 | Endurecimiento | `--audit` revisa secretos, seguridad y dependencias y crea tareas de corrección `Fxx` | Foker |
| 6 | Entrega | Termina cuando `--status` dice `done` y toda tarea tiene `evidence_hash` | Foker |

**Qué no se relaja con `--full`.** Cambia quién contesta las preguntas no críticas, no los gates. El agente
para y te pide intervenir ante:

- dependencias nuevas, lockfiles, rutas de aprobación obligatoria y borrados fuera de alcance
  (`AWAITING_APPROVAL`: apruebas con `npx foker task approve <id>` en terminal);
- gasto, servicios de pago, publicar en producción u operaciones destructivas o irreversibles;
- credenciales o sistemas externos no autorizados (nunca pegues secretos en el chat);
- cambios fuera del alcance de la tarea (`BLOCKED`: lo desbloqueas tú con `foker task unblock`);
- superar el presupuesto del Model Router.

**Seguir y reanudar.** En cualquier momento puedes usar:

- `/autofoker --status`: fase, tareas hechas sobre el total y bloqueos;
- `/autofoker --cost`: tokens y costes por agente, tarea y modelo;
- `/autofoker --resume`: reconcilia con el ledger y sigue.

Si se corta la sesión, reábrela y usa `--resume`: el estado vive en `.foker/autofoker/`. No lo edites a
mano ni lo versiones.

**Buenas prácticas.**

- Commitea el plan y cada tarea terminada antes del siguiente `claim`.
- Revisa el prototipo de `foker/project/design/` aunque el gate lo apruebe: es barato corregirlo antes del desarrollo.
- Al final ejecuta `/autofoker --audit` y `npx foker check-security`. Una tarea no cuenta como hecha hasta
  que Foker devuelve `COMPLETED` con evidencia, aunque el agente diga que terminó.
- Los agentes no editan `foker.config.yaml` ni `foker/config/**`, ni aprueban, rechazan o desbloquean
  tareas: eso lo hace siempre una persona.

## Archivos

| Ruta | Contenido |
|---|---|
| `foker/project/PROJECT.md` | Requisitos en 16 secciones; los briefs citan solo las que necesita cada tarea |
| `foker/project/PLAN.md`, `BACKLOG.md` | Oleadas, ruta crítica y tareas con agente, alcance y pruebas |
| `foker/project/design/` | `DESIGN.md`, `tokens.css` y una página HTML estática por ruta (sin JS) |
| `foker/config/models.yaml` | Catálogo de modelos de la persona; ruta protegida: los agentes no la editan. `execution: { policy: auto }` fija cuánto proceso se usa: `direct`, `light`, `standard`, `advanced` o `auto` ([ADR-073](../adr/ADR-073-proportionate-execution.md)). `execution: { simplicity: balanced }` (experimental; `off` por defecto) agrupa unidades parecidas y favorece la reutilización; el plan ya empezado conserva su división ([ADR-078](../adr/ADR-078-smallest-change.md)) |
| `.foker/autofoker/` | Estado, eventos, decisiones del router, consumo y auditorías (no versionar) |
| `.foker/project.json`, `FOKER.md` | [Foker Attribution](../attribution.md): se aplica al crear el plan si está activada; en un directorio con README o package.json previos pregunta (sin TTY, no la aplica). `--skip-attribution` la omite |

## Modelos

El catálogo empieza vacío: sin modelos, cada subagente usa el modelo de la sesión y el brief indica el
nivel recomendado (`economy`, `standard`, `advanced`, `frontier`). Con catálogo, el router elige por
tipo de tarea, riesgo, suelo del rol y escalados; nunca usa modelos no autorizados ni de proveedores
desactivados, aplica fallback ante `model-error` y bloquea por presupuesto en lugar de degradar.
`foker sync` escribe el modelo por rol en Claude Code, Codex y OpenCode solo si el catálogo lo define.
Antigravity y Devin no admiten modelo por subagente: el binding es `manual`.

Para Claude Code hay un catálogo listo ([ADR-057](../adr/ADR-057-anthropic-5-6-agents.md)):

```bash
npx foker models                  # modelo de cada agente y diferencias con el catálogo
npx foker models use anthropic    # muestra precios y pide confirmación a una persona
```

| Nivel | Modelo | Trabajo |
|---|---|---|
| economy | `claude-haiku-5-5` | localizar, explorar y resumir (solo lectura) |
| standard | `claude-sonnet-5-6` | código, pruebas, revisión y documentación |
| advanced y frontier | `claude-opus-5-6` | arquitectura, seguridad, planificación y conflictos |

Un catálogo existente no se toca. `--force` sustituye solo los modelos de Anthropic y guarda una copia en
`.foker/backups/`. Para volver atrás, restaura esa copia, o deja `models: []`, y ejecuta `npx foker sync`.

## Límites

- La ejecución real en cada anfitrión sigue pendiente de verificación (FKR-070). No hay adaptador Devin.
- Los costes solo son reales si el anfitrión o el proveedor los informan (`usage --amount`); si no, se
  marcan como estimación del catálogo o desconocidos.
- El benchmark (`bench`) mide bytes de contexto y estima tokens con `bytes*5/16`; no es un recuento del
  tokenizador del proveedor.
