# CLI de Foker

Generado desde el registro de comandos. Regenerar con `UPDATE_SNAPSHOTS=1 ./node_modules/.bin/vitest run packages/cli/src/docs.test.ts`.

## Flags globales

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --dry-run | boolean | false | Previsualiza archivos sin escribir |
| --cwd | string | "" | Raíz del proyecto; por defecto, el directorio más cercano hacia arriba con foker.config.yaml |
| --config | string | "" | Ruta de configuración |
| --compact | boolean | false | Una línea de JSON con lo necesario para decidir; el resto queda en el archivo de `ref` |
| --json | boolean | false | Salida JSON |
| --quiet | boolean | false | Suprime salida humana |
| --debug | boolean | false | Trazas y tiempos en stderr |
| --no-color | boolean | false | Sin color (también NO_COLOR) |
| --ci | boolean | false | No interactivo, sin color, JSON en errores (también CI=true) |
| --non-interactive | boolean | false | Nunca pregunta |
| --version | boolean | false | Muestra versión |
| --help | boolean | false | Muestra ayuda |
| --verbose / -v | boolean | false | Logs detallados en stderr |

## Exit codes

| Código | Significado |
|---|---|
| 0 | Éxito |
| 1 | Resultado negativo esperado |
| 2 | Argumentos inválidos |
| 3 | Configuración inválida |
| 4 | Mapa o parseo irrecuperable |
| 5 | Violación de política |
| 6 | Requiere intervención humana |
| 7 | Timeout |
| 10 | Error interno |

## foker init

Inicializa Foker en un repositorio (o crea uno desde plantilla) y ejecuta sync

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --template | string | "" | Plantilla (nextjs-turbo) |
| --from-spec | string | "" | Lee nombre, descripción y plantilla del frontmatter de foker.md |
| --targets | string | "" | Anfitriones separados por comas (claude-code, opencode, antigravity, codex); por defecto los detectados o todos |
| --force | boolean | false | Sobrescribe archivos de la plantilla o config/reglas; conserva archivos ajenos |
| --language | string | "" | Idioma de comunicación de los agentes (es, en). Sin él: el guardado, el selector en TTY o ninguno |
| --launcher | string | "" | Cómo arrancan Foker los anfitriones (project, external): project usa las devDependencies; external, una carpeta de la persona |
| --answers | string | "" | Respuestas del asistente de requisitos (JSON o YAML); evita preguntas |
| --skip-spec | boolean | false | No ejecuta el asistente de requisitos (REQUIREMENTS.md) |
| --skip-git-hooks | boolean | false | No instala los hooks del Git Commit Sanitizer |
| --skip-attribution | boolean | false | No aplica Foker Attribution (badge, FOKER.md, metadatos) |

## foker spec

Asistente de requisitos: genera REQUIREMENTS.md y Design Tokens desde una entrevista o --answers

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --answers | string | "" | Respuestas del asistente de requisitos (JSON o YAML); evita preguntas |
| --force | boolean | false | Sobrescribe REQUIREMENTS.md y tokens existentes (con copia en .foker/backups/) |

## foker requirements

Optional requirements template: foker requirements init [--lang en|es] [--file REQUERIMIENTOS.md]

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --lang | string | "" | Template language: en|es (default en) |
| --file | string | "" | REQUIREMENTS.md (default) or REQUERIMIENTOS.md |
| --force | boolean | false | Overwrite an existing requirements file |

## foker autofoker

Autofoker: de la idea al MVP con agentes especializados. Con una frase ("Quiero migrar mi página a Laravel") elige el flujo. Sin acción: descubre y planifica o reanuda. Acciones: next, claim <id>, brief <id>, finish <id>, route, reconcile, approve-design, model-error <modelo>, usage, bench, pause [id], unpause <id>, cancel <id>, confirm <id>, checkpoint, checkpoints, decide <texto>, continuity, verify <id>

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --full | boolean | false | Modo autónomo: descubrimiento reducido; solo para ante acciones críticas |
| --plan | boolean | false | Genera requisitos, arquitectura, plan y backlog sin desarrollar |
| --design | boolean | false | Crea o regenera el prototipo navegable y muestra el gate de diseño |
| --resume | boolean | false | Reconcilia con el ledger y muestra el siguiente trabajo |
| --audit | boolean | false | Auditoría determinista (secretos, seguridad, dependencias) → tareas de corrección |
| --fix | boolean | false | Reconcilia y prioriza las tareas de corrección pendientes |
| --status | boolean | false | Estado de la ejecución |
| --cost | boolean | false | Consumo y costes registrados por agente, tarea y modelo |
| --transcript | string | "" | --cost: reparte el gasto de una sesión de Claude Code (last o un .jsonl); solo números, en este equipo |
| --target-url | string | "" | finish: compara antes la migración con esta aplicación y solo termina si es equivalente |
| --source-url | string | "" | finish: con --target-url, registra antes las respuestas del original |
| --optimize | boolean | false | Analiza el rendimiento de un proyecto existente: línea base y tareas |
| --answers | string | "" | Respuestas de descubrimiento (autofoker-project/v1, JSON o YAML) |
| --force | boolean | false | Sobrescribe documentos existentes (copia en .foker/backups/) |
| --skip-attribution | boolean | false | No aplica Foker Attribution al crear el proyecto |
| --host | string | "" | Anfitrión: claude-code|codex|opencode|antigravity|devin; human: terminal de una persona (etiqueta, sin privilegios) |
| --ref | boolean | false | claim: entrega el brief por referencia (orden `brief`) en vez de repetir su contexto |
| --limit | string | "" | Máximo de tareas listas en next (default 4) |
| --message | string | "" | finish: mensaje del commit (por defecto, el título de la tarea) |
| --no-commit | boolean | false | finish: envía y reconcilia sin hacer el commit |
| --next | boolean | false | finish: reclama la siguiente tarea lista |
| --gate | boolean | false | approve-design: aprueba solo con el gate determinista (modo --full) |
| --checks | boolean | false | --audit: ejecuta también el perfil default (requiere trust) |
| --reason | string | "" | model-error: motivo |
| --agent | string | "" | usage: rol que consumió |
| --item | string | "" | usage: elemento del backlog |
| --task | string | "" | usage: task_id de Foker |
| --model | string | "" | usage: modelo del catálogo |
| --input-tokens | string | "" | usage: tokens de entrada informados por el anfitrión |
| --output-tokens | string | "" | usage: tokens de salida informados por el anfitrión |
| --amount | string | "" | usage: coste informado por el proveedor |
| --currency | string | "" | usage: moneda ISO del coste |
| --cache-read-tokens | string | "" | usage: tokens de lectura de caché informados por el anfitrión |
| --cache-write-tokens | string | "" | usage: tokens de escritura de caché informados por el anfitrión |
| --event-id | string | "" | usage: id de la petición del proveedor; un id repetido se cuenta una vez |
| --budget | string | "" | Presupuesto de tokens de esta ejecución de Autofoker (ámbito de sesión; ver foker budget) |
| --tasks | string | "" | Añade tareas desde lenguaje natural: "auth, dashboard y pruebas" (ADR-054) |
| --tasks-file | string | "" | Añade tareas desde una lista YAML/JSON (title, deps, scope, acceptance, priority) |
| --preview | boolean | false | --tasks/--tasks-file: muestra la lista como YAML editable sin escribir nada; exclusivo |
| --scope | string | "" | --tasks: globs de alcance por defecto, separados por comas (por defecto: módulos fuente detectados) |
| --objective | string | "" | --tasks: objetivo de la ejecución |
| --analyze | boolean | false | Reconocimiento de solo lectura del proyecto existente (lenguajes, frameworks, pruebas, git) |
| --accept-changes | boolean | false | --resume: continúa aunque la rama o el historial hayan cambiado desde el checkpoint |
| --takeover | boolean | false | --resume: toma el relevo de una ejecución cuya sesión anterior parece activa |
| --session | string | "" | Tu id de sesión, formato ses_<ULID> (26 caracteres), tal como lo imprime --resume (o FOKER_SESSION): solo la sesión propietaria y del mismo --host puede escribir; no inventes ni compartas ids |
| --authorization | string | "" | unpause: desafío item.resume firmado (foker auth challenge item.resume) |
| --signature | string | "" | unpause: firma SSHSIG del desafío |
| --note | string | "" | pause/checkpoint: nota breve |
| --refs | string | "" | decide: referencias a archivos o tareas, separadas por comas |
| --supersedes | string | "" | decide: id de la decisión que reemplaza |
| --legacy | string | "" | Mantiene código antiguo sin migrarlo: lo analiza, y añade registrar su comportamiento y el cambio pedido |
| --migrate | string | "" | Plan de migración desde lenguaje natural: "PHP a Laravel" (igual que foker migrate) |
| --apply | boolean | false | protect: reescribe los logs locales sin redactar (originales en .foker/backups/) |

## foker prompt

Convierte una petición en lenguaje natural en un encargo compacto para el agente, sin modelo

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --file | string | "" | Lee la petición de un archivo (o usa - como texto para leer stdin) |
| --answer | string[] | [] | Responde una pregunta: id=valor (repetible) |
| --tasks | boolean | false | Añade las tareas al backlog de Autofoker; exige que el encargo esté listo |
| --session | string | "" | --tasks: tu id de sesión de Autofoker (o FOKER_SESSION) |

## foker autonomy status

Qué hace Foker sola, qué espera una decisión tuya y cuánto trabajo independiente sigue (solo lectura)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker autonomy pending

Decisiones humanas pendientes, agrupadas y sin duplicados: un comando exacto por decisión (solo lectura)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker autonomy explain

Explica por qué una tarea o elemento está detenido, quién puede resolverlo y qué pasa si esperas (solo lectura)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker budget status

Estado del presupuesto: modo, límites, uso, reservas, solicitudes e integridad del registro (solo lectura)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string | "" | Ámbito adicional (project, session:ID, task:ID, agent:ID...) |

## foker budget set

Fija límites y modo: foker budget set --project 500000 --session 100000 --task 30000 (ampliar o relajar exige confirmación humana)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --project | string | "" | Límite de tokens del proyecto (none lo retira) |
| --session | string | "" | Límite de tokens de sesión (con --id; sin --id fija el valor por defecto) |
| --task | string | "" | Límite de tokens de tarea (con --id; sin --id fija el valor por defecto) |
| --agent | string | "" | Límite de tokens de agente (con --id; sin --id fija el valor por defecto) |
| --id | string | "" | Identificador de la sesión, tarea o agente |
| --default-session | string | "" | Límite por defecto de las sesiones |
| --default-task | string | "" | Límite por defecto de las tareas |
| --default-agent | string | "" | Límite por defecto de los agentes |
| --cost-amount | string | "" | Límite de coste decimal (junto a --currency) |
| --currency | string | "" | Moneda ISO 4217 del límite de coste (USD por defecto) |
| --mode | string | "" | Modo: off, observe, advisory, adaptive o strict |
| --allocation | string | "" | Reparto por fase: default, off o fase=ratio,... (suma 1) |
| --cache-reads | string | "" | count o exclude (exclude relaja los límites) |
| --retention-days | string | "" | Días de eventos vivos antes de compactar (none los conserva) |
| --clear | boolean | false | Retira los límites indicados |

## foker budget report

Informe de consumo: tokens, coste (informado, estimado o desconocido), desperdicio, reservas, error de estimación y proyección

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --by-agent | boolean | false | Desglosa por agente |
| --by-provider | boolean | false | Desglosa por proveedor |
| --by-model | boolean | false | Desglosa por modelo |
| --by-task | boolean | false | Desglosa por tarea |
| --by-session | boolean | false | Desglosa por sesión |

## foker budget estimate

Estima los tokens de una tarea (optimista, esperada, conservadora): foker budget estimate "tarea" --kind fix --files 3

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --kind | string | "" | Tipo: docs, test, fix, feature, refactor, review, research, other |
| --files | string | "" | Archivos que se tocan |
| --symbols | string | "" | Símbolos que se inspeccionan |
| --deps | string | "" | Dependencias que se trazan |
| --complexity | string | "" | low, medium o high |
| --risk | string | "" | low, medium o high |
| --tests | string | "" | Pruebas que se ejecutan o escriben |
| --agents | string | "" | Agentes que intervienen |
| --context-tokens | string | "" | Tamaño conocido del contexto en tokens |

## foker budget history

Cambios de límite recientes y eventos de uso recientes (solo metadatos)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --limit | string | "" | Entradas por lista (20 por defecto) |

## foker budget explain

Explica la cadena de límites de un ámbito (proyecto, sesión, tarea, agente, fase) y cuál limita

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string | "" | Ámbito (project por defecto) |
| --session | string | "" | Añade session:ID a la cadena |
| --task | string | "" | Añade task:ID a la cadena |
| --agent | string | "" | Añade agent:ID a la cadena |
| --phase | string | "" | Añade la fase a la cadena |

## foker budget export

Exporta estado y eventos (JSON, solo metadatos). Sin --out escribe en stdout

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --out | string | "" | Archivo de salida (0600 en POSIX; en Windows hereda la ACL de la carpeta) |
| --force | boolean | false | Sobrescribe --out si existe |

## foker budget import

Importa un paquete exportado: solo añade consumo y reduce límites, nunca amplía

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker budget record

Registra el uso reportado de un agente (objeto del proveedor o cifras); lo omitido queda desconocido, nunca 0

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --agent | string | "" | Agente (obligatorio) |
| --format | string | "" | Formato de --usage-json: anthropic, openai, gemini, codex, normalized |
| --usage-json | string | "" | Objeto usage del proveedor en JSON |
| --input | string | "" | Tokens de entrada |
| --output | string | "" | Tokens de salida |
| --cache-read | string | "" | Tokens leídos de caché |
| --cache-write | string | "" | Tokens escritos en caché |
| --reasoning | string | "" | Tokens de razonamiento (subconjunto de la salida) |
| --event-id | string | "" | Id idempotente (por ejemplo el id de petición del proveedor) |
| --operation | string | "" | Operación de la reserva a la que pertenece |
| --task | string | "" | Tarea |
| --session | string | "" | Sesión |
| --provider | string | "" | Proveedor |
| --model | string | "" | Modelo |
| --phase | string | "" | Fase: exploration, planning, implementation, testing, review, contingency |
| --cost-amount | string | "" | Coste informado por el proveedor (decimal) |
| --currency | string | "" | Moneda ISO 4217 del coste |
| --billing | string | "" | api, subscription o unknown |

## foker budget reserve

Reserva tokens para una operación antes de ejecutarla (en modo strict rechaza si no caben)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --operation | string | "" | Id de la operación (obligatorio, idempotente) |
| --agent | string | "" | Agente (obligatorio) |
| --tokens | string | "" | Tokens que se reservan (obligatorio) |
| --task | string | "" | Tarea |
| --session | string | "" | Sesión |
| --provider | string | "" | Proveedor |
| --model | string | "" | Modelo |
| --phase | string | "" | Fase: exploration, planning, implementation, testing, review, contingency |

## foker budget settle

Cierra una reserva con el uso registrado (--unknown si el consumo no se conoce: queda pendiente de conciliar)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --unknown | boolean | false | El consumo es desconocido |

## foker budget release

Libera una reserva con consumo incierto (exige confirmación humana)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker budget recover

Recuperación idempotente: repara una cola truncada y cierra reservas caducadas

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker budget compact

Pliega los eventos antiguos en totales (conserva las cifras; no reduce el consumo contado)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --older-than-days | string | "" | Antigüedad mínima en días (por defecto retention_days) |

## foker budget request

Solicita ampliar el presupuesto de un ámbito tras recuperar y proponer alternativas; no cambia ningún límite

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string | "" | Ámbito (project, task:ID...) |
| --increase | string | "" | Tokens adicionales que se piden |
| --reason | string | "" | Motivo |
| --pending | string | "" | Trabajo pendiente, separado por comas |
| --cost-amount | string | "" | Aumento de coste decimal (opcional) |
| --currency | string | "" | Moneda del aumento de coste |

## foker budget approve

Aprueba una solicitud de ampliación (exige confirmación humana); solo eleva el presupuesto, no autoriza cambios de código, comandos ni permisos

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker budget reject

Rechaza una solicitud de ampliación (exige confirmación humana)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker detect

Detecta lenguajes, tecnologías, rutas y comandos del proyecto sin ejecutarlo ni modificarlo

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --refresh | boolean | false | Recalcula aunque el perfil guardado siga vigente |
| --no-save | boolean | false | No guarda el perfil en .foker |

## foker migrate

Migra un proyecto a otra tecnología en una carpeta aislada: plan, trabajo, equivalencia y vuelta atrás. El original no se modifica

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --plan | boolean | false | Analiza el proyecto y crea el plan; sin petición ni destino, muestra el que hay |
| --dry-run | boolean | false | --plan: muestra el plan sin guardarlo |
| --start | boolean | false | Crea la carpeta de trabajo aislada y sus tareas; si se interrumpió, la termina |
| --baseline | boolean | false | Registra las respuestas del original (con --source-url) |
| --verify | boolean | false | Compara la aplicación migrada con el original (con --target-url) |
| --rehearsal | boolean | false | --verify: compara e informa sin guardar nada, para probar que un fallo se detecta |
| --mode | string | "" | --plan: auto, direct, light, standard o advanced (cuánto proceso usa la migración) |
| --status | boolean | false | Estado de la migración (por defecto) |
| --resume | boolean | false | Estado y siguiente paso tras una interrupción |
| --trace | boolean | false | Qué archivos nuevos sustituyen a cada parte del original, y qué falta |
| --checkpoint | string | "" | Guarda un estado recuperable de la carpeta de trabajo, con una nota |
| --restore | string | "" | Vuelve a un estado guardado (CP-001); antes guarda el actual |
| --rollback | boolean | false | Cierra la migración: el original no cambió y el trabajo se conserva |
| --decide | string | "" | Decisión sobre un componente: C05=adaptable (con --reason) |
| --reason | string | "" | --decide: motivo |
| --id | string | "" | Migración (MIG-0001); por defecto, la última |
| --from | string | "" | Tecnología de origen; por defecto, la detectada |
| --to | string | "" | Destino: laravel, react, postgresql, "php 8.4" |
| --language | string | "" | Destino solo para esa capa (language) |
| --frontend | string | "" | Destino solo para esa capa (frontend) |
| --backend | string | "" | Destino solo para esa capa (backend) |
| --db | string | "" | Destino solo para esa capa (db) |
| --style | string | "" | Destino solo para esa capa (style) |
| --auth | string | "" | Destino solo para esa capa (auth) |
| --package-manager | string | "" | Destino solo para esa capa (package-manager) |
| --infra | string | "" | Destino solo para esa capa (infra) |
| --deploy | string | "" | Destino solo para esa capa (deploy) |
| --architecture | string | "" | Destino solo para esa capa (architecture) |
| --target-dir | string | "" | --start: carpeta de trabajo, fuera del proyecto |
| --source-url | string | "" | Aplicación original en este equipo, con datos sintéticos |
| --target-url | string | "" | Aplicación migrada en este equipo |

## foker dev

Developer Commands: asistencia especializada bajo demanda (analyze, explain, debug, security, review…). Ayuda: foker dev help | commands | agents | skills | models | status | finish <run_id>

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --mode | string | "" | analyze (solo lectura) | assist (propone) | execute (edita en una tarea Foker) |
| --target | string | "" | Rutas, globs o símbolos objetivo separados por comas |
| --host | string | "" | Anfitrión: claude-code|codex|opencode|antigravity|devin |
| --staged | boolean | false | review/diff/commit: solo cambios en staging |
| --base | string | "" | Referencia git de comparación (rama, tag o commit) |
| --to | string | "" | trace: destino (archivo o módulo) |
| --log | string | "" | logs/debug/root-cause: archivo de log dentro del proyecto |
| --url | string | "" | pentest: origen autorizado en foker/config/authorized-targets.yaml |
| --retry | string | "" | Reintenta una ejecución (run_id) escalando un nivel de modelo |
| --fresh | boolean | false | Ignora la caché de contexto |
| --budget | string | "" | Presupuesto de tokens del pack de contexto (1000–200000) |
| --category | string | "" | commands: filtra por categoría |
| --result | string | "" | finish: success|failed|partial |
| --note | string | "" | finish: nota breve del resultado |
| --input-tokens | string | "" | finish: tokens de entrada informados por el anfitrión |
| --output-tokens | string | "" | finish: tokens de salida informados por el anfitrión |
| --amount | string | "" | finish: coste real informado por el proveedor |
| --currency | string | "" | finish: moneda ISO del coste |

## foker optimize

Analiza y optimiza el rendimiento del producto (ADR-059)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --area | string[] | [] | Áreas: frontend, backend, database, infrastructure, dependencies, seo, accessibility |
| --baseline | boolean | false | Guarda el estado actual como línea base |
| --compare | boolean | false | Exige línea base y muestra antes/después |
| --measure | boolean | false | Ejecuta performance.measures (requiere foker trust) |
| --fix | boolean | false | Aplica las correcciones seguras (árbol limpio, reversibles) |
| --only | string[] | [] | Con --fix: solo estas reglas (PERF-XXX-NNN); obligatorio para las que requieren revisión |
| --dry-run | boolean | false | Muestra el diff de --fix o --restore sin escribir nada |
| --restore | boolean | false | Revierte la última corrección, o la del id indicado |
| --tasks | boolean | false | Añade los hallazgos como tareas de Autofoker |

## foker git-sanitizer

Git Commit Sanitizer: elimina menciones internas de agentes (@claude, @codex…) de los mensajes de commit mediante hooks

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --add-agent | string | "" | config: añade identidades separadas por comas (sin @) |
| --remove-agent | string | "" | config: quita identidades separadas por comas |
| --enable | boolean | false | config: activa la limpieza |
| --disable | boolean | false | config: desactiva la limpieza (los hooks no tocan el mensaje) |
| --rule | string | "" | config: reglas separadas por comas (remove_agent_mentions|remove_empty_lines|normalize_whitespace=true|false) |
| --path | string | "" | test: lee el mensaje de un archivo |
| --limit | string | "" | test: revisa los últimos N commits sin modificarlos |

## foker attribution

Foker Attribution: badge «Built with Foker» en el README, FOKER.md y metadatos del proyecto. Acciones: install, remove, status (por defecto), update, config, preview [install|update|remove], verify

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --force | boolean | false | Sobrescribe o quita contenido con cambios manuales o que no generó Foker |
| --create-readme | boolean | false | install: crea README.md si no existe |
| --global | boolean | false | config: edita la configuración global del usuario |
| --set | string[] | [] | config: clave=valor (repetible). Claves: enabled, repository, badge.{enabled,label,color,style}, readme.{enabled,position,create}, markdownFile.{enabled,path,template}, metadata.enabled |
| --enable | boolean | false | config: activa la atribución; install: la reactiva si estaba desactivada |
| --disable | boolean | false | config: desactiva la atribución |

## foker map

Construye/refresca el Project Map

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --full | boolean | false | Reconstruye completamente |
| --stats | boolean | false | Incluye estadísticas |
| --export | string | "" | Exporta JSON canónico a un archivo |
| --check | boolean | false | Sale con 1 si el mapa estaba desactualizado; no guarda |
| --dry-run | boolean | false | Previsualiza exportación sin escribir (requiere --export) |

## foker context

Construye un Context Pack

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --anchor | string[] | [] | Ruta o símbolo (repetible) |
| --spec | string[] | [] | Sección de REQUIREMENTS.md a inyectar (repetible o por comas): summary, routes, data, design… |
| --intent | string | "" | intent |
| --budget | string | "" | budget |
| --skill | string | "" | skill |
| --task | string | "" | task |
| --format | string | "" | format |
| --explain | boolean | false | Explica selección |
| --session | string | "" | Sesión: no reenvía archivos ya entregados y sin cambios |
| --run | string | "" | Con --session: comparte entregas con otras sesiones del mismo run (solo si comparten contexto) |

## foker vision scan

Indexa las imágenes del proyecto (local, incremental, sin modificarlas)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --no-ocr | boolean | false | No ejecutar OCR (tesseract local) |
| --prune-notes | boolean | false | Borrar también las notas de imágenes que ya no existen (escaneo completo) |

## foker vision show

Describe una imagen en texto compacto (colores, bloques, texto, notas)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --detail | string | "" | Nivel: brief, standard, full (por defecto standard) |
| --region | string | "" | Analizar solo la región x,y,ancho,alto (píxeles) |
| --for | string | "" | Adaptar a: design, frontend, qa, accessibility, brand |
| --no-ocr | boolean | false | No ejecutar OCR (tesseract local) |

## foker vision note

Guarda lo que un agente vio en una imagen, para que otro lo reutilice sin volver a mirarla

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --kind | string | "" | Tipo: ui, diagram, brand, qa, a11y |
| --text | string | "" | Observación (máximo 2000 caracteres; los secretos se redactan) |
| --host | string | "" | Anfitrión que la escribe: claude-code, codex, gemini... |
| --region | string | "" | Región descrita x,y,ancho,alto |

## foker vision compare

Compara una captura con su referencia (código 1 si supera el umbral)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --threshold | string | "" | Fracción máxima de píxeles distintos, 0-1 (por defecto 0) |
| --tolerance | string | "" | Diferencia por canal que se ignora, 0-255 (por defecto 16) |
| --diff | string | "" | Escribir un PNG con las diferencias (archivo nuevo o bajo .foker/vision/) |

## foker vision list

Lista las imágenes indexadas

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker mcp

Arranca MCP stdio

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --root | string | "" | Raíz |
| --expose-check | string[] | [] | Publica solo exec/log para estos checks (repetible) |
| --commands-hash | string | "" | Hash revisado; obligatorio con --expose-check |

## foker trust

Confía en el workspace

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --yes | boolean | false | Solo sin registro de autorización, con --ci y CI=true: confianza de automatización (L0) |
| --authorization | string | "" | Desafío trust.grant firmado (registro de autorización activo) |
| --signature | string | "" | Firma SSHSIG del desafío |
| --revoke | boolean | false | Retira la confianza de esta raíz (no requiere terminal) |

## foker validate

Ejecuta checks

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --profile | string | "" | Perfil (default) |
| --checks | string | "" | Lista de checks |
| --packages | string | "" | Lista de paquetes |
| --changed | boolean | false | Solo cambios |
| --discover | boolean | false | Qué puede validar este proyecto y qué falta, sin ejecutar nada |
| --delivery | boolean | false | Instala y arranca el último commit en una carpeta vacía (`delivery` en la configuración) |

## foker task begin

Abre una tarea con su alcance: foker task begin "objetivo" --scope 'src/**'

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string[] | [] | Ámbito (repetible) |
| --profile | string | "" | Perfil |
| --skill | string | "" | Skill |
| --reason | string | "" | Razón |
| --summary | string | "" | Resumen del intento |
| --isolation | string | "" | submit: in_place o snapshot (por defecto validation.isolation.mode o in_place) |
| --authorization | string | "" | approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge) |
| --signature | string | "" | approve/reject/unblock: firma SSHSIG del desafío (.sig) |
| --commit | boolean | false | begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit) |
| --message | string | "" | commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence) |
| --ack-hooks | boolean | false | commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation) |

## foker task submit

Envía la tarea a validación (gates y checks del perfil)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string[] | [] | Ámbito (repetible) |
| --profile | string | "" | Perfil |
| --skill | string | "" | Skill |
| --reason | string | "" | Razón |
| --summary | string | "" | Resumen del intento |
| --isolation | string | "" | submit: in_place o snapshot (por defecto validation.isolation.mode o in_place) |
| --authorization | string | "" | approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge) |
| --signature | string | "" | approve/reject/unblock: firma SSHSIG del desafío (.sig) |
| --commit | boolean | false | begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit) |
| --message | string | "" | commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence) |
| --ack-hooks | boolean | false | commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation) |

## foker task status

Estado de una tarea (o de todas, sin id)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string[] | [] | Ámbito (repetible) |
| --profile | string | "" | Perfil |
| --skill | string | "" | Skill |
| --reason | string | "" | Razón |
| --summary | string | "" | Resumen del intento |
| --isolation | string | "" | submit: in_place o snapshot (por defecto validation.isolation.mode o in_place) |
| --authorization | string | "" | approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge) |
| --signature | string | "" | approve/reject/unblock: firma SSHSIG del desafío (.sig) |
| --commit | boolean | false | begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit) |
| --message | string | "" | commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence) |
| --ack-hooks | boolean | false | commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation) |

## foker task list

Lista las tareas del proyecto

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string[] | [] | Ámbito (repetible) |
| --profile | string | "" | Perfil |
| --skill | string | "" | Skill |
| --reason | string | "" | Razón |
| --summary | string | "" | Resumen del intento |
| --isolation | string | "" | submit: in_place o snapshot (por defecto validation.isolation.mode o in_place) |
| --authorization | string | "" | approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge) |
| --signature | string | "" | approve/reject/unblock: firma SSHSIG del desafío (.sig) |
| --commit | boolean | false | begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit) |
| --message | string | "" | commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence) |
| --ack-hooks | boolean | false | commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation) |

## foker task approve

Aprueba una tarea que espera intervención humana

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string[] | [] | Ámbito (repetible) |
| --profile | string | "" | Perfil |
| --skill | string | "" | Skill |
| --reason | string | "" | Razón |
| --summary | string | "" | Resumen del intento |
| --isolation | string | "" | submit: in_place o snapshot (por defecto validation.isolation.mode o in_place) |
| --authorization | string | "" | approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge) |
| --signature | string | "" | approve/reject/unblock: firma SSHSIG del desafío (.sig) |
| --commit | boolean | false | begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit) |
| --message | string | "" | commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence) |
| --ack-hooks | boolean | false | commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation) |

## foker task reject

Rechaza una tarea que espera intervención humana

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string[] | [] | Ámbito (repetible) |
| --profile | string | "" | Perfil |
| --skill | string | "" | Skill |
| --reason | string | "" | Razón |
| --summary | string | "" | Resumen del intento |
| --isolation | string | "" | submit: in_place o snapshot (por defecto validation.isolation.mode o in_place) |
| --authorization | string | "" | approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge) |
| --signature | string | "" | approve/reject/unblock: firma SSHSIG del desafío (.sig) |
| --commit | boolean | false | begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit) |
| --message | string | "" | commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence) |
| --ack-hooks | boolean | false | commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation) |

## foker task unblock

Desbloquea una tarea (admite --scope para fijar el nuevo alcance)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string[] | [] | Ámbito (repetible) |
| --profile | string | "" | Perfil |
| --skill | string | "" | Skill |
| --reason | string | "" | Razón |
| --summary | string | "" | Resumen del intento |
| --isolation | string | "" | submit: in_place o snapshot (por defecto validation.isolation.mode o in_place) |
| --authorization | string | "" | approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge) |
| --signature | string | "" | approve/reject/unblock: firma SSHSIG del desafío (.sig) |
| --commit | boolean | false | begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit) |
| --message | string | "" | commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence) |
| --ack-hooks | boolean | false | commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation) |

## foker task cancel

Cancela una tarea abierta

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string[] | [] | Ámbito (repetible) |
| --profile | string | "" | Perfil |
| --skill | string | "" | Skill |
| --reason | string | "" | Razón |
| --summary | string | "" | Resumen del intento |
| --isolation | string | "" | submit: in_place o snapshot (por defecto validation.isolation.mode o in_place) |
| --authorization | string | "" | approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge) |
| --signature | string | "" | approve/reject/unblock: firma SSHSIG del desafío (.sig) |
| --commit | boolean | false | begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit) |
| --message | string | "" | commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence) |
| --ack-hooks | boolean | false | commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation) |

## foker task verify

Reejecuta la validación y la compara con la última evidencia sin modificar la tarea

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string[] | [] | Ámbito (repetible) |
| --profile | string | "" | Perfil |
| --skill | string | "" | Skill |
| --reason | string | "" | Razón |
| --summary | string | "" | Resumen del intento |
| --isolation | string | "" | submit: in_place o snapshot (por defecto validation.isolation.mode o in_place) |
| --authorization | string | "" | approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge) |
| --signature | string | "" | approve/reject/unblock: firma SSHSIG del desafío (.sig) |
| --commit | boolean | false | begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit) |
| --message | string | "" | commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence) |
| --ack-hooks | boolean | false | commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation) |

## foker task commit

Commit verificado del árbol validado (exige --message; sin push ni merge)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --scope | string[] | [] | Ámbito (repetible) |
| --profile | string | "" | Perfil |
| --skill | string | "" | Skill |
| --reason | string | "" | Razón |
| --summary | string | "" | Resumen del intento |
| --isolation | string | "" | submit: in_place o snapshot (por defecto validation.isolation.mode o in_place) |
| --authorization | string | "" | approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge) |
| --signature | string | "" | approve/reject/unblock: firma SSHSIG del desafío (.sig) |
| --commit | boolean | false | begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit) |
| --message | string | "" | commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence) |
| --ack-hooks | boolean | false | commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation) |

## foker task diagnose

Diagnostica por qué una tarea está bloqueada y quién puede resolverlo (local, sin IA)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker task resolve

Aplica las preautorizaciones vigentes a una tarea que espera aprobación; si no bastan, conserva el bloqueo

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker approvals grant

Preautoriza (persona, TTY) cambios repetitivos de bajo riesgo: --category dependency_change|approval_path --paths … --ttl 7d --reason …

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --category | string | "" | Categorías separadas por comas: dependency_change, approval_path |
| --paths | string | "" | Globs autorizados, separados por comas (no se admiten rutas protegidas ni de secretos) |
| --ttl | string | "" | Caducidad: <n>m, <n>h o <n>d (máximo 30d) |
| --max-uses | string | "" | Número máximo de aprobaciones automáticas (opcional) |
| --reason | string | "" | Motivo (queda en el ledger de cada aprobación automática) |
| --bundle | string | "" | Varias preautorizaciones en una sola confirmación: JSON {"entries":[{categories,paths,ttl,max_uses,reason,risks,exclusions?,item?}]} o @archivo.json (ttl y risks obligatorios) |

## foker approvals list

Lista las preautorizaciones del repositorio

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker approvals propose

Propone UN comando de bundle que cubre las aprobaciones pendientes resolubles con preautorización (solo lectura)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker approvals revoke

Revoca una preautorización (grt_…) o todas las de un bundle (bndl_…), con efecto inmediato

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker env describe

Vista segura del entorno: nombres, tipo, formato y propósito; los secretos salen como __FOKER_SECRET_<NOMBRE>__

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --file | string | "" | Archivo de entorno (por defecto .env); solo se lee |
| --example | string | "" | Archivo de ejemplo/esquema (por defecto .env.example) |

## foker commit verify

Verifica la attestation Foker de un commit (refs/notes/foker-attest)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --require | boolean | false | Exige garantías demostrables: sin attestation, failed o indeterminate → salida 1 (CI, ramas protegidas) |
| --signed | boolean | false | Exige además una autorización L2 verificada (assurance signed) |

## foker recover

Recupera transacciones interrumpidas (journal de tareas, commits publicados, consumos de autorización) sin conceder permisos

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker skill list

Lista las skills disponibles y para qué sirve cada una: skill list [palabra]

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --strict | boolean | false | Validación estricta |

## foker skill show

Muestra una skill o uno de sus archivos: skill show <nombre> [archivo]

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --strict | boolean | false | Validación estricta |
| --full | boolean | false | Muestra la skill aunque el brief de la unidad en curso ya sea su procedimiento |

## foker skill validate

Valida el formato de una skill

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --strict | boolean | false | Validación estricta |

## foker skill new

Crea una skill nueva desde la plantilla

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --strict | boolean | false | Validación estricta |

## foker skill install

Instala las skills que exige architecture en foker.md (copia, sin enlaces simbólicos)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --yes | boolean | false | No pregunta (modo no interactivo) |
| --from-spec | string | "" | Ruta del foker.md (por defecto foker.md) |

## foker skill update

Actualiza las copias sin editar de foker/skills/ a la versión instalada; conserva las editadas

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker check-security

Alias de validate --profile security (controles estáticos automatizables; no certifica ASVS)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker check-deps

Audita dependencias de terceros (FKR-DEP-001..012): lockfiles, rangos, integridad, scripts, licencias, typosquatting y CVEs opt-in

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --offline | boolean | false | Sin red: solo reglas deterministas (por defecto salvo política hybrid) |
| --online | boolean | false | Activa OSV y metadatos del registro (FKR-DEP-009..011) |
| --strict | boolean | false | Falla desde severidad medium y ante errores de red (fail-closed) |
| --diff-base | string | "" | Audita solo el delta frente a un ref de git |
| --sbom | string | "" | Exporta un SBOM CycloneDX 1.5 JSON a esta ruta |

## foker sync

Genera o actualiza la configuración de los agentes anfitriones

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --target | string | "" | Anfitriones separados por comas (claude-code, opencode, antigravity, codex) |
| --check | boolean | false | Sale con 1 si los archivos difieren de lo que generaría; no escribe |
| --force | boolean | false | Sobrescribe contenido gestionado editado a mano |

## foker language

Muestra o cambia el idioma (es/en) en que los agentes te hablan: una preferencia tuya, que Git no ve. Con --project, el de todo el proyecto, y ejecuta sync

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --select | boolean | false | Abre el selector interactivo (requiere TTY) |
| --project | boolean | false | Cambia el idioma de todo el proyecto en sus archivos versionados y ejecuta sync |

## foker models

Muestra el modelo de cada agente o activa un catálogo: foker models [status] | foker models use anthropic (requiere una persona)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --force | boolean | false | use: sustituye los modelos de Anthropic ya declarados (copia en .foker/backups/) |

## foker policy check

Evalúa una acción contra la política (lo usan los hooks generados por sync)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --hook | string | "" | Formato del anfitrión que llama (claude-code, codex, antigravity, opencode); lee el JSON del hook por stdin |
| --event | string | "" | Evento del hook (stop) |
| --path | string | "" | Ruta a evaluar |
| --command | string | "" | Comando de shell a evaluar |

## foker doctor

Diagnóstico: Node, addon, git, configuración, trust, sync, reglas, otros MCP y sandbox

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --fix | boolean | false | Aplica solo correcciones seguras (crear .foker/, añadirlo a .gitignore) |

## foker exec

Ejecuta un check autorizado y resume su salida (log completo en .foker/logs)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --mode | string | "" | compact (defecto), adaptive, standard o full |
| --budget | string | "" | Presupuesto del resumen en tokens estimados |
| --tee | boolean | false | Muestra la salida cruda (redactada) en vivo por stderr |

## foker log

Recupera un log de foker exec (rango, subcadena o stream)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --lines | string | "" | Rango de líneas DESDE:HASTA (1-based) |
| --grep | string | "" | Subcadena literal a buscar |
| --stream | string | "" | stdout o stderr |
| --limit | string | "" | Máximo de líneas (defecto 200) |

## foker compact

Acorta la salida de otro programa que llega por stdin (status, mode, keep); apagado por defecto

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --mode | string | "" | Solo para esta vez: off, balanced, aggressive o adaptive |

## foker snapshot

Captura el árbol candidato y su manifiesto SHA-256 (FTIE-1)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --baseline | string | "" | Commit del baseline operativo (por defecto HEAD) |
| --store | boolean | false | Guarda el manifiesto en .foker/objects/ |
| --against | string | "" | Compara con un manifiesto guardado (sha256:…); sale con 1 si difiere |

## foker auth status

Modo de autorización, perfil, registro, anclas y desafíos pendientes

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker auth doctor

Diagnóstico de OpenSSH, registro, anclas, permisos y garantías reales

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker auth identities

Identidades registradas (sin secretos)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker auth challenge

Emite un desafío foker.authz/1 para una operación protegida

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --identity | string | "" | Identidad registrada que firmará (authorizer) |
| --task | string | "" | Tarea (operaciones task.*) |
| --item | string | "" | Elemento en pausa del backlog (item.resume) |
| --scope | string[] | [] | task.scope_expand: nuevo alcance (repetible) |
| --reason | string | "" | Motivo que queda firmado en el desafío |
| --ttl | string | "" | Vigencia en segundos (30-3600, por defecto 900) |
| --out | string | "" | Ruta del desafío (por defecto .foker/authz/<digest>.challenge.json) |
| --profile | string | "" | registry.genesis y security.level: standard o high |
| --identities | string | "" | registry.genesis: JSON con las identidades iniciales |
| --identity-file | string | "" | registry.add y registry.update: JSON de la identidad |
| --revoke | string | "" | registry.revoke: id de la identidad a revocar |
| --signature | string | "" | Firma SSHSIG (por defecto <desafío>.sig) |
| --key | string | "" | auth sign: ruta de la clave (ssh-keygen la abre; Foker no la lee) |
| --use-agent | boolean | false | auth sign: permite usar ssh-agent (más débil: una clave cargada firma sin passphrase) |

## foker auth sign

Firma un desafío con ssh-keygen -Y sign en el terminal de la persona

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --identity | string | "" | Identidad registrada que firmará (authorizer) |
| --task | string | "" | Tarea (operaciones task.*) |
| --item | string | "" | Elemento en pausa del backlog (item.resume) |
| --scope | string[] | [] | task.scope_expand: nuevo alcance (repetible) |
| --reason | string | "" | Motivo que queda firmado en el desafío |
| --ttl | string | "" | Vigencia en segundos (30-3600, por defecto 900) |
| --out | string | "" | Ruta del desafío (por defecto .foker/authz/<digest>.challenge.json) |
| --profile | string | "" | registry.genesis y security.level: standard o high |
| --identities | string | "" | registry.genesis: JSON con las identidades iniciales |
| --identity-file | string | "" | registry.add y registry.update: JSON de la identidad |
| --revoke | string | "" | registry.revoke: id de la identidad a revocar |
| --signature | string | "" | Firma SSHSIG (por defecto <desafío>.sig) |
| --key | string | "" | auth sign: ruta de la clave (ssh-keygen la abre; Foker no la lee) |
| --use-agent | boolean | false | auth sign: permite usar ssh-agent (más débil: una clave cargada firma sin passphrase) |

## foker auth verify

Verifica un desafío firmado contra el estado actual sin consumirlo

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --identity | string | "" | Identidad registrada que firmará (authorizer) |
| --task | string | "" | Tarea (operaciones task.*) |
| --item | string | "" | Elemento en pausa del backlog (item.resume) |
| --scope | string[] | [] | task.scope_expand: nuevo alcance (repetible) |
| --reason | string | "" | Motivo que queda firmado en el desafío |
| --ttl | string | "" | Vigencia en segundos (30-3600, por defecto 900) |
| --out | string | "" | Ruta del desafío (por defecto .foker/authz/<digest>.challenge.json) |
| --profile | string | "" | registry.genesis y security.level: standard o high |
| --identities | string | "" | registry.genesis: JSON con las identidades iniciales |
| --identity-file | string | "" | registry.add y registry.update: JSON de la identidad |
| --revoke | string | "" | registry.revoke: id de la identidad a revocar |
| --signature | string | "" | Firma SSHSIG (por defecto <desafío>.sig) |
| --key | string | "" | auth sign: ruta de la clave (ssh-keygen la abre; Foker no la lee) |
| --use-agent | boolean | false | auth sign: permite usar ssh-agent (más débil: una clave cargada firma sin passphrase) |

## foker auth apply

Aplica un cambio de registro firmado (génesis, alta, actualización, revocación, perfil)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --identity | string | "" | Identidad registrada que firmará (authorizer) |
| --task | string | "" | Tarea (operaciones task.*) |
| --item | string | "" | Elemento en pausa del backlog (item.resume) |
| --scope | string[] | [] | task.scope_expand: nuevo alcance (repetible) |
| --reason | string | "" | Motivo que queda firmado en el desafío |
| --ttl | string | "" | Vigencia en segundos (30-3600, por defecto 900) |
| --out | string | "" | Ruta del desafío (por defecto .foker/authz/<digest>.challenge.json) |
| --profile | string | "" | registry.genesis y security.level: standard o high |
| --identities | string | "" | registry.genesis: JSON con las identidades iniciales |
| --identity-file | string | "" | registry.add y registry.update: JSON de la identidad |
| --revoke | string | "" | registry.revoke: id de la identidad a revocar |
| --signature | string | "" | Firma SSHSIG (por defecto <desafío>.sig) |
| --key | string | "" | auth sign: ruta de la clave (ssh-keygen la abre; Foker no la lee) |
| --use-agent | boolean | false | auth sign: permite usar ssh-agent (más débil: una clave cargada firma sin passphrase) |

## foker auth invalidate

Invalida un desafío pendiente (no podrá consumirse aunque se firme)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --reason | string | "" | Motivo |

## foker agent detect

Identifica marcadores del cliente sin ejecutar programas del proyecto

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --client-bin | string | "" | Binario absoluto del usuario para consultar --version (opcional) |

## foker agent status

Muestra checks, trust y registro MCP del cliente (no prueba conectividad)

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker agent preview

Previsualiza un registro MCP de proyecto sin aplicar cambios

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --expose-check | string[] | [] | Check revisado que se publica por MCP (repetible) |

## foker agent install

Crea o actualiza solo el registro MCP gestionado; nunca concede permisos

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --expose-check | string[] | [] | Check revisado que se publica por MCP (repetible) |

## foker agent uninstall

Retira solo el registro MCP intacto generado por Foker

| Flag | Tipo | Default | Descripción |
|---|---|---|---|


## foker agent route

Clasifica un descriptor JSON de ejecución; nunca ejecuta ni interpreta shell

| Flag | Tipo | Default | Descripción |
|---|---|---|---|
| --request | string | "" | Descriptor de equivalencia y permisos efectivos |

## Datos de context

`foker context "<tarea>"` imprime Markdown por defecto. `--json` o `--format json` entrega el sobre CLI con `data` conforme a `context-pack.schema.json` (snake_case). Las anclas de archivo entran en L3; `--explain` incluye razones y descartados. Lee reglas, skill y cambios de git; abre el motor en solo lectura y no guarda el mapa. `--budget` admite 1000–200000 tokens. `--task` queda pendiente de FKR-045. Un presupuesto insuficiente para contexto obligatorio produce FKR-CTX-001 y exit 1. `--spec <id>` (repetible o por comas) añade a las reglas solo esas secciones de REQUIREMENTS.md, marcadas como datos de producto.

## Datos de map

`data` incluye `contentHash`, `files`, `symbols`, `added`, `changed`, `removed`, `rebuilt`, `unchanged`, `diagnostics` y, al guardar, `saved: {path, bytes}`. `--stats` añade `stats: {files, symbols, staleFiles, durationMs}`. `--dry-run --export` añade `plannedFiles` y no escribe. Las rutas de exportación se normalizan respecto a `--cwd`. `--check` compara el hash previo con el refrescado y no guarda.

## Datos de task y validate

`task begin` recibe una descripción y `--scope` repetible. status devuelve un TaskRecord (sin id, lista); list devuelve la lista. submit devuelve `{task_id, state, attempt, gates, evidence, next_action}`: REJECTED describe el intento aunque la FSM haya preparado RUNNING para reintentar. REJECTED/FAILED salen con 1; AWAITING_APPROVAL/BLOCKED con 6; COMPLETED con 0. verify reejecuta y compara la última evidencia sin modificar la tarea. approve/reject/unblock exigen TTY y confirmación, excepto con --ci explícito y CI=true; --yes solo no permite aprobación no interactiva. unblock admite --scope para fijar el nuevo alcance. validate usa el perfil default por defecto; --checks y --packages son listas separadas por comas. --changed calcula paquetes afectados; escribe logs en .foker/runs/adhoc/ sin tocar tareas. Ambos requieren trust para ejecutar checks.

Salida humana de `validate` y `check-security`: en éxito, una línea (`validate: pass (3/3 checks, 1.5s)`); en fallo, una línea por check que falla y, debajo, hasta 20 hallazgos `archivo:línea:col regla mensaje` (`tsc`, Biome y ESLint se reconocen también sin `parser` declarado). Sin hallazgos con ubicación se muestran las últimas 15 líneas útiles de la salida, sin ANSI, adornos, marcos de pila de dependencias ni repeticiones. `--json` conserva el resultado completo. `check-deps` sale con 0 (PASS/WARN), 1 (hallazgos bloqueantes) o 2 (uso inválido); reglas y waivers en [docs/security.md](security.md#seguridad-de-dependencias-de-terceros-fkr-dep).

## Servidor MCP

`foker mcp --root <ruta>` atiende stdio con protocolos 2026-07-28 y 2025-11-25. stdout se reserva al protocolo incluso con --json; logs JSON Lines en stderr. Herramientas, recursos, límites y configuración de anfitriones: [docs/mcp.md](mcp.md).

## Asistente de requisitos

`foker init` (salvo `--skip-spec`) y `foker spec` entrevistan en 4 bloques con defaults (Enter acepta) y escriben de forma atómica REQUIREMENTS.md, foker/requirements.answers.json, foker/design-tokens.json y tokens.css. Sin TTY nunca preguntan: usan `--answers <json|yaml>` o lo omiten con un aviso (exit 0). Un archivo existente distinto exige confirmación o `--force` (copia en .foker/backups/). Ctrl+C no escribe nada. Formato y secciones: [docs/requirements.md](requirements.md).
