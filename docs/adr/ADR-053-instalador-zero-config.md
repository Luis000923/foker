# ADR-053 · Instalador zero-config `@foker/install`

- Estado: propuesto (issue #23). Implementado en `main` (PR #42), incluido en la 0.1.6; pendiente de aceptación
- Fecha: 2026-12-19

## Contexto

Empezar con Foker exige `npm install -D @foker/cli`, `foker init --targets …`, `foker trust` y `foker sync`
antes de abrir el agente. El issue #23 pide un solo paquete y que abrir el agente baste.

## Decisión

1. Paquete nuevo `@foker/install` (`packages/install`), dependiente de `@foker/cli`. Orquesta en proceso los
   comandos existentes (`init`, `sync`, `language`, `doctor`) mediante `main` y `runSync`; no duplica lógica de
   init, sync, trust ni resolución.
2. **Sin scripts de ciclo de vida.** pnpm 11 (`strictDepBuilds`) falla con scripts no aprobados, Yarn Berry y
   Bun no los ejecutan por defecto. La preparación es explícita: `npx @foker/install` (ejecución temporal).
   Ese comando, por orden de la persona, añade `@foker/install` y `@foker/cli` como `devDependencies` exactas
   con el gestor del lockfile, sin scripts de ciclo de vida, con copia y restauración de `package.json` y
   lockfile si el gestor falla, y cede el control a la copia del proyecto. Instalar el paquete por sí solo no
   escribe archivos de Foker.
3. Detección de anfitriones en tres niveles (instalado, configurado, activo). "Activo" solo por variables de
   entorno que el anfitrión pone a sus comandos, leídas por presencia. Selección: explícita; configurados ∪
   activos; instalados en `PATH`; sin señales, todos los soportados.
4. Claude Code recibe un hook `SessionStart` gestionado por el instalador (no por `planSync`, para no cambiar la
   salida de `foker sync` de proyectos existentes). Ruta rápida sin escrituras por versión y hash de
   configuración; contexto breve; nunca falla.
5. La confianza no se concede nunca; se informa la acción (`foker trust` en TTY o `trust.grant` firmado en modo
   `enforced`, ADR-050).
6. Estado en `.foker/install/state.json` con cerrojo exclusivo; desinstalación vía `foker sync` sin anfitriones
   (hashes del manifiesto) y borrado solo de restos de archivos creados por el instalador.

## Consecuencias

- Flujo: `npx @foker/install` + abrir el agente. El paso de instalación de paquetes sigue visible en la
  salida; `node_modules` no se revierte si el gestor falla.
- Yarn PnP no está soportado (hook y MCP necesitan `node_modules`).
- Codex, OpenCode, Antigravity y Devin dependen de los archivos generados (`AGENTS.md`, MCP); sus hooks de
  sesión quedan pendientes de verificación.
- `foker init` desde el instalador omite hooks de Git, atribución y asistente de requisitos.
