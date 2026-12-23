# Historial de versiones

Cada versión documenta su fecha, estado, objetivo, cambios, límites y evidencias (commits, PR, tags y
releases). El resumen por versión en formato Keep a Changelog está en [CHANGELOG.md](../../CHANGELOG.md).

| Versión | Fecha | Estado | Objetivo |
|---|---|---|---|
| [0.1.6](0.1.6.md) | — | Candidata, sin publicar | Instalador, Token Budget, resolución de bloqueos, motores de prompts, rendimiento y visión, y licencia AGPL |
| [0.1.5](0.1.5.md) | 2026-12-14 | npm `latest` y `beta` | Cinco plataformas y estabilidad del CLI |
| 0.1.4 | — | No existe | Se saltó: 0.1.5 reúne todo lo posterior a 0.1.3 |
| [0.1.3](0.1.3.md) | 2026-12-09 (npm: 2026-12-10) | Pre-release, npm `beta` | Autofoker e integridad transaccional |
| [0.1.1 y 0.1.2](0.1.1-0.1.2.md) | 2026-10-14 | Solo en el repositorio | Correcciones tras la primera instalación |
| [0.1.0-beta.0](0.1.0-beta.0.md) | 2026-10-14 | npm (fue `latest` hasta 0.1.5) | Primera beta instalable |
| [0.0.0](0.0.0.md) | 2026-10-14 | Tag de Git; en npm solo el marcador `0.0.0-stage` | MVP |

## Evidencias

- Tags: `v0.0.0` (`13e18d9`), `v0.1.3` (`41e1e32`) y `v0.1.5` (`2f8df08`).
- Release de GitHub: [v0.1.3](https://github.com/Luis000923/Foker/releases/tag/v0.1.3).
- npm: `npm view @foker/cli time` devuelve `0.0.0-stage`, `0.1.0-beta.0`, `0.1.3` y `0.1.5`.
- Smoke del registro de 0.1.5 en las cinco plataformas: run [49206506056](https://github.com/Luis000923/Foker/actions/runs/49206506056).
- Los cambios de versión de los manifiestos están en `git log -L '/"version"/,+1:packages/cli/package.json'`.

## Criterio

- Solo se documentan versiones con evidencia: un cambio de versión en los manifiestos, un tag o una
  publicación en npm.
- Un cambio se atribuye a una versión si su commit está entre el cambio de versión anterior y el suyo.
- Lo planificado figura en el [roadmap](../roadmap.md), nunca como funcionalidad de una versión.
