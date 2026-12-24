/**
 * Journaled, rollback-capable application of a sync plan (SEC-004).
 *
 * What it does:
 * - Every target is validated (inside the root, regular file or absent) and compared with the content the plan
 *   was computed from BEFORE anything is touched. A mismatch aborts with zero changes.
 * - All new contents are staged as temporary siblings and all previous contents are saved under
 *   `.foker/sync-tx/<txid>/` BEFORE the first target is replaced, so staging errors (ENOSPC, EACCES) change nothing.
 *   The journal is in state `staging` until the first replacement; a failure in that state only removes
 *   temporaries, backups and created directories and never restores or deletes a target.
 * - Each target is re-hashed right before its own `rename()` (atomic per file on POSIX). If a step fails, the
 *   targets this run attempted to replace are reverted in reverse order. A target is restored only if its
 *   content is exactly what this run wrote; a target whose content differs is skipped and reported.
 * - The journal (state `committing`) survives a crash. The next non-dry-run sync (or `recoverSyncTransaction`)
 *   applies the same rule to it, idempotently. Removing `journal.json` is the commit point; backups go after it.
 *   Which entries were attempted is decided from filesystem evidence, with no per-entry fsync: a write whose
 *   journal-named temporary still exists was NOT attempted (the temporary is just deleted); a delete is a
 *   `rename` of the target to a journal-named tombstone inside the transaction directory, so an existing
 *   tombstone means it was attempted and a missing one means it was not. Entries that were not attempted are
 *   never touched, even if someone else changed their target meanwhile.
 * - Rollback and recovery perform only the restores, then remove `journal.json` (the completion point), and only
 *   then delete temporaries, tombstones, backups and created empty directories, so an interruption in between
 *   still finds the evidence. A crash after the journal is gone can leave orphan `*.tmp` siblings of targets.
 * - Original content that rollback skips (its slot was taken or the file was changed by someone else) is copied to
 *   `.foker/backups/sync-<txid>/<path>` before the journal is removed and named in the error. If that copy fails
 *   the journal, backups and tombstones are kept and the run fails with FKR-SYN-002.
 * - The journal is untrusted input. Besides field validation, recovery recomputes every target from its `path`
 *   against the real filesystem (the real parent chain must stay inside the real root and `resolved` must match),
 *   temporaries must equal `<resolved>.<txid>.<index>.tmp` exactly, and the parent chain is re-checked before each
 *   mutating operation. Only exact journal-derived names are ever deleted.
 * - A journal that exists but cannot be read or fully validated (every field, path and name pattern) is never discarded: recovery stops with FKR-SYN-002
 *   and leaves `.foker/sync-tx/` for manual inspection. Only an absent journal allows orphan cleanup.
 * - Syncs are serialized with an atomically published lock directory whose owner file holds process identity.
 *
 * Read-only targets: a replacement by `rename` would bypass file permissions, so a write to a target whose owner
 * write bit is clear is refused up front (FKR-INP-001); deleting such a file keeps the old behavior.
 * New files get the process umask default (0o666 & ~umask); existing files keep their exact mode, also on restore.
 *
 * Durability, by failure class:
 * - Process termination (SIGKILL, crash, OOM): recovered. Demonstrated by tests that kill a real child process
 *   at three points (after staging, mid-commit, mid-rollback) and then recover to the exact previous tree.
 * - OS crash or power loss: NOT claimed. What is done: file contents (temporaries, backups, journal, restore
 *   files) are fsynced before they are renamed; best-effort directory fsync (POSIX only, errors such as
 *   EINVAL/ENOTSUP/EPERM ignored) follows journal publication, staging, the commit renames and the restores,
 *   before `journal.json` is unlinked, and after it is unlinked. The lock owner file is not fsynced on purpose.
 *   No test demonstrates ordering or persistence across a power cut; disks or filesystems with volatile write
 *   caches, or that ignore fsync, may reorder or lose writes, and a partially applied tree may then survive a
 *   journal that did not.
 *
 * What it does NOT guarantee:
 * - Atomicity across files comes from the journal and rollback, not from the filesystem. After a power loss or
 *   a kill mid-commit the tree is inconsistent until the next sync recovers it (when the journal survived).
 * - There is no compare-and-swap primitive: a write landing between the final hash check and the `rename`
 *   (replace or restore) is not detectable and is overwritten.
 * - The lock is advisory and a stale one (dead or reused pid) is taken over; takeovers are
 *   serialized by a second mutex directory and verified after the rename.
 * - Tombstones live under `.foker/sync-tx/`: a project whose `.foker` is on another filesystem cannot delete
 *   managed files (the rename fails with EXDEV and the run rolls back).
 * - On Windows, `rename` over an existing file can fail while another process holds the file open; renames are
 *   retried a few times for EPERM/EBUSY/EACCES (`renameWithRetry`, unit-tested with injected failures and
 *   exercised for real only by the Windows CI job), after which the operation rolls back like any other failure.
 *   Other operations (removing a created file, lock directory rename, tombstone removal) are not retried: a
 *   failure there either keeps the journal for recovery or is treated as a lost lock race.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { FokerError, normalizePath, type ProcessIdentity, processEnded, processIdentity } from '@foker/engine';
import { assertOpenedPathIsRegular, classifyFailedOpen, readHandleBounded } from './fs-bounded.js';

export const SYNC_TX_DIR = '.foker/sync-tx';
/** Upper bound for a file whose previous content must be saved. */
export const MAX_TX_FILE_BYTES = 16 * 1024 * 1024;
/** A lock directory without a readable owner file is "being created" until it is this old. */
const LOCK_CREATING_MS = 30 * 1000;
const STAGE_CONCURRENCY = 16;
const LOCK_NAME = 'lock';
const TAKEOVER_NAME = 'lock.takeover';

export interface PlannedWrite {
  path: string;
  content: string | Uint8Array | null;
}

/** Fault-injection seam for tests. A hook that throws simulates a failing filesystem step. */
export interface TxHooks {
  /** Set `false` to skip fsync (used by benchmarks only). */
  fsync?: boolean;
  afterLock?: () => void | Promise<void>;
  /** Runs with the owner written and the lock not yet visible. */
  beforeLockPublish?: (staged: string, lock: string) => void | Promise<void>;
  beforeBackup?: (index: number, path: string) => void | Promise<void>;
  /** Called before each cleanup step; a throw simulates an interruption there. */
  /** Takeover seam: runs after staleness was decided and before the stale lock is renamed away. */
  beforeTakeoverRename?: () => void | Promise<void>;
  cleanupStep?: (step: 'journal' | 'backups') => void | Promise<void>;
  beforeStage?: (index: number, path: string) => void | Promise<void>;
  afterStaged?: () => void | Promise<void>;
  beforeCommit?: (index: number, path: string) => void | Promise<void>;
  afterCommit?: (index: number, path: string) => void | Promise<void>;
  /** Runs after the restore file was staged and before it is renamed over the target. */
  afterRestoreStage?: (index: number, path: string) => void | Promise<void>;
  beforeRollback?: (index: number, path: string) => void | Promise<void>;
}

interface JournalEntry {
  path: string;
  resolved: string;
  existedBefore: boolean;
  /** Set when the previous target was a symlink that a delete removes (the link itself is restored). */
  linkTarget: string | null;
  mode: number | null;
  prevSha256: string | null;
  newSha256: string | null;
  bak: string | null;
  tmp: string | null;
  /** Delete entries: tombstone path relative to the transaction directory (target is renamed there). */
  tomb: string | null;
  createdDirs: string[];
}

interface Journal {
  version: 1;
  /** `staging`: nothing was replaced yet. `committing`: targets may have been replaced. */
  state: 'staging' | 'committing';
  txid: string;
  entries: JournalEntry[];
}

interface LockInfo extends ProcessIdentity {
  txid: string;
  startedAt: number;
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

function inside(rootReal: string, candidate: string): boolean {
  const rel = relative(rootReal, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Reads a regular file without following links. `undefined` when absent. */
async function readRegular(path: string): Promise<{ bytes: Buffer; mode: number } | undefined> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle: FileHandle;
  try {
    handle = await open(path, flags);
  } catch (error) {
    if (errno(error) === 'ENOENT') {
      const kind = await classifyFailedOpen(error, path);
      if (kind === 'symlink') throw new FokerError('FKR-INP-001', `${path}: enlace simbólico no permitido`);
      return undefined;
    }
    const kind = await classifyFailedOpen(error, path);
    if (kind === 'symlink' || errno(error) === 'ELOOP')
      throw new FokerError('FKR-INP-001', `${path}: enlace simbólico no permitido`);
    if (kind === 'directory' || errno(error) === 'EISDIR')
      throw new FokerError('FKR-INP-001', `${path}: no es un archivo regular`);
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || !(await assertOpenedPathIsRegular(handle, path)))
      throw new FokerError('FKR-INP-001', `${path}: no es un archivo regular`);
    const bytes = await readHandleBounded(handle, MAX_TX_FILE_BYTES);
    if (!bytes) throw new FokerError('FKR-INP-001', `${path}: supera ${MAX_TX_FILE_BYTES} bytes`);
    return { bytes, mode: info.mode & 0o7777 };
  } finally {
    await handle.close();
  }
}

/** True when `path` is still a symlink whose text equals the one recorded at validation (never follows it). */
async function isSameLink(path: string, linkTarget: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink() && (await readlink(path)) === linkTarget;
  } catch {
    return false;
  }
}

/** Hash of a file's current content, `'absent'`, or `'unknown'` when it cannot be read as a regular file. */
async function currentHash(path: string): Promise<string> {
  // On Windows a just-renamed file can be briefly locked by antivirus or the indexer; a transient read error must
  // not be mistaken for an external change, so retry it with the same bounded backoff as `rename`.
  for (let attempt = 1; ; attempt++) {
    try {
      const file = await readRegular(path);
      return file ? sha(file.bytes) : 'absent';
    } catch (error) {
      const transient = process.platform === 'win32' && TRANSIENT_WIN32.has(errno(error) ?? '');
      if (!transient || attempt >= RENAME_ATTEMPTS) return 'unknown';
      await new Promise<void>((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
}

/** Wraps a `read` callback so the content hash seen by the planner is recorded per normalized path. */
export function recordBaseline(
  root: string,
  read: (path: string) => Uint8Array | undefined,
): { read: (path: string) => Uint8Array | undefined; baseline: Map<string, string> } {
  const baseline = new Map<string, string>();
  return {
    baseline,
    read(path) {
      const bytes = read(path);
      const key = normalizePath(root, path);
      if (!baseline.has(key)) baseline.set(key, bytes === undefined ? 'absent' : sha(bytes));
      return bytes;
    },
  };
}

interface Resolved {
  path: string;
  abs: string;
  resolved: string;
  exists: boolean;
  linkTarget: string | null;
  mode: number | null;
  prev: Buffer | undefined;
  missingDirs: string[];
}

/** Validates one target and resolves the path that will actually be written. */
/**
 * A replacement (rename) ignores the file's own permissions, so the old "read-only target fails" behavior has to
 * be enforced explicitly: refuse when the owner write bit is clear. The mode bit (not `access(W_OK)`) is used on
 * purpose: it also holds for root and maps the Windows read-only attribute. Deletes keep the old behavior
 * (`rm(force)` removed read-only files), so only writes are checked.
 */
function assertWritable(path: string, mode: number) {
  if ((mode & 0o200) === 0) throw new FokerError('FKR-INP-001', `${path}: archivo de solo lectura; no se reemplaza`);
}

async function resolveTarget(root: string, rootReal: string, rawPath: string, isDelete: boolean): Promise<Resolved> {
  const path = normalizePath(root, rawPath);
  const abs = join(root, path);
  // Deepest existing ancestor of the parent must resolve inside the root.
  let ancestor = dirname(abs);
  const missing: string[] = [];
  let ancestorReal: string | undefined;
  while (ancestorReal === undefined) {
    try {
      ancestorReal = await realpath(ancestor);
    } catch (error) {
      if (errno(error) !== 'ENOENT' && errno(error) !== 'ENOTDIR') throw error;
      missing.unshift(ancestor);
      const parent = dirname(ancestor);
      if (parent === ancestor) throw new FokerError('FKR-INP-001', `${path}: ruta no válida`);
      ancestor = parent;
    }
  }
  if (!inside(rootReal, ancestorReal))
    throw new FokerError('FKR-INP-001', `${path}: el directorio resuelve fuera de la raíz del proyecto`);
  const parentReal = join(ancestorReal, ...missing.map((dir) => basename(dir)));
  let info: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    info = await lstat(abs);
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error;
  }
  const base = { path, abs, missingDirs: missing };
  if (!info)
    return {
      ...base,
      resolved: join(parentReal, basename(abs)),
      exists: false,
      linkTarget: null,
      mode: null,
      prev: undefined,
    };
  if (info.isSymbolicLink()) {
    if (isDelete) {
      const linkTarget = await readlink(abs);
      return { ...base, resolved: abs, exists: true, linkTarget, mode: null, prev: undefined };
    }
    let target: string;
    try {
      target = await realpath(abs);
    } catch {
      throw new FokerError('FKR-INP-001', `${path}: enlace simbólico roto; no se escribe`);
    }
    if (!inside(rootReal, target))
      throw new FokerError('FKR-INP-001', `${path}: el enlace simbólico apunta fuera de la raíz del proyecto`);
    const file = await readRegular(target);
    if (!file) throw new FokerError('FKR-INP-001', `${path}: enlace simbólico roto; no se escribe`);
    assertWritable(path, file.mode);
    return { ...base, resolved: target, exists: true, linkTarget: null, mode: file.mode, prev: file.bytes };
  }
  if (!info.isFile()) throw new FokerError('FKR-INP-001', `${path}: no es un archivo regular`);
  const file = await readRegular(abs);
  if (!file)
    throw new FokerError('FKR-SYN-001', `${path}: desapareció durante la sincronización; vuelve a ejecutar foker sync`);
  if (!isDelete) assertWritable(path, file.mode);
  return {
    ...base,
    resolved: join(parentReal, basename(abs)),
    exists: true,
    linkTarget: null,
    mode: file.mode,
    prev: file.bytes,
  };
}

async function fsyncFile(handle: FileHandle, hooks: TxHooks | undefined) {
  if (hooks?.fsync !== false) await handle.sync();
}

async function writeNew(path: string, bytes: Uint8Array, mode: number | null, hooks: TxHooks | undefined) {
  const handle = await open(path, 'wx');
  try {
    await handle.writeFile(bytes);
    if (mode !== null && process.platform !== 'win32') await handle.chmod(mode);
    await fsyncFile(handle, hooks);
  } finally {
    await handle.close();
  }
}

/** Atomic write of a small control file (journal, lock content). */
async function writeAtomic(path: string, text: string, hooks: TxHooks | undefined) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeNew(tmp, Buffer.from(text, 'utf8'), null, hooks);
  await renameRetry(tmp, path);
}

/** Injection seam for `renameWithRetry`; defaults are the real implementations. */
export interface RenameDeps {
  rename?: (from: string, to: string) => Promise<void>;
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => Promise<void>;
}
const RENAME_ATTEMPTS = 5;
const TRANSIENT_WIN32 = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * `rename` with a bounded retry for the transient errors Windows raises when another process (antivirus, indexer,
 * editor) briefly holds a handle on source or target. Linux and macOS never retry. Backoff is 25 ms times the
 * attempt number; after the last attempt the last error is rethrown. Non-transient codes are never retried.
 */
export async function renameWithRetry(from: string, to: string, deps: RenameDeps = {}): Promise<void> {
  const move = deps.rename ?? rename;
  const platform = deps.platform ?? process.platform;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      await move(from, to);
      return;
    } catch (error) {
      const transient = platform === 'win32' && TRANSIENT_WIN32.has(errno(error) ?? '');
      if (!transient || attempt >= RENAME_ATTEMPTS) throw error;
      await sleep(25 * attempt);
    }
  }
}

const renameRetry = (from: string, to: string) => renameWithRetry(from, to);

// Durability helpers. fsync of files is always on (unless a benchmark turns it off); directory fsync is
// best-effort and POSIX-only. See the module header for what this does and does not prove.
const IGNORED_DIR_FSYNC = new Set(['EISDIR', 'EPERM', 'EINVAL', 'ENOTSUP', 'EACCES', 'ENOENT']);

async function fsyncDir(dir: string, hooks: TxHooks | undefined) {
  if (process.platform === 'win32' || hooks?.fsync === false) return;
  let handle: FileHandle;
  try {
    handle = await open(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  } catch (error) {
    if (IGNORED_DIR_FSYNC.has(errno(error) ?? '')) return;
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!IGNORED_DIR_FSYNC.has(errno(error) ?? '')) throw error;
  } finally {
    await handle.close();
  }
}

/** One fsync per distinct directory. */
async function syncDirs(dirs: Iterable<string>, hooks: TxHooks | undefined) {
  await mapLimit([...new Set(dirs)], STAGE_CONCURRENCY, (dir) => fsyncDir(dir, hooks));
}

/** Directories whose entries this transaction created, replaced or moved (targets' parents and tombstones). */
function entryDirs(txdir: string, journal: Journal): string[] {
  return [join(txdir, journal.txid), ...journal.entries.map((entry) => dirname(entry.resolved))];
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>) {
  let next = 0;
  let failure: unknown;
  let failed = false;
  const worker = async () => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        await fn(items[index] as T, index);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw failure;
}

export interface RecoveryReport {
  recovered: boolean;
  /** Paths left untouched because their content was changed by someone else. */
  external: string[];
  /** Where the original content of each skipped path was preserved (relative to the project root). */
  preserved: string[];
}

/** Best-effort fsync of an existing regular file by path. */
async function fsyncPath(path: string) {
  try {
    const handle = await open(path, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {}
}

/**
 * Copies original content that rollback could not put back (its slot was taken or changed by someone else) to
 * `.foker/backups/sync-<txid>/<path>` so it survives the cleanup. Never overwrites: a collision gets a numeric
 * suffix. Returns the destination relative to the project root. Failure keeps the journal (caller's `failed`).
 */
async function preserveOriginal(
  txdir: string,
  rootReal: string,
  txid: string,
  entry: JournalEntry,
  source: string,
): Promise<string> {
  const root = dirname(dirname(txdir));
  const base = join(root, '.foker', 'backups', `sync-${txid}`, entry.path);
  await mkdir(dirname(base), { recursive: true });
  await assertParentInside(rootReal, base);
  const info = await lstat(source);
  for (let n = 0; ; n++) {
    const dest = n === 0 ? base : `${base}.${n}`;
    try {
      if (info.isSymbolicLink()) await symlink(await readlink(source), dest);
      else {
        await copyFile(source, dest, constants.COPYFILE_EXCL);
        await fsyncPath(dest);
      }
      await fsyncDir(dirname(dest), undefined);
      return relative(root, dest);
    } catch (error) {
      if (errno(error) !== 'EEXIST' || n >= 50) throw error;
    }
  }
}

/** Exact derived name of the staging file used to restore entry `index`. */
const restoreName = (journal: Journal, index: number) =>
  `${(journal.entries[index] as JournalEntry).resolved}.${journal.txid}.${index}.rst`;

/** Test-only marker: a hook throwing it simulates a kill, so cleanup of the staged file is skipped. */
export class InjectedStop extends Error {}

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

/**
 * Reverts the entries this run attempted, in reverse order. "Attempted" comes from filesystem evidence:
 * a write whose temporary still exists was not attempted (the temporary is removed); a delete is attempted
 * only if its tombstone exists. A journal still in `staging` never restores anything.
 * Returns paths it skipped because their content differs from what this run wrote, and failures.
 */
async function rollbackEntries(
  txdir: string,
  rootReal: string,
  journal: Journal,
  hooks: TxHooks | undefined,
): Promise<{ external: string[]; preserved: string[]; failed: { path: string; error: unknown }[] }> {
  const external: string[] = [];
  const preserved: string[] = [];
  const keep = async (entry: JournalEntry, source: string | null) => {
    external.push(entry.path);
    if (source) preserved.push(await preserveOriginal(txdir, rootReal, journal.txid, entry, source));
  };
  const failed: { path: string; error: unknown }[] = [];
  if (journal.state === 'staging') return { external, preserved, failed };
  for (let index = journal.entries.length - 1; index >= 0; index--) {
    const entry = journal.entries[index] as JournalEntry;
    try {
      await hooks?.beforeRollback?.(index, entry.path);
      await assertParentInside(rootReal, entry.resolved);
      if (entry.tomb !== null) {
        const tomb = join(txdir, entry.tomb);
        if (!(await exists(tomb))) continue; // never attempted
        if (await exists(entry.resolved)) {
          await keep(entry, tomb); // something else took the place of the deleted file: keep the original
        } else {
          await renameRetry(tomb, entry.resolved);
        }
        continue;
      }
      if (entry.tmp && (await exists(entry.tmp))) {
        continue; // staged but never renamed: not attempted. The temporary stays as evidence until the journal is gone
      }
      const ours = entry.newSha256 ?? 'absent';
      const now = await currentHash(entry.resolved);
      if (now !== ours) {
        // Already restored by an earlier recovery, or changed by someone else: never overwrite it.
        const before = entry.existedBefore ? entry.prevSha256 : 'absent';
        if (now !== before) await keep(entry, entry.bak ? join(txdir, entry.bak) : null);
        continue;
      }
      if (!entry.existedBefore) {
        await rm(entry.resolved, { force: true, maxRetries: 3, retryDelay: 25 });
      } else if (entry.bak) {
        const bytes = await readFile(join(txdir, entry.bak));
        // Restore staging uses its own derived name, never the `tmp` name that is the "not attempted" evidence.
        const rst = restoreName(journal, index);
        const stale = await lstat(rst).then(
          (info) => info,
          () => undefined,
        );
        if (stale) {
          if (!stale.isFile()) throw new Error(`${rst}: no es un archivo regular`);
          await unlink(rst); // leftover of an interrupted restore: disposable
        }
        await writeNew(rst, bytes, entry.mode, hooks);
        try {
          await hooks?.afterRestoreStage?.(index, entry.path);
          // Narrow the window: decide again immediately before the replacing rename.
          if ((await currentHash(entry.resolved)) !== ours) {
            await rm(rst, { force: true });
            await keep(entry, entry.bak ? join(txdir, entry.bak) : null);
            continue;
          }
          await renameRetry(rst, entry.resolved);
        } catch (error) {
          if (!(error instanceof InjectedStop)) await rm(rst, { force: true });
          throw error;
        }
      }
    } catch (error) {
      failed.push({ path: entry.path, error });
    }
  }
  return { external, preserved, failed };
}

/**
 * Removes the journal-named temporaries and the listed created directories (deepest first; non-empty or
 * symlinked ones are left alone). Only exact journal-derived names are deleted, and only while the parent chain
 * still resolves inside the real root.
 */
async function cleanup(journal: Journal, rootReal: string) {
  for (const [index, entry] of journal.entries.entries()) {
    if (!entry.tmp) continue;
    for (const name of [entry.tmp, restoreName(journal, index)]) {
      try {
        await assertParentInside(rootReal, name);
        if ((await lstat(name)).isFile()) await unlink(name);
      } catch {}
    }
  }
  const dirs = [...new Set(journal.entries.flatMap((entry) => entry.createdDirs))].sort((a, b) => b.length - a.length);
  for (const dir of dirs) {
    try {
      await assertParentInside(rootReal, dir);
      if ((await lstat(dir)).isDirectory()) await rmdir(dir);
    } catch {}
  }
}

/** Commit point first: without `journal.json` the transaction no longer exists; backups are best effort. */
async function removeJournal(txdir: string, journal: Journal, hooks: TxHooks | undefined) {
  // Make the replaced/restored entries durable (best effort) before the completion point.
  await syncDirs(entryDirs(txdir, journal), hooks);
  await hooks?.cleanupStep?.('journal');
  await rm(join(txdir, 'journal.json'), { force: true });
  // The journal is gone: this is the completion point. A failing directory fsync here must never surface as a
  // failure, or the caller would start a rollback that has no journal to recover from.
  await fsyncDir(txdir, hooks).catch(() => {});
}

async function removeBackups(txdir: string, journal: Journal, hooks: TxHooks | undefined) {
  try {
    await hooks?.cleanupStep?.('backups');
    await rm(join(txdir, journal.txid), { recursive: true, force: true });
  } catch {
    // Orphan backup directories without a journal are removed by the next recovery.
  }
}

/** Reverts an interrupted transaction found in `.foker/sync-tx`. The caller must hold the lock. */
async function recoverLocked(txdir: string, hooks?: TxHooks): Promise<RecoveryReport> {
  let journal: Journal;
  let text: string | undefined;
  try {
    text = await readFile(join(txdir, 'journal.json'), 'utf8');
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw unreadableJournal(error);
  }
  if (text === undefined) {
    // No journal at all: nothing was applied or it was already committed. Drop orphan backup directories and
    // tombstones but keep the lock directories.
    await removeOrphanArtifacts(txdir);
    return { recovered: false, external: [], preserved: [] };
  }
  const root = dirname(dirname(txdir));
  let rootReal: string;
  try {
    rootReal = await realpath(root);
    journal = validateJournal(JSON.parse(text), root, rootReal);
    // Lexical validation is not enough: recompute every target against the real filesystem.
    for (const entry of journal.entries) await verifyEntryTarget(root, rootReal, entry);
  } catch (error) {
    throw unreadableJournal(error);
  }
  const { external, preserved, failed } = await rollbackEntries(txdir, rootReal, journal, hooks);
  if (failed.length > 0)
    throw new FokerError(
      'FKR-SYN-002',
      `No se pudo revertir una sincronización interrumpida: ${failed.map((f) => f.path).join(', ')}; el diario queda en ${SYNC_TX_DIR}`,
      { cause: failed[0]?.error },
    );
  // Evidence (temporaries, tombstones, backups) is only deleted after the journal, the completion point.
  await removeJournal(txdir, journal, hooks);
  await cleanup(journal, rootReal);
  await removeBackups(txdir, journal, hooks);
  return { recovered: true, external, preserved };
}

const HEX64 = /^[0-9a-f]{64}$/;
const TXID = /^[a-z0-9]+-[0-9a-f]{8}$/;

/**
 * Validates every field of a parsed journal before any recovery action. The journal is untrusted input: its
 * paths drive deletes and renames. Throws a plain Error naming the first violation.
 */
function validateJournal(value: unknown, root: string, rootReal: string): Journal {
  function bad(why: string): never {
    throw new Error(`journal.json inválido: ${why}`);
  }
  const obj = (v: unknown, what: string): Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(what);
  const str = (v: unknown, what: string): string => (typeof v === 'string' && v.length > 0 ? v : bad(what));
  const strOrNull = (v: unknown, what: string): string | null => (v === null ? null : str(v, what));
  const hash = (v: unknown, what: string): string | null =>
    v === null ? null : typeof v === 'string' && HEX64.test(v) ? v : bad(what);
  const journal = obj(value, 'raíz');
  if (journal['version'] !== 1) bad('version');
  if (journal['state'] !== 'staging' && journal['state'] !== 'committing') bad('state');
  const txid = str(journal['txid'], 'txid');
  if (!TXID.test(txid)) bad('txid');
  const rawEntries = journal['entries'];
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) bad('entries');
  const paths = new Set<string>();
  const resolvedSet = new Set<string>();
  (rawEntries as unknown[]).forEach((raw, n) => {
    const e = obj(raw, `entrada ${n}`);
    const at = (field: string) => `entrada ${n}: ${field}`;
    const path = str(e['path'], at('path'));
    try {
      if (normalizePath(root, path) !== path) bad(at('path no normalizada'));
    } catch {
      bad(at('path fuera de la raíz'));
    }
    if (paths.has(path)) bad(at('path duplicado'));
    paths.add(path);
    const resolved = str(e['resolved'], at('resolved'));
    if (!isAbsolute(resolved) || !inside(rootReal, resolved) || resolved === rootReal)
      bad(at('resolved fuera de la raíz'));
    if (resolvedSet.has(resolved)) bad(at('resolved duplicado'));
    resolvedSet.add(resolved);
    if (typeof e['existedBefore'] !== 'boolean') bad(at('existedBefore'));
    strOrNull(e['linkTarget'], at('linkTarget'));
    const mode = e['mode'];
    if (mode !== null && !(Number.isInteger(mode) && (mode as number) >= 0 && (mode as number) <= 0o7777))
      bad(at('mode'));
    const prev = hash(e['prevSha256'], at('prevSha256'));
    const next = hash(e['newSha256'], at('newSha256'));
    const bak = strOrNull(e['bak'], at('bak'));
    const tmp = strOrNull(e['tmp'], at('tmp'));
    const tomb = strOrNull(e['tomb'], at('tomb'));
    const dirs = e['createdDirs'];
    if (!Array.isArray(dirs)) bad(at('createdDirs'));
    for (const dir of dirs as unknown[]) {
      const d = str(dir, at('createdDirs'));
      if (!isAbsolute(d) || !(inside(root, d) || inside(rootReal, d)) || d === root || d === rootReal)
        bad(at('createdDirs fuera de la raíz'));
      if (!join(root, path).startsWith(`${d}${sep}`)) bad(at('createdDirs no es ancestro del destino'));
    }
    if (next !== null) {
      // Write entry: temporary sibling of the target, no tombstone.
      if (!tmp || tomb !== null) bad(at('escritura sin tmp o con tomb'));
      if (tmp !== `${resolved}.${txid}.${n}.tmp`) bad(at('tmp no coincide con el nombre derivado'));
      if (e['existedBefore']) {
        if (!prev || bak !== `${txid}/${n}.bak` || typeof mode !== 'number')
          bad(at('escritura previa sin hash, bak o modo'));
      } else if (prev !== null || bak !== null) bad(at('archivo nuevo con estado previo'));
    } else {
      // Delete entry: tombstone inside the transaction directory, no temporary, no backup.
      if (tomb !== `${txid}/${n}.del` || tmp !== null || bak !== null || e['existedBefore'] !== true)
        bad(at('borrado inconsistente'));
    }
  });
  return value as Journal;
}

/** The real parent chain of `target` must stay inside the real root (no escaping symlink). */
async function assertParentInside(rootReal: string, target: string) {
  let dir = dirname(target);
  for (;;) {
    try {
      if (!inside(rootReal, await realpath(dir))) throw new Error(`${target}: el directorio resuelve fuera de la raíz`);
      return;
    } catch (error) {
      if (errno(error) !== 'ENOENT' && errno(error) !== 'ENOTDIR') throw error;
      const parent = dirname(dir);
      if (parent === dir) throw error;
      dir = parent;
    }
  }
}

/**
 * Recomputes the target of a journal entry from `entry.path` exactly like the apply path does and requires the
 * journaled `resolved` to be one of the legitimate results. Run before any recovery action.
 */
async function verifyEntryTarget(root: string, rootReal: string, entry: JournalEntry) {
  const path = normalizePath(root, entry.path);
  const abs = join(root, path);
  await assertParentInside(rootReal, abs);
  let ancestor = dirname(abs);
  const missing: string[] = [];
  let ancestorReal: string | undefined;
  while (ancestorReal === undefined) {
    try {
      ancestorReal = await realpath(ancestor);
    } catch (error) {
      if (errno(error) !== 'ENOENT' && errno(error) !== 'ENOTDIR') throw error;
      missing.unshift(ancestor);
      ancestor = dirname(ancestor);
    }
  }
  const candidates = new Set([join(ancestorReal, ...missing.map((dir) => basename(dir)), basename(abs)), abs]);
  const info = await lstat(abs).catch(() => undefined);
  if (info?.isSymbolicLink()) {
    const target = await realpath(abs).catch(() => undefined);
    if (target) candidates.add(target);
  }
  if (!candidates.has(entry.resolved))
    throw new Error(`${entry.path}: resolved no coincide con el destino recalculado`);
  for (const dir of entry.createdDirs) await assertParentInside(rootReal, join(dir, 'x'));
}

const ORPHAN_FILES = [
  /^lock\.stale\.[0-9a-f]{12}$/,
  /^lock\.takeover\.stale\.[0-9a-f]{12}$/,
  /^journal\.json\.\d+\.[0-9a-f]{8}\.tmp$/,
];

/**
 * Journal-free cleanup. Deletes only what this module creates, matched by anchored names: transaction
 * directories (txid name, containing only `<n>.bak` / `<n>.del` entries) and leftover stale lock or journal
 * temporaries. Anything else, including symlinks, is left alone and is never an error.
 */
async function removeOrphanArtifacts(txdir: string) {
  for (const entry of await readdir(txdir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isSymbolicLink()) continue;
    const path = join(txdir, entry.name);
    if (entry.isDirectory() && TXID.test(entry.name)) {
      const inner = await readdir(path, { withFileTypes: true }).catch(() => undefined);
      if (inner?.every((item) => !item.isDirectory() && /^\d+\.(bak|del)$/.test(item.name)))
        await rm(path, { recursive: true, force: true }).catch(() => {});
    } else if (ORPHAN_FILES.some((pattern) => pattern.test(entry.name))) {
      // Stale lock directories and journal temporaries are ours by name; `rm` never follows symlinks.
      await rm(path, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** A present but unusable journal is evidence we must not destroy: stop and let a human decide. */
const unreadableJournal = (cause: unknown) =>
  new FokerError(
    'FKR-SYN-002',
    `El diario de sincronización está ilegible o es inválido y no se modificó nada; inspecciona ${SYNC_TX_DIR}/ y bórralo manualmente tras revisarlo`,
    { cause },
  );

async function prepareTxDir(root: string, rootReal: string): Promise<string> {
  const txdir = join(root, SYNC_TX_DIR);
  await mkdir(txdir, { recursive: true });
  if (!inside(rootReal, await realpath(txdir)))
    throw new FokerError('FKR-INP-001', `${SYNC_TX_DIR}: resuelve fuera de la raíz del proyecto`);
  return txdir;
}

const busy = () =>
  new FokerError('FKR-SYN-002', 'Otra sincronización está en curso; vuelve a intentarlo en unos segundos');

async function readOwner(lockDir: string): Promise<LockInfo | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8')) as Partial<LockInfo>;
    if (typeof parsed.pid === 'number' && typeof parsed.txid === 'string' && typeof parsed.startedAt === 'number')
      return parsed as LockInfo;
  } catch {}
  return undefined;
}

/** True when the lock directory may be taken over: dead or reused owner or an abandoned half-created lock. */
async function lockIsStale(lockDir: string): Promise<boolean> {
  const owner = await readOwner(lockDir);
  if (owner) return processEnded(owner);
  try {
    return Date.now() - (await lstat(lockDir)).mtimeMs >= LOCK_CREATING_MS;
  } catch {
    return true; // vanished meanwhile: just retry
  }
}

/**
 * Removes a stale lock. Takeovers are serialized by a second mutex directory; under it the staleness decision
 * is repeated, and after renaming the lock away its owner is verified: if it is not the one inspected, a live
 * lock was grabbed by mistake, so it is put back and the caller reports busy.
 */
async function takeOver(txdir: string, lockDir: string, hooks: TxHooks | undefined) {
  const mutex = join(txdir, TAKEOVER_NAME);
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      await mkdir(mutex);
      break;
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
      const age = await lstat(mutex).then(
        (info) => Date.now() - info.mtimeMs,
        () => 0,
      );
      if (age >= LOCK_CREATING_MS) {
        const aside = `${mutex}.stale.${randomBytes(6).toString('hex')}`;
        await rename(mutex, aside).then(
          () => rm(aside, { recursive: true, force: true }),
          () => {},
        );
      } else if (Date.now() >= deadline) throw busy();
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    const inspected = await readOwner(lockDir);
    if (!(await lockIsStale(lockDir))) throw busy();
    await hooks?.beforeTakeoverRename?.();
    const aside = `${lockDir}.stale.${randomBytes(6).toString('hex')}`;
    try {
      await rename(lockDir, aside);
    } catch (error) {
      if (errno(error) === 'ENOENT') return; // already gone: the caller retries mkdir
      throw error;
    }
    const moved = await readOwner(aside);
    if (moved?.txid !== inspected?.txid) {
      // Not the lock we inspected: restore it if its slot is still free and report busy either way.
      await rename(aside, lockDir).catch(() => {});
      throw busy();
    }
    await rm(aside, { recursive: true, force: true });
  } finally {
    await rm(mutex, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Takes the exclusive lock (atomic rename), recovering an interrupted transaction first when the previous
 * owner is gone. A stale lock is removed by renaming it away first, so only one contender can win the takeover.
 */
async function acquireLock(root: string, rootReal: string, txid: string, hooks?: TxHooks) {
  let txdir = await prepareTxDir(root, rootReal);
  for (let attempt = 0; attempt < 8; attempt++) {
    const lockDir = join(txdir, LOCK_NAME);
    const staged = join(txdir, `lock.stale.${randomBytes(6).toString('hex')}`);
    try {
      await mkdir(staged);
      await writeFile(
        join(staged, 'owner.json'),
        JSON.stringify({ ...processIdentity(), txid, startedAt: Date.now() } satisfies LockInfo),
      );
      if (
        await lstat(lockDir).then(
          () => true,
          () => false,
        )
      ) {
        if (!(await lockIsStale(lockDir))) throw busy();
        await takeOver(txdir, lockDir, hooks);
        continue;
      }
      await hooks?.beforeLockPublish?.(staged, lockDir);
      await rename(staged, lockDir);
      // Another sync may have cleaned the staged directory, an orphan by its name, just before the rename.
      if ((await readOwner(lockDir))?.txid !== txid) {
        await rmdir(lockDir).catch(() => {}); // only an empty one: never the lock of somebody else
        continue;
      }
    } catch (error) {
      if (errno(error) === 'ENOENT') {
        txdir = await prepareTxDir(root, rootReal); // the directory was removed by a finishing sync
        continue;
      }
      if (
        ['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(errno(error) ?? '') &&
        (await lstat(lockDir).then(
          () => true,
          () => false,
        ))
      ) {
        if (!(await lockIsStale(lockDir))) throw busy();
        await takeOver(txdir, lockDir, hooks);
        continue;
      }
      throw error;
    } finally {
      await rm(staged, { recursive: true, force: true }).catch(() => {});
    }
    try {
      const report = await recoverLocked(txdir, hooks);
      return { txdir, lockDir, txid, report };
    } catch (error) {
      await releaseLock(txdir, lockDir, txid);
      throw error;
    }
  }
  throw new FokerError('FKR-SYN-002', 'No se pudo obtener el bloqueo de sincronización');
}

/** Releases the lock only when its owner file still names this transaction. */
async function releaseLock(txdir: string, lockDir: string, txid: string) {
  const owner = await readOwner(lockDir);
  if (owner?.txid === txid) await rm(lockDir, { recursive: true, force: true }).catch(() => {});
  await rmdir(txdir).catch(() => {});
  // Remove `.foker` only when nothing else lives there (rmdir fails otherwise).
  await rmdir(dirname(txdir)).catch(() => {});
}

/** Spanish failure for paths a recovery had to leave alone; thrown after the journal is already gone. */
export function assertRecoveredCleanly(report: RecoveryReport): void {
  if (report.external.length > 0)
    throw new FokerError(
      'FKR-SYN-002',
      `Una sincronización anterior se interrumpió y se revirtió, salvo estos archivos que cambiaron después: ${report.external.join(', ')}${report.preserved.length ? `; copia conservada en ${report.preserved.join(', ')}` : ''}; revísalos y vuelve a ejecutar foker sync`,
    );
}

/** Reverts an interrupted sync, if any. No-op without a journal. Throws `FKR-SYN-002` if another sync is live. */
export async function recoverSyncTransaction(root: string, hooks?: TxHooks): Promise<RecoveryReport> {
  try {
    await lstat(join(root, SYNC_TX_DIR));
  } catch {
    return { recovered: false, external: [], preserved: [] };
  }
  const rootReal = await realpath(root);
  const lock = await acquireLock(root, rootReal, randomBytes(8).toString('hex'), hooks);
  await releaseLock(lock.txdir, lock.lockDir, lock.txid);
  return lock.report;
}

/**
 * Applies `writes` transactionally. `baseline` maps normalized paths to the sha256 of the content the plan was
 * computed from (or `'absent'`). Rethrows the original failure after a clean rollback.
 */
export async function applySyncTransaction(
  root: string,
  writes: PlannedWrite[],
  baseline: Map<string, string>,
  hooks?: TxHooks,
): Promise<{ external: string[] }> {
  if (writes.length === 0) return { external: (await recoverSyncTransaction(root, hooks)).external };
  const rootReal = await realpath(root);
  const txid = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const lock = await acquireLock(root, rootReal, txid, hooks);
  const { txdir, lockDir } = lock;
  let journal: Journal | undefined;
  let committed = false;
  try {
    assertRecoveredCleanly(lock.report);
    await hooks?.afterLock?.();
    // 1. Validate every target and compare with the baseline. Nothing is written yet.
    const resolved: Resolved[] = [];
    const seen = new Set<string>();
    for (const write of writes) {
      const target = await resolveTarget(root, rootReal, write.path, write.content === null);
      if (seen.has(target.resolved))
        throw new FokerError('FKR-INP-001', `${target.path}: dos destinos resuelven al mismo archivo`);
      seen.add(target.resolved);
      const expected = baseline.get(target.path);
      const actual = target.linkTarget !== null ? 'link' : target.prev ? sha(target.prev) : 'absent';
      if (expected !== undefined && target.linkTarget === null && expected !== actual)
        throw new FokerError(
          'FKR-SYN-001',
          `${target.path}: cambió durante la sincronización; vuelve a ejecutar foker sync`,
        );
      resolved.push(target);
    }
    // 2. Journal entries (deletes of absent targets are no-ops).
    const entries: { entry: JournalEntry; bytes: Uint8Array | null; prev: Buffer | undefined }[] = [];
    const claimed = new Set<string>();
    writes.forEach((write, i) => {
      const target = resolved[i] as Resolved;
      if (write.content === null && !target.exists) return;
      const bytes = write.content === null ? null : Buffer.from(write.content as string | Uint8Array);
      const missingDirs = target.missingDirs.filter((dir) => !claimed.has(dir));
      for (const dir of missingDirs) claimed.add(dir);
      const n = entries.length;
      entries.push({
        bytes,
        prev: target.prev,
        entry: {
          path: target.path,
          resolved: target.resolved,
          existedBefore: target.exists,
          linkTarget: target.linkTarget,
          mode: target.mode,
          prevSha256: target.prev ? sha(target.prev) : null,
          newSha256: bytes ? sha(bytes) : null,
          bak: target.prev && bytes ? `${txid}/${n}.bak` : null,
          tomb: bytes ? null : `${txid}/${n}.del`,
          tmp: bytes ? `${target.resolved}.${txid}.${n}.tmp` : null,
          createdDirs: missingDirs,
        },
      });
    });
    if (entries.length === 0) return { external: [] };
    journal = { version: 1, state: 'staging', txid, entries: entries.map((e) => e.entry) };
    // 3. Save previous contents, then publish the journal (it names every temp and backup).
    await mkdir(join(txdir, txid), { recursive: true });
    await mapLimit(entries, STAGE_CONCURRENCY, async ({ entry, prev }, index) => {
      await hooks?.beforeBackup?.(index, entry.path);
      if (entry.bak && prev) await writeNew(join(txdir, entry.bak), prev, null, hooks);
    });
    await writeAtomic(join(txdir, 'journal.json'), JSON.stringify(journal), hooks);
    await syncDirs([txdir, join(txdir, txid), dirname(txdir)], hooks);
    // 4. Stage all new contents next to their targets.
    for (const { entry } of entries) for (const dir of entry.createdDirs) await mkdir(dir).catch(mkdirExisting);
    await mapLimit(entries, STAGE_CONCURRENCY, async ({ entry, bytes }, index) => {
      await hooks?.beforeStage?.(index, entry.path);
      if (entry.tmp && bytes) await writeNew(entry.tmp, bytes, entry.mode, hooks);
    });
    await syncDirs(
      entries.flatMap(({ entry }) => [dirname(entry.resolved), ...entry.createdDirs.map((dir) => dirname(dir))]),
      hooks,
    );
    await hooks?.afterStaged?.();
    // 5. From here on targets may change: persist that fact before the first replacement.
    journal.state = 'committing';
    await writeAtomic(join(txdir, 'journal.json'), JSON.stringify(journal), hooks);
    await fsyncDir(txdir, hooks);
    // 6. Commit: compare, then replace, one target at a time.
    for (let index = 0; index < entries.length; index++) {
      const entry = (entries[index] as { entry: JournalEntry }).entry;
      await hooks?.beforeCommit?.(index, entry.path);
      const unchanged =
        entry.linkTarget === null
          ? (await currentHash(entry.resolved)) === (entry.prevSha256 ?? 'absent')
          : await isSameLink(entry.resolved, entry.linkTarget);
      if (!unchanged)
        throw new FokerError(
          'FKR-SYN-001',
          `${entry.path}: cambió durante la sincronización; vuelve a ejecutar foker sync`,
        );
      if (entry.tmp) await renameRetry(entry.tmp, entry.resolved);
      else if (entry.tomb) await renameRetry(entry.resolved, join(txdir, entry.tomb));
      await hooks?.afterCommit?.(index, entry.path);
    }
    await removeJournal(txdir, journal, hooks);
    committed = true;
    // Nothing to clean on success: every temporary was renamed and every created directory now holds a file.
    await removeBackups(txdir, journal, hooks);
    return { external: [] };
  } catch (error) {
    if (journal && !committed) {
      const { external, preserved, failed } = await rollbackEntries(txdir, rootReal, journal, hooks);
      if (failed.length > 0) {
        throw new FokerError(
          'FKR-SYN-002',
          `La sincronización falló y no se pudo revertir: ${failed.map((f) => f.path).join(', ')}; el diario queda en ${SYNC_TX_DIR} y se recupera en la próxima sincronización`,
          { cause: error },
        );
      }
      await removeJournal(txdir, journal, hooks);
      await cleanup(journal, rootReal);
      await removeBackups(txdir, journal, hooks);
      if (external.length > 0 && error instanceof Error)
        error.message = `${error.message} (no se restauraron porque su contenido difiere del escrito por esta ejecución: ${external.join(', ')}${preserved.length ? `; copia conservada en ${preserved.join(', ')}` : ''})`;
    }
    throw error;
  } finally {
    await releaseLock(txdir, lockDir, lock.txid);
  }
}

function mkdirExisting(error: unknown) {
  if (errno(error) !== 'EEXIST') throw error;
}
