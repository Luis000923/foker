import { createHash, randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdtemp, open, readdir, readFile, realpath, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { FokerError, matchGlobs } from '@foker/core';
import type { CandidateInputs, CandidateManifest, ManifestEntry, ManifestIssue } from '@foker/schemas';
import { canonicalDigest, canonicalJson, compareBytes, sha256 } from './canonical.js';
import { gitOptional, gitRaw, gitText, readLinkGit, splitZ } from './git-io.js';

/**
 * Candidate Snapshot Engine (FTIE-1, ADR-048).
 *
 * El candidato es el contenido del working tree: archivos rastreados más los no rastreados que
 * `.gitignore` no excluye, leídos como bytes crudos. El árbol se construye en un índice temporal
 * nuevo (nunca una copia del índice de la persona) con `update-index --index-info` y `write-tree`.
 * Garantías y límites en docs/fsde/ftie-1.md.
 */
export interface CaptureOptions {
  /** Commit del baseline operativo (`status` de cada entrada). Por defecto, HEAD. `null`: sin baseline. */
  baseline?: string | null;
  /** Alcance de la tarea; solo se registra su digest. */
  scope?: string[];
  /** Rutas cuyo hash no se guarda; las no rastreadas se excluyen del candidato. */
  secretGlobs?: string[];
  /** Globs de archivos ignorados que influyen en los checks (se hashean en `inputs.declared`). */
  declaredInputs?: string[];
  /** Variables de entorno cuyo valor se resume por digest en `inputs.env`. */
  envAllowlist?: string[];
  /** Segunda pasada de contenido y estado de Git (por defecto, sí). */
  verify?: boolean;
  /** Reintentos ante cambios concurrentes (por defecto, 2). */
  retries?: number;
  /** Concurrencia de lectura (por defecto, 16). */
  concurrency?: number;
  /** Solo pruebas: se ejecuta tras la primera pasada de hashing de cada intento. */
  hooks?: { afterHash?: (attempt: number) => Promise<void> | void };
}

export interface CandidateSnapshot {
  manifest: CandidateManifest;
  manifest_digest: string;
  inputs: CandidateInputs & { digest: string };
  stats: {
    files: number;
    bytes_hashed: number;
    objects_written: number;
    attempts: number;
    orphans_removed: number;
    /**
     * Where new blobs and trees were written. `overlay`: the repository object store is read-only (for example
     * a host sandbox protects `.git`), so they went to a temporary store outside the repository that reads the
     * repository objects as alternates and is removed afterwards. The tree id is the same either way; Git
     * operations that need the objects (verified commit, snapshot isolation) must run where `.git` is writable.
     */
    object_store: 'repository' | 'overlay';
    ms: { list: number; hash: number; tree: number; verify: number; total: number };
  };
}

export interface RepoInfo {
  toplevel: string;
  gitDir: string;
  commonDir: string;
  objectFormat: 'sha1' | 'sha256';
  fileMode: boolean;
}

interface GitState {
  head: string | null;
  ref: string | null;
  index: string | null;
  listing: string;
}

/** Raw output of the two listings that `GitState.listing` summarises. */
interface Listing {
  tracked: Buffer;
  others: Buffer;
}

interface Item {
  path: string;
  type: 'file' | 'symlink' | 'gitlink';
  mode: '100644' | '100755' | '120000' | '160000';
  size: number;
  sha256: string | null;
  oid: string;
  redacted: boolean;
  /** Texto con CRLF (no binario según la heurística de Git): `git add` lo normalizaría. */
  crlf?: boolean;
  binary?: boolean;
}

const BINARY_PROBE = 8000;
const TEMP_PREFIX = 'foker-candidate-';
/** El estado interno de Foker (tareas, evidencia, mapa) nunca forma parte del candidato, aunque no esté ignorado. */
const INTERNAL_EXCLUDE = '--exclude=/.foker/';

/**
 * The four `rev-parse` answers of `repoInfo` from one process, or `null` when they must be asked one by one.
 *
 * Accepted only when `root` is the top level itself: the separate queries run there, so the directory is the same and
 * so are the answers. Any other shape (a newline or outer spaces in a path, an option that this Git does not know, a
 * failure) goes back to the separate queries, which decide the result and the error.
 */
async function repoLayout(root: string): Promise<Omit<RepoInfo, 'fileMode'> | null> {
  const run = await gitRaw(
    root,
    ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir', '--show-object-format'],
    { allow: [1, 128, 129] },
  );
  if (run.code !== 0) return null;
  const answers = run.stdout.toString('utf8').split('\n');
  if (answers.pop() !== '' || answers.length !== 4 || answers.some((a) => !a || a !== a.trim())) return null;
  const [top, gitDir, common, objectFormat] = answers as [string, string, string, string];
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256') return null;
  const toplevel = await realpath(top);
  if (toplevel !== (await realpath(root))) return null;
  return {
    toplevel,
    gitDir: await realpath(gitDir),
    commonDir: await realpath(isAbsolute(common) ? common : join(toplevel, common)),
    objectFormat,
  };
}

export async function repoInfo(root: string): Promise<RepoInfo> {
  const layout = (await repoLayout(root)) ?? (await repoLayoutSeparately(root));
  const fileMode = (await gitOptional(layout.toplevel, ['config', '--bool', 'core.filemode'])) !== 'false';
  return { ...layout, fileMode };
}

async function repoLayoutSeparately(root: string): Promise<Omit<RepoInfo, 'fileMode'>> {
  const toplevel = await realpath(await gitText(root, ['rev-parse', '--show-toplevel']));
  // One Git process for both answers. Separate calls when a path contains a newline or Git refuses the pair.
  const both = await gitText(toplevel, ['rev-parse', '--absolute-git-dir', '--git-common-dir']).catch(() => '');
  const [first, second, ...rest] = both.split('\n');
  const paired = Boolean(first && second && !rest.length);
  const gitDir = await realpath(
    paired ? (first as string) : await gitText(toplevel, ['rev-parse', '--absolute-git-dir']),
  );
  const commonRaw = paired ? (second as string) : await gitText(toplevel, ['rev-parse', '--git-common-dir']);
  const commonDir = await realpath(isAbsolute(commonRaw) ? commonRaw : join(toplevel, commonRaw));
  const format = (await gitOptional(toplevel, ['rev-parse', '--show-object-format'])) ?? 'sha1';
  if (format !== 'sha1' && format !== 'sha256')
    throw new FokerError('FKR-INP-001', `Formato de objetos no soportado: ${format}`);
  return { toplevel, gitDir, commonDir, objectFormat: format };
}

/**
 * Identidad estable del repositorio: commits raíz alcanzables desde `head` (comparten clones y worktrees).
 * Sin commits, el directorio común de Git.
 */
export async function repoIdFor(info: RepoInfo, head: string | null): Promise<string> {
  const roots = head ? (await gitText(info.toplevel, ['rev-list', '--max-parents=0', head])).split('\n').sort() : null;
  return sha256(roots ? `foker.repo/1\n${roots.join('\n')}` : `foker.repo/1\nunborn\n${info.commonDir}`);
}

/** Identidad del worktree: directorio Git propio más raíz de trabajo. */
export function worktreeIdFor(info: RepoInfo): string {
  return sha256(`foker.worktree/1\n${info.gitDir}\n${info.toplevel}`);
}

/** Oid Git de un blob con los bytes dados (sin filtros), igual que `hash-object --no-filters`. */
export function blobOid(bytes: Uint8Array, format: 'sha1' | 'sha256'): string {
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** Elimina índices temporales de capturas interrumpidas cuyo proceso ya no existe (mismo host). */
export async function removeOrphanIndexes(gitDir: string): Promise<number> {
  let removed = 0;
  for (const name of await readdir(gitDir).catch(() => [] as string[])) {
    const match = new RegExp(`^${TEMP_PREFIX}(\\d+)-[0-9a-f]+\\.index(\\.lock)?$`).exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (error) {
      alive = (error as NodeJS.ErrnoException).code === 'EPERM';
    }
    if (alive) continue;
    await unlink(join(gitDir, name)).catch(() => {});
    removed++;
  }
  return removed;
}

/** True when a new file can be created in `dir` (the real test: sandboxes may not be reflected by access()). */
async function canCreateIn(dir: string): Promise<boolean> {
  const probe = join(dir, `.foker-probe-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    await (await open(probe, 'wx', 0o600)).close();
    await unlink(probe).catch(() => {});
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return false;
    throw error;
  }
}

async function fileDigest(path: string): Promise<string | null> {
  try {
    return sha256(await readFile(path));
  } catch {
    return null;
  }
}

async function gitState(info: RepoInfo): Promise<{ state: GitState; listing: Listing }> {
  const head = await gitOptional(info.toplevel, ['rev-parse', '--verify', '-q', 'HEAD']);
  const ref = await gitOptional(info.toplevel, ['symbolic-ref', '-q', 'HEAD']);
  const index = await fileDigest(join(info.gitDir, 'index'));
  const tracked = (await gitRaw(info.toplevel, ['ls-files', '-z', '-s', '--full-name'])).stdout;
  const others = (
    await gitRaw(info.toplevel, ['ls-files', '-z', '--others', '--exclude-standard', INTERNAL_EXCLUDE, '--full-name'])
  ).stdout;
  const listing = sha256(Buffer.concat([tracked, Buffer.from([1]), others]));
  return { state: { head, ref, index, listing }, listing: { tracked, others } };
}

/** Tabla `ruta → {mode, oid}` de un árbol (no entra en submódulos). */
export async function treeEntries(root: string, commit: string): Promise<Map<string, { mode: string; oid: string }>> {
  const out = (await gitRaw(root, ['ls-tree', '-r', '-z', '--full-tree', commit])).stdout;
  const map = new Map<string, { mode: string; oid: string }>();
  for (const line of splitZ(out)) {
    const tab = line.indexOf('\t');
    const [mode, , oid] = line.slice(0, tab).split(' ');
    map.set(line.slice(tab + 1), { mode: mode as string, oid: oid as string });
  }
  return map;
}

async function attributes(root: string, paths: string[]) {
  const result = new Map<string, Record<string, string>>();
  if (!paths.length) return result;
  const input = Buffer.from(`${paths.join('\0')}\0`, 'utf8');
  const out = (
    await gitRaw(root, ['check-attr', '-z', '--stdin', 'text', 'eol', 'filter', 'working-tree-encoding'], { input })
  ).stdout;
  const parts = splitZ(out);
  for (let i = 0; i + 2 < parts.length + 1; i += 3) {
    const [path, attr, value] = [parts[i], parts[i + 1], parts[i + 2]];
    if (path === undefined || attr === undefined || value === undefined) break;
    const entry = result.get(path) ?? {};
    entry[attr] = value;
    result.set(path, entry);
  }
  return result;
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index] as T);
      }
    }),
  );
  return results;
}

class ConcurrentChange extends Error {}

/** Como `parentsOk`, pero sin caché: para la segunda pasada. */
async function parentsFresh(root: string, path: string): Promise<boolean> {
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    const ok = await lstat(join(root, parts.slice(0, i).join('/'))).then(
      (st) => st.isDirectory(),
      () => false,
    );
    if (!ok) return false;
  }
  return true;
}

/** Lee un archivo sin seguir symlinks y reintenta si cambia mientras se lee (tamaño o ctime). */
async function readRegular(path: string): Promise<{ bytes: Buffer; stat: Stats }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await handle.stat({ bigint: false });
      const bytes = await handle.readFile();
      const after = await handle.stat({ bigint: false });
      if (bytes.length === after.size && before.size === after.size && before.ctimeMs === after.ctimeMs)
        return { bytes, stat: after };
    } finally {
      await handle.close();
    }
  }
  throw new ConcurrentChange(path);
}

async function captureOnce(
  info: RepoInfo,
  options: CaptureOptions,
  stats: CandidateSnapshot['stats'],
  overlay: string | null,
) {
  const t0 = performance.now();
  // Writes go to the overlay store when the repository store is read-only; reads still see repository objects.
  const store: NodeJS.ProcessEnv = overlay
    ? { GIT_OBJECT_DIRECTORY: overlay, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(info.commonDir, 'objects') }
    : {};
  // The candidates are the files of this very listing, the one that the second pass compares with a new one. It is
  // read again in every attempt and never outlives it.
  const { state: before, listing } = await gitState(info);
  const root = info.toplevel;
  const staged = new Map<string, { mode: string; oid: string }>();
  for (const line of splitZ(listing.tracked)) {
    const tab = line.indexOf('\t');
    const [mode, oid, stage] = line.slice(0, tab).split(' ');
    const path = line.slice(tab + 1);
    if (stage === '0' || !staged.has(path)) staged.set(path, { mode: mode as string, oid: oid as string });
  }
  const others = splitZ(listing.others);
  const issues: ManifestIssue[] = [];
  const secretGlobs = options.secretGlobs ?? [];
  const candidates: { path: string; tracked: boolean }[] = [...staged.keys()].map((path) => ({ path, tracked: true }));
  for (const path of others) {
    if (path.endsWith('/')) {
      issues.push({ code: 'nested_repository', path: path.slice(0, -1) });
      continue;
    }
    if (staged.has(path)) continue;
    if (secretGlobs.length && matchGlobs(path, secretGlobs)) {
      issues.push({ code: 'secret_untracked_excluded', path });
      continue;
    }
    candidates.push({ path, tracked: false });
  }
  candidates.sort((a, b) => compareBytes(a.path, b.path));
  stats.ms.list += performance.now() - t0;

  const t1 = performance.now();
  const dirCache = new Map<string, boolean>();
  const parentsOk = async (path: string) => {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      let ok = dirCache.get(dir);
      if (ok === undefined) {
        ok = await lstat(join(root, dir)).then(
          (s) => s.isDirectory(),
          () => false,
        );
        dirCache.set(dir, ok);
      }
      if (!ok) return false;
    }
    return true;
  };
  const items = await pool(candidates, options.concurrency ?? 16, async ({ path, tracked }): Promise<Item | null> => {
    const full = join(root, path);
    const index = staged.get(path);
    if (!(await parentsOk(path))) {
      issues.push({ code: 'beyond_symlink', path });
      return null;
    }
    let st: Stats;
    try {
      st = await lstat(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR')
        return null;
      throw error;
    }
    const redacted = secretGlobs.length > 0 && matchGlobs(path, secretGlobs);
    if (redacted) issues.push({ code: 'secret_tracked', path });
    if (index?.mode === '160000') {
      if (!st.isDirectory()) return null;
      const head = await gitOptional(full, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => null);
      const sub =
        head && (await realpath(await gitText(full, ['rev-parse', '--show-toplevel']).catch(() => '')).catch(() => ''));
      if (!head || sub !== (await realpath(full))) {
        issues.push({ code: 'submodule_uninitialized', path });
        return { path, type: 'gitlink', mode: '160000', size: 0, sha256: null, oid: index.oid, redacted };
      }
      const status = await gitText(full, ['status', '--porcelain', '--ignore-submodules=none']);
      if (status) issues.push({ code: 'submodule_dirty', path });
      return { path, type: 'gitlink', mode: '160000', size: 0, sha256: null, oid: head, redacted };
    }
    if (st.isSymbolicLink()) {
      const bytes = await readLinkGit(full);
      stats.bytes_hashed += bytes.length;
      return {
        path,
        type: 'symlink',
        mode: '120000',
        size: bytes.length,
        sha256: sha256(bytes),
        oid: blobOid(bytes, info.objectFormat),
        redacted,
      };
    }
    if (st.isDirectory()) return null;
    if (!st.isFile()) {
      issues.push({ code: 'special_file', path });
      return null;
    }
    const { bytes, stat } = await readRegular(full);
    stats.bytes_hashed += bytes.length;
    const executable = (stat.mode & 0o100) !== 0;
    let mode: Item['mode'] = executable ? '100755' : '100644';
    if (!info.fileMode) {
      mode = tracked && index?.mode === '100755' ? '100755' : '100644';
      if ((mode === '100755') !== executable) issues.push({ code: 'filemode_ignored', path });
    }
    return {
      path,
      type: 'file',
      mode,
      size: bytes.length,
      sha256: sha256(bytes),
      oid: blobOid(bytes, info.objectFormat),
      redacted,
      crlf: bytes.includes('\r\n'),
      binary: bytes.subarray(0, BINARY_PROBE).includes(0),
    };
  });
  const present = items.filter((i): i is Item => i !== null);
  // Rutas listadas que no entran en el candidato: la segunda pasada exige que sigan sin entrar.
  const absent = candidates.filter((_, i) => items[i] === null).map((c) => c.path);
  stats.files = present.length;

  // Atributos que harían que `git add` guardase bytes distintos de los validados.
  const attrs = await attributes(
    root,
    present.filter((i) => i.type === 'file').map((i) => i.path),
  );
  const autocrlf = (await gitOptional(root, ['config', 'core.autocrlf'])) ?? 'false';
  for (const item of present) {
    if (item.type !== 'file') continue;
    const a = attrs.get(item.path) ?? {};
    const set = (v: string | undefined) => v !== undefined && v !== 'unspecified' && v !== 'unset';
    if (set(a['filter'])) issues.push({ code: 'filter_attribute', path: item.path });
    if (set(a['working-tree-encoding'])) issues.push({ code: 'working_tree_encoding', path: item.path });
    const text = a['text'];
    const normalizes =
      text === 'set' || text === 'auto' || (text !== 'unset' && (set(a['eol']) || autocrlf !== 'false'));
    if (normalizes && item.crlf && (text === 'set' || !item.binary))
      issues.push({ code: 'eol_normalization', path: item.path });
  }
  stats.ms.hash += performance.now() - t1;

  await options.hooks?.afterHash?.(stats.attempts);

  // Árbol candidato en un índice temporal nuevo.
  const t2 = performance.now();
  const blobs = present.filter((i) => i.type !== 'gitlink');
  const check = blobs.length
    ? (
        await gitRaw(root, ['cat-file', '--batch-check'], {
          input: `${[...new Set(blobs.map((b) => b.oid))].join('\n')}\n`,
        })
      ).stdout.toString('utf8')
    : '';
  const missing = new Set(
    check
      .split('\n')
      .filter((l) => l.endsWith(' missing'))
      .map((l) => l.split(' ')[0]),
  );
  const toWrite = blobs.filter((b) => missing.has(b.oid));
  for (let i = 0; i < toWrite.length; i += 200) {
    const chunk = toWrite.slice(i, i + 200).filter((b) => b.type === 'file');
    if (!chunk.length) continue;
    // Si un archivo desaparece entre el hashing y la escritura, Git falla: es un cambio concurrente.
    const run = await gitRaw(root, ['hash-object', '-w', '--no-filters', '--', ...chunk.map((b) => b.path)], {
      env: store,
    }).catch(() => {
      throw new ConcurrentChange(chunk[0]?.path ?? '');
    });
    const written = run.stdout.toString('utf8').trim().split('\n');
    chunk.forEach((b, j) => {
      if (written[j] !== b.oid) throw new ConcurrentChange(b.path);
    });
    stats.objects_written += chunk.length;
  }
  for (const link of toWrite.filter((b) => b.type === 'symlink')) {
    const bytes = await readLinkGit(join(root, link.path)).catch(() => {
      throw new ConcurrentChange(link.path);
    });
    const oid = (
      await gitRaw(root, ['hash-object', '-w', '--no-filters', '--stdin'], { input: bytes, env: store })
    ).stdout
      .toString('utf8')
      .trim();
    if (oid !== link.oid) throw new ConcurrentChange(link.path);
    stats.objects_written++;
  }
  const tempIndex = join(
    overlay ?? info.gitDir,
    `${TEMP_PREFIX}${process.pid}-${randomBytes(6).toString('hex')}.index`,
  );
  let tree: string;
  try {
    const env = { ...store, GIT_INDEX_FILE: tempIndex };
    const lines = present.map((i) => `${i.mode} ${i.oid}\t${i.path}\0`).join('');
    await gitRaw(root, ['update-index', '-z', '--index-info'], { input: Buffer.from(lines, 'utf8'), env });
    tree = (await gitRaw(root, ['write-tree'], { env })).stdout.toString('utf8').trim();
  } finally {
    await unlink(tempIndex).catch(() => {});
    await unlink(`${tempIndex}.lock`).catch(() => {});
  }
  stats.ms.tree += performance.now() - t2;

  // Segunda pasada: contenido (no timestamps) y estado de Git iguales al inicio.
  const t3 = performance.now();
  if (options.verify !== false) {
    await pool(present, options.concurrency ?? 16, async (item) => {
      if (item.type === 'gitlink') return;
      const full = join(root, item.path);
      const st = await lstat(full).catch(() => null);
      if (!st) throw new ConcurrentChange(item.path);
      const bytes =
        item.type === 'symlink'
          ? st.isSymbolicLink()
            ? await readLinkGit(full)
            : null
          : st.isFile()
            ? (await readRegular(full)).bytes
            : null;
      if (!bytes || blobOid(bytes, info.objectFormat) !== item.oid) throw new ConcurrentChange(item.path);
      if (item.type === 'file' && info.fileMode && ((st.mode & 0o100) !== 0) !== (item.mode === '100755'))
        throw new ConcurrentChange(item.path);
    });
    await pool(absent, options.concurrency ?? 16, async (path) => {
      const st = (await parentsFresh(root, path)) ? await lstat(join(root, path)).catch(() => null) : null;
      if (st && (st.isFile() || st.isSymbolicLink())) throw new ConcurrentChange(path);
    });
    const { state: after } = await gitState(info);
    if (canonicalJson(after) !== canonicalJson(before)) throw new ConcurrentChange('estado de Git');
  }
  stats.ms.verify += performance.now() - t3;
  return { before, present, issues, tree };
}

function lines(values: unknown[]): string {
  return values.map((v) => `${canonicalJson(v)}\n`).join('');
}

/** SHA-256 de la concatenación de líneas JSON canónicas terminadas en `\n`. */
export function linesDigest(values: unknown[]): string {
  return sha256(lines(values));
}

export async function captureCandidate(root: string, options: CaptureOptions = {}): Promise<CandidateSnapshot> {
  const start = performance.now();
  const info = await repoInfo(root);
  const stats: CandidateSnapshot['stats'] = {
    files: 0,
    bytes_hashed: 0,
    objects_written: 0,
    attempts: 0,
    orphans_removed: await removeOrphanIndexes(info.gitDir),
    object_store: 'repository',
    ms: { list: 0, hash: 0, tree: 0, verify: 0, total: 0 },
  };
  const retries = options.retries ?? 2;
  const writable =
    (await canCreateIn(join(info.commonDir, 'objects'))) && (await canCreateIn(info.gitDir).catch(() => false));
  const overlay = writable ? null : await mkdtemp(join(await realpath(tmpdir()), 'foker-objects-'));
  if (overlay) stats.object_store = 'overlay';
  let captured: Awaited<ReturnType<typeof captureOnce>> | null = null;
  try {
    for (let attempt = 0; attempt <= retries && !captured; attempt++) {
      stats.attempts++;
      stats.bytes_hashed = 0;
      try {
        captured = await captureOnce(info, options, stats, overlay);
      } catch (error) {
        if (!(error instanceof ConcurrentChange)) throw error;
      }
    }
  } finally {
    if (overlay) await rm(overlay, { recursive: true, force: true });
  }
  if (!captured)
    throw new FokerError(
      'FKR-MAP-001',
      `El contenido cambió durante la captura en ${stats.attempts} intentos: deja de modificar el worktree y reintenta`,
    );
  const { before, present, issues, tree } = captured;
  const baseline = options.baseline === undefined ? before.head : options.baseline;
  const base = baseline ? await treeEntries(info.toplevel, baseline) : new Map<string, { mode: string; oid: string }>();
  const entries: ManifestEntry[] = [];
  const seen = new Set<string>();
  for (const item of present) {
    seen.add(item.path);
    const b = base.get(item.path);
    entries.push({
      path: item.path,
      type: item.type,
      status: !b ? 'added' : b.mode === item.mode && b.oid === item.oid ? 'unchanged' : 'modified',
      mode: item.mode,
      size: item.size,
      sha256: item.redacted ? null : item.sha256,
      git_oid: item.redacted ? null : item.oid,
      // En rutas redactadas tampoco se publica el oid del baseline.
      base: b && !item.redacted ? { mode: b.mode as ManifestEntry['mode'], git_oid: b.oid } : null,
      ...(item.redacted ? { redacted: true as const } : {}),
    });
  }
  const deleted: ManifestEntry[] = [];
  for (const [path, b] of base) {
    if (seen.has(path)) continue;
    const mode = b.mode as ManifestEntry['mode'];
    const isSecretPath = (options.secretGlobs?.length ?? 0) > 0 && matchGlobs(path, options.secretGlobs as string[]);
    deleted.push({
      path,
      type: mode === '160000' ? 'gitlink' : mode === '120000' ? 'symlink' : 'file',
      status: 'deleted',
      mode,
      size: 0,
      sha256: null,
      git_oid: null,
      base: isSecretPath ? null : { mode, git_oid: b.oid },
      ...(isSecretPath ? { redacted: true as const } : {}),
    });
  }
  // Renombrado exacto: alta con el mismo oid que un borrado (orden determinista, cada borrado una vez).
  const byOid = new Map<string, string[]>();
  for (const d of deleted.sort((a, b) => compareBytes(a.path, b.path)))
    byOid.set(d.base?.git_oid ?? '', [...(byOid.get(d.base?.git_oid ?? '') ?? []), d.path]);
  for (const e of entries) {
    if (e.status !== 'added' || !e.git_oid) continue;
    const from = byOid.get(e.git_oid)?.shift();
    if (from) e.renamed_from = from;
  }
  const all = [...entries, ...deleted].sort((a, b) => compareBytes(a.path, b.path));
  const sortedIssues = issues.sort((a, b) => compareBytes(a.path, b.path) || compareBytes(a.code, b.code));
  const header: CandidateManifest['header'] = {
    schema: 'foker.manifest/1',
    hash_algorithm: 'sha256',
    object_format: info.objectFormat,
    repo_id: await repoIdFor(info, before.head),
    worktree_id: worktreeIdFor(info),
    head: { commit: before.head, ref: before.ref },
    baseline: baseline ?? null,
    candidate_tree: tree,
    scope_digest: options.scope ? canonicalDigest({ scope: [...options.scope].sort(compareBytes) }) : null,
    entries_count: all.length,
    deleted_count: deleted.length,
    bytes_total: present.reduce((n, i) => n + i.size, 0),
    entries_digest: linesDigest(all),
    issues_digest: linesDigest(sortedIssues),
  };
  const manifest: CandidateManifest = { header, entries: all, issues: sortedIssues };
  const inputs = await captureInputs(info, options);
  stats.ms.total = performance.now() - start;
  for (const key of Object.keys(stats.ms) as (keyof typeof stats.ms)[]) stats.ms[key] = Math.round(stats.ms[key]);
  return { manifest, manifest_digest: canonicalDigest(header), inputs, stats };
}

/**
 * The configuration that applies in `root`, from one process: name and value (`null`: written without `=`), in the order
 * in which Git reads it. As with `git config <name>`, the last value of a name wins. Empty when Git cannot read it,
 * which is how each separate query answered.
 */
async function gitConfig(root: string): Promise<[name: string, value: string | null][]> {
  const run = await gitRaw(root, ['config', '--null', '--list'], { allow: [1, 128] });
  if (run.code !== 0) return [];
  const records = run.stdout.toString('utf8').split('\0');
  records.pop();
  return records.map((record) => {
    const end = record.indexOf('\n');
    return end < 0 ? [record, null] : [record.slice(0, end), record.slice(end + 1)];
  });
}

/** A path that `git config --path` returns as it is written. Git expands the others (`~`, `%(prefix)`, `:(optional)`). */
const PLAIN_PATH = process.platform === 'win32' ? /^[A-Za-z]:[\\/]/ : /^\//;

/**
 * Entradas fuera del árbol candidato que pueden influir en los checks. Solo versiones y digests: ni
 * valores de entorno ni contenido. No ejecuta herramientas externas salvo `git` (ya en uso).
 */
async function captureInputs(info: RepoInfo, options: CaptureOptions): Promise<CandidateInputs & { digest: string }> {
  const root = info.toplevel;
  const keys = [
    'core.autocrlf',
    'core.eol',
    'core.filemode',
    'core.symlinks',
    'core.ignorecase',
    'core.precomposeunicode',
  ];
  const git_config: Record<string, string> = {};
  const config = await gitConfig(root);
  const last = new Map(config);
  for (const key of keys) {
    const value = last.get(key);
    if (value !== undefined) git_config[key] = (value ?? '').trim();
  }
  // The text of `git config --get-regexp`, so that the digest stays the same.
  const filters = config
    .filter(([name]) => name.startsWith('filter.'))
    .map(([name, value]) => `${name}${value === null ? '' : ` ${value}`}\n`)
    .join('')
    .trim();
  if (filters) git_config['filter.*'] = sha256(filters);
  const excludesRaw = last.get('core.excludesfile');
  const excludesFile =
    excludesRaw === undefined
      ? null
      : excludesRaw !== null && PLAIN_PATH.test(excludesRaw)
        ? excludesRaw.trim()
        : await gitOptional(root, ['config', '--path', 'core.excludesfile']);
  const ignore_sources = [
    { source: 'info/exclude', sha256: await fileDigest(join(info.commonDir, 'info', 'exclude')) },
    { source: 'core.excludesfile', sha256: excludesFile ? await fileDigest(excludesFile) : null },
  ];
  const env = (options.envAllowlist ?? [])
    .filter((name) => process.env[name] !== undefined)
    .sort(compareBytes)
    .map((name) => ({ name, sha256: sha256(process.env[name] as string) }));
  const ignored = splitZ(
    (await gitRaw(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])).stdout,
  );
  const declared: CandidateInputs['declared'] = [];
  if (options.declaredInputs?.length) {
    const files = splitZ(
      (await gitRaw(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'])).stdout,
    ).filter((p) => matchGlobs(p, options.declaredInputs as string[]));
    for (const path of files.sort(compareBytes)) {
      if (options.secretGlobs?.length && matchGlobs(path, options.secretGlobs)) continue;
      const st = await lstat(join(root, path)).catch(() => null);
      if (!st?.isFile()) continue;
      const bytes = await readFile(join(root, path));
      declared.push({ path, sha256: sha256(bytes), size: bytes.length });
    }
  }
  const inputs: CandidateInputs = {
    schema: 'foker.inputs/1',
    node: process.version,
    git: await gitText(root, ['--version']),
    platform: `${process.platform}-${process.arch}`,
    git_config,
    ignore_sources,
    env,
    ignored: { entries: ignored.length },
    declared,
  };
  return { ...inputs, digest: canonicalDigest(inputs) };
}
