# Agentes y tareas

Un rol es una definición, no un proceso de Foker (FOKER-SPEC §12, ADR-011). El anfitrión ejecuta
el LLM y sus subagentes; Foker guarda estado y evidencia por `task_id`.

| Rol | Estado y responsabilidad |
|---|---|
| Implementer | MVP: `roles/implementer.md`; begin → context → editar → check → submit. No aprueba. |
| Reviewer | MVP consultivo: `roles/reviewer.md`; lectura del diff, reglas y skill; comentarios Markdown. Su juicio no es gate ni cambia estados. |
| Validation | MVP determinista: `packages/engine/src/tasks/gates.ts`; ejecuta checks confiados y registra evidencia. No es LLM. |
| Planner | Cubierto por Autofoker (ADR-043): `foker-product-manager` y el planificador determinista de `@foker/autofoker` generan PLAN.md y BACKLOG.md. |
| Architect | Cubierto por Autofoker (ADR-043): `roles/foker-architect.md` refina `foker/project/ARCHITECTURE.md` (tarea A01). |

Autofoker añade diez roles con nivel mínimo de modelo (`tier`) y skills bajo demanda: `foker-orchestrator`,
`foker-product-manager`, `foker-ux-designer`, `foker-architect`, `foker-frontend`, `foker-backend`,
`foker-database`, `foker-qa`, `foker-security` y `foker-lifecycle`. Cada uno trabaja sobre una tarea
Foker con alcance propio y solo cuenta como hecho con COMPLETED y evidencia. Developer Commands
(ADR-044) añade `foker-analyst` (solo lectura), `foker-debugger` y `foker-docs-writer`. El modo multiagente
experimental (ADR-054) añade `foker-reader` y `foker-explorer`, ambos de solo lectura y nivel economy. Todo rol
declara nivel, y ningún rol que escribe es economy ([ADR-057](adr/ADR-057-anthropic-5-6-agents.md)). Ver
[Developer Commands](dev-commands/README.md), [Autofoker](autofoker/README.md) y [su arquitectura](autofoker/ARCHITECTURE.md).

Sync exporta los roles MVP y los de Autofoker: subagentes en Claude Code/OpenCode/Codex y reglas en Antigravity.
Su comportamiento real depende del anfitrión: **PENDIENTE FKR-070**, ver [integraciones](integrations/README.md).
Codex registra `config_file` por rol en `.codex/config.toml` y genera instrucciones TOML
en `.codex/agents/`. El anfitrión decide cuándo delegar; la ejecución real de estos roles
sigue pendiente de verificación. Ninguna clave API de IA es obligatoria.
El handoff usa `task_id` y ledger, no memoria privada del agente.

## Máquina de estados

`packages/engine/src/tasks/fsm.ts` define las transiciones. Begin del MVP exige alcance y crea RUNNING;
PENDING/PLANNED están representados, pero planificación/claim quedan para V0.2.

```mermaid
stateDiagram-v2
  [*] --> RUNNING: begin con alcance
  PENDING --> PLANNED: reservado V0.2
  PLANNED --> RUNNING: claim reservado V0.2
  RUNNING --> VALIDATING: submit
  RUNNING --> BLOCKED: lease sin actividad 4 h
  VALIDATING --> COMPLETED: gates pasan
  VALIDATING --> REJECTED: fallo recuperable
  VALIDATING --> AWAITING_APPROVAL: aprobación pendiente
  VALIDATING --> BLOCKED: política o infraestructura
  REJECTED --> RUNNING: quedan intentos
  REJECTED --> FAILED: intentos agotados
  AWAITING_APPROVAL --> COMPLETED: approve humano
  AWAITING_APPROVAL --> REJECTED: reject humano
  BLOCKED --> RUNNING: unblock humano
  PENDING --> CANCELLED
  PLANNED --> CANCELLED
  RUNNING --> CANCELLED
  REJECTED --> CANCELLED
  AWAITING_APPROVAL --> CANCELLED
  BLOCKED --> CANCELLED
  COMPLETED --> [*]
  FAILED --> [*]
  CANCELLED --> [*]
```

## Qué significa COMPLETED

REQ-TSK-001 se evalúa sobre el árbol al enviar la tarea, con baseline autenticado:

| Gate | Condición implementada |
|---|---|
| G1 scope | Cambios dentro de scope y permisos de skill. Los borrados fuera de alcance pueden requerir aprobación; otros cambios fuera fallan. |
| G2 policy | Sin rutas protegidas ni secretos detectados; dependencias, lockfiles y rutas de aprobación requieren humano. Rutas protegidas o secretos bloquean. |
| G3 map | Refresco sin error y ningún archivo cambiado con parseStatus failed. No equivale a typecheck: partial no falla por sí solo. |
| G4 checks | Todos los checks declarados por el perfil pasan dentro del timeout. |
| G5 skill | Checks de la skill pasan; sin skill se registra skipped. |

Además, se escribe evidencia inmutable y se enlaza su hash en el evento. AWAITING_APPROVAL requiere
que no haya fallos ni bloqueos; approve humano completa la tarea con evidencia aprobada, sin volver
a ejecutar checks. Para comprobar el árbol actual usa `foker task verify <id>`: reevalúa y compara
la evidencia, sin modificar la tarea. COMPLETED no garantiza ausencia de vulnerabilidades desconocidas.

## Reintentos

Default: 3 intentos, configurable 1–5. REJECTED es transitorio: genera evento y prepara RUNNING
con intento incrementado, o FAILED al agotar el máximo. Submit puede devolver REJECTED aunque
status ya muestre RUNNING. Los hallazgos guían la autocorrección.
Un proceso que no llegó a ejecutarse bloquea con FKR-VAL-004 sin consumir intento; un timeout
tras arrancar falla el check y consume intento. Unblock humano permite continuar y cambiar alcance.
El lease de 4 h se comprueba al leer/listar y antes de mutar. Más detalles de locks, baseline,
aprobaciones e integridad local: [tasks.md](tasks.md).
