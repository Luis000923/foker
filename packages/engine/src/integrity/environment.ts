import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { FokerError } from '@foker/core';
import { registerIsolatedGitRoot, unregisterIsolatedGitRoot } from '../git.js';
import { probePath } from './baseline-gate.js';
import { compareBytes, sha256 } from './canonical.js';
import { gitRaw, readLinkGit, splitZ } from './git-io.js';
import { blobOid, type RepoInfo, repoInfo } from './snapshot.js';

/**
 * Snapshot Validation Environment (FTIE-2).
 *
 * Materializa un árbol Git en un directorio temporal **fuera** del repositorio, con los bytes exactos
 * de los objetos (`cat-file --batch`): sin checkout, sin filtros smudge, sin hooks y sin atributos.
 * El directorio lleva un repositorio Git propio cuyo almacén de objetos es el del repositorio original
 * (`objects/info/alternates`, solo lectura en la práctica: los objetos nuevos van al almacén propio),
 * con HEAD en el baseline y el índice igual al árbol candidato. Así los gates que consultan Git
 * (diff contra el baseline, ignorados) trabajan igual que en el working tree.
 *
 * Aislamiento del **contenido**, no de **procesos**: los checks corren con el mismo usuario y pueden
 * leer y escribir fuera del directorio. Un directorio temporal no es un sandbox de seguridad.
 */

export const SNAPSHOT_PREFIX = 'foker-snap-';
const MARKER = 'foker-snapshot.json';

export interface SnapshotEnvironment {
  id: string;
  dir: string;
  tree: string;
  baseline: string | null;
  info: RepoInfo;
  /** Entradas del árbol materializado: ruta → {mode, oid}. */
  entries: Map<string, { mode: string; oid: string }>;
  stats: { files: number; bytes: number; ms: number };
}

export interface SnapshotDrift {
  modified: string[];
  missing: string[];
  type_changed: string[];
  /** Archivos nuevos fuera de `.git` y `node_modules` (salidas de los checks; no invalidan). */
  extra: number;
}

/** Rechaza rutas que un árbol Git bien formado no debería contener (`..`, `.git`, absolutas). */
function assertSafePath(path: string) {
  const parts = path.split('/');
  if (
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    parts.some((p) => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git')
  )
    throw new FokerError('FKR-POL-001', `Ruta no materializable en el snapshot: ${JSON.stringify(path)}`);
}

async function lsTree(root: string, tree: string) {
  const entries = new Map<string, { mode: string; oid: string }>();
  for (const record of splitZ((await gitRaw(root, ['ls-tree', '-r', '-z', '--full-tree', tree])).stdout)) {
    const tab = record.indexOf('\t');
    const [mode, , oid] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    assertSafePath(path);
    entries.set(path, { mode: mode as string, oid: oid as string });
  }
  return entries;
}

/** Lee blobs con `cat-file --batch` (bytes crudos, sin conversiones). */
export async function readBlobs(root: string, oids: string[]): Promise<Map<string, Buffer>> {
  const blobs = new Map<string, Buffer>();
  const unique = [...new Set(oids)];
  for (let i = 0; i < unique.length; i += 2000) {
    const chunk = unique.slice(i, i + 2000);
    const out = (
      await gitRaw(root, ['cat-file', '--batch'], {
        input: `${chunk.join('\n')}\n`,
        timeoutMs: 300_000,
        // Reading a partial clone never goes to the network.
        env: { GIT_NO_LAZY_FETCH: '1' },
      })
    ).stdout;
    let offset = 0;
    for (const oid of chunk) {
      const nl = out.indexOf(10, offset);
      const [got, type, size] = out.subarray(offset, nl).toString('utf8').split(' ');
      if (got !== oid || type !== 'blob') throw new FokerError('FKR-MAP-001', `Objeto ${oid} ilegible`);
      const start = nl + 1;
      const end = start + Number(size);
      blobs.set(oid, out.subarray(start, end));
      offset = end + 1;
    }
  }
  return blobs;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function snapshotGit(dir: string, args: string[], input?: string) {
  return gitRaw(dir, args, {
    env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: join(dir, '.git'), GIT_WORK_TREE: dir },
    ...(input === undefined ? {} : { input }),
  });
}

/**
 * Crea el snapshot de `tree`. `base` es el directorio temporal (por defecto `os.tmpdir()`); nunca debe
 * estar dentro del repositorio: la resolución de módulos y los workspaces subirían hasta el working tree.
 */
export async function materializeSnapshot(
  root: string,
  tree: string,
  options: { baseline?: string | null; base?: string } = {},
): Promise<SnapshotEnvironment> {
  const started = performance.now();
  const info = await repoInfo(root);
  const base = await realpath(options.base ?? tmpdir());
  if (base === info.toplevel || base.startsWith(`${info.toplevel}${sep}`))
    throw new FokerError('FKR-POL-001', 'El snapshot no puede crearse dentro del repositorio');
  await removeOrphanSnapshots(base);
  const entries = await lsTree(info.toplevel, tree);
  const dir = await mkdtemp(join(base, SNAPSHOT_PREFIX)); // 0700
  const id = randomBytes(8).toString('hex');
  try {
    // Repositorio propio sin plantillas (que podrían traer hooks) y con configuración local mínima.
    await gitRaw(base, ['init', '-q', '--template=', `--object-format=${info.objectFormat}`, dir], {
      env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    const gitDir = join(dir, '.git');
    await writeExclusive(join(gitDir, 'objects/info/alternates'), `${join(info.commonDir, 'objects')}\n`);
    for (const [key, value] of [
      ['core.hooksPath', '/dev/null'],
      ['core.fsmonitor', 'false'],
      ['core.autocrlf', 'false'],
      ['core.symlinks', 'true'],
      ['core.filemode', 'true'],
      ['core.untrackedCache', 'false'],
    ] as const)
      await snapshotGit(dir, ['config', key, value]);
    await writeExclusive(
      join(gitDir, MARKER),
      `${JSON.stringify({ id, pid: process.pid, host: hostname(), tree, created_at: new Date().toISOString() })}\n`,
    );
    const blobs = await readBlobs(
      info.toplevel,
      [...entries.values()].filter((e) => e.mode !== '160000').map((e) => e.oid),
    );
    let bytes = 0;
    let files = 0;
    for (const path of [...entries.keys()].sort(compareBytes)) {
      const entry = entries.get(path) as { mode: string; oid: string };
      const target = join(dir, path);
      await mkdir(dirname(target), { recursive: true });
      if (entry.mode === '160000') {
        // Como un checkout sin submódulos inicializados: directorio vacío.
        await mkdir(target);
        continue;
      }
      const data = blobs.get(entry.oid) as Buffer;
      if (entry.mode === '120000') await symlink(data, target);
      else await writeExclusive(target, data, entry.mode === '100755' ? 0o755 : 0o644, entry.mode === '100755');
      bytes += data.length;
      files++;
    }
    if (options.baseline) await snapshotGit(dir, ['update-ref', '--no-deref', 'HEAD', options.baseline]);
    await snapshotGit(dir, ['read-tree', tree]);
    // Actualiza la información de estado del índice; con la configuración global y de sistema
    // desactivadas no hay filtros configurados que ejecutar.
    await snapshotGit(dir, ['update-index', '-q', '--refresh']).catch(() => {});
    registerIsolatedGitRoot(dir);
    const env: SnapshotEnvironment = {
      id,
      dir,
      tree,
      baseline: options.baseline ?? null,
      info,
      entries,
      stats: { files, bytes, ms: Math.round(performance.now() - started) },
    };
    const drift = await verifySnapshot(env);
    if (drift.modified.length || drift.missing.length || drift.type_changed.length)
      throw new FokerError('FKR-MAP-001', 'El snapshot materializado no coincide con el árbol candidato');
    return env;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function writeExclusive(path: string, data: string | Buffer, mode = 0o644, exec = false) {
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    await handle.writeFile(data);
    // El umask puede quitar bits; el modo del árbol manda.
    await handle.chmod(exec ? 0o755 : mode);
  } finally {
    await handle.close();
  }
}

/**
 * Compara el snapshot con su árbol: contenido (oid), tipo y modo de cada entrada. Detecta cambios hechos
 * por los checks o por otro proceso durante la validación. Los archivos nuevos (salidas de compilación)
 * solo se cuentan.
 */
export async function verifySnapshot(env: SnapshotEnvironment): Promise<SnapshotDrift> {
  const drift: SnapshotDrift = { modified: [], missing: [], type_changed: [], extra: 0 };
  const format = env.info.objectFormat;
  for (const [path, entry] of env.entries) {
    const target = join(env.dir, path);
    const probe = await probePath(target, entry.mode !== '160000' && entry.mode !== '120000');
    if (probe.kind === 'missing') {
      drift.missing.push(path);
      continue;
    }
    if (entry.mode === '160000') {
      if (probe.kind !== 'directory') drift.type_changed.push(path);
      continue;
    }
    if (entry.mode === '120000') {
      if (probe.kind !== 'symlink') drift.type_changed.push(path);
      else if (blobOid(await readLinkGit(target), format) !== entry.oid) drift.modified.push(path);
      continue;
    }
    if (probe.kind !== 'file') {
      drift.type_changed.push(path);
      continue;
    }
    if (((probe.mode & 0o100) !== 0) !== (entry.mode === '100755')) drift.modified.push(path);
    else if (blobOid(probe.data ?? Buffer.alloc(0), format) !== entry.oid) drift.modified.push(path);
  }
  const known = new Set(env.entries.keys());
  async function walk(rel: string) {
    for (const item of await readdir(join(env.dir, rel), { withFileTypes: true }).catch(() => [])) {
      const path = rel ? `${rel}/${item.name}` : item.name;
      if (!rel && item.name === '.git') continue;
      if (item.name === 'node_modules' || item.name === 'target' || item.name === '.foker') continue;
      if (item.isDirectory() && !item.isSymbolicLink()) {
        if (!(env.entries.get(path)?.mode === '160000')) await walk(path);
      } else if (!known.has(path)) drift.extra++;
    }
  }
  await walk('');
  for (const key of ['modified', 'missing', 'type_changed'] as const) drift[key].sort(compareBytes);
  return drift;
}

/** Borra el snapshot si su marcador confirma que lo creó Foker. Nunca borra otra cosa. */
export async function removeSnapshot(env: Pick<SnapshotEnvironment, 'dir' | 'id'>): Promise<void> {
  unregisterIsolatedGitRoot(env.dir);
  const marker = await readFile(join(env.dir, '.git', MARKER), 'utf8').catch(() => null);
  if (!marker || (JSON.parse(marker) as { id?: string }).id !== env.id) return;
  if (!env.dir.split(sep).at(-1)?.startsWith(SNAPSHOT_PREFIX)) return;
  await rm(env.dir, { recursive: true, force: true, maxRetries: 2 });
}

/** Elimina snapshots abandonados (proceso muerto en este host). Devuelve cuántos. */
export async function removeOrphanSnapshots(base: string = tmpdir()): Promise<number> {
  let removed = 0;
  for (const name of await readdir(base).catch(() => [] as string[])) {
    if (!name.startsWith(SNAPSHOT_PREFIX)) continue;
    const dir = join(base, name);
    const st = await lstat(dir).catch(() => null);
    if (!st?.isDirectory() || (process.getuid && st.uid !== process.getuid())) continue;
    const raw = await readFile(join(dir, '.git', MARKER), 'utf8').catch(() => null);
    if (!raw) continue;
    const marker = JSON.parse(raw) as { id: string; pid: number; host: string };
    if (marker.host !== hostname() || alive(marker.pid)) continue;
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
    removed++;
  }
  return removed;
}

/** Digest del contenido de un snapshot (para pruebas y evidencia): árbol + digest de las entradas. */
export function snapshotDigest(env: SnapshotEnvironment): string {
  return sha256(
    [...env.entries.entries()]
      .sort(([a], [b]) => compareBytes(a, b))
      .map(([p, e]) => `${e.mode} ${e.oid} ${p}\n`)
      .join(''),
  );
}
