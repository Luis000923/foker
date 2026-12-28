# Documentación de Foker

## Empezar

| Guía | Contenido |
|---|---|
| [Primeros pasos](getting-started.md) | Instalación, plataformas, `init`, `trust`, `map` y primera tarea |
| [Instalación con @foker/install](install.md) | Instalador zero-config (sin publicar): qué escribe, anfitriones, confianza, recuperación y desinstalación |
| [Integración con IA](ai-integration.md) | Cómo usa Foker el agente anfitrión: MCP, `sync` y persistencia del contexto |
| [Autofoker](autofoker/README.md) | De la idea al MVP con agentes especializados (`/autofoker --full`) |
| [Motor de prompts](prompt.md) | `foker prompt`: de una petición llana a un encargo con skills y criterios |
| [Compatibilidad](compatibility.md) | Niveles por lenguaje, tecnologías reconocidas y rutas de migración demostradas |
| [Código antiguo y migraciones](migration.md) | `--legacy`, `foker migrate`, escenarios, estados y vuelta atrás |
| [Plantilla nextjs-turbo](templates.md) | Proyecto nuevo con la plantilla web |
| [Asistente de requisitos](requirements.md) | `REQUIREMENTS.md`, Design Tokens y backlog |

## Referencia

| Documento | Contenido |
|---|---|
| [CLI](cli.md) | Todos los comandos, flags y exit codes (generado desde el código) |
| [Configuración](configuration.md) | `foker.config.yaml` (generado desde el esquema) |
| [Trust y checks](config-trust-exec.md) | Cómo se autorizan y ejecutan los checks |
| [MCP](mcp.md) | Herramientas y recursos del servidor MCP |
| [Tareas](tasks.md) y [agentes](agents.md) | Ciclo de vida, gates y roles |
| [Resolución de bloqueos](resolution.md) | Diagnóstico, preautorizaciones y entorno seguro (`.env`) |
| [Skills](skills.md) | Formato, validación e instalación |
| [Developer Commands](dev-commands/README.md) | `foker dev <comando>` y `/foker <comando>` |
| [Git Commit Sanitizer](git-sanitizer.md) y [Attribution](attribution.md) | Hooks de commit y badge «Built with Foker» |
| [Integraciones](integrations/README.md) | Matriz por anfitrión |
| [Idioma del proyecto](language.md) | `foker init --language`, selector y `foker language es\|en` |
| [Foker Compact](compact.md) | `foker compact`: salida de herramientas más corta, opcional y apagada por defecto |
| [Vision Engine](vision.md) | `foker vision`: imágenes como texto compacto, notas y comparación |

## Funcionamiento interno

| Documento | Contenido |
|---|---|
| [Arquitectura](architecture.md) | Componentes, flujo y fronteras |
| [Project Map](project-map.md) y [Context Engine](context-engine.md) | Indexación y selección del contexto |
| [Verificación formal](formal/README.md) | Modelos TLA+ de los mecanismos críticos, perfiles, trazabilidad y límites |
| [Informe de verificación formal](formal/VERIFICATION-REPORT.md) | Inventario, resultados, garantías y límites en 0.1.6-beta.4.1 |
| [Seguridad](security.md) y [hallazgos y secretos](findings-secrets.md) | Modelo de amenazas y controles |
| [Revisión de alertas de CodeQL](security-codeql-review.md) | Alertas abiertas y su valoración |
| [Performance Engine](performance.md) | `foker optimize`: análisis, medidas, umbrales y correcciones seguras |
| [Decisiones (ADR)](adr/README.md) | Decisiones de arquitectura vigentes |
| [FSDE](fsde/README.md) | Integridad transaccional y autodesarrollo |

## Proyecto

| Documento | Contenido |
|---|---|
| [Benchmarks](benchmarks/README.md) | Métricas de 0.1.5, metodología y cómo reproducirlas |
| [Historial de versiones](versions/README.md) | De 0.0.0 a 0.1.5, con evidencias, y la candidata 0.1.6 |
| [Roadmap](roadmap.md) | Lo planificado y aún no implementado |
| [Desarrollo](development.md) | Compilar, probar y publicar Foker |
| [CHANGELOG](../CHANGELOG.md) | Cambios por versión |

## Comandos por flujo

| Flujo | Comandos |
|---|---|
| Preparar el proyecto | `init`, `spec`, `trust`, `sync`, `doctor`, `map` |
| Trabajar una tarea | `context`, `task begin`, `task submit`, `task status`, `validate`, `exec`, `log`, `recover` |
| Aprobar (solo personas) | `task approve`, `task reject`, `task unblock` |
| Seguridad y calidad | `check-security`, `check-deps`, `policy check` |
| Con el agente | `autofoker`, `dev`, `skill`, `mcp`, `git-sanitizer`, `attribution` |
| Integridad | `snapshot`, `task verify`, `task commit`, `commit verify`, `auth` |

Detalle de cada comando: [cli.md](cli.md).
