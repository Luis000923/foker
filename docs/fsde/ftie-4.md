# FTIE-4 · Approval & Commit Integrity Engine

**Estado:** cerrado en `4e38b94`. Tarea `tsk_01M9DYWVE7FWSZJGWKW91P9SD4` (base `acb0afa`, FTIE-3).
Diseño de partida: [ftie.md §5.7–5.8](ftie.md). Decisiones vigentes: [ADR-048](../adr/ADR-048-ftie-integridad-transaccional.md).
Benchmark: [../benchmarks/ftie-4.md](../benchmarks/ftie-4.md). Reproducción: [evidence/ftie-4-repro.md](evidence/ftie-4-repro.md).

## 1. Alcance

Cubre lo que FTIE-3 dejó pendiente de FSDE-P0-02:

- **R1:** aprobar contenido distinto del validado.
- **R5:** commitear contenido que no está vinculado a la evidencia.
- **Regresión del cierre de FTIE-3:** 45 cambios previos a `begin` quedaron fuera de los gates.

Componentes:

| Componente | Código |
|---|---|
| Baseline Integrity Gate | `packages/engine/src/integrity/baseline-gate.ts`, `tasks/gates.ts` |
| Approval Integrity Gate | `packages/engine/src/integrity/approval.ts`, `tasks/index.ts` (`human`) |
| Máquina de estados | `packages/engine/src/tasks/fsm.ts`, `task.schema.json` |
| Commit Integrity Engine y attestation | `packages/engine/src/integrity/commit.ts`, `TaskStore.commit` |
| Verificador independiente | `packages/engine/src/integrity/verify-commit.ts` |
| CLI | `foker task begin --commit`, `foker task commit`, `foker commit verify` |

Fuera de alcance:

- FTIE-5 (no empezado).
- 6.1B y 6.1C (suspendidos).
- La activación de `enforced` (§15, requiere a la persona).
- La corrección de P2-08 y P2-09, que van en tareas independientes después de FTIE-4.

## 2. FSDE-P2-09 · Fallo intermitente del test MCP

Registrado en [problemas.md](problemas.md).

- **Síntoma.** En el intento 1 de la revalidación de FTIE-3 (`tsk_01M9DW3S1K2S7A72J49QN92Y4E`,
  REJECTED), el test «stdio de ejecución…» de `packages/mcp/test/execution.test.ts` falló tras unos
  31 s con `MCP cerrado en tools/call`. El intento 2, sobre el mismo árbol, pasó.
- **Evidencia conservada:**
  - del intento rechazado: `.foker/runs/ftie-3/reval/submit2.json` y `a1-r1-telemetry.json`;
  - del volcado del fallo: [evidence/p2-09-dump.txt](evidence/p2-09-dump.txt).

Investigación:

| Prueba | Resultado |
|---|---|
| Latencia por página sin carga | 5 ms |
| 16 núcleos saturados ×2 | 35 ms máx. |
| 80 ejecuciones aisladas y concurrentes | 0 fallos |
| Vía `foker exec test-ts` | 3 fallos en 18 ejecuciones |
| Sonda temporal (borrada) | capturó `FKR-INP-001 Offset fuera de línea` en la página 18 |
| Reproducción mínima con 1 ms de retraso | pierde todas las líneas y se cuelga; creando antes el iterador, no |

Causa confirmada en `readLog` (`packages/engine/src/exec/store.ts`):

- Crea `readline` y hace `await verifyRevision()` antes del `for await`.
- El iterador asíncrono de `readline` se crea perezosamente, así que las líneas emitidas durante ese
  `await` se pierden.
- Si se pierden todas, la iteración no termina. El cliente del test mata el servidor a los 30 s y se ve
  `MCP cerrado`.

Clasificación:

- **P2 de fiabilidad.** Afecta solo a la lectura de logs (`foker log`, salida de `foker exec`,
  `foker_log`). No interviene en gates, evidencia, autorización ni estado de tareas, así que FTIE-4 sigue
  adelante.
- El riesgo es que un log mostrado omita líneas en silencio.

Corrección propuesta, en una tarea independiente tras FTIE-4:

- Obtener `reader[Symbol.asyncIterator]()` antes del primer `await`.
- Añadir un test determinista que retrase la comprobación de revisión.
- No se suben timeouts, no se añaden reintentos y el test no se desactiva.

## 3. Baseline Integrity Gate

### 3.1 Conceptos

| Término | Significado en Foker |
|---|---|
| HEAD | Commit al que apunta `HEAD` en cada momento. Puede moverse durante la tarea |
| Baseline operativo | Snapshot del working tree en `begin` (`.foker/tasks/ID.baseline.json`). Sirve para el delta de la tarea |
| Baseline confiable | Commit de `begin` (`baseline.git_head`). Contenido ya integrado en la historia |
| Cambios preexistentes | Rutas sucias en `begin` (`baseline.dirty_files`) cuyo contenido difiere del baseline confiable |
| Cambios de la tarea | Diferencias entre el baseline operativo y el candidato |
| Previamente autorizados | Rutas aprobadas en este intento (`approvals` + `last_gates`). No incluye las de otras tareas |
| Pendientes de autorización | Cambios que exigen `approval_required` y aún no tienen aprobación |
| Árbol candidato completo | `candidate.tree` sellado: todo lo que entraría en el commit |

### 3.2 Defecto

`diffSinceBaseline` compara contra el baseline operativo, así que lo que ya estaba sucio en `begin`
no aparece en el delta.

- R8 (FTIE-2) solo cubría rutas protegidas y de aprobación.
- Una ruta fuera de alcance, un secreto o un cambio de dependencias preexistente no pasaba ni por scope
  ni por secret-scan, aunque sí entraba en el commit.
- Así se evaluó un delta vacío en el primer cierre de FTIE-3, con 45 cambios reales.

### 3.3 Estrategias evaluadas

| Estrategia | Ventaja | Problema |
|---|---|---|
| Rechazo inicial (`begin` falla con árbol sucio) | Simple y estricta | Impide el trabajo legítimo en curso y empuja a `git stash` o a commits fuera de Foker |
| Adopción explícita con flag | Visible | Si no se adopta, el cambio sigue fuera de los gates: la exclusión vuelve a ser posible |
| Asociación con tareas anteriores | Reutiliza autorizaciones | Exige identificar sin ambigüedad la tarea de origen. Una tarea completada sin commit no prueba que el contenido actual sea el aprobado |
| **Validación completa contra la referencia confiable** | Ningún cambio puede quedar fuera. Compatible con el trabajo en curso | Coste proporcional a los cambios previos (§11) |

### 3.4 Estrategia elegida

Validación completa contra el commit de `begin`, con adopción explícita y registrada. Se aplica en
`evaluate` (`gates.ts`) a toda entrada (CLI, MCP o API):

1. Para las rutas sucias en `begin`, la referencia es el commit de `begin`, no el snapshot operativo.
   - Una ruta revertida a su contenido confiable no cuenta.
   - Una ruta modificada antes y después de `begin` cuenta una sola vez.
2. `preexistingChanges` compara modo y oid Git de cada ruta sucia con el árbol del commit de `begin`.
   Lee del working tree o del snapshot aislado.
3. Esas rutas entran en el delta que ven scope, policy (protegidas, aprobación y dependencias) y
   secret-scan. `baselineText` usa siempre el commit de `begin` como texto anterior.
4. La evidencia sellada v2 las registra en `preexisting: { trusted_base, changes[] }`. Es un campo
   opcional: las evidencias anteriores siguen siendo válidas.

Nada se presume autorizado por haber sido modificado antes. Abrir la tarea después de editar no excluye
ningún archivo de los controles.

**Attribution (ADR-081, proposed).** A path outside the scope that was already changed at `begin` and is still the
same is not work of the task: the scope gate names it (`scope/preexisting-untouched`, a warning), leaves it out of
`changes[]` and does not refuse the task. Protected paths, required approvals and secrets are still checked in it, and
`preexisting` still records it. The baseline keeps its exact mode and content and its entries in the index and in
`HEAD`; if it changes after `begin`, or cannot be compared, the strict answer stays. With `commit_required` nothing
changes: that commit takes the whole tree, so earlier work outside the scope still blocks. A task that was refused by
its scope is not evaluated again until a file, the index, the scope, the approvals, the skill, the configuration or
the version of Foker change. Tasks with a mandatory commit and units of Autofoker are, and spend their attempts.

**What the disk does not show.** The snapshot of the tree compares contents. `git status` and the difference between
the commit of `begin` and `HEAD` add the rest: a version that is only in the index or in a later commit, a mode, and a
submodule or another repository inside this one that is at another commit. Secrets are also looked for in those
versions. In the scope, a version in the index that is not the one in the disk is named (`scope/index-differs`, a
warning), because the checks ran on the disk. What a build writes is still left out. When `git status` or that difference
fails, the task is not opened or judged: no answer is not the same as no changes.

Limits: inside a submodule only its commit and the contents of its files are compared. What is staged in it while its
disk stays the same, and the commit or the index of a submodule of that submodule, are not seen.

**Work that is gone.** When a file outside the scope had changes without a commit at `begin` and is now as in that
commit, the gate names it (`scope/preexisting-gone`, a warning). When no commit has the file and it is deleted, the
task waits for the approval of a person, as for any deletion outside the scope. The gate does not say who did it.

## 4. Approval Integrity Gate (R1)

`TaskStore.human('approve')` ejecuta `checkCandidateIntegrity` bajo el lock de la tarea, en legacy y en
enforced, antes de verificar la firma:

1. Estado `AWAITING_APPROVAL`.
2. Precondiciones del perfil (`taskSubject`): evidencia sellada y aislamiento `snapshot` en
   `standard` y `high`.
3. La evidencia v1 del último evento enlaza una v2 sellada íntegra (`loadSealed` sin problemas, mismo
   digest).
4. Esa evidencia es de esta tarea y de este intento, con resultado `AWAITING_APPROVAL` e integridad
   `sealed`.
5. `policy_digest`, `config_digest` y `commands_hash` actuales iguales a los sellados.
6. El manifiesto almacenado existe y nombra el mismo árbol.
7. Recaptura del working tree (`captureCandidate`): mismo árbol candidato y mismo `HEAD`.

La firma (FTIE-3) ya liga el intento, el árbol, el manifiesto y la evidencia al desafío. Su nonce,
expiración, nivel y revocación se siguen comprobando en `verifyAuthorization`.

Si la integridad falla (`content_changed`, `head_changed`, `config_changed`, `manifest_invalid`,
`evidence_invalid`, `evidence_unsealed`, `attempt_mismatch`):

- La tarea pasa a `RUNNING`, con el evento `approval_invalidated: <motivo>`.
- No se consume ningún intento.
- Se lanza el error y la aprobación no se registra.
- Volver al contenido anterior no reabre la espera: hay que revalidar con `task submit`, que genera una
  evidencia nueva. Un desafío firmado para la anterior falla con `subject_mismatch`.

Esto cambia un comportamiento observable. Antes, una configuración modificada tras el desafío daba
`config_changed` y la tarea seguía en `AWAITING_APPROVAL`; ahora vuelve a `RUNNING`. La prueba de FTIE-3
se ha actualizado.

## 5. Máquina de estados

Los estados nuevos `VALIDATED` y `APPROVED` son opt-in por tarea: `commit_required`, con `task begin
--commit`. Sin él, el comportamiento es el de FTIE-3. Así no se migran tareas existentes ni se rompe a
los clientes MCP actuales.

| Desde | A | Cuándo |
|---|---|---|
| RUNNING | VALIDATING | submit |
| VALIDATING | COMPLETED / **VALIDATED** | gates en verde (VALIDATED si `commit_required`) |
| VALIDATING | AWAITING_APPROVAL / REJECTED / BLOCKED | igual que antes |
| VALIDATING | RUNNING | evidencia `INVALIDATED` (contenido cambiado durante la validación) o interrupción |
| AWAITING_APPROVAL | COMPLETED / **APPROVED** | aprobación íntegra (APPROVED si `commit_required`) |
| AWAITING_APPROVAL | **RUNNING** | Approval Integrity Gate: invalidada |
| **VALIDATED / APPROVED** | COMPLETED | `task commit` con commit atestado |
| **VALIDATED / APPROVED** | RUNNING | el commit detecta contenido, HEAD o configuración distintos |
| VALIDATED / APPROVED | CANCELLED | cancelación |

Correspondencia con los estados pedidos:

- `INVALIDATED` no es un estado de tarea. Es el resultado sellado de una evidencia (FTIE-2) y el motivo
  `approval_invalidated` o `commit_invalidated` del evento que devuelve la tarea a `RUNNING`.
- `next_action` añade `commit`.

Contratos:

- `task.schema.json`:
  - estados `VALIDATED` y `APPROVED`;
  - `nextAction` `commit`;
  - campo `commit_required` en la tarea;
  - evento `commit` con sha, ref, padre, árbol, digest y ruta de la attestation.
- `evidence-v2.schema.json`: `preexisting` opcional.
- MCP: `foker_task_submit.next_action` admite `commit`. El catálogo no publica ninguna herramienta de
  commit (el commit es humano o de CI).

Todos los cambios son aditivos y los registros antiguos validan igual.

## 6. Commit Integrity Engine (R5)

`foker task commit ID --message M [--ack-hooks]` llama a `TaskStore.commit`. Todo ocurre bajo el lock de
la tarea, en el dominio:

1. Estado `VALIDATED` o `APPROVED`; si no, `FKR-TSK-002`.
2. `checkCandidateIntegrity` (§4). Si falla, la tarea vuelve a `RUNNING` (`commit_invalidated`) sin
   commit.
3. Precondiciones Git. Si falla una, se rechaza el commit y la tarea no cambia de estado:

   | Condición | Motivo |
   |---|---|
   | `HEAD` no es una rama simbólica `refs/heads/*` (detached) | `git_unsupported` |
   | Rama sin commits (unborn) | `git_unsupported` |
   | Merge, rebase, cherry-pick, revert o bisect en curso | `git_unsupported` |
   | Submódulo sucio (`submodule_dirty` en la evidencia) | `git_unsupported` |
   | Índice distinto del padre esperado y del árbol aprobado (staging parcial) | `partial_staging` |
   | Hooks de commit presentes sin `--ack-hooks` | `hooks_present` |
   | El árbol aprobado no está en la base de objetos | `manifest_invalid` |

4. `git commit-tree T -p P` con el mensaje de la persona más estos trailers. Los trailers `Foker-*`
   previos del mensaje se descartan porque los fija el motor:

   ```
   Foker-Task: ID
   Foker-Attempt: N
   Foker-Evidence: sha256:…
   ```

5. La attestation se escribe en `refs/notes/foker-attest` y en
   `.foker/runs/ID/N/commit/attestation.json`, antes de publicar la rama.
6. `git update-ref -m … refs/heads/R C P` hace de compare-and-swap. Si la rama se movió, falla con
   `head_changed` y no se reescribe nada.
7. El índice pasa a `C` (`read-tree` + `update-index --refresh`). Solo llega aquí si estaba igual a `P` o
   a `T`, así que no se pisa staging ajeno.
8. Evento `COMPLETED` (`committed`) con el bloque `commit`.

Interrupciones:

- **Después del paso 6:** el siguiente `task commit` detecta que `HEAD` es un commit con attestation de
  la misma tarea, intento, árbol, padre y evidencia, y digest canónico válido. Completa el ledger
  (`committed_recovered`) sin crear otro commit.
- **Antes del paso 6:** queda un commit y una nota inalcanzables, sin efecto. La siguiente ejecución crea
  un commit nuevo.

Garantías negativas:

- No hace `push` y no modifica remotos.
- No reescribe historial ni crea merges.
- No toca el working tree.

## 7. Compatibilidad con Git

| Aspecto | Comportamiento | Alternativas evaluadas |
|---|---|---|
| Hooks (`pre-commit`, `prepare-commit-msg`, `commit-msg`, `post-commit`, `reference-transaction`) | `commit-tree` y `update-ref` no ejecutan los de commit, y `git-io` neutraliza `core.hooksPath`. Para no saltarlos en silencio, se detectan con la configuración real (`rev-parse --git-path hooks`, respeta `core.hooksPath`) y se rechaza el commit. `--ack-hooks` lo permite y queda en la attestation (`hooks.present`, `executed: false`, `acknowledged: true`) | Ejecutarlos desde Foker: código del repositorio fuera de los checks y del trust, no se adopta sin decisión. Pedir a la persona `git hook run pre-commit` (Git ≥ 2.36) antes de `--ack-hooks`: recomendado. Los hooks locales no son frontera de seguridad: A5 los borra |
| Conventional Commits y commitlint | El mensaje es de la persona. Foker no lo valida. commitlint suele ir en `commit-msg`, así que lo cubre el gate de hooks | Validar en Foker: duplica configuración del proyecto |
| Firmas Git | `commit-tree` respeta `commit.gpgSign`, `gpg.format` (openpgp, ssh, x509) y la clave de la persona. La attestation registra `signed` y el verificador lo comprueba. El agente no obtiene acceso a claves | Forzar `-S`: depende de la configuración de la persona |
| Autor, committer y fechas | Igual que `git commit`: `user.*`, `GIT_AUTHOR_*` y `GIT_COMMITTER_*` del entorno de quien ejecuta el CLI | — |
| Mensajes | Obligatorio y no vacío. Se normalizan CRLF y se añaden los trailers | Plantillas (`commit.template`): no se aplican |
| Staging parcial | Rechazado (`partial_staging`). Se admite índice igual al padre o igual al árbol aprobado | Commitear el índice: no es lo validado. Reescribir el índice: altera el staging de la persona |
| Merge commits | No soportados: padre único. Merge en curso, rechazado | — |
| Worktrees | Soportados. `HEAD` es propio de cada worktree y el CAS protege la rama compartida. `repo_id` de la attestation es común a clones y worktrees | — |
| Ramas protegidas | Foker solo mueve la rama local. La protección remota es del hosting más CI (§9). No se configura ninguna | — |
| Commits fuera de Foker | Posibles: Foker no controla `git`. No tienen attestation y `foker commit verify --require` falla | Hook `pre-push` opcional: ayuda, no frontera |
| `amend`, `rebase` y squash | El commit nuevo no tiene attestation, o la tiene copiada (`notes.rewriteRef`) y falla porque nombra otro commit. Hay que revalidar y commitear con Foker | Re-atestar automáticamente: firmaría contenido no validado |
| Repos SHA-256 | Soportados (`object_format` en la attestation) | — |

## 8. Commit Attestation

Formato `foker.commit-attestation/1`: JSON canónico (claves ordenadas). `attestation_digest` es el
SHA-256 del cuerpo sin ese campo. Campos:

- Commit: `commit`, `tree`, `parent`, `ref`, `object_format`, `repo_id`.
- Tarea: `task_id`, `attempt`.
- Evidencia: `evidence_ref`, `evidence_digest` (evidencia estable sellada v2), `manifest_digest`,
  `mode`.
- Configuración: `policy_digest`, `config_digest`, `commands_hash`.
- Verificador: `verifier` (nombre, versión y `build_digest` del motor que validó).
- Autorización:
  - `level`: `none` sin aprobación; `L0`/`L1` declarativa; `L2` firmada.
  - `authorization`: actor, fecha, digests del desafío y de la firma, identidad, huella y ruta del
    desafío firmado.
- Git: `hooks`, `signed`.

Publicación y recuperación:

- La nota vive en `refs/notes/foker-attest`. Git no empuja ni trae notas por defecto:

  ```
  git push origin refs/notes/foker-attest
  git fetch origin refs/notes/foker-attest:refs/notes/foker-attest
  ```

- Una nota que falta, está mal formada, nombra otro commit o tiene un digest incorrecto hace fallar la
  verificación con `--require`.
- La copia en `.foker/runs` permite al autor reconstruir la nota. No se publica, porque `.foker/` no
  está versionado.

Alternativas evaluadas:

- **Trailers solamente:** no caben digests de política ni la autorización completa.
- **Archivo versionado en el commit:** cambia el árbol aprobado.
- **in-toto Statement con DSSE:** formato estándar, pero exige una firma de máquina que Foker no tiene
  sin una identidad de CI. Queda como evolución: el cuerpo actual se puede envolver sin pérdida.

## 9. Verificador independiente y CI

`foker commit verify [REV] [--require]` (`verifyCommit`) no lee TaskStore ni el ledger.

Siempre comprueba:

- formato y digest canónico de la attestation;
- que la attestation nombra el commit;
- árbol y padre único;
- trailers;
- `repo_id`;
- la bandera de firma Git.

Si hay datos locales, comprueba además:

- **Evidencia sellada** (`.foker/runs`): íntegra, con el mismo digest, tarea, intento, árbol,
  manifiesto, padre y resultado esperado.
- **Autorización L2:** el desafío guardado corresponde a los digests y a la tarea, intento, árbol y
  manifiesto. La firma SSHSIG se verifica con la identidad del registro.
  - Una identidad revocada antes de la aprobación es un fallo.
  - Una revocada después se acepta, porque la firma era válida cuando se usó, y se indica en el
    detalle.

Si no hay datos locales, esas comprobaciones salen como `unavailable`, no como `pass`. Salida: `verified`,
`failed` o `unattested` (sin nota y sin `--require`).

Integración CI evaluada, sin configurar:

- Un job en la rama protegida trae las notas y recorre el rango del PR:

  ```
  git rev-list base..head | xargs -n1 foker commit verify --require
  ```

- En CI la evidencia local no existe, así que ese nivel prueba el vínculo commit ↔ attestation ↔ árbol,
  no la validación.
- Para un nivel más alto, el CI puede:
  - volver a ejecutar `foker task submit`-equivalente sobre el árbol (`foker snapshot` + checks);
  - o recibir la evidencia sellada como artefacto.
- La raíz de confianza del CI debe ser `allowed_signers` y el ancla leídos de la rama protegida, nunca
  del PR.
- Los squash merges del hosting crean commits sin attestation: la política de la rama debe usar
  merge-commit, fast-forward o rebase verificado.

## 10. Pruebas adversariales

| Caso | Prueba |
|---|---|
| Regresión FTIE-3: 45 cambios previos a begin | `ftie4.test.ts` · Baseline 1, repro R1/B |
| Cambio previo fuera de alcance, protegido o de aprobación | `ftie4.test.ts` · Baseline 2–4 |
| Ruta sucia revertida a su contenido confiable | `ftie4.test.ts` · Baseline 5 |
| Modificación tras submit y aprobación invalidada | `ftie4.test.ts` · Approval 1–2, repro R1 |
| HEAD cambiado tras validar | `ftie4.test.ts` · Approval 3 y Commit 5 |
| Evidencia sellada alterada (aprobar y verificar) | `ftie4.test.ts` · Approval 4 y Commit 12 |
| Política o configuración cambiada (enforced) | `authz.test.ts` · «otro repositorio…» |
| Aprobación de un intento antiguo | `authz.test.ts` · `subject_mismatch` y desafío anterior |
| Modificación tras aprobar y antes del commit | `ftie4.test.ts` · Commit 4, repro R5/C |
| Rama movida de forma concurrente | `ftie4.test.ts` · Commit 5 |
| Staging parcial y staging igual al árbol | `ftie4.test.ts` · Commit 6–7 |
| Hooks presentes | `ftie4.test.ts` · Commit 8 |
| Merge en curso y HEAD desacoplado | `ftie4.test.ts` · Commit 9 |
| Interrupción tras `update-ref` | `ftie4.test.ts` · Commit 10 |
| Attestation ausente, alterada o trasplantada; commit fuera de Foker | `ftie4.test.ts` · Commit 11, repro R5 |
| Symlinks, binarios y permisos | `ftie4.test.ts` · Commit 13 |
| Submódulo sucio | `ftie4.test.ts` · Commit 14 |
| L2 → APPROVED → commit; revocación posterior; desafío alterado | `authz.test.ts` · «FTIE-4: aprobación L2…» |
| Llamadas directas a la API | todas las pruebas usan `TaskStore` y `submitTask` directamente, sin CLI |
| Legacy frente a enforced | `ftie4.test.ts` (legacy) y `authz.test.ts` (enforced) |

## 11. Reproducción y benchmark

- `node scripts/ftie-repro.ts`:
  - R1, R5, R1/B y R5/C ya no se reproducen;
  - R3c, R4 y R7 siguen en `legacy` y están cerrados en `enforced` (FTIE-3).
  - Tabla en [evidence/ftie-4-repro.md](evidence/ftie-4-repro.md).
- `node scripts/bench-ftie4.ts`: resultados en [../benchmarks/ftie-4.md](../benchmarks/ftie-4.md).
  - Approve, commit y verify cuestan entre 30 y 200 ms.
  - El gate de baseline cuesta en proporción a los cambios previos: con 450, el submit tarda 2,9 s,
    porque cada cambio pasa por secret-scan y por la lectura de su versión confiable.

## 12. Presupuesto MCP

Registro de saturación:

- Tras FTIE-3, `tools/list` medía 8995 tokens sobre un límite de 9000 (`packages/schemas/test/wire.test.ts`).
- Añadir `VALIDATED`, `APPROVED` y `commit` lo llevaba a 9056 tokens. El enum de estados se expande en
  las salidas de `task_get`, `task_cancel`, `task_submit` y `status`.

Alternativas evaluadas, sin subir el límite:

| Alternativa | Ahorro estimado | Riesgo |
|---|---|---|
| Separar catálogos (ejecución frente a contexto) | alto | Cambia la integración de clientes; mejor en un incremento propio |
| Respuestas compactas y referencias recuperables (`foker_task_get` resumido + ref) | medio | Contrato nuevo |
| **Quitar metadatos redundantes de las salidas** (cotas de validación) | ~266 tokens | Ninguno: el servidor valida con el esquema completo y la entrada no cambia |
| Contratos públicos mínimos (no publicar la salida completa del registro) | alto | Los agentes pierden tipado de salida |
| Descubrimiento progresivo | alto | Soporte desigual en los clientes |

Aplicado en FTIE-4: el último cambio de la tabla.

- `wireSchema` elimina `minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `maxItems` y `format`
  de los esquemas de salida publicados.
- No se elimina ninguna información de autorización, y los esquemas de entrada siguen intactos.
- Resultado: 8790 tokens (−205 sobre FTIE-3, con los estados nuevos incluidos).

El objetivo experimental de ≤7200 tokens queda para un incremento posterior, probablemente con catálogos
separados y respuestas compactas. No se hace un refactor amplio en FTIE-4.

## 13. FSDE-P3-05 · Corpus ampliado

`scripts/eval-p3-05.ts` añade un conjunto independiente de 22 muestras.

- Se construyó después de fijar la propuesta, con lenguajes y sintaxis no usados al diseñarla: TOML,
  INI, properties, Go, Ruby, Kotlin, C#, Dockerfile, Terraform, shell, Actions y Rust.
- Limitación: no es un corpus real.

| Conjunto | Variante | Recall | FP | Falsos negativos |
|---|---|---|---|---|
| Diseño | actual | 0,923 | 7/18 | `pos-env-upper` |
| Diseño | propuesta | 0,923 | 0/18 | `pos-env-upper` |
| Diseño | propuesta + prefijo | 1,000 | 3/18 | — |
| Independiente | actual | 0,714 | 2/7 | `ho-snake-env` `ho-snake-ts` `ho-suffix` `ho-url` |
| Independiente | propuesta | 0,714 | 0/7 | ídem |
| Independiente | propuesta + prefijo | 0,857 | 0/7 | `ho-suffix` `ho-url` |
| Total | actual | 0,815 | 9/25 | 5 |
| Total | propuesta | 0,815 | 0/25 | 5 |
| Total | propuesta + prefijo | 0,926 | 3/25 | 2 |

- **Falso negativo de `DB_PASSWORD`.**
  - `\b(?:password|…)` no ve un límite de palabra entre `_` y la palabra clave, porque `_` es un carácter
    de palabra.
  - Por eso no detecta `DB_PASSWORD=…`, `GITHUB_TOKEN = "…"` ni `API_KEY` con prefijo.
  - La variante `(?<![A-Za-z0-9])(?:[A-Za-z0-9]+_)?(?:password|…)` los recupera.
  - Coste: vuelve a marcar 3 marcadores de posición del conjunto de diseño (`changeme`, valores de
    ejemplo y un fixture de baja entropía). Hay que combinarla con un filtro de marcadores o de entropía
    antes de proponerla.
- **Fuera del alcance de las dos variantes:**
  - claves con sufijo (`AWS_SECRET_KEY:`), porque la palabra clave no va seguida de `:` o `=`;
  - contraseñas en URLs de conexión.
  - Para estos casos se necesita otra regla.
- **Regresiones:** la propuesta contextual no pierde ningún verdadero positivo en ningún conjunto.

La política protegida no se ha modificado. El diff de [ftie-3.md §17](ftie-3.md) sigue pendiente de
autorización. La evidencia (sin textos de muestra) está en [evidence/p3-05-eval.json](evidence/p3-05-eval.json).

## 14. FSDE-P2-08

Sigue autorizado como tarea independiente, que se abre después de cerrar FTIE-4: corregir los 4 scripts
que dependen de `dist/` y demostrar que un checkout limpio valida, sin refactor general del build.
Propuesta en [ftie-3.md §18](ftie-3.md). No se ha mezclado con FTIE-4.

## 15. Propuesta de activación (requiere aprobación humana)

En este repositorio no se ha cambiado nada:

- `foker.config.yaml` no se ha modificado;
- no hay registro ni ancla;
- no se ha ejecutado ningún `foker trust`.

Diff propuesto:

```diff
 validation:
+  isolation:
+    mode: snapshot
   profiles:
@@
+authorization:
+  anchor: sha256:<digest del génesis>
```

Procedimiento, en el terminal de la persona y con sus claves:

1. Génesis del registro con una identidad `policy_admin` y otra `approver` (`foker auth challenge
   registry.genesis …`, `foker auth sign`, `foker auth apply`). Imprime el ancla.
2. Editar `foker.config.yaml` con el diff y commitearlo. Desde FTIE-4 puede hacerse con `foker task begin
   --commit` → submit → approve firmado → `foker task commit`.
3. Trust firmado (`foker auth challenge trust.grant`, firmar, `foker trust --authorization …`).
4. Comprobar con `foker auth status`, `foker auth doctor` y `foker commit verify HEAD --require`.
5. Opcional: `git push origin refs/notes/foker-attest` y el job de CI de §9.

Niveles:

- Perfil `standard`: L2 para `task.approve`, `task.unblock`, `trust.grant` y cambios de registro; L1
  para rechazar.
- Perfil `high`: añade FIDO2 con verificación de usuario (`ed25519-sk` con `verify-required`).

Raíz de confianza y quién puede modificarla:

| Elemento | Dónde vive | Quién lo cambia |
|---|---|---|
| Ancla del registro | `authorization.anchor` en `foker.config.yaml` (protegido) y ancla de usuario en `~/.config/foker` | La persona, con un commit aprobado |
| Registro de identidades | Cadena firmada en el directorio común de Git | `policy_admin` con firma L2. La revocación también la puede firmar `approver` |
| Trust de comandos | `~/.config/foker/trust.json` con autorización firmada | Persona con identidad registrada. MCP nunca |
| Claves privadas | Fuera del repositorio (`~/.ssh` o llave FIDO2) | Solo la persona. El agente no tiene acceso |
| CI | `allowed_signers` y ancla leídos de la rama protegida | Revisores de la rama protegida |

## 16. Desviaciones respecto a ftie.md §5.7–5.8

- `APPROVED` y `VALIDATED` son opt-in (`commit_required`), no obligatorios. Así se conserva la
  compatibilidad de clientes y tareas existentes.
- Un commit desde `VALIDATED` sin aprobación previa no exige una firma `task.commit`: el nivel queda
  `none` en la attestation. Añadir la operación `task.commit` al modelo de autorización es una mejora
  pendiente.
- Trailers:
  - incluidos: `Foker-Task`, `Foker-Attempt`, `Foker-Evidence`;
  - no incluidos: `Foker-Approval` y `Foker-Events`. Su información está en la attestation.
- La nota usa `refs/notes/foker-attest` en lugar de `refs/notes/foker` y no es un in-toto Statement
  (§8).
- `events_head` (ftie.md §5.7, punto 8) no se compara en el gate. El ledger ya se encadena con
  `prev_hash` y el desafío liga la revisión de la evidencia.

## 17. Límites conocidos

- En `legacy` la aprobación sigue siendo declarativa (R3c, R4 y R7). La integridad de contenido sí se
  aplica en legacy.
- Los hooks no se ejecutan. Con `--ack-hooks` la persona asume ejecutarlos por su cuenta.
- La attestation no está firmada por una identidad de máquina.
- La autenticidad de un commit con nivel `none` descansa en la evidencia local y en la cadena del ledger.
- Coste del gate de baseline con muchos cambios previos (§11).
