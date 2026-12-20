/**
 * Read-only recognition of an existing project (issue #19). Never executes project scripts or package managers;
 * only manifests are parsed, and sensitive files are listed by name without being opened or hashed.
 */
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { atomicJson, gitRead } from '@foker/engine';
import { parse } from 'yaml';
import { readInside } from './store.js';

export type SupportLevel = 'detected' | 'mapped' | 'verifiable';
export interface Technology {
  id: string;
  kind: 'framework' | 'library' | 'runtime' | 'language' | 'test' | 'persistence' | 'build';
  evidence: string[];
  support: SupportLevel;
}
export interface ProjectRecognition {
  schema_version: 1;
  fingerprint: string;
  generated_at: string;
  cached: boolean;
  git: { present: boolean; branch: string | null; head: string | null; dirty: number };
  languages: { name: string; files: number }[];
  package_managers: string[];
  workspaces: { tool: string; members: string[] }[];
  technologies: Technology[];
  entry_points: string[];
  tests: { framework: string; script: string | null }[];
  persistence: string[];
  configs: string[];
  docs: string[];
  requirements: string | null;
  modules: string[];
  sensitive_skipped: string[];
  limitations: string[];
}
export interface RecognizeOptions {
  cache?: boolean;
  clock?: () => number;
}

export const RECOGNITION_PATH = '.foker/autofoker/recognition.json';

type Ecosystem = 'js' | 'rust' | 'python' | 'php';
type Kind = Technology['kind'];

const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const MAX_DEPTH = 8;
const MAX_LIST = 50;
const MAX_MODULES = 40;
const SKIPPED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  'vendor',
  '.venv',
  '.foker',
  'coverage',
  '.next',
]);

const SENSITIVE = /^(\.env.*|.*\.(pem|key)|id_rsa.*|credentials.*)$/i;
const CONFIG =
  /^(tsconfig(\..+)?\.json|(vite|vitest|next|nuxt|astro|svelte|jest|playwright)\.config\..+|angular\.json|nest-cli\.json|\.eslintrc.*|biome\.json|docker-compose\.ya?ml|Dockerfile)$/i;
const LOCKFILES: Record<string, string> = {
  'package-lock.json': 'npm',
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
  'Cargo.lock': 'cargo',
  'composer.lock': 'composer',
  'poetry.lock': 'poetry',
  'uv.lock': 'uv',
  'Pipfile.lock': 'pipenv',
};
const MANIFEST_NAMES = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  'Cargo.toml',
  'composer.json',
  'pyproject.toml',
  'Pipfile',
]);
const LANGUAGES: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.rs': 'Rust',
  '.py': 'Python',
  '.php': 'PHP',
};

const JS_DEPENDENCIES: Record<string, { id: string; kind: Kind }> = {
  react: { id: 'react', kind: 'framework' },
  next: { id: 'next', kind: 'framework' },
  astro: { id: 'astro', kind: 'framework' },
  vue: { id: 'vue', kind: 'framework' },
  nuxt: { id: 'nuxt', kind: 'framework' },
  '@angular/core': { id: 'angular', kind: 'framework' },
  svelte: { id: 'svelte', kind: 'framework' },
  express: { id: 'express', kind: 'framework' },
  '@nestjs/core': { id: 'nestjs', kind: 'framework' },
  fastify: { id: 'fastify', kind: 'framework' },
  vite: { id: 'vite', kind: 'build' },
  typescript: { id: 'typescript', kind: 'language' },
};
const JS_TESTS: Record<string, string> = {
  vitest: 'vitest',
  jest: 'jest',
  mocha: 'mocha',
  playwright: 'playwright',
  '@playwright/test': 'playwright',
  cypress: 'cypress',
};
const JS_TEST_FRAMEWORKS = new Set(Object.values(JS_TESTS));
const JS_PERSISTENCE = ['prisma', 'typeorm', 'sequelize', 'mongoose', 'drizzle', 'knex'];
const JS_DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const RUST_LIBRARIES = ['axum', 'actix-web', 'tokio'];
const RUST_PERSISTENCE = ['diesel', 'sqlx'];
const PYTHON_FRAMEWORKS = ['django', 'fastapi', 'flask'];
const PYTHON_PERSISTENCE = ['sqlalchemy'];

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function parseJsonObject(text: string | undefined): JsonObject | undefined {
  if (text === undefined) return undefined;
  try {
    return asObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

/** True when `name` appears as a standalone token in a TOML or requirements-style text (comments are stripped). */
function mentions(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s"'\\[,.])${escaped}(?=[\\s"'=<>~!\\[,;).]|$)`, 'im').test(text);
}

const stripComments = (text: string): string => text.replace(/^\s*#.*$/gm, '');

const isSensitive = (path: string): boolean => SENSITIVE.test(basename(path));
const isManifest = (name: string): boolean =>
  MANIFEST_NAMES.has(name) || name in LOCKFILES || /^requirements.*\.txt$/i.test(name) || CONFIG.test(name);

interface Scan {
  files: string[];
  dirs: string[];
  secrets: string[];
  truncated: boolean;
}

/** Bounded walk that never follows symlinks and never opens files. */
async function scanTree(root: string): Promise<Scan> {
  const scan: Scan = { files: [], dirs: [], secrets: [], truncated: false };
  let seen = 0;
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = await readdir(join(root, dir), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (++seen > MAX_ENTRIES) {
        scan.truncated = true;
        return;
      }
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (isSensitive(path)) {
        scan.secrets.push(path);
      } else if (entry.isSymbolicLink()) {
      } else if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        scan.dirs.push(path);
        await walk(path, depth + 1);
      } else if (entry.isFile()) {
        scan.files.push(path);
      }
    }
  }
  await walk('', 0);
  return scan;
}

interface GitInfo {
  present: boolean;
  branch: string | null;
  head: string | null;
  dirty: number;
}

/** Counts porcelain entries, ignoring Foker's own state directory (writing the cache must not change the count). */
function countDirty(status: string | null): number {
  if (!status) return 0;
  const tokens = status.split('\0');
  let dirty = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? '';
    if (token === '') continue;
    // Renames and copies carry a second path token.
    if (/^[RC]|^.[RC]/.test(token)) i++;
    if (!token.slice(3).startsWith('.foker/')) dirty++;
  }
  return dirty;
}

async function readGit(root: string): Promise<GitInfo> {
  const hasGitDir = await lstat(join(root, '.git')).then(
    () => true,
    () => false,
  );
  if (!hasGitDir) return { present: false, branch: null, head: null, dirty: 0 };
  const [branch, head, status] = await Promise.all([
    gitRead(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    gitRead(root, ['rev-parse', 'HEAD']),
    gitRead(root, ['status', '--porcelain', '-z']),
  ]);
  return {
    present: branch !== null || head !== null || status !== null,
    branch: branch?.trim() || null,
    head: head?.trim() || null,
    dirty: countDirty(status),
  };
}

async function computeFingerprint(root: string, files: string[], git: GitInfo): Promise<string> {
  const hash = createHash('sha256');
  const manifests = files.filter((path) => isManifest(basename(path))).sort();
  for (const path of manifests) {
    try {
      const info = await lstat(join(root, path));
      hash.update(JSON.stringify([path, info.size, info.mtimeMs]));
    } catch {
      // File disappeared between the walk and the stat.
    }
  }
  hash.update(JSON.stringify([git.head, git.dirty]));
  return hash.digest('hex');
}

async function readCache(root: string, fingerprint: string): Promise<ProjectRecognition | undefined> {
  try {
    const cached = parseJsonObject(await readInside(root, RECOGNITION_PATH, MAX_CACHE_BYTES));
    if (cached?.['schema_version'] === 1 && cached['fingerprint'] === fingerprint) {
      return { ...(cached as unknown as ProjectRecognition), cached: true };
    }
  } catch {
    // Corrupt or unsafe cache: ignore it and recompute.
  }
  return undefined;
}

/** Accumulates findings while manifests are parsed. */
class Recognizer {
  readonly result: ProjectRecognition;
  private readonly ecosystems = new Map<string, Ecosystem>();
  private languageCounts = new Map<string, number>();

  constructor(
    private readonly root: string,
    private readonly scan: Scan,
    private readonly fileSet: Set<string>,
    private readonly tracked: Set<string> | undefined,
    base: Pick<ProjectRecognition, 'fingerprint' | 'generated_at' | 'git'>,
  ) {
    this.result = {
      schema_version: 1,
      ...base,
      cached: false,
      languages: [],
      package_managers: [],
      workspaces: [],
      technologies: [],
      entry_points: [],
      tests: [],
      persistence: [],
      configs: [],
      docs: [],
      requirements: null,
      modules: [],
      sensitive_skipped: scan.secrets,
      limitations: [],
    };
  }

  private async read(path: string): Promise<string | undefined> {
    try {
      return await readInside(this.root, path, MAX_MANIFEST_BYTES);
    } catch {
      return undefined;
    }
  }

  private addTech(id: string, kind: Kind, evidence: string, ecosystem: Ecosystem): void {
    let tech = this.result.technologies.find((item) => item.id === id);
    if (!tech) {
      const mapped = ecosystem === 'js' || ecosystem === 'rust';
      tech = { id, kind, evidence: [], support: mapped ? 'mapped' : 'detected' };
      this.result.technologies.push(tech);
      this.ecosystems.set(id, ecosystem);
    }
    pushUnique(tech.evidence, evidence);
  }

  private addTest(framework: string, script: string | null = null): void {
    if (!this.result.tests.some((item) => item.framework === framework)) this.result.tests.push({ framework, script });
  }

  private addWorkspace(tool: string, members: string[]): void {
    this.result.workspaces.push({ tool, members: members.slice(0, MAX_LIST) });
  }

  async run(): Promise<ProjectRecognition> {
    for (const path of this.scan.files) {
      const name = basename(path);
      if (!isManifest(name)) continue;
      const manager = LOCKFILES[name];
      if (manager) pushUnique(this.result.package_managers, manager);
      if (CONFIG.test(name) && this.result.configs.length < MAX_LIST) pushUnique(this.result.configs, path);
      if (name === 'package.json') await this.packageJson(path);
      else if (name === 'composer.json') await this.composerJson(path);
      else if (name === 'pnpm-workspace.yaml') await this.pnpmWorkspace(path);
      else if (name === 'Cargo.toml') await this.cargoToml(path);
      else if (name === 'pyproject.toml') await this.pyproject(path);
      else if (/^requirements.*\.txt$/i.test(name)) await this.requirements(path);
    }
    this.finish();
    return this.result;
  }

  private async packageJson(path: string): Promise<void> {
    const data = parseJsonObject(await this.read(path));
    if (!data) return;
    const prefix = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
    const manager = /^(npm|pnpm|yarn|bun)@/.exec(
      typeof data['packageManager'] === 'string' ? data['packageManager'] : '',
    );
    if (manager?.[1]) pushUnique(this.result.package_managers, manager[1]);
    const workspaces = data['workspaces'];
    const members = Array.isArray(workspaces) ? workspaces : asObject(workspaces)['packages'];
    if (stringList(members).length > 0) this.addWorkspace('npm', stringList(members));
    this.collectEntryPoints([data['main'], data['module'], data['bin'], data['exports']], prefix);
    const scripts = asObject(data['scripts']);
    for (const section of JS_DEP_SECTIONS) {
      for (const name of Object.keys(asObject(data[section]))) {
        const evidence = `${path}:${section}.${name}`;
        const tech = JS_DEPENDENCIES[name];
        if (tech) this.addTech(tech.id, tech.kind, evidence, 'js');
        const framework = JS_TESTS[name];
        if (framework) this.addTest(framework, scriptFor(scripts, framework));
        const store = JS_PERSISTENCE.find(
          (item) => name === item || name.startsWith(`${item}-`) || name.startsWith(`@${item}/`),
        );
        if (store) pushUnique(this.result.persistence, store);
      }
    }
  }

  private collectEntryPoints(values: unknown[], prefix: string): void {
    const visit = (value: unknown): void => {
      if (typeof value === 'string') {
        const path = prefix + value.replace(/^\.\//, '');
        if (this.fileSet.has(path)) pushUnique(this.result.entry_points, path);
      } else if (value !== null && typeof value === 'object') {
        for (const inner of Object.values(value)) visit(inner);
      }
    };
    for (const value of values) visit(value);
  }

  private async composerJson(path: string): Promise<void> {
    const data = parseJsonObject(await this.read(path));
    if (!data) return;
    pushUnique(this.result.package_managers, 'composer');
    for (const section of ['require', 'require-dev']) {
      for (const name of Object.keys(asObject(data[section]))) {
        const evidence = `${path}:${section}.${name}`;
        if (name === 'laravel/framework') this.addTech('laravel', 'framework', evidence, 'php');
        if (name === 'phpunit/phpunit') this.addTest('phpunit');
      }
    }
  }

  private async pnpmWorkspace(path: string): Promise<void> {
    const text = await this.read(path);
    if (text === undefined) return;
    try {
      const members = stringList(asObject(parse(text, { maxAliasCount: 0 }))['packages']);
      if (members.length > 0) this.addWorkspace('pnpm', members);
      pushUnique(this.result.package_managers, 'pnpm');
    } catch {
      // Invalid YAML: no workspace information.
    }
  }

  private async cargoToml(path: string): Promise<void> {
    const text = stripComments((await this.read(path)) ?? '');
    pushUnique(this.result.package_managers, 'cargo');
    this.addTech('rust', 'language', path, 'rust');
    this.addTest('cargo-test');
    for (const name of RUST_LIBRARIES)
      if (mentions(text, name)) this.addTech(name, 'library', `${path}:${name}`, 'rust');
    for (const name of RUST_PERSISTENCE) if (mentions(text, name)) pushUnique(this.result.persistence, name);
    const start = text.search(/^\[workspace\]/m);
    if (start < 0) return;
    const section = text.slice(start + '[workspace]'.length).split(/^\[(?!workspace[.\]])/m)[0] ?? '';
    const array = /members\s*=\s*\[([^\]]*)\]/.exec(section);
    const members = [...(array?.[1] ?? '').matchAll(/["']([^"']+)["']/g)].map((match) => match[1] ?? '');
    this.addWorkspace('cargo', members.filter(Boolean));
  }

  private pythonDependencies(path: string, text: string): void {
    for (const name of PYTHON_FRAMEWORKS) {
      if (mentions(text, name)) this.addTech(name, 'framework', `${path}:${name}`, 'python');
    }
    for (const name of PYTHON_PERSISTENCE) if (mentions(text, name)) pushUnique(this.result.persistence, name);
    if (mentions(text, 'pytest')) this.addTest('pytest');
  }

  private async pyproject(path: string): Promise<void> {
    const text = stripComments((await this.read(path)) ?? '');
    if (/^\[tool\.poetry[.\]]/m.test(text)) pushUnique(this.result.package_managers, 'poetry');
    else if (/^\[tool\.uv[.\]]/m.test(text)) pushUnique(this.result.package_managers, 'uv');
    this.pythonDependencies(path, text);
  }

  private async requirements(path: string): Promise<void> {
    pushUnique(this.result.package_managers, 'pip');
    this.pythonDependencies(path, stripComments((await this.read(path)) ?? ''));
  }

  private finish(): void {
    const { result, scan } = this;
    // pyproject alone implies pip only when no other Python manager owns the project.
    const hasPyproject = scan.files.some((path) => basename(path) === 'pyproject.toml');
    const pythonManagers = ['pip', 'poetry', 'uv', 'pipenv'];
    if (hasPyproject && !result.package_managers.some((item) => pythonManagers.includes(item))) {
      result.package_managers.push('pip');
    }
    this.finishLayout();
    this.finishSupport();
    result.package_managers.sort();
    result.persistence.sort();
  }

  private finishLayout(): void {
    const { result, scan } = this;
    const counts = new Map<string, number>();
    const modules = new Set<string>();
    const workspaceMembers = result.workspaces.flatMap((item) => item.members);
    const sources = this.trackedSources();
    for (const path of sources ?? scan.files) {
      const language = LANGUAGES[extname(path)];
      if (!language) continue;
      counts.set(language, (counts.get(language) ?? 0) + 1);
      const top = path.split('/')[0] ?? '';
      if (path.includes('/')) modules.add(top);
      for (const member of workspaceMembers) {
        const dir = workspaceDir(path, member);
        if (dir) modules.add(dir);
      }
    }
    this.languageCounts = counts;
    result.languages = [...counts]
      .map(([name, files]) => ({ name, files }))
      .sort((a, b) => b.files - a.files || a.name.localeCompare(b.name));
    result.modules = [...modules].sort().slice(0, MAX_MODULES);
    for (const path of scan.files) {
      if (/^src\/(main|index|lib)\.[^/]+$/.test(path) || path === 'artisan' || path === 'manage.py') {
        pushUnique(result.entry_points, path);
      }
      if (/^(README.*|CONTRIBUTING\.md|AGENTS\.md|CLAUDE\.md)$/i.test(path)) pushUnique(result.docs, path);
      if (/\.(sqlite3?|db)$/i.test(path)) pushUnique(result.persistence, 'sqlite');
    }
    for (const dir of ['app', 'pages', 'src/app']) if (scan.dirs.includes(dir)) pushUnique(result.entry_points, dir);
    if (scan.dirs.includes('docs')) pushUnique(result.docs, 'docs/');
    result.entry_points = result.entry_points.slice(0, MAX_LIST);
    result.requirements =
      ['REQUIREMENTS.md', 'REQUERIMIENTOS.md', 'foker/project/PROJECT.md'].find((path) => this.fileSet.has(path)) ??
      null;
    if (scan.dirs.includes('database/migrations') && this.hasTech('laravel'))
      pushUnique(result.persistence, 'eloquent');
    if (this.hasTech('django')) pushUnique(result.persistence, 'django-orm');
  }

  private trackedSources(): string[] | undefined {
    const tracked = this.tracked;
    return tracked ? this.scan.files.filter((path) => tracked.has(path)) : undefined;
  }

  private hasTech(id: string): boolean {
    return this.result.technologies.some((item) => item.id === id);
  }

  private finishSupport(): void {
    const { result } = this;
    const hasJsTest = result.tests.some((item) => JS_TEST_FRAMEWORKS.has(item.framework));
    const hasCargoTest = result.tests.some((item) => item.framework === 'cargo-test');
    for (const tech of result.technologies) {
      const ecosystem = this.ecosystems.get(tech.id);
      if (tech.support === 'mapped' && ((ecosystem === 'js' && hasJsTest) || (ecosystem === 'rust' && hasCargoTest))) {
        tech.support = 'verifiable';
      }
    }
    const python = this.languageCounts.has('Python') || this.hasEcosystem('python');
    const php = this.languageCounts.has('PHP') || this.hasEcosystem('php');
    for (const [name, present] of [
      ['Python', python],
      ['PHP', php],
    ] as const) {
      if (present) {
        result.limitations.push(
          `${name} detected: the project map does not index ${name}; architecture is inferred from files only.`,
        );
      }
    }
    if (this.scan.truncated) {
      result.limitations.push(`Directory walk truncated at ${MAX_ENTRIES} entries: counts and modules are partial.`);
    }
  }

  private hasEcosystem(ecosystem: Ecosystem): boolean {
    return [...this.ecosystems.values()].includes(ecosystem);
  }
}

/** Finds the first script whose command mentions the test framework. */
function scriptFor(scripts: JsonObject, framework: string): string | null {
  for (const [name, command] of Object.entries(scripts)) {
    if (typeof command === 'string' && command.includes(framework)) return name;
  }
  return null;
}

/** Directory of the workspace member that contains `path` (members may end in `/*`), or undefined. */
function workspaceDir(path: string, member: string): string | undefined {
  const clean = member.replace(/^\.\//, '');
  if (clean.endsWith('/*') || clean.endsWith('/**')) {
    const base = clean.replace(/\/\*+$/, '');
    if (!path.startsWith(`${base}/`)) return undefined;
    const next = path.slice(base.length + 1).split('/');
    return next.length > 1 ? `${base}/${next[0]}` : undefined;
  }
  return !clean.includes('*') && path.startsWith(`${clean}/`) ? clean : undefined;
}

/** Tracked files from git, or null when git cannot list them (the walk result is used instead). */
async function listTracked(root: string): Promise<string[] | null> {
  try {
    const output = await gitRead(root, ['ls-files', '-z']);
    return output === null ? null : output.split('\0').filter(Boolean).slice(0, MAX_ENTRIES);
  } catch {
    return null;
  }
}

export async function recognizeProject(root: string, options: RecognizeOptions = {}): Promise<ProjectRecognition> {
  const useCache = options.cache !== false;
  const scan = await scanTree(root);
  const git = await readGit(root);
  const fingerprint = await computeFingerprint(root, scan.files, git);
  if (useCache) {
    const cached = await readCache(root, fingerprint);
    if (cached) return cached;
  }
  const clock = options.clock ?? Date.now;
  const listed = git.present ? await listTracked(root) : null;
  const tracked = listed && listed.length > 0 ? listed : null;
  const recognizer = new Recognizer(root, scan, new Set(scan.files), tracked ? new Set(tracked) : undefined, {
    fingerprint,
    generated_at: new Date(clock()).toISOString(),
    git,
  });
  const result = await recognizer.run();
  if (useCache) {
    try {
      await atomicJson(join(root, RECOGNITION_PATH), result);
    } catch {
      result.limitations.push('Recognition cache could not be written; the result was not persisted.');
    }
  }
  return result;
}
