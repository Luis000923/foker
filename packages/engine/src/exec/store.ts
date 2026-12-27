/**
 * Almacén local de logs de `foker exec` en `<root>/.foker/logs/` (FSDE incremento 3).
 *
 * - Ids `LOG-NNNN` por creación exclusiva (`O_CREAT|O_EXCL`): sin carreras entre procesos y sin
 *   seguir un enlace plantado con el nombre del log.
 * - `.foker` y `.foker/logs` deben ser directorios reales dentro del root (nunca enlaces).
 * - Archivos `0600`, directorio `0700`. El contenido llega ya redactado.
 * - Retención por número y por bytes; el log recién creado nunca se borra.
 * - La lectura valida el id contra un patrón cerrado: no hay rutas controladas por el usuario.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { FokerError } from '@foker/core';
import { lineRedactor } from '@foker/policy';
import { personal } from '../personal-file.js';

export const LOG_ID = /^LOG-\d{4,9}$/;
const LOG_FILE = /^LOG-(\d{4,9})\.log$/;
export const LOG_LIMITS = {
  /** Logs conservados como máximo. */
  maxLogs: 200,
  /** Bytes totales de logs conservados como máximo. */
  maxTotalBytes: 200 * 1024 * 1024,
  /** Tope por ejecución; lo que exceda se cuenta pero no se guarda. */
  maxLogBytes: 100 * 1024 * 1024,
};
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export interface LogLimits {
  maxLogs: number;
  maxTotalBytes: number;
  maxLogBytes: number;
  /** Logs older than this are deleted when another one is saved. Without it, age does not count. */
  maxDays?: number;
}

export const MAX_LOG_DAYS = 3650;
/** The limits, with the days that this person chose. A value that is not valid deletes nothing. */
export async function logLimits(root: string): Promise<LogLimits> {
  const { log_days: days } = await personal(root);
  return Number.isInteger(days) && (days as number) >= 1 && (days as number) <= MAX_LOG_DAYS
    ? { ...LOG_LIMITS, maxDays: days as number }
    : LOG_LIMITS;
}

async function realDir(path: string, root: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!info) return false;
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new FokerError('FKR-POL-001', `${path} debe ser un directorio real dentro del root (no un enlace)`);
  const real = await realpath(path);
  if (real !== path && !real.startsWith(`${root}/`) && !real.startsWith(`${root}\\`))
    throw new FokerError('FKR-POL-001', `${path} resuelve fuera del root`);
  return true;
}

/** Directorio de logs, creado con permisos restrictivos si no existe. */
export async function logDir(projectRoot: string, create: boolean): Promise<string | undefined> {
  const root = await realpath(projectRoot);
  const foker = join(root, '.foker');
  const logs = join(foker, 'logs');
  if (!(await realDir(foker, root))) {
    if (!create) return undefined;
    await mkdir(foker, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e;
    });
    await realDir(foker, root);
  }
  if (!(await realDir(logs, root))) {
    if (!create) return undefined;
    await mkdir(logs, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e;
    });
    await realDir(logs, root);
  }
  return logs;
}

async function logNumbers(dir: string): Promise<number[]> {
  return (await readdir(dir))
    .map((name) => name.match(LOG_FILE)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}
export function formatLogId(n: number): string {
  return `LOG-${String(n).padStart(4, '0')}`;
}

/** Escritor de un log nuevo. Escribe síncronamente por lotes: orden estable y sin colas en RAM. */
export class LogWriter {
  private buffer = '';
  private written = 0;
  private dropped = 0;
  private closed = false;
  revision?: string;
  private constructor(
    readonly id: string,
    readonly dir: string,
    private readonly handle: Awaited<ReturnType<typeof open>>,
    private readonly maxBytes: number,
  ) {}

  static async create(projectRoot: string, limits: LogLimits = LOG_LIMITS): Promise<LogWriter> {
    const dir = await logDir(projectRoot, true);
    if (!dir) throw new FokerError('FKR-INT-001', 'No se pudo crear .foker/logs');
    // Whatever the project ignores, its logs are not for the repository.
    await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e;
    });
    let next = ((await logNumbers(dir)).at(-1) ?? 0) + 1;
    for (let attempt = 0; attempt < 64; attempt++, next++) {
      const id = formatLogId(next);
      try {
        const handle = await open(
          join(dir, `${id}.log`),
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
          0o600,
        );
        return new LogWriter(id, dir, handle, limits.maxLogBytes);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    throw new FokerError('FKR-INT-001', 'No se pudo reservar un id de log (demasiada concurrencia)');
  }

  /** Añade una línea ya redactada con su stream (`o│` stdout, `e│` stderr). */
  async line(stream: 'stdout' | 'stderr', text: string): Promise<void> {
    if (this.closed) return;
    const entry = `${stream === 'stdout' ? 'o' : 'e'}│${text}\n`;
    const size = Buffer.byteLength(entry);
    if (this.written + this.buffer.length + size > this.maxBytes) {
      this.dropped += size;
      return;
    }
    this.buffer += entry;
    if (this.buffer.length >= 64 * 1024) await this.flush();
  }
  private async flush() {
    if (!this.buffer) return;
    const chunk = this.buffer;
    this.buffer = '';
    const { bytesWritten } = await this.handle.write(chunk);
    this.written += bytesWritten;
  }
  get truncatedBytes() {
    return this.dropped;
  }
  async close(meta: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
    try {
      this.revision = await revision(this.handle);
    } finally {
      await this.handle.close();
    }
    const target = join(this.dir, `${this.id}.json`);
    const temp = join(this.dir, `${this.id}.json.tmp`);
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    try {
      await handle.write(
        `${JSON.stringify({ ...meta, log_bytes: this.written, log_dropped_bytes: this.dropped }, null, 2)}\n`,
      );
    } finally {
      await handle.close();
    }
    await rename(temp, target);
  }
}

/** Borra los logs más antiguos por encima de los límites, sin tocar `keep`. Devuelve los ids borrados. */
export async function pruneLogs(projectRoot: string, keep: string, limits: LogLimits = LOG_LIMITS): Promise<string[]> {
  const dir = await logDir(projectRoot, false);
  if (!dir) return [];
  const numbers = await logNumbers(dir);
  const sizes = new Map<number, number>();
  const old = new Set<number>();
  const oldest = limits.maxDays ? Date.now() - limits.maxDays * 86_400_000 : Number.NEGATIVE_INFINITY;
  let total = 0;
  for (const n of numbers) {
    const info = await lstat(join(dir, `${formatLogId(n)}.log`)).catch(() => undefined);
    const size = info?.size ?? 0;
    if (info && info.mtimeMs < oldest) old.add(n);
    sizes.set(n, size);
    total += size;
  }
  const removed: string[] = [];
  let count = numbers.length;
  for (const n of numbers) {
    if (!old.has(n) && count <= limits.maxLogs && total <= limits.maxTotalBytes) continue;
    const id = formatLogId(n);
    if (id === keep) continue;
    for (const ext of ['.log', '.json'])
      await unlink(join(dir, `${id}${ext}`)).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
      });
    count--;
    total -= sizes.get(n) ?? 0;
    removed.push(id);
  }
  return removed;
}

function assertLogId(id: string) {
  if (!LOG_ID.test(id))
    throw new FokerError('FKR-INP-001', `Id de log inválido: ${id.slice(0, 40)} (formato LOG-NNNN)`);
}
async function openLog(projectRoot: string, id: string, ext: '.log' | '.json') {
  assertLogId(id);
  const dir = await logDir(projectRoot, false);
  if (!dir) throw new FokerError('FKR-INP-001', `Log inexistente: ${id}`);
  const path = join(dir, `${id}${ext}`);
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new FokerError('FKR-INP-001', `Log inexistente: ${id}`);
      if (error.code === 'ELOOP') throw new FokerError('FKR-POL-001', `${id} es un enlace simbólico`);
      throw error;
    },
  );
  const info = await handle.stat();
  if (!info.isFile() || info.nlink !== 1) {
    await handle.close();
    throw new FokerError('FKR-POL-001', `${id} debe ser un archivo regular sin enlaces adicionales`);
  }
  return handle;
}

export async function readLogMeta(projectRoot: string, id: string): Promise<Record<string, unknown>> {
  const handle = await openLog(projectRoot, id, '.json');
  try {
    return JSON.parse(await handle.readFile('utf8')) as Record<string, unknown>;
  } finally {
    await handle.close();
  }
}

async function revision(handle: Awaited<ReturnType<typeof open>>) {
  const stat = await handle.stat({ bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs].join('/');
}

export interface ReadLogOptions {
  expectedRevision?: string;
  /** Rango 1-based inclusivo de líneas del log. */
  from?: number;
  to?: number;
  /** Subcadena literal (sin regex: sin ReDoS). */
  grep?: string;
  stream?: 'stdout' | 'stderr';
  /** Máximo de líneas devueltas. */
  limit?: number;
}
export interface LogLine {
  n: number;
  stream: 'stdout' | 'stderr';
  text: string;
}

/** Lee el log en streaming (nunca entero en memoria) y devuelve las líneas pedidas. */
export async function readLog(
  projectRoot: string,
  id: string,
  options: ReadLogOptions = {},
  onLine?: (line: LogLine) => void,
): Promise<{ lines: LogLine[]; matched: number; truncated: boolean }> {
  const handle = await openLog(projectRoot, id, '.log');
  async function verifyRevision() {
    if (options.expectedRevision !== undefined && options.expectedRevision !== (await revision(handle)))
      throw new FokerError('FKR-POL-001', 'El log cambió desde su emisión.');
  }
  try {
    // FSDE-P2-09: comprobar la revisión ANTES de crear el stream. `readline` empieza a leer en cuanto se
    // crea y su iterador asíncrono es perezoso: las líneas emitidas durante un `await` intermedio se
    // perdían y la iteración no terminaba.
    await verifyRevision();
  } catch (error) {
    await handle.close();
    throw error;
  }
  // Mantener el descriptor hasta comprobar la revisión después de la lectura.
  const stream = handle.createReadStream({ encoding: 'utf8', autoClose: false });
  const reader = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
  // Obtener el iterador ya, sin ningún `await` entre la creación y el consumo.
  const lines = reader[Symbol.asyncIterator]();
  const out: LogLine[] = [];
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  let n = 0;
  let matched = 0;
  // What is stored was redacted when it was written, but an older version may have left there what this one hides.
  const clean = { stdout: lineRedactor(), stderr: lineRedactor() };
  try {
    for await (const raw of { [Symbol.asyncIterator]: () => lines }) {
      n++;
      if (options.to !== undefined && n > options.to) break;
      const stream = raw.startsWith('e│') ? 'stderr' : 'stdout';
      // Also the lines before the range: a key may be open there.
      const line: LogLine = { n, stream, text: clean[stream](raw.slice(2)) };
      if (options.from !== undefined && n < options.from) continue;
      if (options.stream && line.stream !== options.stream) continue;
      if (options.grep !== undefined && !line.text.includes(options.grep)) continue;
      matched++;
      if (onLine) onLine(line);
      else if (out.length < limit) out.push(line);
    }
    await verifyRevision();
  } finally {
    reader.close();
    stream.destroy();
    await handle.close();
  }
  return { lines: out, matched, truncated: matched > out.length && !onLine };
}
