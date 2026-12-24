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
  const hidden = (path: string) => {
    const inside = relative(base, path);
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return false;
    return matchGlobs(inside.split(sep).join('/').normalize('NFC'), globs);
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

/** Reads one of Foker's own documents, which goes to an agent, unless it leads to a secret file. */
export async function readProjectDocument(root: string, id: string, configPath?: string): Promise<string> {
  const path = join(root, normalizePath(root, id));
  const text = await readFile(path, 'utf8');
  if ((await realpath(path)) !== join(await realpath(root), id)) {
    const { policy } = await loadConfig(root, configPath ? { configPath } : {});
    if (await leadsToSecret(root, id, policy.secret_globs))
      throw new FokerError('FKR-POL-001', `${id} es un enlace a un archivo secreto: no se lee.`);
  }
  return text;
}
