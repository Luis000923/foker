# Instalación con `@foker/install`

> Estado: **sin publicar en npm** (objetivo 0.1.6). Hasta la publicación, se prueba con el lote
> local de `pnpm pack:local`. El flujo tradicional de [Primeros pasos](getting-started.md) sigue vigente.

`@foker/install` prepara Foker en un proyecto con un solo comando. No reimplementa nada: orquesta los
comandos existentes del CLI (`foker init`, `foker sync`, `foker language`, `foker doctor`) en el mismo proceso
([ADR-053](adr/ADR-053-instalador-zero-config.md)).

## Uso

```sh
npx @foker/install
```

Un comando, desde el directorio del proyecto (o desde uno vacío). Después abre el agente en ese directorio
(`claude`, `codex`, `opencode`…). Equivalentes de ejecución temporal de cada gestor:

| Gestor | Comando único | Gestor detectado por |
|---|---|---|
| npm | `npx @foker/install` | `package-lock.json` o ningún lockfile |
| pnpm | `pnpm dlx @foker/install` | `pnpm-lock.yaml` |
| Yarn 4 | `yarn dlx @foker/install` | `yarn.lock` |
| Bun | `bunx @foker/install` | `bun.lock` / `bun.lockb` |

Manda el lockfile del proyecto (o el de la raíz del workspace), no la herramienta con que se lanza: `npx` en
un proyecto pnpm instala con pnpm. Con varios lockfiles se detiene y pide `--pm`. Sin lockfile usa el campo
`packageManager`, luego el gestor que lanzó el comando y, por último, npm.

Alternativa en dos pasos (equivalente): `npm install -D @foker/install` y `npx foker-install`.

### Proyectos que no son de Node

En un proyecto sin `package.json` (PHP, Python, HTML estático, Go…) el mismo comando **no crea `package.json`,
lockfile ni `node_modules`** ([ADR-066](adr/ADR-066-foker-outside-the-project.md)). Foker se instala una vez por
versión en una carpeta de la persona y el proyecto recibe `foker/run.mjs`, que arranca esa versión exacta:

```sh
npx @foker/install
node foker/run.mjs doctor      # cualquier comando de foker
node foker/run.mjs installer status
```

- Carpeta: `~/.local/share/foker/runtime` (o `$XDG_DATA_HOME`), `%LOCALAPPDATA%\foker\runtime` en Windows.
  `FOKER_RUNTIME_DIR` la cambia. Node.js 22.14 sigue siendo necesario en el equipo, no en el servidor.
- Cada persona del equipo ejecuta `npx @foker/install` una vez por versión; `foker/run.mjs` lo recuerda si falta.
- No uses `npx foker` en estos proyectos: sin copia local, npm ofrece descargar otro paquete con ese nombre.
- `--launcher project` instala como en un proyecto de Node; `--launcher external` hace lo contrario. La elección se
  guarda en `integrations.launcher`. Una carpeta vacía sigue siendo un proyecto nuevo de npm.
- Si la raíz del proyecto es la carpeta que publica el servidor, no subas `.foker/`, `foker/`, `foker.config.yaml` ni la
  configuración de los agentes. Para Apache, `foker init` añade `foker/.htaccess`, que deniega el acceso a esa carpeta.

### Qué hace el comando único

En un proyecto con `package.json` (o en una carpeta vacía):

1. Busca la raíz del proyecto y comprueba Node ≥ 22.14 y que el gestor esté en `PATH`.
2. Si `@foker/install` y `@foker/cli` no están declarados en el proyecto, los añade como `devDependencies` con
   versión exacta (la del instalador) usando el gestor detectado. Una versión de registro anterior (`0.1.5`,
   `^0.1.5`) en `devDependencies` se actualiza a la del instalador, y lo dice. Lo demás se respeta: una
   versión igual o posterior, una etiqueta, un rango amplio, una ruta, otro campo (`dependencies`, `peerDependencies`…) o un override. Si con eso el
   CLI del proyecto queda por detrás del instalador, se detiene sin tocar la configuración: el CLI anterior podría
   rechazarla. En un directorio sin
   `package.json` crea uno mínimo (`private: true`).
3. La instalación se hace **sin scripts de ciclo de vida** (`--ignore-scripts`; Yarn 4: `--mode=skip-build`):
   añadir Foker no ejecuta scripts del proyecto ni de dependencias antes de que la persona confíe en el
   repositorio (ADR-050). Foker no necesita ninguno: el addon nativo llega precompilado.
4. Copia `package.json` y lockfiles a `.foker/install/backup/<fecha>/`. Si el gestor falla, los restaura byte a
   byte (y borra los que no existían) y conserva la copia como evidencia. `node_modules` es estado del gestor y
   no se revierte: tras corregir la causa, repite el comando. Si todo va bien, la copia se borra.
5. Cede el control a la copia instalada en el proyecto (`node_modules/@foker/install`), que hace la
   preparación descrita abajo. No hay recursión: la copia del proyecto nunca vuelve a instalar.

Escribe en el proyecto (`package.json`, lockfile, `node_modules`) y descarga del registro: es la orden
explícita de la persona. No instala nada global ni toca configuración global.

### Por qué no hay `postinstall`

El paquete no declara scripts de ciclo de vida. pnpm 11 falla la instalación si una dependencia trae scripts
sin aprobar (`strictDepBuilds`), Yarn Berry y Bun no ejecutan scripts de dependencias por defecto y npm avanza
hacia scripts opt-in. Un `postinstall` habría roto o no ejecutado la instalación en la mayoría de gestores, y
habría escrito en el proyecto sin una orden explícita. Por eso `npm install -D @foker/install` (o con
`--ignore-scripts`) no escribe ningún archivo de Foker: lo hace el comando.

## Preparación

1. **Raíz del proyecto.** El `foker.config.yaml` más cercano o el `package.json` más cercano que declara
   `@foker/install`; si no, el directorio actual con `package.json`. Nunca `/` ni el directorio personal. Un
   paquete dentro de `node_modules` no se configura. En un workspace, el miembro desde el que se ejecuta.
2. **Anfitriones.** Distingue *instalado* (ejecutable en `PATH`), *configurado* (archivos del anfitrión o
   `integrations.targets`) y *activo* (variable de entorno que el anfitrión pone a sus comandos: `CLAUDECODE`,
   `CODEX_SANDBOX`/`CODEX_SANDBOX_NETWORK_DISABLED`, `OPENCODE`; solo se lee su presencia).
   Selección: `--host` explícito; si no, configurados ∪ activos; si no, los instalados en `PATH`; sin ninguna
   señal, los cuatro soportados. La salida dice siempre qué eligió y por qué; `--host` añade otros después.
   *Evaluado (INSTALL-001.2, issue #44):* dejar en el caso «sin señal» solo una base común (`AGENTS.md`) no es
   posible sin perder el primer mensaje. En ejecuciones reales con esa base, los cuatro anfitriones reciben las
   instrucciones pero **ninguno** recibe las herramientas MCP: cada uno las lee al arrancar de su propio archivo
   (`.mcp.json`, `.codex/config.toml`, `opencode.json`, `.agents/mcp_config.json`), y los mecanismos que podrían
   generarlo (hooks, plugin) viven también en archivos del anfitrión. Se mantiene la preparación completa;
   `npx foker-install --host <id>` añade anfitriones después sin preguntar.
3. **Primera vez:** `foker init --skip-spec --skip-attribution --skip-git-hooks` con esos anfitriones.
   **Después:** añade anfitriones nuevos a `integrations.targets` (conserva comentarios) y ejecuta
   `foker sync --check`; solo si hay diferencias aplica `foker sync` (transaccional). Sin cambios, cero escrituras.
4. **Inicio de sesión:** añade el hook `SessionStart` de cada anfitrión que lo documenta (ver
   [Compatibilidad](#compatibilidad)); OpenCode usa el plugin que genera `foker sync`. Solo reemplaza los
   comandos exactos que escribió una versión anterior del instalador, y no aprueba ningún hook.
5. **Confianza:** solo informa. Nunca la concede.
6. Guarda su estado en `.foker/install/state.json` (ignorado por Git).

No modifica perfiles de terminal ni configuración global, no sustituye ejecutables de otros proveedores, no
instala servicios persistentes y no ejecuta scripts del proyecto.

## Archivos

| Archivo | Origen |
|---|---|
| `foker.config.yaml`, `foker/rules.md`, `.gitignore` (reglas de `.foker`) | `foker init` |
| `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.mcp.json`, `.codex/`, `.opencode/`, `opencode.json`, `.agents/`, `foker/sync-manifest.json` | `foker sync`, según anfitriones |
| Hooks `SessionStart` en `.claude/settings.json`, `.codex/hooks.json` y `.agents/hooks.json` | instalador |
| `.opencode/plugins/foker.js` (contexto de sesión y política) | `foker sync` |
| `.foker/install/state.json`, `.foker/install/lock.<n>`, `.foker/install/backup/` (solo si falla el gestor) | instalador |
| `package.json` (devDependencies), lockfile | gestor del proyecto, desde el comando único; nunca en proyectos sin `package.json` |
| `foker/run.mjs`, `foker/.htaccess` | `foker sync` y `foker init`, solo en proyectos que no son de Node |

`foker init` desde el instalador no instala hooks de Git ni aplica Foker Attribution (modifican `.git/hooks` y
el README): actívalos con `npx foker git-sanitizer install` y `npx foker attribution`.

## Primera sesión

El contexto de sesión lo calcula `foker-install session --host <id>`, el mismo para todos. Ruta rápida: misma
versión, mismo hash de `foker.config.yaml`, mismo almacén de confianza y archivos gestionados presentes →
devuelve el contexto guardado sin cargar el motor y sin escribir nada (≈300 caracteres, ≈70 tokens). Si algo
cambió, ejecuta el mismo `setup` sin preguntar. Nunca falla: un error se convierte en una línea de contexto.

| Anfitrión | Mecanismo oficial | Clasificación | Aprobación | Fuente (consultada 2026-12-23) |
|---|---|---|---|---|
| Claude Code | Hook `SessionStart` (`node` + `${CLAUDE_PROJECT_DIR}/…`, sin shell) | soportado | la de la carpeta | <https://code.claude.com/docs/en/hooks> |
| Codex | Hook `SessionStart` en `.codex/hooks.json` | requiere aprobación | proyecto de confianza y revisión en `/hooks`; de nuevo si cambia el hook | <https://learn.chatgpt.com/docs/hooks> |
| OpenCode | Plugin de proyecto, gancho `session.context` | soportado | ninguna: el plugin se carga solo | <https://opencode.ai/docs/build/plugins/server> |
| Antigravity | Hook `SessionStart` en `.agents/hooks.json` (`injectSteps`) | soportado | la App exige confiar en la carpeta | <https://antigravity.google/docs/hooks> |
| Devin | `SessionStart` documentado en `.devin/hooks.v1.json` | sin implementar ni verificar | sin verificar | <https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks> |

Antes de aprobar el hook, Codex lee `AGENTS.md` y el MCP pero no recibe contexto de sesión ni tiene el filtro de
secretos. `npx foker-install status` y `doctor` lo recuerdan; no pueden saber si ya se aprobó.

### Abrir el agente en un subdirectorio

Comprobado con el proyecto Git en la raíz y el agente en `packages/web` (issue #47):

| Anfitrión | Instrucciones | MCP | Hooks y permisos de la raíz |
|---|---|---|---|
| Claude Code | `CLAUDE.md` de la raíz; importar su `AGENTS.md` pide una aprobación más | sí | **no se cargan**: abre el agente en la raíz |
| Codex | sí | sí | sí (con la misma confianza y revisión) |
| OpenCode | sí | sí | sí |
| Antigravity | sí | sí | sí |

Los archivos generados arrancan el MCP con `--root .` y los anfitriones lo lanzan en el directorio de la sesión;
desde esta versión `foker mcp --root .` sube hasta el `foker.config.yaml` más cercano (antes servía el
subdirectorio como si fuera otro proyecto) y, solo en ese caso, envía al modelo una instrucción que dice que abra
el agente en la raíz si es Claude Code. `foker-install status` ejecutado desde un subdirectorio lo detalla en
`nested`. No se copian hooks a subdirectorios.

Un repositorio Git anidado **sin** `foker.config.yaml` propio (un submódulo o un clon ajeno en `vendor/`) también
se sirve como parte del proyecto padre, con su confianza: es lo mismo que necesita un monorepo con submódulos. La
instrucción del MCP lo dice expresamente en ese caso. Para separarlo, ejecuta `npx foker init` dentro de él.

## Confianza y autorización

Instalar ≠ configurar ≠ confiar ≠ autorizar operaciones. El instalador nunca llama a `foker trust`, no crea
aprobaciones y no reduce controles. Si el proyecto tiene comandos de validación y no hay confianza vigente,
indica la acción: `npx foker trust` en un terminal de la persona (lista los comandos que autoriza para este
repositorio), o el desafío firmado `trust.grant` en modo `enforced` (ADR-050). Una confianza vigente se reconoce
y no se vuelve a pedir.

## Idioma

`--language es|en` o `FOKER_LANGUAGE`. Sin preferencia y con TTY, el comando muestra el selector bilingüe
(«Select your preferred language / Selecciona tu idioma preferido», `1. Español`, `2. English`); sin TTY no bloquea: el aviso aparece en la salida y en el contexto
de sesión. Una preferencia guardada se conserva y no se vuelve a preguntar. Es el idioma del framework, no el de
la aplicación generada.

## Estado, recuperación y desinstalación

| Comando | Efecto |
|---|---|
| `npx foker-install status` | Anfitriones, idioma, confianza, sync pendiente, ejecución interrumpida (no escribe) |
| `npx foker-install` (o `repair`) | Repara: recupera un sync interrumpido, regenera archivos gestionados ausentes |
| `npx foker-install doctor [--fix]` | `foker doctor` |
| `npx foker-install uninstall [--purge]` | Retira solo lo gestionado |

- **Interrupción:** el estado queda en `started` y la siguiente ejecución lo completa; un sync a medias se
  revierte con el mecanismo transaccional de `foker sync`.
- **Concurrencia:** cerrojo por generaciones (`lock.<n>`, creado de forma atómica); una segunda ejecución
  espera. Un cerrojo liberado o de un proceso muerto se supera con la generación siguiente; el de un proceso vivo
  nunca se toca. Un PID que el sistema dio a otro programa cuenta
  como proceso terminado. Límite: un cerrojo escrito por una versión anterior solo guarda el PID; si quedó
  abandonado y otro programa lo reutiliza, borra `.foker/install/lock.*` a mano.
- **Archivos editados a mano:** se conservan y se informan (código de salida 1). Para regenerarlos:
  `npx foker sync --force`.
- **Desinstalación:** `foker sync` sin anfitriones retira bloques y claves gestionadas cuyo hash coincide con el
  manifiesto; se quita el hook; se borran los archivos creados por el instalador que solo contienen restos
  (`{}`, `@AGENTS.md`) y los directorios que quedan vacíos. `--purge` borra también `foker.config.yaml` y
  `foker/rules.md` si siguen idénticos a lo que se escribió. Nunca toca código de la aplicación ni contenido
  editado. `.gitignore` y `.foker/` (mapa, tareas) se conservan. Después: `npm uninstall @foker/install`.

## Compatibilidad

«Cliente real, modelo simulado»: el ejecutable del anfitrión contra un servidor local que imita a su proveedor y
registra la primera petición (`node scripts/verify-host-sessions.mjs`; Linux x64, 2026-12-23, lote local). No
demuestra el comportamiento de un modelo ni de una cuenta: eso es la
[checklist manual](integrations/checklist-fkr-070.md). Por eso **el issue #45 sigue abierto**: Antigravity solo
se ha probado con modelo simulado y Devin no se ha ejecutado; ninguno pasa a `SUPPORTED` por esta prueba.

| Anfitrión (versión) | Instrucciones | MCP en el primer mensaje | Contexto de sesión | `cat .env` por shell | Estado |
|---|---|---|---|---|---|
| Claude Code 2.1.357 | `CLAUDE.md` → `AGENTS.md` | `.mcp.json` (con aprobación) | sí | denegado | NATIVE |
| Codex 0.178.0 | `AGENTS.md` | `.codex/config.toml` | tras aprobar el hook | denegado tras aprobar | SUPPORTED |
| OpenCode 2.5.1 | `AGENTS.md` | `opencode.json` (modo código: `tools.foker.*`) | sí | denegado | SUPPORTED |
| Antigravity CLI 1.6.2 | `AGENTS.md`, `.agents/rules` | `.agents/mcp_config.json` | sí | denegado | PARTIAL: verificado solo con modelo simulado |
| Devin | `AGENTS.md` (la documentación actual declara 64 KiB por regla; el límite de 16 KiB no se ha podido confirmar; <https://docs.devin.ai/cli/extensibility/rules>) | usa `.devin/mcp_config.json`, que Foker no genera (<https://docs.devin.ai/cli/extensibility/mcp/configuration>) | sin implementar | sin verificar | PARTIAL; no ejecutado |

| Gestor | Comando único (registro local) | `foker` en `.bin` | Scripts del proyecto | Estado |
|---|---|---|---|---|
| npm 10 | `npx @foker/install` | sí | no se ejecutan | verificado |
| pnpm 11 | `pnpm dlx @foker/install` | sí | no se ejecutan | verificado |
| Yarn 4 (`nodeLinker: node-modules`) | `yarn dlx @foker/install` | sí | no se ejecutan | verificado |
| Yarn 4 PnP | — | sin `node_modules` | — | no soportado: el hook y el MCP necesitan `node_modules` |
| Bun 1.4 | `bunx @foker/install` | sí | no se ejecutan | verificado |

Notas: Yarn 4 pone en cuarentena paquetes recién publicados (`npmMinimalAgeGate`), así que puede rechazar una versión
de Foker publicada hace poco. Espera a que pase el plazo o, si confías en ella, añade `@foker/*` a
`npmPreapprovedPackages` en `.yarnrc.yml`. No desactives el plazo para todos los paquetes. En la prueba se desactivó solo
en el proyecto de prueba. `FOKER_INSTALL_SOURCE` (lote local) es solo para pruebas y solo con npm.

Prueba de integración automatizada: `pnpm smoke:zero-config` (23 comprobaciones: comando único desde una copia
externa tipo caché, sin `package.json`, proyecto existente, configuración propia, confianza pendiente y vigente,
workspace anidado, dependencia transitiva, fallo y reanudación, sin red con caché, concurrencia, anfitrión
activo, `--ignore-scripts`, desinstalación). CI la ejecuta en Linux x64, Linux ARM, Windows y macOS; hasta que
ese CI corra, **Windows, macOS y Linux ARM siguen sin verificar** (solo hay ejecución real en Linux x64).

### Rendimiento (Linux x64, 30 muestras salvo indicación)

| Medida | Mediana | p95 |
|---|---|---|
| Sesión con caché (hook `node …`) | 27 ms | 32 ms |
| Sesión con caché vía `npx foker-install` (hook anterior) | 162 ms | 179 ms |
| `node -e 0` (referencia) | 14 ms | — |
| Preparación local primera vez (sin descarga) | 248 ms | 280 ms |
| Flujo anterior `npx foker init` + `npx foker sync` | 675 ms | 696 ms |
| Re-ejecución sin cambios | 231 ms | 244 ms |
| `npx @foker/install` completo, caché npm caliente, registro local (10 muestras) | 1209 ms | 1453 ms |

Memoria máxima (RSS): sesión 104 MB, preparación 108 MB (Node vacío: 60 MB). Escrituras en sesión sin cambios:
0 (60 sesiones). Contexto de sesión: 258 caracteres (≈65 tokens). La descarga desde el registro público depende
de la red y no se midió: el tiempo restante sobre la preparación local es instalación del gestor.

## Problemas frecuentes

| Síntoma | Acción |
|---|---|
| `no project found` | Ejecuta desde el proyecto o pasa `--cwd` |
| `another Foker install is running` | Espera; si el proceso murió, se libera solo en la siguiente ejecución |
| `kept (edited by hand)` | Revisa el archivo; `npx foker sync --force` para regenerarlo |
| `"foker" command is not linked` | Añade `@foker/cli` como devDependency (el comando único lo hace) |
| `several lockfiles` | Borra el lockfile que sobra o pasa `--pm` |
| `<gestor> failed (exit N)` | `package.json` y lockfile ya están restaurados; corrige la causa y repite |
| El agente no ve el contexto de Foker | `npx foker-install status`; en Claude Code, aprueba el servidor MCP `foker` |
