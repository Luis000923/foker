# Roadmap

Lo que figura aquí **no está implementado**. Cada punto enlaza el documento que lo define. El estado de lo
que ya existe está en el [historial de versiones](versions/README.md).

## Siguiente: publicar 0.1.6

La candidata y sus requisitos pendientes están en [versions/0.1.6.md](versions/0.1.6.md).

- Publicar en npm los 15 paquetes (10 de Foker, incluido `@foker/install`, y 5 nativos) y mover el dist-tag
  `latest` a 0.1.6.
- Recorrer la CLI y el instalador desde npm con el workflow «Smoke del registro»
  ([.github/workflows/smoke-registry.yml](../.github/workflows/smoke-registry.yml), issue #46).

## Integridad (FTIE-7)

Diseño y decisiones: [ftie-7.md](fsde/ftie-7.md), [handoff.md](fsde/handoff.md) y
[ADR-050](adr/ADR-050-ftie7-linealizacion-y-raiz-de-confianza.md).

| Fase | Qué falta |
|---|---|
| FTIE-7.2 | Que `task commit` en `enforced` consuma una autorización L2 linealizada con la revocación |
| FTIE-7.3 | Dogfooding aislado con claves sintéticas |
| FTIE-7.4 | Verificación en CI con una raíz de confianza externa al candidato |
| FTIE-7.5 | Modo `enforced` en el repositorio real. Requiere un paso humano |

## Contexto y mapa (FSDE)

- Incrementos 6.1B a 6.1E del índice de Rust, empezando por la regresión TS/JS (6.1C)
  ([handoff.md](fsde/handoff.md)).
- Un A/B en un repositorio grande y con tareas de varios pasos. La única medición A/B, sobre un fixture
  pequeño, no demuestra ahorro de tokens ([benchmark.md](fsde/benchmark.md)).

## Motores nuevos de 0.1.6

- Medir `foker prompt` con modelos reales. Dos rondas de reglas no alcanzan el objetivo de selección (0,85 de precisión y
  0,80 de recall): hace falta otro enfoque ([medición](benchmarks/prompt-engine.md)).
- Medir `foker vision` con modelos reales (#25): preparado, sin ejecutar. Cuesta unos 3,23 USD, 10,94 como máximo
  ([metodología](benchmarks/vision-models.md)).
- Efectos de presupuesto que hoy son consejos: delegación, reparto y handoff ([budget/README.md](budget/README.md)).

## Plataformas

- Publicar el binario de Windows ARM64: ya se compila y se prueba en CI ([development.md](development.md)).
- Linux musl (Alpine) y FreeBSD no tienen binario; se pueden compilar desde el código fuente (`pnpm build:native`).

## Integraciones

- Verificar a mano la ejecución completa en Claude Code, Codex, OpenCode y Antigravity (FKR-070,
  [integrations/verification.md](integrations/verification.md)).
- Comprobar Antigravity y Devin en una sesión real (issue #45,
  [procedimiento](integrations/checklist-fkr-070.md)).
- No hay adaptador para Devin ([autofoker/README.md](autofoker/README.md)).
