# Changelog

Todos los cambios relevantes de Foker. El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/)
y las versiones usan [Semantic Versioning](https://semver.org/lang/es/) como referencia: mientras la versión
mayor sea 0, una versión menor puede romper compatibilidad.

El detalle de cada versión, con evidencias y límites, está en [docs/versions/](docs/versions/README.md).

## [Unreleased]

### Seguridad

- Aviso de privacidad: actualizar Foker no borra ni reescribe los logs de `.foker/logs`, y los de versiones anteriores pueden
  conservar secretos. `foker log` los oculta al leer, pero el archivo no cambia. Si un programa imprimió una credencial real,
  hay que rotarla. En Windows un log hereda los permisos de la carpeta del proyecto ([guía](docs/compact.md)).
- La redacción y el escáner reconocen un webhook de Slack aunque su dirección vaya sin esquema, con `http`, en mayúsculas, con
  puerto, escapada en JSON o dentro de otra URL, y también los de `triggers`, `workflows` y GovSlack.

### Añadido

- `foker autofoker finish U01 --source-url … --target-url …` compara la migración y, si es equivalente, envía, hace el
  commit y prueba la entrega en una sola orden ([ADR-080](docs/adr/ADR-080-fewer-turns-and-a-delivery-that-starts.md)).
  Se para en lo primero que necesita una decisión. Las órdenes separadas siguen igual.
- `delivery` en `foker.config.yaml` y `foker validate --delivery`: Foker clona el último commit en una carpeta vacía, lo
  instala y lo arranca. Son comandos: sin `foker trust` no se ejecuta nada y el estado es `NOT_RUN`. Al cerrar la última
  unidad, `finish` rechaza una orden documentada, como `npm start`, que el trabajo haya dejado rota.
- `shows` de un escenario acepta `{ path: order.total, equals: 25 }`, `contains`, `exists`, `unordered` y `{ text: … }`.
- Publicación automática (FKR-080): un tag estable `vX.Y.Z` publica los paquetes `@foker/*` en npm con `latest` y
  procedencia mediante trusted publishing, sin token ni código OTP, y crea el GitHub Release marcado como Latest. Los
  tags con guion (betas) no publican nada.
- `foker --help` muestra un índice breve (unos 800 tokens estimados en lugar de 12.200). La referencia completa sale con
  `foker --help --verbose` y sigue en `docs/cli.md`; la ayuda de cada comando no cambia.
- `foker compact` acorta la salida larga de otro programa que llega por stdin
  ([ADR-077](docs/adr/ADR-077-foker-compact.md), [guía](docs/compact.md)). Apagado por defecto, no ejecuta comandos y lo
  que omite se recupera con `foker log`. Con `foker compact keep DÍAS` los logs caducan; sin eso, no. El
  ahorro son estimaciones: ninguna ejecución con un modelo lo ha medido.
- `foker migrate` compara qué pasa cuando llegan varias peticiones a la vez
  ([ADR-076](docs/adr/ADR-076-requests-at-once.md)). Un escenario con `concurrent` se envía igual a las dos
  aplicaciones; el resultado separa si se comportan igual de si los datos quedan bien, así que una pérdida heredada del
  original ya no da `VERIFIED`. En una migración nueva cuyo original acepta escrituras, hace falta ese escenario o
  `no_concurrency` con el motivo. Las migraciones ya empezadas siguen con la regla anterior.
- `execution.simplicity: balanced` en `foker/config/models.yaml`, experimental y desactivado por defecto
  ([ADR-078](docs/adr/ADR-078-smallest-change.md)): agrupa las entidades y páginas públicas que los requisitos declaran sencillas, las
  pruebas pedidas junto a un trabajo pasan a ser un criterio suyo y el brief de código lleva una regla de reutilización
  adaptada de Ponytail. No cambia gates, alcances ni aprobaciones.
- El escáner de secretos lee los comentarios de los archivos de configuración (`secret/config-comment`).

### Corregido

- `foker migrate --verify` ya no da `VIOLATED` por un JSON correcto con las claves en otro orden: `shows` y `each` leen
  JSON como datos. Lo que falla dice la ruta, el valor esperado y el recibido. Una línea base grabada antes con ese fallo
  no vale como prueba y pide repetir `--baseline`.
- AUTO no parte en dos una migración `light` sin datos ni acceso, y `execution.units` del plan dice por qué. Su brief trae
  el procedimiento, los documentos que se editan y cómo leer el código, y `skill show` remite a él.
- Un trabajo que termina después de las revisiones de calidad, seguridad, optimización o entrega las abre de nuevo:
  una ejecución ya no acaba en `done` con trabajo que no revisaron (una unidad reanudada, una tarea de `--tasks` o un
  trabajo aceptado y corregido). Una revisión pausada o cancelada no se toca.
- Reanudar el trabajo que reemplazó a uno cancelado vale para esa petición: pedirla otra vez ya no la pausa, salvo que
  una persona la cancele de nuevo ([ADR-079](docs/adr/ADR-079-a-new-plan-over-a-run.md), reglas 9 y 10).
- Si el proceso se corta entre el registro de un evento de Autofoker y el guardado del estado, repetir la orden ya no
  escribe el evento dos veces.
- Una autorización firmada para reanudar una tarea deja de valer si un plan nuevo cambia su alcance, sus criterios o
  sus pruebas.
- `foker migrate --baseline` y `--verify` rechazan antes de la primera petición una dirección cuyo puerto `fetch` no
  permite (6000, 6666, 10080 y los demás de la lista del estándar Fetch), dicen cómo resolverlo y no guardan nada.
  Antes aparecía como migración `FAILED` o como «la aplicación original no responde». Los errores de conexión
  muestran además su causa, por ejemplo `TypeError (ECONNREFUSED)`. Los servidores locales de pruebas y scripts ya
  no reciben uno de esos puertos ([#119](https://github.com/Luis000923/Foker/issues/119)).
- Repetir `foker autofoker --plan` sobre una ejecución empezada ([ADR-079](docs/adr/ADR-079-a-new-plan-over-a-run.md)):
  - una página que pasa a privada espera a la autenticación, y deja de estar terminada si lo estaba;
  - calidad y seguridad ya no dependen de tareas que no existen, y se abren otra vez cuando cambia lo que revisaron;
  - una tarea que vuelve al plan ya no queda hecha con la evidencia de la primera vez, y otra puede usar su id;
  - las tareas que pidió la persona ya no desaparecen;
  - un plan que cambia trabajo en curso se rechaza (`FKR-TSK-002`) sin escribir nada.
  - lo cancelado sigue cancelado aunque cambie su id; si el plan cambia ese trabajo o lo vuelve a pedir, espera en pausa a
    que una persona lo reanude, y `--plan` dice cuáles son. Lo mismo si se pide otra vez con `--tasks`;
  - un estado que esta versión no puede leer se rechaza antes de cambiar ningún documento.
- `foker exec` dejaba en su log el cuerpo de una clave privada que ocupa varias líneas.
- La redacción de salidas oculta también un secreto cuyo valor va en las líneas siguientes a su nombre (`DB_PASS=`, comillas
  sin cerrar, listas YAML o JSON), incluso con el prefijo de un log de CI.
- El resumen de salidas perdía avisos como `process killed` o un CVE, y cambiaba los números largos y las claves repetidas
  de un JSON.
- `foker exec` resume los fallos de `node --test` con archivo, línea, valor esperado y obtenido.
- `foker sync` a la vez en el mismo proyecto: dos procesos podían escribir al mismo tiempo, el que esperaba podía recibir
  un error del sistema en vez de `FKR-SYN-002`, y a veces quedaba un cerrojo abandonado. Ahora usa el mismo cerrojo que
  las tareas.
- `autofoker finish`: una plantilla marcada `skip-worktree` y sin cambios ya no impide el commit, y una plantilla que
  aparece después de cerrar la unidad no entra en él.
- Trabajo administrativo que una ejecución real mostró que sobraba
  ([ADR-075](docs/adr/ADR-075-answers-that-do-not-create-work.md)):
  - `migrate --verify --compact` cuenta cada fallo una vez, con su primer paso y sus componentes; todas las diferencias
    siguen en el archivo de `ref`;
  - `autofoker finish` hace el commit de una plantilla de entorno (`.env.example`) si ningún valor parece real, y si el
    trabajo aceptado se editó antes del commit lo valida otra vez en lugar de quedarse parado;
  - **cambio de comportamiento:** `foker language es` es una preferencia de la persona y no toca archivos versionados. Para
    cambiar el idioma de todo el proyecto, añade `--project`;
  - el procedimiento de una migración pequeña llega una sola vez, con la versión de la skill de la que sale;
  - `--host claude` vale como `claude-code`.
- `--compact` ya no imprime más que la salida normal en `doctor`, `context` y `prompt`. Ahí puede ser texto y no JSON.
- El enrutador contaba el alcance por defecto como una tarea amplia y elegía el modelo más caro.
- Una caché de herramienta que Git ignora ya no invalida una equivalencia demostrada.
- Una migración ya no puede parecer terminada con correcciones abiertas, y una corrección que sobra se cierra sola.
- Las referencias del brief a archivos que no existen ya no se envían.
- Creación de tareas: otro comando podía cerrar el diario de una tarea a medio crear, y una creación cortada tras su
  evento no aparecía, así que repetirla con el mismo token creaba otra tarea.
- Aprobaciones firmadas: si la transición fallaba después de confirmarse, la autorización quedaba marcada como abortada
  contra el ledger.
- Migraciones: una vuelta atrás interrumpida se completa y se ve desde las dos carpetas; una decisión o una vuelta atrás
  que esperaba a otro comando no pierde lo que este guardó; repetir un inicio cortado enlaza sus tareas y aparta, sin
  borrarla, la carpeta a medio crear.
- Autofoker: un claim interrumpido ya no deja el elemento bloqueado para siempre ni le asigna una tarea cancelada.
- `foker sync`: un proceso vivo conserva su cerrojo aunque pase una hora. El instalador recupera un cerrojo abandonado
  cuyo PID usa ahora otro programa.
- Migraciones de un proyecto con Git: un archivo sensible que alguien confirmó, como `.env`, aparecía en la carpeta de
  trabajo aunque el informe decía que no se copiaba. Ahora no está, y ningún commit de la migración lo borra.
- Migraciones, tras la primera prueba con un modelo real ([ADR-072](docs/adr/ADR-072-closing-a-migration.md)):
  - una tarea a la que le falta una validación espera a una persona con su trabajo, en vez de dar error; la evidencia
    dice qué no se ejecutó y por qué;
  - las tareas del plan nacen con un alcance que un agente puede reclamar, y lo protegido pasa a un paso de una persona;
  - el plan incluye el archivo que arranca la aplicación, se llame como se llame, y ningún archivo de código queda fuera
    sin avisar;
  - `migrate --start` avisa de que en un proyecto de Node hay que instalar las dependencias en la carpeta de trabajo: sin
    ellas no arrancaban ahí ni Foker ni sus ganchos;
  - `migrate --status` distingue implementada, verificada, bloqueada, cancelada y finalizada, y no oculta una equivalencia
    demostrada; `--trace` no cuenta lo que Git ignora;
  - el evaluador separa la instalación de Foker de los cambios del original.
- El aviso de confianza decía que una configuración sin órdenes no la necesitaba, y el envío la exigía.
- Una captura que falta ya no cuenta como fallo ni como prueba: es `NOT_TESTED`.

### Añadido

- Menos contexto al empezar ([ADR-074](docs/adr/ADR-074-progressive-start-context.md)): un 55 % menos de texto de Foker en
  Claude Code, medido en el cliente real. Las skills secundarias se listan por su nombre, y `foker skill list <palabra>`
  las busca. Para ver la
  descripción de una, ponla en `on` dentro de `skillOverrides`: `foker sync` respeta tu valor.
- Una migración pequeña lleva el procedimiento en su encargo y `--verify` dice qué falta en la traza. Un fallo parcial
  guarda un punto recuperable con lo ya demostrado, y `--status` dice qué queda.
- El plan indica si otro modelo haría la sesión principal por menos. Solo informa.
- `foker autofoker --cost --transcript` agrupa el gasto y separa tokens de coste.
- Ejecución proporcionada ([ADR-073](docs/adr/ADR-073-proportionate-execution.md)): los modos `direct`, `light`,
  `standard`, `advanced` y `auto` deciden en cuántas tareas se parte el trabajo y si conviene otro agente. Los controles de
  seguridad son los mismos. `foker migrate --mode` y `execution.policy` lo fijan.
- `foker autofoker finish`: envía la tarea, hace el commit, sincroniza y reclama la siguiente en una orden.
- `--compact`: una línea con lo necesario para decidir, sin recortar errores ni bloqueos; el resto queda en `.foker/out/`.
- `foker autofoker --cost --transcript`: reparto local del gasto de una sesión de Claude Code.
- `foker migrate --verify --rehearsal`: comprueba que un fallo se detecta sin guardar nada.
- Un gancho rechaza una delegación que pide un modelo distinto del asignado.

- `foker validate --discover`, `validation.alternatives` y `foker autofoker confirm`
  ([configuración](docs/config-trust-exec.md)). `foker migrate --start` dice qué debe preparar una persona antes de empezar.
- El contexto usa el historial de Git y los manifiestos de compilación
  ([ADR-069](docs/adr/ADR-069-history-as-evidence.md)): en diez repositorios no vistos, el recall pasa de 0,855 a 0,883
  con un 1,5 % menos de tokens.
- Migraciones: reglas y dependencias encontradas en el código, escenarios generados, `--trace`, `--checkpoint` y
  `--restore`, y tareas de corrección tras `--verify`. Peticiones con tus palabras: `foker autofoker "…"`.
- Estado de validación por lenguaje, que nunca da por aprobado lo que no se ejecutó, y sintaxis de COBOL con GnuCOBOL
  ([compatibilidad](docs/compatibility.md)).
- jQuery a React se compara en un navegador real. Tres casos para evaluar migraciones hechas por un modelo
  (`scripts/eval-migration.mjs`), todavía sin ejecutar.
- Modelos TLA+ de la restauración de migraciones y de la confianza en las órdenes.
- Verificación formal interna de los mecanismos críticos ([ADR-068](docs/adr/ADR-068-formal-verification.md),
  [resultados y límites](docs/formal/README.md)): ocho modelos TLA+ nuevos, mutantes, testigos, trazabilidad y los
  perfiles `fast`, `standard`, `deep` y `release`. Foker sigue sin necesitar Java ni TLC.

## [0.1.6] - sin publicar

Candidata. Estado, evidencias y requisitos pendientes: [docs/versions/0.1.6.md](docs/versions/0.1.6.md).

### Añadido

- Proyectos en cualquier lenguaje ([docs/compatibility.md](docs/compatibility.md)): el mapa y el contexto dejan de
  ser solo para TypeScript y Rust ([ADR-064](docs/adr/ADR-064-projects-in-any-language.md)); `foker detect` describe
  la tecnología y calcula un nivel de compatibilidad ([ADR-065](docs/adr/ADR-065-technology-profile.md)); y
  `npx @foker/install` no crea archivos de npm en proyectos de otros ecosistemas
  ([ADR-066](docs/adr/ADR-066-foker-outside-the-project.md)).
- Código antiguo y migraciones ([ADR-067](docs/adr/ADR-067-assisted-migration.md),
  [docs/migration.md](docs/migration.md)): `/autofoker --legacy`, `/autofoker --migrate` y `foker migrate`, con carpeta
  de trabajo aislada, comparación con el original y reanudación. Skills `legacy-maintenance` y `technology-migration`.
  Cinco rutas demostradas con aplicaciones sintéticas; ninguna medida con un modelo que migre solo.
- `builtin: syntax` comprueba también JavaScript, TypeScript, Java y Go. Antes `foker init` lo declaraba para
  JavaScript sin que un archivo roto fallara. En C# sin pruebas ni lint, `foker init` configura `dotnet build`.
- El contexto encuentra las pruebas de un archivo por su nombre ([medición](docs/benchmarks/context-0.1.6.md)).
- Pruebas de seguridad en CI ([security/](security/README.md)): Semgrep con reglas propias y Promptfoo con contenido
  hostil bloquean cada PR; garak y Llama Prompt Guard 2 son opcionales. Los delimitadores del contexto y de
  `foker exec` ya no aceptan etiquetas falsas con otra grafía (`</FOKER:file>`, espacios o caracteres invisibles), y
  `foker exec --mode full` marca la salida como datos.
- Beta privada en un registro local: `scripts/private-beta.mjs` y `scripts/check-private-beta.mjs`
  ([docs/development.md](docs/development.md)).
- Agentes para Opus 5.6, Sonnet 5.6 y Haiku 5.5 ([ADR-057](docs/adr/ADR-057-anthropic-5-6-agents.md)): comando
  `foker models [status] | use anthropic` y una pregunta en `foker init`; solo una persona autoriza el catálogo y uno
  existente nunca se sobrescribe sin `--force`. `foker sync` fija el id completo y `effort` en los agentes de Claude
  Code. El brief incluye `delegation` (qué modelo pasar en la llamada, o parar si se ejecutaría otro) y
  `autofoker claim --ref` entrega el brief por referencia. Benchmark determinista `scripts/bench-agents.ts`
  ([resultado](docs/benchmarks/anthropic-5-6-agents.md)); sin mediciones con modelos reales.
- Issue #21 · Motor de prompts ([ADR-058](docs/adr/ADR-058-prompt-engine.md), [docs/prompt.md](docs/prompt.md)):
  `foker prompt "<petición>"` convierte una petición en español o inglés en tareas, skills con su motivo, criterios
  verificables y tres preguntas como máximo, sin llamar a ningún modelo. Un producto completo se deriva a
  `foker autofoker --plan`; pregunta antes de destruir datos o cobrar, y avisa cuando no está seguro.
  `autofoker --tasks` asigna skills y criterios con el mismo motor, e ignora con un aviso las skills desconocidas.
  Un clasificador local entrenado con peticiones etiquetadas elige las skills
  ([ADR-063](docs/adr/ADR-063-trained-skill-classifier.md)): en 160 peticiones nuevas acierta el
  83 % de las que propone y encuentra el 88 % de las esperadas (con las reglas anteriores, 60 % y 49 %). Es una
  sugerencia. Las peticiones y sus etiquetas son de agentes de IA; no se ha medido con personas ni con modelos reales.
- Issue #22 · Performance Engine ([ADR-059](docs/adr/ADR-059-performance-engine.md),
  [docs/performance.md](docs/performance.md)): `foker optimize` analiza siete áreas del producto, guarda una línea base y
  la compara, aplica umbrales y ejecuta las medidas configuradas solo con confianza vigente. Por defecto solo diagnostica.
  `--dry-run` enseña los cambios, `--fix` aplica los seguros (`lang`, `rel="noopener"`), `--only` los que piden revisión
  (`charset`, `viewport`, `.dockerignore`, quitar una dependencia sin uso) y `--restore` los deshace. Autofoker suma `--optimize` y el paso `O01`, que falla por errores nuevos o umbrales
  incumplidos; una medida parcial nunca aprueba.
- Issue #25 · Vision Engine ([ADR-060](docs/adr/ADR-060-vision-engine.md), [docs/vision.md](docs/vision.md)):
  `foker vision scan|show|note|compare|list` guarda el conocimiento de cada imagen como texto reutilizable, ligado a su
  contenido. El análisis es local y el OCR, opcional. `compare` falla por tamaño, píxeles, opacidad o número de
  fotogramas. El addon de linux-x64 crece 1,4 MB; los tokens que muestra son estimaciones.
- Issues #43 y #47 · Inicio de sesión nativo en Codex (una persona debe aprobar el hook con `/hooks`), OpenCode (plugin)
  y Antigravity, además de Claude Code. `foker mcp --root .` y los hooks encuentran el proyecto desde un subdirectorio.
  Excepción: Claude Code abierto en un subdirectorio no carga los hooks de la raíz, así que allí no recibe el contexto ni
  deniega leer secretos por shell. Comprobado con clientes reales y un modelo simulado
  (`scripts/verify-host-sessions.mjs`), no con sesiones de una cuenta real.
- Issue #44 · La configuración diferida de anfitriones se probó y se descartó: solo con `AGENTS.md`, ninguno tiene las
  herramientas MCP en el primer mensaje. Sin anfitriones detectados se preparan todos, como antes.
- Cambio de enrutado: pruebas, correcciones, componentes, QA y documentación técnica pasan de `economy` a `standard`;
  un refactor acotado, de `advanced` a `standard`. `foker-implementer` y `foker-reviewer` declaran `standard`. Con
  catálogo cambia el coste, también en Codex y OpenCode, donde esos dos roles dejan de
  heredar el modelo; sin catálogo los agentes siguen heredando el modelo de la sesión.
- Las 37 skills incluidas, revisadas: cada descripción dice cuándo usarla, sin secciones repetidas, y `autofoker`
  carga por partes (`references/`). Nuevo `foker skill update` y `foker skill show <skill> <archivo>`. El instalador,
  `foker init` y `foker skill install` actualizan las copias de `foker/skills/` que nadie editó (copia previa en
  `.foker/backups/skills/`); las editadas no se tocan.
- Issue #26 · Foker Token Budget ([ADR-055](docs/adr/ADR-055-token-budget.md), [docs/budget/](docs/budget/README.md)):
  presupuestos jerárquicos (proyecto, sesión, tarea, agente, proveedor, modelo y fase) en tokens y en dinero con
  decimales exactos; reservas bajo lock (estimar, comprobar, reservar, registrar, conciliar, liberar) con estado
  `pending_reconciliation` cuando el consumo es incierto y excesos registrados completos; eventos de uso
  normalizados e idempotentes (`.foker/budget/usage.jsonl`, única fuente; el `usage.jsonl` de Autofoker se lee como
  histórico) con adaptadores Anthropic, OpenAI, Codex y Gemini sin doble conteo de caché ni razonamiento y valores
  desconocidos como `null`; modos `off`/`observe` (por defecto)/`advisory`/`adaptive`/`strict`; ampliar límites,
  relajar el modo o liberar reservas inciertas exige una persona (FKR-BUD-003); estimador local con calibración,
  reparto por fases con testing/review protegidos, detección de desperdicio, `foker context --session` con
  referencias a contenido sin cambios, router por coste efectivo esperado, presupuesto del run en el handoff,
  `foker budget status|set|report|estimate|history|explain|export|import|record|reserve|settle|release|recover|compact|request|approve|reject`
  y `foker autofoker --budget N`. Modelo TLA+ en `formal/budget/` (resultados de TLC más abajo) y benchmark
  simulado `pnpm bench:budget` ([resultado](docs/benchmarks/token-budget.md)). Códigos FKR-BUD-001..003.
- Issue #26 · estabilización de Token Budget: modo `adaptive` real (umbrales configurables 60/80/90/100 %,
  reservas más pequeñas, aplazamiento de trabajo no esencial, checkpoints; nunca reduce QA, no trunca
  archivos del alcance, no cambia de proveedor ni amplía presupuestos); actividad observable con
  procedencia (`foker_managed`, `host_reported`, `external_unobservable`); JSON Schemas versionados de
  estado, eventos, bundles e informes validados antes de usarlos; `buildReport` reutilizable que separa
  consumo reportado, estimado y desconocido, coste confirmado y estimado, ahorro simulado y medido;
  benchmark de cinco modos con calidad medida. Verificación formal con TLA+/TLC (`pnpm verify:formal`,
  [resultados](docs/budget/formal-verification.md)): TLC encontró un fallo real de compactación
  (consumo desconocido o compactado olvidado por `relink`), corregido con pruebas de regresión.
- Issue #26 · integración de Token Budget: los efectos del plan adaptive llevan estado explícito
  (`PLANNED`, `APPLIED`, `ADVISORY_ONLY`, `UNSUPPORTED`) y solo cuentan como aplicados con evidencia
  antes/después; `foker context` (sin `--budget`, anclas ni tarea), `foker exec` (sin `--budget` ni
  `--mode full`, nunca en comandos fallidos ni con log truncado) y los claims de Autofoker aplican el plan;
  router, delegación, handoff, reparto y recuperación de reservas quedan como avisos. Solo el ahorro
  medido cuenta como ahorro; topes y reservas reducidas se informan aparte. Mensajes adaptive en el
  catálogo es/en. Perfiles de TLC `pnpm verify:formal:fast`, `pnpm verify:formal` (estándar) y
  `pnpm verify:formal:full` (exhaustivo), con modelos independientes de reservas concurrentes del mismo
  agente con la puerta adaptive (`BudgetMulti.tla`) y de exportación/importación con conservación de
  tokens y dinero (`BudgetImport.tla`). Benchmark de 120 tareas con presupuestos del 100/75/50/40 %.
- Issue #26 · optimización de contexto medida: `foker context --session` sustituye también entradas L1/L2 sin
  cambios y cuenta solo el ahorro neto realmente escrito; `--run <id>` comparte entregas sin cambios entre
  agentes de un mismo run (solo metadatos y hashes, nunca entre proyectos); `drop_redundant_refs` pasa a
  `APPLIED` solo con evidencia medida. Modelo TLA+ `BudgetFeasible.tla` de la política de claims (sin
  sobrerreservas, consumo conservado, idempotencia, reserva de QA, aplazar/reanudar, progreso con equidad
  débil) con controles negativos de la regla anterior y de una política sin reserva de QA.
- Issue #26 · en `adaptive`, `autofoker claim` puede cambiar a un modelo autorizado más barato del mismo proveedor y
  moneda, sin bajar el nivel que pide la tarea ni contradecir preferencias o límites. No se cuenta como ahorro.
  Recuperar reservas, evitar delegaciones, repartir cuotas y hacer handoff siguen siendo consejos, con el comando exacto.
- Issue #23 · Paquete `@foker/install` (sin publicar; [ADR-053](docs/adr/ADR-053-instalador-zero-config.md),
  [docs/install.md](docs/install.md)): `npx @foker/install` (o `pnpm dlx`, `yarn dlx`, `bunx`) añade
  `@foker/install` y `@foker/cli` como devDependencies exactas con el gestor del proyecto, sin scripts de ciclo
  de vida y con restauración de `package.json`/lockfile si falla, y orquesta `foker init`/`foker sync` existentes,
  detecta anfitriones instalados, configurados y activos, añade un hook `SessionStart` para Claude Code con ruta
  rápida sin escrituras, informa la confianza sin concederla, y ofrece `status`, `doctor`, `repair` y `uninstall`
  (retira solo lo gestionado). Sin scripts de ciclo de vida. `@foker/cli` exporta `runSync`, `LANGUAGE_PROMPT`
  y `parseChoice`.
- Issues #19 y #20 · Proyectos existentes, tareas y continuidad entre proveedores ([ADR-054](docs/adr/ADR-054-proyectos-existentes-tareas-y-continuidad.md)):
  `foker autofoker --analyze` (reconocimiento de solo lectura), `--tasks`/`--tasks-file` (duplicados, dependencias,
  ciclos, pausa y cancelación), checkpoints automáticos `autofoker-checkpoint/v1`, `--resume --host <anfitrión>` con
  validación de continuidad y handoff mínimo, `foker requirements init` (REQUIREMENTS.md opcional; acepta
  REQUERIMIENTOS.md), `execution.mode` single/multi y roles públicos `foker-reader` y `foker-explorer`.
  Estabilización: protección central de datos persistidos y exportados (redacción y minimización), leases de
  sesión por id con `--session` y exclusión de escritores (`--takeover` deja fuera a la sesión anterior),
  `task submit` bajo `.git` de solo lectura (sandbox de Codex) con almacén temporal de objetos, alcances
  paralelos solo cuando el Project Map demuestra independencia y handoff compacto. La sesión se reconoce
  sin `--session` cuando el anfitrión expone el id de la conversación (Claude Code, Codex), `foker autofoker protect` migra con
  copia de seguridad los registros antiguos sin redactar y los mensajes nuevos siguen el idioma elegido.
- Issue #24 · Resolución determinista de bloqueos ([ADR-051](docs/adr/ADR-051-resolucion-determinista-de-bloqueos.md)):
  `foker task diagnose` y `foker task resolve`, preautorizaciones humanas acotadas (`foker approvals grant|list|revoke`),
  diario `.foker/resolutions/`, integración en `autofoker` y herramienta MCP `foker_task_resolve`
  (`apply` para aplicar). Sin modelos ni red; no aplica en modo `enforced`. Diario *write-ahead* con
  recuperación tras interrupciones (`recoverResolutions`).
- Issue #24 · `foker doctor` dice, por anfitrión, si cada protección de secretos está activa, inactiva, incompleta o sin
  confirmar, por qué y cómo arreglarlo. La aprobación de un hook dentro del anfitrión no es visible para Foker: en ese
  caso responde «sin confirmar», nunca «activo». Es un filtro heurístico, no aislamiento.
- `foker context` busca las palabras de la petición también dentro de los archivos
  ([ADR-061](docs/adr/ADR-061-full-text-lexical-evidence.md)). En 60 tareas apartadas de este repositorio, no
  independientes de las usadas para ajustarlo, encuentra el
  86 % de los archivos necesarios (antes, el 45 %) con un 6 % menos de tokens. En tres repositorios externos también encontraba más,
  pero usaba entre 1,1 y 2,1 veces los tokens de antes; el punto siguiente lo reduce.
- `foker context` da menos detalle a los archivos menos relevantes
  ([ADR-062](docs/adr/ADR-062-detail-follows-relevance.md)). En cuatro repositorios externos que no se usaron para
  diseñarlo gasta entre un 19 % y un 31 % menos de tokens y encuentra entre el 75 % y el 91 % de los archivos (antes de
  ADR-061, entre el 19 % y el 69 %, con más tokens). En este repositorio: 90 % con 4420 tokens (antes, 88 % con 6196).
- `foker vision` y `foker optimize` responden en español cuando es el idioma del proyecto.
- `foker env describe`: vista seudonimizada del entorno (`__FOKER_SECRET_<NOMBRE>__`); rechaza enlaces
  simbólicos que salen del proyecto.
- Idioma del proyecto (`es`/`en`): `foker init --language`, selector bilingüe en la primera ejecución
  interactiva y `foker language` para cambiarlo. `foker sync` lo lleva a `.claude/settings.json`
  (`language`) y a `AGENTS.md`. Sin elección, la salida no cambia ([docs/language.md](docs/language.md)).

### Cambiado

- **License: AGPL-3.0-or-later** ([ADR-052](docs/adr/ADR-052-agpl-and-english-first.md)). Applies to releases
  after 0.1.5; it is not retroactive: 0.1.5 and earlier keep Apache-2.0. New `NOTICE`, additional permission for
  generated output (`LICENSE-EXCEPTION.md`) and legal files in every published package.
  `packages/engine/src/compressor/toolschema.ts` stays Apache-2.0.
- Agent instructions, roles, skills, MCP tool descriptions and template code are written in English. Command
  names, APIs, identifiers, frontmatter keys and tool contracts are unchanged.
- English-First Code Policy and `INTERNAL_LANGUAGE`/`RESPONSE_LANGUAGE` separation (CONTRIBUTING.md, AGENTS.md
  and the managed `AGENTS.md` block written into user projects).
- Arranque del CLI: los comandos se registran desde un manifiesto generado y cada uno carga su módulo solo al
  ejecutarse; `--version` y `--help` ya no cargan el motor. `@foker/schemas` usa validadores Ajv precompilados
  (standalone, mismas opciones y errores; `generate:check` detecta los desactualizados) y carga Ajv solo para
  refs sin precompilar. `@foker/engine` exporta `@foker/engine/exec` y `@foker/engine/git` para que `foker exec`
  no cargue el barril completo; `foker exec` carga Token Budget (`@foker/autofoker`) solo si existe
  `.foker/budget/state.json`. Con el comando trivial de referencia y sin presupuesto, el sobrecoste de `foker exec`
  baja un ~54 % (de ~216 a ~99 ms en caliente) y su RSS de ~108 a ~84 MB; `--version` pasa de ~95 a ~28 ms. Las
  comprobaciones de confianza, vinculación, política y presupuesto no cambian.
- El hook `PreToolUse` de Claude Code deniega leer por shell archivos de `secret_globs` (`cat .env`,
  `source .env`, `< .env`…).
- `tools/list` omite `pattern` y `additionalProperties: false` en los `outputSchema` publicados (solo
  restringían; el servidor valida el esquema completo): 8.999 → 7.907 tokens.

### Seguridad

- El mapa y el contexto no leen un archivo secreto a través de un enlace con otro nombre: se comprueba cada enlace del
  camino, también en `foker/rules.md`, los requisitos y las skills del proyecto. Un enlace duro no se puede distinguir.
- Un `foker.config.yaml` en un subdirectorio ya no puede relajar la política para las sesiones abiertas allí: solo puede
  añadir denegaciones. Un hook con una configuración inválida aplica los valores por defecto; antes dejaba pasar la llamada.
- Los comandos que leen un archivo indicado por la persona o el agente (`prompt --file`, `autofoker --tasks-file` y
  `--answers`, `spec --answers`, `budget import`, `git-sanitizer test --path`, `--bundle @archivo`) rechazan las rutas de `policy.secret_globs`
  con `FKR-POL-001` antes de abrirlas, también a través de enlaces.
- La evidencia de `foker optimize` redacta también contraseñas en atributos y URL.
- Codex y Antigravity: `foker init` y `foker sync` generan un hook que deniega leer archivos de `secret_globs`
  (`.codex/hooks.json`, `.agents/hooks.json`), como ya hacía el de Claude Code. En Codex solo actúa cuando una persona
  confía en el hook (`/hooks`), y Codex no avisa si falta esa confianza. El de Antigravity se ha
  comprobado con el cliente real y un modelo simulado, no en una sesión con cuenta. Límites en [docs/resolution.md](docs/resolution.md).
- OpenCode: los subagentes que editan heredan las rutas protegidas y las denegaciones que la persona añada a
  `opencode.json`, y se les deniega `git push`. Antes sus propias reglas, que OpenCode aplica al final, las anulaban:
  podían cambiar `.foker/**` sin preguntar. Ejecuta `foker sync` para regenerarlos.
- OpenCode: la política se aplica antes de leer, escribir y ejecutar, y su búsqueda no muestra archivos de secretos. Antes
  permitía leer `secrets/x`.
- La redacción de secretos tarda un tiempo lineal con cualquier texto. Antes, un texto preparado podía bloquearla.
- `.codex/**` pasa a ser ruta protegida.
- Windows: los shims `.cmd` y `.bat` se ejecutan siempre con el `cmd.exe` del directorio de Windows. Antes se usaba el
  programa indicado en `ComSpec` o un `cmd.exe` relativo, que Windows busca primero en el proyecto.
- La confianza queda ligada a la definición efectiva de los comandos de validación
  ([ADR-056](docs/adr/ADR-056-trust-bound-to-effective-commands.md)): además de `commandsHash`, el registro guarda el
  digest de un *binding* que cubre el cuerpo del script de `package.json` que ejecuta `npm run test` (y sus `pre`/`post`,
  scripts referenciados, workspaces, gestor de paquetes y configuración relevante de `.npmrc`/`.yarnrc.yml`),
  `Makefile`/`justfile` y archivos locales ejecutados. Cambiarlos anula la confianza (`binding_changed`);
  los registros anteriores (`binding_missing`) no se migran: hay que renovar con `foker trust`, que ahora muestra tipo,
  cobertura y entradas de cada check, qué cambió desde el registro anterior y qué no cubre la confianza. Nuevo
  `foker trust --revoke` y bloqueo de `trust.json` para que `approve`/`revoke` concurrentes no pierdan escrituras.
  `foker doctor`, el instalador y la continuidad de Autofoker usan la misma comprobación (en enforced el sujeto firmado
  incluye `binding_digest`).
- Estado de confianza único en todas las superficies: `trustStatus` (`trusted`, `missing`, `revoked`,
  `binding_changed`, `binding_missing`, `binding_unverifiable`, `invalid_signature`, `commands_changed`,
  `not_applicable`, `invalid`) se muestra igual en `foker autofoker continuity` (texto y JSON `trust_status`),
  `foker doctor --json`, el estado del instalador y `foker_status` de MCP. La línea de confianza de la continuidad ya
  no muestra la marca positiva cuando no hay confianza vigente, y también se evalúa sin una ejecución previa; el
  comando respeta el directorio de confianza configurado. Con enforced, el estado refleja la autorización efectiva.

### Corregido

- `npx @foker/install` en un proyecto con una versión anterior de `@foker/cli` la conservaba y escribía una
  configuración que esa versión rechaza (`FKR-CFG-001`). Ahora actualiza las versiones de registro anteriores y, si el
  proyecto fija otra cosa, se detiene antes de escribir.
- Las pruebas automáticas usan un HOME temporal, también para los gestores de paquetes, y se niegan a empezar si no pueden
  garantizarlo. Las que ejecutan un anfitrión real exigen un entorno aislado sin red. Vigilan los
  archivos de configuración personal conocidos: un cambio falla en CI y avisa en local ([docs/development.md](docs/development.md)).
- 18 enlaces rotos en la documentación. `pnpm check:docs` los detecta en CI, y otra comprobación revisa que los paquetes no
  lleven rutas personales, credenciales ni herramientas privadas.
- En Windows y macOS, un bloqueo abandonado ya no parece ocupado porque otro proceso haya recibido el mismo pid: se
  compara la hora en que nació cada proceso. Si no se puede saber, el bloqueo se respeta.
- `foker autofoker` ejecutado en un subdirectorio usa la raíz del proyecto, como el resto de comandos; `--cwd` elige
  otro directorio. Las rutas de archivos se buscan desde donde está la persona.
- `@foker/install`: si el proyecto ya fija `@foker/cli` o `@foker/install` con `overrides` (npm) o con los de pnpm, la
  dependencia se declara con el mismo texto. Antes npm fallaba con `EOVERRIDE` y pnpm buscaba en el registro un paquete
  fijado a un archivo local.
- `@foker/install`: con `pnpm dlx`, el instalador se confundía con la copia del proyecto y terminaba sin instalar las
  dependencias. Ahora solo cuenta la copia que está en `node_modules`.
- Bloqueos entre procesos (issue #65): al recuperar el de un proceso terminado ya no se toca nunca el de uno vivo. Antes
  podía desaparecer un instante, con un error al liberarlo o dos procesos dentro a la vez. En Windows, además, un archivo
  de bloqueo o de sesión abierto un instante por otro programa (`EPERM`, `EACCES`, `EBUSY`) se reintenta durante un tiempo
  limitado. Una sesión ilegible se informa como error en lugar de tratarse como inexistente.
- La consulta de los directorios de Git usa un proceso en lugar de dos: la mediana de `repoInfo` baja de 7,4 a 6,0 ms en
  Linux.
- Issue #26 · `adaptive` ya no aplaza trabajo solo por alcanzar el 90 %: el umbral es una señal de
  evaluación y un claim se aplaza únicamente si no es viable (necesidad conservadora frente a lo que queda
  menos la reserva de testing/review; en el nivel esencial, recorrido por prioridad y dependencias). Testing
  y review nunca se aplazan y ningún presupuesto se amplía sin una persona. Benchmark simulado frente a
  main `a0979ac`: adaptive completa 120/120 al 100 % (antes 114) y no pierde calidad en ningún nivel.
- Verificación formal · `--fetch` descarga el jar de TLC con `curl` a un directorio temporal privado,
  comprueba el sha256 fijado en el código y lo publica con un `rename` atómico (alertas CodeQL de flujo
  red↔archivo); una descarga interrumpida o corrupta nunca se publica.
- Autofoker · Una tarea cancelada en el ledger (por ejemplo, por el hook de parada) ya no aparece como «en curso»
  en el handoff ni en `--status`, y no se reasigna automáticamente: el elemento pasa a `paused` hasta
  `foker autofoker unpause`. `cancel` rechaza tareas ya COMPLETED. Fuente de verdad por estado documentada en
  ADR-054.
- Autofoker · `foker autofoker verify` separa la integridad de la evidencia histórica de su vigencia: un HEAD
  posterior ya no la invalida por sí solo; cambios en archivos del alcance, dependencias, configuración, policy,
  comandos o alcance declarado, o una independencia no demostrable, exigen nueva validación. El modo enforced
  exige coincidencia exacta.
- Autofoker · `--tasks` separa el texto con un tokenizador lineal (comillas atómicas, conjunciones solo con
  evidencia), detección de `node --test` sin leer contenido y `--host human` como etiqueta sin privilegios.

## [0.1.5] - 2026-12-14

Publicada en npm con las etiquetas `latest` y `beta`. Salta 0.1.4: reúne todo lo integrado desde 0.1.3.

### Añadido

- Addon nativo para las cinco plataformas soportadas: Linux x64 y arm64 (glibc), macOS x64 y arm64, y
  Windows x64. En 0.1.3 solo existía el de Linux x64, y en macOS y Windows la CLI no cargaba.
- FTIE-6: verificación adversarial y verificador independiente en tres estados (#7).
- FTIE-7.1: en modo `enforced`, la revocación de una identidad y el consumo de una aprobación firmada
  quedan linealizados. Una revocación confirmada antes impide la aprobación; una posterior no la deshace (#13).
- `pack-local --scope` para publicar el lote bajo otro scope (#6).
- `scripts/smoke-install.mjs --registry VERSIÓN` y el workflow «Smoke del registro»: instalan la versión
  publicada en npm en las cinco plataformas y recorren la CLI completa (#14).

### Cambiado

- `foker` encuentra la raíz del proyecto desde cualquier subdirectorio, y la ayuda indica el siguiente paso (#8).
- `foker init` añade `node_modules/` al `.gitignore` de los proyectos npm nuevos (#9).
- `task begin --json` resume los archivos sin rastrear del baseline igual que el servidor MCP. La lista
  completa sigue en `task status ID` (#10).
- Arranque más rápido gracias a la caché de compilación de V8 (#8).

### Corregido

- Windows: `foker doctor` y `foker agent detect` encuentran los clientes instalados con npm (shims `.cmd`)
  y no ejecutan binarios del propio proyecto (#11).
- Windows: los destinos de los enlaces simbólicos se registran con `/`, como hace Git. Antes, preparar
  cambios con `git add` y después ejecutar `task commit` fallaba con `partial_staging` (#12).
- Windows: los reemplazos atómicos de archivos reintentan ante bloqueos transitorios (`EPERM`, `EBUSY`) (#12).
- Los registros de tarea corruptos se informan en lugar de abortar, y un `EPIPE` de `ssh-keygen` ya no
  tumba el proceso (#8).
- `foker init --template nextjs-turbo` añade `@foker/cli` a las `devDependencies`: el servidor MCP
  (`npx --no-install foker`) fallaba en un proyecto recién creado (#16).
- La plantilla `nextjs-turbo` recupera sus tests (`vitest run` fallaba sin archivos) y actualiza Next.js,
  zod, ESLint y typescript-eslint: `pnpm audit` pasa de 12 avisos, 2 críticos, a ninguno (#16).

### Seguridad

- Las notas de attestation se publican con compare-and-swap: dos worktrees que commitean a la vez ya no
  pierden la nota del otro (#12).
- `task commit` recuperado tras una interrupción solo completa la tarea si `commit verify` acepta el commit (#12).

## [0.1.3] - 2026-12-09

Pre-release. Publicada en npm el 2026-12-10 con el dist-tag `beta`.

### Añadido

- Autofoker (`/autofoker` y `foker autofoker`), Developer Commands (`foker dev`), Git Commit Sanitizer y
  Foker Attribution (#3).
- Asistente de requisitos en `foker init` y `foker spec` (#1).
- `foker check-deps` y la herramienta MCP `foker_check_deps` para la seguridad de dependencias.
- `foker exec` y `foker log`, con un optimizador determinista de la salida de los checks.
- Indexación estructural de Rust en el Project Map (esquema v2).
- FTIE-1 a FTIE-5: snapshot candidato, transacción de validación y evidencia sellada, autorización SSHSIG,
  integridad de aprobación y commit, coordinador transaccional y `foker recover` (#4).

### Cambiado

- Menos tokens y latencia en contexto, MCP, checks y CLI: `tools/list` baja un 66,6 % y los Context Packs
  entre un 21 % y un 26 % ([informe](docs/benchmarks/tokens.md)).
- CI ejecuta los tests y compila y prueba Windows ARM64 sin publicarlo.

### Corregido

- Seis hallazgos de seguridad y robustez, con tests de regresión (#1).
- Windows: un glob de `--scope` ya no falla con `os error 123`, y las aristas de imports relativos se
  resuelven (#2).
- El mapa no indexa checkouts de Git anidados.
- Compatibilidad con Windows y macOS en integridad, SSHSIG y pruebas.

### Seguridad

- Modo degradado explícito cuando no hay Git.
- Dependencias actualizadas para `cargo deny` y `pnpm audit`.

## [0.1.2] - 2026-10-14

No publicada en npm.

### Corregido

- El baseline ignora `.next`, `.turbo`, `coverage`, `dist` y `next-env.d.ts`.

## [0.1.1] - 2026-10-14

No publicada en npm.

### Corregido

- Cancelación de tareas por MCP, checks con origen validados en `task begin` y hook de Bash por segmento.
- El gate ignora las cachés de build, el alcance admite archivos nuevos y los errores MCP incluyen el campo.

## [0.1.0-beta.0] - 2026-10-14

Primera beta publicada en npm. Hoy es el dist-tag `latest`.

### Añadido

- Paquetes nativos para Linux x64 y arm64, macOS x64 y arm64, y Windows x64.
- Perfil `security` estático y compresor del catálogo de herramientas MCP.

### Cambiado

- La CLI se publica como `@foker/cli`; el comando sigue siendo `foker`.
- El monorepo pasa a la licencia Apache-2.0.

## [0.0.0] - 2026-10-14

MVP etiquetado en Git. No se publicó en npm.

### Añadido

- Project Map con tree-sitter, `oxc_resolver` y PageRank; Context Engine determinista.
- Workspace trust, ejecutor de checks sin shell, escáner de secretos y gates G1–G5.
- Ledger de tareas con evidencia, servidor MCP, Skills, `foker sync`, `doctor`, `init` y plantilla
  `nextjs-turbo`.

[0.1.5]: https://github.com/Luis000923/Foker/compare/v0.1.3...v0.1.5
[0.1.3]: https://github.com/Luis000923/Foker/releases/tag/v0.1.3
[0.1.2]: https://github.com/Luis000923/Foker/commit/bfca7de
[0.1.1]: https://github.com/Luis000923/Foker/commit/59849ef
[0.1.0-beta.0]: https://github.com/Luis000923/Foker/commit/dcafb8b
[0.0.0]: https://github.com/Luis000923/Foker/tree/v0.0.0
