<p align="center">
  <img src="assets/foker-logo.png" width="100%" alt="Foker: Build with AI. Use fewer tokens.">
</p>

<p align="center">
  <strong>Infraestructura determinista para agentes de IA que desarrollan software.</strong><br>
  Menos contexto, verificación automática y ninguna clave de API.
</p>

<p align="center">
  <a href="CHANGELOG.md"><img alt="Versión" src="https://img.shields.io/github/package-json/v/Luis000923/Foker?filename=packages%2Fcli%2Fpackage.json&label=versi%C3%B3n&color=blue"></a>
  <a href="https://www.npmjs.com/package/@foker/cli"><img alt="npm" src="https://img.shields.io/npm/v/@foker/cli?label=npm&color=blue"></a>
  <a href="https://github.com/Luis000923/Foker/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Luis000923/Foker/ci.yml?branch=main&label=CI"></a>
  <a href="LICENSE"><img alt="Licencia" src="https://img.shields.io/badge/licencia-AGPL--3.0--or--later-blue"></a>
  <img alt="Estado" src="https://img.shields.io/badge/estado-beta-orange">
</p>

<p align="center">
  <a href="https://foker.pdsx.org/">Web</a> ·
  <a href="docs/README.md">Documentación</a> ·
  <a href="docs/getting-started.md">Primeros pasos</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

> **EN:** Foker is deterministic infrastructure for AI coding agents: project maps, minimal context packs,
> an MCP server and automatic validation gates for TypeScript monorepos.

## ¿Qué es Foker?

Foker es una CLI y un servidor MCP que se instalan en tu repositorio para que tu agente de IA (Claude Code,
Codex, OpenCode o Google Antigravity) trabaje con menos contexto y con reglas claras.

**Foker no llama a ningún LLM.** Foker no se conecta a la API de ningún proveedor de modelos, no guarda claves de API
y no pone a trabajar a ningún agente por su cuenta (`foker doctor` y `foker agent detect` solo consultan la
versión y el estado de sesión de los CLI instalados). Es el agente que ya usas el que llama a Foker (por MCP o con `npx foker`), con su
propia sesión y su propia suscripción. Cuando Autofoker reparte el trabajo entre agentes especializados, Foker
prepara el plan, las instrucciones y los registros. El agente anfitrión lanza los subagentes dentro de su sesión. Por
eso Foker no añade coste de modelo propio: el consumo de tokens es el del agente.

Cómo funciona, en tres pasos:

1. **Mapa del proyecto.** Foker indexa símbolos, imports y dependencias sin gastar tokens.
2. **Contexto acotado.** Para cada tarea entrega al agente un Context Pack con el código más relevante,
   ordenado y con un presupuesto de tokens, en lugar de dejarle leer el repositorio entero.
3. **Checks deterministas.** Una tarea termina cuando los checks que una persona autorizó pasan; el agente no
   decide solo que está hecha.

Pensado para desarrolladores y equipos pequeños que usan agentes en monorepos TypeScript.

| Objetivo | Cómo lo aborda | Estado |
|---|---|---|
| Menos tokens | Context Packs acotados; repetidos con `task_id` ocupan un 84–89 % menos | Medido por superficie; En proceso |
| Contexto persistente | Estado de cada tarea en `.foker/`, fuera de la memoria del agente | Implementado |
| Menos coste y tiempo | Menos lecturas y menos reintentos; presupuestos de tokens | Objetivo |
| Automatización | Autofoker reparte el trabajo entre agentes especializados | Implementado; verificación por anfitrión pendiente |
| Seguridad | Comandos autorizados, alcance por tarea, secretos, dependencias | Implementado |
| Rendimiento | Núcleo en Rust y mapa incremental | Implementado |

## Novedades de 0.1.6 (candidata, aún sin publicar)

El detalle está en el [CHANGELOG](CHANGELOG.md) y en [docs/versions/0.1.6.md](docs/versions/0.1.6.md).

- **Licencia AGPL-3.0-or-later.** Las versiones hasta 0.1.5 siguen bajo Apache-2.0. Lo que construyes *con*
  Foker sigue siendo tuyo (ver [Licencia](#license--licencia)).
- **Token Budget** (`foker budget`): límites de tokens y de dinero por proyecto, sesión, tarea, agente,
  proveedor y fase, con reservas y consumo normalizado entre proveedores ([docs](docs/budget/README.md)).
- **De la idea al encargo** (`foker prompt`): convierte una petición llana en tareas, skills y criterios, sin gastar
  tokens ([docs](docs/prompt.md)).
- **Calidad del producto final** (`foker optimize`): rendimiento, accesibilidad, SEO y servidor, con línea base y
  umbrales ([docs](docs/performance.md)).
- **Imágenes como texto** (`foker vision`): se analizan una vez en local y se reutilizan ([docs](docs/vision.md)).
- **Inicio de sesión en los cuatro anfitriones**: Claude Code, Codex, OpenCode y Antigravity cargan Foker al abrirse;
  en Codex, después de que apruebes sus hooks con `/hooks` ([docs](docs/install.md)).
- **Más autonomía con las mismas garantías.** Foker diagnostica y resuelve solo los bloqueos seguros
  (`foker task diagnose|resolve`). Las personas pueden dar preautorizaciones acotadas (`foker approvals`).
  Cuando hace falta una persona, Foker lo dice al principio, con el comando exacto. Un agente nunca se concede
  confianza ni aprueba nada por sí mismo. En el benchmark simulado, las intervenciones evitables bajan de 26 a 0
  ([intervenciones](docs/autonomy/interventions.md), [benchmark](docs/autonomy/benchmark.md)).
- **Autofoker en proyectos existentes**: análisis de solo lectura, listas de tareas y reanudación en otro
  anfitrión (por ejemplo, empezar en Claude Code y terminar en Codex).
- **Confianza ligada a los comandos reales**: si cambia lo que ejecuta `npm test` (scripts, `.npmrc`,
  workspaces), la confianza se renueva con `foker trust` ([ADR-056](docs/adr/ADR-056-trust-bound-to-effective-commands.md)).
- **Instalación con un solo comando**: `npx @foker/install` sustituye a `npm install`, `foker init` y `foker sync`
  ([guía](docs/install.md)). En un proyecto PHP, Python o estático no crea `package.json` ni `node_modules`.
- **Proyectos en cualquier lenguaje** (`foker detect`): Foker describe la tecnología del proyecto y dice qué puede hacer
  de verdad con ella, sin imponer otra ([niveles y límites](docs/compatibility.md)).
- **Código antiguo y migraciones** (`/autofoker --legacy`, `foker migrate`): registra el comportamiento antes de
  cambiarlo, trabaja en una carpeta aislada y compara el resultado. Hay cinco rutas demostradas con aplicaciones
  sintéticas; en el resto solo cuenta la verificación de tu proyecto ([guía](docs/migration.md)).
- **Verificación formal**: modelos TLA+ de locks, transacciones, aprobaciones, migraciones, presupuestos y autonomía comprobados con TLC
  ([resumen y límites](docs/formal/README.md), [autonomía](docs/autonomy/formal-verification.md), [presupuestos](docs/budget/formal-verification.md)).
- **Inglés primero en el código**: instrucciones de agentes, skills y código nuevo en inglés; Foker responde en
  el idioma que elijas (`foker language`).

## Tecnologías

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-000000?logo=rust&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.14-5FA04E?logo=nodedotjs&logoColor=white)
![napi-rs](https://img.shields.io/badge/napi--rs-555555)
![tree-sitter](https://img.shields.io/badge/tree--sitter-555555)
![MCP](https://img.shields.io/badge/MCP-555555)
![pnpm](https://img.shields.io/badge/pnpm-F69220?logo=pnpm&logoColor=white)
![Vitest](https://img.shields.io/badge/Vitest-6E9F18?logo=vitest&logoColor=white)
![Biome](https://img.shields.io/badge/Biome-60A5FA?logo=biome&logoColor=white)

## Características principales

- **Project Map**: símbolos, imports y dependencias con tree-sitter y PageRank, sin gastar tokens.
- **Context Engine**: elige de forma reproducible qué ve el agente.
- **Tareas con gates**: alcance explícito, checks autorizados y evidencia sellada.
- **MCP y `foker sync`**: la misma configuración, skills y roles en los cuatro anfitriones.
- **Seguridad por defecto**: `foker trust`, escáner de secretos, `check-security` y `check-deps`.
- **Autofoker**: de la idea a un MVP con agentes especializados (`/autofoker --full`).
- **Token Budget** *(0.1.6)*: presupuestos por proyecto, sesión, tarea y agente, reservas y consumo normalizado entre proveedores (`foker budget`).
- **Resolución de bloqueos** *(0.1.6)*: diagnóstico determinista, preautorizaciones humanas acotadas y aviso temprano cuando hace falta una persona.
- **Integridad**: aprobaciones firmadas con SSHSIG, commits atestados y recuperación transaccional.

## Inicio rápido

Requisitos: Node.js 22.14 o superior y Git, en macOS, Linux (glibc) o Windows x64. Un solo comando, desde la raíz
del proyecto:

```sh
npx @foker/install
```

Instala Foker con el gestor del proyecto (npm, pnpm, Yarn o Bun), detecta tus agentes y los deja configurados.
No concede confianza: una persona revisa y autoriza los comandos con `npx foker trust`. Opciones, compatibilidad
por anfitrión y desinstalación en [Instalación con @foker/install](docs/install.md).

> **Disponible con la 0.1.6.** `@foker/install` aún no está publicado en npm y hoy el comando falla con
> `E404`. Hasta entonces, instala la 0.1.5 así:
>
> ```sh
> npm install -D @foker/cli@0.1.5
> npx foker init --targets claude-code   # también codex, opencode, antigravity
> npx foker trust                        # una persona revisa y autoriza los comandos
> npx foker map
> ```

Abre el proyecto en el agente. El agente sigue este flujo en cada tarea (también puedes ejecutarlo tú):

```sh
npx foker task begin "Corregir el cálculo" --scope 'src/**' --json
npx foker context --task <task_id> --anchor src/calculo.ts
npx foker task submit <task_id> --summary "Cálculo corregido"
```

La tarea termina cuando `submit` devuelve `COMPLETED`. Más en [Primeros pasos](docs/getting-started.md).

## Métricas de rendimiento

Versión 0.1.5, medida en Linux x64 (i7-13620H). Tokens estimados con `bytes-lf/3.2@1`.

| Métrica | Valor |
|---|---:|
| Context Pack del repo Foker | 5594–5904 tokens |
| Pack repetido con `task_id` | 641–950 tokens |
| Ahorro frente a un agente sin Foker | No demostrado |
| Arranque de la CLI | 106 ms |
| `foker init` / crear proyecto `nextjs-turbo` | 226 ms / 274 ms |
| Memoria de `map` y `context` | 142–144 MiB |
| Compilación del addon Rust / TypeScript | 51,9 s / 1,5 s |
| Paquete comprimido (Linux x64) | 3,5 MB |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/benchmarks/charts/tokens-context-dark.svg">
  <img src="docs/benchmarks/charts/tokens-context-light.svg" width="100%" alt="Context Pack de 0.1.5: el primer pack ocupa entre 5594 y 5904 tokens y el repetido con task_id entre 641 y 950">
</picture>

Metodología y resultados completos: [benchmarks](docs/benchmarks/README.md).

## Verificación formal

Los mecanismos donde un fallo costaría trabajo o permisos (locks, `foker sync`, aprobaciones firmadas, pausas, checkpoints,
migraciones, presupuestos) tienen modelos TLA+ que TLC recorre por completo dentro de dominios pequeños: dos o tres procesos,
pocos fallos y pocas operaciones. Han servido para encontrar y corregir defectos reales, cada uno con su prueba.

No es una demostración de que Foker sea correcto: el código se une a los modelos con pruebas y revisión, y un fallo que
necesite un dominio mayor no se vería. Usar Foker no requiere Java ni TLC.

[Informe: inventario, resultados, garantías y límites](docs/formal/VERIFICATION-REPORT.md) ·
[Guía](docs/formal/README.md) · [Trazabilidad](docs/formal/traceability.md)

## Documentación

| | |
|---|---|
| [Primeros pasos](docs/getting-started.md) | [Integración con IA](docs/ai-integration.md) |
| [Arquitectura](docs/architecture.md) | [CLI](docs/cli.md) |
| [Autofoker](docs/autofoker/README.md) | [Benchmarks](docs/benchmarks/README.md) |
| [Token Budget](docs/budget/README.md) | [Capacidades por proveedor](docs/budget/provider-capabilities.md) |
| [Autonomía e intervenciones](docs/autonomy/interventions.md) | [Instalación con @foker/install](docs/install.md) |
| [Historial de versiones](docs/versions/README.md) | [Roadmap](docs/roadmap.md) |

Índice completo: [docs/README.md](docs/README.md).

## Comunidad

- [Contribuir](CONTRIBUTING.md) y [desarrollo](docs/development.md).
- [Reportar un error](https://github.com/Luis000923/Foker/issues) o [una vulnerabilidad](SECURITY.md).
- Créditos en [COLLABORATORS.md](COLLABORATORS.md) y [NOTICE](NOTICE).

## License / Licencia

**English.** Foker is distributed under [AGPL-3.0-or-later](LICENSE). If you modify Foker and distribute it,
or let users interact with a modified version over a network, you must offer its source code under the same
license (AGPL section 13). Applications you build *with* Foker are your own work: you can license them as you
choose, including commercially; files Foker copies into your project are covered by the additional
permission in [LICENSE-EXCEPTION.md](LICENSE-EXCEPTION.md). Details and third-party notices: [NOTICE](NOTICE); third-party license texts are in [LICENSES/](LICENSES/README.md).
Versions up to 0.1.5 were released under Apache-2.0 and keep that license.

**Español.** Foker se distribuye bajo [AGPL-3.0-or-later](LICENSE). Si modifica Foker y lo distribuye, o
permite que usuarios interactúen por red con una versión modificada, debe ofrecer su código fuente bajo la
misma licencia (sección 13 de la AGPL). Las aplicaciones que cree *con* Foker son obra suya: puede
licenciarlas como quiera, también comercialmente; los archivos que Foker copia en su proyecto están cubiertos
por el permiso adicional de [LICENSE-EXCEPTION.md](LICENSE-EXCEPTION.md). Detalles y avisos de terceros:
[NOTICE](NOTICE); los textos de licencia de terceros están en [LICENSES/](LICENSES/README.md). Las versiones hasta 0.1.5 se publicaron bajo Apache-2.0 y conservan esa licencia.
