# Incremento 3 · `foker exec` (Output Optimizer)

**Estado:** implementado (tarea Foker `tsk_01M9CCHD4VEMZQ8JMGWVD0Z5Z0`). Resultados y desviaciones del
diseño en [«Implementación»](#implementación-y-resultados), al final; el diseño original sigue debajo. Problema de origen: [perfil.md](perfil.md) (los resultados de
comandos son la mayor partida de tokens variables) y FSDE-P1-04 en [problemas.md](problemas.md).

## Objetivo

Que un agente ejecute builds, tests y linters y reciba un resumen acotado y fiel, con la salida
completa guardada en local y recuperable por referencia (`LOG-0042`). Sin LLM, sin red, sin ocultar
un fallo y sin cambiar el exit code.

## Qué existe y se reutiliza

| Pieza | Dónde | Qué aporta | Qué le falta |
|---|---|---|---|
| `shrinkPayload(text, {format:'log'})` | `packages/engine/src/compressor/shrink.ts:167` | Quita ANSI y `\r`, conserva líneas de señal ±contexto, la cola y `… N líneas omitidas (M superadas)`; nunca devuelve más que el original | Deduplica solo líneas **consecutivas**; `SIGNAL` incluye `not `/`no ` (falsos positivos); no agrupa por código de error; sin presupuesto en tokens; cola fija |
| `runCheck` | `packages/policy/src/exec.ts:152` | argv sin shell, entorno filtrado por allowlist, `redact`, timeout y aborto que matan el grupo, `.cmd` seguro en Windows | Acumula hasta 1 MiB y devuelve las últimas 50 líneas: sin streaming ni log completo |
| Checks y confianza | `validation.checks` + `foker trust` ([config-trust-exec.md](../config-trust-exec.md)) | Lista de comandos autorizados por una persona, invalidada por hash si cambia | — |
| Parsers de hallazgos | `packages/engine/src/findings/index.ts` (`tsc`, `eslint`, `vitest`, `generic`) | Hallazgos estructurados (archivo, línea, código) | No hay parser de `cargo`/`rustc` |
| Estimador | `bytes-lf/3.2@1` | Tokens estimados, etiquetados como estimación | — |
| Locks y escritura atómica | `packages/engine/src/tasks/storage.ts` (`withLock`, `atomicJson`) | Asignación segura de ids | — |

No se crea un framework paralelo: `exec` es un comando del CLI sobre `runCheck` y `shrinkPayload`.

## Interfaz

```sh
foker exec <check>            # nombre de validation.checks, p. ej. test-ts
foker exec <check> --budget 600 --json
foker log LOG-0042            # cabecera + resumen guardado
foker log LOG-0042 --lines 120:180 | --grep 'TS2345' | --stream stderr
```

- **Solo comandos autorizados.** `exec` acepta un nombre de `validation.checks` y exige la misma
  confianza que `task verify` (`FKR-VAL-00x` si falta). No hay `foker exec -- <argv libre>` en esta
  versión: añadirlo exigiría una lista `exec.allow` en `foker.config.yaml` (ruta protegida, entra en el
  hash de confianza). Variables como `${affected_packages}` se expanden igual que en los checks.
- **Exit code.** El proceso de `foker exec` sale con el código del hijo; con señal, `128 + n`.
  Timeout: el código de `runCheck` más `FKR-VAL-00x` en `errors`. `--json` añade `exit_code`.
- **Streaming.** Por defecto el resumen se imprime al terminar y una línea de progreso por stderr
  cada 10 s (`… 42 s, 1 830 líneas`). Con `--tee`, la salida cruda pasa al terminal en vivo (uso
  humano) y además se guarda.

## Flujo

1. Resolver el check, comprobar confianza y política (igual que `verify`).
2. Lanzar con una variante de `runCheck` que acepte `onChunk(stream, bytes)`. Esa función pasa a
   ser la base, y `runCheck` la usa sin cambiar su contrato (cola de 50 líneas, tope de 1 MiB).
3. Escribir cada fragmento, ya redactado, en `.foker/logs/LOG-NNNN.log`. Cada línea lleva un prefijo
   de stream (`o│`/`e│`) para conservar el entrelazado observado. Redactar trozo a trozo puede partir
   un secreto entre dos fragmentos: el redactor mantiene un solapamiento igual a la longitud del
   secreto más largo.
4. Al terminar, generar el resumen con el presupuesto (ver «Resumen») y escribir
   `.foker/logs/LOG-NNNN.json`: argv, cwd, check, inicio y duración, exit code o señal, bytes y
   líneas por stream, hashes BLAKE3 del log, presupuesto, caracteres y tokens estimados antes y
   después, y versión del resumidor.
5. Imprimir el resumen. La cabecera siempre está:
   `exit=1 · 3 errores, 2 tests fallidos · LOG-0042 (18 211 líneas, 612 KB) · 540/600 tok est.`

Ids: contador monotónico bajo `withLock(.foker/logs/seq.lock)`, con cuatro dígitos o más. Retención:
los últimos 200 logs o 200 MB, lo que llegue antes. Los logs referenciados por una tarea abierta
se conservan. `.foker/` ya está fuera del mapa y del VCS.

## Resumen (ampliar `shrinkPayload`, modo `log`)

Prioridad descendente. Se corta al agotar el presupuesto y nunca se corta la cabecera:

1. **Cabecera** con el exit code y los recuentos.
2. **Fallos estructurados** de los parsers: `tsc` (código TS y archivo:línea), `vitest` (nombre del
   test, `expected/received` y primer marco), `eslint`, y un parser nuevo de `cargo`/`rustc`
   (`error[E0308]`, `--> archivo:línea`, `test … FAILED`, `panicked at`). Se agrupan por código y
   mensaje normalizado: `TS2345 ×14 (packages/a.ts:10, b.ts:22, … +11 en LOG-0042)`.
3. **Avisos críticos**: `deprecated` con fecha, `audit` alto o crítico, `unsafe`, `ELIFECYCLE`,
   OOM y `killed`. La lista es cerrada y versionada; no se usa un regex abierto.
4. **Líneas de señal no parseadas**, con ±1 de contexto, como ya hace `shrinkLog`.
5. **Cola** de 10 a 20 líneas, que suele llevar el resumen del runner.

Mejoras de `shrinkLog`, compatibles con su contrato:

- Deduplicación no consecutiva por línea normalizada (números, hashes, rutas temporales y tiempos
  sustituidos), con `(×N)`.
- `SIGNAL` sin `not `/`no ` sueltos; esa señal ya la dan las palabras de error y fallo.
- Recorte por presupuesto en tokens, además de por líneas.

**Garantías (tests de propiedad):**

- Si el exit code no es 0, el resumen contiene al menos un fallo o una línea de señal, o dice
  explícitamente que no se encontró ninguno y apunta a la cola del log.
- Ningún recuento se pierde: cada grupo recortado dice cuántos faltan y dónde (`LOG-0042`, rango
  de líneas).
- El resumen nunca es más largo que la salida original. Si la salida ya cabe en el presupuesto, se
  devuelve tal cual (redactada).

## Trazabilidad y métricas

- Cada ejecución deja `LOG-NNNN.json`. Si `exec` corre dentro de una tarea (`--task ID`), se añade
  una entrada al ledger con el id del log; `task submit` puede citarlo.
- Métricas **medidas** por ejecución: bytes y líneas crudas y resumidas, y duración. Las métricas
  **estimadas** son tokens con `bytes-lf/3.2@1`. El ahorro solo se informa como «tokens estimados
  omitidos en esta salida», nunca como ahorro por tarea sin el A/B del incremento 7.

## Validación antes de integrar

- Corpus determinista en `bench/exec-corpus/`: salidas reales de `pnpm typecheck`, `vitest`,
  `cargo test` y `clippy`, con y sin fallos. Se obtienen en el propio repo con commits rotos a
  propósito en un worktree temporal y se guardan ya redactadas.
- Métricas del corpus: **recall de señal** (cada error o test fallido anotado a mano aparece en el
  resumen o en un recuento con referencia; el objetivo es 100 %), ratio de compresión y tokens
  estimados. Se versionan los criterios antes de medir.
- Tests unitarios: exit code y señales, redacción entre fragmentos, ids concurrentes, retención y
  presupuesto mínimo (solo cabecera).
- Sin sesiones de modelos comerciales en este incremento. El efecto por tarea completada se mide en
  el incremento 7, con presupuesto aprobado.

## Fuera de alcance aquí

- Hooks y wrappers de Claude Code y Codex que redirijan `Bash` a `foker exec` (incremento 4). No se
  desactivan confirmaciones ni sandbox: el wrapper solo puede sugerir o envolver comandos ya
  permitidos.
- Herramienta MCP `foker_log` y presupuesto de respuestas MCP (incremento 5). Aunque el contrato de
  `output_tail` del MCP (`packages/mcp/src/index.ts:139`) no cambia, mejora automáticamente con el
  resumidor.

## Riesgos

- **Un parser que descarta un formato desconocido.** Mitigación: lo no parseado cae al modo de
  señal más cola, y la garantía de exit code no nulo cubre el resto.
- **Disco.** Mitigación: retención por número y tamaño, más `foker log --prune`.
- **Secretos en logs persistidos.** Mitigación: redacción antes de escribir, logs dentro de
  `.foker/` (ruta protegida y fuera del VCS) y permisos `0600`.
- **Coste de implementación** estimado en M: variante de `runCheck` con streaming, almacén de logs,
  parser de cargo, mejoras de `shrinkLog`, comandos `exec` y `log`, corpus y tests.

## Implementación y resultados

Código: `packages/engine/src/exec/` (`digest.ts` resumidor en streaming, `store.ts` almacén,
`index.ts` orquestación), `packages/cli/src/commands/exec.ts` (`foker exec`, `foker log`) y dos
ganchos nuevos en `runCheck` (`onChunk`, `onExit`) que no cambian su contrato.

**Desviaciones del diseño**

- Modos: `--mode compact` (defecto, presupuesto de la tabla), `standard` (×3, hasta 5 ubicaciones
  por grupo y ventana de señal comprimida con `shrinkPayload`), `full` (log completo redactado más
  resumen) y `--json` (envoltorio `foker.cli/v1` con grupos acotados a 50 × 5 ubicaciones).
- Códigos: sin códigos nuevos. Log inexistente o id inválido → `FKR-INP-001`; fallo del optimizador
  con el comando ya ejecutado → `optimizer_error` `FKR-INT-001` (exit 10 solo si el comando pasó).
  Exit del proceso: el del comando; 124 en timeout; 128+n con señal.
- `secret-scan` no se ejecuta con `exec`: analiza el diff de una tarea (`FKR-INP-001` explícito).
- Sin `--task` ni ledger todavía; sin progreso periódico por stderr (sí `--tee`).
- Redacción por línea (`redact` + `redactSecrets`) antes de resumir o persistir. Desde la PR #126
  también se oculta el valor que va en las líneas siguientes a su nombre; quedan los límites de
  [compact.md](../compact.md).
- Presupuestos por operación (`classifyOperation`, determinista por nombre y argv): check 150/800,
  build 200/800, test 250/1000, security 2000. «Fallo de pruebas 1000» se aplica a toda operación de
  tests fallida.
- Envoltorio `<foker:output ref=… trust="tool-output">` con el cierre escapado dentro del contenido:
  la salida de herramientas es dato no confiable (prompt injection). No la neutraliza: el texto de
  mensajes de error y nombres de tests llega al agente, recortado a 160 caracteres y sin controles.

**Benchmark determinista** ([exec.md](../benchmarks/exec.md), criterios v1): 19 salidas reales
(tsc, Biome, Vitest, cargo check/clippy/test, secretos, análisis estático y dependencias, con casos
de éxito, fallo, interrupción por señal, extensos y repetitivos). Tokens **estimados**
(`bytes-lf/3.2@1`; no hay tokenizador local del modelo).

| Medida | raw | tail50 (`runCheck`) | `shrinkPayload` (MCP) | compact | standard |
|---|---:|---:|---:|---:|---:|
| Tokens totales est. | 28 824 | 7 243 | 20 903 | 2 568 | 2 839 |
| Diagnósticos perdidos (de 497) | 0 | 469 | 408 | **0** | 0 |

- Diagnósticos en compact: 41 en el texto y 456 recuperables con la referencia declarada
  (`foker log LOG-NNNN --grep CÓDIGO`); 0 falsos positivos; exit code íntegro 19/19.
- Objetivos: repetitivas > 70 % ✔ (tsc 99 %, clippy 97,2 %); éxitos extensos > 90 %: Vitest
  verbose 98,5 % ✔, `cargo test` 88,3 % ✘. Salidas pequeñas **empeoran**: la cabecera y el
  envoltorio cuestan ~50 tokens (Vitest interrumpido 10 → 54; `tsc` sin errores 7 → 50).
- Latencia añadida ≤ 1,5 ms por fixture (mediana); RSS base 106 MiB, +28 MiB con 50 MiB en streaming.
  En ejecuciones reales el overhead medido sube a 7–35 ms por la redacción línea a línea.

**Calibración antes de congelar v1** (primer pase, sin cambiar los umbrales): se corrigieron cuatro
defectos del resumidor que el pase destapó (grupos con `(+N)` sin referencia al log; tests fallidos
fundidos al normalizar dígitos; lint de clippy solo en la primera aparición; `panicked` con id de
hilo de Rust 1.98) y dos del generador (clave de `format` de Biome con línea 0; fixtures `*-repo`
capturados con el árbol en rojo). Los umbrales y la definición de perdido/referenciado no cambiaron.

**Dogfooding** (validaciones del propio repo con `foker exec`, tokens estimados):

| Check | exit | Raw | compact |
|---|---:|---:|---:|
| typecheck | 0 | 8 | 50 |
| lint | 0 | 20 | 56 |
| test-ts | 0 | 1 274 | 80 |
| test-rust (`-q`) | 0 | 327 | 132 |
| static-security | 1 | 333 | 287 |
| dependency-security | 0 | 97 | 103 |
| **Total** | | **2 059** | **708** |

Un agente que ejecutara las seis validaciones recibiría ~708 tokens en vez de ~2 059 (−66 %). La
reducción procede casi entera de `test-ts`. Es reducción de salida de herramientas, **no** de tokens
por tarea: eso lo mide el incremento 7. El mismo dogfooding destapó dos defectos propios:
`docs/cli.md` sin regenerar y un test que suponía errores por stderr con `CI=true`. También dejó
visible un problema anterior, `static-security` en rojo en el repo (ver problemas).

## Extensión más allá de los checks autorizados (propuestas del incremento 3)

El [incremento 4 implementado](../integrations/execution.md) conserva el conjunto de checks
autorizados y no implementa permisos por prefijo ni reescritura de shell. Las opciones que
siguen son históricas, no mecanismos disponibles.

La autorización sigue siendo `validation.checks` + `foker trust`. Mecanismos compatibles:

1. **Lista `exec.allow` en `foker.config.yaml`**: prefijos de argv permitidos (p. ej.
   `["cargo", "test"]`). Al ser ruta protegida y entrar en el hash de confianza, ampliarla exige
   `foker trust`. `foker exec -- cargo test -p x` solo se aceptaría si el argv empieza por un
   prefijo permitido, sin shell.
2. **Hooks del cliente** (Claude Code `PreToolUse` sobre `Bash`, Codex y OpenCode equivalentes): el
   hook *sugiere* `foker exec <check>` cuando el comando coincide con un check o prefijo autorizado;
   no lo reescribe en silencio ni salta la confirmación del cliente. La decisión de permiso sigue
   siendo del cliente.
3. **MCP**: herramienta `foker_exec` (nombre de check) y `foker_log` (id + rango/grep), con el mismo
   resumidor; `output_tail` del MCP puede pasar a usar `renderDigest`.
4. **Skills y wrappers**: la skill `foker-workflow` indica `foker exec` para validar; un wrapper
   autorizado es solo un check más en `validation.checks`.
