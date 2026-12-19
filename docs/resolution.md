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
| OpenCode | `permission.read.<glob>: deny` | sin filtro de comandos por ruta | Parcial |
| Codex | `sandbox_mode` del rol (sin regla por ruta) | sin filtro | No cubierto |
| Antigravity | sin regla por ruta | sin filtro | No cubierto |

El filtro de shell es heurístico (capa C1). Reconoce rutas literales, también dentro de `sh -c`/`bash -c`/
`eval`, con `find` y `git show ref:ruta`; las plantillas `.env.example`, `.env.sample` y `.env.template`
se leen libremente. Es conservador con el destino: `cp .env.example .env`, `git add .env` o `git diff -- .env`
se deniegan porque nombran `.env`; la persona los ejecuta fuera del agente. No reconoce rutas construidas en tiempo de ejecución (`cat $(printf .e)nv`,
`${HOME}/.env`), comodines de shell (`cat .e*`) ni intérpretes que abren el archivo por su cuenta
(`python3 script.py`). Donde no hay cobertura, los secretos deben quedar fuera del árbol de
trabajo del agente o en un gestor de secretos.

## Plataformas verificadas

Pruebas, benchmark y recuperación ante interrupciones se han ejecutado solo en Linux x64 (Node 22). Windows
y macOS no se han ejecutado: las pruebas de interrupción con `SIGKILL` se omiten en Windows y la
normalización de rutas del hook (`\\` → `/`) no está probada allí.
