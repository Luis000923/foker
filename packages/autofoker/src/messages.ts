/**
 * User-facing messages of issues #19/#20 (tasks, checkpoints, continuity, protection), localized to the language
 * the developer selected (`foker language`, stored as `integrations.language`). Technical identifiers, flags,
 * commands, ids, paths and FKR codes are parameters or literal text and are never translated. The agent handoff
 * pack and the skill/role files stay English on purpose: they are read by agents, not by the person.
 */

export type MessageLanguage = 'es' | 'en';

interface Template {
  es: string;
  en: string;
}

export const MESSAGES = {
  // Prompt engine (#21).
  'prompt.empty': { es: 'La petición está vacía', en: 'The request is empty' },
  'prompt.tooLarge': { es: 'La petición supera {max} bytes', en: 'The request exceeds {max} bytes' },
  'prompt.answerTooLarge': {
    es: '--answer {id}: la respuesta supera {max} bytes',
    en: '--answer {id}: the answer exceeds {max} bytes',
  },
  'prompt.unknownAnswer': {
    es: '--answer: no hay ninguna pregunta con id {ids}. Preguntas que admiten respuesta: {open}',
    en: '--answer: no question has the id {ids}. Questions that take an answer: {open}',
  },
  'prompt.badAnswer': { es: '--answer espera id=valor: {value}', en: '--answer expects id=value: {value}' },
  'prompt.oneSource': {
    es: 'Indica la petición de una sola forma: "texto", --file <ruta> o - (stdin)',
    en: 'Give the request in exactly one way: "text", --file <path> or - (stdin)',
  },
  'prompt.unreadable': { es: 'No se puede leer {path}: {detail}', en: 'Cannot read {path}: {detail}' },
  'prompt.notReady': {
    es: 'La petición no está lista: responde con --answer {ids}= antes de crear tareas',
    en: 'The request is not ready: answer with --answer {ids}= before creating tasks',
  },
  'prompt.product': {
    es: 'Es un producto nuevo: no se crean tareas sueltas; usa foker autofoker --plan para acordar los requisitos',
    en: 'This is a new product: no loose tasks are created; use foker autofoker --plan to agree the requirements',
  },
  'tasks.skillsDropped': {
    es: 'Skills ignoradas por no existir o no ser válidas: {names}',
    en: 'Ignored skills that do not exist or are not valid: {names}',
  },
  'prompt.added': { es: 'Tareas añadidas al backlog: {ids}', en: 'Tasks added to the backlog: {ids}' },

  // Migration (#119).
  'migration.blockedPort': {
    es: '--{side}: fetch no permite conectar con el puerto {port} (lista de puertos bloqueados del estándar Fetch). Arranca la aplicación en otro puerto, por ejemplo {example}, y repite con --{side} http://127.0.0.1:{example}. No se ha enviado ni guardado nada.',
    en: '--{side}: fetch does not allow connections to port {port} (blocked port list of the Fetch standard). Start the application on another port, for example {example}, and repeat with --{side} http://127.0.0.1:{example}. Nothing was sent or saved.',
  },

  // Performance Engine (ADR-059).
  'optimize.area': { es: '--area: una de {areas}', en: '--area: one of {areas}' },
  'optimize.only': { es: '--only requiere --fix o --dry-run', en: '--only requires --fix or --dry-run' },
  'optimize.restoreAlone': {
    es: '--restore solo se combina con --dry-run',
    en: '--restore only combines with --dry-run',
  },
  'optimize.argument': {
    es: 'Solo --restore admite un argumento (el id de la corrección)',
    en: 'Only --restore takes an argument (the fix id)',
  },
  'optimize.explain': { es: 'Qué significa y cómo resolverlo:', en: 'What it means and how to solve it:' },
  'optimize.consequence': { es: 'Consecuencia', en: 'Consequence' },
  'optimize.solution': { es: 'Solución', en: 'Solution' },
  'optimize.class.safe': { es: '--fix la corrige', en: '--fix corrects it' },
  'optimize.class.review': { es: 'revisar: --fix --only {id}', en: 'review: --fix --only {id}' },
  'optimize.class.manual': { es: 'manual', en: 'manual' },
  'optimize.limit': { es: 'límite', en: 'limit' },
  'optimize.reason.exceeded': { es: 'superado', en: 'exceeded' },
  'optimize.reason.below': { es: 'por debajo', en: 'below' },
  'optimize.reason.unmeasured': { es: 'sin medir', en: 'unmeasured' },
  'optimize.reason.partial': { es: 'datos parciales', en: 'partial data' },
  'optimize.reason.not_evaluated': { es: 'no evaluado', en: 'not evaluated' },
  'optimize.status.measured': { es: 'medida', en: 'measured' },
  'optimize.status.failed': { es: 'fallida', en: 'failed' },
  'optimize.status.unavailable': { es: 'no disponible', en: 'unavailable' },
  'optimize.status.untrusted': { es: 'sin confianza', en: 'untrusted' },
  'optimize.status.invalid': { es: 'no válida', en: 'invalid' },
  'optimize.skipped': { es: '{count} sin aplicar:', en: '{count} not applied:' },
  'optimize.undo': { es: 'Para revertir: foker optimize --restore {id}', en: 'To undo: foker optimize --restore {id}' },
  'optimize.install': {
    es: 'Actualiza el lockfile (Foker no ejecuta gestores de paquetes): {command}',
    en: 'Update the lockfile (Foker runs no package manager): {command}',
  },
  'optimize.validate': { es: 'Valida ahora: {command}', en: 'Validate now: {command}' },
  'optimize.validateManual': {
    es: 'El proyecto no tiene checks configurados: ejecuta sus pruebas y build antes de confirmar el cambio',
    en: 'The project has no configured checks: run its tests and build before committing the change',
  },
  'optimize.conflict': {
    es: 'No se restauró nada de {id}: estos archivos cambiaron después de la corrección:',
    en: 'Nothing of {id} was restored: these files changed after the fix:',
  },
  'optimize.wouldRestore': {
    es: 'Se restaurarían {count} archivos de {id}:',
    en: '{count} files of {id} would be restored:',
  },
  'optimize.restored': { es: '{count} archivos restaurados de {id}:', en: '{count} files restored from {id}:' },
  'optimize.gateRecord': {
    es: 'el registro de errores previos (.foker/performance/gate.json) falta o cambió; una persona puede salir con "foker autofoker cancel O01"',
    en: 'the record of pre-existing errors (.foker/performance/gate.json) is missing or changed; a person can leave with "foker autofoker cancel O01"',
  },
  'optimize.cancelPerson': {
    es: 'O01 solo lo cancela una persona: ejecuta "foker autofoker cancel O01" en tu terminal y confirma',
    en: 'Only a person cancels O01: run "foker autofoker cancel O01" in your terminal and confirm',
  },
  'optimize.noBaseline': {
    es: 'No hay línea base: ejecuta foker optimize --baseline',
    en: 'No baseline: run foker optimize --baseline',
  },
  'optimize.summary': {
    es: 'Rendimiento: {error} errores, {warning} avisos, {info} notas en {files} archivos (análisis estático).',
    en: 'Performance: {error} errors, {warning} warnings, {info} notes in {files} files (static analysis).',
  },
  'optimize.more': { es: '  … y {count} más (--json)', en: '  … and {count} more (--json)' },
  'optimize.truncated': { es: 'Recortado: {what}', en: 'Truncated: {what}' },
  'optimize.pass': { es: 'Umbrales: cumplidos', en: 'Thresholds: passed' },
  'optimize.fail': { es: 'Umbrales: NO cumplidos', en: 'Thresholds: FAILED' },
  'optimize.metric': { es: 'Métrica', en: 'Metric' },
  'optimize.before': { es: 'Antes', en: 'Before' },
  'optimize.after': { es: 'Después', en: 'After' },
  'optimize.changes': {
    es: 'Resueltos: {resolved} · nuevos: {added} · regresiones: {regressions}',
    en: 'Resolved: {resolved} · new: {added} · regressions: {regressions}',
  },
  'optimize.saved': {
    es: 'Línea base guardada en .foker/performance/baseline.json',
    en: 'Baseline saved to .foker/performance/baseline.json',
  },
  'optimize.wouldFix': { es: 'Se aplicarían {count} correcciones:', en: '{count} fixes would be applied:' },
  'optimize.fixed': { es: '{count} correcciones aplicadas:', en: '{count} fixes applied:' },
  'optimize.tasks': { es: 'Tareas añadidas: {ids}', en: 'Tasks added: {ids}' },
  // Task input and backlog.
  'tasks.inputTooLarge': {
    es: '--tasks supera {max} bytes',
    en: '--tasks exceeds {max} bytes',
  },
  'tasks.fileTooLarge': { es: 'El archivo de tareas es demasiado grande', en: 'Task file is too large' },
  'tasks.fileError': { es: 'Archivo de tareas: {detail}', en: 'Task file: {detail}' },
  'tasks.fileNotList': {
    es: 'Archivo de tareas: se esperaba una lista de tareas',
    en: 'Task file: expected a list of tasks',
  },
  'tasks.entryNotObject': { es: 'Tarea {n}: se esperaba un objeto', en: 'Task {n}: expected an object' },
  'tasks.fieldNotStrings': {
    es: 'Tarea {n}: {key} debe ser una lista de textos',
    en: 'Task {n}: {key} must be a list of strings',
  },
  'tasks.titleRequired': { es: 'Tarea {n}: el título es obligatorio', en: 'Task {n}: title is required' },
  'tasks.priorityRange': { es: 'Tarea {n}: prioridad 0-9', en: 'Task {n}: priority 0-9' },
  'tasks.invalidField': { es: '{field} no válido: {value}', en: 'Invalid {field}: {value}' },
  'tasks.tooMany': { es: 'Demasiados {field} (máximo {max})', en: 'Too many {field} (max {max})' },
  'tasks.none': { es: '--tasks: no se encontraron tareas', en: '--tasks: no tasks found' },
  'tasks.tooManyPerCall': {
    es: '--tasks: como máximo {max} tareas por llamada',
    en: '--tasks: at most {max} tasks per call',
  },
  'tasks.backlogFull': {
    es: 'Backlog lleno: como máximo 999 tareas de usuario',
    en: 'Backlog full: at most 999 user tasks',
  },
  'tasks.invalidKind': { es: '{id}: tipo no válido {kind}', en: '{id}: invalid kind {kind}' },
  'tasks.invalidAgent': { es: '{id}: agente no válido {agent}', en: '{id}: invalid agent {agent}' },
  'tasks.priorityMustBe': { es: '{id}: la prioridad debe ser 0-9', en: '{id}: priority must be 0-9' },
  'tasks.noScope': { es: '{id}: sin alcance; pasa --scope', en: '{id}: no scope; pass --scope' },
  'tasks.personTitle': {
    es: 'Persona, {id}: rutas protegidas de «{title}»',
    en: 'Person, {id}: protected paths of "{title}"',
  },
  'tasks.personReason': {
    es: 'Rutas protegidas: solo una persona puede cambiarlas ({paths})',
    en: 'Protected paths: only a person can change them ({paths})',
  },
  'tasks.notPersonStep': {
    es: '{id} no es un paso de una persona: se cierra enviando su tarea',
    en: '{id} is not a step of a person: it closes when its task is submitted',
  },
  'tasks.confirmPerson': {
    es: '{id} lo confirma una persona en su terminal: foker autofoker confirm {id}',
    en: 'A person confirms {id} in their terminal: foker autofoker confirm {id}',
  },
  'tasks.confirmWaits': {
    es: '{id} espera a {deps}: confírmalo cuando ese trabajo esté hecho',
    en: '{id} waits for {deps}: confirm it when that work is done',
  },
  'tasks.confirmState': {
    es: '{id} está en {status}: reanúdalo antes de confirmarlo',
    en: '{id} is {status}: resume it before confirming it',
  },
  'tasks.unknownDependency': {
    es: '{id}: dependencia desconocida "{ref}"',
    en: '{id}: unknown dependency "{ref}"',
  },
  'tasks.selfDependency': { es: '{id} depende de sí misma', en: '{id} depends on itself' },
  'tasks.cycle': { es: 'Ciclo de dependencias: {detail}', en: 'Dependency cycle: {detail}' },
  'tasks.unknownItem': { es: 'Elemento desconocido: {id}', en: 'Unknown item: {id}' },
  'tasks.pauseClaimed': {
    es: '{id} está {status}: envía o cancela su tarea primero',
    en: '{id} is {status}: submit or cancel its task first',
  },
  'tasks.pauseNothing': { es: '{id} está {status}: nada que pausar', en: '{id} is {status}: nothing to pause' },
  'replan.busy': {
    es: 'El plan nuevo cambia o quita trabajo en curso: {ids}. Termínalo, o cancélalo con `foker autofoker cancel {id}`, y repite el plan; lo cancelado espera después a que una persona lo reanude. No se ha escrito nada',
    en: 'The new plan changes or drops work in progress: {ids}. Finish it, or cancel it with `foker autofoker cancel {id}`, and plan again; cancelled work then waits for a person to resume it. Nothing was written',
  },
  'cli.tasks.toConfirm': {
    es: 'Una persona canceló o pausó antes ese trabajo: {ids}. Quedan en pausa hasta que una persona use `foker autofoker unpause <id>`',
    en: 'A person cancelled or paused this work before: {ids}. They stay paused until a person runs `foker autofoker unpause <id>`',
  },
  'tasks.cancelledBefore': {
    es: 'Una persona canceló o pausó antes este mismo trabajo ({id}). Reanúdala si la quieres',
    en: 'A person cancelled or paused this same work before ({id}). Resume it if you want it',
  },
  'replan.cancelledWork': {
    es: 'Se canceló, y el plan nuevo lo cambia o lo vuelve a pedir. Reanúdalo si lo quieres; si no, cancélalo otra vez',
    en: 'It was cancelled, and the new plan changes it or asks for it again. Resume it if you want it; if not, cancel it again',
  },
  'replan.lostDependency': {
    es: 'El plan nuevo ya no tiene {deps}, que esta tarea necesitaba y no se llegó a verificar',
    en: 'The new plan no longer has {deps}, which this task needed and was never verified',
  },
  'tasks.cancelDone': {
    es: '{id} está terminada: el trabajo completado no se cancela',
    en: '{id} is done: completed work is not cancelled',
  },
  'tasks.cancelCompletedTask': {
    es: '{id}: su tarea Foker ya está COMPLETED y el trabajo no se cancela; ejecuta `foker autofoker reconcile` (o --status)',
    en: '{id}: its Foker task is already COMPLETED and finished work is not cancelled; run `foker autofoker reconcile` (or --status)',
  },
  'tasks.cancelApproval': { es: '{id} es una puerta de aprobación', en: '{id} is an approval gate' },

  // Sessions and checkpoints.
  'host.unknown': { es: 'anfitrión desconocido', en: 'unknown host' },
  'session.describe': {
    es: '{host} {session}, latido {heartbeat}',
    en: '{host} {session}, heartbeat {heartbeat}',
  },
  'session.active': {
    es: 'Otra sesión ({who}) es dueña de esta ejecución. Pasa --session con tu propio id si es tuya; si no, espera o reanuda con --takeover cuando se haya detenido.',
    en: 'Another session ({who}) owns this run. Pass --session with your own id if it is yours; otherwise wait, or resume with --takeover once it has stopped.',
  },
  'session.lost': {
    es: 'La sesión {session} ya no es dueña de esta ejecución: {who} la tomó. Deja de escribir; reanuda para continuar.',
    en: 'Session {session} no longer owns this run: {who} took over. Stop writing; resume to continue.',
  },
  'session.notOpen': {
    es: 'La sesión {session} no está abierta en esta ejecución: reanuda con foker autofoker --resume',
    en: 'Session {session} is not open on this run: resume with foker autofoker --resume',
  },
  'session.invalidId': {
    es: 'Id de sesión no válido: {value}. Formato: ses_<ULID> (26 caracteres), el que imprime `foker autofoker --resume`.',
    en: 'Invalid session id: {value}. Format: ses_<ULID> (26 characters), as printed by `foker autofoker --resume`.',
  },
  'session.otherHost': {
    es: 'La sesión {session} pertenece a {owner}, no a {host}: un id de sesión no se comparte entre agentes. Abre la tuya con `foker autofoker --resume --host {host}` (con --takeover si la otra sigue viva).',
    en: 'Session {session} belongs to {owner}, not {host}: a session id is not shared between agents. Open your own with `foker autofoker --resume --host {host}` (with --takeover if the other one is still alive).',
  },
  'decision.emptyText': { es: 'decide: texto vacío', en: 'decide: empty text' },
  'decision.unknown': { es: 'Decisión desconocida: {id}', en: 'Unknown decision: {id}' },
  'checkpoint.noRun': {
    es: 'No hay ejecución de Autofoker para el checkpoint',
    en: 'No Autofoker run to checkpoint',
  },
  'checkpoint.rejected': {
    es: 'Checkpoint rechazado antes de escribir: {problem}',
    en: 'Checkpoint rejected before write: {problem}',
  },

  // Continuity.
  'resume.noRun': {
    es: 'No hay ejecución de Autofoker que reanudar: inicia una con foker autofoker --tasks o --plan',
    en: 'No Autofoker run to resume: start one with foker autofoker --tasks or --plan',
  },
  'resume.notDoneItem': {
    es: '{id} no es un elemento terminado con tarea',
    en: '{id} is not a done item with a task',
  },
  'continuity.corrupt': {
    es: '{count} checkpoint(s) ignorado(s): {reason}',
    en: '{count} checkpoint(s) ignored: {reason}',
  },
  'continuity.noRun': { es: 'No hay ejecución de Autofoker en este proyecto', en: 'No Autofoker run in this project' },
  'continuity.noCheckpoint': {
    es: 'Sin checkpoint válido: se reanuda solo desde state.json y el ledger',
    en: 'No valid checkpoint: resuming from state.json and the ledger only',
  },
  'continuity.otherRepo': {
    es: 'El checkpoint pertenece a otro repositorio',
    en: 'The checkpoint belongs to another repository',
  },
  'continuity.otherRepoDecision': {
    es: 'Este estado se creó en otro proyecto. Elimina .foker/autofoker aquí o reanuda en el repositorio original.',
    en: 'This state was created in another project. Remove .foker/autofoker here or resume in the original repository.',
  },
  'continuity.sameGit': { es: 'Mismo historial git', en: 'Same git history' },
  'continuity.sameProjectId': { es: 'Mismo id de proyecto local', en: 'Same local project id' },
  'continuity.detached': { es: '(desacoplada)', en: '(detached)' },
  'continuity.branchChanged': {
    es: 'La rama cambió de {from} a {to}. Vuelve a la anterior o reanuda con --accept-changes para continuar en esta rama.',
    en: 'Branch changed from {from} to {to}. Switch back, or resume with --accept-changes to continue on this branch.',
  },
  'continuity.notAncestor': {
    es: '{from} no es ancestro de {to} (reset, rebase u otro historial)',
    en: '{from} is not an ancestor of {to} (reset, rebase or other history)',
  },
  'continuity.headDecision': {
    es: 'HEAD ya no contiene el commit del checkpoint. Confirma con --accept-changes que el historial actual es el que debe continuar.',
    en: 'HEAD no longer contains the checkpoint commit. Confirm with --accept-changes that the current history is the one to continue.',
  },
  'continuity.headMoved': {
    es: '{from} → {to} ({count} archivos confirmados)',
    en: '{from} → {to} ({count} files committed)',
  },
  'continuity.sameWorktree': { es: 'Mismo worktree', en: 'Same worktree' },
  'continuity.otherWorktree': {
    es: 'Otro worktree del mismo repositorio',
    en: 'Different worktree of the same repository',
  },
  'continuity.dirtyTruncated': {
    es: 'Más de 500 archivos sin confirmar: los cambios desde el checkpoint no se conocen por completo',
    en: 'More than 500 uncommitted files: changes since the checkpoint are not fully known',
  },
  'continuity.dirtyDecision': {
    es: 'Demasiados archivos sin confirmar para comparar. Haz commit o stash, o reanuda con --accept-changes para volver a verificar el trabajo terminado.',
    en: 'Too many uncommitted files to compare. Commit or stash, or resume with --accept-changes to re-verify done work.',
  },
  'continuity.uncommitted': {
    es: '{total} archivo(s) sin confirmar; desde el checkpoint: {modified} modificados, {added} nuevos, {cleared} revertidos o borrados',
    en: '{total} uncommitted file(s); since checkpoint: {modified} modified, {added} new, {cleared} reverted or deleted',
  },
  'continuity.backlogSame': { es: 'El backlog coincide con el checkpoint', en: 'Backlog matches the checkpoint' },
  'continuity.backlogChanged': {
    es: 'El backlog cambió tras el checkpoint (el ledger es la autoridad)',
    en: 'Backlog changed after the checkpoint (the ledger is authoritative)',
  },
  'continuity.evidenceStale': {
    es: '{count} elemento(s) terminado(s) necesitan reverificación',
    en: '{count} done item(s) need re-verification',
  },
  'continuity.evidenceFresh': {
    es: 'Ninguna evidencia terminada afectada',
    en: 'No completed evidence affected',
  },
  'continuity.sessionActive': {
    es: 'La sesión {session} de {host} parece activa (latido {heartbeat})',
    en: 'Session {session} of {host} looks active (heartbeat {heartbeat})',
  },
  'continuity.sessionDecision': {
    es: 'Otra sesión ({host} {session}) parece activa. Deténla y reanuda con --takeover.',
    en: 'Another session ({host} {session}) looks active. Stop it, then resume with --takeover.',
  },
  'continuity.sessionPrevious': { es: 'Sesión anterior: {host}', en: 'Previous session: {host}' },
  'continuity.sessionNone': { es: 'Sin sesión anterior', en: 'No previous session' },
  'continuity.trust.trusted': {
    es: 'Confianza vigente en los comandos del proyecto',
    en: 'Trust in effect for the project commands',
  },
  'continuity.trust.not_applicable': {
    es: 'No aplica: el proyecto no define comandos de validación que confiar',
    en: 'Not applicable: the project defines no validation commands to trust',
  },
  'continuity.trust.missing': {
    es: 'Sin confianza (no hay registro o se revocó): una persona debe ejecutar `foker trust`',
    en: 'No trust (no record, or it was revoked): a person must run `foker trust`',
  },
  'continuity.trust.revoked': {
    es: 'Confianza revocada: la identidad que la concedió fue revocada; renueva con una autorización firmada',
    en: 'Trust revoked: the identity that granted it was revoked; renew with a signed authorization',
  },
  'continuity.trust.binding_missing': {
    es: 'Confianza anterior a la vinculación con los comandos efectivos: no está vigente; renuévala con `foker trust`',
    en: 'Trust predates the binding to the effective commands: it is not in effect; renew it with `foker trust`',
  },
  'continuity.trust.binding_changed': {
    es: 'Cambió la definición de los comandos autorizados ({sources}): no hay confianza vigente; renuévala con `foker trust`',
    en: 'The definition of the authorized commands changed ({sources}): trust is not in effect; renew it with `foker trust`',
  },
  'continuity.trust.binding_unverifiable': {
    es: 'No se pudo leer una entrada de los comandos autorizados ({sources}): corrige los permisos; no hay confianza vigente',
    en: 'An input of the authorized commands cannot be read ({sources}): fix the permissions; trust is not in effect',
  },
  'continuity.trust.invalid_signature': {
    es: 'La firma de la confianza no es válida: no hay confianza vigente; renueva con una autorización firmada',
    en: 'The trust signature is not valid: trust is not in effect; renew with a signed authorization',
  },
  'continuity.trust.commands_changed': {
    es: 'Cambiaron los comandos o la configuración de validación: no hay confianza vigente; renuévala',
    en: 'The validation commands or configuration changed: trust is not in effect; renew it',
  },
  'continuity.trust.invalid': {
    es: 'No se pudo determinar la confianza (registro o configuración no válidos): se trata como no confiado',
    en: 'Trust could not be determined (invalid record or configuration): treated as not trusted',
  },
  'continuity.noConfig': {
    es: 'Sin foker.config.yaml: política por defecto',
    en: 'No foker.config.yaml: default policy',
  },

  // Scopes and protection.
  'scope.explicit': { es: 'Alcance explícito conservado.', en: 'Explicit scope retained.' },
  'scope.independent': { es: 'Módulo mapeado independiente.', en: 'Independent mapped module.' },
  'scope.notIndependent': {
    es: 'No se pudo establecer la independencia.',
    en: 'Independence could not be established.',
  },
  'protect.noteBackup': {
    es: 'los originales se conservan en backup_dir; bórralo tú cuando lo hayas comprobado',
    en: 'originals kept in backup_dir; delete it yourself once checked',
  },
  'cli.unknownAction': {
    es: 'Acción desconocida: {action} (válidas: {valid})',
    en: 'Unknown action: {action} (valid: {valid})',
  },
  'protect.notRealDir': {
    es: '{path} es un enlace simbólico o no es un directorio; protect no trabaja a través de él',
    en: '{path} is a symbolic link or not a directory; protect does not work through it',
  },
  'protect.skipped': {
    es: 'Sin revisar (demasiado grandes o no regulares): {paths}. Revísalos a mano.',
    en: 'Not scanned (too large or not regular files): {paths}. Check them by hand.',
  },
  'protect.noteNothing': {
    es: 'no se cambió nada; los checkpoints nunca se reescriben',
    en: 'nothing was changed; checkpoints are never rewritten',
  },

  // CLI output (packages/cli/src/commands/autofoker.ts, requirements.ts).
  'cli.none': { es: 'ninguno', en: 'none' },
  'cli.cached': { es: '(en caché) ', en: '(cached) ' },
  'cli.analyze': {
    es: '{cached}Lenguajes: {languages}\nTecnologías: {technologies}\nPruebas: {tests} ({notVerified}) · Workspaces: {workspaces}\nGit: {branch} · {dirty} sin confirmar\n',
    en: '{cached}Languages: {languages}\nTechnologies: {technologies}\nTests: {tests} ({notVerified}) · Workspaces: {workspaces}\nGit: {branch} · {dirty} uncommitted\n',
  },
  'cli.tasks.duplicate': {
    es: 'Duplicada omitida: "{title}" (= {of})',
    en: 'Duplicate skipped: "{title}" (= {of})',
  },
  'cli.analyze.testsNotVerified': {
    es: 'El reconocimiento de pruebas no las ejecuta ni verifica resultados; la verificación ocurre en la validación de Foker (task submit).',
    en: 'Test recognition does not run tests or verify results; verification happens through Foker validation (task submit).',
  },
  'cli.hostInvalid': { es: '--host debe ser {hosts}', en: '--host must be one of {hosts}' },
  'cli.intInvalid': { es: '--{name} debe ser un entero', en: '--{name} must be an integer' },
  'cli.analyze.configured': { es: 'configurado', en: 'configured' },
  'cli.analyze.detected': { es: 'detectado', en: 'detected' },
  'cli.analyze.notVerified': { es: 'sin verificar', en: 'not verified' },
  'cli.tasks.empty': { es: 'Tarea vacía omitida', en: 'Empty task skipped' },
  'cli.tasks.noneAdded': { es: 'sin tareas nuevas', en: 'no new tasks' },
  'cli.tasks.order': { es: 'Orden: {order}', en: 'Order: {order}' },
  'cli.tasks.ambiguous': {
    es: 'Se mantuvo entera, sin dividir por la conjunción: {titles}. Usa --preview para revisarla y editarla.',
    en: 'Kept whole, not split at the conjunction: {titles}. Use --preview to review and edit it.',
  },
  'cli.tasks.previewHeader': {
    es: '# Vista previa: no se escribió nada. Las tareas ambiguas ({count}) se mantienen enteras.\n# Edita esta lista y pásala con --tasks-file.\n',
    en: '# Preview: nothing was written. Ambiguous tasks ({count}) are kept whole.\n# Edit this list and pass it with --tasks-file.\n',
  },
  'cli.tasks.ambiguousComment': {
    es: ' ambiguo: se mantuvo entera; divídela aquí si son tareas distintas',
    en: ' ambiguous: kept whole; split it here if these are separate tasks',
  },
  'cli.tasks.previewExclusive': {
    es: '--preview solo admite --tasks o --tasks-file (y --scope, --objective, --host, --session); sobra: {extra}',
    en: '--preview only accepts --tasks or --tasks-file (and --scope, --objective, --host, --session); remove: {extra}',
  },
  'cli.tasks.previewNone': {
    es: '--preview necesita --tasks o --tasks-file',
    en: '--preview needs --tasks or --tasks-file',
  },
  // Human terminal (session kind `human`: a label, never an identity or a privilege).
  'human.next.continue': {
    es: 'Pasos manuales: edita {id} dentro de su alcance, ejecuta las pruebas del proyecto y entrega con foker task submit {task} y foker autofoker reconcile.',
    en: 'Manual steps: edit {id} within its scope, run the project tests, then submit with foker task submit {task} and foker autofoker reconcile.',
  },
  'human.next.claim': {
    es: 'Pasos manuales: reclama con foker autofoker claim {id}, edita los archivos dentro de su alcance, ejecuta las pruebas del proyecto y entrega con foker task submit.',
    en: 'Manual steps: claim with foker autofoker claim {id}, edit files within its scope, run the project tests, then submit with foker task submit.',
  },
  'human.next.none': {
    es: 'Sin tarea lista: revisa foker autofoker --status.',
    en: 'No ready task: check foker autofoker --status.',
  },
  'human.next.paused': {
    es: 'Sin tarea lista; en pausa (p. ej. tarea cancelada, no se reejecuta sola): {ids}. Para retomar una: foker autofoker unpause <id>.',
    en: 'No ready task; paused (e.g. cancelled task, never re-run automatically): {ids}. To retry one: foker autofoker unpause <id>.',
  },
  'resume.agent': {
    es: 'Reanudar {id} es decisión de una persona: se detectó una sesión de agente ({host}). Ejecútalo desde tu propio terminal.',
    en: 'Resuming {id} is a decision of a person: an agent session was detected ({host}). Run it from your own terminal.',
  },
  'resume.notTerminal': {
    es: 'Reanudar {id} es decisión de una persona y aquí no hay un terminal interactivo. Ejecútalo desde tu propio terminal.',
    en: 'Resuming {id} is a decision of a person and there is no interactive terminal here. Run it from your own terminal.',
  },
  'resume.declined': {
    es: '{id} sigue en pausa: no se confirmó.',
    en: '{id} stays paused: it was not confirmed.',
  },
  'resume.changed': {
    es: '{id} sigue en pausa: la pausa cambió mientras respondías. Revísala y repite la orden.',
    en: '{id} stays paused: the pause changed while you were answering. Review it and run the command again.',
  },
  'resume.signature': {
    es: 'Este proyecto tiene registro de autorización: reanudar {id} exige una firma. Usa «foker auth challenge item.resume --item {id} --identity <id>», fírmalo y «foker autofoker unpause {id} --authorization <desafío> --signature <firma>».',
    en: 'This project has an authorization registry: resuming {id} needs a signature. Use "foker auth challenge item.resume --item {id} --identity <id>", sign it and run "foker autofoker unpause {id} --authorization <challenge> --signature <signature>".',
  },
  'resume.noRegistry': {
    es: 'Sin registro de autorización: una firma no se puede comprobar aquí.',
    en: 'No authorization registry: a signature cannot be checked here.',
  },
  'resume.notPaused': {
    es: '{id} no está en pausa ({status}).',
    en: '{id} is not paused ({status}).',
  },
  'human.next.tail': {
    es: 'Registra decisiones con foker autofoker decide "texto". Para transferir: foker autofoker --resume --host <claude-code|codex> --takeover.',
    en: 'Record decisions with foker autofoker decide "text". To hand off: foker autofoker --resume --host <claude-code|codex> --takeover.',
  },
  'cli.resume.human': {
    es: 'Terminal humana: etiqueta de sesión declarada, no verificada; no concede confianza ni permisos. Usa --session {session} (o FOKER_SESSION) en los comandos siguientes.',
    en: 'Human terminal: declared session label, not verified; it grants no trust or permissions. Pass --session {session} (or FOKER_SESSION) on later commands.',
  },
  'cli.resume.humanPending': { es: 'Tareas pendientes:', en: 'Pending tasks:' },
  'cli.host.agentEnv': {
    es: 'Se detectó un entorno de agente ({vars}) con --host human: la etiqueta se registra como declarada, no verificada, y no concede confianza ni permisos.',
    en: 'An agent environment was detected ({vars}) with --host human: the label is recorded as declared, not verified, and grants no trust or permissions.',
  },
  'cli.host.needsIntegration': {
    es: '--host human no es un destino de integración: {action} requiere {hosts}',
    en: '--host human is not an integration target: {action} requires {hosts}',
  },
  'cli.checkpointFailed': { es: 'Checkpoint no escrito: {error}', en: 'Checkpoint not written: {error}' },
  'cli.resume.ignored': { es: 'Checkpoint ignorado: {file} ({reason})', en: 'Checkpoint ignored: {file} ({reason})' },
  'cli.resume.unprotectedLogs': {
    es: 'Los logs locales contienen texto sin redactar de ejecuciones anteriores: foker autofoker protect',
    en: 'Local logs hold unredacted text from older runs: foker autofoker protect',
  },
  'cli.resume.saved': {
    es: '({tokens} tokens est., {ms} ms; guardado en {path})',
    en: '({tokens} tokens est., {ms} ms; saved to {path})',
  },
  'cli.resume.needsDecision': {
    es: 'La reanudación necesita una decisión ({status}). Checkpoint {checkpoint} conservado.',
    en: 'Resume needs a decision ({status}). Checkpoint {checkpoint} kept.',
  },
  'cli.protect.dry': { es: 'Simulación', en: 'Dry run' },
  'cli.protect.done': { es: 'Protegido', en: 'Protected' },
  'cli.protect.nothing': { es: 'nada que proteger', en: 'nothing to protect' },
  'cli.protect.backup': {
    es: 'Originales conservados en {dir}: bórralo tú cuando lo hayas comprobado.',
    en: 'Originals kept in {dir}: delete it yourself once checked.',
  },
  'cli.protect.checkpoints': {
    es: '{count} checkpoint(s) contienen texto sin redactar; son evidencia y no se reescriben.',
    en: '{count} checkpoint(s) hold unredacted text; they are evidence and are not rewritten.',
  },
  'cli.protect.hint': {
    es: 'Ejecuta foker autofoker protect --apply para reescribirlos.',
    en: 'Run foker autofoker protect --apply to rewrite them.',
  },
  'cli.pause.run': {
    es: 'Ejecución pausada en el checkpoint {id}. Reanuda desde cualquier anfitrión: foker autofoker --resume --host <host>',
    en: 'Run paused at checkpoint {id}. Resume from any host: foker autofoker --resume --host <host>',
  },
  'cli.cancel.done': { es: '{id}: cancelada{task}', en: '{id}: cancelled{task}' },
  'cli.cancel.task': { es: ' (tarea cancelada)', en: ' (task cancelled)' },
  'cli.checkpoint.written': {
    es: 'Checkpoint {id} (#{seq}). Siguiente: {next}',
    en: 'Checkpoint {id} (#{seq}). Next: {next}',
  },
  'cli.checkpoints.none': { es: 'Sin checkpoints', en: 'No checkpoints' },
  'cli.checkpoints.ignored': { es: 'Ignorados: {list}', en: 'Ignored: {list}' },
  'cli.decide.recorded': { es: '{id} registrada', en: '{id} recorded' },
  'cli.verify.ok': { es: 'evidencia verificada de nuevo', en: 'evidence verified again' },
  'cli.verify.mismatch': {
    es: 'la evidencia NO supera la verificación de integridad: investiga',
    en: 'evidence FAILED its integrity check: investigate',
  },
  'cli.verify.independent': {
    es: 'evidencia íntegra y vigente: los cambios posteriores son independientes ({files})',
    en: 'evidence intact and current: later changes are independent ({files})',
  },
  'cli.verify.revalidate': {
    es: 'evidencia histórica íntegra ({integrity}), pero no vigente: valida de nuevo ({reasons})',
    en: 'historical evidence intact ({integrity}) but not current: validate again ({reasons})',
  },
  'cli.continuity': { es: 'Continuidad: {status}', en: 'Continuity: {status}' },
  'req.usage': {
    es: 'Uso: foker requirements init [--lang en|es]',
    en: 'Usage: foker requirements init [--lang en|es]',
  },
  'req.badLang': { es: '--lang debe ser en|es', en: '--lang must be en|es' },
  'req.badFile': { es: '--file debe ser {names}', en: '--file must be {names}' },
  'req.exists': {
    es: '{files} ya existe; usa --force para sobrescribir',
    en: '{files} already exists; use --force to overwrite',
  },
  'req.existsHuman': {
    es: '{files} ya existe: no se escribió nada.',
    en: '{files} already exists: nothing written.',
  },
  'req.would': { es: 'Se escribiría {file}.', en: 'Would write {file}.' },
  'req.written': {
    es: '{file} escrito. Es opcional: foker autofoker --tasks "..." funciona sin él.',
    en: '{file} written. It is optional: foker autofoker --tasks "..." works without it.',
  },
  // Token Budget (issue #26).
  'budget.mode': { es: 'Presupuesto: modo {mode}', en: 'Budget: mode {mode}' },
  'budget.scope': {
    es: '  {scope}: usado {used}, reservado {held}, límite {limit}, restante {remaining}{over}',
    en: '  {scope}: used {used}, held {held}, limit {limit}, remaining {remaining}{over}',
  },
  'budget.noLimit': { es: 'sin límite', en: 'no limit' },
  'budget.over': { es: ' (exceso {n})', en: ' (overrun {n})' },
  'budget.counts': {
    es: 'Reservas abiertas: {open}; pendientes de conciliar: {pending}; solicitudes abiertas: {requests}',
    en: 'Open reservations: {open}; pending reconciliation: {pending}; open requests: {requests}',
  },
  'budget.integrity': {
    es: 'Registro: {bad} líneas dañadas; cola truncada: {torn}',
    en: 'Log: {bad} damaged lines; torn tail: {torn}',
  },
  'budget.enforcement': {
    es: 'Aplicación (ADVISORY): Foker solo aplica el presupuesto a las operaciones que gestiona; las llamadas a modelos iniciadas por el anfitrión se observan solo si se reportan (budget record).',
    en: 'Enforcement (ADVISORY): Foker enforces the budget only on operations it manages; model calls started by the host are observed only if reported (budget record).',
  },
  'budget.denied': {
    es: 'Ampliar un límite o relajar el modo requiere una persona en un terminal interactivo: no se cambió nada.',
    en: 'Raising a limit or relaxing the mode needs a person in an interactive terminal: nothing was changed.',
  },
  'budget.confirmRaise': {
    es: '¿Confirmas ampliar o relajar el presupuesto ({changes})? [s/N] ',
    en: 'Do you confirm raising or relaxing the budget ({changes})? [y/N] ',
  },
  'budget.confirmRelease': {
    es: '¿Confirmas liberar la reserva {id} con consumo incierto? [s/N] ',
    en: 'Do you confirm releasing reservation {id} with uncertain usage? [y/N] ',
  },
  'budget.confirmDecide': {
    es: '¿Confirmas {verb} la solicitud {id} ({scope}, +{increase})? [s/N] ',
    en: 'Do you confirm {verb} request {id} ({scope}, +{increase})? [y/N] ',
  },
  'budget.verbApprove': { es: 'aprobar', en: 'approving' },
  'budget.verbReject': { es: 'rechazar', en: 'rejecting' },
  'budget.declined': { es: 'No confirmado: no se cambió nada.', en: 'Not confirmed: nothing was changed.' },
  'budget.setDone': { es: 'Presupuesto actualizado: {changes}', en: 'Budget updated: {changes}' },
  'budget.setNothing': {
    es: 'Nada que cambiar: indica --project, --session, --task, --agent, --mode, --allocation...',
    en: 'Nothing to change: pass --project, --session, --task, --agent, --mode, --allocation...',
  },
  'budget.reportTokens': {
    es: 'Tokens: entrada {input}, salida {output}, caché lectura {cacheRead}, caché escritura {cacheWrite}, razonamiento {reasoning}; eventos {events} ({unknown} con datos desconocidos)',
    en: 'Tokens: input {input}, output {output}, cache read {cacheRead}, cache write {cacheWrite}, reasoning {reasoning}; events {events} ({unknown} with unknown data)',
  },
  'budget.reportCost': {
    es: 'Coste {currency}: informado por el proveedor {reported}, estimado {estimated} (catálogo), total {total}',
    en: 'Cost {currency}: provider-reported {reported}, estimated {estimated} (catalog), total {total}',
  },
  'budget.reportCostUnknown': {
    es: 'Eventos sin coste conocido: {n} (no se inventa el coste de suscripciones)',
    en: 'Events with unknown cost: {n} (subscription cost is never invented)',
  },
  'budget.reportUsageReported': {
    es: 'Consumo informado por el proveedor: {tokens} tokens en {events} eventos completos',
    en: 'Usage reported by the provider: {tokens} tokens in {events} complete events',
  },
  'budget.reportUsageEstimated': {
    es: 'Consumo estimado (no es una medición): {tokens} tokens en {events} eventos; reservado y pendiente: {reserved} tokens',
    en: 'Usage estimated (not a measurement): {tokens} tokens in {events} events; reserved and pending: {reserved} tokens',
  },
  'budget.reportUsageUnknown': {
    es: 'Consumo desconocido: {events} eventos con datos incompletos (no se suman como cero; {partial} tokens conocidos parciales)',
    en: 'Usage unknown: {events} events with incomplete data (never added as zero; {partial} partial known tokens)',
  },
  'budget.reportCostConfirmed': {
    es: 'Coste confirmado {currency} (informado por el proveedor): {amount}',
    en: 'Cost confirmed {currency} (provider-reported): {amount}',
  },
  'budget.reportCostEstimated': {
    es: 'Coste estimado {currency} (ESTIMADO con precios de catálogo, no es facturación): {amount}',
    en: 'Cost estimated {currency} (ESTIMATED from catalog prices, not billing): {amount}',
  },
  'budget.reportSavingsSimulated': {
    es: 'Ahorro simulado (de {source}, no medido): {tokens} tokens',
    en: 'Simulated savings (from {source}, not measured): {tokens} tokens',
  },
  'budget.reportSavingsMeasured': {
    es: 'Ahorro medido: {tokens} tokens',
    en: 'Measured savings: {tokens} tokens',
  },
  'budget.reportSavingsNone': {
    es: 'Ahorro {kind}: sin datos ({reason})',
    en: '{kind} savings: no data ({reason})',
  },
  'budget.reportSavingsKindSimulated': { es: 'simulado', en: 'Simulated' },
  'budget.reportSavingsKindMeasured': { es: 'medido', en: 'Measured' },
  'budget.reportNoSimulation': {
    es: 'no se aportó ninguna fuente de benchmark o simulación',
    en: 'no benchmark or simulation source was provided',
  },
  'budget.reportNoMeasuredSavings': {
    es: 'no hay una medición conciliada de tokens ahorrados',
    en: 'no reconciled measurement of saved tokens is recorded',
  },
  'budget.reportBy': { es: 'Por {dimension}:', en: 'By {dimension}:' },
  'budget.reportRow': {
    es: '  {key}: {tokens} tokens, {events} eventos',
    en: '  {key}: {tokens} tokens, {events} events',
  },
  'budget.reportWaste': {
    es: 'Desperdicio: {confirmed} hallazgos confirmados ({confirmedTokens} tokens), {suspected} sospechados ({suspectedTokens} tokens)',
    en: 'Waste: {confirmed} confirmed findings ({confirmedTokens} tokens), {suspected} suspected ({suspectedTokens} tokens)',
  },
  'budget.reportReservations': {
    es: 'Reservas: {reconciled} conciliadas, {pending} pendientes, {active} activas, {released} liberadas, {overrun} con exceso',
    en: 'Reservations: {reconciled} reconciled, {pending} pending, {active} active, {released} released, {overrun} overrun',
  },
  'budget.reportEstimation': {
    es: 'Error de estimación ({samples} muestras): medio absoluto {abs} tokens, medio relativo {rel}',
    en: 'Estimation error ({samples} samples): mean absolute {abs} tokens, mean relative {rel}',
  },
  'budget.reportNoEstimation': {
    es: 'Error de estimación: sin reservas conciliadas con estimación',
    en: 'Estimation error: no reconciled reservations with an estimate',
  },
  'budget.reportProjection': {
    es: 'Proyección (no es una garantía): al ritmo medio de {mean} tokens por tarea caben unas {tasks} tareas más',
    en: 'Projection (not a guarantee): at a mean of {mean} tokens per task, about {tasks} more tasks fit',
  },
  'budget.reportNoProjection': {
    es: 'Proyección: sin datos suficientes o sin límite de proyecto',
    en: 'Projection: not enough data or no project limit',
  },
  'budget.estimateHead': {
    es: 'Estimación (no es una medición) para tarea {kind}: optimista {optimistic}, esperada {expected}, conservadora {conservative} tokens',
    en: 'Estimate (not a measurement) for a {kind} task: optimistic {optimistic}, expected {expected}, conservative {conservative} tokens',
  },
  'budget.estimateBasis': {
    es: 'Base: {basis} ({samples} muestras). {note}',
    en: 'Basis: {basis} ({samples} samples). {note}',
  },
  'budget.historyLimits': { es: 'Cambios de límite recientes:', en: 'Recent limit changes:' },
  'budget.historyEvents': { es: 'Uso reciente (solo metadatos):', en: 'Recent usage (metadata only):' },
  'budget.historyNone': { es: '  ninguno', en: '  none' },
  'budget.explainHead': { es: 'Cadena de ámbitos de {scope}:', en: 'Scope chain of {scope}:' },
  'budget.explainRow': {
    es: '  {scope}: límite {limit} (origen: {source}){binding}',
    en: '  {scope}: limit {limit} (source: {source}){binding}',
  },
  'budget.explainBinds': { es: ' <- limita', en: ' <- binds' },
  'budget.exportExists': {
    es: '{file} ya existe; usa --force para sobrescribir',
    en: '{file} already exists; use --force to overwrite',
  },
  'budget.exportDone': { es: 'Exportado a {file}', en: 'Exported to {file}' },
  'budget.importDone': {
    es: 'Importado: {added} añadidos, {skipped} omitidos, límites reducidos: {narrowed}',
    en: 'Imported: {added} added, {skipped} skipped, limits narrowed: {narrowed}',
  },
  'budget.recorded': {
    es: 'Uso registrado: evento {id} ({tokens} tokens contados)',
    en: 'Usage recorded: event {id} ({tokens} counted tokens)',
  },
  'budget.duplicate': {
    es: 'Evento {id} ya registrado: sin cambios',
    en: 'Event {id} already recorded: no change',
  },
  'budget.reserved': {
    es: 'Reserva {id}: {tokens} tokens concedidos',
    en: 'Reservation {id}: {tokens} tokens granted',
  },
  'budget.reserveExisting': { es: 'Reserva {id} ya existía', en: 'Reservation {id} already existed' },
  'budget.reserveDenied': {
    es: 'Reserva {id} no concedida: {reasons}',
    en: 'Reservation {id} not granted: {reasons}',
  },
  'budget.reserveWarn': { es: 'Avisos: {reasons}', en: 'Warnings: {reasons}' },
  'budget.settled': { es: 'Reserva {id}: {status}', en: 'Reservation {id}: {status}' },
  'budget.released': { es: 'Reserva {id} liberada', en: 'Reservation {id} released' },
  'budget.recovered': {
    es: 'Recuperación: cola reparada {repaired}; caducadas {expired}; conciliadas {reconciled}',
    en: 'Recovery: tail repaired {repaired}; expired {expired}; reconciled {reconciled}',
  },
  'budget.compacted': {
    es: 'Compactación: {folded} eventos plegados, {kept} conservados',
    en: 'Compaction: {folded} events folded, {kept} kept',
  },
  'budget.requestCreated': {
    es: 'Solicitud {id} creada para {scope} (+{increase}). No cambia ningún límite hasta que una persona la apruebe (foker budget approve {id}).',
    en: 'Request {id} created for {scope} (+{increase}). It changes no limit until a person approves it (foker budget approve {id}).',
  },
  'budget.requestFigures': {
    es: '  original {original}; confirmado {confirmed}; pendiente estimado {pending}; restante {remaining}',
    en: '  original {original}; confirmed {confirmed}; estimated pending {pending}; remaining {remaining}',
  },
  'budget.alternatives': { es: 'Alternativas antes de ampliar:', en: 'Alternatives before raising:' },
  'budget.altRelease': {
    es: 'Una persona puede liberar reservas pendientes de conciliar: {ids}',
    en: 'A person can release reservations pending reconciliation: {ids}',
  },
  'budget.altPhases': {
    es: 'Redistribuir entre fases con la asignación activa (contingencia primero; testing y review protegidas)',
    en: 'Redistribute across phases with the active allocation (contingency first; testing and review protected)',
  },
  'budget.altModels': {
    es: 'Modelos autorizados del mismo nivel y más baratos: {models}',
    en: 'Authorized same-tier models that cost less: {models}',
  },
  'budget.decided': { es: 'Solicitud {id}: {status}', en: 'Request {id}: {status}' },
  'budget.approvalNote': {
    es: 'La aprobación solo eleva el presupuesto; no autoriza cambios de código, comandos ni permisos.',
    en: 'Approval only raises the budget; it does not authorize code changes, commands or permissions.',
  },
  // Adaptive Token Budget plan (issue #26).
  'adaptive.level': {
    es: 'Token Budget {level}: {scope} al {pct}% de su límite.',
    en: 'Token Budget {level}: {scope} at {pct}% of its limit.',
  },
  'adaptive.shrink': {
    es: 'Reserva {from} -> {to} tokens (x{multiplier}).',
    en: 'Reservation {from} -> {to} tokens (x{multiplier}).',
  },
  'adaptive.deferNonEssential': {
    es: 'Token Budget (adaptive): en este nivel solo se reclama trabajo esencial o de validación; {kind} se aplaza, no falla.',
    en: 'Token Budget (adaptive): only essential or validation work is claimed at this level; {kind} is deferred, not failed.',
  },
  'adaptive.deferInfeasible': {
    es: 'Token Budget (adaptive): {kind} se aplaza, no falla: no es viable (necesita {needed} tokens, disponibles {available}).',
    en: 'Token Budget (adaptive): {kind} is deferred, not failed: not feasible (needs {needed} tokens, available {available}).',
  },
  'adaptive.deferPaused': {
    es: 'Token Budget (adaptive): en pausa, {requested} tokens no caben en los {remaining} restantes; checkpoint solicitado.',
    en: 'Token Budget (adaptive): paused, {requested} tokens do not fit in the {remaining} remaining; checkpoint requested.',
  },
  'adaptive.note.advisory': {
    es: 'Modo advisory: el plan es solo una vista previa; nada se aplica.',
    en: 'Advisory mode: the plan is a preview only; nothing is applied.',
  },
  'adaptive.note.checkpoint': {
    es: 'Lo escribe el comando de Autofoker tras la reclamación; sin esa escritura queda PLANNED.',
    en: 'Written by the Autofoker command after the claim; stays PLANNED until that write happens.',
  },
  'adaptive.note.preferCheaper': {
    es: 'La reclamación cambia solo a un modelo autorizado más barato del mismo proveedor que cumpla el nivel; nunca sobre tu preferencia.',
    en: 'The claim switches only to a cheaper authorised model of the same provider at the required tier; never over your preference.',
  },
  'adaptive.note.preferKept': {
    es: 'Sin cambio de modelo: lo impide tu preferencia, un escalado o reintentos, el anfitrión, un límite del modelo o no hay uno estrictamente más barato.',
    en: 'No model change: ruled out by your preference, an escalation or retries, the host, a model limit, or nothing is strictly cheaper.',
  },
  'adaptive.note.avoidDelegations': {
    es: 'Solo consejo: Foker no lanza agentes ni observa quién ejecuta un brief; no puede evitar una delegación.',
    en: 'Advice only: Foker launches no agent and cannot observe who runs a brief, so it cannot prevent a delegation.',
  },
  'adaptive.note.redistribute': {
    es: 'Solo consejo: las fases no protegidas no tienen sublímite propio y ya se prestan cuota; testing y review no se tocan.',
    en: 'Advice only: unprotected phases have no sub-limit of their own and already share the headroom; testing and review are never touched.',
  },
  'adaptive.note.reclaim': {
    es: 'Foker no libera reservas por su cuenta: usa reconcile, recover o release; las dudosas siguen retenidas.',
    en: 'Foker does not settle reservations on its own: use reconcile, recover or release; uncertain ones stay held.',
  },
  'adaptive.note.reconcileHolds': {
    es: '{tokens} tokens retenidos de tareas terminadas: ejecuta `foker autofoker reconcile`.',
    en: '{tokens} tokens held by finished tasks: run `foker autofoker reconcile`.',
  },
  'adaptive.note.releaseHolds': {
    es: '{tokens} tokens retenidos con consumo incierto: cuando confirmes que el agente paró, ejecuta `{command}`.',
    en: '{tokens} tokens held with uncertain usage: once you confirm the agent stopped, run `{command}`.',
  },
  'adaptive.note.handoff': {
    es: 'El contenido del handoff es indispensable: nunca se recorta.',
    en: 'Handoff content is indispensable: it is never trimmed.',
  },
  'adaptive.note.dropRefs': {
    es: 'La reutilización por referencia de --session es incondicional; no existe una pasada más agresiva.',
    en: 'Session reference reuse (--session) is unconditional; there is no more aggressive pass.',
  },
  'adaptive.note.dropRefsSession': {
    es: 'Con --session, los archivos sin cambios ya entregados se sustituyen por una referencia; solo se aplica si quitó algo.',
    en: 'With --session, unchanged files already delivered are replaced by a reference; it applies only if it removed something.',
  },
  'adaptive.note.explicitBudget': {
    es: '--budget explícito: gana sobre el plan adaptativo.',
    en: 'Explicit --budget: it wins over the adaptive plan.',
  },
  'adaptive.note.modeFull': {
    es: '--mode full: gana sobre el plan adaptativo.',
    en: '--mode full: it wins over the adaptive plan.',
  },
  'adaptive.note.anchors': {
    es: 'Hay anclas o alcance de tarea: el motor podría degradarlas con un presupuesto menor, así que no se reduce.',
    en: 'Anchors or a task scope are present: the engine could degrade them under a smaller budget, so it is not reduced.',
  },
  'adaptive.note.noChange': {
    es: 'El límite calculado no reduce el presupuesto efectivo; sin cambio.',
    en: 'The computed limit does not lower the effective budget; no change.',
  },
  'adaptive.footer.context': {
    es: '[adaptive: presupuesto de contexto {before} -> {after} tokens]',
    en: '[adaptive: context budget {before} -> {after} tokens]',
  },
  'budget.reportAdaptive': {
    es: 'Adaptive: {applied} efectos APPLIED. Límites aplicados: {limits}. Reservas reducidas: {holds}. Medido: {measured}. Solo lo medido cuenta como ahorro; límites y reservas no.',
    en: 'Adaptive: {applied} APPLIED effects. Limits applied: {limits}. Holds reduced: {holds}. Measured: {measured}. Only measured evidence counts as a saving; limits and holds do not.',
  },
  'adaptive.note.commandFailed': {
    es: 'El comando no pasó: el resumen de un fallo no se recorta.',
    en: 'The command did not pass: a failure summary is never capped.',
  },
  'adaptive.note.logTruncated': {
    es: 'El log perdió bytes: el resumen no se recorta para no ocultar lo no recuperable.',
    en: 'The log dropped bytes: the summary is not capped so nothing unrecoverable is hidden.',
  },
  'adaptive.note.noMeasuredGain': {
    es: 'El resumen con tope no es menor que el completo; no se cuenta como aplicado.',
    en: 'The capped summary is not smaller than the full one; not counted as applied.',
  },
  // Autonomy: what runs without a person, what needs one and why (issues #24/#26).
  'autonomy.title': { es: 'Autonomía · fase {phase} · modo {mode}', en: 'Autonomy · phase {phase} · mode {mode}' },
  'autonomy.state.done': { es: 'Todo el trabajo está terminado.', en: 'All work is finished.' },
  'autonomy.state.working': {
    es: 'Foker avanza sin ti: {independent} tarea(s) independiente(s) lista(s) o en curso.',
    en: 'Foker keeps going without you: {independent} independent task(s) ready or running.',
  },
  'autonomy.state.continuing_with_pending': {
    es: 'Hay {pending} decisión(es) tuya(s) pendiente(s), pero {independent} tarea(s) independiente(s) continúan.',
    en: '{pending} decision(s) are waiting for you, but {independent} independent task(s) keep going.',
  },
  'autonomy.state.waiting_for_person': {
    es: 'El trabajo se detiene hasta que decidas {pending} cosa(s): no queda nada independiente.',
    en: 'Work stops until you decide {pending} thing(s): nothing independent is left.',
  },
  'autonomy.state.idle': {
    es: 'Nada listo ni pendiente de ti: revisa foker autofoker --status.',
    en: 'Nothing ready and nothing waiting for you: check foker autofoker --status.',
  },
  'autonomy.more': {
    es: '  … y {n} más (foker autonomy status --json)',
    en: '  … and {n} more (foker autonomy status --json)',
  },
  'autonomy.running': { es: 'En curso: {ids}', en: 'Running: {ids}' },
  'autonomy.ready': { es: 'Listas para empezar: {ids}', en: 'Ready to start: {ids}' },
  'autonomy.elsewhereDirty': {
    es: '{id}: lista, pero hay {n} cambio(s) sin commitear fuera de su alcance; commitea el trabajo terminado antes de reclamarla',
    en: '{id}: ready, but {n} uncommitted change(s) lie outside its scope; commit finished work before claiming it',
  },
  'autonomy.elsewhere': {
    es: '{id}: lista, pero aquí espera a {owners} (cambios sin commitear y sin validar); sigue en otro worktree o cuando se resuelva {owners}',
    en: '{id}: ready, but here it waits on {owners} (uncommitted, unvalidated changes); it goes on in another worktree or once {owners} is resolved',
  },
  'autonomy.auto': { es: 'Foker lo resuelve solo: {ids}', en: 'Foker resolves it on its own: {ids}' },
  'autonomy.waitingHead': { es: 'En espera por dependencias ({n}):', en: 'Waiting on dependencies ({n}):' },
  'autonomy.waitReason.depends_on_blocked': { es: 'depende de bloqueada {ids}', en: 'depends on blocked {ids}' },
  'autonomy.waitReason.depends_on_paused': { es: 'depende de pausada {ids}', en: 'depends on paused {ids}' },
  'autonomy.waitReason.depends_on_missing': {
    es: 'depende de {ids}, que ya no existe: repite `foker autofoker --plan`',
    en: 'depends on {ids}, which no longer exists: run `foker autofoker --plan` again',
  },
  'autonomy.waitReason.depends_on_cancelled': {
    es: 'depende de cancelada {ids}: quítala de los requisitos y repite `foker autofoker --plan`',
    en: 'depends on cancelled {ids}: take it out of the requirements and run `foker autofoker --plan` again',
  },
  'autonomy.waitReason.depends_on_failed': { es: 'depende de fallida {ids}', en: 'depends on failed {ids}' },
  'autonomy.pendingHead': {
    es: 'Decisiones tuyas ({n}), una por comando:',
    en: 'Decisions for you ({n}), one per command:',
  },
  'autonomy.noPending': { es: 'Sin decisiones humanas pendientes.', en: 'No human decisions pending.' },
  'autonomy.noCommand': {
    es: '(sin comando: espera o ajusta la configuración)',
    en: '(no command: wait or adjust the configuration)',
  },
  'autonomy.affects': { es: 'Afecta a: {ids}', en: 'Affects: {ids}' },
  'autonomy.planned': {
    es: 'También preautoriza trabajo planificado, una entrada por elemento y solo para su tarea: {ids}',
    en: 'Also preauthorizes planned work, one entry per item and only for its own task: {ids}',
  },
  'claim.dirty': {
    es: '{id}: hay {count} cambios sin commitear fuera de su alcance ({files}). Foker valida contra el alcance todo lo que difiere del commit inicial de la tarea: commitea el plan y el trabajo terminado antes de reclamar.',
    en: "{id}: {count} uncommitted change(s) outside its scope ({files}). Foker validates everything that differs from the task's initial commit against its scope: commit the plan and finished work before claiming.",
  },
  'claim.dirtyBlocked': {
    es: '{id}: hay {count} cambios sin commitear de {owners}, bloqueado y sin validar ({files}). No los commitees para continuar: este elemento sigue cuando una persona resuelva {owners}, o en otro worktree.',
    en: '{id}: {count} uncommitted change(s) belong to {owners}, blocked and not validated ({files}). Do not commit them to continue: this item proceeds once a person resolves {owners}, or in another worktree.',
  },
  'deps.approval': {
    es: 'Cambiar dependencias o lockfiles ({files}) exige la aprobación de una persona o una preautorización vigente: el submit quedará esperando aprobación. El resto de package.json, como `scripts`, no la necesita: corrige ahí las órdenes que tu cambio deje rotas.',
    en: "Changing dependencies or lockfiles ({files}) needs a person's approval or a valid preauthorization: the submit will wait for approval. The rest of package.json, such as `scripts`, does not: correct there the commands that your change leaves broken.",
  },
  'deps.lockfileOutside': {
    es: 'Lockfiles fuera del alcance ({files}): si cambias el manifiesto no podrás actualizarlos y el gate FKR-DEP-001 fallará. Pide ampliar el alcance antes de editar.',
    en: 'Lockfiles outside the scope ({files}): a manifest change could not update them and the FKR-DEP-001 gate would fail. Ask for a wider scope before editing.',
  },
  'deps.existingInScope': {
    es: 'Ya bloquea hoy: {rule} en {file} (dentro del alcance: corrígelo en esta tarea).',
    en: 'Already blocking today: {rule} in {file} (in scope: fix it in this task).',
  },
  'deps.existingOutside': {
    es: 'Ya bloquea hoy: {rule} en {file}, fuera del alcance: la tarea no podrá completarse sin que una persona lo resuelva o amplíe el alcance.',
    en: 'Already blocking today: {rule} in {file}, outside the scope: the task cannot complete until a person fixes it or widens the scope.',
  },
  'status.summary': {
    es: 'Modo {mode} · fase {phase} · {progress} hechas',
    en: 'Mode {mode} · phase {phase} · {progress} done',
  },
  'status.ready': { es: 'listo {id} [{agent} · {tier}] {title}', en: 'ready {id} [{agent} · {tier}] {title}' },
  'reconcile.requeued': {
    es: '{id}: vuelve a la cola tras la ampliación humana del presupuesto',
    en: '{id}: back in the queue after the person raised the budget',
  },
  'reconcile.requeueHeld': {
    es: '{id}: sigue bloqueado por presupuesto ({reason})',
    en: '{id}: still blocked by the budget ({reason})',
  },
  'autonomy.ifWait': {
    es: 'Si esperas: siguen {continue} tarea(s) independiente(s); {blocked} quedan bloqueadas y {waiting} esperan a otra.',
    en: 'If you wait: {continue} independent task(s) go on; {blocked} stay blocked and {waiting} wait on another.',
  },
  'autonomy.paused.person_request': {
    es: 'Pausadas por ti (nunca se reanudan solas): {ids}',
    en: 'Paused by you (never resumed automatically): {ids}',
  },
  'autonomy.paused.agent_cancel': {
    es: 'Detenidas por un agente ({actors}), no por ti; no se reanudan solas, decides tú: {ids}',
    en: 'Stopped by an agent ({actors}), not by you; never resumed automatically, you decide: {ids}',
  },
  'autonomy.paused.unconfirmed_request': {
    es: 'Detenidas sin confirmar quién (script, CI o registro antiguo: {actors}); no se reanudan solas: {ids}',
    en: 'Stopped by an unconfirmed actor (script, CI or older record: {actors}); never resumed automatically: {ids}',
  },
  'autonomy.paused.interrupted': {
    es: 'Interrumpidas: Foker terminó su tarea sin entrega; no se reanudan solas: {ids}',
    en: 'Interrupted: Foker ended their task without a delivery; never resumed automatically: {ids}',
  },
  'autonomy.paused.security_policy': {
    es: 'Detenidas por una política de seguridad; no se reanudan solas: {ids}',
    en: 'Stopped by a security policy; never resumed automatically: {ids}',
  },
  'autonomy.paused.budget': {
    es: 'Detenidas por el presupuesto; no se reanudan solas: {ids}',
    en: 'Stopped by the budget; never resumed automatically: {ids}',
  },
  'autonomy.advisoryCost': {
    es: 'Coste orientativo de recuperaciones que haría un agente externo: ~{tokens} tokens (no medido por Foker).',
    en: 'Advisory cost of recoveries an external agent would do: ~{tokens} tokens (not measured by Foker).',
  },
  'autonomy.cat.trust': { es: 'confianza', en: 'trust' },
  'autonomy.cat.approval': { es: 'aprobación', en: 'approval' },
  'autonomy.cat.unblock': { es: 'desbloqueo', en: 'unblock' },
  'autonomy.cat.budget': { es: 'presupuesto', en: 'budget' },
  'autonomy.cat.router': { es: 'modelo', en: 'model' },
  'autonomy.cat.commit': { es: 'commit', en: 'commit' },
  'autonomy.why.trust': {
    es: 'Los comandos de validación cambiaron o nunca se aprobaron: solo una persona puede confiar en ellos.',
    en: 'Validation commands changed or were never approved: only a person can trust them.',
  },
  'autonomy.why.approval': {
    es: 'Cambios en rutas o dependencias protegidas que ninguna preautorización cubre.',
    en: 'Changes to protected paths or dependencies that no pre-authorization covers.',
  },
  'autonomy.why.unblock': {
    es: 'La tarea está BLOCKED y su causa exige una decisión humana.',
    en: 'The task is BLOCKED and its cause needs a human decision.',
  },
  'autonomy.why.budget': {
    es: 'El presupuesto de tokens exige que una persona suba el límite o decida.',
    en: 'The token budget needs a person to raise the limit or decide.',
  },
  'autonomy.why.commit': {
    es: 'Trabajo terminado con archivos secretos sin commitear: los agentes no pueden tocarlos. Revisa que no contengan credenciales y haz tú el commit.',
    en: 'Finished work with uncommitted secret files: agents may not touch them. Check they hold no credentials, then commit them yourself.',
  },
  'autonomy.why.router': {
    es: 'Ningún modelo permitido está disponible: espera al enfriamiento o ajusta models.yaml.',
    en: 'No allowed model is available: wait for the cooldown or adjust models.yaml.',
  },
  'autonomy.who.human': { es: 'una persona', en: 'a person' },
  'autonomy.who.grant': { es: 'una preautorización vigente', en: 'a valid pre-authorization' },
  'autonomy.who.agent': { es: 'el agente', en: 'the agent' },
  'autonomy.who.foker': { es: 'Foker (local, 0 tokens de modelo)', en: 'Foker (local, 0 model tokens)' },
  'autonomy.yes': { es: 'sí', en: 'yes' },
  'autonomy.no': { es: 'no', en: 'no' },
  'autonomy.explain.head': { es: '{id} · {title} · estado {status}', en: '{id} · {title} · status {status}' },
  'autonomy.explain.cause': {
    es: 'Causa: {cause}. Quién puede resolverlo: {who}.',
    en: 'Cause: {cause}. Who can resolve it: {who}.',
  },
  'autonomy.explain.risk': {
    es: 'Riesgo: {risk}; reversible: {reversible}.',
    en: 'Risk: {risk}; reversible: {reversible}.',
  },
  'autonomy.explain.evidence': { es: 'Evidencia: {refs}', en: 'Evidence: {refs}' },
  'autonomy.explain.alternatives': { es: 'Alternativas seguras: {list}', en: 'Safe alternatives: {list}' },
  'autonomy.explain.costManaged': {
    es: 'Coste: 0 tokens de modelo (lo gestiona Foker).',
    en: 'Cost: 0 model tokens (managed by Foker).',
  },
  'autonomy.explain.costAdvisory': {
    es: 'Coste orientativo: ~{tokens} tokens si lo hace un agente externo (recomendación, no medido).',
    en: 'Advisory cost: ~{tokens} tokens if an external agent does it (recommendation, not measured).',
  },
  'autonomy.first': { es: 'Antes: {step}', en: 'First: {step}' },
  'autonomy.explain.next': { es: 'Siguiente paso exacto: {command}', en: 'Exact next step: {command}' },
  'autonomy.explain.then': { es: 'Después, y solo entonces: {command}', en: 'Then, and only then: {command}' },
  'autonomy.explain.reconcile': {
    es: 'El backlog aún no lo refleja: ejecuta foker autofoker reconcile.',
    en: 'The backlog does not show it yet: run foker autofoker reconcile.',
  },
  'autonomy.explain.holdsBack': { es: 'Mantiene en espera a: {ids}', en: 'Holds back: {ids}' },
  'autonomy.explain.notStopped': {
    es: 'No está detenida: no necesita ninguna intervención.',
    en: 'It is not stopped: no intervention needed.',
  },
  'autonomy.retry.same_fingerprint': {
    es: 'Reintentar sin información nueva se desaconseja: el fallo es idéntico al del intento anterior.',
    en: 'A retry without new information is advised against: the failure is identical to the previous attempt.',
  },
  'autonomy.retry.qa_reserve': {
    es: 'Reintentar se aplaza: gastaría tokens reservados para pruebas y revisión.',
    en: 'A retry is deferred: it would spend tokens reserved for testing and review.',
  },
  'autonomy.retry.history_unreadable': {
    es: 'Reintentar se aplaza: el historial de actividad no se puede leer y no se sabe si ya se intentó.',
    en: 'A retry is deferred: the activity history cannot be read, so whether it was already tried is unknown.',
  },
  'autonomy.retry.budget_unreadable': {
    es: 'Reintentar se aplaza: el presupuesto de tokens existe pero no se puede leer; revísalo con foker budget status.',
    en: 'A retry is deferred: the token budget exists but cannot be read; check it with foker budget status.',
  },
} as const satisfies Record<string, Template>;

export type MessageKey = keyof typeof MESSAGES;

let current: MessageLanguage = 'es';

export function setMessageLanguage(language: MessageLanguage): void {
  current = language === 'en' ? 'en' : 'es';
}

export function getMessageLanguage(): MessageLanguage {
  return current;
}

/** Renders a message in the current language. `{name}` placeholders take `params`; unknown ones stay visible. */
export function msg(key: MessageKey, params: Record<string, string | number> = {}): string {
  const entry = (MESSAGES as Record<string, Template | undefined>)[key];
  if (!entry) return String(key);
  return entry[current].replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  );
}
