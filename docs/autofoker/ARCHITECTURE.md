# Autofoker · Arquitectura

- **Estado**: Fases 1–5 implementadas; fases 6–9 implementadas en su parte determinista (ver §11).
- **Decisión**: [ADR-043](../adr/ADR-043-autofoker.md).
- **Paquete**: `packages/autofoker` (`@foker/autofoker`).

Autofoker convierte una idea en un MVP coordinando un equipo de agentes especializados. Este
documento parte de la auditoría del repositorio (§1) y explica qué se reutiliza, qué se añade y dónde
están los límites honestos del sistema.

## 1. Auditoría del repositorio (2026-12-08)

| Componente existente | Ubicación | Qué aporta a Autofoker |
|---|---|---|
| Project Map (tree-sitter, grafo, PageRank) | `crates/foker-map` | Mapa de archivos para validar alcances y detectar rutas protegidas |
| Context Engine (BM25 + PageRank, packs) | `crates/foker-context`, `foker context` | Contexto mínimo por tarea; Autofoker solo indica anclas y secciones `--spec` |
| Ledger de tareas + FSM + gates G1–G5 | `packages/engine/src/tasks` | **Única** fuente de verdad de «terminado»: Autofoker nunca marca una tarea hecha sin `COMPLETED` y evidencia |
| Asistente de requisitos | `packages/engine/src/requirements`, `foker spec` | Modelo `requirements-answers/v1`, defaults por tipo de producto, Design Tokens con WCAG, backlog base |
| Skills (formato Agent Skills + contrato) | `skills/`, `packages/engine/src/skills` | Catálogo, validación y carga por nombre; Autofoker añade skills de procedimiento |
| Roles (Implementer, Reviewer) | `roles/` | Formato de definición de agente; Autofoker añade 10 roles |
| Integraciones (`foker sync`) | `packages/integrations` | Exporta roles y skills al formato nativo de cada anfitrión; se amplía con el modelo por rol |
| Políticas, secretos, dependencias, SBOM | `packages/policy` | Gates deterministas de seguridad que usa la auditoría del Lifecycle Agent |
| Perfil `security` | `foker validate --profile security` | Auditoría estática + escáner de secretos |
| MCP stdio | `packages/mcp` | Herramientas que los agentes delegados ya usan (`foker_task_begin`, `foker_context`…) |
| Benchmark de tokens | `scripts/bench-tokens.ts`, ADR-018/025 | Metodología: medir, no estimar como si fuera real |

Restricción estructural heredada (ADR-001, ADR-011): **Foker no ejecuta el bucle LLM**. El agente
anfitrión (Claude Code, Codex, OpenCode…) piensa, delega y edita; Foker decide de forma determinista
contexto, alcance, gates y estado. Autofoker respeta esa frontera: es un motor de orquestación
determinista que el agente orquestador del anfitrión conduce, no un runner que llame a APIs de modelos.

Huecos detectados que Autofoker cubre:

1. Planner y Architect figuraban como «PENDIENTE V0.2» (docs/agents.md).
2. No existía estado de proyecto por encima de la tarea individual: dependencias, orden, paralelismo.
3. No había asignación de modelos: todos los roles heredaban el modelo de la sesión.
4. El backlog de `REQUIREMENTS.md` no indicaba agente, dependencias ni pruebas por tarea.
5. No había un ciclo de auditoría → tarea de corrección → verificación con evidencia.

## 2. Principios

1. **El ledger decide.** Un elemento del backlog está `done` solo si su tarea Foker está `COMPLETED`
   con evidencia; Autofoker guarda el hash de esa evidencia. Nada se da por bueno porque un agente lo diga.
2. **Determinismo primero.** Planificación, ruteo de modelos, detección de conflictos y auditoría son
   funciones puras sobre archivos. El LLM aporta juicio donde no hay regla verificable.
3. **Capacidades reales del anfitrión.** El Model Router produce una decisión; la aplica el adaptador
   del anfitrión solo si este la soporta. Si no, lo dice (`binding: "inherit"` o `"manual"`).
4. **Contexto mínimo.** Cada agente recibe su rol, las skills de la tarea y las secciones del
   documento de proyecto que pide la tarea, por referencia (rutas), nunca la conversación completa.
5. **Sin nombres de modelo en el núcleo.** El catálogo vive en `foker/config/models.yaml`, que edita
   la persona. Los datos de Anthropic están aislados en el adaptador de Claude Code (ADR-057). El código razona con niveles (`economy`, `standard`, `advanced`, `frontier`).

## 3. Vista general

```mermaid
graph TB
  subgraph Host["Anfitrión (Claude Code · Codex · OpenCode)"]
    ORCH["Rol foker-orchestrator<br/>(skill autofoker = /autofoker)"]
    SUB["Subagentes: PM · UX · Architect · Frontend · Backend · DB · QA · Security · Lifecycle"]
    ORCH -- delega con brief + modelo --> SUB
  end
  subgraph AF["@foker/autofoker"]
    PLAN[Planner<br/>PROJECT/PLAN/BACKLOG/ARCHITECTURE]
    ROUTER[Model Router<br/>catálogo + presupuesto + fallback]
    WF[Workflow Engine<br/>estado, DAG, locks, reanudación]
    DES[Design<br/>prototipo navegable]
    LC[Lifecycle<br/>auditoría → tareas de corrección]
    BEN[Bench de contexto]
  end
  subgraph Engine["@foker/engine + policy"]
    TS[TaskStore + gates G1–G5]
    VAL[validate --profile security · check-deps · secretos]
    REQ[requirements + Design Tokens]
  end
  ORCH -- "foker autofoker …" --> WF
  SUB -- "foker_task_begin/submit (MCP)" --> TS
  WF -- begin / reconcile --> TS
  PLAN --> REQ
  LC --> VAL
  WF --> ROUTER
```

Dependencias del paquete (verificadas por `pnpm check:deps`):
`@foker/autofoker → @foker/engine, @foker/integrations`; `foker (cli) → @foker/autofoker`.

## 4. Archivos

Proyecto gestionado (fuentes de verdad legibles por humanos):

| Ruta | Quién la escribe | Contenido |
|---|---|---|
| `foker/project/project.answers.json` | descubrimiento | Respuestas canónicas (`autofoker-project/v1`, incluye `requirements-answers/v1`) |
| `foker/project/PROJECT.md` | Planner | 16 secciones de requisitos; leída por el Context Engine por secciones |
| `foker/project/ARCHITECTURE.md` | Planner (Architect la refina) | Stack, módulos, API, datos, decisiones |
| `foker/project/PLAN.md` | Planner | Fases, hitos, ruta crítica, asignación de agentes y niveles de modelo |
| `foker/project/BACKLOG.md` | Planner | Tabla de tareas: id, agente, nivel, dependencias, alcance, pruebas |
| `foker/project/design/` | Design / UX Agent | `DESIGN.md`, `tokens.css`, `prototype/*.html` navegable |
| `foker/config/models.yaml` | persona (plantilla generada) | Proveedores, catálogo, bindings por anfitrión, presupuestos, fallback |

Estado de ejecución (no se versiona; dentro de `.foker/`, protegido por la política):

| Ruta | Contenido |
|---|---|
| `.foker/autofoker/state.json` | Fase, modo, backlog con estados, vínculos `task_id`, hashes de evidencia (`autofoker-state/v1`) |
| `.foker/autofoker/events.jsonl` | Bitácora append-only de transiciones |
| `.foker/autofoker/router.jsonl` | Cada decisión del Model Router con sus razones |
| `.foker/autofoker/usage.jsonl` | Consumo informado por el anfitrión (tokens, coste si el proveedor lo da) |
| `.foker/autofoker/audits/<ts>.json` | Informes del Lifecycle Agent |

## 5. Ciclo de vida y fases

```mermaid
stateDiagram-v2
  [*] --> discovery
  discovery --> planning: answers válidas
  planning --> design: PROJECT/PLAN/BACKLOG escritos
  design --> design_review: prototipo generado
  design_review --> development: diseño aprobado (persona o gate en --full)
  development --> hardening: backlog de desarrollo done
  hardening --> development: auditoría crea tareas de corrección
  hardening --> delivery: auditoría sin bloqueantes
  delivery --> done: checks de entrega con evidencia
```

| Comando | Fases | Comportamiento |
|---|---|---|
| `/autofoker` | todas, guiado | Descubrimiento adaptativo; checkpoints humanos tras plan y diseño |
| `/autofoker --full` | todas, autónomo | Descubrimiento reducido; decide con defaults; solo para ante acciones críticas (§9) |
| `/autofoker --plan` | discovery → planning | Requisitos y plan sin desarrollar |
| `/autofoker --design` | design → design_review | Crea o regenera el prototipo |
| `/autofoker --resume` | la fase actual | Reconcilia con el ledger y devuelve el siguiente trabajo |
| `/autofoker --audit` | hardening | Auditoría determinista; crea tareas de corrección |
| `/autofoker --fix` | hardening → development | Prioriza las tareas de corrección pendientes |
| `/autofoker --status` | — | Fase, progreso, tareas listas/bloqueadas |
| `/autofoker --cost` | — | Consumo registrado por agente, tarea y modelo |

Todos comparten el mismo motor: `foker autofoker <modo>` en la CLI. `/autofoker` es la skill
`autofoker` exportada por `foker sync` (en Claude Code las skills se invocan como `/nombre`; en
Codex y OpenCode se cargan por nombre desde `.agents/skills/`).

## 6. Agentes

Un agente es un **rol** (ADR-011): definición en `roles/<nombre>.md` que `foker sync` exporta como
subagente nativo. El frontmatter añade `tier` (nivel mínimo de modelo) y `skills` (las que puede cargar).

| Rol | Responsabilidad | Nivel mínimo | Skills | Escribe |
|---|---|---|---|---|
| `foker-orchestrator` | Aconseja a la sesión principal: planifica, resuelve conflictos, revisa cambios críticos | frontier | project-planning, task-decomposition, code-review | nada: la sesión principal ejecuta la CLI y delega |
| `foker-product-manager` | Requisitos, historias, criterios, alcance MVP | standard | requirements-analysis, ux-research | `foker/project/PROJECT.md` |
| `foker-ux-designer` | Navegación, tokens, layouts, prototipo | standard | ui-design, design-system, responsive-design, accessibility | `foker/project/design/**` |
| `foker-architect` | Stack, módulos, API, datos, ADRs | advanced | architecture-design, api-design | `foker/project/ARCHITECTURE.md`, `docs/adr/**` |
| `foker-frontend` | Componentes, páginas, estados, a11y | standard | frontend-development, react-component, next-route, accessibility | alcance de la tarea |
| `foker-backend` | API, lógica, auth, validación | standard | backend-development, api-design, secure-form, secure-coding | alcance de la tarea |
| `foker-database` | Esquemas, migraciones, índices | standard | database-design | alcance de la tarea |
| `foker-qa` | Tests unit/integración/E2E, huecos de cobertura | standard | write-tests, integration-testing, e2e-testing, regression-testing, debugging | tests |
| `foker-security` | Amenazas, ASVS, secretos, dependencias | advanced | threat-modeling, secure-coding, asvs-l2-review, dependency-audit, secrets-management, vulnerability-remediation | correcciones acotadas |
| `foker-lifecycle` | Salud técnica continua y triage en tareas `Fxx` | standard | dependency-audit, code-review, regression-testing, release-management | informes |

Comunicación: el orquestador entrega a cada subagente un **brief** (`foker autofoker claim`): id,
objetivo, alcance, `task_id` de Foker, skills, secciones `--spec`, criterios y modelo asignado. El
subagente responde con `foker_task_submit`; su resultado estructurado es la evidencia del ledger, no
un resumen en lenguaje natural.

Ningún agente se aprueba a sí mismo: los gates G1–G5 son externos; QA y Security trabajan en tareas
distintas de las que revisan; Reviewer y Lifecycle son consultivos y su juicio no cambia estados.

## 7. Model Router

Entrada: características de la tarea → salida: nivel requerido y modelo concreto (si hay catálogo).

1. **Clasificación** (`classifyTask`): tipo (`docs`, `test`, `fix`, `component`, `feature`,
   `refactor`, `architecture`, `security`, `orchestration`), tamaño del alcance, riesgo (auth, datos,
   pagos, migraciones, seguridad), dependencias, intento actual y contexto estimado.
2. **Nivel**: puntuación → `economy`/`standard`/`advanced`/`frontier`; el nivel mínimo del rol actúa
   como suelo; `preference: quality` sube un nivel las tareas de riesgo; cada reintento fallido escala
   un nivel hasta `escalation.max_escalations`.
3. **Selección**: el modelo más barato del catálogo con nivel ≥ requerido que esté habilitado
   (proveedor activo), autorizado (`authorized: true`), disponible (sin enfriamiento por error o
   límite), con las capacidades y el contexto necesarios. Coste desconocido = se ordena por nivel.
4. **Preferencias**: `agents.<rol>` en `models.yaml` fija el modelo del rol si es elegible; si no, se
   registra el motivo y se usa la cadena `fallback`.
5. **Presupuesto**: si el gasto registrado más la estimación supera `budget`, la decisión es
   `blocked: budget` y requiere intervención humana. Nunca se baja de nivel para ahorrar.
6. **Registro**: cada decisión se añade a `router.jsonl` con sus razones.

Aplicación en el anfitrión (capacidades distinguidas, no supuestas):

| Anfitrión | Modelo por subagente | Cómo lo aplica Foker | Verificación |
|---|---|---|---|
| Claude Code | sí (frontmatter `model` del subagente) | `foker sync` escribe `model:` desde `host_ids.claude-code` y `effort:`; `delegation` indica si hay que pasar un alias en la llamada (ADR-057) | documentado; formato validado con `claude plugin validate --strict`; ejecución real pendiente FKR-070 |
| Codex | sí (capa de config del agente, clave `model`) | `model = "…"` en `.codex/agents/<rol>.toml` | documentado; pendiente FKR-070 |
| OpenCode | sí (`model: proveedor/modelo` del agente) | `model:` en `.opencode/agents/<rol>.md` | documentado; pendiente FKR-070 |
| Antigravity | no por regla | sin cambios; binding `manual` | — |
| Devin | no verificado | sin adaptador; binding `manual` (el brief indica el nivel) | no verificado |

Sin binding para un nivel, el adaptador no escribe `model` y el subagente hereda el de la sesión
(`binding: "inherit"`). Foker no cambia de modelo en caliente: si el anfitrión no lo permite, el
brief indica el modelo recomendado y la persona u orquestador decide.

## 8. Workflow Engine

- **Estado** validado por esquema, escrito de forma atómica bajo lock (`withLock` del engine).
- **DAG**: cada elemento tiene `deps`; `next` devuelve los listos cuyas dependencias están `done`.
- **Concurrencia**: dos elementos no se entregan a la vez si sus alcances se solapan
  (`scopesOverlap`: prefijo literal de globs, conservador). Además el `TaskStore` limita tareas activas.
- **Aislamiento**: cada elemento crea su propia tarea Foker con alcance acotado; G1 rechaza cambios fuera.
- **Reintentos**: los gobierna la FSM de Foker (`max_attempts`); en `FAILED` Autofoker reabre el
  elemento con nivel escalado hasta `escalation.max_escalations` y después lo marca `blocked` para el orquestador.
- **Reanudación** (`--resume`): `reconcile` lee el ledger: `COMPLETED` → `done` (guarda hash de
  evidencia); `FAILED` → reintento escalado o `blocked`; `AWAITING_APPROVAL`/`BLOCKED` → `blocked`;
  `CANCELLED` → vuelve a `pending`. Lo hecho no se repite.
- **Plan nuevo** (`--plan` otra vez): el plan nuevo decide dependencias y pruebas; el estado solo aporta lo hecho, lo
  pausado y lo que pidió la persona ([ADR-079](../adr/ADR-079-a-new-plan-over-a-run.md)).
- **Gate de diseño**: las tareas de interfaz dependen de `D02` (aprobación). En modo guiado aprueba la
  persona (`foker autofoker approve-design`, TTY); en `--full` aprueba el gate determinista: prototipo
  presente, una página por ruta y contraste WCAG AA de los tokens.

## 9. Autonomía (`--full`) y acciones críticas

`--full` no relaja ningún gate. Cambia quién responde a las preguntas *no críticas* (defaults
documentados en PLAN.md). Siempre requieren a la persona:

- dependencias, lockfiles, rutas de aprobación y borrados fuera de alcance (`AWAITING_APPROVAL` de Foker);
- gasto, servicios de pago, publicación en producción, operaciones destructivas o irreversibles;
- credenciales o sistemas externos no autorizados (las rutas de secretos están denegadas en el anfitrión);
- cambios fuera del alcance aprobado (`BLOCKED` por G1 → `unblock` humano);
- superar el presupuesto del Model Router.

## 10. Lifecycle Agent y seguridad

`foker autofoker --audit` ejecuta los controles deterministas existentes y nada más:

| Control | Fuente | Severidad |
|---|---|---|
| Secretos en el árbol | `@foker/policy` `scanText` | critical |
| Dependencias | `checkDependenciesInRepo` (reglas offline, typosquatting, SBOM) | según regla |
| Seguridad estática | `foker validate --profile security` (requiere trust) | según hallazgo |
| Checks del perfil default | `foker validate` (requiere trust) | high si fallan |

Cada hallazgo se clasifica, se asocia a módulos (ruta) y genera un elemento `Fxx` asignado al agente
adecuado (secretos → security, dependencias → lifecycle, tests → qa…), con prueba de regresión
requerida. El hallazgo queda resuelto cuando su tarea está `COMPLETED` **y** una auditoría posterior ya
no lo encuentra; ambos hechos se registran en el informe. La auditoría LLM (Security Agent) es
consultiva y complementa, no sustituye, estos controles.

## 11. Eficiencia y benchmark

`foker autofoker bench` mide, para cada elemento del backlog, el contexto que Autofoker entrega
(rol + skills de la tarea + secciones de PROJECT.md elegidas por `selectRequirements`) frente a un
flujo de referencia que entrega a cada agente todos los roles, todas las skills y todos los
documentos del proyecto. Mide bytes reales; los tokens se calculan con el estimador de Foker
(bytes·5/16, el mismo de los packs) y se etiquetan como estimación. Los tokens y costes reales solo
existen en `usage.jsonl`, informados por el anfitrión.

## 12. Estado de implementación

| Fase | Estado | Notas |
|---|---|---|
| 1 Auditoría y arquitectura | hecho | este documento, ADR-043 |
| 2 Motor de orquestación | hecho | estado, DAG, locks, reconcile, eventos |
| 3 Agentes y skills | hecho | 10 roles, skills nuevas, carga por tarea |
| 4 Model Router | hecho | catálogo, niveles, presupuesto, fallback, registro |
| 5 `/autofoker` interactivo | hecho | entrevista TTY o respuestas del orquestador; documentos |
| 6 Diseño y desarrollo | hecho (parte determinista) | prototipo generado; desarrollo lo ejecutan los subagentes del anfitrión |
| 7 Lifecycle y seguridad | hecho (parte determinista) | auditoría → tareas `Fxx` → verificación |
| 8 Modo autónomo | hecho (motor) | el bucle lo conduce el orquestador del anfitrión |
| 9 Compatibilidad y benchmarks | parcial | bindings de modelo en Claude Code/Codex/OpenCode; ejecución real pendiente FKR-070; Devin sin adaptador |

Pendiente y fuera de alcance de esta entrega: herramientas MCP dedicadas de Autofoker (hoy se usa la
CLI), verificación en anfitriones reales, y precios de modelos (los aporta la persona en el catálogo).
