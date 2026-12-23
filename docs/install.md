# Instalación con `@foker/install`

> Estado: **sin publicar en npm** (objetivo 0.1.6-alpha). Hasta la publicación, se prueba con el lote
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

### Qué hace el comando único

1. Busca la raíz del proyecto y comprueba Node ≥ 22.14 y que el gestor esté en `PATH`.
2. Si `@foker/install` y `@foker/cli` no están declarados en el proyecto, los añade como `devDependencies` con
   versión exacta (la del instalador) usando el gestor detectado. Las versiones ya declaradas (también en
   `dependencies` o `peerDependencies`) se respetan: nunca las cambia en silencio. En un directorio sin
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
   *Evaluado (INSTALL-001.2):* sustituir el caso «sin señal» por una base común mínima (`AGENTS.md`) con carga
   bajo demanda del resto no es compatible hoy: solo Claude Code ofrece un hook previo al primer mensaje, y los
   demás anfitriones leen su MCP de archivos propios (`.codex/config.toml`, `opencode.json`,
   `.agents/mcp_config.json`) que ningún mecanismo oficial genera al abrir la sesión. Sin ellos el primer mensaje
   perdería las herramientas MCP. Se mantiene la preparación completa; queda como tarea independiente revisarlo
   cuando Codex u OpenCode ofrezcan un hook de sesión sin aprobación manual.
3. **Primera vez:** `foker init --skip-spec --skip-attribution --skip-git-hooks` con esos anfitriones.
   **Después:** añade anfitriones nuevos a `integrations.targets` (conserva comentarios) y ejecuta
   `foker sync --check`; solo si hay diferencias aplica `foker sync` (transaccional). Sin cambios, cero escrituras.
4. **Claude Code:** añade a `.claude/settings.json` un hook `SessionStart`
   (`node node_modules/@foker/install/dist/bin.js session --host claude-code`; ruta relativa, válida en bash,
   cmd y PowerShell). Reemplaza solo los comandos exactos que escribió una versión anterior del instalador.
5. **Confianza:** solo informa. Nunca la concede.
6. Guarda su estado en `.foker/install/state.json` (ignorado por Git).

No modifica perfiles de terminal ni configuración global, no sustituye ejecutables de otros proveedores, no
instala servicios persistentes y no ejecuta scripts del proyecto.

## Archivos

| Archivo | Origen |
|---|---|
| `foker.config.yaml`, `foker/rules.md`, `.gitignore` (reglas de `.foker`) | `foker init` |
| `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.mcp.json`, `.codex/`, `.opencode/`, `opencode.json`, `.agents/`, `foker/sync-manifest.json` | `foker sync`, según anfitriones |
| Hook `SessionStart` en `.claude/settings.json` | instalador |
| `.foker/install/state.json`, `.foker/install/lock.<n>`, `.foker/install/backup/` (solo si falla el gestor) | instalador |
| `package.json` (devDependencies), lockfile | gestor del proyecto, desde el comando único |

`foker init` desde el instalador no instala hooks de Git ni aplica Foker Attribution (modifican `.git/hooks` y
el README): actívalos con `npx foker git-sanitizer install` y `npx foker attribution`.

## Primera sesión

Con Claude Code, el hook se ejecuta al abrir la sesión. Abre el agente en la raíz del proyecto: iniciado desde
un subdirectorio, Claude Code no carga `.claude/settings.json` del directorio padre (comprobado con `claude -p`),
así que el hook no se ejecuta; no se fuerza con ningún mecanismo adicional. Iniciado en la raíz, el hook corre
con esa raíz como directorio de trabajo y la ruta relativa `node_modules/@foker/install/dist/bin.js` resuelve
el ejecutable del proyecto aunque luego se trabaje en subdirectorios. Ruta rápida: misma versión, mismo hash de
`foker.config.yaml`, mismo almacén de confianza (ruta, tamaño, fecha) y archivos gestionados presentes →
devuelve el contexto guardado sin cargar el motor y sin escribir nada. Si algo cambió (actualización del
paquete, configuración editada, instalación interrumpida), ejecuta el mismo `setup` sin preguntar. Imprime un
contexto breve (≈200 caracteres sin pendientes; ≈700 con idioma y confianza pendientes) que indica cómo usar
Foker y, si falta, pide al agente que pregunte el idioma una vez y explique la confianza. El hook nunca falla:
un error se convierte en una línea de contexto. El primer mensaje del usuario no se pierde.

En Codex, OpenCode, Antigravity y Devin no hay paso automático antes del primer mensaje: leen `AGENTS.md` y la
configuración MCP generados. Codex documenta hooks de proyecto, pero solo se cargan en proyectos de confianza y
cada hook requiere aprobación humana en `/hooks`; una prueba con `codex exec` en un proyecto sin confianza no
inyectó el hook. No se implementa: no se inventan mecanismos de activación. El hook de política de Codex
(`.codex/hooks.json`, [secretos](resolution.md#restricciones-en-los-anfitriones)) sí se genera y necesita esa
aprobación.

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
  nunca se toca. Límite: si el sistema reutiliza el PID de un proceso caído, borra `.foker/install/lock.*` a mano.
- **Archivos editados a mano:** se conservan y se informan (código de salida 1). Para regenerarlos:
  `npx foker sync --force`.
- **Desinstalación:** `foker sync` sin anfitriones retira bloques y claves gestionadas cuyo hash coincide con el
  manifiesto; se quita el hook; se borran los archivos creados por el instalador que solo contienen restos
  (`{}`, `@AGENTS.md`) y los directorios que quedan vacíos. `--purge` borra también `foker.config.yaml` y
  `foker/rules.md` si siguen idénticos a lo que se escribió. Nunca toca código de la aplicación ni contenido
  editado. `.gitignore` y `.foker/` (mapa, tareas) se conservan. Después: `npm uninstall @foker/install`.

## Compatibilidad

Verificado el 2026-12-19/20 en Linux x64 (Arch, Node 22.23.2) con paquetes reales: lote de `pnpm pack:local` y
un registro npm local temporal (Verdaccio en 127.0.0.1, ámbito `@foker/*` sin proxy: nada se publicó en npm).

| Anfitrión | Instrucciones | MCP | Inicio de sesión | Estado |
|---|---|---|---|---|
| Claude Code | `CLAUDE.md` → `AGENTS.md` | `.mcp.json` (aprobación en sesión interactiva) | Hook `SessionStart` | NATIVE; contexto recibido en ejecución real (`claude -p`) |
| Codex | `AGENTS.md` | `.codex/config.toml` | Hooks solo con confianza y aprobación humana: sin implementar | SUPPORTED; `AGENTS.md` verificado con `codex exec` |
| OpenCode | `AGENTS.md` | `opencode.json` | Plugins; eventos sin verificar | SUPPORTED; `AGENTS.md` verificado con `opencode run` |
| Antigravity | `AGENTS.md`, `.agents/rules` | `.agents/mcp_config.json` | Sin verificar | PARTIAL; no ejecutado |
| Devin | `AGENTS.md` (primeros 16 KiB) | `.devin/config.json` sin verificar | Sin verificar | PARTIAL; vía `AGENTS.md`, no ejecutado |

| Gestor | Comando único (registro local) | `foker` en `.bin` | Scripts del proyecto | Estado |
|---|---|---|---|---|
| npm 10 | `npx @foker/install` | sí | no se ejecutan | verificado |
| pnpm 11 | `pnpm dlx @foker/install` | sí | no se ejecutan | verificado |
| Yarn 4 (`nodeLinker: node-modules`) | `yarn dlx @foker/install` | sí | no se ejecutan | verificado |
| Yarn 4 PnP | — | sin `node_modules` | — | no soportado: el hook y el MCP necesitan `node_modules` |
| Bun 1.4 | `bunx @foker/install` | sí | no se ejecutan | verificado |

Notas: Yarn 4 pone en cuarentena paquetes recién publicados (`npmMinimalAgeGate`); en la prueba se desactivó
solo en el proyecto de prueba. `FOKER_INSTALL_SOURCE` (lote local) es solo para pruebas y solo con npm.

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
