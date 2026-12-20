# ADR-053 · Instalador zero-config `@foker/install`

- Estado: propuesto (issue #23, objetivo 0.1.6-alpha)
- Fecha: 2026-12-19

## Contexto

Empezar con Foker exige `npm install -D @foker/cli`, `foker init --targets …`, `foker trust` y `foker sync`
antes de abrir el agente. El issue #23 pide un solo paquete y que abrir el agente baste.

## Decisión

1. Paquete nuevo `@foker/install` (`packages/install`), dependiente de `@foker/cli`. Orquesta en proceso los
   comandos existentes (`init`, `sync`, `language`, `doctor`) mediante `main` y `runSync`; no duplica lógica de
   init, sync, trust ni resolución.
2. **Sin scripts de ciclo de vida.** pnpm 11 (`strictDepBuilds`) falla con scripts no aprobados, Yarn Berry y
   Bun no los ejecutan por defecto. La preparación es explícita: `npx foker-install`. Instalar nunca escribe en
   el proyecto.
3. Detección de anfitriones en tres niveles (instalado, configurado, activo). "Activo" solo por variables de
   entorno que el anfitrión pone a sus comandos, leídas por presencia. Sin señales, se preparan todos los
   anfitriones soportados: solo Claude Code tiene un hook verificado antes del primer mensaje.
4. Claude Code recibe un hook `SessionStart` gestionado por el instalador (no por `planSync`, para no cambiar la
   salida de `foker sync` de proyectos existentes). Ruta rápida sin escrituras por versión y hash de
   configuración; contexto breve; nunca falla.
5. La confianza no se concede nunca; se informa la acción (`foker trust` en TTY o `trust.grant` firmado en modo
   `enforced`, ADR-050).
6. Estado en `.foker/install/state.json` con cerrojo exclusivo; desinstalación vía `foker sync` sin anfitriones
   (hashes del manifiesto) y borrado solo de restos de archivos creados por el instalador.

## Consecuencias

- Flujo: `npm install -D @foker/install` + `npx foker-install` + abrir el agente (un comando más que el ideal
  del issue, por la decisión 2).
- En pnpm/Yarn/Bun hace falta `@foker/cli` directo para que hooks y MCP encuentren `foker`.
- Codex, OpenCode, Antigravity y Devin dependen de los archivos generados (`AGENTS.md`, MCP); sus hooks de
  sesión quedan pendientes de verificación.
- `foker init` desde el instalador omite hooks de Git, atribución y asistente de requisitos.
