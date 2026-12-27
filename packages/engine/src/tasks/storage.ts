/**
 * FTIE-5 · Persistencia durable y Lock Manager (FSDE-P1-09).
 *
 * Persistencia (`atomicJson`, `replaceFileDurable`, `appendDurable`):
 * - temporal exclusivo (`O_EXCL`, `O_NOFOLLOW`, 0600), escritura completa, `fsync` del archivo, `rename`
 *   atómico y `fsync` del directorio padre;
 * - atomicidad visible: un lector ve el archivo anterior o el nuevo, nunca uno parcial;
 * - durabilidad ante corte de energía: depende de que el sistema de archivos y el disco respeten `fsync`
 *   (ext4/xfs/btrfs en Linux sí; algunos FS de red o discos con caché volátil no). No se declara
 *   resistencia a fallos físicos del almacenamiento.
 *
 * Lock Manager (`acquireLock`, `withLock`):
 * - el lock se crea con contenido completo: temporal + `link()` atómico (falla si existe); nunca queda un
 *   lock vacío por un corte entre crear y escribir;
 * - propietario: token aleatorio, pid, host, `boot_id` y hora de inicio del proceso (`/proc/<pid>/stat`);
 * - huérfano solo si es del MISMO host y (el arranque cambió, el pid no existe, o el pid existe pero con otra
 *   hora de inicio: reutilización de PID). La antigüedad nunca basta. Un lock de otro host (repositorio
 *   compartido) o de formato desconocido (versión anterior, escritura ajena) no se rompe: falla cerrado al
 *   agotar la espera y pide intervención humana;
 * - sin `/proc` (Windows, macOS) se pregunta al sistema cuándo se creó el proceso, solo si el lock sigue ocupado tras
 *   un segundo o al agotar la espera: un proceso creado después de que naciera el propietario no es el propietario;
 * - la recuperación exige un permiso exclusivo ligado al propietario huérfano y comprueba de nuevo el lock antes de
 *   borrarlo: un lock vivo nunca se mueve ni se borra (#65);
 * - espera con reintentos acotados y jitter; sin cola justa (posible inanición bajo contención extrema);
 *   orden de adquisición documentado en docs/fsde/ftie-5.md para evitar interbloqueos.
 * Los locks son cooperativos: no protegen frente a un proceso que ignore el protocolo.
 *
 * Orden global (FTIE-7.1): `registry.lock` → lock de tarea. `withLock` con `order` registra en el contexto
 * asíncrono los locks tomados y rechaza (FKR-INT-001, error de programación) la adquisición inversa y la
 * reentrada del mismo lock antes de esperar: sin esto, una reentrada esperaría hasta `waitMs` contra sí misma.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { constants, readFileSync, realpathSync } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { FokerError } from '@foker/core';
import { fsyncDir } from '../integrity/evidence.js';

/** Puntos de inyección de fallos (pruebas FTIE-5): termina el proceso con SIGKILL en el punto indicado. */
export function faultPoint(name: string): void {
  if (process.env['FOKER_FAULT_INJECT'] === name) process.kill(process.pid, 'SIGKILL');
}

/** Reemplazo atómico y durable de un archivo completo. */
const SHARING_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * `rename` que sustituye el destino. En Windows falla de forma transitoria (EPERM/EACCES/EBUSY)
 * si otro proceso tiene el destino abierto (un lector concurrente o un antivirus); se reintenta
 * con espera acotada, como el store del mapa en Rust (FPC-010). En POSIX es un `rename` directo.
 */
export async function renameReplacing(
  from: string,
  to: string,
  platform: NodeJS.Platform = process.platform,
  doRename: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  return retrySharing(() => doRename(from, to), platform);
}

/** True for the codes Windows returns while another process has the file open without sharing it. */
export function isSharingError(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && SHARING_ERRORS.has((error as NodeJS.ErrnoException)?.code ?? '');
}

/**
 * Repeats an idempotent file operation while Windows reports a transient sharing violation (#65): an antivirus, an
 * indexer or a concurrent reader holds the file for a moment. Bounded (10 attempts, about 1.6 s); a persistent
 * error, such as missing permissions, is thrown as it is. On POSIX it is a direct call.
 */
export async function retrySharing<T>(
  operation: () => Promise<T>,
  platform: NodeJS.Platform = process.platform,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isSharingError(error, platform) || attempt >= 9) throw error;
      await setTimeout(Math.min(10 * 2 ** attempt, 250));
    }
  }
}

export async function replaceFileDurable(path: string, data: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      mode,
    );
    try {
      await handle.writeFile(data);
      faultPoint('durable.before-sync');
      await handle.sync();
    } finally {
      await handle.close();
    }
    faultPoint('durable.before-rename');
    await renameReplacing(temporary, path);
    faultPoint('durable.after-rename');
    await fsyncDir(dirname(path));
  } finally {
    await retrySharing(() => unlink(temporary)).catch(() => {});
  }
}

export async function atomicJson(path: string, value: unknown): Promise<void> {
  await replaceFileDurable(path, `${JSON.stringify(value)}\n`);
}

/** Añade una línea completa con `fsync`. Un corte puede dejar una línea parcial: la detecta el journal. */
export async function appendDurable(path: string, line: string): Promise<void> {
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(line);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export interface LockOwner {
  /** Ausente en locks del formato FTIE-2. */
  schema?: 'foker.lock/1';
  token: string;
  pid: number;
  host: string;
  boot_id: string | null;
  start_time: string | null;
  /** When the process started (epoch ms), written only where `start_time` is not available. */
  started_ms?: number;
  acquired_at: string;
}
export type LockVerdict = 'alive' | 'stale' | 'foreign_host' | 'unknown';

function bootId(): string | null {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
  } catch {
    return null;
  }
}
/** Hora de inicio del proceso en ticks desde el arranque (Linux). `null` si no se puede saber. */
export function processStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Creation time (epoch ms) of a process, asked to the system. `null` when it cannot be known. */
async function processCreated(pid: number): Promise<number | null> {
  const windows = process.platform === 'win32';
  // Absolute paths: a program of the same name in PATH is never run.
  const [command, args] = windows
    ? [
        join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          // A local time that a clock change repeats has two meanings: no answer is better than a wrong one.
          `$d = (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate; ` +
            `if ($d -and -not [TimeZoneInfo]::Local.IsAmbiguousTime($d)) { $d.ToUniversalTime().ToString("o") }`,
        ],
      ]
    : ['/bin/ps', ['-o', 'lstart=', '-p', String(pid)]];
  const { execFile } = await import('node:child_process');
  const text = await new Promise<string>((done) => {
    execFile(
      command,
      args,
      { timeout: 5000, windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
      (error, stdout) => done(error ? '' : stdout.trim()),
    );
  });
  const created = text ? Date.parse(windows ? text : `${text} UTC`) : Number.NaN;
  return Number.isNaN(created) ? null : created;
}

/**
 * True when the pid of `owner` now belongs to another process. Both times are fixed when a process starts, so a later
 * change of the clock does not matter. A process is created before it can read its own start time: one created after
 * that moment is a different one. Unknown means false: the lock is respected.
 */
export async function pidReused(owner: LockOwner): Promise<boolean> {
  if (owner.start_time || typeof owner.started_ms !== 'number' || owner.host !== hostname()) return false;
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  const created = await processCreated(owner.pid);
  return created !== null && created > owner.started_ms + 500;
}

/** What one acquisition knows about the owners it met, by token: first seen, and whether their pid was reused. */
type Seen = Map<string, { since: number; reused?: boolean }>;

/**
 * Verdict of `owner`, asking the system about a live pid once per acquisition: after the same owner has been in the
 * way for a second, or when `last` says that there is no more time to wait.
 */
async function verdictOf(owner: LockOwner | null, seen: Seen, last: boolean): Promise<LockVerdict> {
  const verdict = lockVerdict(owner);
  if (verdict !== 'alive' || !owner) return verdict;
  const entry = seen.get(owner.token) ?? { since: Date.now() };
  seen.set(owner.token, entry);
  if (entry.reused === undefined && (last || Date.now() - entry.since >= 1000)) entry.reused = await pidReused(owner);
  return entry.reused ? 'stale' : verdict;
}

/** Clasifica un propietario. Conservador: ante la duda, `alive` o `unknown`, nunca `stale`. */
export function lockVerdict(owner: LockOwner | null): LockVerdict {
  // Formato FTIE-2 (`{pid, host, started_at}`, validate.lock) se acepta: un pid inexistente en el mismo host
  // prueba que el propietario terminó; un pid vivo se trata como vivo (posible reutilización: conservador).
  // Un lock vacío (ledger anterior a FTIE-5) o ilegible es `unknown`.
  if (!owner || !Number.isInteger(owner.pid) || typeof owner.host !== 'string') return 'unknown';
  if (owner.schema !== undefined && owner.schema !== 'foker.lock/1') return 'unknown';
  if (owner.host !== hostname()) return 'foreign_host';
  const boot = bootId();
  if (boot && owner.boot_id && boot !== owner.boot_id) return 'stale';
  if (!processAlive(owner.pid)) return 'stale';
  const start = processStartTime(owner.pid);
  if (start && owner.start_time && start !== owner.start_time) return 'stale';
  return 'alive';
}

/** What other lock formats (sync, installer) record to recognize a process again. All but the pid may be missing. */
export type ProcessIdentity = { pid: number } & Partial<Pick<LockOwner, 'boot_id' | 'start_time' | 'started_ms'>>;

export function processIdentity(): ProcessIdentity {
  const { pid, boot_id, start_time, started_ms } = newOwner();
  return { pid, boot_id, start_time, ...(started_ms === undefined ? {} : { started_ms }) };
}

const reuseAnswers = new Map<string, { at: number; reused: Promise<boolean> }>();
/**
 * True when the process ended: its pid is free, or it belongs to another process. In doubt, false. Where the start
 * time is not readable the system is asked at most every five seconds about the same process.
 */
export async function processEnded(identity: ProcessIdentity): Promise<boolean> {
  const owner: LockOwner = {
    token: '',
    host: hostname(),
    acquired_at: '',
    pid: identity.pid,
    boot_id: identity.boot_id ?? null,
    start_time: identity.start_time ?? null,
    ...(typeof identity.started_ms === 'number' ? { started_ms: identity.started_ms } : {}),
  };
  if (lockVerdict(owner) === 'stale') return true;
  const key = `${owner.pid}:${owner.started_ms}`;
  let answer = reuseAnswers.get(key);
  if (!answer || Date.now() - answer.at >= 5000) {
    answer = { at: Date.now(), reused: pidReused(owner) };
    reuseAnswers.set(key, answer);
  }
  return answer.reused;
}

async function readOwnerFile(path: string): Promise<LockOwner> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return JSON.parse(await handle.readFile('utf8')) as LockOwner;
  } finally {
    await handle.close();
  }
}

export async function readLockOwner(path: string): Promise<LockOwner | null> {
  try {
    return await readOwnerFile(path);
  } catch {
    return null;
  }
}

/**
 * Removes the lock of `owner`. A file that Windows does not let this process read or delete for a moment is still
 * its lock: giving up at once would leave it behind, held by a live process, and block every other writer (#65).
 * When the retries are not enough the caller gets the error and the lock is removed later.
 */
async function releaseLock(path: string, owner: LockOwner): Promise<void> {
  try {
    const current = await retrySharing(() => readOwnerFile(path)).catch((error) => {
      if (isSharingError(error)) throw error;
      return null;
    });
    if (current?.token !== owner.token)
      throw new FokerError('FKR-VAL-003', `El lock ${path} ya no pertenece a este proceso`);
    await retrySharing(() => unlink(path));
  } catch (error) {
    if (isSharingError(error)) void removeLater(path, owner);
    throw error;
  }
  await fsyncDir(dirname(path)).catch(() => {});
}

/**
 * Keeps trying to remove a lock file of this process that Windows did not let it delete. While the process lives
 * nobody else may remove it, and a server lives for days. It does not keep the process alive: once it ends, the file
 * is an abandoned lock and any contender recovers it. The file is read each time, so only its own is removed.
 */
async function removeLater(path: string, owner: LockOwner): Promise<void> {
  for (;;) {
    await setTimeout(1000, undefined, { ref: false });
    try {
      if ((await readOwnerFile(path)).token === owner.token) await unlink(path);
      return;
    } catch (error) {
      if (!isSharingError(error)) return;
    }
  }
}

/**
 * Removes the lock that `stale`, a process that has ended, left behind. True when this call removed it.
 *
 * The lock may have changed since the caller read it: its owner released it and a live process holds it now. Moving
 * the file away to look at it, as an earlier version did, left that live lock missing for a moment, so its owner
 * could not release it and a third process could take it as well (#65). A lock is therefore never touched before it
 * is certain. The right to remove it is a file created exclusively and named after that exact owner. While this
 * process holds the right and the lock still names the ended owner, nobody else can remove or replace it.
 */
export async function reclaim(path: string, stale: LockOwner, seen: Seen = new Map(), last = false): Promise<boolean> {
  const wanted = JSON.stringify(stale);
  const right = reclaimRight(path, wanted);
  const mine: LockOwner = newOwner();
  const temporary = `${right}.${mine.token}.tmp`;
  try {
    await writeOwner(temporary, mine);
    for (let attempt = 0; ; attempt++) {
      try {
        await publishLock(temporary, right);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' && !isSharingError(error)) throw error;
        // Its holder may have ended too. The right is a lock itself, with an owner of its own: the same rule applies.
        const holder = await readLockOwner(right);
        const ended = (await verdictOf(holder, seen, last)) === 'stale';
        const freed = holder !== null && ended && (await reclaim(right, holder, seen, last));
        if (!freed || attempt > 0) return false; // The caller tries again until its own deadline.
      }
    }
  } finally {
    await retrySharing(() => unlink(temporary)).catch(() => {});
  }
  try {
    const current = await retrySharing(() => readOwnerFile(path)).catch(() => null);
    if (!current || JSON.stringify(current) !== wanted) return false;
    faultPoint('lock.reclaim');
    await retrySharing(() => unlink(path));
    await fsyncDir(dirname(path)).catch(() => {});
    return true;
  } catch (error) {
    if (isSharingError(error)) return false;
    throw error;
  } finally {
    await retrySharing(() => unlink(right)).catch((error) => {
      if (isSharingError(error)) void removeLater(right, mine);
    });
  }
}

/** Name of the right to remove a lock. Its length does not grow when a right is itself reclaimed. */
function reclaimRight(path: string, owner: string): string {
  const base = path.replace(/\.reclaim\.[0-9a-f]{32}$/, '');
  const id = createHash('sha256')
    .update(`${basename(path)}\n${owner}`)
    .digest('hex')
    .slice(0, 32);
  return `${base}.reclaim.${id}`;
}

function newOwner(): LockOwner {
  const startTime = processStartTime(process.pid);
  return {
    schema: 'foker.lock/1',
    token: randomUUID(),
    pid: process.pid,
    host: hostname(),
    boot_id: bootId(),
    start_time: startTime,
    ...(startTime ? {} : { started_ms: Math.round(performance.timeOrigin) }),
    acquired_at: new Date().toISOString(),
  };
}

async function writeOwner(path: string, owner: LockOwner): Promise<void> {
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(`${JSON.stringify(owner)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Errors of `link` that mean "no hard links here". Windows uses EPERM and EACCES for sharing violations as well. */
const noHardLinks = (error: unknown, platform: NodeJS.Platform = process.platform) =>
  ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', ...(platform === 'win32' ? ['EISDIR', 'UNKNOWN'] : ['EPERM'])].includes(
    (error as NodeJS.ErrnoException).code ?? '',
  );

/**
 * Gives a complete lock file its name, only if the name is free (EEXIST otherwise). Without hard links (FAT, some
 * network mounts) an exclusive copy does it: a reader may then see the file incomplete for a moment, and an owner that
 * cannot be read is respected.
 */
export async function publishLock(
  temporary: string,
  path: string,
  doLink: (from: string, to: string) => Promise<void> = link,
): Promise<void> {
  try {
    await doLink(temporary, path);
  } catch (error) {
    if (!noHardLinks(error)) throw error;
    await copyFile(temporary, path, constants.COPYFILE_EXCL);
  }
}

/** An unreadable temporary is "being written" until it is this old. */
const TEMPORARY_WRITING_MS = 30_000;

/**
 * Deletes what processes that ended left next to the lock `path`: temporaries, and rights to remove a lock. Files of a
 * live process are never touched: a contender whose temporary disappears fails with an error that says nothing about
 * the lock.
 */
export async function removeAbandonedLockFiles(path: string): Promise<void> {
  const dir = dirname(path);
  const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
  const shape = new RegExp(`^(?:\\.reclaim\\.[0-9a-f]{32})?(\\.${uuid}\\.tmp)?$`);
  for (const name of await readdir(dir).catch(() => [])) {
    const match = name.startsWith(`${basename(path)}.`) ? shape.exec(name.slice(basename(path).length)) : null;
    if (!match) continue;
    const file = join(dir, name);
    const owner = await readLockOwner(file);
    if (owner ? lockVerdict(owner) !== 'stale' : !match[1] || !(await olderThan(file, TEMPORARY_WRITING_MS))) continue;
    // A temporary has one owner and its name is never used again. A right is a lock: it is removed as one.
    if (match[1]) await unlink(file).catch(() => {});
    else if (owner) await reclaim(file, owner).catch(() => {});
  }
}

const released = (path: string) =>
  lstat(path).then(
    () => false,
    (error) => (error as NodeJS.ErrnoException).code === 'ENOENT',
  );

const olderThan = (path: string, ms: number) =>
  lstat(path).then(
    (info) => info.isFile() && Date.now() - info.mtimeMs >= ms,
    () => false,
  );

export interface HeldLock {
  owner: LockOwner;
  recovered: boolean;
  release(): Promise<void>;
}

export interface LockOptions {
  /** Espera máxima en ms (0: un solo intento). */
  waitMs?: number;
  /** Mensaje del error al agotar la espera. */
  busy?: string;
}

export async function acquireLock(path: string, options: LockOptions = {}): Promise<HeldLock> {
  const waitMs = options.waitMs ?? 10_000;
  await mkdir(dirname(path), { recursive: true });
  const owner = newOwner();
  const temporary = `${path}.${owner.token}.tmp`;
  await writeOwner(temporary, owner);
  const deadline = Date.now() + waitMs;
  const seen: Seen = new Map();
  let recovered = false;
  let last: { owner: LockOwner | null; verdict: LockVerdict } | undefined;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await publishLock(temporary, path);
        await fsyncDir(dirname(path)).catch(() => {});
        faultPoint('lock.acquired');
        return {
          owner,
          recovered,
          release: () => releaseLock(path, owner),
        };
      } catch (error) {
        // On Windows a lock that is being deleted, or is open without sharing, answers EPERM, EACCES or EBUSY
        // instead of EEXIST: it is contention until the deadline, and then the original error.
        if (isSharingError(error) && Date.now() >= deadline) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' && !isSharingError(error)) throw error;
      }
      const holder = await readLockOwner(path);
      // Released between the two steps: nobody has it, so the deadline does not count yet.
      if (!holder && attempt < 100 && (await released(path))) continue;
      const expired = Date.now() >= deadline;
      const verdict = await verdictOf(holder, seen, expired);
      last = { owner: holder, verdict };
      if (verdict === 'stale' && holder && (await reclaim(path, holder, seen, expired))) {
        recovered = true;
        continue;
      }
      if (expired) break;
      await setTimeout(Math.min(50, 5 + attempt * 2) + Math.floor(Math.random() * 5));
    }
  } finally {
    await retrySharing(() => unlink(temporary)).catch(() => {});
  }
  const detail =
    last?.verdict === 'foreign_host'
      ? ` (propietario en otro host: ${last.owner?.host}; no se rompe automáticamente; si allí no hay procesos de Foker activos, elimina ${path} manualmente)`
      : last?.verdict === 'unknown'
        ? ` (propietario desconocido: formato anterior o escritura ajena; si no hay procesos de Foker activos, elimina ${path} manualmente)`
        : last?.owner && last.verdict === 'stale'
          ? ` (el proceso ${last.owner.pid} terminó sin liberarlo y no se pudo recuperar; si no hay procesos de Foker activos, elimina ${path} y ${path}.reclaim.* manualmente)`
          : last?.owner
            ? ` (pid ${last.owner.pid} activo)`
            : '';
  throw new FokerError('FKR-VAL-003', `${options.busy ?? 'Recurso ocupado'}${detail}`);
}

/** Clase de un lock en el orden global: `registry` (rango 0) siempre antes que `task` (rango 1). */
export type LockOrder = 'registry' | 'task';
const RANK: Record<LockOrder, number> = { registry: 0, task: 1 };
interface ContextLock {
  key: string;
  order: LockOrder | undefined;
  /** Falso tras liberar: un callback creado dentro del cuerpo y ejecutado después no lo cuenta como tomado. */
  live: boolean;
}
const held = new AsyncLocalStorage<readonly ContextLock[]>();

/**
 * Identidad de un lock: directorio canónico (`realpath`: resuelve enlaces simbólicos y, en volúmenes insensibles a
 * mayúsculas de macOS y Windows, devuelve la capitalización real) más el nombre del archivo. En Windows se compara
 * además sin mayúsculas (NTFS lo es por defecto). Así una reentrada por otro alias del mismo directorio se detecta
 * en vez de esperar contra sí misma, y en volúmenes sensibles a mayúsculas `A.lock` y `a.lock` siguen siendo
 * distintos.
 */
export function lockKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const abs = resolve(path);
  let dir = dirname(abs);
  try {
    dir = realpathSync.native(dir);
  } catch {
    // El directorio aún no existe: se usa la ruta absoluta tal cual.
  }
  const key = join(dir, basename(abs));
  return platform === 'win32' ? key.toLowerCase() : key;
}

/** Locks ordenados que el contexto asíncrono actual tiene tomados (diagnóstico y pruebas). */
export function heldLocks(): readonly { path: string; order: LockOrder }[] {
  return (held.getStore() ?? [])
    .filter((h): h is ContextLock & { order: LockOrder } => h.live && h.order !== undefined)
    .map((h) => ({ path: h.key, order: h.order }));
}

export async function withLock<T>(
  path: string,
  body: () => Promise<T>,
  options: LockOptions & { order?: LockOrder } = {},
): Promise<T> {
  const { order, ...lockOptions } = options;
  const current = (held.getStore() ?? []).filter((h) => h.live);
  const key = lockKey(path);
  // La reentrada se rechaza con o sin orden: esperaría `waitMs` contra el propio contexto.
  if (current.some((h) => h.key === key))
    throw new FokerError('FKR-INT-001', `Reentrada del lock ${path}: ya lo tiene este contexto`);
  if (order) {
    const higher = current.find((h) => h.order !== undefined && RANK[h.order] > RANK[order]);
    if (higher)
      throw new FokerError(
        'FKR-INT-001',
        `Orden de locks invertido: ${order} pedido con ${higher.order} tomado (orden global registry → task)`,
      );
  }
  const lock = await acquireLock(path, { busy: 'Ledger ocupado', ...lockOptions });
  const entry: ContextLock = { key, order, live: true };
  try {
    return await held.run([...current, entry], body);
  } finally {
    entry.live = false;
    await lock.release();
  }
}
