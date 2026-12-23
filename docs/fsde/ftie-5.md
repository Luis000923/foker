# FTIE-5 · Coordinador transaccional, Lock Manager y persistencia durable

Tarea `tsk_01M9E4VSAH73YA5C36138HYC10`, base `89cda2f` (P2-11). Diseño previo en [ftie.md §5.9–5.11](ftie.md).
Benchmark: [../benchmarks/ftie-5.md](../benchmarks/ftie-5.md). Pruebas: `packages/engine/test/ftie5.test.ts`.

Cada afirmación lleva su tipo:
- **[P]**: garantía probada con una prueba automática;
- **[H]**: hipótesis o dependencia de la plataforma, sin prueba directa;
- **[L]**: límite conocido.

## 1. Matriz de invariantes

| # | Invariante | Mecanismo | Tipo |
|---|---|---|---|
| I1 | El ledger de una tarea es una cadena `prev_hash` íntegra tras cualquier interrupción | Journal de intención + recuperación (§3) | [P] 8 puntos de fallo |
| I2 | El registro (`ID.json`) y el ancla (`ID.integrity.json`) coinciden con el último evento | Roll-forward desde el journal | [P] |
| I3 | Una transición se aplica una sola vez, aunque dos procesos la intenten | Lock por tarea + verificación de estado bajo lock | [P] 2 approvers |
| I4 | Una tarea solo pasa a `COMPLETED` con commit si la rama contiene un commit atestado de esa tarea, intento, árbol, padre y evidencia | `locatePublished` (§6) | [P] |
| I5 | Ninguna interrupción ni recuperación crea, mueve o borra commits | La recuperación solo lee Git | [P] |
| I6 | Un desafío de autorización se consume como máximo una vez, también tras un corte | Marcador `O_EXCL`; nunca se borra | [P] 4 consumidores |
| I7 | Un lock vivo no se rompe; uno huérfano no bloquea indefinidamente | Lock Manager (§4) | [P] |
| I8 | Ante un estado no demostrable, nada avanza: se informa para intervención humana | `FKR-TSK-002 … requiere intervención humana` | [P] |
| I9 | `foker recover` es idempotente | Segunda ejecución sin acciones | [P] |
| I10 | Lo confirmado sobrevive a un corte de energía | `fsync` de archivo y directorio | [H] (§5) |

## 2. Coordinador: alternativas evaluadas

| Opción | Evaluación |
|---|---|
| WAL global del repositorio | Serializa tareas independientes. No aporta frente a un journal por tarea, porque las transiciones no cruzan tareas |
| **Journal de intención por tarea** (elegido) | Un archivo `ID.txn.json` con el evento, el registro y el ancla previstos. El punto de commit es el `append` del evento. Recuperación determinista por hash |
| Event sourcing puro (derivar el registro del ledger) | Correcto, pero cambia a todos los lectores de `ID.json`. Queda como dirección futura; el journal ya hace del ledger la fuente de verdad |
| OCC / CAS sobre el registro | Útil para la rama Git (ya se usa en `update-ref`). Para archivos no hay CAS atómico portable sin lock |
| Marcadores de recuperación | Usados para autorizaciones (`consuming` → `applied`/`aborted`) |
| Claves de idempotencia | `client_token` ya existe en `begin`. En las demás transiciones, la idempotencia sale del estado bajo lock: una segunda llamada encuentra el estado final y falla sin efecto |
| Base de datos (SQLite) | Descartada: dependencia nueva solo por conveniencia |

## 3. Journal del ledger

Escritura (`packages/engine/src/tasks/journal.ts`), bajo el lock de la tarea:

1. Se escribe `ID.txn.json` de forma durable (`wx`, `fsync`, directorio). Si ya existe, error humano.
2. Se añade el evento al ledger (`O_APPEND` + `fsync`). **Punto de commit.**
3. Se escriben el registro y el ancla, cada uno de forma atómica y durable.
4. Se borra el journal.

Recuperación (`recoverTaskJournal`, al tomar el lock de la tarea y en `foker recover`):

| Situación | Acción |
|---|---|
| Sin journal y ledger con línea final incompleta | Intervención humana (no hay con qué demostrar qué era) |
| Journal ilegible | Rollback (el paso 1 no terminó; el evento nunca se añadió) |
| Línea final incompleta que es prefijo del evento del journal | Se trunca y se sigue |
| Último evento = evento del journal (hash y número) | Roll-forward: registro y ancla |
| Último evento = anterior al del journal (`prev_hash`) | Rollback: se borra el journal |
| Cualquier otro caso | Intervención humana |

[P] `kill -9` en `task.after-intent`, `task.after-append`, `task.after-record`, `task.after-anchor`,
`durable.before-sync`, `durable.before-rename`, `durable.after-rename` y `lock.acquired`. En todos, la
recuperación converge a `AWAITING_APPROVAL` o a `COMPLETED`, con una sola transición y ledger íntegro.

## 4. Lock Manager

Propietario (`foker.lock/1`): `token`, `pid`, `host`, `boot_id` (`/proc/sys/kernel/random/boot_id`),
`start_time` (campo 22 de `/proc/<pid>/stat`) y `acquired_at`.

- **Adquisición.** Temporal + `link()`, que es atómico y no pisa un lock existente. Después, `fsync` del directorio.
- **Huérfano.** Solo con prueba positiva en el mismo host:
  - el `boot_id` cambió (reinicio);
  - el pid no existe;
  - el pid existe pero su `start_time` difiere (PID reutilizado).
- **Nunca se rompe:**
  - un lock antiguo pero vivo (la antigüedad no cuenta);
  - otro host (worktree en disco compartido);
  - un propietario ilegible o vacío. El error explica cómo revisarlo.
- **Recuperación sin carrera.** El huérfano se renombra a un nombre único y se compara con lo leído. Si
  otro proceso lo tomó entretanto, se restaura con `link()`.
- **Liberación.** Solo con el token propio. Si el token ya no coincide, error `FKR-VAL-003`.
- **Compatibilidad.** El formato FTIE-2 `{pid, host}` de `validate.lock` se acepta: pid muerto en el
  mismo host → huérfano; pid vivo → activo.
- **Espera.** Backoff de 5–50 ms con jitter hasta `waitMs` (10 s en el ledger; 0 en la validación).
- **Orden.** Siempre `validate.lock` → `tasks/ID.lock`. `begin.lock` y `registry.lock` no anidan con otros.
  No hay ciclos, así que no hay interbloqueo. [L] Sin cola FIFO: la inanición es improbable con el
  jitter, pero no está acotada.
- **[L]** Los locks son cooperativos: un proceso que ignora Foker (A5) no queda excluido.
- **[L]** No hay lock por worktree (previsto en ftie.md §5.10). `approve` y `commit` de tareas
  distintas pueden solaparse. La rama queda protegida por el CAS de `update-ref` y por la recaptura del
  árbol en el gate.
- **[L]** Sin `/proc` (macOS, Windows), `boot_id` y `start_time` son `null`. El propietario anota `started_ms`, la hora
  en que nació su proceso. Si el mismo propietario estorba un segundo, o al agotar la espera, se pregunta una vez al
  sistema (`ps` o PowerShell) cuándo se creó ese pid: si es posterior, el pid se ha reutilizado y el lock es huérfano.
  Si el sistema no responde, o el lock es de una versión anterior, el pid vivo se respeta.

## 5. Persistencia durable

`replaceFileDurable`: temporal `O_EXCL` 0600 → `fsync` → `rename` → `fsync` del directorio.
`appendDurable`: `O_APPEND` → `fsync`. La evidencia y los marcadores ya eran durables desde FTIE-2/3.

- **[P]** Torn records: una línea final incompleta se detecta (JSON inválido sin `\n`). Se trunca solo
  si es prefijo del evento del journal; si no, falla cerrado.
- **[P]** `kill -9` entre `fsync` y `rename`, y tras `rename`: el estado converge.
- **[H]** Resistencia a cortes de energía: depende de que el sistema de archivos respete `fsync` y el
  orden de `rename` (ext4 `data=ordered`, XFS, btrfs). No se ha probado con cortes reales ni con
  `dm-flakey`. No se declara resistencia frente a fallos físicos del almacenamiento ni frente a discos
  que mienten sobre el vaciado de su caché.
- **[L]** NFS y discos de red: `link()` y `fsync` tienen semánticas más débiles. No soportado.

## 6. Recuperación de commits interrumpidos

`commit()` publica en este orden: `commit-tree` → nota de attestation → copia local → `update-ref`
(CAS) → índice → evento `COMPLETED`. Puntos de fallo: `commit.after-commit-tree`, `commit.after-note` y
`commit.after-update-ref`.

| Pregunta del mandato | Respuesta | Tipo |
|---|---|---|
| `update-ref` hecho y proceso muerto antes de `COMPLETED` | La rama ya contiene el commit. `foker recover` (o el siguiente `task commit`) lo localiza en `parent..HEAD` como hijo directo del padre aprobado. Valida la attestation canónica: tarea, intento, árbol, padre, evidencia y digest. Registra `COMPLETED` con `committed_recovered` y el bloque `commit`. No crea otro commit, ni siquiera si la rama avanzó después | [P] |
| La attestation existe y el commit no está incorporado | Muerte antes de `update-ref`: la nota apunta a un objeto inalcanzable. Es inocua, porque ninguna rama la contiene y `commit verify` parte de un commit. La tarea sigue `VALIDATED`/`APPROVED`, y el siguiente `task commit` crea un commit nuevo (el anterior queda como objeto suelto). `foker recover` la lista en `orphan_attestations`. No se borra | [P] |
| El commit existe y la attestation falta | Un commit con los trailers de la tarea sin attestation válida es indistinguible de uno ajeno. `recover` y `task commit` fallan cerrados (intervención humana). La tarea no se completa, no se invalida y no se crea otro commit. `commit verify --require` lo rechaza | [P] |

Además, se corrigió un defecto de FTIE-4: `record()` descartaba el bloque `commit` del evento del
ledger, aunque el tipo lo declaraba. Ahora el evento `COMPLETED` conserva `sha`, `ref`, `parent`,
`tree` y la referencia de la attestation. [P]

[L] La búsqueda en `parent..HEAD` se limita a 1000 commits y a la rama actual. Si la persona cambió de
rama, el commit no se encuentra: `recover` no hace nada y la tarea sigue pendiente.

## 7. Consumo de autorizaciones

`consume()` (FTIE-3): marcador `consuming` (`O_EXCL`) → transición → `applied`/`aborted`. Puntos de fallo:
`authz.after-marker` y `authz.after-apply`.

- **[P]** Cuatro procesos consumen el mismo desafío: uno gana; tres reciben `replay`.
- **[P]** Corte con `consuming`: el desafío ya está gastado y nunca se reutiliza.
  - `foker recover` cierra el marcador bajo el lock de la tarea del desafío: `applied` si el ledger
    tiene un evento con ese `challenge_digest`, y `aborted` si no.
  - Nunca se borra el marcador. La persona firma un desafío nuevo.
- **[P]** Desafío no ligado a una tarea (`trust.*`, `registry.*`): queda `consuming` e indeterminado,
  sigue gastado y se informa en `human_required`.
- **Revocación durante la autorización.** Si `verifyAuthorization` pasa y el firmante se revoca antes de
  aplicar, la transición se aplica con la identidad vigente al verificar.
  - Es el mismo límite de FTIE-3: la verificación es un instante, no un intervalo.
  - [L] Sin prueba nueva en FTIE-5.
  - **Corrección (FTIE-6, caso A1):** «un instante» es inexacto. El registro se lee con `resolveAuthz`
    antes de tomar el lock de la tarea. La ventana va de esa lectura al evento del ledger e incluye la
    espera del lock (hasta `waitMs`, 10 s por defecto). Análisis en [ftie-6.md §5](ftie-6.md).
- **[L]** Marcador y ledger no son una transacción atómica conjunta. La reconciliación es posterior y
  conservadora: el ledger manda, y el marcador solo es informativo una vez que existe.

## 8. FSM consolidada

Sin estados nuevos. Transiciones añadidas por FTIE-5:

```text
VALIDATED | APPROVED ─recover (commit atestado ya publicado)─▶ COMPLETED [committed_recovered]
```

Las demás, en [ftie-4.md §5](ftie-4.md) y [ftie.md §5.9](ftie.md). La recuperación del journal no
crea transiciones: completa o descarta la que estaba en curso.

## 9. Revisión de garantías A–D (desviaciones de FTIE-4)

| | Desviación | Estado tras FTIE-5 |
|---|---|---|
| A | Commit desde `VALIDATED` con nivel `none` | Sin cambio. La recuperación conserva el nivel de la attestation. `task.commit` como operación firmada sigue pendiente (FTIE-6) |
| B | `--ack-hooks`: los hooks no se ejecutan | Sin cambio. La persona asume ejecutarlos. Documentado como límite, no como garantía |
| C | La attestation es declarativa (no firmada por máquina) y las autorizaciones son criptográficas | Sin cambio. La recuperación exige el digest canónico de la nota, pero eso prueba consistencia, no autoría |
| D | `commit_required` como opt-in del cliente | Sin cambio. Imponerlo desde la policy confiable es un cambio de `foker.config.yaml` que decide la persona |

## 10. Migración

- **Tareas legacy y ledgers antiguos.** Se leen igual. El journal solo aparece en transiciones nuevas, y
  un ledger sin journal ni línea incompleta no requiere nada.
- **Locks FTIE-2.** Se aceptan (§4). Los nuevos usan `foker.lock/1`. Un lock vacío o con esquema
  desconocido falla cerrado.
- **Evidencia v1/v2 y attestations.** Sin cambios de formato. No se reescriben.
- **Marcadores `consuming` previos a FTIE-5.** `foker recover` los reconcilia como en §7.
- **Esquemas.** Ningún cambio en `packages/schemas`: el journal y el informe de `recover` son internos
  (`foker.task-txn/1`, `foker.recovery/1`).

## 11. Interfaz

`foker recover [--dry-run] [--json]` ([cli.md](../cli.md)). Sale con código 6 si queda algo para
intervención humana. No hay herramienta MCP nueva: el presupuesto MCP no cambia.

## 12. Inyección de fallos

`FOKER_FAULT_INJECT=<punto>` termina el proceso con `SIGKILL` en ese punto. Solo lo usan las pruebas,
con repositorios, trust y desafíos sintéticos en temporales. Casos cubiertos:

- kill durante la escritura, antes y después del rename, y antes del `fsync`;
- tras el marcador de autorización y tras aplicar la transición;
- tras `commit-tree`, tras la nota y tras `update-ref`;
- locks huérfanos: pid muerto, PID reutilizado, reinicio, otro host, propietario desconocido y formato FTIE-2;
- concurrencia: dos approvers, dos committers y cuatro consumidores del mismo nonce;
- torn records con y sin journal;
- recuperación repetida.

**No cubiertos:**
- kill durante la validación: ya lo cubre `transaction.test.ts`, «validación interrumpida»;
- HEAD concurrente durante el commit: lo cubre FTIE-4 con el CAS;
- revocación durante authz (§7).

## 13. Plan de evaluación FTIE-6

Suite adversarial completa (ftie.md §7). Propuesta de orden:

1. Invertir todos los casos de `scripts/ftie-repro.ts`, con el protocolo 2 y en modo `enforced` sobre
   un fixture, nunca sobre este repositorio.
2. Pruebas de propiedades sobre el journal: secuencias aleatorias de transiciones con un kill en un
   punto aleatorio, y comprobar I1–I3 y I9.
3. Cortes de energía simulados con `dm-flakey` o una VM con escritura en caché descartable, para
   convertir I10 de [H] a [P] o documentar su límite.
4. `task.commit` como operación firmada (desviación A) y revocación durante el intervalo
   verificación–aplicación.
5. Lock por worktree y prueba de inanición con N competidores.
6. Medir el coste de `fsync` en otros sistemas de archivos (btrfs, XFS, tmpfs) y en disco de red.

## 14. Defectos registrados (no bloqueantes)

- **FTIE-4 · bloque `commit` ausente en el evento del ledger.** Corregido aquí.
- **Coste de `fsync`.** Un ciclo del ledger (begin + cancel) pasa de 12,6 a 38 ms p50 en ext4. Es
  aceptable, pero merece medirse en otros discos (FTIE-6).
- **`begin.lock`** entra en el diagnóstico de locks de `recover`. Es correcto, pero el informe no
  distingue su función.
- **Limitaciones de P2-11.** Trasladadas al backlog en [problemas.md](problemas.md).
