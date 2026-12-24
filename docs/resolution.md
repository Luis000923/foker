# Resolución de bloqueos y entorno seguro

Decisión: [ADR-051](adr/ADR-051-resolucion-determinista-de-bloqueos.md). Todo se ejecuta en local, sin
modelos ni red: las decisiones no consumen tokens.

## Diagnóstico

```sh
foker task diagnose <task_id> [--json]
```

Devuelve `foker.diagnosis/1`: `resolution` (`none`, `agent`, `auto`, `human`), `reason`, la lista de
bloqueos (`kind`, `file`, `risk`, `reversible`, `authority`, `action`), las preautorizaciones que se
aplicarían, las descartadas con su motivo (`expired`, `revoked`, `policy_changed`, `other_repo`,
`exhausted`, `tampered`…), el siguiente comando y una huella BLAKE3 de las entradas. No modifica nada.
Exit 6 si hace falta una persona. MCP: `foker_task_resolve` sin `apply`.

| Causa | Riesgo | Autoridad |
|---|---|---|
| `approval_path`, `dependency_change` | medio | preautorización o persona |
| `deletion_outside_scope`, `pre_begin_change`, `dependency_security` | alto | persona |
| `protected_path`, `secret_added`, `baseline_tampered` | crítico | persona |
| `stale_lease`, `check_unavailable`, `trust_missing` (BLOCKED) | bajo/medio | persona (`task unblock`) |
| `checks_failed`, `scope_failed` (REJECTED) | bajo | agente |

Cada bloqueo añade (fase 2, aditivo) `root_cause` (código estable), `evidence` (referencias `gate:…`, `file:…`,
`ledger:…`), `permissions_needed` (`agent`, `grant`, `human`), `safe_alternatives` (códigos que no amplían
permisos), `estimated_cost` (`tokens_estimate`, `deterministic`) y `next_allowed_action` (comando exacto o
`wait_for_human`). El diagnóstico añade `recoveries`, `recovery` y `next_allowed_action`. Ante un bloqueo sin
regla (`unknown_block`) la causa es `unknown` y la acción `wait_for_human`: la duda conserva el bloqueo.

## Recuperación autónoma

Solo se evalúa con evidencia local; no hay modelo ni red. Un caso aparece únicamente si la evidencia lo
prueba, y es `applicable` solo si el comando ya está declarado en `validation.checks`, la confianza de los
comandos es válida, la misma evidencia no se probó antes y no se alcanzó el límite de intentos.

| Caso | Evidencia | Acción |
|---|---|---|
| `regenerate_artifacts` | falla el check `generate-check` y existe el check declarado `generate` | **propuesta** al agente: `foker exec generate` dentro de su tarea reclamada |
| `pending_build` | un check falla con `TS6305` y existe el check declarado `build` | **propuesta** al agente: `foker exec build` dentro de su tarea reclamada |
| `transient_retry` | un check muere por señal o `timeout`, sin hallazgos de causa | **propuesta** al agente: `foker exec <check>` dentro de su tarea reclamada y nuevo `submit`; una vez |
| `orphan_intent` | intent del diario sin cierre | `resolveTask` lo cierra (`aborted`/`auto_approved`) |
| `revalidate_evidence` | la evidencia difiere del registro (solo sin `enforced`) | `resolveTask` repite el Approval Integrity Gate sin aprobar nada: si la evidencia ya no vale, la tarea vuelve a RUNNING como tras una aprobación rechazada (`invalidated`) y el agente revalida con un nuevo `submit` antes de que se pida nada a una persona; si el gate pasa, se propone `foker task verify` |

El motor **nunca** ejecuta comandos de recuperación (`generate`, `build` ni el check que falló por señal o
`timeout`): cualquiera puede escribir fuera del alcance de la tarea, y una inspección posterior solo detectaría el
daño ya hecho. Se proponen (`status: proposed`, `permissions_needed: agent`, `next_allowed_action` = el comando
exacto, `estimated_cost` determinista) y el agente los ejecuta dentro de su tarea, donde los gates de alcance,
rutas protegidas y secretos de `submit` juzgan lo que cambien. La propuesta se anota en el diario
(`recovery_proposed`) bajo el lock de la tarea y cuenta como intento.

Garantías: límites por tarea y causa (`MAX_RECOVERY_ATTEMPTS`; `transient_retry` = 1). La misma evidencia dos
veces es un ciclo (`no_new_evidence`): se detiene. Repetir `resolve` no propone de nuevo (idempotente). Sin
confianza (`trust_missing`, `commands_changed`…) no es aplicable y la siguiente acción es humana. Nunca aprueba,
desbloquea, amplía el alcance ni sustituye `task unblock`. Los registros llevan `tokens: 0`.

La invalidación es la misma transición que aplica el gate de aprobación (FTIE-4) cuando la persona intenta
aprobar: no aprueba, no desbloquea y no ejecuta comandos, y no necesita confianza. Solo evita que la persona
gaste una aprobación en algo que no se puede aprobar. Cualquier otro fallo del gate deja la tarea como estaba.

Descartado por no poder probarse localmente: esperas entre tareas (el registro de tarea no declara
dependencias), cachés obsoletas (requeriría inventar un comando de limpieza) y cualquier caso `BLOCKED`.

## Preautorizaciones

```sh
foker approvals grant --category approval_path --paths 'docs/**' --ttl 7d --reason "documentación"
foker approvals grant --category dependency_change --paths 'package.json,pnpm-lock.yaml' --ttl 1d --max-uses 5 --reason "actualizar deps"
foker approvals list
foker approvals revoke <grt_id>
```

- Solo una persona en un terminal crea una preautorización; MCP y `--non-interactive` no pueden.
- Caducidad obligatoria (máximo 30d). Se invalida al cambiar `approval_required`, `protected_paths` o
  `secret_globs`, al revocarla o al agotar sus usos.
- No se admiten rutas protegidas, de secretos ni globs sin primer segmento literal (`**/*.json`, `*/**`).
- Un archivo de dependencias que además está en `approval_required.paths` exige ambas categorías.
- Con registro de autorización (`enforced`) no se crean ni se aplican.
- Toda preautorización nueva (suelta o de bundle) queda vinculada al hash de los comandos de validación
  (`commands_hash`, ADR-056) y deja de valer si estos cambian (`commands_changed`). Las creadas antes de este
  vínculo no tienen hash: se invalidan (`commands_unbound`) en vez de aceptarlas para siempre, porque ya no se
  puede probar bajo qué comandos se concedieron; `approvals list` las marca y hay que volver a concederlas.

### Bundles (una confirmación, varias preautorizaciones)

```sh
foker approvals propose
foker approvals grant --bundle '{"entries":[{"category":"dependency_change","paths":["package.json","pnpm-lock.yaml"],"ttl":"7d","max_uses":2,"reason":"actualizar deps","risks":"cambios de manifiesto sin revisión por tarea"}]}'
foker approvals grant --bundle @bundle.json
foker approvals list
foker approvals revoke <grt_id|bndl_id>
```

- Cada entrada exige `ttl` (≤ 30d) y `risks`; admite `exclusions`, `max_uses` y varias categorías. Se valida todo
  antes de escribir nada: o se crea el bundle entero o ninguna entrada.
- Una sola confirmación en terminal, tras imprimir el resumen (operaciones, rutas, exclusiones, caducidad, usos,
  riesgos). `--non-interactive`, sin TTY y MCP lo rechazan (exit 6). No hay herramienta MCP para crear; revocar
  solo reduce permisos.
- Se invalida por cambio de `approval_required`, `protected_paths` o `secret_globs`, por cambio de los comandos
  de validación (`commands_changed`, ADR-056), por revocación, por caducidad o por agotar usos. Los usos se
  consumen bajo el lock del almacén: dos resoluciones concurrentes nunca superan `max_uses`.
- `approvals propose` (solo lectura) agrupa las aprobaciones pendientes que una preautorización puede cubrir y
  propone UN comando con las rutas exactas (nunca `**`); las tareas con un bloqueo no preautorizable quedan fuera
  con el motivo. No hay categoría nueva: `regenerate_artifacts` no necesita aprobación porque solo ejecuta checks
  ya declarados y confiados.
- `foker autonomy` (Autofoker) añade a esa misma propuesta el **trabajo planificado** que la persona puede decidir
  en la misma revisión: solo elementos aún no empezados cuyo alcance declarado son archivos exactos (su tarea no
  podrá escribir nada más), cuyas rutas que exigen aprobación son todas preautorizables, una ruta por línea y un
  uso por elemento (`planned_items`). Nunca se propone trabajo planificado sin una aprobación pendiente, nunca en
  `enforced`, y un alcance con comodines o con una ruta protegida o de secretos queda fuera (`excluded_planned`).
  La aprobación posterior la hace el motor con esa preautorización (`grant:<id>`): cuenta como decisión humana
  anticipada, no como resolución sin persona. Riesgo: los usos no están ligados a una tarea concreta; otra tarea
  que cambie exactamente esas rutas antes podría consumirlos (igual que cualquier preautorización con `max_uses`).

## Resolución

```sh
foker task resolve <task_id> [--json]
```

Aprueba una tarea en `AWAITING_APPROVAL` solo si todos sus hallazgos están cubiertos por preautorizaciones
vigentes. La decisión se repite bajo el lock de la tarea, pasa la Approval Integrity Gate y queda en el
ledger con actor `grant:<id>` y `assurance: L0`. Si falta algo, conserva el bloqueo (exit 6). Máximo tres
aprobaciones automáticas o invalidaciones por tarea. MCP: `foker_task_resolve` con `apply: true`. Autofoker lo ejecuta en `reconcile`.

Cada decisión se añade a `.foker/resolutions/<task_id>.jsonl` (`foker.resolution/1`).

### Diario write-ahead y recuperación

Una aprobación automática nunca queda en el ledger sin registro recuperable en el diario:

1. Bajo el lock de la tarea, antes de consumir usos, se escribe un registro `intent` con un identificador
   `rsl_…`.
2. Se consumen los usos de la preautorización y se aprueba; la razón del evento del ledger incluye
   `intent=<id>`.
3. Bajo el mismo lock se escribe el cierre `auto_approved` con el mismo identificador.

Si el proceso muere entre pasos, la siguiente llamada a `resolveTask` (o `recoverResolutions`) cierra el
intent: `auto_approved` con `recovered: true` si el ledger tiene la aprobación, o `aborted` si no la tiene.
Los usos consumidos en una ejecución abortada no se devuelven (falla hacia el lado seguro) y el `aborted`
cuenta para el límite de ciclos. Una aprobación `grant:` del ledger sin registro en el diario (diario borrado)
se reconstruye desde el ledger (`reconstructed_from_ledger`). La recuperación es idempotente.

## Entorno seguro

```sh
foker env describe [--file .env] [--example .env.example] [--json]
```

```text
DATABASE_URL=__FOKER_SECRET_DATABASE_URL__
JWT_SECRET=__FOKER_SECRET_JWT_SECRET__
PORT=3000
NODE_ENV=development
```

- Solo lee; nunca escribe `.env`. Con `--json`, cada entrada incluye `kind`, `type`, `format` (para URLs
  secretas, solo el esquema), `purpose` (comentario del ejemplo), `sources` y `required`.
- Ante duda, la variable es secreta. Solo salen en claro vacíos, booleanos, URLs locales sin credenciales,
  enteros con nombre de configuración (`PORT`, `TIMEOUT`, `WORKERS`…) y enums con nombre de configuración
  (`NODE_ENV`, `LOG_LEVEL`, `*_MODE`…). El propósito solo se toma de los comentarios del ejemplo.
- `--file` y `--example` deben estar dentro del proyecto, también después de resolver enlaces simbólicos:
  un enlace que apunta fuera se rechaza sin leerlo.
- Solo CLI: no hay herramienta MCP para no añadir lectura de `.env` al servidor ni tokens al catálogo.
- **Límite**: la seudonimización no es aislamiento. Si el anfitrión permite al agente leer archivos, debe
  denegar `.env*` en su configuración.

### Restricciones en los anfitriones

`foker sync` genera la denegación de lectura de `secret_globs` donde el anfitrión la admite:

| Anfitrión | Herramienta de lectura | Shell | Estado |
|---|---|---|---|
| Claude Code | `permissions.deny: Read(...)` | hook `PreToolUse` (`foker policy check`) deniega `cat`, `grep`, `source`, `cp`, `< archivo`… sobre `secret_globs` | Verificado con pruebas del hook real |
| OpenCode | `permission.read`: `deny` en la raíz y en subdirectorios, plantillas permitidas; el plugin aplica además la política | plugin `.opencode/plugins/foker.js` (`foker policy check --hook opencode`) | Verificado con OpenCode 2.5.1 y modelo simulado |
| Codex | hook `PreToolUse` en `.codex/hooks.json` (`view_image`; Codex lee el resto por shell) | el mismo hook, con el filtro de Claude Code | Verificado con Codex 0.178, sesión y subagentes, **solo si la persona confía en el hook** (`/hooks`) |
| Antigravity | hook `PreToolUse` en `.agents/hooks.json` (`view_*`, `read_*`, `grep_search`) | el mismo hook (`run_command`) | Verificado con `agy` 1.6.2 y modelo simulado; sin sesión con cuenta |

#### Codex

- Codex omite sin avisar un hook que nadie ha confiado: hasta que la persona lo revise en `/hooks` **no hay
  protección**. Cada cambio del hook exige confiar de nuevo.
- Los subagentes heredan los permisos de la sesión. En la prueba con Codex 0.178, ni el `sandbox_mode` ni un
  perfil de permisos escritos en `.codex/agents/<rol>.toml` cambiaron los del subagente: un rol `read-only` pudo
  escribir y leer `.env`. La garantía de esos roles está en las capas C2–C4, no en Codex.
- Codex tiene un control más fuerte, que aplica el sistema operativo y no depende del texto del comando: un
  perfil de permisos. Foker no lo genera porque un perfil de proyecto sustituye el `sandbox_mode` de la persona,
  también cuando era más estricto (`read-only` pasaba a escritura en el proyecto). Quien trabaje con
  `workspace-write` puede activarlo al principio de `.codex/config.toml`, antes de cualquier tabla:

  ```toml
  default_permissions = "project"

  [permissions.project]
  extends = ":workspace"

  [permissions.project.filesystem]
  glob_scan_max_depth = 8

  [permissions.project.filesystem.":workspace_roots"]
  "**/.env" = "deny"
  "**/.env.local" = "deny"
  "**/*.pem" = "deny"
  "**/secrets/**" = "deny"
  ```

  Se comprueba sin modelo: `codex sandbox -- cat .env` debe fallar. Pasar `--sandbox` o `-c sandbox_mode=…` al
  iniciar Codex desactiva el perfil. `"**/.env.*"` también bloquea `.env.example`.

#### OpenCode

- Las reglas de un agente se aplican después de las del proyecto y gana la última que coincide. Los roles de Foker que
  editan no declaran ninguna regla de edición, así que heredan las de `opencode.json`, también las tuyas.
- Sus comandos siempre preguntan (`"*": ask`), salvo los destructivos, que se deniegan. Por eso una denegación de
  comandos que añadas a `opencode.json` se convierte en pregunta dentro de esos roles.
- El plugin se ejecuta antes de `shell`, `read`, `grep`, `edit`, `write` y `patch` (≈85 ms por llamada, medido en
  Linux x64). Las llamadas hechas desde `execute` (modo código) a otras herramientas no pasan por el filtro.
- Si la comprobación no puede ejecutarse (CLI ausente, más de 30 s), la llamada **pasa**,
  igual que en los demás anfitriones; las reglas de `opencode.json` siguen vigentes.
- En los patrones de OpenCode `*` también cruza `/`, así que `*.pem` o `*/.env` cubren cualquier profundidad.
  Las plantillas `.env.example` y `.env.<nombre>.example` (también `sample` y `template`) se leen a cualquier
  profundidad, salvo dentro de un directorio de secretos.
- `grep` muestra líneas sin nombrar los archivos, así que antes se buscan los archivos de `secret_globs` que existen
  dentro de la ruta buscada (también los ignorados y los de repositorios anidados). Sin ninguno, pasa. Con alguno,
  solo pasa si no hay `include`, `.gitignore` o `.git/info/exclude` los excluyen todos y no hay `.ignore` ni
  `.rgignore` en el árbol ni en sus directorios superiores; o si `include` es `*.ext` o `*.{ext1,ext2}` (con un
  directorio literal o `**/` delante) y no abarca ninguno. Cualquier otra forma se deniega. Sin Git, un árbol de
  más de 20 000 entradas no se puede comprobar y se deniega. Medido con 20 500 archivos (Linux x64): 120–250 ms.
- Límite de `grep`: se confía en lo que git ignora. Una regla de `.gitignore` que `ripgrep` lea de otro modo
  (`!{.env,zz}`, o mayúsculas distintas en macOS y Windows) puede dejar pasar un archivo.

#### Antigravity

- Los hooks solo se cargan cuando la persona confía en la carpeta. Si el hook falla, no termina a tiempo o no
  devuelve JSON, Antigravity **permite** la llamada.
- Una búsqueda (`grep_search`) sobre un directorio que contiene un archivo de secretos solo se deniega si su filtro
  (`Includes`) lo nombra: el hook ve el directorio, no los archivos que se leerán. `agy` 1.6.2 no ofrece esa
  herramienta al modelo (busca por shell).

#### Alcance del filtro

El filtro de shell es heurístico (capa C1), no un aislamiento. Reconoce rutas literales leídas con los programas
habituales, también dentro de `sh -c`/`bash -c`/`eval`, tras `time`, `timeout` o `sudo`, con `find` y `git show ref:ruta`; las plantillas `.env.example`, `.env.sample` y `.env.template`
se leen libremente. Es conservador con el destino: `cp .env.example .env`, `git add .env` o `git diff -- .env`
se deniegan porque nombran `.env`; la persona los ejecuta fuera del agente. No reconoce rutas construidas en tiempo de ejecución (`cat $(printf .e)nv`,
`${HOME}/.env`), comodines de shell (`cat .e*`), nombres de comando partidos (`c\d`), búsquedas recursivas por shell (`grep -r . .`, `rg --no-ignore .`, en todos los anfitriones; en Claude Code y
Antigravity es la vía habitual de búsqueda: las versiones probadas no ofrecen `Grep`/`Glob` al modelo, y si otra
versión las ofrece solo las cubre `permissions.deny: Read(...)`, sin verificar), programas que no conoce ni intérpretes que abren el archivo por su cuenta
(`python3 script.py`). Donde no hay cobertura, los secretos deben quedar fuera del árbol de
trabajo del agente o en un gestor de secretos.

## Diagnóstico en `foker doctor`

`foker doctor` añade la sección **Protección de secretos** (`data.secret_protection` con `--json`). Los mecanismos
son un filtro heurístico de lo que el agente pide ejecutar o leer; no son aislamiento. Para cada anfitrión
configurado o detectado en el proyecto, y para la política, los permisos y la redacción, da un estado, el motivo y
el comando o paso que lo corrige:

| Estado (`--json`) | Significado |
|---|---|
| `active` | Lo que Foker puede leer está completo y el anfitrión no exige un paso que Foker no vea |
| `inactive` | No actúa: no instalado, desactivado (`disableAllHooks`), sin binario o `node`, sin anfitrión |
| `incomplete` | Instalado en parte o modificado: `foker.config.yaml` no válido (solo se aplican los valores por defecto), archivo del anfitrión que no es JSON válido, comando, matcher, reglas (también las que anulan una denegación), versión de `@foker/cli`, política o permisos |
| `unknown` | No se puede saber con los archivos del proyecto y de Foker |

- Un hook de Claude Code, Codex o Antigravity bien instalado queda en `unknown`: su confianza o aprobación vive en
  el anfitrión. El plugin de OpenCode puede quedar `active` porque OpenCode lo carga sin aprobación.
- Las reglas de lectura denegada completas quedan en `unknown`: la configuración de usuario o gestionada, que no
  se lee, puede anularlas. Un enlace o una entrada ilegible en los permisos también da `unknown`.
- Solo se leen archivos del proyecto y de Foker (`trust.json` y `approval-grants.json`: permisos). La
  configuración global de cada anfitrión no se lee; un enlace que sale del proyecto tampoco.
- `npx` y `foker` se buscan en el `PATH` de `doctor`, que puede no ser el del anfitrión.
- No se comprueban `opencode.jsonc`, la configuración de Codex que pueda desactivar hooks ni si el anfitrión se
  abre en un subdirectorio (Claude Code no carga entonces los hooks de la raíz).
- Los permisos de `.foker/` y de los archivos de autorización se comprueban en POSIX; en Windows, `unknown`.
- El código de salida no cambia: la sección solo añade el aviso `secret-protection`.

## Configuraciones anidadas

`foker policy check` aplica el `foker.config.yaml` del proyecto y además los de cada directorio entre la sesión y la
raíz de Git: una llamada se deniega si cualquiera la deniega. Un archivo en un subdirectorio solo puede endurecer
la política.

- Primero decide el archivo del proyecto de la llamada (el más cercano a la sesión, o el de `--cwd`), que juzga
  todo, también lo que queda fuera de él. Los demás solo pueden añadir denegaciones sobre rutas de su carpeta.
- En las herramientas de lectura, escritura y búsqueda, las rutas de cada archivo son relativas a su raíz.
- En los comandos de shell no hay raíz: los patrones de cada archivo, también los de un superior, se aplican por
  sufijo de la ruta escrita, no relativos a su raíz.
- Un repositorio Git anidado o un submódulo detiene la búsqueda hacia arriba.
- Sin Git solo cuentan el proyecto y los anidados bajo él: un archivo suelto en `HOME` o más arriba no se aplica.
- Un archivo no válido cuenta como los valores por defecto cuando lo llama un hook; sin `--hook`, un único archivo
  no válido es un error. Los demás comandos siguen usando solo el más cercano.

## Plataformas verificadas

La suite de pruebas se ejecuta en CI en Linux (x64 y arm64), macOS y Windows (último resultado verde de `main`:
run [51184605802](https://github.com/Luis000923/Foker/actions/runs/51184605802)). El benchmark se ha medido solo en
Linux x64. Las pruebas de interrupción con `SIGKILL` se omiten en Windows. Los hooks de Codex se han probado con el
cliente real solo en Linux; el de Antigravity, en ningún sistema.
