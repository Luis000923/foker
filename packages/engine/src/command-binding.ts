/**
 * ADR-056 · Command binding.
 *
 * A trust record says that a person accepted the validation commands of a workspace. The argv of a check
 * (`npm run test`) does not say what runs: the body of `scripts.test`, its `pre`/`post` hooks, the scripts it
 * calls, the package manager and its execution-relevant configuration decide that. This module reduces those
 * inputs to digests, statically and read-only (it never executes anything, never follows a path outside the
 * root, reads every file once per call and at most 1 MiB per file).
 *
 * It does not promise to cover dynamic dependencies of an arbitrary execution: transitive packages, lockfile
 * resolution, binaries on PATH, environment values, files read by tests, network. When the closure of a check
 * cannot be resolved statically the check is `partial`, and the person sees that at trust time.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { FokerError } from '@foker/core';
import { parse as parseYaml } from 'yaml';
import { readHandleBounded } from './fs-bounded.js';
import { type GitIgnored, gitIgnoredPaths } from './git.js';
import { canonicalDigest, sha256 } from './integrity/canonical.js';

export const BINDING_SCHEMA = 'foker.command-binding/1' as const;
export type BindingKind = 'package-script' | 'package-bin' | 'make' | 'just' | 'local-file' | 'argv';
export interface BindingInput {
  source: string;
  digest: string;
}
export interface CheckBinding {
  kind: BindingKind;
  coverage: 'complete' | 'partial';
  inputs: BindingInput[];
  notes: string[];
  /** Present (true) when an input could not be read because of an I/O error: the binding cannot be verified. */
  unverifiable?: true;
}
export interface CommandBinding {
  schema: typeof BINDING_SCHEMA;
  checks: Record<string, CheckBinding>;
  digest: string;
  /** Locators (with the error code) that could not be read. Present only when there are some. */
  unverifiable?: string[];
}
/** Structural subset of the loaded validation config that the binding needs. */
export interface BindingValidation {
  checks?: Record<string, unknown>;
  /** `performance.measures` (ADR-059): bound like checks, under `measure:<name>`. */
  measures?: Record<string, unknown>;
  /** `delivery` (ADR-080): each step is bound under `delivery:<step>`. */
  delivery?: { install?: unknown; build?: unknown; start?: unknown };
}

/** Digest of a missing input: adding the input later changes the binding. */
export const ABSENT_DIGEST = canonicalDigest(null);

const MAX_FILE_BYTES = 1024 * 1024;
/** Files above the parse limit are still hashed whole up to this size; beyond it they cannot be verified. */
const MAX_HASH_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 8;
const MAX_MEMBERS = 500;
const MAX_SCAN_DEPTH = 6;
const MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INTERPRETERS = new Set([
  'node',
  'nodejs',
  'bash',
  'sh',
  'zsh',
  'python',
  'python3',
  'py',
  'deno',
  'bun',
  'ruby',
  'perl',
  'tsx',
  'ts-node',
]);
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
const NPMRC_KEYS = ['script-shell', 'ignore-scripts', 'scripts-prepend-node-path', 'node-options'];
const PNPM_NPMRC_KEYS = [...NPMRC_KEYS, 'enable-pre-post-scripts', 'shell-emulator'];
const YARNRC_KEYS = ['enableScripts', 'nodeLinker', 'yarnPath', 'enableTransparentWorkspaces'];
const DYNAMIC_RUNNERS = new Set([
  'npm-run-all',
  'npm-run-all2',
  'run-s',
  'run-p',
  'concurrently',
  'turbo',
  'nx',
  'lerna',
  'wireit',
  'moon',
  'rush',
  'wsrun',
]);
const WRAPPERS = new Set(['cross-env', 'cross-env-shell', 'env', 'dotenv', 'time', 'command', 'exec']);
const SHELLS = new Set(['sh', 'bash', 'zsh']);
const DEP_ALIASES: Record<string, string[]> = { tsc: ['typescript'], ng: ['@angular/cli'], biome: ['@biomejs/biome'] };
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const NPM_RUN = new Set(['run', 'run-script', 'rum', 'urn']);
const NPM_SHORT: Record<string, string[]> = {
  test: ['test'],
  t: ['test'],
  tst: ['test'],
  start: ['start'],
  stop: ['stop'],
  restart: ['restart', 'stop', 'start'],
};
const OTHER_SUBCOMMANDS: Record<string, Set<string>> = {
  npm: new Set(),
  pnpm: new Set(
    'install i add remove rm uninstall update up upgrade exec dlx x audit outdated publish pack link unlink ls list why init create config set get store rebuild rb prune dedupe patch patch-commit import fetch deploy env licenses root bin cache recursive approve-builds help'.split(
      ' ',
    ),
  ),
  yarn: new Set(
    'install add remove upgrade up exec dlx audit outdated publish pack link unlink info why init create config set get cache rebuild dedupe patch workspace bin node plugin set version help npm'.split(
      ' ',
    ),
  ),
  bun: new Set(),
};
const VALUE_FLAGS = new Set([
  '--filter',
  '-F',
  '--workspace',
  '--prefix',
  '--dir',
  '-C',
  '--cwd',
  '--loglevel',
  '--reporter',
  '--workspace-concurrency',
  '--registry',
  '--cache',
]);

/** `io` is true for system errors (permissions, I/O, ...), false for content problems (too large, binary, escaping link). */
// `content` is the digest of the bytes of a readable file that cannot be parsed as text (binary, larger than the
// parse limit): the binding still follows its content, so an edit that keeps it unparsable is not hidden.
type FileRead =
  | { state: 'ok'; text: string }
  | { state: 'missing' }
  | { state: 'bad'; why: string; io: boolean; content?: string };
interface Pkg {
  dir: string;
  state: 'ok' | 'missing' | 'bad';
  why?: string;
  io?: boolean;
  raw?: string;
  json: Record<string, unknown>;
  scripts: Record<string, string>;
  name?: string;
}

const isInside = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};
const toPosix = (value: string): string => value.split(sep).join('/');
const locator = (dir: string, file: string): string => (dir ? `${dir}/${file}` : file);

function memo<T>(cache: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit) return hit;
  const created = make();
  cache.set(key, created);
  return created;
}

/** Digest of a file that could not be parsed: bound to its bytes when they were read. */
const badDigest = (file: { why: string; content?: string }) => sha256(`bad:${file.why}:${file.content ?? ''}`);

/** Streams a file from the start into a digest; null when it exceeds `limit` bytes. */
async function hashHandle(handle: Awaited<ReturnType<typeof open>>, limit: number): Promise<string | null> {
  const hash = createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024);
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) return `sha256:${hash.digest('hex')}`;
    position += bytesRead;
    if (position > limit) return null;
    hash.update(chunk.subarray(0, bytesRead));
  }
}

/** Removes trailing `/` in linear time (a `/\/+$/` replace is quadratic on long runs of slashes). */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

/** Per-call file cache: every file is read at most once. */
class Files {
  private readonly reads = new Map<string, Promise<FileRead>>();
  private readonly pkgs = new Map<string, Promise<Pkg>>();
  private readonly exists = new Map<string, Promise<{ exists: boolean; error?: string }>>();
  /** `ignored`: files that git leaves out, which count as absent. */
  constructor(
    readonly root: string,
    private readonly ignored: GitIgnored | null = null,
  ) {}

  private hidden(rel: string): boolean {
    if (!this.ignored) return false;
    const path = posix.normalize(rel);
    if (this.ignored.files.has(path)) return true;
    for (let dir = path; dir !== '.' && dir !== '/' && dir !== ''; dir = posix.dirname(dir))
      if (this.ignored.directories.has(dir)) return true;
    return false;
  }

  read(rel: string): Promise<FileRead> {
    return memo(this.reads, rel, () => this.load(rel));
  }
  private async load(rel: string): Promise<FileRead> {
    if (this.hidden(rel)) return { state: 'missing' };
    let real: string;
    try {
      real = await realpath(join(this.root, rel));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR'
        ? { state: 'missing' }
        : { state: 'bad', why: code ?? 'unreadable', io: true };
    }
    if (!isInside(real, this.root)) return { state: 'bad', why: 'outside-root', io: false };
    // A link to a file that git ignores leads nowhere in a clone.
    if (this.hidden(relative(this.root, real).split(sep).join('/'))) return { state: 'missing' };
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(real, constants.O_RDONLY);
      const data = await readHandleBounded(handle, MAX_FILE_BYTES);
      if (!data) {
        const content = await hashHandle(handle, MAX_HASH_BYTES);
        return content
          ? { state: 'bad', why: 'too-large', io: false, content }
          : { state: 'bad', why: 'too-large-to-verify', io: true };
      }
      const text = data.toString('utf8');
      return text.includes('\0')
        ? { state: 'bad', why: 'binary', io: false, content: sha256(data) }
        : { state: 'ok', text };
    } catch (error) {
      return { state: 'bad', why: (error as NodeJS.ErrnoException).code ?? 'unreadable', io: true };
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  /** Existence probe: only ENOENT/ENOTDIR mean "absent"; any other error is reported. */
  probe(rel: string): Promise<{ exists: boolean; error?: string }> {
    if (this.hidden(rel)) return Promise.resolve({ exists: false });
    return memo(this.exists, rel, () =>
      stat(join(this.root, rel)).then(
        () => ({ exists: true }),
        (error: NodeJS.ErrnoException) =>
          error.code === 'ENOENT' || error.code === 'ENOTDIR'
            ? { exists: false }
            : { exists: false, error: error.code ?? 'unreadable' },
      ),
    );
  }
  async subdirs(dir: string): Promise<{ names: string[]; error?: string }> {
    try {
      const entries = await readdir(join(this.root, dir), { withFileTypes: true });
      return {
        names: entries
          .filter(
            (e) =>
              e.isDirectory() &&
              e.name !== 'node_modules' &&
              !e.name.startsWith('.') &&
              !this.hidden(posix.join(dir || '.', e.name)),
          )
          .map((e) => e.name)
          .sort(),
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unreadable';
      return code === 'ENOENT' || code === 'ENOTDIR' ? { names: [] } : { names: [], error: code };
    }
  }
  pkg(dir: string): Promise<Pkg> {
    return memo(this.pkgs, dir, () => this.loadPkg(dir));
  }
  private async loadPkg(dir: string): Promise<Pkg> {
    const empty: Pkg = { dir, state: 'missing', json: {}, scripts: {} };
    const file = await this.read(locator(dir, 'package.json'));
    if (file.state === 'missing') return empty;
    if (file.state === 'bad')
      return { ...empty, state: 'bad', why: file.why, io: file.io, ...(file.content ? { raw: file.content } : {}) };
    try {
      const json: unknown = JSON.parse(file.text);
      if (!json || typeof json !== 'object' || Array.isArray(json))
        return { ...empty, state: 'bad', why: 'not-an-object', raw: file.text };
      const record = json as Record<string, unknown>;
      const scripts: Record<string, string> = {};
      const declared = record['scripts'];
      if (declared && typeof declared === 'object' && !Array.isArray(declared))
        for (const [name, body] of Object.entries(declared)) if (typeof body === 'string') scripts[name] = body;
      return {
        dir,
        state: 'ok',
        json: record,
        scripts,
        ...(typeof record['name'] === 'string' ? { name: record['name'] } : {}),
      };
    } catch {
      return { ...empty, state: 'bad', why: 'invalid-json', raw: file.text };
    }
  }
}

/** Accumulates the inputs of one check. */
class Acc {
  readonly inputs = new Map<string, string>();
  readonly notes = new Set<string>();
  readonly unreadable = new Set<string>();
  partial = false;
  add(source: string, digest: string): void {
    this.inputs.set(source, digest);
  }
  note(text: string): void {
    this.notes.add(text);
  }
  mark(text: string): void {
    this.partial = true;
    this.notes.add(text);
  }
  /** An I/O error: what the file holds is unknown, so no digest of the failure may ever stand for it. */
  fail(locator: string, why: string): void {
    this.unreadable.add(`${locator} (${why})`);
    this.mark(`cannot read ${locator} (${why}): fix the permissions and try again`);
  }
  result(kind: BindingKind): CheckBinding {
    return {
      kind,
      coverage: this.partial ? 'partial' : 'complete',
      inputs: [...this.inputs]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([source, digest]) => ({ source, digest })),
      notes: [...this.notes].sort(),
      ...(this.unreadable.size ? { unverifiable: true as const } : {}),
    };
  }
}

/** Linear tokenizer: whitespace separates words, quotes group, `&`, `|`, `;` and newlines start a new segment. */
export function commandSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let word = '';
  let has = false;
  let quote = '';
  const endWord = (): void => {
    if (has) tokens.push(word);
    word = '';
    has = false;
  };
  const endSegment = (): void => {
    endWord();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      has = true;
    } else if (char === ';' || char === '&' || char === '|' || char === '\n') endSegment();
    else if (/\s/.test(char)) endWord();
    else {
      word += char;
      has = true;
    }
  }
  endSegment();
  return segments;
}

interface Invocation {
  kind: 'script' | 'other';
  names: string[];
  shorthand: boolean;
  recursive: boolean;
  filters: string[];
  prefix: string | undefined;
  redirectsConfig: boolean;
}

/** Interprets `<manager> <args...>`: which scripts it runs and in which workspace scope. */
function parseInvocation(manager: string, args: string[]): Invocation {
  const inv: Invocation = {
    kind: 'other',
    names: [],
    shorthand: false,
    recursive: false,
    filters: [],
    prefix: undefined,
    redirectsConfig: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--') break;
    if (!arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    if (
      flag === '-r' ||
      flag === '--recursive' ||
      flag === '--workspaces' ||
      flag === '-ws' ||
      flag === '-A' ||
      flag === '--all'
    )
      inv.recursive = true;
    else if (flag === '--userconfig' || flag === '--globalconfig') inv.redirectsConfig = true;
    else if (VALUE_FLAGS.has(flag) || (flag === '-w' && manager === 'npm')) {
      const value = inline ?? args[++i] ?? '';
      if (flag === '--filter' || flag === '-F' || flag === '--workspace' || flag === '-w') {
        inv.filters.push(value);
        if (flag !== '--filter' && flag !== '-F' && manager === 'npm') inv.recursive = true;
      } else if (flag === '--prefix' || flag === '--dir' || flag === '-C' || flag === '--cwd') inv.prefix = value;
    }
    if (flag === '--filter' || flag === '-F') inv.recursive = true;
  }
  const [sub, next] = [positional[0] ?? '', positional[1]];
  const script = (names: string[], shorthand = false): Invocation => ({ ...inv, kind: 'script', names, shorthand });
  if (manager === 'npm') {
    if (NPM_RUN.has(sub) && next) return script([next]);
    return NPM_SHORT[sub] ? script(NPM_SHORT[sub] as string[]) : inv;
  }
  if (manager === 'bun') return sub === 'run' && next ? script([next]) : inv;
  if (manager === 'yarn' && sub === 'workspaces' && positional[1] === 'foreach') {
    const at = positional.indexOf('run');
    const name = at >= 0 ? positional[at + 1] : undefined;
    return name ? script([name]) : { ...inv, recursive: true };
  }
  if (sub === 'run' || sub === 'run-script') return next ? script([next]) : inv;
  if (['test', 't', 'start', 'stop', 'restart'].includes(sub) && manager === 'pnpm')
    return script(sub === 'restart' ? ['restart', 'stop', 'start'] : [sub === 't' ? 'test' : sub]);
  if (manager === 'yarn' && ['test', 'start', 'stop', 'restart'].includes(sub)) return script([sub], true);
  if (sub && !sub.startsWith('.') && !OTHER_SUBCOMMANDS[manager]?.has(sub)) return script([sub], true);
  return inv;
}

/** Tiny `*` / `**` / `?` matcher for workspace globs. */
function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        out += '(?:.*/)?';
      } else out += '.*';
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

const configString = (value: unknown): string => (value === undefined ? '' : String(value).trim().toLowerCase());
const hasPathSeparator = (value: string): boolean => /[\\/]/.test(value);
/** Executable name as the platform resolves it: case-insensitive, without Windows launcher extensions. */
const exeName = (token: string): string =>
  hasPathSeparator(token) ? '' : token.toLowerCase().replace(/\.(cmd|exe|ps1|bat)$/, '');
const looksLikePath = (value: string): boolean => hasPathSeparator(value) || /\.[A-Za-z0-9]{1,5}$/.test(value);
/** `dir`, its parents, up to the repository root (''). Nearest first. */
const chain = (dir: string): string[] => {
  const out: string[] = [];
  let current = dir;
  for (;;) {
    out.push(current);
    if (!current) return out;
    const cut = current.lastIndexOf('/');
    current = cut < 0 ? '' : current.slice(0, cut);
  }
};
const EXEC_SUBCOMMANDS: Record<string, string[]> = {
  npm: ['exec', 'x'],
  pnpm: ['exec', 'dlx'],
  yarn: ['exec', 'dlx'],
  bun: ['x'],
};
const EXTRA_FIELDS = ['overrides', 'resolutions', 'pnpm', 'config'] as const;

/** Packages a `<manager> exec|dlx|x ...` or `npx|bunx|pnpx ...` command asks for (empty when it is not one). */
function execTargets(token: string, args: string[]): { manager: string; names: string[] } | null {
  const launcher: Record<string, string> = { npx: 'npm', pnpx: 'pnpm', bunx: 'bun' };
  let manager = launcher[token];
  let rest = args;
  if (!manager) {
    if (!MANAGERS.has(token)) return null;
    manager = token;
    const at = args.findIndex((a) => !a.startsWith('-'));
    if (at < 0 || !EXEC_SUBCOMMANDS[token]?.includes(args[at] as string)) return null;
    rest = args.slice(at + 1);
  }
  const packages: string[] = [];
  let first: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg === '-p' || arg === '--package') packages.push(rest[++i] ?? '');
    else if (arg.startsWith('--package=')) packages.push(arg.slice(10));
    else if (arg === '--') {
      first = rest[i + 1];
      break;
    } else if (!arg.startsWith('-')) {
      first = arg;
      break;
    }
  }
  const names = packages.length ? packages : first ? [first] : [];
  return { manager, names };
}

/** Static analysis of one validation check. */
class CheckAnalysis {
  readonly acc = new Acc();
  private readonly dynamicDirs = new Set<string>();
  private readonly seen = new Set<string>();
  private readonly done = new Set<string>();
  private readonly npmrc = new Map<string, Map<string, string>>();
  constructor(
    private readonly files: Files,
    private readonly cwd: string,
  ) {}

  /** Reads through the cache; an I/O error (anything but "absent") makes the binding unverifiable. */
  private async rd(rel: string, directoryOk = false): Promise<FileRead> {
    const file = await this.files.read(rel);
    if (file.state === 'bad' && file.io && !(directoryOk && file.why === 'EISDIR')) this.acc.fail(rel, file.why);
    return file;
  }
  private async pkg(dir: string): Promise<Pkg> {
    const pkg = await this.files.pkg(dir);
    if (pkg.state === 'bad') {
      const file = locator(dir, 'package.json');
      if (pkg.io) this.acc.fail(file, pkg.why ?? 'unreadable');
      else {
        // Every consumer (identity, workspaces, scripts) sees an empty manifest: bind the bytes here, once,
        // so two different unparsable manifests never yield the same inputs.
        this.acc.mark(`${file} is not valid (${pkg.why})`);
        this.acc.add(file, sha256(`bad:${pkg.why}:${pkg.raw ?? ''}`));
      }
    }
    return pkg;
  }
  private async has(rel: string): Promise<boolean> {
    const probe = await this.files.probe(rel);
    if (probe.error) this.acc.fail(rel, probe.error);
    return probe.exists;
  }
  /** Parsed `.yarnrc.yml`-style YAML mapping; invalid content is bound by digest and marks the check partial. */
  private async yaml(rel: string): Promise<Record<string, unknown> | null> {
    const file = await this.rd(rel);
    if (file.state === 'bad') {
      this.acc.add(rel, badDigest(file));
      if (!file.io) this.acc.mark(`${rel} cannot be bound (${file.why})`);
      return null;
    }
    if (file.state !== 'ok') return {};
    try {
      const parsed: unknown = parseYaml(file.text);
      if (parsed === null || parsed === undefined) return {};
      if (typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      throw new Error('not a mapping');
    } catch {
      this.acc.mark(`${rel} is not valid YAML`);
      this.acc.add(rel, sha256(file.text));
      return null;
    }
  }

  /** Manager config files of `dir` and every ancestor up to the root (values only as digests). */
  private async managerConfig(manager: string, dir: string): Promise<void> {
    const key = `config\0${manager}\0${dir}`;
    if (this.done.has(key)) return;
    this.done.add(key);
    for (const d of chain(dir)) {
      if (manager === 'yarn') {
        const rc = locator(d, '.yarnrc.yml');
        const doc = await this.yaml(rc);
        if (doc)
          for (const k of YARNRC_KEYS)
            this.acc.add(`${rc}#${k}`, k in doc ? canonicalDigest(doc[k] ?? null) : ABSENT_DIGEST);
        const classic = await this.rd(locator(d, '.yarnrc'));
        this.acc.add(
          locator(d, '.yarnrc'),
          classic.state === 'ok' ? sha256(classic.text) : classic.state === 'bad' ? badDigest(classic) : ABSENT_DIGEST,
        );
      } else if (manager === 'bun') {
        const rel = locator(d, 'bunfig.toml');
        const file = await this.rd(rel);
        this.acc.add(
          rel,
          file.state === 'ok' ? sha256(file.text) : file.state === 'bad' ? badDigest(file) : ABSENT_DIGEST,
        );
        if (file.state === 'bad' && !file.io) this.acc.mark(`${rel} cannot be bound (${file.why})`);
      } else {
        const rel = locator(d, '.npmrc');
        const file = await this.rd(rel);
        const values = new Map<string, string>();
        if (file.state === 'bad') {
          this.acc.add(rel, badDigest(file));
          if (!file.io) this.acc.mark(`${rel} cannot be bound (${file.why})`);
        } else {
          if (file.state === 'ok')
            for (const line of file.text.split(/\r?\n/)) {
              const trimmed = line.trim();
              if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
              const eq = trimmed.indexOf('=');
              if (eq > 0) values.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
            }
          for (const k of manager === 'pnpm' ? PNPM_NPMRC_KEYS : NPMRC_KEYS)
            this.acc.add(`${rel}#${k}`, values.has(k) ? sha256(values.get(k) as string) : ABSENT_DIGEST);
        }
        this.npmrc.set(d, values);
        if (manager === 'pnpm') {
          const hook = locator(d, '.pnpmfile.cjs');
          const file = await this.rd(hook);
          this.acc.add(
            hook,
            file.state === 'ok' ? sha256(file.text) : file.state === 'bad' ? badDigest(file) : ABSENT_DIGEST,
          );
        }
      }
    }
  }

  /** Package manager identity (field, lockfile kind but never its content) and dependency-resolution overrides. */
  private async identity(dir: string): Promise<void> {
    const key = `identity\0${dir}`;
    if (this.done.has(key)) return;
    this.done.add(key);
    for (const d of chain(dir)) {
      const pkg = await this.pkg(d);
      this.acc.add(
        `${locator(d, 'package.json')}#packageManager`,
        typeof pkg.json['packageManager'] === 'string' ? sha256(pkg.json['packageManager']) : ABSENT_DIGEST,
      );
      for (const name of LOCKFILES)
        if (await this.has(locator(d, name))) this.acc.add(`lockfile:${name}`, sha256(name));
    }
    for (const d of new Set([dir, ''])) {
      const pkg = await this.pkg(d);
      for (const field of EXTRA_FIELDS)
        this.acc.add(
          `${locator(d, 'package.json')}#${field}`,
          pkg.json[field] === undefined ? ABSENT_DIGEST : canonicalDigest(pkg.json[field]),
        );
    }
  }

  /** Do `pre<name>`/`post<name>` run when `manager` runs `name` in `dir`? Conservative: any config in the chain. */
  private async runsPrePost(manager: string, dir: string): Promise<boolean> {
    if (manager === 'npm' || manager === 'bun') return true;
    if (manager === 'pnpm') {
      await this.managerConfig('pnpm', dir);
      return chain(dir).some((d) => configString(this.npmrc.get(d)?.get('enable-pre-post-scripts')) === 'true');
    }
    // yarn: classic runs hooks, berry does not.
    for (const d of chain(dir)) {
      if (await this.has(locator(d, '.yarnrc.yml'))) return false;
      const field = (await this.pkg(d)).json['packageManager'];
      if (typeof field === 'string' && /^yarn@([2-9]|\d{2,})/.test(field)) return false;
    }
    return true;
  }

  /** Workspace members of the workspace rooted at `dir` (name, directory), sorted by directory. */
  private async members(dir: string): Promise<{ dir: string; name: string | undefined }[]> {
    const patterns: string[] = [];
    const yamlFile = locator(dir, 'pnpm-workspace.yaml');
    const yaml = await this.rd(yamlFile);
    if (yaml.state === 'ok') {
      try {
        const doc = parseYaml(yaml.text) as { packages?: unknown } | null;
        if (Array.isArray(doc?.packages))
          patterns.push(...doc.packages.filter((p): p is string => typeof p === 'string'));
      } catch {
        this.acc.mark(`${yamlFile} is not valid YAML`);
        this.acc.add(yamlFile, sha256(yaml.text));
      }
      this.acc.add(`${yamlFile}#packages`, canonicalDigest(patterns));
    } else if (yaml.state === 'bad') {
      // Still bound to its bytes: an edit that keeps it unparsable must change the binding.
      this.acc.add(yamlFile, badDigest(yaml));
      if (!yaml.io) this.acc.mark(`${yamlFile} cannot be bound (${yaml.why})`);
    }
    const root = await this.pkg(dir);
    const declared = root.json['workspaces'];
    const fromPackage = Array.isArray(declared)
      ? declared
      : declared && typeof declared === 'object' && Array.isArray((declared as { packages?: unknown }).packages)
        ? ((declared as { packages: unknown[] }).packages as unknown[])
        : [];
    patterns.push(...fromPackage.filter((p): p is string => typeof p === 'string'));
    this.acc.add(
      `${locator(dir, 'package.json')}#workspaces`,
      declared === undefined ? ABSENT_DIGEST : canonicalDigest(declared),
    );
    const positive = patterns.filter((p) => !p.startsWith('!')).map((p) => trimTrailingSlashes(p.replace(/^\.\//, '')));
    const negative = patterns
      .filter((p) => p.startsWith('!'))
      .map((p) => globToRegExp(trimTrailingSlashes(p.slice(1).replace(/^\.\//, ''))));
    const found = new Set<string>();
    const walk = async (base: string, segments: string[], depth: number): Promise<void> => {
      if (found.size > MAX_MEMBERS || depth > MAX_SCAN_DEPTH) return;
      if (segments.length === 0) {
        found.add(base);
        return;
      }
      const [head, ...rest] = segments as [string, ...string[]];
      if (head === '**') {
        await walk(base, rest, depth);
        for (const child of await this.subdirs(base)) await walk(locator(base, child), segments, depth + 1);
      } else if (/[*?]/.test(head)) {
        const matcher = globToRegExp(head);
        for (const child of await this.subdirs(base))
          if (matcher.test(child)) await walk(locator(base, child), rest, depth + 1);
      } else if (await this.has(locator(base, head))) await walk(locator(base, head), rest, depth + 1);
    };
    for (const pattern of positive) await walk(dir, pattern.split('/').filter(Boolean), 0);
    const result: { dir: string; name: string | undefined }[] = [];
    for (const memberDir of [...found].sort()) {
      const rel = dir ? memberDir.slice(dir.length + 1) : memberDir;
      if (!memberDir || memberDir === dir || negative.some((n) => n.test(rel))) continue;
      const pkg = await this.pkg(memberDir);
      if (pkg.state === 'missing') continue;
      result.push({ dir: memberDir, name: pkg.name });
    }
    if (found.size > MAX_MEMBERS) this.acc.mark(`more than ${MAX_MEMBERS} workspace directories: list truncated`);
    return result.slice(0, MAX_MEMBERS);
  }
  private async subdirs(dir: string): Promise<string[]> {
    const listing = await this.files.subdirs(dir);
    if (listing.error) this.acc.fail(dir || '.', listing.error);
    return listing.names;
  }

  /** Directory a manager invocation runs in: the base moved by --prefix/--dir/-C/--cwd, resolved first. */
  private resolveBase(inv: Invocation, base: string): string {
    if (inv.prefix === undefined) return base;
    const target = posix.normalize(toPosix(posix.join(base, inv.prefix.replace(/\\/g, '/'))));
    if (isAbsolute(inv.prefix) || /^[A-Za-z]:/.test(inv.prefix) || target === '..' || target.startsWith('../')) {
      this.acc.mark('a --prefix/--dir/--cwd option points outside the root');
      return base;
    }
    return target === '.' ? '' : trimTrailingSlashes(target);
  }

  /** Package directories an invocation targets. `narrowed` is true when filters selected a subset by name. */
  private async targets(inv: Invocation, dir: string): Promise<{ dirs: string[]; narrowed: boolean }> {
    if (!inv.recursive && inv.filters.length === 0) return { dirs: [dir], narrowed: false };
    const members = await this.members(dir);
    if (inv.filters.length) {
      const chosen = new Set<string>();
      let unresolved = false;
      for (const filter of inv.filters) {
        const clean = trimTrailingSlashes(filter.replace(/^\.\//, ''));
        const hit = members.filter((m) => m.name === filter || m.dir === (dir ? `${dir}/${clean}` : clean));
        if (hit.length === 0 || /[*?[\]{}!^]|\.\.\./.test(filter)) unresolved = true;
        for (const m of hit) chosen.add(m.dir);
      }
      if (!unresolved) return { dirs: [...chosen].sort(), narrowed: true };
      this.acc.note(
        `workspace filter ${JSON.stringify(inv.filters)} is not resolvable by name: all workspace packages included`,
      );
    }
    return { dirs: members.map((m) => m.dir), narrowed: false };
  }

  /** Follows one script (and its hooks) in one package directory. */
  private async script(manager: string, dir: string, name: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) {
      this.acc.mark(`script nesting deeper than ${MAX_DEPTH}`);
      return;
    }
    const key = `script\0${manager}\0${dir}\0${name}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    await this.identity(dir);
    await this.managerConfig(manager, dir);
    const pkg = await this.pkg(dir);
    const file = locator(dir, 'package.json');
    if (pkg.state === 'bad') return; // bound (or failed) in pkg()
    if (pkg.state === 'missing') {
      this.acc.mark(`${file} not found`);
      this.acc.add(file, ABSENT_DIGEST);
      return;
    }
    const names = (await this.runsPrePost(manager, dir)) ? [`pre${name}`, name, `post${name}`] : [name];
    for (const current of names) {
      const body = pkg.scripts[current];
      this.acc.add(`${file}#scripts.${current}`, body === undefined ? ABSENT_DIGEST : sha256(body));
      if (body !== undefined) await this.body(dir, body, depth);
    }
  }

  /** Looks for script references, executed files and the first bin of every command segment of a script body. */
  private async body(dir: string, body: string, depth: number): Promise<void> {
    if (/\$\(|`|\beval\b|npm_execpath|npm_node_execpath/.test(body))
      this.dynamic(dir, 'the script builds commands dynamically');
    for (const segment of commandSegments(body)) await this.segment(dir, segment, depth);
  }
  private dynamic(dir: string, why: string): void {
    this.acc.mark(`${why}: the whole scripts object of ${locator(dir, 'package.json')} is bound`);
    this.dynamicDirs.add(dir);
  }

  private async segment(dir: string, raw: string[], depth: number): Promise<void> {
    const tokens = [...raw];
    for (;;) {
      while (tokens[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
      const head = tokens[0];
      if (head && WRAPPERS.has(exeName(head))) {
        tokens.shift();
        while (tokens[0] && (tokens[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]))) {
          if (tokens.shift() === '--') break;
        }
        continue;
      }
      break;
    }
    const head = tokens[0];
    if (!head) return;
    if (head.startsWith('$')) {
      this.dynamic(dir, 'a command is taken from a variable');
      return;
    }
    const base = exeName(head);
    if (DYNAMIC_RUNNERS.has(base)) {
      this.dynamic(dir, `${base} runs scripts it resolves itself`);
      return;
    }
    if (SHELLS.has(base)) {
      const at = tokens.indexOf('-c');
      if (at > 0 && tokens[at + 1]) {
        if (depth + 1 > MAX_DEPTH) this.acc.mark(`script nesting deeper than ${MAX_DEPTH}`);
        else for (const inner of commandSegments(tokens[at + 1] as string)) await this.segment(dir, inner, depth + 1);
        return;
      }
    }
    const exec = execTargets(base, tokens.slice(1));
    if (exec) {
      await this.execBins(exec, dir);
      return;
    }
    if (MANAGERS.has(base)) {
      const inv = parseInvocation(base, tokens.slice(1));
      if (inv.redirectsConfig) this.acc.mark('the command points the package manager to another user/global config');
      if (inv.kind === 'script') {
        const where = this.resolveBase(inv, dir);
        if (inv.shorthand && !(await this.known(where, inv.names[0] as string))) return;
        const { dirs, narrowed } = await this.targets(inv, where);
        for (const target of dirs) {
          if (!narrowed && (inv.recursive || inv.filters.length) && !(await this.defines(target, inv.names))) continue;
          for (const name of inv.names) await this.script(base, target, name, depth + 1);
        }
        return;
      }
      const file = tokens[1];
      if (base === 'bun' && file && looksLikePath(file)) await this.bindFile(dir, file);
      return;
    }
    if (hasPathSeparator(head) || head.startsWith('.')) {
      await this.bindFile(dir, head);
      return;
    }
    if (INTERPRETERS.has(base)) {
      const args = tokens.slice(1);
      const target = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-m' && a !== 'run');
      if (target && looksLikePath(target)) await this.bindFile(dir, target);
    }
    await this.bin(dir, head);
  }

  private async known(dir: string, name: string): Promise<boolean> {
    return name in (await this.pkg(dir)).scripts;
  }
  private async defines(dir: string, names: string[]): Promise<boolean> {
    const pkg = await this.pkg(dir);
    return pkg.state !== 'ok' || names.some((n) => n in pkg.scripts);
  }

  /** Version spec of the dependency that provides `bin`, when the package declares it. */
  private async bin(dir: string, bin: string): Promise<void> {
    const name = bin.replace(/^.*\//, '');
    const bare = bin.replace(/^(@?[^@]+)@.*$/, '$1');
    for (const where of new Set([dir, ''])) {
      const pkg = await this.pkg(where);
      if (pkg.state !== 'ok') continue;
      for (const field of DEP_FIELDS) {
        const deps = pkg.json[field];
        if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue;
        const candidates = [name, bare, ...(DEP_ALIASES[name] ?? [])];
        for (const dep of Object.keys(deps)) {
          if (!candidates.includes(dep) && !dep.endsWith(`/${name}`)) continue;
          const spec = (deps as Record<string, unknown>)[dep];
          this.acc.add(`${locator(where, 'package.json')}#${field}.${dep}`, sha256(String(spec)));
          return;
        }
      }
    }
  }

  /** Packages fetched or run through `exec`/`dlx`/`x`/`npx`: declared spec, resolution inputs, manager identity. */
  private async execBins(exec: { manager: string; names: string[] }, dir: string): Promise<void> {
    await this.identity(dir);
    await this.managerConfig(exec.manager, dir);
    for (const name of exec.names) {
      if (looksLikePath(name) && (name.startsWith('.') || hasPathSeparator(name)) && (await this.bindFile(dir, name)))
        continue;
      await this.bin(dir, name);
    }
    this.acc.note(
      'the resolved version of an executed package comes from the lockfile or the registry and is not bound',
    );
  }

  /** Entry point for a `package-bin` check. Returns false when argv does not execute a package. */
  async packageBin(token: string, args: string[]): Promise<boolean> {
    const exec = execTargets(token, args);
    if (!exec || exec.names.length === 0) return false;
    const where = this.resolveBase(parseInvocation(exec.manager, args), this.cwd);
    await this.execBins(exec, where);
    this.acc.mark('an executed package is resolved by the package manager at run time');
    return true;
  }

  /** Entry point for a `package-script` check. Returns false when argv does not run a package script. */
  async packageScript(manager: string, args: string[]): Promise<boolean> {
    const inv = parseInvocation(manager, args);
    if (inv.kind !== 'script') return false;
    const where = this.resolveBase(inv, this.cwd);
    if (inv.shorthand && !(await this.known(where, inv.names[0] as string))) return false;
    if (inv.redirectsConfig) this.acc.mark('the command points the package manager to another user/global config');
    await this.identity(where);
    await this.managerConfig(manager, where);
    const { dirs, narrowed } = await this.targets(inv, where);
    if (dirs.length === 0) this.acc.note('no workspace package defines this script');
    for (const dir of dirs) {
      if (!narrowed && (inv.recursive || inv.filters.length) && !(await this.defines(dir, inv.names))) continue;
      for (const name of inv.names) await this.script(manager, dir, name, 0);
    }
    for (const dir of this.dynamicDirs) {
      const pkg = await this.pkg(dir);
      this.acc.add(`${locator(dir, 'package.json')}#scripts`, canonicalDigest(pkg.scripts));
    }
    return true;
  }

  /** `make` / `just`: whole file digest. Recipes and included files are not parsed. */
  async makeLike(kind: 'make' | 'just', args: string[]): Promise<void> {
    const explicit: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? '';
      if (arg === '-f' || arg === '--file' || arg === '--makefile' || arg === '--justfile')
        explicit.push(args[++i] ?? '');
      else if (arg.startsWith('--file=') || arg.startsWith('--makefile=') || arg.startsWith('--justfile='))
        explicit.push(arg.slice(arg.indexOf('=') + 1));
    }
    const defaults = kind === 'make' ? ['GNUmakefile', 'makefile', 'Makefile'] : ['justfile', 'Justfile', '.justfile'];
    const names = explicit.length ? explicit : defaults;
    let found = false;
    for (const name of names) {
      const rel = toPosix(posix.normalize(posix.join(this.cwd, name)));
      if (isAbsolute(name) || rel.startsWith('..')) {
        this.acc.mark(`${name} is outside the root`);
        continue;
      }
      const file = await this.rd(rel);
      if (file.state === 'ok') {
        found = true;
        this.acc.add(rel, sha256(file.text));
        const includes = kind === 'make' ? /^\s*-?(include|sinclude)\b/m : /^\s*(import|mod)\b/m;
        if (includes.test(file.text)) this.acc.mark(`${rel} includes other files that are not bound`);
      } else if (file.state === 'bad') {
        found = true;
        if (!file.io) this.acc.mark(`${rel} cannot be bound (${file.why})`);
        this.acc.add(rel, badDigest(file));
      } else this.acc.add(rel, ABSENT_DIGEST);
    }
    if (!found) this.acc.mark(`no ${kind === 'make' ? 'Makefile' : 'justfile'} found`);
    this.acc.note('recipes are not parsed: commands they call are not bound');
  }

  /** A file the command executes, relative to `baseDir`. Returns false when it is not a file candidate. */
  async bindFile(baseDir: string, path: string): Promise<boolean> {
    if (isAbsolute(path) || /^[A-Za-z]:/.test(path)) return false;
    const rel = toPosix(posix.normalize(posix.join(baseDir, path.replace(/\\/g, '/'))));
    if (rel === '..' || rel.startsWith('../')) return false;
    const file = await this.rd(rel, true);
    if (file.state === 'missing') return false;
    if (file.state === 'bad' && file.why === 'EISDIR') return false;
    if (file.state === 'bad') {
      if (!file.io) this.acc.mark(`${rel} cannot be bound (${file.why})`);
      this.acc.add(rel, badDigest(file));
    } else this.acc.add(rel, sha256(file.text));
    this.acc.note('files imported by this file are not bound');
    return true;
  }
}

async function bindCheck(
  files: Files,
  check: { run: string[]; cwd?: unknown },
  unreadable: string[],
): Promise<CheckBinding> {
  const argv = check.run;
  const cwdRaw = typeof check.cwd === 'string' ? check.cwd : '.';
  const cwdNorm = posix.normalize(cwdRaw.replace(/\\/g, '/'));
  const outside = isAbsolute(cwdRaw) || cwdNorm === '..' || cwdNorm.startsWith('../');
  const cwd = cwdNorm === '.' || outside ? '' : trimTrailingSlashes(cwdNorm);
  const analysis = new CheckAnalysis(files, cwd);
  const head = argv[0] ?? '';
  const base = exeName(head);
  const args = argv.slice(1);
  const finish = (kind: BindingKind): CheckBinding => {
    unreadable.push(...analysis.acc.unreadable);
    return analysis.acc.result(kind);
  };
  const argvOnly = (note: string): CheckBinding => {
    analysis.acc.mark(note);
    return finish('argv');
  };
  if (outside) return argvOnly('cwd outside the root');
  if (base && MANAGERS.has(base) && (await analysis.packageScript(base, args))) return finish('package-script');
  if (base && (await analysis.packageBin(base, args))) return finish('package-bin');
  if (base === 'make' || base === 'gmake') {
    await analysis.makeLike('make', args);
    return finish('make');
  }
  if (base === 'just') {
    await analysis.makeLike('just', args);
    return finish('just');
  }
  if (hasPathSeparator(head) || head.startsWith('.')) {
    if (await analysis.bindFile(cwd, head)) return finish('local-file');
  } else if (INTERPRETERS.has(base)) {
    const target = args.find((a, i) => !a.startsWith('-') && !(args[i - 1] === '-m') && a !== 'run');
    if (target && looksLikePath(target) && (await analysis.bindFile(cwd, target))) return finish('local-file');
  }
  return argvOnly('the command is not statically resolvable beyond its argv');
}

/**
 * Binding of the effective validation commands. Builtin checks (no `run`) are omitted. Deterministic and
 * read-only. `options.configPath` is reserved: the config file itself is already covered by `commandsHash`.
 */
export async function resolveCommandBinding(
  root: string,
  validation: BindingValidation,
  options: { configPath?: string } = {},
): Promise<CommandBinding> {
  void options;
  const real = await realpath(resolve(root));
  const files = new Files(real);
  // A delivery runs in a clone, where what git ignores does not exist: the output of a local build is no part of it, and
  // making it again must not take the trust away.
  const cloned = validation.delivery ? new Files(real, await gitIgnoredPaths(real).catch(() => null)) : files;
  const checks: Record<string, CheckBinding> = {};
  const unreadable: string[] = [];
  const commands = new Map([
    ...Object.entries(validation.checks ?? {}),
    // A check name never contains `:`, so a measure cannot shadow a check.
    ...Object.entries(validation.measures ?? {}).map(([name, value]) => [`measure:${name}`, value] as const),
    ...(['install', 'build', 'start'] as const).flatMap((step) =>
      validation.delivery?.[step] ? [[`delivery:${step}`, { run: validation.delivery[step] }] as const] : [],
    ),
  ]);
  for (const name of [...commands.keys()].sort()) {
    const check = commands.get(name) as { run?: unknown; cwd?: unknown } | undefined;
    if (!check || !Array.isArray(check.run) || !check.run.every((a) => typeof a === 'string')) continue;
    checks[name] = await bindCheck(
      name.startsWith('delivery:') ? cloned : files,
      { run: check.run as string[], cwd: check.cwd },
      unreadable,
    );
  }
  const bad = [...new Set(unreadable)].sort();
  return {
    schema: BINDING_SCHEMA,
    checks,
    digest: canonicalDigest({ schema: BINDING_SCHEMA, checks }),
    ...(bad.length ? { unverifiable: bad } : {}),
  };
}

/** Flat locator -> digest map of every input of a binding (explains later changes; never trusted by itself). */
export function bindingSources(binding: CommandBinding): Record<string, string> {
  const sources: Record<string, string> = {};
  for (const check of Object.values(binding.checks))
    for (const input of check.inputs) sources[input.source] = input.digest;
  return Object.fromEntries(Object.entries(sources).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Locators added, removed or changed between a recorded binding and the current one. */
export function diffBindingSources(
  previous: Record<string, string>,
  current: Record<string, string>,
): { changed: string[]; added: string[]; removed: string[] } {
  const keys = (a: Record<string, string>) => Object.keys(a);
  return {
    changed: keys(current)
      .filter((k) => k in previous && previous[k] !== current[k])
      .sort(),
    added: keys(current)
      .filter((k) => !(k in previous))
      .sort(),
    removed: keys(previous)
      .filter((k) => !(k in current))
      .sort(),
  };
}

/** Refuses to record a binding that could not be verified (an input could not be read). */
export function assertBindingVerifiable(binding: CommandBinding): void {
  if (binding.unverifiable?.length)
    throw new FokerError(
      'FKR-POL-010',
      `No se puede leer ${binding.unverifiable.slice(0, 4).join(', ')}: corrige los permisos antes de confiar en estos comandos`,
    );
}
