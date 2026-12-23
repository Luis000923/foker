import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { gitIgnoredPaths } from '@foker/engine';

/** Entries a search is checked over; a larger tree is not verified, and the search is denied. */
const MAX_ENTRIES = 20_000;

/**
 * ripgrep `--glob` as a regular expression: `*` and `?` stay inside a name, `**` crosses, `{a,b}` alternates. A form
 * not handled here (negation, classes, nested braces) returns undefined, so it excludes nothing.
 */
function globPattern(glob: string): RegExp | undefined {
  if (/^!|\[|\\|\{[^}]*\{/.test(glob)) return undefined;
  const source = glob.replace(/\*\*\/|\*\*|\*|\?|\{([^{}]*)\}|[.+^$()|{}]/g, (token, list?: string) => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    if (token === '?') return '[^/]';
    if (list !== undefined) return `(?:${list.split(',').map(escapeGlob).join('|')})`;
    return `\\${token}`;
  });
  return new RegExp(`^${source}$`, 'i');
}
const escapeGlob = (part: string) =>
  part
    .replace(/[.+^$()|]/g, '\\$&')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]');

/**
 * Issue #24: a native search shows the lines of the files it walks, so naming no secret file is not enough. Returns
 * the first secret file under `directory` that the search would read: not left out by `.gitignore` (ripgrep skips
 * those) nor by `include`. `'too-large'` when the tree has more entries than can be checked.
 */
export async function secretInSearch(
  directory: string,
  include: string | undefined,
  isSecret: (file: string) => boolean,
): Promise<string | 'too-large' | undefined> {
  const start = resolve(directory);
  try {
    if (!statSync(start).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const ignored = await gitIgnoredPaths(start).catch(() => null);
  const only = include ? globPattern(include) : undefined;
  const pending = [start];
  let entries = 0;
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    let found: ReturnType<typeof list>;
    try {
      found = list(dir);
    } catch {
      continue;
    }
    for (const entry of found) {
      if (++entries > MAX_ENTRIES) return 'too-large';
      const full = join(dir, entry.name);
      const id = relative(start, full).replaceAll('\\', '/');
      // Links are not followed by the search.
      if (entry.isDirectory()) {
        if (entry.name !== '.git' && !ignored?.directories.has(id)) pending.push(full);
      } else if (entry.isFile() && !ignored?.files.has(id)) {
        if (only && !only.test(include?.includes('/') ? id : entry.name)) continue;
        if (isSecret(full)) return id;
      }
    }
  }
  return undefined;
}
const list = (dir: string) => readdirSync(dir, { withFileTypes: true });
