/**
 * `foker optimize --fix`: applies the corrections of `fixers.ts`, only to files that are tracked by Git and
 * unmodified, are not protected, secret, vendored or generated, and decode as UTF-8 with an exact byte round
 * trip. The original bytes are stored before anything is written, so `--restore` can put them back.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, open, readdir, realpath, rm } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { FokerError, matchGlobs } from '@foker/core';
import { scanText } from '@foker/policy';
import { gitRead } from '../git.js';
import { writeFileAtomic } from '../requirements/index.js';
import { unifiedDiff } from './diff.js';
import { type Collection, collect, LIMITS, readBytes } from './files.js';
import type { Text } from './finding.js';
import {
  DEPENDENCY_ID,
  DOCKERIGNORE_ID,
  dockerignore,
  FIXABLE,
  type FixClass,
  fixClass,
  MARKUP_FIXERS,
  type Outcome,
  refused,
  removeDependency,
} from './fixers.js';
import { type Language, pick } from './i18n.js';
import { isGenerated, isNoise } from './noise.js';
import { installCommand, removalBlocker } from './removal.js';
import type { Finding } from './types.js';

export const FIXES_DIR = '.foker/performance/fixes';
const SCHEMA = 'foker.performance-fix/1';

export interface Fix {
  id: string;
  path: string;
  change: string;
  class: FixClass;
}
export interface Skipped {
  id: string;
  path: string;
  reason: string;
}
export interface FixResult {
  applied: Fix[];
  skipped: Skipped[];
  dry_run: boolean;
  /** Unified diff per file, only for a preview. */
  diffs: { path: string; diff: string }[];
  /** Id to give to `--restore`; absent when nothing was written. */
  restore_id?: string;
  /** Command that updates the lockfile after a dependency was removed. */
  install?: string;
}

export interface FixOptions {
  secretGlobs: readonly string[];
  protectedPaths?: readonly string[];
  exclude?: readonly string[];
  lang?: string;
  language?: Language;
  dryRun?: boolean;
  /** Rule ids selected by the person; required for `review` fixers. */
  only?: readonly string[];
  /** Test seam: runs before each file is written. */
  beforeWrite?: (path: string) => void | Promise<void>;
}

const MINIFIED_LINE = 2000;

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

async function assertCleanTree(root: string, language: Language): Promise<void> {
  const status = await gitRead(root, ['status', '--porcelain', '--untracked-files=all', '--', '.', ':!.foker']);
  if (status === null)
    throw new FokerError(
      'FKR-INP-001',
      pick(
        ['--fix needs a Git repository to stay reviewable', '--fix necesita un repositorio Git para poder revisarse'],
        language,
      ),
    );
  if (status.trim())
    throw new FokerError(
      'FKR-INP-001',
      pick(
        [
          '--fix needs a clean work tree (commit or stash first)',
          '--fix necesita un árbol limpio (haz commit o stash antes)',
        ],
        language,
      ),
    );
}

/** Reasons why a path must not be written, whatever its content. */
function forbidden(path: string, options: FixOptions): Text | null {
  if (matchGlobs(path, [...options.secretGlobs])) return ['it is a secret file', 'es un archivo de secretos'];
  if (matchGlobs(path, [...(options.protectedPaths ?? [])]) || path.split('/').includes('.git'))
    return ['it is a protected path', 'es una ruta protegida'];
  if (isNoise(path))
    return ['it is test, vendored or documentation content', 'es contenido de pruebas, terceros o documentación'];
  return null;
}

const hasSecret = (text: string): Text | null =>
  scanText(text).length
    ? ['the secret scanner found something in it', 'el escáner de secretos encontró algo en él']
    : null;

/** The directory of `path` is where its name says: no link on the way. */
async function direct(root: string, path: string): Promise<boolean> {
  const parent = posix.dirname(path);
  return (await realpath(join(root, parent)).catch(() => null)) === join(root, parent);
}

/** The text of an existing file `--fix` may edit, or why not. */
async function editable(
  root: string,
  path: string,
  options: FixOptions,
): Promise<{ text: string } | { refused: Text }> {
  const no = forbidden(path, options);
  if (no) return { refused: no };
  const bytes = (await direct(root, path)) ? await readBytes(root, path, LIMITS.textBytes) : null;
  if (!bytes || bytes.includes(0))
    return refused('it cannot be read as a regular text file', 'no se puede leer como archivo de texto normal');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return refused('it is not UTF-8', 'no es UTF-8');
  }
  if (!Buffer.from(text, 'utf8').equals(bytes)) return refused('it is not exact UTF-8', 'no es UTF-8 exacto');
  if (isGenerated(text) || text.split('\n').some((line) => line.length > MINIFIED_LINE))
    return refused('it is generated or minified', 'es un archivo generado o minificado');
  const secret = hasSecret(text);
  if (secret) return { refused: secret };
  // Tracked and unmodified: the committed blob is these very bytes (ignored files are in no commit).
  if ((await gitRead(root, ['cat-file', 'blob', `HEAD:./${path}`])) !== text)
    return refused('it is not tracked by Git and unmodified', 'no está controlado por Git sin modificaciones');
  return { text };
}

/** Writes only if the file still holds what was checked, so a concurrent edit is never overwritten. */
export async function writeIfUnchanged(root: string, path: string, before: string, after: string): Promise<boolean> {
  const { mode } = await lstat(join(root, path));
  const current = await readBytes(root, path, LIMITS.textBytes);
  if (!current?.equals(Buffer.from(before, 'utf8'))) return false;
  await writeFileAtomic(root, path, after);
  await chmod(join(root, path), mode & 0o777);
  return true;
}

interface Planned {
  path: string;
  /** `null`: the file does not exist yet. */
  before: string | null;
  after: string;
  fixes: Fix[];
}

/** Computes every change in memory. Nothing is written here. */
async function plan(c: Collection, findings: Finding[], options: FixOptions) {
  const files = new Map<string, Planned>();
  const skipped: Skipped[] = [];
  const language = options.language ?? 'en';
  const skip = (id: string, path: string, reason: Text) => skipped.push({ id, path, reason: pick(reason, language) });
  const only = options.only ?? [];
  const wanted = findings
    .filter((f) => FIXABLE.includes(f.id) && (!only.length || only.includes(f.id)))
    .sort((a, b) => FIXABLE.indexOf(a.id) - FIXABLE.indexOf(b.id) || a.path.localeCompare(b.path));
  const done = new Set<string>();
  for (const f of wanted) {
    const kind = fixClass(f);
    const path = f.id === DOCKERIGNORE_ID ? '.dockerignore' : f.path;
    const key = f.id === DEPENDENCY_ID ? `${f.id} ${f.path} ${f.evidence}` : `${f.id} ${path}`;
    if (done.has(key)) continue;
    done.add(key);
    if (!kind) {
      skip(f.id, f.path, [
        'there is no correction for this kind of file',
        'no hay corrección para este tipo de archivo',
      ]);
      continue;
    }
    if (kind === 'review' && !only.includes(f.id)) {
      skip(f.id, f.path, [
        `needs a person: select it with --only ${f.id}`,
        `requiere revisión: selecciónalo con --only ${f.id}`,
      ]);
      continue;
    }
    let current = files.get(path);
    let outcome: Outcome;
    if (f.id === DOCKERIGNORE_ID) {
      const source = await editable(c.root, f.path, options);
      const no = forbidden(path, options);
      const exists = await lstat(join(c.root, path)).then(
        () => true,
        () => false,
      );
      if ('refused' in source) outcome = source;
      else if (no) outcome = { refused: no };
      else if (exists || current) outcome = refused('it already exists', 'ya existe');
      else outcome = dockerignore(source.text);
    } else {
      const source = current ? { text: current.after } : await editable(c.root, path, options);
      if ('refused' in source) outcome = source;
      else if (f.id === DEPENDENCY_ID) {
        const blocker = await removalBlocker(c, f.path, f.evidence);
        outcome = blocker ? { refused: blocker } : removeDependency(source.text, f.evidence);
      } else {
        const fixer = MARKUP_FIXERS.find((m) => m.id === f.id);
        outcome = fixer ? fixer.apply(source.text, { lang: options.lang }) : refused('no correction', 'sin corrección');
      }
      if (!current && 'content' in outcome && 'text' in source)
        current = { path, before: source.text, after: source.text, fixes: [] };
    }
    if ('refused' in outcome) {
      skip(f.id, f.path, outcome.refused);
      continue;
    }
    current ??= { path, before: null, after: '', fixes: [] };
    current.after = outcome.content;
    current.fixes.push({ id: f.id, path, change: outcome.change, class: kind });
    files.set(path, current);
  }
  return { files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)), skipped };
}

interface Entry {
  path: string;
  created: boolean;
  mode: number;
  before_sha256: string | null;
  after_sha256: string;
  backup: string | null;
}
interface Manifest {
  schema: typeof SCHEMA;
  id: string;
  status: 'pending' | 'applied' | 'restored';
  files: Entry[];
  fixes: Fix[];
}

const manifestPath = (id: string) => `${FIXES_DIR}/${id}/manifest.json`;
const saveManifest = (root: string, manifest: Manifest) =>
  writeFileAtomic(root, manifestPath(manifest.id), `${JSON.stringify(manifest, null, 2)}\n`);

/** Exclusive creation: a file that appeared meanwhile is never overwritten. */
async function create(root: string, path: string, content: string): Promise<boolean> {
  const handle = await open(join(root, path), 'wx', 0o644).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') return null;
    throw error;
  });
  if (!handle) return false;
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  return true;
}

export async function applyFixes(root: string, findings: Finding[], options: FixOptions): Promise<FixResult> {
  const language = options.language ?? 'en';
  if (options.lang !== undefined && !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(options.lang))
    throw new FokerError(
      'FKR-CFG-001',
      pick(['performance.lang is not a language tag', 'performance.lang no es un código de idioma'], language),
    );
  const unknown = (options.only ?? []).filter((id) => !FIXABLE.includes(id));
  if (unknown.length)
    throw new FokerError(
      'FKR-INP-001',
      `--only: ${unknown.join(', ')} ${pick(['has no fixer', 'no tiene corrección'], language)} (${FIXABLE.join(', ')})`,
    );
  const dryRun = Boolean(options.dryRun);
  if (!dryRun) await assertCleanTree(root, language);
  // Without `exclude`: a reference in an excluded file still keeps a dependency alive.
  const c = await collect(root, { exclude: [], secretGlobs: options.secretGlobs });
  const excluded = [...(options.exclude ?? [])];
  const { files, skipped } = await plan(
    c,
    findings.filter((f) => !matchGlobs(f.path, excluded)),
    options,
  );
  const result: FixResult = { applied: [], skipped, dry_run: dryRun, diffs: [] };
  if (dryRun) {
    result.applied = files.flatMap((f) => f.fixes);
    result.diffs = files.map((f) => ({ path: f.path, diff: unifiedDiff(f.path, f.before, f.after) }));
  } else if (files.length) {
    const id = `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomBytes(3).toString('hex')}`;
    const manifest: Manifest = { schema: SCHEMA, id, status: 'pending', files: [], fixes: [] };
    // The backups hold project content: they never belong in a commit.
    await writeFileAtomic(c.root, `${FIXES_DIR}/.gitignore`, '*\n');
    for (const [i, file] of files.entries()) {
      const mode = file.before === null ? 0o644 : (await lstat(join(c.root, file.path))).mode & 0o777;
      const backup = file.before === null ? null : String(i);
      if (backup !== null) {
        const stored = `${FIXES_DIR}/${id}/${backup}`;
        await writeFileAtomic(c.root, stored, file.before as string);
        await chmod(join(c.root, stored), 0o600);
      }
      manifest.files.push({
        path: file.path,
        created: file.before === null,
        mode,
        before_sha256: file.before === null ? null : sha256(file.before),
        after_sha256: sha256(file.after),
        backup,
      });
      manifest.fixes.push(...file.fixes);
    }
    // Everything needed to go back is on disk before the first file of the project changes.
    await saveManifest(c.root, manifest);
    const written = new Set<string>();
    for (const file of files) {
      await options.beforeWrite?.(file.path);
      const ok =
        file.before === null
          ? await create(c.root, file.path, file.after)
          : await writeIfUnchanged(c.root, file.path, file.before, file.after);
      if (ok) written.add(file.path);
      else
        for (const f of file.fixes)
          skipped.push({
            id: f.id,
            path: f.path,
            reason: pick(['it changed while it was being fixed', 'cambió mientras se corregía'], language),
          });
    }
    result.applied = files.filter((f) => written.has(f.path)).flatMap((f) => f.fixes);
    manifest.status = 'applied';
    manifest.files = manifest.files.filter((f) => written.has(f.path));
    manifest.fixes = result.applied;
    if (written.size) {
      await saveManifest(c.root, manifest);
      result.restore_id = id;
    } else await rm(join(c.root, FIXES_DIR, id), { recursive: true, force: true });
  }
  if (result.applied.some((f) => f.id === DEPENDENCY_ID)) result.install = installCommand(c);
  return result;
}

export interface RestoreResult {
  id: string;
  dry_run: boolean;
  /** Files put back (or that would be). */
  restored: string[];
  /** Files changed since the fix: while there is one, nothing is restored. */
  conflicts: string[];
  diffs: { path: string; diff: string }[];
}

const ID = /^[\w-]{1,64}$/;
/** Only what a fixer can write: an edited manifest must not turn `--restore` into a way to write anything. */
const RESTORABLE = /(\.html?|(^|\/)package\.json|^\.dockerignore)$/i;

/** A manifest or backup that came with the repository was not written by this checkout: it is not trusted. */
async function local(root: string, id: string): Promise<boolean> {
  const tracked = await gitRead(root, ['ls-files', '-z', '--', `:(literal)${FIXES_DIR}/${id}`]);
  return tracked === '' && (await direct(root, manifestPath(id)));
}

/** Paths `--restore` never writes, whatever a manifest says. */
const FOREIGN = /(^|\/)(node_modules|\.git|vendor|vendors|bower_components|third[_-]party)(\/|$)/i;

async function loadManifest(root: string, id: string): Promise<Manifest | null> {
  if (!(await local(root, id))) return null;
  const bytes = await readBytes(root, manifestPath(id), LIMITS.textBytes);
  if (!bytes) return null;
  try {
    const data = JSON.parse(bytes.toString('utf8')) as Manifest;
    const valid =
      data.schema === SCHEMA &&
      data.id === id &&
      Array.isArray(data.files) &&
      data.files.every(
        (f) =>
          typeof f.path === 'string' &&
          posix.normalize(f.path) === f.path &&
          !f.path.startsWith('..') &&
          !f.path.startsWith('/') &&
          RESTORABLE.test(f.path) &&
          !FOREIGN.test(f.path) &&
          (!f.created || f.path === '.dockerignore') &&
          typeof f.after_sha256 === 'string' &&
          Number.isInteger(f.mode) &&
          (f.created ? f.backup === null : /^\d{1,6}$/.test(String(f.backup))),
      );
    return valid ? data : null;
  } catch {
    return null;
  }
}

/** Latest application that has not been restored. */
async function latest(root: string): Promise<Manifest | null> {
  const ids = (await readdir(join(root, FIXES_DIR)).catch(() => [])).filter((id) => ID.test(id)).sort();
  for (const id of ids.reverse()) {
    const manifest = await loadManifest(root, id);
    if (manifest && manifest.status !== 'restored') return manifest;
  }
  return null;
}

/**
 * Puts the original bytes back. All or nothing: every file must hold what `--fix` wrote (or already be the
 * original, after an interrupted run), otherwise nothing is touched.
 */
export async function restoreFixes(
  root: string,
  options: FixOptions & { id?: string | undefined },
): Promise<RestoreResult> {
  const real = await realpath(root);
  const language = options.language ?? 'en';
  if (options.id !== undefined && !ID.test(options.id))
    throw new FokerError('FKR-INP-001', pick(['invalid restore id', 'id de restauración no válido'], language));
  const manifest = options.id ? await loadManifest(real, options.id) : await latest(real);
  if (!manifest)
    throw new FokerError(
      'FKR-INP-001',
      options.id
        ? `${pick(['no readable fix', 'no hay una corrección legible'], language)} "${options.id}"`
        : pick(['there is nothing to restore', 'no hay nada que restaurar'], language),
    );
  const result: RestoreResult = {
    id: manifest.id,
    dry_run: Boolean(options.dryRun),
    restored: [],
    conflicts: [],
    diffs: [],
  };
  const pending: { entry: Entry; current: string; original: string | null }[] = [];
  for (const entry of manifest.files) {
    const exists = await lstat(join(real, entry.path)).then(
      () => true,
      () => false,
    );
    const bytes =
      exists && (await direct(real, entry.path)) ? await readBytes(real, entry.path, LIMITS.textBytes) : null;
    const hash = bytes ? sha256(bytes) : null;
    // Never written (interrupted) or already restored.
    if (entry.created ? !exists : hash === entry.before_sha256) continue;
    let original: string | null = null;
    if (!entry.created) {
      const backup = await readBytes(real, `${FIXES_DIR}/${manifest.id}/${entry.backup}`, LIMITS.textBytes);
      if (backup && sha256(backup) === entry.before_sha256) original = backup.toString('utf8');
    }
    // Only the fix creates untracked files: anything else it could have edited is tracked.
    const tracked =
      entry.created || (await gitRead(real, ['ls-files', '-z', '--', `:(literal)${entry.path}`])) === `${entry.path}\0`;
    if (
      !tracked ||
      forbidden(entry.path, options) ||
      hash !== entry.after_sha256 ||
      (!entry.created && original === null)
    )
      result.conflicts.push(entry.path);
    else pending.push({ entry, current: (bytes as Buffer).toString('utf8'), original });
  }
  if (result.conflicts.length) return result;
  for (const { entry, current, original } of pending) {
    if (options.dryRun) result.diffs.push({ path: entry.path, diff: unifiedDiff(entry.path, current, original) });
    else {
      await options.beforeWrite?.(entry.path);
      if (original === null) await rm(join(real, entry.path));
      // The mode stays as the file has it: a fix never changes it, so a manifest must not either.
      else if (!(await writeIfUnchanged(real, entry.path, current, original))) {
        result.conflicts.push(entry.path);
        return result;
      }
    }
    result.restored.push(entry.path);
  }
  if (!options.dryRun) await saveManifest(real, { ...manifest, status: 'restored' });
  return result;
}
