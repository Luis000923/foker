# Contribuir a Foker

Las mismas reglas aplican a personas y a agentes de IA.

## Requisitos

- Node.js ≥ 22.14 y pnpm (versión fijada en `package.json` → `packageManager`).
- Rust estable fijado en `rust-toolchain.toml` (rustup lo instala solo).
- `cargo install cargo-nextest cargo-deny --locked`.

Guía de entorno y comandos: [`docs/development.md`](docs/development.md).

## Flujo

1. Elige un issue `FKR-NNN` de [`spec/ROADMAP-BACKLOG.md`](spec/ROADMAP-BACKLOG.md) cuyas
   dependencias estén cerradas.
2. Crea la rama `feat/FKR-NNN-<slug>` (o `fix/…`, `docs/…`).
3. Implementa con tests. Commits en formato Conventional Commits.
4. Abre un PR. CI debe estar verde en Linux, macOS y Windows.

## License of contributions

Unless explicitly stated otherwise, contributions to Foker are submitted under AGPL-3.0-or-later,
following the inbound-equals-outbound principle.

Material that Foker copies into user projects (templates, skills, roles, agent instructions, generated
configuration) is also covered by the additional permission in [LICENSE-EXCEPTION.md](LICENSE-EXCEPTION.md).
By contributing to those components you agree that your contribution may be distributed under that
permission and, if a component is later published separately under MIT (see NOTICE, "Future components"),
under MIT for that component. Do not add third-party code without its license, copyright notice and an
entry in NOTICE; keep third-party files under their original license (SPDX header).

## English-First Code Policy

All new code in the framework and its generators is written in technical English. This covers variables,
functions, methods, classes, interfaces, types, enums, constants, modules, new files and directories,
comments, docstrings, tests and test names, internal logs and technical messages, branch names, commit
messages, new technical documentation, agent instructions, skill definitions and the code Foker generates.

```ts
// Incorrect
const usuarioActivo = obtenerUsuario();
function validarPermisos() {}

// Correct
const activeUser = getUser();
function validatePermissions() {}
```

- Do not mass-refactor historical code just to translate identifiers, and never break public APIs or
  persisted structures (schemas, ledgers, configuration keys, error codes).
- Allowed exceptions: UI translations and localized text, content the user asks for, linguistic test
  data, proper nouns, external APIs, legacy contracts, official legal texts and multilingual documentation.
- The language of the code is independent of the language of the product: an application with a Spanish
  interface keeps its source code in English.
- `INTERNAL_LANGUAGE = English` for code, agent instructions, delegations and structured results;
  `RESPONSE_LANGUAGE` is the user's preference for replies, questions, reports and user-facing messages.

## Attribution

Credit every person who contributed to a commit with the official Git trailer, using a verified address
(the public GitHub noreply address `ID+login@users.noreply.github.com` or one the person published):

```text
Co-authored-by: Name <ID+login@users.noreply.github.com>
```

Never invent addresses or use private ones without permission. Co-authorship credits contribution; it does
not transfer or grant copyright ownership. History is never rewritten to add attribution.

## Definition of Done

- Código + tests + documentación del área actualizada.
- `pnpm verify` en verde (fmt, clippy, Biome, tsc, regla de dependencias, generados y tests).
- `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings` y `cargo deny check` en verde.
- Criterios de aceptación del issue cumplidos y verificados.

## Reglas de arquitectura

- **Grafo de módulos** (FOKER-SPEC §4.2, REQ-REPO-001): ningún módulo depende de otro situado a su
  derecha. `pnpm check:deps` lo verifica en CI.

  ```text
  Rust:   foker-map ──► foker-context ──► foker-napi
          foker-vision ────────────────► foker-napi
  TS:     @foker/schemas ◄── @foker/policy ◄── @foker/engine ◄── @foker/mcp ◄── foker (cli)
          @foker/core ◄── @foker/engine
          @foker/schemas ◄── @foker/integrations ◄── foker (cli)
  ```

- `foker-napi` no contiene lógica de dominio (REQ-NAPI-001).
- Los contratos (API nativa, JSON Schemas, formatos versionados, herramientas MCP) no cambian sin ADR.
- TypeScript `strict`, sin `any` explícito. Biome es la única herramienta de lint y formato para TS/JSON.
- Rust sin `unsafe`, `clippy -D warnings`.

## Calidad (FOKER-SPEC §19.2)

Cobertura orientativa ≥ 80 % de líneas en `foker-map`, `foker-context`, `@foker/policy` y `@foker/engine`.
Cada bug corregido añade un caso de regresión.

## CI

| Workflow | Disparador | Qué hace |
|---|---|---|
| `ci.yml` | PR y push a `main` | `lint` (fmt, clippy, deny, biome, tsc, regla de dependencias) → `migrations` y `test` en 4 sistemas (build, `cargo test` y `vitest`, repartido por duración en macOS y Windows) |
| `nightly.yml` | Cada noche y manual | Todas las pruebas de Rust y Vitest en las 6 plataformas nativas (y el instalador, salvo en Windows ARM64), sin cachés de compilación ni reparto y con el directorio temporal predeterminado (salvo en Windows ARM64) |
| `release.yml` | Manual, PR que toca el addon y tag estable `vX.Y.Z` | `build` del addon en 6 targets → `smoke` de cada artefacto empaquetado en su runner nativo. Con un tag sin guion, además: CI completo → `pack` → `publish` en npm con trusted publishing → GitHub Release como Latest (FKR-080) |
| `release-beta.yml` | Manual | `build` en las 5 plataformas soportadas → `smoke` nativo → `pack`: tarballs npm de `@foker/core` y los paquetes de plataforma como artefacto. No publica |

`benchmark.yml` llega con su issue (FOKER-SPEC §21.2). Todas las
Actions se fijan por SHA y cada job tiene permisos mínimos.

## Documentación (§23)

| Área | Documentos |
|---|---|
| Entrada | [README](README.md), [primeros pasos](docs/getting-started.md), esta guía |
| Diseño | [Arquitectura](docs/architecture.md), [mapa](docs/project-map.md), [contexto](docs/context-engine.md), [ADRs](docs/adr/README.md) |
| Desarrollo y calidad | [Desarrollo](docs/development.md) |
| Uso | [Agentes](docs/agents.md), [tareas](docs/tasks.md), [skills](docs/skills.md), [MCP](docs/mcp.md), [integraciones](docs/integrations/README.md), [verificación](docs/integrations/verification.md), [plantillas](docs/templates.md) |
| Seguridad | [Divulgación](SECURITY.md), [seguridad](docs/security.md), [trust/checks](docs/config-trust-exec.md), [secretos](docs/findings-secrets.md) |
| Referencias generadas | [CLI](docs/cli.md): test docs.test.ts de CLI; [configuración](docs/configuration.md): `node packages/schemas/scripts/generate.mjs` o test docs.test.ts de schemas con UPDATE_SNAPSHOTS=1 |

REQ-DOC-001: CI comprueba ambas referencias; ten en cuenta
regenerar. Documenta pendientes con su issue; no presentes la especificación como comportamiento
implementado ni edites a mano archivos generados.
