# Benchmarks

El contexto de la 0.1.6, en este repositorio y en 20 ajenos, está en [context-0.1.6.md](context-0.1.6.md).

## Resumen de 0.1.5

Medido el 2026-12-14 sobre `bd1fdcc`. Máquina: Intel i7-13620H con 16 hilos, Linux x64 y Node 22.23.2.
Los tokens son **estimados** con `bytes-lf/3.2@1`: ningún tokenizador de proveedor los ha contado. Los
tiempos solo se pueden comparar en la misma máquina.

| Métrica | Valor | Fuente |
|---|---:|---|
| Context Pack del repo Foker (3 escenarios) | 5594–5904 tokens | [tokens-0.1.5.md](tokens-0.1.5.md) |
| Context Pack repetido con `task_id` | 641–950 tokens (−84 % a −89 % frente al primer pack) | [tokens-0.1.5.md](tokens-0.1.5.md) |
| `tools/list` de MCP | 8790 tokens | [tokens-0.1.5.md](tokens-0.1.5.md) |
| Ahorro frente a un agente sin Foker | **No demostrado**: A/B con 42 sesiones de Claude Code, B gastó un 6 % más | [fsde/benchmark.md](../fsde/benchmark.md) |
| Recall del pack (94 tareas del historial) | 0,48 | [selfdev.md](selfdev.md) |
| Arranque (`foker --version`) | 106 ± 6 ms | hyperfine, 15 ejecuciones |
| `foker map` / `foker context` sobre este repo | 320 ± 9 ms / 335 ± 15 ms | hyperfine, 10 ejecuciones |
| Memoria (RSS máxima) de `map` / `context` | 144 MiB / 142 MiB | hyperfine, 10 ejecuciones |
| `foker init` en un proyecto npm vacío | 226 ± 9 ms | hyperfine, 10 ejecuciones |
| Crear un proyecto `nextjs-turbo` (sin `pnpm install`) | 274 ± 6 ms | hyperfine, 10 ejecuciones |
| Compilación: addon Rust (release) / TypeScript | 51,9 s / 1,5 s | `time pnpm build:native` / `time pnpm build` |
| Tarballs de la CLI con Linux x64 (comprimido) | 3,5 MB, de ellos 2,8 MB del addon | `node scripts/pack-local.mjs` |
| Instalado (`node_modules` de un proyecto npm vacío) | 35 MB, de ellos 15 MB de `@foker/*` | `du -sh` |

### Gráficas

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="charts/tokens-context-dark.svg">
  <img src="charts/tokens-context-light.svg" width="100%" alt="Context Pack de 0.1.5: primer pack de 5594 a 5904 tokens; repetido con task_id de 641 a 950">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="charts/tokens-tools-list-dark.svg">
  <img src="charts/tokens-tools-list-light.svg" width="100%" alt="tools/list de MCP: 25039 tokens en 0.1.2, 8790 en 0.1.3 y 8790 en 0.1.5">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="charts/latency-dark.svg">
  <img src="charts/latency-light.svg" width="100%" alt="Latencia p50 de 0.1.3 frente a 0.1.5: version 111 a 93 ms, map 231 a 207, context 249 a 215 y 250 a 226, MCP en frío 377 a 359, MCP en caliente 32 a 37">
</picture>

Las genera `pnpm bench:charts` (`scripts/bench-charts.ts`) a partir de `tokens-0.1.5.json` y `tokens.json`, en
versión clara y oscura. El valor exacto de cada barra está rotulado y las tablas de esta página lo repiten.

Frente a 0.1.3, los tokens de todas las superficies son idénticos y la latencia de la CLI baja entre un 9 %
y un 18 %. MCP en caliente sube de 32 a 37 ms (p50). Los detalles están en [tokens-0.1.5.md](tokens-0.1.5.md).

Reproducir, desde la raíz y con las dependencias instaladas:

```sh
pnpm build:native && pnpm build
pnpm bench:tokens -- --baseline-ref 80979ea --fixture-ref bfca7de --runs 7
pnpm bench:selfdev -- --commits 200
pnpm bench:charts
node scripts/pack-local.mjs --out /tmp/lote
```

`--fixture-ref bfca7de` es obligatorio cuando la referencia base ya incluye `foker.config.yaml`. Sin él,
`foker init` falla en el fixture y el script aborta. Para medir arranque, `init` y memoria, instala el lote
en un proyecto `npm init -y` y ejecuta `hyperfine` sobre `node_modules/.bin/foker`.

## Informes

`tokens.md` y `tokens.json` los genera `scripts/bench-tokens.ts`; no se editan a mano.

```sh
pnpm build:native && pnpm build
pnpm bench:tokens -- --baseline-ref <ref> --runs 7 --out docs/benchmarks/tokens.md --json docs/benchmarks/tokens.json
```

`--baseline-ref` compila esa referencia en un worktree temporal (con su propio `CARGO_TARGET_DIR`) y
lo borra al terminar; `--baseline-bin` usa una CLI ya compilada. El script sale con código 1 si el
candidato pierde retención que el baseline tenía o si una salida no es determinista.

## Cómo leer `tokens.md` (sesión 2, baseline `bfca7de`)

- **Project Map (`foker://map/outline`) sube de 75 a 1714 tokens: corrige un bug, no es una
  regresión.** El recurso trataba `project.files` (un array) como objeto y listaba índices
  (`0: `, `1: `…) sin rutas ni símbolos. Ahora da las 50 rutas de mayor PageRank con hasta 12
  nombres exportados cada una. El mismo error dejaba sin archivos la comprobación de rutas
  protegidas de `foker_task_begin` y `task begin` (solo quedaba la heurística por glob).
- **aurora sube un 15,5 %** porque el pack incluye ahora las secciones relevantes de
  `REQUIREMENTS.md` (la cabecera `x-signature` que pide el escenario). Sin ellas, el agente tendría
  que leer el documento entero aparte.
- **`validate` en éxito pasa de 5 a 11 tokens** (añade checks y tiempo). En fallo, la salida humana
  ya basta para actuar: 51 tokens frente a 233 del baseline, que exigía repetir con `--json`.
- **JSON-RPC completo** cuenta `content` y `structuredContent`: el texto del pack va en ambos por
  compatibilidad con clientes que leen solo uno de los dos.
- **`tools/list`** mide el JSON de las herramientas tal como se publica. Cuánto de él llega al
  modelo depende del anfitrión: algunos solo inyectan nombre, descripción y esquema de entrada.
- **Latencias**: p50/p95 de procesos reales en la máquina que ejecuta el script; comparables solo
  dentro del mismo informe. `mcp_context_cold` va desde el arranque del proceso hasta la primera
  respuesta, carga de módulos incluida.
- **Retención** es un oráculo de 5 escenarios (cadenas que el agente necesita ver). No sustituye a
  una batería de calibración amplia.

## Línea base de autodesarrollo (`selfdev.md`)

`selfdev.md` y `selfdev.json` los genera `scripts/bench-selfdev.ts` (ADR-047); no se editan a mano.

```sh
pnpm build:native && pnpm build
pnpm bench:selfdev -- --commits 200 --out docs/benchmarks/selfdev.md --json docs/benchmarks/selfdev.json
```

Cada commit no-merge que toca ≤ 6 archivos de código es una tarea: consulta = asunto, oro = archivos
cambiados, árbol = commit padre. Mide recall del pack y tokens estimados; no usa LLM y es determinista.
El asunto de un commit es más corto que una petición real, así que el recall es una cota prudente.

## Optimizador de salida (`exec.md`)

`exec.md` y `exec.json` los genera `pnpm bench:exec` (`scripts/bench-exec.ts`) sobre el corpus
congelado `bench/exec-corpus/` (salidas reales; `pnpm bench:exec:corpus` lo regenera y exige el árbol
en verde, porque los fixtures `*-repo` ejecutan las validaciones del propio repo). Determinista
salvo latencia, CPU y RAM. No ejecuta modelos. Criterios v1 en la cabecera del script.
