import { realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { FokerError, loadConfig, matchGlobs } from '@foker/engine';
import { findProjectRoot } from './root.js';
import type { Context } from './types.js';

/** The part of the context that a path depends on. */
export type Place = Pick<Context, 'cwd' | 'flags'>;

/** A path typed by a person is relative to where they are, not to the project root found above it. */
export const fromHere = (ctx: Place, path: string): string => resolve(ctx.flags['cwd'] ? ctx.cwd : process.cwd(), path);

/** Spellings of `file` that a glob can name: its path in the project and its name; outside, every path tail. */
function names(root: string, file: string): string[] {
  const local = relative(root, file);
  if (local && !isAbsolute(local) && local.split(sep)[0] !== '..') return [local.split(sep).join('/'), basename(file)];
  const parts = file.split(/[\\/]/).filter(Boolean);
  return parts.map((_, i) => parts.slice(i).join('/'));
}

/**
 * Absolute path of a file given on the command line. A secret path (`policy.secret_globs`) is refused before it
 * is opened: these commands print or store what they read, and the host hooks only see the command, not the file.
 * The real path is checked too, so a linked directory does not hide a secret one.
 */
export async function userFile(ctx: Place, path: string): Promise<string> {
  // Globs are written from the project root, also when the command works in a folder below it.
  const root = findProjectRoot(ctx.cwd);
  const file = fromHere(ctx, path);
  const { policy } = await loadConfig(root);
  const real = await realpath(file).catch(() => undefined);
  const spellings = [...names(root, file), ...(real ? names(await realpath(root), real) : [])];
  // Lower case as well: a case-insensitive file system would otherwise open `.ENV`.
  if (
    spellings.some(
      (name) => matchGlobs(name, policy.secret_globs) || matchGlobs(name.toLowerCase(), policy.secret_globs),
    )
  )
    throw new FokerError('FKR-POL-001', `${JSON.stringify(path)}: secret path, never read (policy.secret_globs)`);
  return file;
}
