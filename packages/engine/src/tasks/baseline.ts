import { readdir, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { FokerError, hashBytes, hashCanonicalJson, matchGlobs } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import type { TaskBaseline, TaskChange, TaskRecord } from '@foker/schemas';
import { loadConfig } from '../config.js';
import { type GitIgnored, gitDirtyFiles, gitIgnoredPaths, gitRead, gitSilent } from '../git.js';
import { currentEntry } from '../integrity/baseline-gate.js';
import { readBlobs } from '../integrity/environment.js';
import { gitRaw, splitZ } from '../integrity/git-io.js';
import { treeEntries } from '../integrity/snapshot.js';
import { pathInScope } from '../scope.js';
import { atomicJson } from './storage.js';
export interface BaselineSnapshot {
  snapshot: Record<string, string>;
  tree: Record<string, string>;
  mode?: 'git' | 'none';
  exclusions?: { files: string[]; directories: string[] };
  /** Mode and content of each path that was already changed; `tree` has no mode and leaves out generated folders. */
  dirty?: Record<string, string>;
}
export class BaselineTamperedError extends Error {
  constructor() {
    super('Baseline alterado o ilegible');
    this.name = 'BaselineTamperedError';
  }
}
const hash = (value: unknown) => hashCanonicalJson(JSON.stringify(value));
/**
 * Globs que un archivo ignorado debe seguir respetando (ADR-037 punto 1): rutas protegidas y
 * secretos. Se calculan con la política efectiva; si la configuración no se puede leer, los
 * valores por defecto bastan para que G2 siga viendo `.env` y `foker.config.yaml`.
 */
async function sensitiveGlobs(root: string, configPath?: string): Promise<string[]> {
  try {
    const loaded = await loadConfig(root, configPath ? { configPath } : {});
    return [...new Set([...loaded.policy.protected_paths, ...loaded.policy.secret_globs])];
  } catch {
    return [...new Set([...DEFAULT_POLICY.protected_paths, ...DEFAULT_POLICY.secret_globs])];
  }
}
/** Cachés y salidas que generan los propios checks o servidores de desarrollo; no son cambios de la tarea. */
const GENERATED = /(\.tsbuildinfo|^\.eslintcache|^next-env\.d\.ts)$/;
const GENERATED_DIRECTORIES = new Set(['.next', '.turbo', 'coverage', 'dist']);
/**
 * Recorre archivos regulares sin seguir enlaces; excluye estado interno y, con git disponible
 * (ADR-037), los ignorados salvo los que casan con rutas protegidas o globs de secretos.
 */
export async function treeSnapshot(
  root: string,
  exclusions?: GitIgnored | null,
  configPath?: string,
): Promise<Record<string, string>> {
  const ignored = exclusions === undefined ? await gitIgnoredPaths(root) : exclusions;
  const globs = await sensitiveGlobs(root, configPath);
  const tree: Record<string, string> = {};
  let count = 0;
  async function walk(directory: string, hidden = false) {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      if (['.git', '.foker', 'node_modules'].includes(entry.name)) continue;
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (
        (entry.isDirectory() ? GENERATED_DIRECTORIES.has(entry.name) : GENERATED.test(entry.name)) &&
        !matchGlobs(path, globs)
      )
        continue;
      if (entry.isDirectory()) {
        await walk(path, hidden || !!ignored?.directories.has(path));
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if ((hidden || ignored?.files.has(path)) && entry.name !== '.gitignore' && !matchGlobs(path, globs)) continue;
        if (count++ >= 50000) throw new FokerError('FKR-MAP-003', 'Baseline supera 50000 archivos');
        // La marca distingue un enlace de un archivo cuyos bytes sean iguales al destino.
        tree[path] = entry.isSymbolicLink()
          ? `symlink:${hashBytes(Buffer.from(await readlink(join(root, path))))}`
          : hashBytes(await readFile(join(root, path)));
      }
    }
  }
  await walk('');
  return tree;
}
/** Rutas de `dirty_files` que muestran `task begin` (CLI y MCP). */
export const BASELINE_DIRTY_SAMPLE = 20;
/**
 * ADR-030/ADR-049: proyección de presentación del baseline. Ordena, excluye segmentos node_modules y deja las
 * primeras rutas. Los contadores cuentan la lista original. El registro y el snapshot persistidos no cambian.
 */
export function projectBaseline(baseline: TaskBaseline): TaskBaseline & {
  dirty_files_total: number;
  dirty_files_truncated: boolean;
} {
  const dirty_files = baseline.dirty_files
    .filter((path) => !path.split('/').includes('node_modules'))
    .sort()
    .slice(0, BASELINE_DIRTY_SAMPLE);
  return {
    ...baseline,
    dirty_files,
    dirty_files_total: baseline.dirty_files.length,
    dirty_files_truncated: baseline.dirty_files.length > dirty_files.length,
  };
}
/** What Git holds for each path: its entry in HEAD and in the index, with the flags that hide a change from `git status`. */
async function heldByGit(root: string, paths: readonly string[]): Promise<Map<string, string>> {
  // Reading a partial clone never goes to the network.
  const read = async (args: string[]) => splitZ((await gitRaw(root, args, { env: { GIT_NO_LAZY_FETCH: '1' } })).stdout);
  const held = new Map<string, string>();
  // Only the paths that are asked for, and as many as every system admits in one command.
  for (let from = 0; from < paths.length; ) {
    const batch: string[] = [];
    for (let size = 0; from < paths.length && size < 16_000; from++) {
      batch.push(`:(literal)${paths[from]}`);
      size += (paths[from] as string).length * 2 + 16;
    }
    const [head, index] = await Promise.all([
      read(['ls-tree', '-z', 'HEAD', '--', ...batch]),
      read(['ls-files', '--stage', '-v', '-z', '--', ...batch]),
    ]);
    for (const [where, entries] of Object.entries({ head, index }))
      for (const entry of entries) {
        const tab = entry.indexOf('\t');
        const path = entry.slice(tab + 1);
        if (tab > 0) held.set(path, `${held.get(path) ?? ''} ${where} ${entry.slice(0, tab)}`);
      }
  }
  return held;
}
/**
 * What each path is, exactly: mode and content of the file, and what Git holds for it. Empty when it cannot be told (a
 * socket, a Git that does not answer): nothing is proven then. A few at a time: a person can have thousands.
 * @param gitRoot the project of the person, when `root` is a copy of it that has an index of its own
 */
export async function exactly(root: string, paths: readonly string[], gitRoot = root): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const held = await heldByGit(gitRoot, paths).catch(() => null);
  for (let from = 0; from < paths.length; from += 16)
    await Promise.all(
      paths.slice(from, from + 16).map(async (path) => {
        const inside = await currentEntry(gitRoot, path, 'sha256');
        const entry = inside?.mode === '160000' ? inside : await currentEntry(root, path, 'sha256');
        let file = !entry ? 'absent' : entry.mode === 'other' ? '' : `${entry.mode}:${entry.oid}`;
        // Of a repository inside this one: its commit and its index. The snapshot of the tree has its files.
        if (entry?.mode === '160000') {
          const index = await gitRaw(join(gitRoot, path), ['ls-files', '--stage', '-v', '-z']).catch(() => null);
          file = index ? `${file}:${hashBytes(index.stdout)}` : '';
        }
        out[path] = file && held ? `${file}${held.get(path) ?? ''}` : '';
      }),
    );
  return out;
}
export async function captureBaseline(
  root: string,
  id: string,
  paths: string[],
  configPath?: string,
): Promise<TaskBaseline> {
  const git_head = (await gitRead(root, ['rev-parse', 'HEAD']))?.trim() ?? null;
  const dirty_files = await gitDirtyFiles(root, true);
  const ignored = await gitIgnoredPaths(root);
  const tree = await treeSnapshot(root, ignored, configPath);
  const snapshot = Object.fromEntries(
    Object.entries(tree).filter(([path]) => pathInScope(path, paths) || dirty_files.includes(path)),
  );
  const baseline: BaselineSnapshot = {
    snapshot,
    tree,
    dirty: await exactly(root, dirty_files),
    mode: ignored ? 'git' : 'none',
    exclusions: { files: [...(ignored?.files ?? [])].sort(), directories: [...(ignored?.directories ?? [])].sort() },
  };
  await atomicJson(join(root, '.foker/tasks', `${id}.baseline.json`), baseline);
  return { git_head, dirty_files, snapshot_hash: hash(baseline) };
}
/**
 * Paths that were already changed at `begin` and are proven to be the same now. What cannot be proven is not in it: a
 * submodule, or a task that an earlier version began.
 */
export async function untouchedSinceBegin(root: string, task: TaskRecord, gitRoot = root): Promise<Set<string>> {
  const { dirty = {} } = await loadBaseline(root, task);
  const now = await exactly(root, task.baseline.dirty_files, gitRoot);
  return new Set(task.baseline.dirty_files.filter((path) => dirty[path] && dirty[path] === now[path]));
}
async function loadBaseline(root: string, task: TaskRecord): Promise<BaselineSnapshot> {
  let baseline: BaselineSnapshot;
  try {
    baseline = JSON.parse(
      await readFile(join(root, '.foker/tasks', `${task.task_id}.baseline.json`), 'utf8'),
    ) as BaselineSnapshot;
    if (
      !baseline?.snapshot ||
      !baseline.tree ||
      hash(baseline.mode === undefined ? { snapshot: baseline.snapshot, tree: baseline.tree } : baseline) !==
        task.baseline.snapshot_hash
    )
      throw new BaselineTamperedError();
  } catch {
    throw new BaselineTamperedError();
  }
  if (
    baseline.mode !== undefined &&
    (!['git', 'none'].includes(baseline.mode) ||
      !Array.isArray(baseline.exclusions?.files) ||
      !Array.isArray(baseline.exclusions?.directories))
  )
    throw new BaselineTamperedError();
  return baseline;
}
/**
 * What Git says that is not as in the commit of `begin`: in the disk, the index or a later commit. The snapshot of the
 * tree has contents only, so a version that is staged and not in the disk, a mode or a submodule are only seen here.
 */
export async function heldSinceBegin(gitRoot: string, task: TaskRecord): Promise<Set<string>> {
  const { git_head } = task.baseline;
  const held = new Set(await gitDirtyFiles(gitRoot, true));
  const args = ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', '--relative'];
  const committed = git_head ? await gitRead(gitRoot, [...args, git_head, 'HEAD', '--', '.']) : null;
  if (git_head && committed === null) throw gitSilent('git diff');
  for (const path of committed?.split('\0') ?? []) if (path) held.add(path);
  return held;
}
/** The changes that only Git shows, in files that were clean at `begin`. */
async function heldChanges(root: string, task: TaskRecord, known: Set<string>, configPath?: string) {
  const dirty = new Set(task.baseline.dirty_files);
  const globs = await sensitiveGlobs(root, configPath);
  const paths = [...(await heldSinceBegin(root, task))].filter((path) => {
    const names = path.split('/');
    if (dirty.has(path) || known.has(path) || names.some((n) => ['.git', '.foker', 'node_modules'].includes(n)))
      return false;
    // What a build writes is left out, as in the snapshot.
    const generated =
      names.slice(0, -1).some((n) => GENERATED_DIRECTORIES.has(n)) || GENERATED.test(names.at(-1) ?? '');
    return !generated || matchGlobs(path, globs);
  });
  if (!paths.length) return [];
  const { git_head } = task.baseline;
  const base = git_head ? await treeEntries(root, git_head) : new Map<string, { mode: string; oid: string }>();
  const index = await heldByGit(root, paths);
  const out: TaskChange[] = [];
  for (const path of paths) {
    const before = base.get(path);
    const now = await currentEntry(root, path, before && before.oid.length > 40 ? 'sha256' : 'sha1');
    // The files of a submodule are in the snapshot; the submodule itself changes when its commit does.
    const same = before && now?.mode === '160000' && now.oid === before.oid;
    if (same && !(index.get(path) ?? '').replaceAll(before.oid, '').match(/[0-9a-f]{40}/)) continue;
    out.push({ path, change: !before ? 'added' : now ? 'modified' : 'deleted' });
  }
  return out;
}
/**
 * The files of the repositories that are inside the project. A copy of the project does not hold them, so they would look
 * deleted: they are read where they are.
 */
async function insideRepositories(gitRoot: string, paths: Iterable<string>, configPath?: string) {
  const tree: Record<string, string> = {};
  const known = new Map<string, boolean>();
  const isRepository = async (path: string) => {
    if (!known.has(path))
      known.set(path, (await currentEntry(gitRoot, path, 'sha1').catch(() => null))?.mode === '160000');
    return known.get(path) === true;
  };
  const found = new Set<string>();
  for (const path of paths) {
    const names = path.split('/');
    for (let n = 1; n <= names.length; n++) {
      const folder = names.slice(0, n).join('/');
      if (!(await isRepository(folder))) continue;
      found.add(folder);
      break;
    }
  }
  const nothing: GitIgnored = { files: new Set(), directories: new Set() };
  for (const folder of found)
    for (const [path, hash] of Object.entries(await treeSnapshot(join(gitRoot, folder), nothing, configPath)))
      tree[`${folder}/${path}`] = hash;
  return tree;
}
/**
 * @param gitRoot the project of the person, when `root` is a copy of it
 * @param held also the changes that only Git shows
 */
export async function diffSinceBaseline(
  root: string,
  task: TaskRecord,
  configPath?: string,
  { gitRoot = root, held = true }: { gitRoot?: string; held?: boolean } = {},
): Promise<TaskChange[]> {
  const baseline = await loadBaseline(root, task);
  const ignored =
    baseline.mode === 'git'
      ? ((await gitIgnoredPaths(root)) ?? {
          files: new Set(baseline.exclusions?.files),
          directories: new Set(baseline.exclusions?.directories),
        })
      : null;
  const current = await treeSnapshot(root, ignored, configPath);
  if (gitRoot !== root) {
    const absent = Object.keys(baseline.tree).filter((path) => current[path] === undefined);
    const more = held && baseline.mode !== 'none' ? await heldSinceBegin(gitRoot, task) : [];
    Object.assign(current, await insideRepositories(gitRoot, [...absent, ...more], configPath));
  }
  const seen = [...new Set([...Object.keys(baseline.tree), ...Object.keys(current)])]
    .sort()
    .flatMap((path): TaskChange[] =>
      baseline.tree[path] === current[path]
        ? []
        : [
            {
              path,
              change:
                baseline.tree[path] === undefined ? 'added' : current[path] === undefined ? 'deleted' : 'modified',
            },
          ],
    );
  if (!held || baseline.mode === 'none') return seen;
  const more = await heldChanges(gitRoot, task, new Set(seen.map((c) => c.path)), configPath);
  return [...seen, ...more].sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * The versions of a file that Git holds, in the index or in a later commit, and that are neither the one of `begin` nor
 * the one in the disk. Nobody sees them in the project, and the next commit takes them.
 */
export async function hiddenVersions(
  root: string,
  gitRoot: string,
  task: Pick<TaskRecord, 'baseline'>,
  paths: readonly string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const { git_head } = task.baseline;
  if (!paths.length || !git_head) return out;
  const base = await treeEntries(gitRoot, git_head);
  const hidden: [string, string][] = [];
  for (const [path, entries] of await heldByGit(gitRoot, paths)) {
    const ids = new Set(
      [...entries.matchAll(/ (?:100\d{3}|120000) (?:blob )?([0-9a-f]{40,64})/g)].map((m) => m[1] as string),
    );
    ids.delete(base.get(path)?.oid ?? '');
    if (!ids.size) continue;
    const now = await currentEntry(root, path, git_head.length === 40 ? 'sha1' : 'sha256');
    for (const id of ids) {
      if (id === now?.oid || id === now?.lf) continue;
      hidden.push([path, id]);
    }
  }
  // All of them in one process: a commit of the task can have thousands.
  const blobs = hidden.length
    ? await readBlobs(
        gitRoot,
        hidden.map(([, id]) => id),
      )
    : new Map<string, Buffer>();
  for (const [path, id] of hidden)
    out.set(path, [...(out.get(path) ?? []), (blobs.get(id) as Buffer).toString('utf8')]);
  return out;
}

/** Files that were changed at `begin` and are not now: back as in the commit, or deleted when no commit has them. */
export async function lostWork(
  gitRoot: string,
  root: string,
  task: TaskRecord,
  there: ReadonlySet<string>,
  configPath?: string,
): Promise<{ back: string[]; deleted: TaskChange[] }> {
  const { snapshot, dirty = {} } = await loadBaseline(root, task);
  const { git_head, dirty_files } = task.baseline;
  const lost = dirty_files.filter((path) => !there.has(path) && dirty[path]);
  if (!lost.length) return { back: [], deleted: [] };
  const base = git_head ? await treeEntries(gitRoot, git_head) : new Map<string, unknown>();
  const ignored = await gitIgnoredPaths(gitRoot);
  const globs = await sensitiveGlobs(root, configPath);
  const back: string[] = [];
  const deleted: TaskChange[] = [];
  for (const path of lost) {
    if (base.has(path)) back.push(path);
    // Only what the snapshot had: what a build writes and removes is not work of a person.
    else if (snapshot[path] !== undefined && (!ignored?.files.has(path) || matchGlobs(path, globs)))
      deleted.push({ path, change: 'deleted' });
  }
  return { back, deleted };
}
