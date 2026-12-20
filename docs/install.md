# Instalación con `@foker/install`

> Estado: **sin publicar en npm** (objetivo 0.1.6-alpha). Hasta la publicación, se prueba con el lote
> local de `pnpm pack:local`. El flujo tradicional de [Primeros pasos](getting-started.md) sigue vigente.

`@foker/install` prepara Foker en un proyecto con un solo comando. No reimplementa nada: orquesta los
comandos existentes del CLI (`foker init`, `foker sync`, `foker language`, `foker doctor`) en el mismo proceso
([ADR-053](adr/ADR-053-instalador-zero-config.md)).

## Uso

```sh
npm install -D @foker/install
npx foker-install
```

Después abre el agente en el directorio (`claude`, `codex`, `opencode`…). `npx @foker/install` equivale a
`npx foker-install`.

| Gestor | Comando |
|---|---|
| npm | `npm install -D @foker/install` y `npx foker-install` |
| pnpm | `pnpm add -D @foker/install @foker/cli` y `pnpm exec foker-install` |
| Yarn | `yarn add -D @foker/install @foker/cli` y `yarn foker-install` |
| Bun | `bun add -d @foker/install @foker/cli` y `bunx foker-install` |

pnpm, Yarn y Bun solo enlazan los ejecutables de dependencias directas: sin `@foker/cli` directo no existe
`foker` en `node_modules/.bin` y el hook y el servidor MCP (`npx --no-install foker`) no arrancan. El instalador
lo detecta y lo avisa.

### Por qué no hay `postinstall`

El paquete no declara scripts de ciclo de vida. pnpm 11 falla la instalación si una dependencia trae scripts
sin aprobar (`strictDepBuilds`), Yarn Berry y Bun no ejecutan scripts de dependencias por defecto y npm avanza
hacia scripts opt-in. Un `postinstall` habría roto o no ejecutado la instalación en la mayoría de gestores, y
habría escrito en el proyecto sin una orden explícita. Por eso `--ignore-scripts` no cambia nada: instalar el
paquete nunca escribe en el proyecto; lo hace `npx foker-install`.

## Qué hace

1. **Raíz del proyecto.** El `foker.config.yaml` más cercano o el `package.json` más cercano que declara
   `@foker/install`; si no, el directorio actual con `package.json`. Nunca `/` ni el directorio personal. Un
   paquete que solo depende de `@foker/install` de forma transitiva no se configura.
2. **Anfitriones.** Distingue *instalado* (ejecutable en `PATH`, solo informativo), *configurado* (archivos del
   anfitrión o `integrations.targets`) y *activo* (variable de entorno que el anfitrión pone a sus comandos:
   `CLAUDECODE`, `CODEX_SANDBOX`/`CODEX_SANDBOX_NETWORK_DISABLED`, `OPENCODE`; solo se lee su presencia). Un
   directorio de configuración no prueba que un agente esté activo.
   Selección: `--host` explícito; si no, configurados ∪ activos; sin ninguna señal, los cuatro anfitriones
   soportados, porque Codex, OpenCode y Antigravity no ofrecen un hook verificado antes del primer mensaje y el
   agente que se abra después debe encontrar sus archivos. Nunca elige uno solo en silencio.
3. **Primera vez:** `foker init --skip-spec --skip-attribution --skip-git-hooks` con esos anfitriones.
   **Después:** añade anfitriones nuevos a `integrations.targets` (conserva comentarios) y ejecuta
   `foker sync --check`; solo si hay diferencias aplica `foker sync` (transaccional). Sin cambios, cero escrituras.
4. **Claude Code:** añade a `.claude/settings.json` un hook `SessionStart`
   (`npx --no-install foker-install session --host claude-code`).
5. **Confianza:** solo informa. Nunca la concede.
6. Guarda su estado en `.foker/install/state.json` (ignorado por Git).

No instala nada global, no modifica perfiles de terminal ni configuración global, no sustituye ejecutables de
otros proveedores, no ejecuta scripts del proyecto y no descarga actualizaciones.

## Archivos

| Archivo | Origen |
|---|---|
| `foker.config.yaml`, `foker/rules.md`, `.gitignore` (reglas de `.foker`) | `foker init` |
| `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.mcp.json`, `.codex/`, `.opencode/`, `opencode.json`, `.agents/`, `foker/sync-manifest.json` | `foker sync`, según anfitriones |
| Hook `SessionStart` en `.claude/settings.json` | instalador |
| `.foker/install/state.json`, `.foker/install/lock.<n>` | instalador |

`foker init` desde el instalador no instala hooks de Git ni aplica Foker Attribution (modifican `.git/hooks` y
el README): actívalos con `npx foker git-sanitizer install` y `npx foker attribution`.

## Primera sesión

Con Claude Code, el hook se ejecuta al abrir la sesión. Ruta rápida: misma versión del instalador y mismo hash
de `foker.config.yaml` que en la última ejecución completa → no escribe nada. Si algo cambió (actualización del
paquete, configuración editada, instalación interrumpida), ejecuta el mismo `setup` sin preguntar. Imprime un
contexto breve (≈200 caracteres sin pendientes; ≈700 con idioma y confianza pendientes) que indica cómo usar
Foker y, si falta, pide al agente que pregunte el idioma una vez y explique la confianza. El hook nunca falla:
un error se convierte en una línea de contexto. El primer mensaje del usuario no se pierde.

En Codex, OpenCode, Antigravity y Devin no hay paso automático antes del primer mensaje: leen `AGENTS.md` y la
configuración MCP generados por `npx foker-install`.

## Confianza y autorización

Instalar ≠ configurar ≠ confiar ≠ autorizar operaciones. El instalador nunca llama a `foker trust`, no crea
aprobaciones y no reduce controles. Si el proyecto tiene comandos de validación y no hay confianza vigente,
indica la acción: `npx foker trust` en un terminal de la persona (lista los comandos que autoriza para este
repositorio), o el desafío firmado `trust.grant` en modo `enforced` (ADR-050). Una confianza vigente se reconoce
y no se vuelve a pedir.

## Idioma

`--language es|en` o `FOKER_LANGUAGE`. Sin preferencia y con TTY, `npx foker-install` muestra el selector
bilingüe existente en la primera ejecución; sin TTY no bloquea: el aviso aparece en la salida y en el contexto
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

Verificado el 2026-12-19 en Linux x64 (Arch, Node 22.23.2) con el lote local.

| Anfitrión | Instrucciones | MCP | Inicio de sesión | Estado |
|---|---|---|---|---|
| Claude Code | `CLAUDE.md` → `AGENTS.md` | `.mcp.json` (aprobación en sesión interactiva) | Hook `SessionStart` | NATIVE; ejecución real verificada (`claude -p`) |
| Codex | `AGENTS.md` | `.codex/config.toml` | Hooks en documentación, sin implementar | SUPPORTED; `AGENTS.md` verificado con `codex exec` |
| OpenCode | `AGENTS.md` | `opencode.json` | Plugins; eventos sin verificar | SUPPORTED; `AGENTS.md` verificado con `opencode run` |
| Antigravity | `AGENTS.md`, `.agents/rules` | `.agents/mcp_config.json` | Sin verificar | PARTIAL; no ejecutado |
| Devin | `AGENTS.md` (primeros 16 KiB) | `.devin/config.json` sin verificar | Sin verificar | PARTIAL; vía `AGENTS.md`, no ejecutado |

| Gestor | Instalación | Bin `foker` transitivo | Estado |
|---|---|---|---|
| npm 10 | sí | enlazado | verificado |
| npm `--ignore-scripts` | sí (sin efecto: no hay scripts) | enlazado | verificado |
| pnpm 11 | sí (sin fallo de `strictDepBuilds`) | no: añadir `@foker/cli` | verificado |
| Bun 1.4 | sí | no verificado | verificado (`bunx foker-install`) |
| Yarn 4 | — | — | no verificado (Yarn no disponible) |

Windows, macOS y Linux ARM: sin verificar en esta iteración (no hay CI del instalador todavía).

## Problemas frecuentes

| Síntoma | Acción |
|---|---|
| `no project found` | Ejecuta desde el proyecto o pasa `--cwd` |
| `another Foker install is running` | Espera; si el proceso murió, se libera solo en la siguiente ejecución |
| `kept (edited by hand)` | Revisa el archivo; `npx foker sync --force` para regenerarlo |
| `"foker" command is not linked` | Añade `@foker/cli` como devDependency |
| El agente no ve el contexto de Foker | `npx foker-install status`; en Claude Code, aprueba el servidor MCP `foker` |
