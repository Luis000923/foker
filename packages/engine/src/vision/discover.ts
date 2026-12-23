/** Finds the images of a project: tracked and untracked-but-not-ignored files, without following links. */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { matchGlobs } from '@foker/core';
import { gitRead } from '../git.js';
import { IMAGE_EXTENSIONS, readProjectText } from './files.js';

export const MAX_IMAGES = 2000;
const MAX_ENTRIES = 50_000;
const MAX_DEPTH = 24;
const SKIPPED_DIRS = new Set(['node_modules', '.git', '.foker', 'dist', 'build', 'target', 'coverage', '.next']);

export interface Discovery {
  files: string[];
  truncated: boolean;
}

export interface DiscoverOptions {
  secretGlobs: string[];
  exclude?: string[];
}

/**
 * Globs equivalent to the simple patterns of the root `.gitignore`, used only without Git. Negations are not
 * supported: they would only re-include files, so ignoring them errs on the side of reading less.
 */
async function ignoreGlobs(root: string): Promise<string[]> {
  const text = (await readProjectText(root, '.gitignore', 64 * 1024)) ?? '';
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('!') && line.length < 200)
    .slice(0, 200)
    .flatMap((line) => {
      const anchored = line.startsWith('/') || line.replace(/\/$/, '').includes('/');
      const body = line.replace(/^\/+|\/+$/g, '');
      const base = anchored ? body : `**/${body}`;
      return [base, `${base}/**`];
    })
    .filter(validGlob);
}

function validGlob(glob: string): boolean {
  try {
    matchGlobs('probe', [glob]);
    return true;
  } catch {
    return false;
  }
}

async function walk(root: string, ignored: string[]): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let seen = 0;
  let truncated = false;
  const visit = async (dir: string, depth: number): Promise<void> => {
    const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (++seen > MAX_ENTRIES || depth > MAX_DEPTH) {
        truncated = true;
        return;
      }
      const id = dir ? `${dir}/${entry.name}` : entry.name;
      if (ignored.length && matchGlobs(id, ignored)) continue;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) await visit(id, depth + 1);
      } else if (entry.isFile()) files.push(id);
    }
  };
  await visit('', 0);
  return { files, truncated };
}

/** Image ids of the project, sorted. Secret, excluded and linked files are left out. */
export async function discoverImages(root: string, options: DiscoverOptions): Promise<Discovery> {
  const tracked = await gitRead(root, ['ls-files', '-z']);
  const untracked =
    tracked === null ? null : await gitRead(root, ['ls-files', '-z', '--others', '--exclude-per-directory=.gitignore']);
  const found =
    tracked === null || untracked === null
      ? await walk(root, await ignoreGlobs(root))
      : { files: `${tracked}${untracked}`.split('\0').filter(Boolean), truncated: false };
  const skipped = [...options.secretGlobs, ...(options.exclude ?? [])];
  const files: string[] = [];
  let truncated = found.truncated;
  for (const id of [...new Set(found.files)].sort()) {
    if (!IMAGE_EXTENSIONS.test(id) || id.split('/').some((part) => SKIPPED_DIRS.has(part))) continue;
    if (skipped.length && (matchGlobs(id, skipped) || matchGlobs(id.toLowerCase(), options.secretGlobs))) continue;
    const info = await lstat(join(root, id)).catch(() => undefined);
    if (!info?.isFile()) continue;
    if (files.length >= MAX_IMAGES) {
      truncated = true;
      break;
    }
    files.push(id);
  }
  return { files, truncated };
}
