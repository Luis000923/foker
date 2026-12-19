# ADR-051 · Resolución determinista de bloqueos, preautorizaciones y entorno seguro

- **Estado**: Propuesta (issue #24, 2026-12-19). Implementada en la rama `feat/issue-24-autonomous-resolution`;
  pendiente de revisión de la persona propietaria.
- **Relacionadas**: ADR-043 (Autofoker), ADR-048 (FTIE, Approval Integrity Gate), ADR-050 (autorización
  firmada y raíz de confianza), [docs/resolution.md](../resolution.md).

## Contexto

En un ciclo de Autofoker, cada tarea que toca una ruta de `approval_required` o cambia dependencias queda en
`AWAITING_APPROVAL` y exige `foker task approve` aunque la persona ya haya aceptado ese mismo tipo de cambio
muchas veces. El agente tampoco sabe por qué está bloqueado sin leer la tarea, la evidencia y la política, y
gasta tokens deduciéndolo. Además, para entender el entorno el agente tiende a leer `.env`.

Restricciones: `task.approve` es una operación reservada a personas (`OPERATION_SPECS`), el agente no tiene
operaciones autorizables (`TYPE_OPERATIONS.agent = []`) y en `enforced` cada aprobación exige un desafío
firmado vinculado al candidato (ADR-050). No se cambia el protocolo criptográfico.

## Decisión

1. **Motor determinista, no agente.** `classifyBlockers` (función pura) clasifica cada bloqueo por causa,
   riesgo, reversibilidad y autoridad (`agent`, `grant`, `human`) y devuelve el siguiente comando y una
   huella BLAKE3 de sus entradas. Sin proveedor de IA, sin red, sin tokens.
2. **Preautorizaciones humanas.** Una persona crea, por TTY, una preautorización acotada
   (`foker approvals grant`): categorías `dependency_change` o `approval_path`, globs concretos, motivo,
   caducidad obligatoria (≤ 30 días) y usos opcionales. Se guarda fuera del workspace
   (`<config>/foker/approval-grants.json`, como `trust.json`), ligada a la raíz real del repositorio y al hash
   de `approval_required`, `protected_paths` y `secret_globs`. Un digest detecta ediciones de las condiciones.
3. **Lo que nunca se preautoriza**: borrados fuera de alcance, cambios anteriores a `begin`, rutas protegidas,
   rutas de secretos, secretos añadidos, baselines alteradas, hallazgos de seguridad de dependencias con
   severidad `error`, globs que equivalen a «todo» y cualquier bloqueo `BLOCKED` (el desbloqueo sigue siendo
   humano). MCP no puede crear preautorizaciones; revocar sí (reduce permisos).
4. **Aplicación.** `resolveTask` solo aprueba si *todos* los hallazgos están cubiertos. Repite la decisión
   bajo el lock de la tarea, consume los usos bajo el lock del almacén (orden task → grants), pasa la
   Approval Integrity Gate y registra la transición con actor `grant:<id>` y `assurance: L0`. El esquema
   `task#/$defs/actor` admite `grant:grt_<20>`; la aprobación nunca se presenta como humana.
5. **`enforced` queda fuera.** Con registro de autorización activo el motor no aprueba nada
   (`signature_required`): una firma no puede preautorizar un candidato futuro sin cambiar el protocolo.
6. **Ciclos.** Máximo 3 aprobaciones automáticas o invalidaciones por tarea (`loop_limit`), contadas bajo el
   lock de la tarea. Las aprobaciones `grant:` no se arrastran a intentos posteriores (`approvedPaths`).
   Solo se aprueba si los gates del registro coinciden con la última evidencia del ledger.
7. **MCP.** Una sola herramienta, `foker_task_resolve` (diagnóstico; `apply: true` aplica), para respetar
   el presupuesto de `tools/list` (ADR-030: 8.999 < 9.000 tokens).
8. **Trazabilidad.** Cada decisión, aplicada o no, se añade a `.foker/resolutions/<task_id>.jsonl`
   (`foker.resolution/1`: estado antes/después, resultado, motivo, preautorizaciones, huella, `tokens: 0`).
9. **Entorno seguro.** `describeEnv` (puro, en `@foker/policy`) produce nombre, tipo, formato y propósito de
   cada variable; los valores sensibles salen como `__FOKER_SECRET_<NOMBRE>__`. Clasificación fail-closed
   (ante duda, secreto). Los originales no se escriben nunca. Solo CLI (`foker env describe`): sin herramienta MCP, para no
   exponer la lectura de `.env` por el servidor ni crecer el catálogo. El escáner de secretos ignora el
   placeholder solo cuando es el valor completo.
10. **Autofoker** ejecuta `resolveTask` en `reconcile` antes de marcar un elemento como bloqueado y guarda la
   causa concreta y el comando en `blocked_reason`.

## Alternativas

1. *Agente de resolución con modelo*: consume tokens, no es reproducible y un agente no puede autorizarse a
   sí mismo. Descartada.
2. *Reutilizar aprobaciones por nombre de ruta entre tareas*: una aprobación de una tarea no expresa la
   intención de aprobar otras; sin caducidad ni alcance explícitos. Descartada.
3. *Guardar las preautorizaciones en `foker.config.yaml`*: el agente puede editar el workspace fuera de una
   tarea; la configuración del usuario fuera del repositorio sigue el precedente de `trust.json`.
4. *Preautorización firmada (L2) en `enforced`*: requiere un nuevo tipo de desafío sin candidato fijo;
   aplazada a una decisión propia.

## Consecuencias

- (+) Bloqueos repetitivos sin intervención: 10 → 1 intervenciones humanas en 10 tareas del benchmark.
- (+) El agente recibe el diagnóstico (~0,6 KB) en lugar de deducirlo de tarea y evidencia (~2,1 KB).
- (−) Como toda garantía L0/L1 local, un proceso del mismo usuario puede reescribir el almacén de forma
  coordinada (T13/T17). Quien necesite garantía fuerte usa `enforced`, donde el motor no aprueba.
- (−) La seudonimización no aísla: un agente con permiso de lectura del sistema de archivos puede abrir
  `.env`. Hay que denegar esa lectura en el anfitrión (p. ej. `permissions.deny` de Claude Code).
