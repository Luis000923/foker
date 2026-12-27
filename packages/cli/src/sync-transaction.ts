/**
 * Journaled, rollback-capable application of a sync plan (SEC-004).
 *
 * What it does:
 * - Every target is validated (inside the root, regular file or absent) and compared with the content the plan
 *   was computed from BEFORE anything is touched. A mismatch aborts with zero changes.
 * - The journal is published and all new contents are staged as temporary siblings (`<target>.<txid>.<n>.tmp`) BEFORE
 *   the first target changes, so staging errors (ENOSPC, EACCES) change nothing. A failure in the state `staging` only
 *   removes temporaries and created directories.
 * - No step replaces an existing name. Each target is compared, moved aside (`….old`), and the new file takes the free
 *   name with a hard link, which fails if somebody took it; then what was moved is compared. An editor or an agent does
 *   not take Foker's lock, and no comparison can close the window before a `rename`, so the window is made harmless
 *   instead: an edit that lands in it is moved, not overwritten, and the run is undone with that edit in its place.
 * - Rollback takes the same steps in the other direction: the new content is moved aside (`….new`), compared, and the
 *   previous file takes the free name. A name that holds somebody else's content is left alone and reported, and the
 *   previous content is kept in `.foker/backups/sync-<txid>/<path>`.
 * - The state `committed` in the journal (one atomic rename) is the commit point. Every moved file is compared right
 *   before it, and once more before it is removed: one that a program changed through a handle it still had open is
 *   kept in the backups and named in a warning.
 * - The journal survives a crash. The next non-dry-run sync (or `recoverSyncTransaction`) finishes a decided
 *   transaction and undoes an undecided one, idempotently. Which entries were attempted is decided from filesystem
 *   evidence, with no per-entry fsync: the previous file was moved aside, or the temporary of a new file is gone or is
 *   the target itself. Entries that were not attempted are never touched. The journal is removed last.
 * - Journals of version 1 (0.1.6-beta.4 and older: copies and tombstones inside the transaction directory) are still
 *   recovered, with the same rules. Older versions refuse a journal of version 2 and leave it untouched.
 * - The journal is untrusted input. Besides field validation, recovery recomputes every target from its `path`
 *   against the real filesystem (the real parent chain must stay inside the real root and `resolved` must match),
 *   temporaries must equal `<resolved>.<txid>.<index>.tmp` exactly, and the parent chain is re-checked before each
 *   mutating operation. Only exact journal-derived names are ever deleted.
 * - A journal that exists but cannot be read or fully validated (every field, path and name pattern) is never discarded: recovery stops with FKR-SYN-002
 *   and leaves `.foker/sync-tx/` for manual inspection. Only an absent journal allows orphan cleanup.
 * - Syncs are serialized with the lock file of the engine (`acquireFileLock`): published complete, never taken from a live
 *   process, and removed after a crash by one process at a time. The lock directory of older versions is respected.
 *
 * Read-only targets: moving a file aside bypasses its permissions, so a write to a target whose owner
 * write bit is clear is refused up front (FKR-INP-001); deleting such a file keeps the old behavior.
 * New files get the process umask default (0o666 & ~umask); existing files keep their exact mode, also on restore.
 *
 * Durability, by failure class:
 * - Process termination (SIGKILL, crash, OOM): recovered. Demonstrated by tests that kill a real child process
 *   at three points (after staging, mid-commit, mid-rollback) and then recover to the exact previous tree.
 * - OS crash or power loss: NOT claimed. What is done: file contents (temporaries, journal, restore
 *   files) are fsynced before they are renamed; best-effort directory fsync (POSIX only, errors such as
 *   EINVAL/ENOTSUP/EPERM ignored) follows journal publication, staging, the commit renames and the restores,
 *   before the outcome is written in the journal, and after it.
 *   No test demonstrates ordering or persistence across a power cut; disks or filesystems with volatile write
 *   caches, or that ignore fsync, may reorder or lose writes, and a partially applied tree may then survive a
 *   journal that did not.
 *
 * What it does NOT guarantee:
 * - Atomicity across files comes from the journal and rollback, not from the filesystem. After a power loss or
 *   a kill mid-commit the tree is inconsistent until the next sync recovers it (when the journal survived).
 * - A program that opened a file before it was moved and writes to it between the last comparison and the removal
 *   loses that write: no portable system call removes a file only if nobody has it open.
 * - For an instant (two system calls) a target has no name. A program that opens it then finds no file.
 * - Without hard links (FAT, some network mounts) the new content takes the name with an exclusive copy: it still never
 *   replaces a file, but it is visible while it is written, and a kill in that copy is reported as a changed file.
 * - The lock is advisory. Foker 0.1.6-beta.7 and older take a lock file that is more than 30 seconds old for an
 *   abandoned one: do not run them at the same time as this version in one project.
 * - On Windows, `rename` of a file can fail while another process holds it open without sharing it; renames are
 *   retried a few times for EPERM/EBUSY/EACCES (`renameWithRetry`, unit-tested with injected failures and
 *   exercised for real only by the Windows CI job), after which the operation rolls back like any other failure.
 *   Other operations (removing a created file, tombstone removal) are not retried: a failure there keeps the
 *   journal for recovery.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  type FileHandle,
  link,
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
  stat,
  symlink,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  acquireFileLock,
  FokerError,
  type HeldLock,
  isSharingError,
  normalizePath,
  type ProcessIdentity,
  processEnded,
  removeAbandonedLockFiles,
} from '@foker/engine';
import { assertOpenedPathIsRegular, classifyFailedOpen, readHandleBounded } from './fs-bounded.js';

export const SYNC_TX_DIR = '.foker/sync-tx';
/** Upper bound for a file whose previous content must be saved. */
export const MAX_TX_FILE_BYTES = 16 * 1024 * 1024;
/** A lock directory of an older Foker without a readable owner file is "being created" until it is this old. */
const LOCK_CREATING_MS = 30 * 1000;
const STAGE_CONCURRENCY = 16;
const LOCK_NAME = 'lock';
/** Serializes the removal of an abandoned lock directory of an older Foker. */
const LEGACY_NAME = 'lock.legacy';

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
  /** Runs with the lock folder in place and before the lock is taken: another sync may remove the folder here. */
  beforeLock?: (txdir: string) => void | Promise<void>;
  /** Runs after an abandoned lock directory of an older Foker was recognized and before it is removed. */
  beforeLegacyRemoval?: () => void | Promise<void>;
  /** Called before each final step; a throw simulates an interruption there. */
  cleanupStep?: (step: 'journal' | 'backups') => void | Promise<void>;
  beforeStage?: (index: number, path: string) => void | Promise<void>;
  afterStaged?: () => void | Promise<void>;
  beforeCommit?: (index: number, path: string) => void | Promise<void>;
  /** Runs after the last comparison of a target and before its first rename: the window no comparison can close. */
  afterCompare?: (index: number, path: string) => void | Promise<void>;
  /** Runs with the previous content moved aside and the name still free. */
  afterDisplace?: (index: number, path: string) => void | Promise<void>;
  afterCommit?: (index: number, path: string) => void | Promise<void>;
  /** Runs in a rollback after the last comparison of a target and before its new content is moved aside. */
  beforeUndo?: (index: number, path: string) => void | Promise<void>;
  /** Runs in a rollback with the new content moved aside and the previous one not yet back. */
  beforeRestore?: (index: number, path: string) => void | Promise<void>;
  /** Runs after the commit point, before the previous contents are checked once more and removed. */
  afterCommitPoint?: () => void | Promise<void>;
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
  /** Version 1 only: copy of the previous content, relative to the transaction directory. */
  bak: string | null;
  tmp: string | null;
  /**
   * Where the previous file is moved before the new one takes its name; null for a new file. Version 2: absolute
   * path of a sibling of the target. Version 1: only deletes, relative to the transaction directory.
   */
  tomb: string | null;
  createdDirs: string[];
}

interface Journal {
  /** 1: journal of Foker 0.1.6-beta.4 and older, only recovered, never written. */
  version: 1 | 2;
  /**
   * `staging`: nothing was replaced yet. `committing`: targets may have been replaced. `committed` / `reverted`
   * (version 2): the outcome is decided and only leftovers remain to be removed.
   */
  state: 'staging' | 'committing' | 'committed' | 'reverted';
  txid: string;
  entries: JournalEntry[];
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
  /** Copies of content that has no place in the tree (relative to the project root). */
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

/** Errors of `link` that mean "no hard links here" (FAT, some network and FUSE mounts, another filesystem). */
const NO_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EACCES', 'UNKNOWN']);

/**
 * Gives the content of `source` the name `target` only if that name is free: fails with EEXIST otherwise and never
 * replaces anything. A hard link does it in one step and keeps the inode, so what a program still writes through an
 * open handle stays reachable. Where links do not exist, an exclusive copy does (visible while it is written).
 */
export async function placeExclusive(source: string, target: string, deps: { link?: typeof link } = {}) {
  const info = await lstat(source);
  if (info.isSymbolicLink()) return symlink(await readlink(source), target);
  if (!info.isFile()) {
    // Somebody put a directory in the place of the file. It has no links: only its own name can be given back.
    if (await exists(target)) throw Object.assign(new Error(`EEXIST: ${target}`), { code: 'EEXIST' });
    return renameRetry(source, target);
  }
  try {
    await (deps.link ?? link)(source, target);
  } catch (error) {
    if (!NO_LINK.has(errno(error) ?? '')) throw error;
    await copyFile(source, target, constants.COPYFILE_EXCL);
    if (process.platform !== 'win32') await chmod(target, info.mode & 0o7777);
    await fsyncPath(target);
  }
}

/** True when both names are the same file. */
async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = [await lstat(a, { bigint: true }), await lstat(b, { bigint: true })];
    return x.ino !== 0n && x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

/** True when `path` holds what the plan read for this target (`absent` for a new file). */
const isPrevious = async (path: string, entry: JournalEntry): Promise<boolean> =>
  entry.linkTarget !== null
    ? isSameLink(path, entry.linkTarget)
    : (await currentHash(path)) === (entry.prevSha256 ?? 'absent');

/** True when `path` holds what this run wrote for the target. */
const isNew = async (path: string, entry: JournalEntry): Promise<boolean> =>
  entry.newSha256 !== null && (await currentHash(path)) === entry.newSha256;

/**
 * Keeps content that has no place in the tree (its name was taken by somebody else) in
 * `.foker/backups/sync-<txid>/<path>`. Never overwrites: a collision gets a numeric suffix. Returns the destination
 * relative to the project root. A failure keeps the journal (caller's `failed`).
 */
async function preserve(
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
  for (let n = 0; ; n++) {
    const dest = n === 0 ? base : `${base}.${n}`;
    try {
      await placeExclusive(source, dest);
      await fsyncDir(dirname(dest), undefined);
      return relative(root, dest);
    } catch (error) {
      if (errno(error) !== 'EEXIST' || n >= 50) throw error;
    }
  }
}

/** Exact derived names a rollback uses: the new content moved aside, and (version 1) the staged restore. */
const asideName = (journal: Journal, index: number) =>
  `${(journal.entries[index] as JournalEntry).resolved}.${journal.txid}.${index}.new`;
const restoreName = (journal: Journal, index: number) =>
  `${(journal.entries[index] as JournalEntry).resolved}.${journal.txid}.${index}.rst`;

/** Where the previous file of an entry was moved, or null when the entry moves none. */
const displacedPath = (txdir: string, journal: Journal, entry: JournalEntry) =>
  entry.tomb === null ? null : journal.version === 1 ? join(txdir, entry.tomb) : entry.tomb;

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

/** Removes a file whose bytes are known. One that changed meanwhile is moved to the backups instead. */
async function discard(
  txdir: string,
  rootReal: string,
  journal: Journal,
  entry: JournalEntry,
  path: string,
  known: (path: string, entry: JournalEntry) => Promise<boolean>,
): Promise<string | null> {
  if (!(await exists(path))) return null;
  const kept =
    (await sameFile(path, entry.resolved)) || (await known(path, entry))
      ? null
      : await preserve(txdir, rootReal, journal.txid, entry, path);
  // A directory that took the place of a file was moved, not linked: its name is already gone.
  await rm(path, { force: true, maxRetries: 3, retryDelay: 25 });
  return kept;
}

/**
 * Reverts the entries this run attempted, in reverse order. "Attempted" comes from filesystem evidence: the previous
 * file was moved aside, or the temporary of a new file is gone or is the target itself. A journal still in `staging`
 * never restores anything. Like the commit, it never replaces a name: the new content is moved aside, compared, and
 * the previous one takes the free name. Returns the paths it left to somebody else's content, the copies it kept,
 * and the failures.
 */
async function rollbackEntries(
  txdir: string,
  rootReal: string,
  journal: Journal,
  hooks: TxHooks | undefined,
): Promise<{ external: string[]; preserved: string[]; failed: { path: string; error: unknown }[] }> {
  const external: string[] = [];
  const preserved: string[] = [];
  const failed: { path: string; error: unknown }[] = [];
  if (journal.state !== 'committing') return { external, preserved, failed };
  const legacy = journal.version === 1;
  const undo = async (index: number, entry: JournalEntry) => {
    const { resolved } = entry;
    const displaced = displacedPath(txdir, journal, entry);
    const backup = legacy && entry.bak ? join(txdir, entry.bak) : null;
    const store = async (source: string) => {
      preserved.push(await preserve(txdir, rootReal, journal.txid, entry, source));
      if (source !== backup) await rm(source, { force: true, maxRetries: 3, retryDelay: 25 });
    };
    // The name belongs to somebody else: leave it and keep the previous content apart.
    const yieldName = async () => {
      external.push(entry.path);
      const source = displaced ?? backup;
      if (source && (await exists(source))) await store(source);
    };
    if (entry.tmp) {
      const aside = asideName(journal, index);
      if (!(await exists(aside))) {
        const staged = await exists(entry.tmp);
        const attempted =
          displaced !== null ? await exists(displaced) : !staged || (!legacy && (await sameFile(entry.tmp, resolved)));
        if (!attempted) return;
        if (await exists(resolved)) {
          if (!(await isNew(resolved, entry))) {
            // Already restored by an earlier recovery, or changed by somebody else.
            if (!(entry.existedBefore && (await isPrevious(resolved, entry)))) await yieldName();
            return;
          }
          await hooks?.beforeUndo?.(index, entry.path);
          await renameRetry(resolved, aside).catch((error) => {
            if (errno(error) !== 'ENOENT') throw error;
          });
        } else if (!staged) {
          // Published and then deleted by somebody else.
          if (entry.existedBefore) await yieldName();
          return;
        }
      }
      if ((await exists(aside)) && !(await isNew(aside, entry))) {
        // An edit landed between the comparison and the rename: it gets its name back.
        try {
          await placeExclusive(aside, resolved);
          await rm(aside, { force: true });
        } catch (error) {
          if (errno(error) !== 'EEXIST') throw error;
          await store(aside);
        }
        await yieldName();
        return;
      }
      await hooks?.beforeRestore?.(index, entry.path);
    } else if (!displaced || !(await exists(displaced))) return; // a delete that was never attempted
    if (!entry.existedBefore) return;
    let source = displaced;
    if (!source) {
      if (!backup) return;
      source = restoreName(journal, index);
      await rm(source, { force: true }); // leftover of an interrupted restore
      await writeNew(source, await readFile(backup), entry.mode, hooks);
    }
    try {
      await placeExclusive(source, resolved);
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
      if (!(await sameFile(source, resolved)) && !(await isPrevious(resolved, entry))) await yieldName();
    }
  };
  for (let index = journal.entries.length - 1; index >= 0; index--) {
    const entry = journal.entries[index] as JournalEntry;
    try {
      await hooks?.beforeRollback?.(index, entry.path);
      await assertParentInside(rootReal, entry.resolved);
      await undo(index, entry);
    } catch (error) {
      failed.push({ path: entry.path, error });
    }
  }
  return { external, preserved, failed };
}

/**
 * The outcome is decided here, in one rename (version 2) or by removing the journal (version 1). Before it, a crash is
 * undone from the evidence on disk; after it, only leftovers remain.
 */
async function settle(txdir: string, journal: Journal, state: 'committed' | 'reverted', hooks: TxHooks | undefined) {
  // Make the renamed and restored entries durable (best effort) first.
  await syncDirs(
    journal.entries.map((entry) => dirname(entry.resolved)),
    hooks,
  );
  await hooks?.cleanupStep?.('journal');
  if (journal.version === 1) await rm(join(txdir, 'journal.json'), { force: true });
  else await writeAtomic(join(txdir, 'journal.json'), JSON.stringify({ ...journal, state }), hooks);
  journal.state = state;
  // Past the decision: a failing directory fsync must not look like a failed transaction.
  await fsyncDir(txdir, hooks).catch(() => {});
}

/**
 * Removes what a decided transaction left: the journal-named files and, after a rollback, the directories it created
 * (deepest first; non-empty or symlinked ones are left alone). Each file is compared once more before it goes, and one
 * that a program changed through a handle it had open is kept in the backups. Returns those copies. The journal goes
 * last, so an interrupted run is finished by the next sync.
 */
async function finish(
  txdir: string,
  rootReal: string,
  journal: Journal,
  hooks: TxHooks | undefined,
): Promise<string[]> {
  await hooks?.cleanupStep?.('backups');
  const kept: string[] = [];
  for (const [index, entry] of journal.entries.entries()) {
    await assertParentInside(rootReal, entry.resolved);
    const displaced = displacedPath(txdir, journal, entry);
    const files: [string | null, typeof isNew][] = [
      [displaced, isPrevious],
      [entry.tmp, isNew],
      [entry.tmp && asideName(journal, index), isNew],
      [entry.bak && restoreName(journal, index), isPrevious],
    ];
    for (const [path, known] of files) {
      // An interrupted staging leaves a partial temporary: its name is ours and nobody else's content.
      if (path && path === entry.tmp && journal.state !== 'committed') {
        await rm(path, { force: true, maxRetries: 3, retryDelay: 25 });
        continue;
      }
      const copy = path && (await discard(txdir, rootReal, journal, entry, path, known));
      if (copy) kept.push(copy);
    }
  }
  if (journal.state !== 'committed') {
    const dirs = [...new Set(journal.entries.flatMap((entry) => entry.createdDirs))];
    for (const dir of dirs.sort((a, b) => b.length - a.length)) {
      try {
        await assertParentInside(rootReal, dir);
        if ((await lstat(dir)).isDirectory()) await rmdir(dir);
      } catch {}
    }
  }
  if (journal.version === 1) await rm(join(txdir, journal.txid), { recursive: true, force: true }).catch(() => {});
  await rm(join(txdir, 'journal.json'), { force: true });
  await fsyncDir(txdir, hooks).catch(() => {});
  return kept;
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
  if (journal.state === 'committed')
    return { recovered: false, external: [], preserved: await finish(txdir, rootReal, journal, hooks) };
  const { external, preserved, failed } = await rollbackEntries(txdir, rootReal, journal, hooks);
  if (failed.length > 0)
    throw new FokerError(
      'FKR-SYN-002',
      `No se pudo revertir una sincronización interrumpida: ${failed.map((f) => f.path).join(', ')}; el diario queda en ${SYNC_TX_DIR}`,
      { cause: failed[0]?.error },
    );
  await settle(txdir, journal, 'reverted', hooks);
  preserved.push(...(await finish(txdir, rootReal, journal, hooks)));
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
  const version = journal['version'];
  if (version !== 1 && version !== 2) bad('version');
  const states = version === 1 ? ['staging', 'committing'] : ['staging', 'committing', 'committed', 'reverted'];
  if (!states.includes(journal['state'] as string)) bad('state');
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
    if (version === 2) {
      // Every previous file is moved to a derived sibling name; there are no backups.
      if (bak !== null) bad(at('bak'));
      if (tmp !== (next === null ? null : `${resolved}.${txid}.${n}.tmp`)) bad(at('tmp no coincide con el derivado'));
      if (tomb !== (e['existedBefore'] ? `${resolved}.${txid}.${n}.old` : null))
        bad(at('tomb no coincide con el derivado'));
      if (e['existedBefore']) {
        if (e['linkTarget'] === null ? !prev || typeof mode !== 'number' : prev !== null || next !== null)
          bad(at('archivo previo sin hash o modo'));
      } else if (prev !== null || next === null || e['linkTarget'] !== null) bad(at('archivo nuevo con estado previo'));
    } else if (next !== null) {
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

const JOURNAL_TMP = /^journal\.json\.\d+\.[0-9a-f]{8}\.tmp$/;
/** Lock directories of Foker 0.1.6-beta.7 and older, before and after they were published. */
const LEGACY_LOCKS = /^lock\.(?:takeover|(?:takeover\.)?stale\.[0-9a-f]{12})$/;

/**
 * Journal-free cleanup. Deletes only what this module creates, matched by anchored names: transaction
 * directories (txid name, containing only `<n>.bak` / `<n>.del` entries), journal temporaries, and what processes that
 * ended left around the lock. Anything else, including symlinks, is left alone and is never an error.
 *
 * A file or directory around the lock belongs to whoever is asking for it, not to the holder, so it is only deleted
 * when its owner ended.
 */
async function removeOrphanArtifacts(txdir: string) {
  await removeAbandonedLockFiles(join(txdir, LOCK_NAME));
  await removeAbandonedLockFiles(join(txdir, LEGACY_NAME));
  for (const entry of await readdir(txdir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isSymbolicLink()) continue;
    const path = join(txdir, entry.name);
    if (entry.isDirectory() && TXID.test(entry.name)) {
      const inner = await readdir(path, { withFileTypes: true }).catch(() => undefined);
      if (inner?.every((item) => !item.isDirectory() && /^\d+\.(bak|del)$/.test(item.name)))
        await rm(path, { recursive: true, force: true }).catch(() => {});
    } else if (JOURNAL_TMP.test(entry.name) || (LEGACY_LOCKS.test(entry.name) && (await legacyLockEnded(path)))) {
      // `rm` never follows symlinks.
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

const BUSY = 'Otra sincronización está en curso; vuelve a intentarlo en unos segundos';

/** Another sync removed the folder of the lock when it finished, between two steps of this one. */
class LockFolderGone extends Error {}

/** Names one directory, not a path: another directory created later with the same path has a different one. */
async function identity(dir: string): Promise<string | undefined> {
  try {
    const info = await stat(dir, { bigint: true });
    return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  } catch {
    return undefined;
  }
}

/**
 * Runs a step that needs `dir`. A finishing sync removes the empty folder at any moment, and what the system then
 * answers depends on it: ENOENT everywhere, and also EINVAL on macOS for a file created in a folder that is being
 * removed. The code of the error is therefore not the evidence. The folder is: when the one that was there before the
 * step is gone or is another one, the step lost a race; otherwise the error is what it says.
 */
async function whileFolder<T>(dir: string, step: () => Promise<T>): Promise<T> {
  const before = await identity(dir);
  if (before === undefined) {
    if ((await lstat(dir).catch(() => undefined))?.isSymbolicLink())
      throw new FokerError('FKR-INP-001', `${dir}: enlace simbólico roto`);
    throw new LockFolderGone();
  }
  try {
    return await step();
  } catch (error) {
    if (error instanceof LockFolderGone || (await identity(dir)) === before) throw error;
    throw new LockFolderGone(undefined, { cause: error });
  }
}

const mkdirOnce = (dir: string) => mkdir(dir).then(() => {}, mkdirExisting);

/** Removes the folders of the lock that are empty: rmdir fails otherwise. */
async function removeEmptyFolders(txdir: string) {
  await rmdir(txdir).catch(() => {});
  await rmdir(dirname(txdir)).catch(() => {});
}

interface LegacyLock extends ProcessIdentity {
  txid: string;
}

/** True when a lock directory of Foker 0.1.6-beta.7 or older has no live owner. */
async function legacyLockEnded(lockDir: string): Promise<boolean> {
  try {
    const owner = JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8')) as Partial<LegacyLock>;
    if (typeof owner.pid === 'number' && typeof owner.txid === 'string') return processEnded(owner as LegacyLock);
  } catch {}
  return lstat(lockDir).then(
    (info) => Date.now() - info.mtimeMs >= LOCK_CREATING_MS,
    () => false,
  );
}

/**
 * Older versions used a directory as the lock. A live one is respected. An abandoned one is removed by one process at
 * a time, which decides again once it is alone. An older Foker does not know that rule: if one runs at that very moment
 * its lock can be removed.
 */
async function removeLegacyLock(txdir: string, hooks: TxHooks | undefined) {
  const path = join(txdir, LOCK_NAME);
  const present = () =>
    lstat(path).then(
      (info) => info.isDirectory(),
      () => false,
    );
  if (!(await present())) return;
  if (!(await legacyLockEnded(path))) throw new FokerError('FKR-SYN-002', BUSY);
  await hooks?.beforeLegacyRemoval?.();
  const right = await acquireFileLock(join(txdir, LEGACY_NAME), { waitMs: 0, busy: BUSY });
  try {
    if (!(await present())) return;
    if (!(await legacyLockEnded(path))) throw new FokerError('FKR-SYN-002', BUSY);
    await rm(path, { recursive: true, force: true });
  } finally {
    await right.release().catch(() => {});
  }
}

/** One attempt to take the lock. Throws `LockFolderGone` when a finishing sync removed the folder meanwhile. */
async function tryLock(root: string, rootReal: string, hooks: TxHooks | undefined) {
  const txdir = join(root, SYNC_TX_DIR);
  await mkdirOnce(dirname(txdir));
  return whileFolder(dirname(txdir), async () => {
    await mkdirOnce(txdir);
    return whileFolder(txdir, async () => {
      if (!inside(rootReal, await realpath(txdir)))
        throw new FokerError('FKR-INP-001', `${SYNC_TX_DIR}: resuelve fuera de la raíz del proyecto`);
      await removeLegacyLock(txdir, hooks);
      await hooks?.beforeLock?.(txdir);
      return { txdir, held: await acquireFileLock(join(txdir, LOCK_NAME), { waitMs: 0, busy: BUSY }) };
    });
  });
}

/**
 * Takes the exclusive lock and recovers an interrupted transaction first. The lock is the one of the engine, whose
 * protocol `formal/core/FileLock.tla` checks; the folder around it is checked by `formal/core/SyncLock.tla`.
 */
async function acquireLock(root: string, rootReal: string, hooks?: TxHooks) {
  for (let attempt = 0; ; attempt++) {
    let lock: { txdir: string; held: HeldLock };
    try {
      lock = await tryLock(root, rootReal, hooks);
    } catch (error) {
      // On Windows a folder or a lock that is being deleted answers EPERM, EACCES or EBUSY for a moment.
      if ((error instanceof LockFolderGone || isSharingError(error)) && attempt < 50) {
        await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 15));
        continue;
      }
      await removeEmptyFolders(join(root, SYNC_TX_DIR));
      // The engine explains who has the lock.
      if (error instanceof LockFolderGone || (error instanceof FokerError && error.code === 'FKR-VAL-003'))
        throw new FokerError('FKR-SYN-002', error instanceof FokerError ? error.message : BUSY, { cause: error });
      throw error;
    }
    try {
      return { ...lock, report: await recoverLocked(lock.txdir, hooks) };
    } catch (error) {
      await releaseLock(lock);
      throw error;
    }
  }
}

/** Releases the lock, only while it is still ours, and removes `.foker` when nothing else lives there. */
async function releaseLock({ txdir, held }: { txdir: string; held: HeldLock }) {
  await held.release().catch(() => {});
  await removeEmptyFolders(txdir);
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
  const lock = await acquireLock(root, rootReal, hooks);
  await releaseLock(lock);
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
): Promise<{ preserved: string[] }> {
  if (writes.length === 0) return { preserved: (await recoverSyncTransaction(root, hooks)).preserved };
  const rootReal = await realpath(root);
  const txid = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const lock = await acquireLock(root, rootReal, hooks);
  const { txdir } = lock;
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
    const entries: { entry: JournalEntry; bytes: Uint8Array | null }[] = [];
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
        entry: {
          path: target.path,
          resolved: target.resolved,
          existedBefore: target.exists,
          linkTarget: target.linkTarget,
          mode: target.mode,
          prevSha256: target.prev ? sha(target.prev) : null,
          newSha256: bytes ? sha(bytes) : null,
          bak: null,
          tomb: target.exists ? `${target.resolved}.${txid}.${n}.old` : null,
          tmp: bytes ? `${target.resolved}.${txid}.${n}.tmp` : null,
          createdDirs: missingDirs,
        },
      });
    });
    if (entries.length === 0) return { preserved: lock.report.preserved };
    journal = { version: 2, state: 'staging', txid, entries: entries.map((e) => e.entry) };
    // 3. Publish the journal: it names every file that this run may leave behind.
    await writeAtomic(join(txdir, 'journal.json'), JSON.stringify(journal), hooks);
    await syncDirs([txdir, dirname(txdir)], hooks);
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
    // 6. Commit, one target at a time. No step replaces an existing name: the previous file is moved aside, the new
    // one takes the free name or fails, and what was moved is compared. A change that no comparison saw in time is
    // therefore still on disk, and the run is undone around it.
    const changed = (entry: JournalEntry, cause?: unknown) =>
      new FokerError('FKR-SYN-001', `${entry.path}: cambió durante la sincronización; vuelve a ejecutar foker sync`, {
        cause,
      });
    for (const [index, { entry }] of entries.entries()) {
      await hooks?.beforeCommit?.(index, entry.path);
      if (!(await isPrevious(entry.resolved, entry))) throw changed(entry);
      await hooks?.afterCompare?.(index, entry.path);
      if (entry.tomb) {
        try {
          await renameRetry(entry.resolved, entry.tomb);
        } catch (error) {
          throw errno(error) === 'ENOENT' ? changed(entry, error) : error;
        }
        await hooks?.afterDisplace?.(index, entry.path);
      }
      if (entry.tmp) {
        try {
          await placeExclusive(entry.tmp, entry.resolved);
        } catch (error) {
          throw errno(error) === 'EEXIST' ? changed(entry, error) : error;
        }
        await unlink(entry.tmp).catch(() => {}); // a second name of the target: `finish` removes it otherwise
      }
      if (entry.tomb && !(await isPrevious(entry.tomb, entry))) throw changed(entry);
      await hooks?.afterCommit?.(index, entry.path);
    }
    // A program that had a file open before it was moved writes to the moved file: look again before the commit point.
    for (const { entry } of entries) if (entry.tomb && !(await isPrevious(entry.tomb, entry))) throw changed(entry);
    await settle(txdir, journal, 'committed', hooks);
    committed = true;
    let preserved: string[] = [];
    try {
      await hooks?.afterCommitPoint?.();
      preserved = await finish(txdir, rootReal, journal, hooks);
    } catch {
      // Committed: the journal says so and the next sync removes what is left.
    }
    return { preserved: [...lock.report.preserved, ...preserved] };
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
      await settle(txdir, journal, 'reverted', hooks);
      preserved.push(...(await finish(txdir, rootReal, journal, hooks)));
      if (error instanceof Error && external.length > 0)
        error.message = `${error.message} (no se restauraron porque su contenido difiere del escrito por esta ejecución: ${external.join(', ')}${preserved.length ? `; copia conservada en ${preserved.join(', ')}` : ''})`;
      else if (error instanceof Error && preserved.length > 0)
        error.message = `${error.message} (copia conservada en ${preserved.join(', ')})`;
    }
    throw error;
  } finally {
    await releaseLock(lock);
  }
}

function mkdirExisting(error: unknown) {
  if (errno(error) !== 'EEXIST') throw error;
}
