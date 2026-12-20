/**
 * Migration of local Autofoker history written before data protection (ADR-054 rev. 2).
 *
 * `scanUnprotected` is read-only. `protectHistory` redacts the local logs, the session actor and the handoff
 * in place, but only after keeping every original byte for byte in `.foker/backups/`. Checkpoints are never
 * touched: they carry an integrity hash and a hash chain, so rewriting one would invalidate the recovery
 * point. They are only counted and reported as not rewritable.
 *
 * Reports never contain the offending values: only file names, counts and record indexes.
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicJson, FokerError, withLock } from '@foker/engine';
import { readHandleBounded } from './fs-bounded.js';
import { msg } from './messages.js';
import { minimizeActor, protectDeep, redact } from './protect.js';
import { PATHS } from './store.js';

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_INDEXES = 50;
const PLACEHOLDER = '{"redacted_unparsable":true}';
const JSONL = [PATHS.decisions, PATHS.events, PATHS.usage, PATHS.router] as const;
const BACKUP_ROOT = '.foker/backups';

export interface FileScan {
  path: string;
  /** Records (lines) present in the file. */
  records: number;
  /** Records that would change: parsed records whose redacted form differs, plus unparsable lines with a secret. */
  records_changed: number;
  /** Lines that are not valid JSON (never echoed). */
  unparsable: number;
  /** Zero-based record indexes that would change (at most 50). */
  indexes: number[];
}

export interface ProtectionScan {
  files: FileScan[];
  /** Checkpoints whose note, objective, next_action or session.actor would change. */
  checkpoints_affected: number;
  /** Checkpoints are never rewritten (integrity hash and chain). */
  checkpoints_rewritable: false;
  /** True when `protectHistory(..., { apply: true })` would change at least one file. */
  needs_protection: boolean;
  /** Logs that were not scanned (larger than the read bound, or not regular files): the scan is incomplete. */
  skipped: string[];
}

export interface ProtectionResult {
  dry_run: boolean;
  /** Backup directory relative to the project root; null when nothing was (or would be) changed. */
  backup_dir: string | null;
  files: { path: string; records_changed: number }[];
  checkpoints_affected: number;
  checkpoints_rewritable: false;
  scan: ProtectionScan;
  note: string;
}

interface Analysis {
  scan: ProtectionScan;
  /** Redacted replacement bytes per affected file. */
  rewrites: Map<string, string>;
  originals: Map<string, Buffer>;
}

/**
 * Refuses to work through a symbolic link in any directory between `root` and the files it reads or writes
 * (`O_NOFOLLOW` covers only the last component): a linked `.foker/autofoker` or `.foker/backups` could
 * otherwise send reads, rewrites or unredacted backups outside the project.
 */
async function assertRealDirs(root: string, dirs: string[]): Promise<void> {
  for (const dir of dirs) {
    let current = '';
    for (const part of dir.split('/')) {
      current = current ? `${current}/${part}` : part;
      const info = await lstat(join(root, current)).catch(() => null);
      if (!info) break;
      if (info.isSymbolicLink() || !info.isDirectory())
        throw new FokerError('FKR-INP-001', msg('protect.notRealDir', { path: current }));
    }
  }
}

const OVERSIZED = Symbol('oversized');

/** Reads a regular file below `root` without following symbolic links; `null` when absent. */
async function readBytes(root: string, path: string): Promise<Buffer | null | typeof OVERSIZED> {
  let handle: FileHandle;
  try {
    handle = await open(
      join(root, path),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_BYTES) return OVERSIZED;
    return (await readHandleBounded(handle, MAX_BYTES)) ?? OVERSIZED;
  } finally {
    await handle.close();
  }
}

function scanLog(path: string, text: string): { scan: FileScan; rewritten: string } {
  const lines = text.split('\n');
  const scan: FileScan = { path, records: 0, records_changed: 0, unparsable: 0, indexes: [] };
  const out = lines.map((line, index) => {
    if (line.trim() === '') return line;
    scan.records++;
    let replacement: string | null = null;
    try {
      const record: unknown = JSON.parse(line);
      const protectedForm = JSON.stringify(protectDeep(record));
      if (protectedForm !== JSON.stringify(record)) replacement = protectedForm;
    } catch {
      scan.unparsable++;
      if (redact(line) !== line) replacement = PLACEHOLDER;
    }
    if (replacement === null) return line;
    scan.records_changed++;
    if (scan.indexes.length < MAX_INDEXES) scan.indexes.push(index);
    return replacement;
  });
  return { scan, rewritten: out.join('\n') };
}

async function analyse(root: string): Promise<Analysis> {
  await assertRealDirs(root, [PATHS.checkpoints, BACKUP_ROOT]);
  const files: FileScan[] = [];
  const skipped: string[] = [];
  const read = async (path: string): Promise<Buffer | null> => {
    const bytes = await readBytes(root, path);
    if (bytes === OVERSIZED) {
      skipped.push(path);
      return null;
    }
    return bytes;
  };
  const rewrites = new Map<string, string>();
  const originals = new Map<string, Buffer>();
  const note = (scan: FileScan, bytes: Buffer, rewritten: string) => {
    files.push(scan);
    if (scan.records_changed > 0) {
      rewrites.set(scan.path, rewritten);
      originals.set(scan.path, bytes);
    }
  };

  for (const path of JSONL) {
    const bytes = await read(path);
    if (!bytes) continue;
    const { scan, rewritten } = scanLog(path, bytes.toString('utf8'));
    note(scan, bytes, rewritten);
  }

  const session = await read(PATHS.session);
  if (session) {
    const scan: FileScan = { path: PATHS.session, records: 1, records_changed: 0, unparsable: 0, indexes: [] };
    let rewritten = '';
    try {
      const data = JSON.parse(session.toString('utf8')) as { actor?: unknown };
      const actor = typeof data.actor === 'string' ? data.actor : null;
      if (actor !== null && minimizeActor(actor) !== actor) {
        scan.records_changed = 1;
        scan.indexes.push(0);
        rewritten = `${JSON.stringify({ ...data, actor: minimizeActor(actor) })}\n`;
      }
    } catch {
      scan.unparsable = 1;
    }
    note(scan, session, rewritten);
  }

  const handoff = await read(PATHS.handoff);
  if (handoff) {
    const text = handoff.toString('utf8');
    const redacted = redact(text);
    const scan: FileScan = {
      path: PATHS.handoff,
      records: 1,
      records_changed: redacted !== text ? 1 : 0,
      unparsable: 0,
      indexes: redacted !== text ? [0] : [],
    };
    note(scan, handoff, redacted);
  }

  let affected = 0;
  const names = await readdir(join(root, PATHS.checkpoints)).catch(() => [] as string[]);
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const bytes = await read(`${PATHS.checkpoints}/${name}`);
    if (!bytes) continue;
    try {
      const c = JSON.parse(bytes.toString('utf8')) as {
        note?: unknown;
        objective?: unknown;
        next_action?: unknown;
        session?: { actor?: unknown };
      };
      const dirty = [c.note, c.objective, c.next_action].some((v) => typeof v === 'string' && redact(v) !== v);
      const actor = c.session?.actor;
      if (dirty || (typeof actor === 'string' && minimizeActor(actor) !== actor)) affected++;
    } catch {
      // Corrupt checkpoints are reported by readCheckpoints, not here.
    }
  }

  const needs = rewrites.size > 0;
  return {
    scan: { files, checkpoints_affected: affected, checkpoints_rewritable: false, needs_protection: needs, skipped },
    rewrites,
    originals,
  };
}

/** Read-only: which local records still hold unredacted text. Never reports values. */
export async function scanUnprotected(root: string): Promise<ProtectionScan> {
  return (await analyse(root)).scan;
}

/** Exclusive create (never overwrites), mode 0600, durable. */
async function createExclusive(path: string, data: Buffer | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Temp file + fsync + rename in the same directory. */
async function replaceAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.protect-${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await createExclusive(temporary, content);
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

function stamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

async function makeBackupDir(root: string, ms: number): Promise<string> {
  await mkdir(join(root, BACKUP_ROOT), { recursive: true, mode: 0o700 });
  for (let n = 0; n < 100; n++) {
    const rel = `${BACKUP_ROOT}/autofoker-protect-${stamp(ms)}${n ? `-${n}` : ''}`;
    try {
      await mkdir(join(root, rel), { mode: 0o700 });
      return rel;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('could not create a unique backup directory');
}

/**
 * Redacts legacy history in place after backing it up. With `apply: false` it only returns the scan.
 *
 * Locking: `StateStore.append()` takes no lock, so the CLI must call this inside `withSessionWriter` (which
 * serialises every CLI writer through the session lock). Inside, it takes the checkpoint lock (decisions) and
 * the state lock (events, usage, router, session actor, handoff), in that order. It never takes the session
 * lock: that lock is not reentrant and the caller already holds it.
 *
 * Checkpoints are never rewritten. Originals stay in `backup_dir` until the person deletes them. Idempotent:
 * once nothing is left to redact, no backup directory is created.
 */
export async function protectHistory(
  root: string,
  options: { apply: boolean; clock?: () => number },
): Promise<ProtectionResult> {
  const result = (scan: ProtectionScan, backup: string | null, dry: boolean): ProtectionResult => ({
    dry_run: dry,
    backup_dir: backup,
    files: scan.files
      .filter((f) => f.records_changed > 0)
      .map((f) => ({ path: f.path, records_changed: f.records_changed })),
    checkpoints_affected: scan.checkpoints_affected,
    checkpoints_rewritable: false,
    scan,
    note: backup ? msg('protect.noteBackup') : msg('protect.noteNothing'),
  });

  const first = await analyse(root);
  if (!options.apply || !first.scan.needs_protection) return result(first.scan, null, !options.apply);

  const run = async (): Promise<ProtectionResult> => {
    // Re-read under the locks: another writer may have changed the files since the first scan.
    const current = await analyse(root);
    if (!current.scan.needs_protection) return result(current.scan, null, false);
    await assertRealDirs(root, [PATHS.checkpoints, BACKUP_ROOT]);
    const backup = await makeBackupDir(root, options.clock?.() ?? Date.now());
    for (const [path, bytes] of current.originals) await createExclusive(join(root, backup, path), bytes);
    for (const [path, text] of current.rewrites) {
      if (path === PATHS.session) await atomicJson(join(root, path), JSON.parse(text));
      else await replaceAtomic(join(root, path), text);
    }
    return result(current.scan, backup, false);
  };

  return withLock(join(root, PATHS.checkpointLock), () => withLock(join(root, PATHS.lock), run));
}
