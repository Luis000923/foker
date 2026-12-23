import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { gitRead } from '@foker/engine';

/**
 * Issue #24: a native search shows the lines of the files it walks, so naming no secret file is not enough. ripgrep's
 * rules (an include overrides .gitignore, .ignore files re-include) are not emulated: the question is which secret
 * files exist inside the searched path, and the search passes only when it certainly reads none of them.
 */

/** Entries a directory outside git is walked over; a larger one cannot be checked. */
const MAX_WALK = 20_000;
const LIMITS = { timeoutMs: 5000, maxBufferBytes: 64 * 1024 * 1024 };
const IGNORE_FILES = ['.ignore', '.rgignore'];

/**
 * The include forms judged: `*.ext` and `*.{a,b}`, optionally after `**\/` or a literal directory. Each component is
 * one character class up to a fixed separator, so matching takes linear time.
 */
const SAFE_INCLUDE = /^(?:\*\*\/|(?:[\w-][\w.-]*\/)+(?:\*\*\/)?)?\*\.(?:(\w+)|\{(\w+(?:,\w+)*)\})$/;
export const SAFE_FORMS = '«*.ext» o «*.{ext1,ext2}», con un directorio literal o «**/» delante';

const inside = (from: string, to: string) => {
  const path = relative(from, to);
  return path === '' || (path !== '..' && !/^\.\.[\\/]/.test(path) && !isAbsolute(path));
};

interface Found {
  /** Existing secret files inside the searched path. */
  secrets: string[];
  /** Whether each of them is left out by .gitignore or .git/info/exclude, so a search without include skips it. */
  skipped: boolean;
}

/** `secret_globs` as git pathspecs matching at any depth; none when git cannot express one (braces). */
function pathspecs(globs: string[], foldCase: boolean): string[] {
  if (globs.some((g) => g.includes('{'))) return [];
  const magic = foldCase ? ':(glob,icase)' : ':(glob)';
  return globs.map((g) => `${magic}${g.startsWith('**/') ? g : `**/${g}`}`);
}

/** Bounded walk, for a directory git does not know. Links are not followed, as the search does not. */
function walk(start: string): string[] | 'too-large' {
  const files: string[] = [];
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
      if (++entries > MAX_WALK) return 'too-large';
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.git') pending.push(full);
      } else if (entry.isFile()) files.push(full);
    }
  }
  return files;
}
const list = (dir: string) => readdirSync(dir, { withFileTypes: true });

const isFile = (path: string) => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * Looks in the repository at `base` (and the repositories inside it, which git lists apart) for the secret files under
 * `start`. Ignored and untracked files are included: git is asked for names, not for what it would commit.
 */
async function secretsIn(
  base: string,
  start: string,
  specs: string[],
  isSecret: (file: string) => boolean,
): Promise<Found | 'too-large'> {
  const git = async (...args: string[]) => (await gitRead(base, ['ls-files', '-z', ...args], LIMITS))?.split('\0');
  const [index, others, tracked] = await Promise.all([git('--stage'), git('--others'), git('--', ...specs)]);
  const wanted = (file: string) => inside(start, file) && isFile(file) && isSecret(file);
  if (!index || !others || !tracked) {
    const files = walk(start);
    return files === 'too-large' ? files : { secrets: files.filter(wanted), skipped: false };
  }
  const all = [...others, ...index.map((line) => line.slice(line.indexOf('\t') + 1))].filter(Boolean);
  // .ignore files can bring back what .gitignore leaves out.
  const reincluding = all.some((path) => IGNORE_FILES.includes(basename(path)));
  const untracked = specs.length ? ((await git('--others', '--', ...specs)) ?? []) : others;
  const secrets = [...new Set([...tracked, ...untracked].filter(Boolean))]
    .map((path) => resolve(base, path))
    .filter(wanted);
  let skipped = !reincluding && secrets.length > 0;
  if (skipped) {
    const ignored = new Set((await git('--others', '--ignored', '--exclude-standard', '--', ...specs)) ?? []);
    // A directory named by the search is read even when it is ignored itself.
    const directories = (await git('--others', '--ignored', '--exclude-standard', '--directory')) ?? [];
    skipped =
      secrets.every((file) => ignored.has(relative(base, file).replaceAll('\\', '/'))) &&
      !directories.some((d) => d.endsWith('/') && start !== base && inside(resolve(base, d), start));
  }
  // Nested repositories and submodules: git lists the directory only.
  const nested = [
    ...others.filter((path) => path.endsWith('/')),
    ...index.filter((line) => line.startsWith('160000 ')).map((line) => line.slice(line.indexOf('\t') + 1)),
  ];
  // Without pathspecs: there they would be relative to that repository, and `secrets/**` would miss one inside `secrets/`.
  for (const path of nested) {
    const repository = resolve(base, path);
    if (!inside(repository, start) && !inside(start, repository)) continue;
    let found: Found | 'too-large';
    if (existsSync(join(repository, '.git')))
      found = await secretsIn(repository, inside(repository, start) ? start : repository, [], isSecret);
    else {
      const files = walk(repository);
      found = files === 'too-large' ? files : { secrets: files.filter(wanted), skipped: false };
    }
    if (found === 'too-large') return found;
    if (found.secrets.length) {
      skipped = (secrets.length === 0 || skipped) && found.skipped;
      secrets.push(...found.secrets);
    }
  }
  return { secrets, skipped: skipped && !reincluding };
}

export interface SearchVerdict {
  /** The secret file the search could read, relative to the searched path; `'too-large'` when it cannot be checked. */
  hit: string | 'too-large';
}

export async function judgeSearch(
  root: string,
  directory: string,
  include: string | undefined,
  globs: string[],
  foldCase: boolean,
  isSecret: (file: string) => boolean,
): Promise<SearchVerdict | undefined> {
  let start: string;
  try {
    start = realpathSync(resolve(directory));
    // A file named by the search is judged as any other read.
    if (!statSync(start).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  let project = resolve(root);
  try {
    project = realpathSync(project);
  } catch {
    // Judged as written.
  }
  // From the project root, so that a glob naming a directory above the searched path still matches.
  const base = inside(project, start) ? project : start;
  const found = await secretsIn(base, start, pathspecs(globs, foldCase), isSecret).catch(() => 'too-large' as const);
  if (found === 'too-large') return { hit: found };
  const [first] = found.secrets;
  if (first === undefined) return undefined;
  const name = (file: string) => relative(start, file).replaceAll('\\', '/');
  if (include === undefined) {
    let parent = start;
    let reincluding = false;
    for (;;) {
      reincluding ||= IGNORE_FILES.some((f) => existsSync(join(parent, f)));
      if (dirname(parent) === parent) break;
      parent = dirname(parent);
    }
    return found.skipped && !reincluding ? undefined : { hit: name(first) };
  }
  const safe = SAFE_INCLUDE.exec(include);
  if (!safe) return { hit: name(first) };
  const extensions = (safe[1] ?? safe[2] ?? '').toLowerCase().split(',');
  const read = found.secrets.find((file) => extensions.some((e) => basename(file).toLowerCase().endsWith(`.${e}`)));
  return read === undefined ? undefined : { hit: name(read) };
}
