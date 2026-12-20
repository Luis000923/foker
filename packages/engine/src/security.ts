import { constants } from 'node:fs';
import { type FileHandle, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { FokerError } from '@foker/core';
import { scanSecurity } from '@foker/policy';
import type { Finding } from '@foker/schemas';
import { readHandleBounded } from './fs-bounded.js';

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.foker', 'dist', 'build', 'coverage', 'target', '.turbo']);
const EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 20_000;

/**
 * Reads a regular file through a single descriptor so the size check and the read cannot diverge.
 * Returns `undefined` when the file is missing, is not a regular file or exceeds `max` bytes.
 */
async function readBounded(path: string, max: number): Promise<Buffer | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A link swapped in after listing (ELOOP) is skipped like any other non-regular file.
    if (code === 'ENOENT' || code === 'ELOOP') return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > max) return undefined;
    return (await readHandleBounded(handle, max)) ?? undefined;
  } finally {
    await handle.close();
  }
}

export interface SecurityReport {
  scanned: number;
  findings: Finding[];
}

/** `child` está dentro de `parent` (o es él). `..config` es un nombre válido, no un salto al padre. */
export function isInside(parent: string, child: string): boolean {
  const inside = relative(parent, child);
  return !(inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside));
}

/** Recorre `root` (o `subdir`) sin seguir enlaces y aplica las reglas de `@foker/policy`. */
export async function checkSecurity(projectRoot: string, subdir = '.'): Promise<SecurityReport> {
  // Resuelve enlaces antes de comparar: un `subdir` symlink no puede escapar de `root`.
  const root = await realpath(projectRoot);
  const files: { path: string; content: string }[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= MAX_FILES) return;
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(path);
      } else if (entry.isFile() && EXTENSIONS.test(entry.name)) {
        const buffer = await readBounded(path, MAX_BYTES);
        if (buffer) files.push({ path: relative(root, path).split(sep).join('/'), content: buffer.toString('utf8') });
      }
    }
  }
  const start = await realpath(resolve(root, subdir)).catch((error: NodeJS.ErrnoException) => {
    throw new FokerError('FKR-INP-001', `Ruta inaccesible: ${subdir} (${error.code ?? 'error'})`);
  });
  if (!isInside(root, start)) throw new FokerError('FKR-INP-001', 'La ruta debe estar dentro del proyecto');
  await walk(start);
  return { scanned: files.length, findings: scanSecurity(files) };
}
