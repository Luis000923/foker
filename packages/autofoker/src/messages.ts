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
  'tasks.cancelDone': {
    es: '{id} está terminada: el trabajo completado no se cancela',
    en: '{id} is done: completed work is not cancelled',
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
  'session.invalidId': { es: 'Id de sesión no válido: {value}', en: 'Invalid session id: {value}' },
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
  'continuity.trusted': { es: 'Comandos del proyecto de confianza', en: 'Project commands trusted' },
  'continuity.untrusted': {
    es: 'Comandos sin confianza: la validación pedirá `foker trust`',
    en: 'Commands not trusted: validation will ask for `foker trust`',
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
    es: '{cached}Lenguajes: {languages}\nTecnologías: {technologies}\nPruebas: {tests} · Workspaces: {workspaces}\nGit: {branch} · {dirty} sin confirmar\n',
    en: '{cached}Languages: {languages}\nTechnologies: {technologies}\nTests: {tests} · Workspaces: {workspaces}\nGit: {branch} · {dirty} uncommitted\n',
  },
  'cli.tasks.duplicate': {
    es: 'Duplicada omitida: "{title}" (= {of})',
    en: 'Duplicate skipped: "{title}" (= {of})',
  },
  'cli.tasks.empty': { es: 'Tarea vacía omitida', en: 'Empty task skipped' },
  'cli.tasks.noneAdded': { es: 'sin tareas nuevas', en: 'no new tasks' },
  'cli.tasks.order': { es: 'Orden: {order}', en: 'Order: {order}' },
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
    es: 'la evidencia NO coincide: investiga',
    en: 'evidence does NOT match: investigate',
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
