import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, parse, relative, sep } from 'node:path';
import { FokerError, matchGlobs, normalizePath } from '@foker/core';
import { loadConfig } from './config.js';

/** Links followed before giving up, as the kernel does. */
const MAX_LINKS = 40;

/**
 * Whether `id`, or any link met on the way to its destination, names a secret file. Same rule as the project map
 * (`crates/foker-map/src/discover.rs`). A hard link has no destination: only its own name is known.
 */
export async function leadsToSecret(root: string, id: string, globs: string[]): Promise<boolean> {
  const base = await realpath(root);
  // Upper and lower case count as equal, as in the map: on macOS and Windows they are the same file.
  const lower = globs.map((glob) => glob.toLowerCase());
  const hidden = (path: string) => {
    const inside = relative(base, path);
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return false;
    const id = inside.split(sep).join('/').normalize('NFC');
    return matchGlobs(id, globs) || matchGlobs(id.toLowerCase(), lower);
  };
  let at = base;
  let hops = 0;
  const rest = id.split('/').reverse();
  for (let name = rest.pop(); name !== undefined; name = rest.pop()) {
    if (name === '' || name === '.') continue;
    if (name === '..') {
      at = join(at, '..');
      continue;
    }
    const next = join(at, name);
    const info = await lstat(next).catch(() => null);
    if (!info?.isSymbolicLink()) {
      at = next;
      continue;
    }
    if (++hops > MAX_LINKS || hidden(join(next, ...[...rest].reverse()))) return true;
    const target = await readlink(next);
    const top = parse(target).root;
    if (isAbsolute(target)) at = top;
    rest.push(...target.slice(top.length).split(/[\\/]/).reverse());
  }
  return hidden(at) || hidden(await realpath(at).catch(() => at));
}

/** Throws when `id`, a document that goes to an agent, is reached through links that lead to a secret file. */
export async function refuseSecretLink(root: string, id: string, secretGlobs: () => Promise<string[]>): Promise<void> {
  const real = await realpath(join(root, id)).catch(() => null);
  // Nothing to read (the reader reports it), or no link on the way.
  if (real === null || real === join(await realpath(root), id)) return;
  if (await leadsToSecret(root, id, await secretGlobs()))
    throw new FokerError('FKR-POL-001', `${id} es un enlace a un archivo secreto: no se lee.`);
}

/** Reads one of Foker's own documents, which goes to an agent, unless it leads to a secret file. */
export async function readProjectDocument(root: string, id: string, configPath?: string): Promise<string> {
  const path = join(root, normalizePath(root, id));
  await refuseSecretLink(
    root,
    id,
    async () => (await loadConfig(root, configPath ? { configPath } : {})).policy.secret_globs,
  );
  return readFile(path, 'utf8');
}
