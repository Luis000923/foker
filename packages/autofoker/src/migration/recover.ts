import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicJson, FokerError } from '@foker/engine';
import { StateStore } from '../store.js';
import { addTasks } from '../tasks.js';
import {
  dirOf,
  hashTree,
  type Migration,
  readJson,
  save,
  type Verification,
  withCurrent,
  workspaceHash,
} from './run.js';

/**
 * States of the workspace that can be brought back, with or without Git. A checkpoint is a list of files with their
 * hashes and a copy of each content, stored once. Nothing is called restored before its content was read again and
 * compared. The original project is never touched, and no database is: only files of the workspace.
 */

const CHECKPOINT = /^CP-\d{3,15}$/;
/** The newest ones, plus the last one that was verified and the one that an unfinished restore needs. */
export const KEEP_CHECKPOINTS = 12;

export interface Checkpoint {
  schema_version: 1;
  id: string;
  at: string;
  label: string;
  reason: 'start' | 'manual' | 'verified' | 'progress' | 'before_restore';
  files: Record<string, string>;
  /** Files that could be run. Missing in Windows and in older checkpoints: then a file keeps the permission it has. */
  executable?: string[];
  /** Hash of `files`: a list that was cut or edited is not used. */
  tree: string;
  /** Increments that were finished then. */
  done: string[];
  verification: Verification | null;
}
export interface CheckpointInfo {
  id: string;
  at: string;
  label: string;
  reason: Checkpoint['reason'];
  files: number;
  verified: boolean;
  /** Why it cannot be used, or null. */
  problem: string | null;
}
interface Journal {
  schema_version: 1;
  target: string;
  saved: string;
}
export interface RestoreResult {
  checkpoint: string;
  /** State before the restore: the way back from it. */
  saved: string;
  written: number;
  removed: number;
  /** Files that somebody changed during the restore. They were left as they are. */
  conflicts: string[];
  /** Every file was read again and is the one of the checkpoint, and there is no other. */
  complete: boolean;
  /** Increments that were finished after the checkpoint: their work is not in the files any more. */
  undone: string[];
  tasks: string[];
}

const bad = (message: string) => new FokerError('FKR-INP-001', message);
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const treeOf = (files: Record<string, string>) =>
  sha(JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))));
const now = (clock?: () => number) => new Date((clock ?? Date.now)()).toISOString();
const store = (id: string) => `${dirOf(id)}/checkpoints`;
const blob = (home: string, id: string, hash: string) => join(home, store(id), 'content', hash.slice(0, 2), hash);
const journalPath = (id: string) => `${store(id)}/restore.json`;

/** Hash of what is at `path` now, read from the same file that was checked. It never follows a link or waits on a pipe. */
async function hashFile(path: string): Promise<string | null> {
  try {
    // Windows has neither flag: there the link is asked for after opening it.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(path, flags);
    try {
      if (!(await handle.stat()).isFile() || (await lstat(path)).isSymbolicLink()) return 'not a file';
      return sha(await handle.readFile());
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // A link to nothing is still something that is there.
      return (await lstat(path).catch(() => undefined)) ? 'not a file' : null;
    }
    if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENXIO') return 'not a file';
    throw error;
  }
}

/** Copies through a temporary file of the same folder tree and waits for the disk: a full disk is known here. */
async function copyDurable(from: string, to: string, expected: string, temporary: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  const part = join(temporary, `part-${randomUUID()}`);
  try {
    await copyFile(from, part, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const handle = await open(part, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    if ((await hashFile(part)) !== expected) throw new FokerError('FKR-INT-001', `${from} cambió mientras se copiaba`);
    await rename(part, to);
  } catch (error) {
    await rm(part, { force: true }).catch(() => {});
    throw error;
  }
}

async function names(home: string, id: string): Promise<string[]> {
  const list = await readdir(join(home, store(id))).catch(() => [] as string[]);
  return list
    .filter((n) => n.endsWith('.json') && CHECKPOINT.test(n.slice(0, -5)))
    .map((n) => n.slice(0, -5))
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
}

/** The checkpoint, or the reason why it cannot be used. Only the list is read here; the content, before a restore. */
async function load(home: string, id: string, name: string): Promise<Checkpoint | string> {
  try {
    const value = await readJson<Checkpoint>(home, `${store(id)}/${name}.json`);
    if (!value) return 'no existe';
    if (value.schema_version !== 1 || value.id !== name || typeof value.files !== 'object' || value.files === null)
      return 'formato no reconocido';
    return treeOf(value.files) === value.tree ? value : 'la lista de archivos no coincide con su huella';
  } catch {
    return 'JSON inválido';
  }
}

/** Contents that are missing or are not what their name says. */
async function damaged(home: string, id: string, checkpoint: Checkpoint): Promise<string[]> {
  const wrong: string[] = [];
  const checked = new Map<string, boolean>();
  for (const [path, hash] of Object.entries(checkpoint.files)) {
    if (!checked.has(hash))
      checked.set(hash, /^[0-9a-f]{64}$/.test(hash) && (await hashFile(blob(home, id, hash))) === hash);
    if (!checked.get(hash)) wrong.push(path);
  }
  return wrong;
}

const canRun = async (path: string) => (((await stat(path).catch(() => undefined))?.mode ?? 0) & 0o100) !== 0;

function workspaceOf(found: { migration: Migration; home: string; lost: boolean }): string {
  const place = found.migration.workspace;
  if (!place || found.lost || found.home !== place.path)
    throw bad(`${found.migration.id} no tiene carpeta de trabajo: usa --start`);
  return place.path;
}

/** Writes a checkpoint. The caller holds the lock of the workspace. Contents first and the list last, so a cut leaves
 * contents that nobody names, never a checkpoint without them. */
async function write(
  home: string,
  migration: Migration,
  label: string,
  reason: Checkpoint['reason'],
  clock?: () => number,
): Promise<Checkpoint> {
  const id = migration.id;
  // Parts that a cut left. Nobody else writes here: the caller holds the lock.
  await rm(join(home, store(id), 'content', 'tmp'), { recursive: true, force: true });
  const { files } = await hashTree(home);
  for (const [path, hash] of Object.entries(files)) {
    const target = blob(home, id, hash);
    // The same size with another content would be a damaged copy: it is written again.
    if (existsSync(target) && (await hashFile(target)) === hash) continue;
    await copyDurable(join(home, path), target, hash, join(home, store(id), 'content', 'tmp'));
  }
  const executable: string[] = [];
  if (process.platform !== 'win32')
    for (const path of Object.keys(files)) if (await canRun(join(home, path))) executable.push(path);
  const last = (await names(home, id)).at(-1);
  const state = await new StateStore(home).load().catch(() => undefined);
  const finished = new Set(state?.items.filter((i) => i.status === 'done').map((i) => i.id));
  const tree = treeOf(files);
  const checkpoint: Checkpoint = {
    schema_version: 1,
    id: `CP-${String(Number(last?.slice(3) ?? 0) + 1).padStart(3, '0')}`,
    at: now(clock),
    label: label.replace(/\s+/g, ' ').trim().slice(0, 120),
    reason,
    files,
    ...(process.platform === 'win32' ? {} : { executable }),
    tree,
    done: Object.entries(migration.workspace?.items ?? {}).flatMap(([increment, item]) =>
      finished.has(item) ? [increment] : [],
    ),
    verification: migration.verification,
  };
  await atomicJson(join(home, store(id), `${checkpoint.id}.json`), checkpoint);
  return checkpoint;
}

/** Drops the oldest checkpoints. A list goes before its contents, and a content goes only if no list names it. */
async function prune(home: string, id: string): Promise<void> {
  const list = await names(home, id);
  if (list.length <= KEEP_CHECKPOINTS) return;
  const journal = await readJson<Journal>(home, journalPath(id)).catch(() => undefined);
  const keep = new Set([...list.slice(-KEEP_CHECKPOINTS), journal?.target, journal?.saved]);
  const loaded = new Map<string, Checkpoint | string>();
  for (const name of list) loaded.set(name, await load(home, id, name));
  // One that cannot be read may still be recovered by a person, and its contents cannot be known.
  if ([...loaded.values()].some((c) => typeof c === 'string')) return;
  for (const reason of ['verified', 'progress']) {
    const last = list.findLast((n) => (loaded.get(n) as Checkpoint).reason === reason);
    if (last) keep.add(last);
  }
  for (const name of list) if (!keep.has(name)) await rm(join(home, store(id), `${name}.json`), { force: true });
  const used = new Set(
    list.filter((n) => keep.has(n)).flatMap((n) => Object.values((loaded.get(n) as Checkpoint).files)),
  );
  const content = join(home, store(id), 'content');
  for (const folder of await readdir(content).catch(() => [] as string[]))
    if (/^[0-9a-f]{2}$/.test(folder))
      for (const hash of await readdir(join(content, folder)))
        if (!used.has(hash)) await rm(join(content, folder, hash), { force: true });
}

export async function createCheckpoint(
  cwd: string,
  id: string | undefined,
  label: string,
  reason: Checkpoint['reason'] = 'manual',
  clock?: () => number,
): Promise<CheckpointInfo> {
  return withCurrent(cwd, id, async (found) => {
    const home = workspaceOf(found);
    if (await readJson<Journal>(home, journalPath(found.migration.id)))
      throw bad('Hay una restauración sin terminar: repite --restore antes de guardar otro punto');
    const checkpoint = await write(home, found.migration, label, reason, clock);
    await prune(home, found.migration.id);
    return info(checkpoint);
  });
}

const provenIn = (v: Verification | null | undefined): number =>
  v?.components.filter((c) => c.verdict === 'VERIFIED').length ?? 0;

/**
 * After a comparison: `verified` when nothing that was compared is wrong, and `progress` when some components fail but
 * more of them are proven than in any state saved before, so an interruption never costs work that was proven. Nothing is
 * saved when the files are no longer the ones that were compared: the proof would belong to other code.
 */
export async function checkpointVerification(
  cwd: string,
  id: string,
  clock?: () => number,
): Promise<CheckpointInfo | null> {
  return withCurrent(cwd, id, async (found) => {
    const home = workspaceOf(found);
    const v = found.migration.verification;
    if (!v || v.overall === 'NOT_TESTED') return null;
    if (await readJson<Journal>(home, journalPath(id))) return null;
    if ((await workspaceHash(home)).hash !== v.workspace_hash) return null;
    const failed = v.overall === 'FAILED';
    if (failed) {
      const proven = provenIn(v);
      const saved = await Promise.all((await names(home, id)).map((name) => load(home, id, name)));
      const best = Math.max(0, ...saved.map((c) => (typeof c === 'string' ? 0 : provenIn(c.verification))));
      if (proven <= best) return null;
    }
    const label = failed ? `progress: ${provenIn(v)}/${v.components.length} verified` : `verify: ${v.overall}`;
    const checkpoint = await write(home, found.migration, label, failed ? 'progress' : 'verified', clock);
    // An edit while it was being copied: the list may hold files that nobody compared.
    if ((await workspaceHash(home)).hash !== v.workspace_hash) {
      await rm(join(home, store(id), `${checkpoint.id}.json`), { force: true });
      return null;
    }
    await prune(home, id);
    return info(checkpoint);
  });
}

const info = (c: Checkpoint): CheckpointInfo => ({
  id: c.id,
  at: c.at,
  label: c.label,
  reason: c.reason,
  files: Object.keys(c.files).length,
  verified: c.reason === 'verified',
  problem: null,
});

export async function listCheckpoints(
  home: string,
  id: string,
): Promise<{ list: CheckpointInfo[]; pending: string | null }> {
  const list: CheckpointInfo[] = [];
  for (const name of await names(home, id)) {
    const c = await load(home, id, name);
    list.push(
      typeof c === 'string'
        ? { id: name, at: '', label: '', reason: 'manual', files: 0, verified: false, problem: c }
        : info(c),
    );
  }
  const journal = await readJson<Journal>(home, journalPath(id)).catch(() => undefined);
  return { list, pending: journal?.target ?? null };
}

/**
 * Brings the workspace back to a checkpoint. What is there now is saved first. Repeating it after an interruption
 * finishes it, and a file that is neither the one saved nor the one wanted belongs to somebody else: it is not touched.
 */
export async function restoreCheckpoint(
  cwd: string,
  id: string | undefined,
  name: string,
  clock?: () => number,
): Promise<RestoreResult> {
  return withCurrent(cwd, id, async (found) => {
    const { migration } = found;
    const home = workspaceOf(found);
    if (migration.stage !== 'started') throw bad(`${migration.id} no está en marcha`);
    if (!CHECKPOINT.test(name)) throw bad(`Punto no válido: ${name.slice(0, 40)} (CP-001)`);
    const journal = await readJson<Journal>(home, journalPath(migration.id));
    if (journal && journal.target !== name)
      throw bad(`Hay una restauración sin terminar a ${journal.target}: repite --restore ${journal.target}`);
    const wanted = await load(home, migration.id, name);
    if (typeof wanted === 'string') throw new FokerError('FKR-INT-001', `${name}: ${wanted}. No se ha cambiado nada`);
    const broken = await damaged(home, migration.id, wanted);
    if (broken.length)
      throw new FokerError(
        'FKR-INT-001',
        `${name}: falta el contenido de ${broken.slice(0, 5).join(', ')} o está dañado. No se ha cambiado nada`,
      );
    let saved: Checkpoint;
    // Files whose state before the restore cannot be given back: they are never replaced.
    const gone = new Set<string>();
    if (journal) {
      const before = await load(home, migration.id, journal.saved);
      if (typeof before === 'string') throw new FokerError('FKR-INT-001', `${journal.saved}: ${before}`);
      saved = before;
      // The way back may have been damaged since the cut. What is still in its file is saved again before it is replaced.
      for (const path of await damaged(home, migration.id, saved)) {
        const hash = saved.files[path] as string;
        if ((await hashFile(join(home, path))) !== hash) {
          gone.add(path);
          continue;
        }
        const parts = join(home, store(migration.id), 'content', 'tmp');
        await copyDurable(join(home, path), blob(home, migration.id, hash), hash, parts);
      }
    } else {
      saved = await write(home, migration, `before ${name}`, 'before_restore', clock);
      const value: Journal = { schema_version: 1, target: name, saved: saved.id };
      await atomicJson(join(home, journalPath(migration.id)), value);
    }
    const conflicts: string[] = [];
    let written = 0;
    let removed = 0;
    const temporary = join(home, '.foker', 'restore');
    for (const [path, hash] of Object.entries(wanted.files)) {
      const current = await hashFile(join(home, path));
      if (current === hash) continue;
      if (current !== null && (current !== saved.files[path] || gone.has(path))) {
        conflicts.push(path);
        continue;
      }
      const mode = current === null ? undefined : (await stat(join(home, path))).mode;
      await copyDurable(blob(home, migration.id, hash), join(home, path), hash, temporary);
      if (mode !== undefined && process.platform !== 'win32') await chmod(join(home, path), mode & 0o777);
      written++;
    }
    for (const [path, hash] of Object.entries(saved.files)) {
      if (wanted.files[path] !== undefined) continue;
      const current = await hashFile(join(home, path));
      if (current === null) continue;
      if (current !== hash || gone.has(path)) {
        conflicts.push(path);
        continue;
      }
      await rm(join(home, path));
      removed++;
      // Folders that became empty. One with anything else inside stays.
      for (let dir = dirname(path); dir !== '.'; dir = dirname(dir))
        if (
          !(await rmdir(join(home, dir)).then(
            () => true,
            () => false,
          ))
        )
          break;
    }
    // The same content can belong to a file that runs and to one that does not, so the permission is not in the hash.
    if (wanted.executable && process.platform !== 'win32') {
      const run = new Set(wanted.executable);
      for (const path of Object.keys(wanted.files)) {
        const full = join(home, path);
        if (conflicts.includes(path) || (await canRun(full)) === run.has(path)) continue;
        const mode = (await stat(full)).mode & 0o777;
        await chmod(full, run.has(path) ? mode | 0o100 | ((mode & 0o444) >> 2) : mode & 0o666);
      }
    }
    const { files } = await hashTree(home);
    const different = [...new Set([...Object.keys(files), ...Object.keys(wanted.files)])].filter(
      (p) => files[p] !== wanted.files[p],
    );
    const complete = different.length === 0;
    migration.verification = complete ? wanted.verification : null;
    await save(home, migration, clock);
    const undone = saved.done.filter((x) => !wanted.done.includes(x));
    // The ledger keeps what was done and validated; what is missing now is work again, as new tasks. They are written
    // before the journal goes: a cut between the two would leave work that is called finished and is not in the files.
    const tasks = undone.length ? await redo(home, migration, undone, wanted.id, saved.id, clock) : [];
    // Without the journal the restore is over. With a conflict it is over too: repeating it would find the same.
    await rm(join(home, journalPath(migration.id)), { force: true });
    await rm(temporary, { recursive: true, force: true });
    await prune(home, migration.id);
    return {
      checkpoint: name,
      saved: saved.id,
      written,
      removed,
      conflicts: [...new Set([...conflicts, ...different])].sort(),
      complete,
      undone,
      tasks,
    };
  });
}

/** Tasks that do again what a restore took away. Their title names both checkpoints, so repeating it adds none. */
async function redo(
  home: string,
  migration: Migration,
  undone: readonly string[],
  wanted: string,
  saved: string,
  clock?: () => number,
): Promise<string[]> {
  const result = await addTasks(
    home,
    migration.plan.increments
      .filter((i) => undone.includes(i.id))
      .map((i) => ({
        title: `${migration.id} redo ${i.id} after ${saved}: ${i.title}`,
        description: `The files went back to ${wanted}. ${saved} holds what there was.`,
        agent: i.agent,
        skills: i.skills,
        acceptance: i.acceptance,
      })),
    { defaultScope: ['**'], ...(clock ? { clock } : {}) },
  );
  return [...result.added.map((t) => t.id), ...result.skipped.flatMap((t) => t.duplicate_of ?? [])];
}
