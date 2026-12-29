/**
 * FTIE-4 · Baseline Integrity Gate.
 *
 * El delta de una tarea (`diffSinceBaseline`) compara con el estado del working tree en `begin`. Lo que ya
 * estaba modificado antes de `begin` (cambios preexistentes) no aparece en él, pero sí en el commit: así
 * fue como el primer cierre de FTIE-3 evaluó un delta vacío con 45 cambios reales.
 *
 * Estrategia elegida: validación completa del candidato contra la referencia confiable (el commit de
 * `begin`). Cada ruta sucia en `begin` cuyo contenido actual (modo y oid Git) difiere del commit de
 * `begin` se adopta de forma explícita: entra en el delta de seguridad que ven scope, policy y
 * secret-scan, y queda registrada en la evidencia sellada. Abrir la tarea tarde no excluye nada.
 */
import { constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import type { TaskChange } from '@foker/schemas';
import { assertOpenedPathIsRegular } from '../fs-bounded.js';
import { gitOptional, readLinkGit } from './git-io.js';
import { blobOid, treeEntries } from './snapshot.js';

export interface PreexistingChange extends TaskChange {
  /** Modo Git en la referencia confiable y en el candidato (`null`: no existe). */
  base_mode: string | null;
  mode: string | null;
}

/** Result of {@link probePath}: what a path is, learned without a separate check-then-read step. */
export type PathProbe =
  | { kind: 'missing' | 'symlink' | 'directory' | 'other' }
  | { kind: 'file'; mode: number; data: Buffer | undefined };

/**
 * Classifies `path` and, for regular files, optionally reads it. Type, mode and content come from one open
 * descriptor, so the path cannot be swapped between the check and the read. Symbolic links are never
 * followed. `lstat` runs only when the open fails (dangling or directory targets) or on platforms without
 * `O_NOFOLLOW`; it only classifies, nothing is read through the path afterwards.
 */
export async function probePath(path: string, readData: boolean): Promise<PathProbe> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const info = await lstat(path).catch(() => null);
    if (!info) return { kind: 'missing' };
    if (info.isSymbolicLink()) return { kind: 'symlink' };
    if (info.isDirectory()) return { kind: 'directory' };
    if (info.isFile()) throw error;
    return { kind: 'other' };
  }
  try {
    const info = await handle.stat();
    // Fail closed: a link, a swapped file or an uninspectable path is never reported as a regular file.
    if (!(await assertOpenedPathIsRegular(handle, path))) {
      // Keep the pre-existing classification when the path is a readable link; anything else stays 'other'.
      const linkInfo = await lstat(path).catch(() => null);
      return { kind: linkInfo?.isSymbolicLink() ? 'symlink' : 'other' };
    }
    if (info.isDirectory()) return { kind: 'directory' };
    if (!info.isFile()) return { kind: 'other' };
    return { kind: 'file', mode: info.mode, data: readData ? await handle.readFile() : undefined };
  } finally {
    await handle.close();
  }
}

/** Type, mode and Git object of a path as it is now; `null` when it is not there. */
export async function currentEntry(
  root: string,
  path: string,
  format: 'sha1' | 'sha256',
): Promise<{ mode: string; oid: string; lf?: string } | null> {
  const full = join(root, path);
  const probe = await probePath(full, true);
  if (probe.kind === 'missing') return null;
  if (probe.kind === 'symlink') return { mode: '120000', oid: blobOid(await readLinkGit(full), format) };
  if (probe.kind === 'directory') {
    // Another repository is one entry for Git. Any other folder is not: its files are listed one by one.
    if (!(await lstat(join(full, '.git')).catch(() => null))) return null;
    return { mode: '160000', oid: (await gitOptional(full, ['rev-parse', '--verify', '-q', 'HEAD'])) ?? '' };
  }
  if (probe.kind !== 'file') return { mode: 'other', oid: '' };
  const data = probe.data ?? Buffer.alloc(0);
  const mode = probe.mode & 0o111 ? '100755' : '100644';
  if (!data.includes('\r\n')) return { mode, oid: blobOid(data, format) };
  const lf = Buffer.from(data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
  return { mode, oid: blobOid(data, format), lf: blobOid(lf, format) };
}

/**
 * Cambios preexistentes que siguen formando parte del candidato.
 * @param gitRoot repositorio donde se lee la referencia confiable (el working tree real).
 * @param contentRoot raíz cuyo contenido se evalúa (el working tree o el snapshot aislado).
 * @param seen rutas que el delta de la tarea ya contiene.
 * @param held what Git says that differs now from the trusted commit: the disk can be equal and the index not.
 */
export async function preexistingChanges(
  gitRoot: string,
  contentRoot: string,
  trustedBase: string | null,
  dirtyAtBegin: readonly string[],
  seen: ReadonlySet<string>,
  held: ReadonlySet<string> = new Set(),
): Promise<PreexistingChange[]> {
  const pending = dirtyAtBegin.filter((p) => !seen.has(p));
  if (!pending.length) return [];
  const format = ((await gitOptional(gitRoot, ['rev-parse', '--show-object-format']))?.trim() ?? 'sha1') as
    | 'sha1'
    | 'sha256';
  const base = trustedBase ? await treeEntries(gitRoot, trustedBase) : new Map<string, { mode: string; oid: string }>();
  const out: PreexistingChange[] = [];
  for (const path of [...new Set(pending)].sort()) {
    const before = base.get(path) ?? null;
    // A copy does not hold the repositories that are inside: they are read where they are.
    const inside = await currentEntry(gitRoot, path, format);
    const now = inside?.mode === '160000' ? inside : await currentEntry(contentRoot, path, format);
    if (!held.has(path)) {
      if (!before && !now) continue;
      if (before && now && before.mode === now.mode) {
        if (before.oid === now.oid) continue;
        // `core.autocrlf` writes other line endings than the ones that Git holds.
        if (now.lf === before.oid) continue;
      }
    }
    out.push({
      path,
      change: !before ? 'added' : !now ? 'deleted' : 'modified',
      base_mode: before?.mode ?? null,
      mode: now?.mode ?? null,
    });
  }
  return out;
}
