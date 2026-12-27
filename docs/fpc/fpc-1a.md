# FPC-1A · Estabilización multiplataforma

- **Tarea:** `tsk_01M9N44JYA22A7FNVPBFNYBQP2` (`--commit`), base `fd1f7d7` (= `origin/main` el 2026-12-12).
- **CLI aprobado:** `~/.cache/foker-wt/fpc1a-closer-fd1f7d7` (worktree desacoplado en `fd1f7d7`, compilado
  con addon). No se reutilizó el de `e4a0839`.
- **Alcance:** conservar FPC-0, diagnosticar FPC-002, corregir el test de FPC-011, diseñar FPC-001 y
  analizar el CI del PR #7. Sin cambios de motor, protocolo, política, workflows ni protección de ramas.
- **Marcas:** [O] observado · [I] inferencia · [H] hipótesis · NOT_TESTED sin evidencia nativa.

## 1. Resultado

| Hallazgo | Estado |
|---|---|
| FPC-002 | **Defecto de integridad del motor FTIE demostrado** (latente desde FTIE-4). No corregido: espera decisión del PM (§2.6) |
| FPC-011 | Corregido en el test; motor sin cambios |
| FPC-001 | Diagnóstico y diseño mínimo (§4); sin implementación |
| CI del PR #7 | Explicado (§5); propuesta de checks obligatorios sin aplicar |

## 2. FPC-002 · Nota de attestation perdida en commits concurrentes

### 2.1 Ejecuciones fallidas [O]

El test es nuevo en `a61fdfa` (FTIE-6); no existía en `e4a0839`, así que el baseline verde no lo cubría.
El código de publicación de la nota es de FTIE-4.

| Run | Evento · commit | Runner (imagen) | Arch | Git | Node | Resultado | Fallo |
|---|---|---|---|---|---|---|---|
| 48931998370 | PR · `a61fdfa` | ubuntu-24.04 (contenedor `rust:1.98.0-bookworm`) | x64 | 2.39.5 | 22.14.0 | FAIL | `ftie6-git.test.ts:169:80`: `expected 'failed' to be 'verified'` |
| 48931998370 | PR · `a61fdfa` | ubuntu-24.04-arm (contenedor) | arm64 | 2.39.5 | 22.14.0 | PASS | — |
| 48931998370 | PR · `a61fdfa` | macos-15-arm64 | arm64 | 2.56.1 | 22.14.0 | PASS | — |
| 48931998370 | PR · `a61fdfa` | windows-2025-vs2026 | x64 | no registrada en el log | 22.14.0 | FAIL | `:169:80` (misma aserción) y `:87:18` (FPC-011) |
| 48932276656 | push · `fd1f7d7` | ubuntu-24.04 (contenedor) | x64 | 2.39.5 | 22.14.0 | FAIL | `:169:80`, test de 11 271 ms |
| 48932276656 | push · `fd1f7d7` | ubuntu-24.04-arm | arm64 | 2.39.5 | 22.14.0 | PASS | — |
| 48932276656 | push · `fd1f7d7` | macos-15-arm64 | arm64 | 2.56.1 | 22.14.0 | FAIL | `:169:80`, test de 36 125 ms |
| 48932276656 | push · `fd1f7d7` | windows-2025-vs2026 | x64 | no registrada | 22.14.0 | FAIL | timeout de 120 000 ms en `:148`; `EBUSY rmdir` en `afterEach` (`:30`); `:87:18` |

- **Estado esperado:** un `commit` que termina bien deja `COMPLETED`, avanza la rama uno y `verifyCommit`
  devuelve `verified` (invariante I4 de ftie-6.md).
- **Estado observado:** `commit` termina bien y `verifyCommit(require)` devuelve `failed`.
- **Fase exacta:** verificación posterior al commit en la rama `fulfilled` del bucle. El log de CI solo
  imprime el estado; que el check que falla es `attestation` lo establece la reproducción de §2.3 [I].
- macOS pasó en el PR y falló en el push con el mismo código: es una carrera, no un fallo determinista.

### 2.2 Causa raíz

`createVerifiedCommit` (`packages/engine/src/integrity/commit.ts:259-266`) publica la attestation con
`git notes --ref=refs/notes/foker-attest add -f` y después mueve la rama con `update-ref` (CAS). El único
lock de Foker en ese tramo es el de la tarea (`.foker/tasks/<id>.lock`, por worktree); no hay exclusión
sobre `refs/notes/foker-attest`, que es compartida por todos los worktrees del repositorio común.

`git notes add` hace lectura-modificación-escritura sin compare-and-swap sobre la ref de notas [O, por
comportamiento; mecanismo interno de Git: I]: dos procesos que leen el mismo árbol de notas escriben cada
uno su versión y la segunda borra la nota de la primera. **Los dos terminan con código 0.** El comentario
del test («si la nota compartida pierde la carrera, el commit se rechaza entero») asume que Git fallaría
por el lock de la ref; no ocurre.

Secuencia que viola I4: A añade su nota → B añade la suya (sobrescribe el árbol sin la de A) → A hace
`update-ref` (CAS correcto en su rama) → A llega a `COMPLETED` → su commit no tiene attestation.

No es una diferencia entre sistemas operativos: el código de notas de Git es el mismo. Lo que cambia es la
probabilidad de solapamiento (arm64 pasó dos veces por azar) [I].

### 2.3 Reproducción [O, Linux x64, git 2.56.1, Node 22.23.2]

| Escenario | Herramienta | Resultado |
|---|---|---|
| Git puro, secuencial (control negativo) | [fpc002-notes-race.sh](evidence/fpc002-notes-race.sh) `seq 200` | 0 notas perdidas, 0 errores |
| Git puro, concurrente en el mismo worktree | `conc-same 200` | 191/200 rondas con nota perdida; **todas las salidas con código 0** |
| Git puro, concurrente en worktrees distintos | `conc-wt 200` | 184/200 rondas con nota perdida; códigos 0 |
| Foker, secuencial (control negativo) | [fpc002-barrier.mjs](evidence/fpc002-barrier.mjs) `sequential 10` | 0 fallos de verificación |
| Foker, barrera a 10 ms en `notes add` | `barrier 20` | 0 fallos: los procesos no llegaron a solaparse |
| Foker, barrera a 1 ms en `notes add` (versión guardada) | `barrier 20` | **6/20 rondas: tarea `COMPLETED`, check `attestation` en `fail`, `verify` en `failed`** |
| Test original sin barrera | `vitest -t "dos worktrees"` ×5 | 5/5 PASS en local (ventana estrecha) |

`fpc002-barrier.mjs` antepone un shim de `git` al PATH que solo retiene `git notes add` hasta que llegan los
dos procesos; no toca código de producto. La sincronización es una barrera, no un `sleep` fijo; el sondeo
de 1 ms determina la proximidad del arranque y por eso el resultado sigue siendo probabilístico.

### 2.4 Causas secundarias en Windows [O + H]

- `:87:18` es FPC-011 (§3), independiente.
- Timeout de 120 s y `EBUSY rmdir` [H]: el test es de 10 rondas con dos validaciones por ronda; en
  windows-2025 superó los 120 s (el archivo completo tardó 160 677 ms en el push). Al vencer el timeout,
  procesos `git` hijos siguen abiertos en el directorio temporal y `rmSync` falla con `EBUSY`. Es
  consecuencia del timeout, no una fuga demostrada de handles en el producto.

### 2.5 Impacto

- **P0 de integridad:** un commit publicado y `COMPLETED` sin attestation. `foker commit verify --require`
  lo rechaza (falla cerrado), así que no se acepta nada falso: la garantía rota es la de completitud
  (I4), no la de autenticidad.
- Afecta a dos commits concurrentes en worktrees distintos **y** en el mismo worktree (dos tareas sobre la
  misma rama: la nota perdida puede ser la del commit que gana el CAS).
- Reparable: la attestation se guarda también en `.foker/runs/<tarea>/<intento>/commit/attestation.json`
  (`storeAttestation`, `commit.ts:354-366`) antes del `update-ref`.

### 2.6 Propuesta correctiva (requiere autorización: toca FTIE)

1. Publicar la nota con CAS propio en lugar de `git notes add`: leer `refs/notes/foker-attest` (o su
   ausencia), construir el árbol de notas con un índice temporal (`GIT_INDEX_FILE`), `commit-tree` con ese
   padre y `git update-ref refs/notes/foker-attest <nuevo> <anterior>`. Si el CAS falla, reconstruir desde
   la ref nueva (fusión real, acotada) o rechazar el commit entero antes de mover la rama.
2. Comprobación final antes de `COMPLETED`: releer la nota del commit publicado y compararla con la
   attestation canónica; si falta o difiere, re-publicarla desde la copia local con CAS, y si no se puede,
   fallar cerrado sin `COMPLETED`.
3. `foker recover`: detectar commits de la tarea sin nota y re-publicarla desde la copia local verificada.
4. Regresión: `fpc002-barrier.mjs` convertido en test (multiplataforma, con el shim en Node) que exija
   0 notas perdidas en N rondas con barrera.

Alternativa más simple: lock de Foker `notes.lock` en el directorio común de Git alrededor de la
publicación. Es cooperativo: no protege frente a otro `git notes` ajeno; se recomienda solo como capa extra
sobre el CAS.

El test `dos worktrees commitean a la vez` **no se modifica**: su aserción es correcta y debe seguir en rojo
hasta la corrección.

## 3. FPC-011 · Bit de ejecución con `core.filemode=false`

- **Contrato del motor [O]:** con `core.filemode=false`, `snapshot.ts:333-336` toma el modo del índice para
  archivos versionados y registra `filemode_ignored` si el disco difiere. Correcto: no se cambia.
- **Defecto del test:** esperaba `100755` tras `chmod`, que en Windows no cambia lo que ve Git.
- **Cambios** (`packages/engine/test/ftie6-git.test.ts`):
  - El test principal lee `core.filemode` del repositorio: con `true` usa `chmod`; con `false` usa
    `git update-index --chmod=+x` y prepara el candidato completo (`git add -A`), porque FTIE-4 rechaza un
    índice distinto del padre y del árbol aprobado (`partial_staging`, `commit.ts:200-204`).
  - Test nuevo que fija `core.filemode=false` en cualquier SO: control negativo (`chmod` sin índice →
    `100644`, `verified`) y control positivo (`update-index --chmod=+x` → `100755`, `verified`).
- **Evidencia:** Linux x64 PASS (ambos); Linux x64 simulando `core.filemode=false` por
  `GIT_CONFIG_COUNT` PASS. Windows y macOS: NOT_TESTED hasta el próximo CI.

## 4. FPC-001 · Diagnóstico y diseño mínimo de capacidades

### 4.1 Garantías afectadas

| Garantía | Implementación actual | API disponible | Comportamiento efectivo | Detección en runtime | Alternativa segura | Coste |
|---|---|---|---|---|---|---|
| Abrir sin seguir symlinks | `O_NOFOLLOW` en `storage.ts`, `evidence.ts` | Node: la constante solo existe en POSIX [O: `undefined` en Windows según la doc de Node, sin probar en nativo] | Windows: el flag desaparece en silencio | `typeof constants.O_NOFOLLOW === 'number'` | `lstat` antes y `fstat` después comparando `dev`/`ino` y `!isSymbolicLink()`; en Rust, `symlink_metadata` + apertura | 1 d |
| Junctions y reparse points | Sin tratamiento propio | libuv informa las junctions como enlace en `lstat` [H] | UNKNOWN | Prueba nativa | Rechazar cualquier reparse point en rutas de `.foker/` | 0,5 d + prueba |
| `fsync` de directorio | `fsyncDir`: `open(dir, O_DIRECTORY)` + `sync()` | POSIX: sí. Windows: Node no abre directorios; Rust `OpenOptionsExt::custom_flags(FILE_FLAG_BACKUP_SEMANTICS)` + `sync_all()` (FlushFileBuffers) sin `unsafe` [I, sin probar] | Windows: no-op silencioso | El `open` falla: se puede informar en vez de tragarlo | Función nativa `fsync_dir` con resultado explícito | 1-2 d + E3 |
| `fsync` de archivo | `FileHandle.sync()` | Linux `fsync`; Windows `FlushFileBuffers` [O, libuv]; macOS libuv intenta `F_FULLFSYNC` según su código fuente [I] | macOS UNKNOWN | No desde JS | Rust `File::sync_all` (en Apple usa `F_FULLFSYNC` según el código de std [I]) | 0,5 d |
| Rename atómico | `rename` sobre el destino | Windows `MoveFileExW(REPLACE_EXISTING)`; EPERM/EBUSY si un tercero lo tiene abierto | Atómico, pero puede fallar por antivirus o indexador [H] | Código de error | Reintento acotado solo ante EPERM/EBUSY/EACCES (como `store.rs`), nunca ante otros | 1 d |
| Identidad de proceso / PID reutilizado | `/proc/<pid>/stat`, `boot_id` | macOS `ps -o lstart=` o `sysctl kern.bootsessionuuid` (sin privilegios); Windows `GetProcessTimes` (FFI) | macOS/Windows: lock huérfano tratado como vivo | Saber si hay `start_time` | Mantener fallo cerrado; mejorar liveness con `ps`/`sysctl` en macOS y crate `sysinfo` o PowerShell en Windows (decisión) | 2 d |
| Persistencia del ledger | `appendDurable` (`O_APPEND` + `sync`) | Igual que `fsync` de archivo | Creación del archivo sin `fsync` de directorio (también en Linux; FTIE-7 §8.5) | — | `fsync_dir` al crear | 0,5 d |
| Recuperación transaccional | Journal + `foker recover` | — | Correcta si las capas anteriores lo son | — | Heredar el estado de capacidades en la evidencia | — |
| Protección de claves y registro | Modos `0o600`/`0o700` | Windows ignora el modo salvo solo lectura; protección real por ACL heredada | Windows: UNKNOWN (`%APPDATA%` suele ser privado; `.foker/` hereda la ACL del repositorio) | `icacls` (proceso) o FFI | `doctor` y la sonda informan; sin cambiar el modelo criptográfico (las firmas siguen protegiendo la integridad del registro) | 1-2 d |

### 4.2 Modelo mínimo

Un único módulo `capabilities` (arquitectura C) que produce, por volumen de `.foker/` y directorio común
de Git:

```text
foker.platform-capabilities/1
  platform, arch, node, filesystem (si se puede saber), probed_at
  capabilities:
    atomic_replace, file_sync, dir_sync, nofollow_open, exclusive_create,
    hardlink_lock, process_identity, boot_identity, private_permissions
      -> { state: SUPPORTED | DEGRADED | UNSUPPORTED | UNKNOWN,
           method: "posix-fsync" | "flushfilebuffers" | ...,
           evidence: "declared" | "detected" | "probed" }
```

- `declared`: por plataforma y API conocida. `detected`: constantes y errores en runtime.
  `probed`: sonda real en el volumen (crear, renombrar, enlazar, sincronizar en `.foker/tmp`).
- Garantías obligatorias por operación: escritura del ledger (`atomic_replace`, `file_sync`, `dir_sync`,
  `nofollow_open`), locks (`exclusive_create`, `hardlink_lock`) y commit (las del ledger).
- **`enforced`:** si una obligatoria no es `SUPPORTED`, la operación se rechaza con un código propio. Sin
  override (decisión del PM).
- **`legacy`:** se permite, pero la evidencia sella `guarantee: degraded` con la lista de capacidades; se
  ve en `task status`, `doctor` y `commit verify`. Nunca en silencio.
- `process_identity`/`boot_identity` afectan a la liveness, no a la integridad: su ausencia mantiene el
  fallo cerrado actual y no bloquea `enforced`.

Consecuencia esperada: sin `fsync_dir` nativo, Windows no podrá operar en `enforced`. Es el comportamiento
honesto mientras no haya evidencia E3.

Sellar capacidades en la evidencia cambia el formato versionado: es trabajo de FPC-2 dentro de FTIE-7, con
autorización.

## 5. CI del PR #7 y checks obligatorios

### 5.1 Qué se ejecuta [O]

| Workflow | Eventos | Filtros |
|---|---|---|
| `ci.yml` | `pull_request` (cualquier rama base), `push` a `main` | Ninguno de rutas |
| `release.yml` | `workflow_dispatch`, `pull_request` | Solo rutas `crates/**`, `packages/core/**`, `Cargo.lock`, `rust-toolchain.toml`, `scripts/smoke-native.mjs`, el propio workflow |
| `release-beta.yml` | `workflow_dispatch` | — |

### 5.2 Discrepancia del PR #7 [O]

- PR creado 04:40:15Z, **integrado 04:43:16Z**, 3 minutos después.
- En ese momento solo había terminado `lint` (04:41:11Z). Los tests seguían en curso: ubuntu terminó a las
  04:44:20Z con FAIL, macOS 04:46:39Z PASS, Windows 04:53:52Z FAIL.
- `main` no tiene protección de rama (`GET .../branches/main/protection` → 404) ni rulesets (`[]`). Nada
  impedía integrar con checks pendientes.
- `release.yml` no se disparó: el PR no tocaba sus rutas.
- Conclusión: «sin checks» significaba checks pendientes al integrar, no ausencia de workflows. No hay
  problemas de permisos ni condiciones que salten jobs.

### 5.3 Propuesta mínima (no aplicada)

Ruleset sobre `main`:
- Checks obligatorios con estos nombres exactos: `lint`, `test (ubuntu-24.04)`,
  `test (ubuntu-24.04-arm)`, `test (macos-15)`, `test (windows-2025)`.
  Desde diciembre de 2026 los jobs de `test` llevan también su parte (`test (windows-2025, 1/4)`): usa los
  nombres de la matriz de `ci.yml`.
- No exigir los jobs de `release.yml`: su filtro de rutas los dejaría pendientes para siempre en los PR
  que no lo tocan.
- Exigir PR para integrar y bloquear force-push. «Rama actualizada antes de integrar» es opcional (más
  minutos, menos riesgo de integración semántica).
- Coordinación con FTIE-7: el repositorio no define un «FTIE-7.4»; lo más cercano es ftie-6 §8.4 (corte
  de energía en VM desechable). Este ruleset no duplica esa infraestructura.

## 6. Validación local

Linux x64 (Arch, kernel 7.3.6, git 2.56.1, Node 22.23.2). Resultados en [README.md](README.md) §Estado.

## 7. Uso del Project Map y context packs

- `foker map`: 301 archivos, 3191 símbolos.
- `foker context --task … --anchor packages/engine/src/integrity/commit.ts --budget 1500` devolvió
  `snapshot.ts` (L2) y la interfaz de `commit.ts`, pero **omitió** `tasks/index.ts` (dónde se toma el lock
  de la tarea), `tasks/storage.ts` (`withLock`) e `integrity/git-io.ts` (entorno de `git`): se localizaron
  con `rg`. Se registra para FSDE-P1-07 (misma familia de omisión de `verify-commit.ts`).
