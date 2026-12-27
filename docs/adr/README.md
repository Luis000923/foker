# Architecture Decision Records

Copia de `spec/adr/`. Una decisión nueva o modificada exige un ADR nuevo con número siguiente; no se editan ADRs aceptados salvo su estado.

| ADR | Título | Estado |
|---|---|---|
| [ADR-001](ADR-001-alcance-y-frontera-de-foker.md) | Alcance de Foker y frontera con el agente anfitrión | Aceptada (confirmada por el usuario el 2026-10-04, PREGUNTA-1). |
| [ADR-002](ADR-002-rust-typescript.md) | Arquitectura políglota Rust + TypeScript | Aceptada (ratifica la decisión original con nueva justificación) |
| [ADR-003](ADR-003-napi-rs.md) | Puente Rust ↔ Node.js con napi-rs v3 | Aceptada |
| [ADR-004](ADR-004-parseo-y-resolucion.md) | Parseo con tree-sitter y resolución con oxc_resolver | Aceptada (tree-sitter ratificado; resolución nueva) |
| [ADR-005](ADR-005-almacenamiento-project-map.md) | Almacenamiento del Project Map: JSON canónico como caché reconstruible | Aceptada (con criterio de revisión) |
| [ADR-006](ADR-006-ranking.md) | Ranking: PageRank personalizado + BM25, sin base vectorial | Aceptada (pesos = HIPÓTESIS a calibrar) |
| [ADR-007](ADR-007-context-pack.md) | Context Pack determinista con niveles de renderizado | Aceptada |
| [ADR-008](ADR-008-mcp.md) | Servidor MCP: stdio, 8 herramientas deterministas, 2026-07-28 + 2025-11-25 | Aceptada |
| [ADR-009](ADR-009-modelo-de-seguridad.md) | Modelo de seguridad de la plataforma: capas, workspace trust y gates | Aceptada |
| [ADR-010](ADR-010-formato-de-skills.md) | Formato de Skills: Agent Skills + `foker.skill.yaml` | Aceptada (modifica V1 §9) |
| [ADR-011](ADR-011-agentes-y-fsm.md) | Roles como definiciones, FSM de tareas en Foker y COMPLETED determinista | Aceptada (modifica V1 §8) |
| [ADR-012](ADR-012-integraciones-y-proveedores.md) | Abstracción de proveedor e integraciones mediante `foker sync` | Aceptada |
| [ADR-013](ADR-013-versionado.md) | Versionado independiente por artefacto y paquetes en lockstep | Aceptada |
| [ADR-014](ADR-014-distribucion-y-ci.md) | Distribución npm con binarios por plataforma y CI en GitHub Actions | Aceptada (modifica V1 §15) |
| [ADR-015](ADR-015-herramientas-de-monorepo.md) | pnpm para el repo de Foker; pnpm + Turborepo solo para la plantilla | Aceptada (modifica ADR-001 original) |
| [ADR-016](ADR-016-prompt-caching.md) | Prompt caching: estabilidad de secciones en el MVP, control explícito en el runner | Experimental |
| [ADR-017](ADR-017-seguridad-proyecto-generado.md) | Seguridad del proyecto generado alineada con OWASP ASVS 5.0 (sin afirmar cumplimiento) | Aceptada (modifica ADR-005 original) |
| [ADR-018](ADR-018-benchmark.md) | Metodología de benchmark: experimento pareado con agente headless | Aceptada (diseño); repos y presupuesto PENDIENTES |
| [ADR-019](ADR-019-reconstruccion-de-contratos.md) | Contratos reconstruidos: JSON Schemas y API nativa | Aceptada (decisión del usuario, 2026-10-03) |
| [ADR-020](ADR-020-extraccion-por-recorrido.md) | Extracción de símbolos por recorrido del árbol, no por queries `.scm` | Aceptada |
| [ADR-021](ADR-021-contrato-nativo-engine.md) | Contrato nativo del motor | Aceptada |
| [ADR-022](ADR-022-checks-windows-cmd.md) | Checks mediante shims de Windows | Aceptada |
| [ADR-023](ADR-023-estimacion-tokens-skills.md) | `estimateTokens` en la API nativa para validar Skills | Aceptada |
| [ADR-024](ADR-024-calibracion-context-engine.md) | Calibración del Context Engine con ctx-gold | Rechazada (cambio de defaults) |
| [ADR-025](ADR-025-benchmark-metricas-desconocidas.md) | Null para métricas no observadas del benchmark | Aceptada (amplía ADR-018) |
| [ADR-026](ADR-026-aislamiento-ci-multiplataforma.md) | Aislamiento multiplataforma en GitHub Actions | Aceptado |
| [ADR-027](ADR-027-codex-paridad-sin-claves-api.md) | Codex y paridad por suscripción sin claves API | Aceptado |
| [ADR-028](ADR-028-expansion-lexica-context-engine.md) | Expansión léxica es/en y corte relativo del ranking | Aceptada |
| [ADR-029](ADR-029-benchmark-suscripciones.md) | Benchmark con autenticación por suscripción | Aceptada |
| [ADR-030](ADR-030-respuestas-mcp-compactas.md) | Respuestas MCP compactas | Aceptada |
| [ADR-031](ADR-031-pack-compacto-y-flujo-corto.md) | Context Pack compacto (v2) y flujo corto | Fases 1–2b aceptadas |
| [ADR-032](ADR-032-recall-en-el-flujo-begin.md) | Recall en el flujo `foker_task_begin` | Aceptada (plegado rechazado como default) |
| [ADR-033](ADR-033-vista-focal-por-simbolo.md) | Vista focal por símbolo para anclas grandes (fase 3) | Aceptada (activa solo como sustituta de la degradación) |
| [ADR-034](ADR-034-contenido-completo-de-archivos-pequenos.md) | Contenido completo de archivos L2 pequeños | Aceptada (umbral a priori 64) |
| [ADR-035](ADR-035-fixture-b-repositorios-reales.md) | Fixture B con repositorios reales | Propuesta (reglas congeladas; 45 tareas avaladas) |
| [ADR-036](ADR-036-presupuesto-y-archivos-grandes-en-repos-reales.md) | Reparto del presupuesto y archivos grandes en repositorios reales | Aceptada con excepción (barrera A de D5) |
| [ADR-037](ADR-037-gates-y-archivos-ignorados-por-git.md) | Gates y archivos ignorados por git | Aceptada |
| [ADR-038](ADR-038-paquetes-nombrados-en-el-alcance-derivado.md) | Paquetes nombrados en el alcance derivado | Aceptada |
| [ADR-039](ADR-039-integracion-proyectos-upstream.md) | Integración de proyectos upstream sobre la topología existente | Aceptada |
| [ADR-040](ADR-040-compresor-catalogo-herramientas.md) | Compresor de catálogos de herramientas derivado de caveman | Aceptada |
| [ADR-041](ADR-041-perfil-security-y-contrato-design-system.md) | Perfil canónico de seguridad y contrato `design_system` | Aceptada |
| [ADR-042](ADR-042-asistente-de-requisitos.md) | Asistente de requisitos y extensión aditiva de Design Tokens | Aceptada |
| [ADR-043](ADR-043-autofoker.md) | Autofoker: orquestación multiagente determinista sobre el ledger de tareas | Aceptada |
| [ADR-044](ADR-044-developer-commands.md) | Developer Commands: comandos de asistencia bajo demanda | Aceptada |
| [ADR-045](ADR-045-git-commit-sanitizer.md) | Git Commit Sanitizer: limpieza de menciones de agentes en commits | Aceptada |
| [ADR-046](ADR-046-foker-attribution.md) | Foker Attribution: badge, FOKER.md, metadatos y `.foker/project.json` | Aceptada |
| [ADR-047](ADR-047-foker-self-development-engine.md) | Foker Self-Development Engine: Foker se desarrolla con Foker | Propuesta |
| [ADR-048](ADR-048-ftie-integridad-transaccional.md) | FTIE: integridad transaccional y autorización humana verificable | Aceptada |
| [ADR-049](ADR-049-cli-task-begin-compacto.md) | `task begin` compacto también en la CLI | Aceptada |
| [ADR-050](ADR-050-ftie7-linealizacion-y-raiz-de-confianza.md) | FTIE-7: linealización L2, autorización híbrida del commit y raíz de confianza externa | Aceptada |
| [ADR-051](ADR-051-resolucion-determinista-de-bloqueos.md) | Resolución determinista de bloqueos, preautorizaciones y entorno seguro | Propuesta |
| [ADR-052](ADR-052-agpl-and-english-first.md) | AGPL-3.0-or-later, generated-output permission and English-First | Aceptada |
| [ADR-053](ADR-053-instalador-zero-config.md) | Instalador zero-config `@foker/install` | Propuesta |
| [ADR-054](ADR-054-proyectos-existentes-tareas-y-continuidad.md) | Proyectos existentes, listas de tareas y continuidad entre proveedores | Propuesta |
| [ADR-055](ADR-055-token-budget.md) | Token Budget: presupuestos jerárquicos, reservas y consumo normalizado | Propuesta |
| [ADR-056](ADR-056-trust-bound-to-effective-commands.md) | Confianza ligada a los comandos de validación efectivos | Propuesta |
| [ADR-057](ADR-057-anthropic-5-6-agents.md) | Agentes para Opus 5.6, Sonnet 5.6 y Haiku 5.5 | Propuesta |
| [ADR-058](ADR-058-prompt-engine.md) | Motor determinista de prompts (`foker prompt`) | Propuesta |
| [ADR-059](ADR-059-performance-engine.md) | Performance Engine | Propuesta |
| [ADR-060](ADR-060-vision-engine.md) | Vision Engine: conocimiento visual local y reutilizable | Propuesta |
| [ADR-061](ADR-061-full-text-lexical-evidence.md) | Evidencia léxica de texto completo en el Context Engine | Propuesta |
| [ADR-062](ADR-062-detail-follows-relevance.md) | El detalle sigue a la relevancia en el Context Engine | Propuesta |
| [ADR-063](ADR-063-trained-skill-classifier.md) | Clasificador entrenado para elegir las skills de una petición | Propuesta |
| [ADR-064](ADR-064-projects-in-any-language.md) | Mapa y contexto para proyectos en cualquier lenguaje | Propuesta |
| [ADR-065](ADR-065-technology-profile.md) | Perfil tecnológico, adaptadores y niveles de compatibilidad | Propuesta |
| [ADR-066](ADR-066-foker-outside-the-project.md) | Foker fuera del proyecto en ecosistemas que no son Node | Propuesta |
| [ADR-067](ADR-067-assisted-migration.md) | Migración asistida y mantenimiento de código antiguo | Propuesta |
| [ADR-068](ADR-068-formal-verification.md) | Verificación formal de los mecanismos críticos | Propuesta |
| [ADR-069](ADR-069-history-as-evidence.md) | Los cambios anteriores como evidencia en el Context Engine | Propuesta |
| [ADR-070](ADR-070-who-leaves-a-pause.md) | Quién saca un elemento de la pausa | Propuesta |
| [ADR-071](ADR-071-sync-never-replaces-a-name.md) | `foker sync` nunca reemplaza un nombre | Propuesta |
| [ADR-072](ADR-072-closing-a-migration.md) | Cómo se cierra una migración | Propuesta |
| [ADR-073](ADR-073-proportionate-execution.md) | Ejecución proporcionada a la tarea | Propuesta |
| [ADR-074](ADR-074-progressive-start-context.md) | Un inicio pequeño y el resto cuando hace falta | Propuesta |
| [ADR-075](ADR-075-answers-that-do-not-create-work.md) | Respuestas que no crean trabajo | Propuesta |
| [ADR-076](ADR-076-requests-at-once.md) | Peticiones simultáneas en una migración | Propuesta |
| [ADR-077](ADR-077-foker-compact.md) | Foker Compact: salida larga más corta, opcional y sin otros programas | Propuesta |
| [ADR-078](ADR-078-smallest-change.md) | El cambio más pequeño que resuelve la tarea (experimental, desactivado) | Propuesta |
| [ADR-079](ADR-079-a-new-plan-over-a-run.md) | Un plan nuevo sobre una ejecución empezada | Propuesta |
| [ADR-080](ADR-080-stable-unit-ids.md) | Una unidad conserva su id cuando cambia el plan (sin implementar) | Propuesta |
