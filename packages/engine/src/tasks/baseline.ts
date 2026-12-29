import { readdir, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { FokerError, hashBytes, hashCanonicalJson, matchGlobs } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import type { TaskBaseline, TaskChange, TaskRecord } from '@foker/schemas';
import { loadConfig } from '../config.js';
import { type GitIgnored, gitDirtyFiles, gitIgnoredPaths, gitRead } from '../git.js';
import { currentEntry } from '../integrity/baseline-gate.js';
import { gitRaw, splitZ } from '../integrity/git-io.js';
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
 * submodule, a socket, a Git that does not answer): nothing is proven then. A few at a time: a person can have thousands.
 * @param gitRoot the project of the person, when `root` is a copy of it that has an index of its own
 */
export async function exactly(root: string, paths: readonly string[], gitRoot = root): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const held = await heldByGit(gitRoot, paths).catch(() => null);
  for (let from = 0; from < paths.length; from += 16)
    await Promise.all(
      paths.slice(from, from + 16).map(async (path) => {
        const entry = await currentEntry(root, path, 'sha256');
        const file = !entry ? 'absent' : entry.mode === 'other' ? '' : `${entry.mode}:${entry.oid}`;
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
export async function diffSinceBaseline(root: string, task: TaskRecord, configPath?: string): Promise<TaskChange[]> {
  const baseline = await loadBaseline(root, task);
  const ignored =
    baseline.mode === 'git'
      ? ((await gitIgnoredPaths(root)) ?? {
          files: new Set(baseline.exclusions?.files),
          directories: new Set(baseline.exclusions?.directories),
        })
      : null;
  const current = await treeSnapshot(root, ignored, configPath);
  // También consulta git: incluye renombres y cambios desde HEAD; el hash decide si hubo cambio tras begin.
  await gitDirtyFiles(root, true);
  if (task.baseline.git_head) await gitRead(root, ['diff', '--name-status', task.baseline.git_head, '--', '.']);
  return [...new Set([...Object.keys(baseline.tree), ...Object.keys(current)])].sort().flatMap((path): TaskChange[] =>
    baseline.tree[path] === current[path]
      ? []
      : [
          {
            path,
            change: baseline.tree[path] === undefined ? 'added' : current[path] === undefined ? 'deleted' : 'modified',
          },
        ],
  );
}
