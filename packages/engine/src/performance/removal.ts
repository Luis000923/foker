/**
 * Whether a dependency that nothing references can be removed with high confidence. Every doubt is a reason
 * to refuse: the analysis says "not referenced", this has to show that nothing else can load it.
 */
import { lstat, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative } from 'node:path';
import { matchGlobs } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import { gitRead } from '../git.js';
import { references } from './dependencies.js';
import { type Collection, LIMITS, readBytes } from './files.js';
import type { Text } from './finding.js';
import { mask } from './scan.js';

const LOCKS = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|bun\.lockb|npm-shrinkwrap\.json)$/;
const CONVENTION =
  /(^|[-/.@])(plugin|preset|loader|config|transformer|transform|reporter|adapter|resolver|addon|polyfill|register|types)([-/.]|$)|^@types\/|^(babel|eslint|prettier|postcss|rollup|webpack|vite|jest|karma|grunt|gulp|stylelint|remark|rehype|tailwind)/i;
/** Runtimes and helpers that compilers and bundlers import on their own: no source file has to name them. */
const INJECTED =
  /^(@babel\/runtime.*|babel-runtime|babel-polyfill|@swc\/helpers|@oxc-project\/runtime|regenerator-runtime|core-js.*|tslib|react|react-dom|preact|solid-js|vue|svelte|@emotion\/react)$/;
/** Caps of the repository search and of the walk over installed packages: beyond them nothing is removed. */
const SEARCH = { files: 20_000, fileBytes: 8 * 1024 * 1024, totalBytes: 256 * 1024 * 1024, packages: 20_000 };
/** `require(x)`, `import(x)` or a template with a hole: any package could be loaded. */
const COMPUTED = /\b(?:require(?:\.resolve)?|import)\s*\(\s*(?!(["'`])(?:(?!\1|\$\{)[^\\\n])*\1\s*[),])/;
const OTHER_FIELDS = [
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
  'bundleDependencies',
  'bundledDependencies',
  'overrides',
  'resolutions',
  'pnpm',
];
const PACKAGE_NAME = /^(@[\w-][\w.-]*\/)?[\w-][\w.-]*$/;

/**
 * `createRequire` gives a loader any name: only `const require = createRequire(…)`, whose calls `COMPUTED`
 * reads, is followed. Imports of the function itself are not uses.
 */
function aliasedRequire(code: string): boolean {
  const rest = code
    .replace(/\bimport\s*\{[^{}]*\}\s*from\b|\b(?:const|let|var)\s*\{[^{}]*\}\s*=/g, (clause) =>
      /createRequire\s*(?:as\b|:)/.test(clause) ? clause : '',
    )
    .replace(/\brequire\s*=\s*createRequire\s*\(/g, '');
  return /\bcreateRequire\b/.test(rest);
}

/** Directories of ignored content that is built or cached, never written by a person. */
const GENERATED_DIRS =
  /(^|\/)(node_modules|\.git|\.foker|dist|build|out|target|coverage|\.next|\.nuxt|\.turbo|\.cache)$/;
const IGNORED_CAP = 2000;

/**
 * Git-ignored files written by hand (local scripts) can load the package too. Bounded: what cannot be searched
 * within the cap is doubt. Secret files are never opened.
 */
async function ignoredMention(top: string, mention: RegExp): Promise<Text | null> {
  const list = await gitRead(top, [
    'ls-files',
    '-z',
    '--others',
    '--ignored',
    '--exclude-per-directory=.gitignore',
    '--directory',
  ]);
  if (list === null) return ['ignored files cannot be listed', 'no se pueden listar los archivos ignorados'];
  const queue = list.split('\0').filter(Boolean);
  let seen = 0;
  while (queue.length) {
    const entry = (queue.pop() as string).replace(/\/$/, '');
    if (GENERATED_DIRS.test(entry) || matchGlobs(entry, [...DEFAULT_POLICY.secret_globs])) continue;
    if (++seen > IGNORED_CAP)
      return ['there are too many ignored files to search', 'hay demasiados archivos ignorados para buscar'];
    const info = await lstat(join(top, entry)).catch(() => null);
    if (info?.isDirectory()) queue.push(...(await readdir(join(top, entry))).map((name) => `${entry}/${name}`));
    else if (info?.isFile()) {
      const bytes = await readBytes(top, entry, SEARCH.fileBytes);
      const text = bytes ? decode(bytes) : null;
      if (text === null) return incomplete(entry);
      if (mention.test(text))
        return [`${entry}, ignored by Git, mentions it`, `${entry}, ignorado por Git, la menciona`];
    }
  }
  return null;
}

type Manifest = Record<string, unknown>;

const object = (value: unknown): Manifest => (value && typeof value === 'object' ? (value as Manifest) : {});

/** `package.json` of an installed package, looked up from `dir` to the root. */
async function installed(root: string, dir: string, name: string): Promise<Manifest | null> {
  if (!PACKAGE_NAME.test(name)) return null;
  for (let at = dir; ; at = posix.dirname(at)) {
    const bytes = await readBytes(root, posix.join(at, 'node_modules', name, 'package.json'), LIMITS.textBytes);
    if (bytes) {
      try {
        return object(JSON.parse(bytes.toString('utf8')));
      } catch {
        return null;
      }
    }
    if (at === '.') return null;
  }
}

interface Repository {
  /** Decoded text of every tracked (or untracked and not ignored) file, `package.json` and lockfiles aside. */
  sources: { path: string; text: string }[];
  manifests: { path: string; text: string }[];
  /** Why the search is not complete. */
  unread: Text | null;
}

const incomplete = (path: string): Text => [`${path} could not be read`, `no se pudo leer ${path}`];
const TOO_LARGE: Text = ['the repository is too large to search', 'el repositorio es demasiado grande para buscar'];

/** Text of any file: UTF-16 by its mark, otherwise byte per byte, which keeps every ASCII package name. */
function decode(bytes: Buffer): string | null {
  const mark = bytes.subarray(0, 4).toString('hex');
  if (mark === 'fffe0000' || mark === '0000feff') return null;
  if (mark.startsWith('fffe')) return bytes.toString('utf16le');
  if (mark.startsWith('feff'))
    return Buffer.from(bytes.subarray(0, bytes.length & ~1))
      .swap16()
      .toString('utf16le');
  return bytes.toString('latin1');
}

/**
 * The whole Git repository, not the analysed project: build output, vendored code and sibling packages can
 * load a dependency too.
 */
async function readRepository(root: string): Promise<Repository> {
  const out: Repository = { sources: [], manifests: [], unread: null };
  const top = (await gitRead(root, ['rev-parse', '--show-toplevel']))?.trim();
  const tracked = top ? await gitRead(top, ['ls-files', '-z']) : null;
  const untracked =
    top && tracked !== null
      ? await gitRead(top, ['ls-files', '-z', '--others', '--exclude-per-directory=.gitignore'])
      : null;
  if (!top || tracked === null || untracked === null)
    return { ...out, unread: ['Git cannot list the files', 'Git no puede listar los archivos'] };
  const paths = [...new Set(`${tracked}${untracked}`.split('\0').filter((p) => p && !p.startsWith('.foker/')))];
  if (paths.length > SEARCH.files) return { ...out, unread: TOO_LARGE };
  const real = await realpath(top);
  let total = 0;
  for (const path of paths) {
    if (LOCKS.test(path)) continue;
    const bytes = await readBytes(real, path, SEARCH.fileBytes);
    const text = bytes ? decode(bytes) : null;
    if (!bytes || text === null) return { ...out, unread: incomplete(path) };
    total += bytes.length;
    if (total > SEARCH.totalBytes) return { ...out, unread: TOO_LARGE };
    (posix.basename(path) === 'package.json' ? out.manifests : out.sources).push({ path, text });
  }
  return out;
}

/** Peer dependencies of every installed package, direct or not; a string says why they cannot be known. */
async function installedPeers(root: string, dirs: readonly string[]): Promise<Set<string> | Text> {
  const peers = new Set<string>();
  const real = await realpath(root);
  const seen = new Set<string>();
  const queue = [...new Set(dirs.map((dir) => join(real, dir, 'node_modules')))];
  const entries = async (dir: string): Promise<string[]> =>
    (await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
      throw error;
    })) as string[];
  const unknown = (at: string): Text => {
    const path = relative(real, at);
    return [
      `peer dependencies cannot be determined: ${path}`,
      `no se pueden determinar las dependencias pares: ${path}`,
    ];
  };
  try {
    while (queue.length) {
      const modules = queue.pop() as string;
      const packages: string[] = [];
      for (const name of await entries(modules)) {
        if (name === '.pnpm') {
          for (const stored of await entries(join(modules, name)))
            queue.push(join(modules, name, stored, 'node_modules'));
        } else if (name.startsWith('.')) continue;
        else if (name.startsWith('@'))
          for (const scoped of await entries(join(modules, name))) packages.push(join(modules, name, scoped));
        else packages.push(join(modules, name));
      }
      for (const linked of packages) {
        const dir = await realpath(linked);
        if (seen.has(dir)) continue;
        seen.add(dir);
        const inside = relative(real, dir);
        if (inside.startsWith('..') || isAbsolute(inside) || seen.size > SEARCH.packages) return unknown(linked);
        const manifest = join(dir, 'package.json');
        // Read once, through one descriptor. A folder without a manifest is not a package; anything else is doubt.
        const bytes = await readBytes(dir, 'package.json', LIMITS.textBytes);
        if (!bytes && (await lstat(manifest).catch(() => null))) return unknown(manifest);
        if (bytes) {
          const data = object(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
          for (const field of ['peerDependencies', 'peerDependenciesMeta'])
            for (const peer of Object.keys(object(data[field]))) peers.add(peer);
        }
        queue.push(join(dir, 'node_modules'));
      }
    }
  } catch {
    return ['peer dependencies cannot be determined', 'no se pueden determinar las dependencias pares'];
  }
  return peers;
}

interface Context {
  repository: Repository;
  peers: Set<string> | Text;
}
const contexts = new WeakMap<Collection, Promise<Context>>();

/** Read once per run, whatever the number of dependencies asked about. */
function contextOf(c: Collection): Promise<Context> {
  let context = contexts.get(c);
  if (!context) {
    context = (async () => {
      const repository = await readRepository(c.root);
      const top = (await gitRead(c.root, ['rev-parse', '--show-prefix']))?.trim() ?? '';
      const dirs = repository.manifests.map((m) => posix.relative(top || '.', posix.dirname(m.path)) || '.');
      return { repository, peers: await installedPeers(c.root, ['.', ...dirs.filter((d) => !d.startsWith('..'))]) };
    })();
    contexts.set(c, context);
  }
  return context;
}

/** `null` when `name` can be removed from `manifestPath`. */
export async function removalBlocker(c: Collection, manifestPath: string, name: string): Promise<Text | null> {
  if (INJECTED.test(name))
    return ['compilers or bundlers inject it on their own', 'compiladores o empaquetadores la inyectan solos'];
  if (CONVENTION.test(name))
    return ['its name is that of a plugin loaded by convention', 'su nombre es el de un plugin cargado por convención'];
  const dir = posix.dirname(manifestPath);
  const text = await c.read(manifestPath);
  let manifest: Manifest;
  try {
    manifest = object(JSON.parse((text ?? '').replace(/^\uFEFF/, '')));
  } catch {
    return ['package.json cannot be parsed', 'no se puede interpretar package.json'];
  }
  if (
    dir === '.' &&
    (manifest['workspaces'] !== undefined || c.byPath.has('pnpm-workspace.yaml')) &&
    c.files.some((f) => f.path !== manifestPath && posix.basename(f.path) === 'package.json')
  )
    return ['it is the root of a workspace with other packages', 'es la raíz de un workspace con otros paquetes'];
  for (const field of OTHER_FIELDS)
    if (references(JSON.stringify(manifest[field] ?? null)).has(name))
      return [`it is also declared in ${field}`, `también está declarada en ${field}`];
  const self = await installed(c.root, dir, name);
  if (!self)
    return [
      'it is not installed, so its commands and peers cannot be checked',
      'no está instalada: no se pueden comprobar sus comandos ni sus dependencias pares',
    ];
  if (self['bin'] !== undefined)
    return ['it installs a command that may be run by hand', 'instala un comando que puede ejecutarse a mano'];
  const others = [
    ...Object.keys(object(manifest['dependencies'])),
    ...Object.keys(object(manifest['devDependencies'])),
  ];
  for (const other of others.slice(0, 500)) {
    if (other === name) continue;
    const found = await installed(c.root, dir, other);
    if (!found)
      return [
        `${other} is not installed, so it cannot be shown that nothing needs it`,
        `${other} no está instalada: no se puede demostrar que nada la necesita`,
      ];
    if (['peerDependencies', 'peerDependenciesMeta', 'optionalDependencies'].some((f) => name in object(found[f])))
      return [`${other} uses it as a peer or optional dependency`, `${other} la usa como dependencia par u opcional`];
  }
  const { repository, peers } = await contextOf(c);
  if (repository.unread) return repository.unread;
  if (!(peers instanceof Set)) return peers;
  if (peers.has(name)) return ['an installed package needs it as a peer', 'un paquete instalado la necesita como par'];
  const names = [name, name.replace(/^@[^/]+\//, '')].map((n) => n.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
  const mention = new RegExp(`(?<![\\w-])(?:${names.join('|')})(?![\\w-])`);
  const top = (await gitRead(c.root, ['rev-parse', '--show-prefix']))?.trim() ?? '';
  for (const other of repository.manifests) {
    let data: Manifest;
    try {
      data = object(JSON.parse(other.text.replace(/^(\uFEFF|\xEF\xBB\xBF)/, '')));
    } catch {
      return incomplete(other.path);
    }
    // Its own declaration is what is being removed; everything else in any manifest counts.
    const own = other.path === `${top}${manifestPath}`;
    const fields = Object.entries(data).filter(
      ([key]) => !own || (key !== 'dependencies' && key !== 'devDependencies'),
    );
    if (mention.test(JSON.stringify(Object.fromEntries(fields))))
      return [`${other.path} mentions it`, `${other.path} la menciona`];
  }
  for (const { path, text } of repository.sources) {
    if (mention.test(text)) return [`${path} mentions it`, `${path} la menciona`];
    if (!/\.([mc]?[jt]sx?|vue|svelte|astro)$/i.test(path)) continue;
    const code = mask(text, false);
    if (COMPUTED.test(code) || aliasedRequire(code))
      return [`${path} loads modules by a computed name`, `${path} carga módulos por un nombre calculado`];
  }
  const root = (await gitRead(c.root, ['rev-parse', '--show-toplevel']))?.trim();
  return root ? ignoredMention(await realpath(root), mention) : null;
}

/** The command that brings the lockfile up to date; Foker never runs it. */
export function installCommand(c: Collection): string {
  const has = (pattern: RegExp) => c.files.some((f) => pattern.test(f.path));
  if (has(/(^|\/)pnpm-lock\.yaml$/)) return 'pnpm install';
  if (has(/(^|\/)yarn\.lock$/)) return 'yarn install';
  return has(/(^|\/)bun\.lockb?$/) ? 'bun install' : 'npm install';
}
