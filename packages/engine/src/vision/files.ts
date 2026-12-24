/**
 * Bounded, contained reading of project files for the Vision Engine. Secret paths are refused before any
 * file system access, links are never followed and the content is read through one descriptor.
 */
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { FokerError, matchGlobs, normalizePath } from '@foker/core';
import { assertOpenedPathIsRegular, readHandleBounded } from '../fs-bounded.js';
import { visionError } from './messages.js';

/** Maximum encoded size of a raster image (matches the native default). */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Maximum size of an SVG document. */
export const MAX_SVG_BYTES = 2 * 1024 * 1024;

export const RASTER_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp)$/i;
export const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

export interface FileStat {
  size: number;
  mtimeMs: number;
  /** Changes with any write, even when the modification time is restored afterwards. */
  ctimeMs: number;
}

const refused = (en: string, es: string) => visionError('FKR-POL-001', en, es);

/** Root-relative id of a path given relative to the root or absolute. Outside the root it is refused. */
export function projectId(root: string, input: string): string {
  const local = isAbsolute(input) ? relative(root, input).split(sep).join('/') || '.' : input;
  return normalizePath(root, local);
}

/**
 * Normalizes `input` against `root` and checks that it is not a secret path and that no component is a link.
 * Returns the root-relative id and the size and time of the file, or `undefined` for the stat of a missing one.
 */
export async function inspectPath(
  root: string,
  input: string,
  secretGlobs: string[],
): Promise<{ id: string; stat?: FileStat }> {
  const id = projectId(root, input);
  // Both spellings: a case-insensitive file system would otherwise open `.ENV`.
  if (matchGlobs(id, secretGlobs) || matchGlobs(id.toLowerCase(), secretGlobs))
    throw refused(
      `${id}: secret path, never read (policy.secret_globs)`,
      `${id}: ruta de secretos, nunca se lee (policy.secret_globs)`,
    );
  let current = root;
  const parts = id.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { id };
      throw error;
    }
    if (info.isSymbolicLink())
      throw refused(`${id}: symbolic links are not followed`, `${id}: no se siguen enlaces simbólicos`);
    if (index < parts.length - 1) {
      if (!info.isDirectory()) return { id };
    } else {
      if (!info.isFile()) throw refused(`${id}: not a regular file`, `${id}: no es un archivo normal`);
      return {
        id,
        stat: { size: Number(info.size), mtimeMs: Number(info.mtimeMs), ctimeMs: Number(info.ctimeMs) },
      };
    }
  }
  return { id };
}

/** Reads an image after {@link inspectPath}. */
export async function readImage(
  root: string,
  input: string,
  secretGlobs: string[],
): Promise<{ id: string; bytes: Buffer; stat: FileStat }> {
  const { id, stat } = await inspectPath(root, input, secretGlobs);
  if (!stat) throw visionError('FKR-INP-001', `${id}: file not found`, `${id}: no existe el archivo`);
  if (!IMAGE_EXTENSIONS.test(id))
    throw visionError('FKR-INP-001', `${id}: not a supported image type`, `${id}: tipo de imagen no admitido`);
  const max = /\.svg$/i.test(id) ? MAX_SVG_BYTES : MAX_IMAGE_BYTES;
  const path = join(root, id);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!(await assertOpenedPathIsRegular(handle, path)) || !(await handle.stat()).isFile())
      throw refused(`${id}: symbolic links are not followed`, `${id}: no se siguen enlaces simbólicos`);
    const bytes = await readHandleBounded(handle, max);
    if (!bytes) throw visionError('FKR-INP-001', `${id}: larger than ${max} bytes`, `${id}: supera los ${max} bytes`);
    return { id, bytes, stat };
  } finally {
    await handle.close();
  }
}

/** Small text file of the project, or `undefined` when it is missing, linked, not regular or too large. */
export async function readProjectText(root: string, id: string, max: number): Promise<string | undefined> {
  const path = join(root, id);
  try {
    if (!(await inspectPath(root, id, [])).stat) return undefined;
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!(await assertOpenedPathIsRegular(handle, path))) return undefined;
      return (await readHandleBounded(handle, max))?.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof FokerError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
