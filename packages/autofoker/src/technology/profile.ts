/**
 * Technology profile of a project (ADR-065). Read only: nothing of the project is executed or modified, sensitive
 * files are never opened, and no value of a variable or credential is stored; evidence is a path, a line or a name.
 */
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicJson, findInterpreter } from '@foker/engine';
import { scanTree } from '../recognize.js';
import { readInside } from '../store.js';
import {
  LANGUAGE_ADAPTERS,
  type LanguageAdapter,
  languageOf,
  type SymbolDepth,
  unknownExtension,
} from './languages.js';
import { isManifestFile, type Manifests, readManifests } from './manifests.js';
import { verifiedRoutes } from './migrations.js';
import { lineAt, pageRoute, type Route, routesIn } from './routes.js';
import { LEGACY_SIGNS, SIGNALS, type Signal, type TechnologyKind } from './signals.js';

export const PROFILE_PATH = '.foker/autofoker/technology.json';
export const PROFILE_VERSION = 1;

/** `detected`: a manifest or a file of its own says so. `inferred`: deduced from the source. */
export type DetectionStatus = 'detected' | 'inferred' | 'unknown';
export type DetectionConfidence = 'high' | 'medium' | 'low';

export interface TechnologyFinding {
  id: string;
  name: string;
  kind: TechnologyKind;
  version: string | null;
  status: DetectionStatus;
  confidence: DetectionConfidence;
  evidence: string[];
}
export interface ProjectCommand {
  purpose: 'dev' | 'test' | 'typecheck' | 'lint' | 'format' | 'build';
  run: string[];
  /** Directory where it runs, relative to the root. */
  cwd: string;
  status: Exclude<DetectionStatus, 'unknown'>;
  evidence: string;
}
export interface LanguageCapability {
  available: boolean;
  /** How Foker does it here, or why it cannot. */
  detail: string;
}
export interface ProfileLanguage {
  id: string;
  name: string;
  files: number;
  /** Share of the source files, from 0 to 1. */
  share: number;
  version: { value: string | null; status: DetectionStatus; evidence: string[] };
  /** Level of support in this project, from 0 to 4 (ADR-065). */
  level: 0 | 1 | 2 | 3 | 4;
  capabilities: Record<'symbols' | 'syntax' | 'tests' | 'lint' | 'format' | 'build' | 'migration', LanguageCapability>;
}
export interface LegacyFinding {
  id: string;
  message: { en: string; es: string };
  risk: 'security' | 'compatibility' | 'maintenance';
  files: number;
  evidence: string[];
}
export type ArchitectureId =
  | 'cms'
  | 'cms-extension'
  | 'fullstack'
  | 'separate-front-back'
  | 'server-framework'
  | 'client-application'
  | 'mobile'
  | 'page-scripts'
  | 'static-site'
  | 'program'
  | 'unknown';
export interface UnknownItem {
  id: 'language-version' | 'language' | 'tests' | 'database' | 'environment';
  /** Language or extension it is about. */
  subject: string | null;
  files: number | null;
}
export interface TechnologyProfile {
  schema_version: typeof PROFILE_VERSION;
  fingerprint: string;
  generated_at: string;
  architecture: {
    id: ArchitectureId;
    parts: string[];
    status: DetectionStatus;
    confidence: DetectionConfidence;
    evidence: string[];
  };
  languages: ProfileLanguage[];
  technologies: TechnologyFinding[];
  package_managers: string[];
  dependencies: { registry: string; count: number }[];
  entry_points: string[];
  web_root: string | null;
  routes: { total: number; items: Route[] };
  commands: ProjectCommand[];
  legacy: LegacyFinding[];
  /** What could not be determined. */
  unknown: UnknownItem[];
  sensitive_skipped: string[];
  limits: string[];
}

const MAX_TEXT_BYTES = 256 * 1024;
const MAX_PROBED = 800;
const MAX_ROUTES = 200;
const MAX_EVIDENCE = 5;
/** Code that belongs to a dependency kept in the tree. */
const BUNDLED = /(^|\/)(wp-includes|wp-admin|bower_components|site-packages|__pycache__|Pods)\//;
/** What Foker writes for each host says nothing about the project: counting it would change the next sync. */
const HOST_FILES = /^(\.claude|\.codex|\.agents|\.opencode|foker)\//;
const LIBRARY_COPY =
  /([.-]min\.(js|css)|(^|\/)(jquery|bootstrap|popper|moment|lodash|angular|vue|react)([.-]\d[\d.]*)(\.bundle)?\.(js|css))$/i;

function add(list: string[], value: string, max = MAX_EVIDENCE): void {
  if (list.length < max && !list.includes(value)) list.push(value);
}

interface Source {
  path: string;
  text: string;
}

const matchesDep = (wanted: string, registry: string, name: string): boolean => {
  const [r, id = ''] = [wanted.slice(0, wanted.indexOf(':')), wanted.slice(wanted.indexOf(':') + 1)];
  if (r !== registry) return false;
  const a = name.toLowerCase();
  const b = id.toLowerCase();
  return b.endsWith('*') ? a.startsWith(b.slice(0, -1)) : a === b || a.startsWith(`${b}:`);
};

/** Version in the name of a file or an address: `jquery-1.12.4.min.js`, `bootstrap@5.3.0/…`. */
function versionNear(id: string, text: string): string | null {
  return new RegExp(`${id}(?:[@/.-]|/dist/)v?(\\d+(?:\\.\\d+)+)`, 'i').exec(text)?.[1] ?? null;
}

function findTechnology(
  signal: Signal,
  files: readonly string[],
  sources: readonly Source[],
  manifests: Manifests,
): TechnologyFinding | undefined {
  const evidence: string[] = [];
  let version: string | null = null;
  let confidence: DetectionConfidence | undefined;
  for (const dep of manifests.dependencies) {
    if (!signal.deps?.some((wanted) => matchesDep(wanted, dep.registry, dep.name))) continue;
    add(evidence, `${dep.file}:${dep.name}`);
    // The version of a client library is not the version of the server it talks to.
    if (signal.kind !== 'database' && signal.kind !== 'service') version ??= dep.version;
    confidence = 'high';
  }
  for (const sdk of manifests.sdks) {
    if (sdk.id !== signal.id) continue;
    add(evidence, sdk.file);
    confidence = 'high';
  }
  if (signal.files) {
    for (const path of files) {
      if (!signal.files.test(path)) continue;
      add(evidence, path);
      version ??= versionNear(signal.id, path);
      confidence = 'high';
    }
  }
  let inSource = 0;
  if (signal.content) {
    for (const { path, text } of sources) {
      if (signal.within && !signal.within.test(path)) continue;
      const match = signal.content.exec(text);
      if (!match) continue;
      inSource++;
      add(evidence, `${path}:${lineAt(text, match.index)}`);
      version ??= versionNear(signal.id, text.slice(match.index, match.index + 300));
    }
  }
  if (!evidence.length) return undefined;
  return {
    id: signal.id,
    name: signal.name,
    kind: signal.kind,
    version,
    status: confidence ? 'detected' : 'inferred',
    confidence: confidence ?? (inSource > 1 ? 'medium' : 'low'),
    evidence,
  };
}

/** Constructs that need at least a version of PHP. */
const PHP_SINCE: readonly [string, RegExp][] = [
  ['8.1', /^[ \t]*(final\s+)?enum\s+\w+|\breadonly\s+(?:\??[\w\\]+\s+)?\$/m],
  ['8.0', /\?->|=\s*match\s*\(|#\[\w+/],
  ['7.4', /\bfn\s*\([^)]*\)\s*=>|^[ \t]*(?:public|protected|private)\s+\??[\w\\]+\s+\$\w+/m],
  ['7.0', /declare\s*\(\s*strict_types|\?\?|\)\s*:\s*\??\w+\s*\{/],
];

function inferPhp(sources: readonly Source[]): { value: string; evidence: string[] } | undefined {
  const php = sources.filter((s) => languageOf(s.path)?.id === 'php');
  const older = (a: string, b: string): boolean => Number(a) < Number(b);
  let below: { version: string; at: string } | undefined;
  for (const sign of LEGACY_SIGNS) {
    if (sign.removed?.language !== 'php') continue;
    for (const { path, text } of php) {
      const match = sign.pattern.exec(text);
      if (match && (!below || older(sign.removed.version, below.version)))
        below = { version: sign.removed.version, at: `${path}:${lineAt(text, match.index)}` };
    }
  }
  let since: { version: string; at: string } | undefined;
  for (const [version, pattern] of PHP_SINCE) {
    if (since) break;
    for (const { path, text } of php) {
      const match = pattern.exec(text);
      if (!match) continue;
      since = { version, at: `${path}:${lineAt(text, match.index)}` };
      break;
    }
  }
  if (!since && !below) return undefined;
  return {
    value: [since ? `>=${since.version}` : '', below ? `<${below.version}` : ''].filter(Boolean).join(' '),
    evidence: [since?.at, below?.at].filter((v): v is string => v !== undefined),
  };
}

const SCRIPT_PURPOSE: readonly [ProjectCommand['purpose'], RegExp][] = [
  ['test', /^(test|tests|test:unit|phpunit|pest)$/],
  ['typecheck', /^(typecheck|type-check|types|tsc|check-types|phpstan|analyse|analyze|stan)$/],
  ['lint', /^(lint|eslint|lint:check|cs|cs-check|style)$/],
  ['format', /^(format|fmt|format:check|cs-fix|fix-style|pint)$/],
  ['build', /^(build|compile)$/],
  ['dev', /^(dev|start|serve|develop|run)$/],
];

function commandsOf(
  files: ReadonlySet<string>,
  manifests: Manifests,
  has: (id: string) => boolean,
  languages: ReadonlySet<string>,
): ProjectCommand[] {
  const out: ProjectCommand[] = [];
  const push = (
    purpose: ProjectCommand['purpose'],
    run: string[],
    status: ProjectCommand['status'],
    evidence: string,
    cwd = '.',
  ): void => {
    if (!out.some((c) => c.purpose === purpose && c.cwd === cwd && c.run.join(' ') === run.join(' ')))
      out.push({ purpose, run, cwd, status, evidence });
  };
  const jsManager = ['pnpm', 'yarn', 'bun'].find((m) => manifests.managers.includes(m)) ?? 'npm';
  for (const script of manifests.scripts) {
    const cwd = script.file.includes('/') ? script.file.slice(0, script.file.lastIndexOf('/')) : '.';
    if (cwd.split('/').length > 2) continue;
    // The placeholder that `npm init` writes is not a test.
    if (/no test specified/.test(script.command)) continue;
    const purpose = SCRIPT_PURPOSE.find(([, pattern]) => pattern.test(script.name))?.[0];
    if (!purpose) continue;
    const run =
      script.tool === 'npm'
        ? [jsManager, 'run', script.name]
        : script.tool === 'composer'
          ? ['composer', 'run-script', script.name]
          : ['make', script.name];
    push(purpose, run, 'detected', `${script.file}:${script.name}`, cwd);
  }
  const known = (purpose: ProjectCommand['purpose'], language: string): boolean =>
    out.some((c) => c.purpose === purpose && belongs(c, language));
  const convention = (purpose: ProjectCommand['purpose'], run: string[], evidence: string, cwd = '.'): void =>
    push(purpose, run, 'inferred', evidence, cwd);
  const find = (name: RegExp): string | undefined =>
    [...files].filter((f) => name.test(f)).sort((a, b) => a.length - b.length)[0];
  const dirOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.');
  if (has('laravel')) {
    if (!known('test', 'php')) convention('test', ['php', 'artisan', 'test'], 'artisan');
    convention('dev', ['php', 'artisan', 'serve'], 'artisan');
  } else if (has('phpunit') || has('pest')) {
    if (!known('test', 'php'))
      convention('test', ['php', has('pest') ? 'vendor/bin/pest' : 'vendor/bin/phpunit'], 'phpunit');
  }
  if (has('phpstan') && !known('typecheck', 'php'))
    convention('typecheck', ['php', 'vendor/bin/phpstan', 'analyse', '--no-progress'], 'phpstan');
  if (has('pint')) convention('format', ['php', 'vendor/bin/pint', '--test'], 'pint');
  if (languages.has('php') && !has('laravel') && !has('symfony') && !known('dev', 'php')) {
    const index = find(/(^|\/)index\.php$/);
    if (index) convention('dev', ['php', '-S', '127.0.0.1:8000', '-t', dirOf(index)], index);
  }
  const manage = find(/(^|\/)manage\.py$/);
  if (manage) {
    if (!has('pytest')) convention('test', ['python3', 'manage.py', 'test'], manage, dirOf(manage));
    convention('dev', ['python3', 'manage.py', 'runserver'], manage, dirOf(manage));
  }
  if (has('pytest') && !known('test', 'python')) convention('test', ['python3', '-m', 'pytest', '-q'], 'pytest');
  if (has('ruff')) convention('lint', ['python3', '-m', 'ruff', 'check', '.'], 'ruff');
  if (files.has('Cargo.toml')) {
    convention('test', ['cargo', 'test'], 'Cargo.toml');
    convention('lint', ['cargo', 'clippy', '--all-targets'], 'Cargo.toml');
    convention('build', ['cargo', 'build'], 'Cargo.toml');
  }
  if (files.has('go.mod')) {
    convention('test', ['go', 'test', './...'], 'go.mod');
    convention('lint', ['go', 'vet', './...'], 'go.mod');
    convention('build', ['go', 'build', './...'], 'go.mod');
  }
  if (files.has('pom.xml')) {
    const mvn = files.has('mvnw') ? './mvnw' : 'mvn';
    convention('test', [mvn, '-q', 'test'], 'pom.xml');
    convention('build', [mvn, '-q', 'package'], 'pom.xml');
  }
  const gradle = ['build.gradle', 'build.gradle.kts'].find((f) => files.has(f));
  if (gradle) {
    const bin = files.has('gradlew') ? './gradlew' : 'gradle';
    convention('test', [bin, 'test'], gradle);
    convention('build', [bin, 'build'], gradle);
  }
  const dotnet = [...files].find((f) => /\.(sln|csproj)$/i.test(f));
  if (dotnet) {
    convention('build', ['dotnet', 'build'], dotnet);
    if (has('aspnet')) convention('dev', ['dotnet', 'run'], dotnet);
    if ([...files].some((f) => /tests?\.csproj$/i.test(f))) convention('test', ['dotnet', 'test'], dotnet);
  }
  if (has('rspec')) convention('test', ['bundle', 'exec', 'rspec'], 'rspec');
  else if (has('rails')) convention('test', ['bin/rails', 'test'], 'bin/rails');
  if (has('flutter')) {
    convention('test', ['flutter', 'test'], 'pubspec.yaml');
    convention('lint', ['flutter', 'analyze'], 'pubspec.yaml');
  } else if (files.has('pubspec.yaml')) convention('lint', ['dart', 'analyze'], 'pubspec.yaml');
  return out;
}

function architectureOf(
  has: (id: string) => TechnologyFinding | undefined,
  counts: ReadonlyMap<string, number>,
  files: readonly string[],
  sources: readonly Source[],
): TechnologyProfile['architecture'] {
  const result = (
    id: ArchitectureId,
    parts: string[],
    confidence: DetectionConfidence,
    evidence: string[],
    status: DetectionStatus = 'inferred',
  ) => ({
    id,
    parts,
    status,
    confidence,
    evidence: evidence.slice(0, MAX_EVIDENCE),
  });
  const first = (ids: string[]): TechnologyFinding | undefined => ids.map(has).find((f) => f !== undefined);
  const server = first([
    'laravel',
    'symfony',
    'codeigniter',
    'django',
    'flask',
    'fastapi',
    'express',
    'nestjs',
    'fastify',
    'spring',
    'aspnet',
    'rails',
    'gin',
    'axum',
    'actix',
  ]);
  const client = first(['react', 'vue', 'angular', 'svelte', 'angularjs']);
  const full = first(['nextjs', 'nuxt', 'astro']);
  const cms = first(['wordpress', 'drupal']);
  const php = counts.get('php') ?? 0;
  if (cms) {
    const theme = files.find(
      (f) => /(^|\/)style\.css$/.test(f) && sources.some((s) => s.path === f && /Theme Name:/.test(s.text)),
    );
    const core = files.some((f) => /(^|\/)wp-includes\/version\.php$/.test(f));
    if (cms.id === 'wordpress' && !core)
      return result('cms-extension', ['WordPress', theme ? 'theme' : 'plugin'], cms.confidence, [
        theme ?? cms.evidence[0] ?? '',
      ]);
    return result('cms', [cms.name], cms.confidence, cms.evidence, cms.status);
  }
  if (full) return result('fullstack', [full.name], 'high', full.evidence, full.status);
  if (server && client)
    return result('separate-front-back', [server.name, client.name], 'medium', [
      ...server.evidence.slice(0, 2),
      ...client.evidence.slice(0, 2),
    ]);
  if (server) return result('server-framework', [server.name], server.confidence, server.evidence, server.status);
  if (client && php > 0) return result('separate-front-back', ['PHP', client.name], 'medium', client.evidence);
  if (client) return result('client-application', [client.name], 'medium', client.evidence);
  if (has('flutter') ?? has('react-native'))
    return result('mobile', [], 'medium', (has('flutter') ?? has('react-native'))?.evidence ?? []);
  if (php > 0) {
    const included = sources.filter((s) => /\b(include|require)(_once)?\b/.test(s.text) && s.path.endsWith('.php'));
    return result(
      'page-scripts',
      ['PHP'],
      included.length ? 'medium' : 'low',
      included.map((s) => s.path),
    );
  }
  const programming = LANGUAGE_ADAPTERS.filter(
    (a) => a.programming && a.id !== 'javascript' && (counts.get(a.id) ?? 0) > 0,
  );
  if ((counts.get('html') ?? 0) > 0 && !programming.length)
    return result(
      'static-site',
      [],
      'medium',
      files.filter((f) => /\.html?$/i.test(f)),
    );
  if (programming.length) return result('program', programming.map((a) => a.name).slice(0, 2), 'low', []);
  return result('unknown', [], 'low', [], 'unknown');
}

/** Folder that the web server exposes, or null when nothing shows it. */
function webRootOf(files: readonly string[], has: (id: string) => boolean): string | null {
  if (has('laravel') || has('symfony')) return 'public/';
  const candidates = files.filter((f) => /(^|\/)index\.(php|html?)$/i.test(f) && !BUNDLED.test(f));
  const shortest = candidates.sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1))[0];
  return shortest === undefined ? null : shortest.slice(0, shortest.lastIndexOf('/') + 1);
}

const yes = (detail: string): LanguageCapability => ({ available: true, detail });
const no = (detail: string): LanguageCapability => ({ available: false, detail });
const DEPTH: Record<SymbolDepth, string> = {
  grammar: 'symbols and references by grammar',
  outline: 'declarations by outline',
  references: 'links between files',
  text: 'full text only',
  none: 'not indexed',
};

async function describeLanguage(
  root: string,
  adapter: LanguageAdapter,
  files: number,
  total: number,
  version: ProfileLanguage['version'],
  commands: readonly ProjectCommand[],
  technologies: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<ProfileLanguage> {
  const mine = (purpose: ProjectCommand['purpose']): ProjectCommand | undefined =>
    commands.find((c) => c.purpose === purpose && belongs(c, adapter.id));
  const command = (purpose: ProjectCommand['purpose']): LanguageCapability => {
    const found = mine(purpose);
    return found ? yes(`${found.run.join(' ')} (${found.status})`) : no('no command found');
  };
  const syntax = !adapter.syntax
    ? no('no isolated syntax check')
    : adapter.syntax.batch === 'node'
      ? yes(`${adapter.syntax.extensions.join(' ')}, with the parser of Node, without running them`)
      : (await findInterpreter(root, adapter.syntax.binaries, env))
        ? yes(`${adapter.syntax.binaries[0]}, without running the file`)
        : no(`${adapter.syntax.binaries[0]} is not installed`);
  const routes = verifiedRoutes(adapter.id, technologies);
  const capabilities: ProfileLanguage['capabilities'] = {
    symbols:
      adapter.symbols === 'text' || adapter.symbols === 'none'
        ? no(DEPTH[adapter.symbols])
        : yes(DEPTH[adapter.symbols]),
    syntax,
    tests: command('test'),
    lint: mine('lint') ? command('lint') : command('typecheck'),
    format: command('format'),
    build: command('build'),
    migration: routes.length ? yes(routes.join(', ')) : no('no verified route'),
  };
  // Level 3 needs both: understanding the code by its grammar, and a check that can say it is wrong.
  const validates =
    capabilities.syntax.available ||
    capabilities.tests.available ||
    capabilities.lint.available ||
    capabilities.build.available;
  const level: ProfileLanguage['level'] = !capabilities.symbols.available
    ? adapter.symbols === 'text'
      ? 1
      : 0
    : adapter.symbols === 'grammar' && validates
      ? routes.length
        ? 4
        : 3
      : 2;
  return {
    id: adapter.id,
    name: adapter.name,
    files,
    share: Math.round((files / Math.max(total, 1)) * 1000) / 1000,
    version,
    level,
    capabilities,
  };
}

const TOOL_LANGUAGES: Record<string, readonly string[]> = {
  npm: ['javascript', 'typescript', 'vue', 'svelte', 'astro', 'css'],
  php: ['php'],
  composer: ['php'],
  python3: ['python'],
  cargo: ['rust'],
  go: ['go'],
  mvn: ['java', 'kotlin'],
  './mvnw': ['java', 'kotlin'],
  gradle: ['java', 'kotlin'],
  './gradlew': ['java', 'kotlin'],
  dotnet: ['csharp'],
  bundle: ['ruby'],
  'bin/rails': ['ruby'],
  flutter: ['dart'],
  dart: ['dart'],
};
for (const manager of ['pnpm', 'yarn', 'bun']) TOOL_LANGUAGES[manager] = TOOL_LANGUAGES['npm'] ?? [];

const belongs = (command: ProjectCommand, language: string): boolean =>
  (TOOL_LANGUAGES[command.run[0] ?? ''] ?? []).includes(language);

export interface DetectOptions {
  clock?: () => number;
  env?: NodeJS.ProcessEnv;
}

export async function detectTechnology(root: string, options: DetectOptions = {}): Promise<TechnologyProfile> {
  const env = options.env ?? process.env;
  const scan = await scanTree(root);
  const files = scan.files.filter(
    (f) => !HOST_FILES.test(f) && (!BUNDLED.test(f) || /(^|\/)wp-includes\/version\.php$/.test(f)),
  );
  const fileSet = new Set(files);
  const limits: string[] = [];
  if (scan.truncated) limits.push('The project has more files than are read: counts and findings are partial.');
  const read = async (path: string): Promise<string | undefined> => {
    try {
      const text = await readInside(root, path, MAX_TEXT_BYTES);
      return text?.includes('\0') ? undefined : text;
    } catch {
      return undefined;
    }
  };

  const counts = new Map<string, number>();
  const unknown = new Map<string, number>();
  const candidates: string[] = [];
  for (const path of files) {
    if (LIBRARY_COPY.test(path)) continue;
    const language = languageOf(path);
    if (language) {
      counts.set(language.id, (counts.get(language.id) ?? 0) + 1);
      candidates.push(path);
    } else {
      if (/\.ya?ml$|(^|\/)(\.htaccess|web\.config)$/i.test(path)) candidates.push(path);
      const extension = unknownExtension(path);
      if (extension) unknown.set(extension, (unknown.get(extension) ?? 0) + 1);
    }
  }
  // Files near the root say more about the project than deep ones.
  candidates.sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1));
  if (candidates.length > MAX_PROBED)
    limits.push(`Only the ${MAX_PROBED} files nearest to the root were read for evidence.`);
  const sources: Source[] = [];
  for (const path of candidates.slice(0, MAX_PROBED)) {
    const text = await read(path);
    if (text !== undefined) sources.push({ path, text });
  }

  const manifests = await readManifests(files, read);
  const technologies = SIGNALS.map((signal) => findTechnology(signal, files, sources, manifests)).filter(
    (f): f is TechnologyFinding => f !== undefined,
  );
  for (const signal of SIGNALS) {
    const found = technologies.find((t) => t.id === signal.id);
    if (!found || !signal.version) continue;
    const file = scan.files.find((f) => signal.version?.file.test(f));
    const match = file ? signal.version.pattern.exec((await read(file)) ?? '') : null;
    if (match) found.version = match[1] ?? null;
  }
  const get = (id: string): TechnologyFinding | undefined => technologies.find((t) => t.id === id);
  const has = (id: string): boolean => get(id) !== undefined;
  const commands = commandsOf(fileSet, manifests, has, new Set(counts.keys()));
  const webRoot = webRootOf(files, has);

  const routes: Route[] = sources
    .filter((s) => !/(^|\/)(tests?|spec|examples?|__tests__)\//i.test(s.path))
    .flatMap((s) => routesIn(s.path, s.text));
  const framework = [
    'laravel',
    'symfony',
    'codeigniter',
    'wordpress',
    'drupal',
    'django',
    'flask',
    'fastapi',
    'rails',
    'spring',
    'nextjs',
    'nuxt',
    'astro',
  ].some(has);
  if (!framework && webRoot !== null)
    for (const path of files) {
      const route = pageRoute(path, webRoot);
      if (route) routes.push(route);
    }

  const legacy: LegacyFinding[] = [];
  for (const sign of LEGACY_SIGNS) {
    const evidence: string[] = [];
    let affected = 0;
    for (const { path, text } of sources) {
      if (!sign.within.test(path)) continue;
      const match = sign.pattern.exec(text);
      if (!match) continue;
      affected++;
      add(evidence, `${path}:${lineAt(text, match.index)}`);
    }
    if (affected)
      legacy.push({ id: sign.id, message: sign.message, risk: sign.risk ?? 'maintenance', files: affected, evidence });
  }

  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const languages: ProfileLanguage[] = [];
  const missing: UnknownItem[] = [];
  const lacks = (id: UnknownItem['id'], subject: string | null = null, n: number | null = null): void => {
    missing.push({ id, subject, files: n });
  };
  for (const [id, n] of [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    const adapter = LANGUAGE_ADAPTERS.find((a) => a.id === id);
    if (!adapter) continue;
    const declared = manifests.versions.filter(
      (v) => v.language === (id === 'javascript' || id === 'typescript' ? 'node' : id),
    );
    let version: ProfileLanguage['version'] = { value: null, status: 'unknown', evidence: [] };
    if (declared[0])
      version = {
        value: declared[0].value,
        status: 'detected',
        evidence: declared.slice(0, MAX_EVIDENCE).map((v) => v.evidence),
      };
    else if (id === 'php') {
      const inferred = inferPhp(sources);
      if (inferred) version = { ...inferred, status: 'inferred' };
    }
    // JavaScript that only runs in the browser has no version to declare.
    const browser =
      (id === 'javascript' || id === 'typescript') && !manifests.dependencies.some((d) => d.registry === 'npm');
    if (version.value === null && adapter.programming && !browser) lacks('language-version', adapter.name);
    languages.push(
      await describeLanguage(root, adapter, n, total, version, commands, new Set(technologies.map((t) => t.id)), env),
    );
  }
  for (const [extension, n] of [...unknown].sort((a, b) => b[1] - a[1]).slice(0, 8)) lacks('language', extension, n);
  const programming = languages.some((l) => LANGUAGE_ADAPTERS.find((a) => a.id === l.id)?.programming);
  if (programming && !commands.some((c) => c.purpose === 'test')) lacks('tests');
  if (
    (counts.has('sql') || legacy.some((l) => l.id === 'sql-concatenation')) &&
    !technologies.some((t) => t.kind === 'database')
  )
    lacks('database');
  if (scan.secrets.length) lacks('environment', null, scan.secrets.length);

  const entryPoints = files.filter((f) =>
    /^(index\.(php|html?)|artisan|manage\.py|main\.\w+|app\.(js|ts|py)|server\.(js|ts)|public\/index\.php|src\/(main|index|lib|App)\.\w+|cmd\/[^/]+\/main\.go)$/.test(
      f,
    ),
  );
  const registries = new Map<string, number>();
  for (const dep of manifests.dependencies) registries.set(dep.registry, (registries.get(dep.registry) ?? 0) + 1);

  return {
    schema_version: PROFILE_VERSION,
    fingerprint: await fingerprintOf(root, scan.files),
    generated_at: new Date((options.clock ?? Date.now)()).toISOString(),
    architecture: architectureOf(get, counts, files, sources),
    languages,
    technologies,
    package_managers: manifests.managers,
    dependencies: [...registries].map(([registry, count]) => ({ registry, count })),
    entry_points: entryPoints.slice(0, 20),
    web_root: webRoot,
    routes: { total: routes.length, items: routes.slice(0, MAX_ROUTES) },
    commands,
    legacy,
    unknown: missing,
    sensitive_skipped: scan.secrets.slice(0, 50),
    limits,
  };
}

/** Changes when a file appears or disappears, or when a manifest changes. */
async function fingerprintOf(root: string, files: readonly string[]): Promise<string> {
  const hash = createHash('sha256').update(`technology-v${PROFILE_VERSION}\0`);
  for (const path of files) {
    hash.update(`${path}\0`);
    if (!isManifestFile(path)) continue;
    const info = await lstat(join(root, path)).catch(() => undefined);
    if (info) hash.update(`${info.size}:${info.mtimeMs}\0`);
  }
  return hash.digest('hex');
}

/** The stored profile, if the project still has the same files and manifests. */
export async function readTechnologyProfile(
  root: string,
): Promise<{ profile: TechnologyProfile; stale: boolean } | undefined> {
  try {
    const text = await readInside(root, PROFILE_PATH, 4 * 1024 * 1024);
    if (text === undefined) return undefined;
    const profile = JSON.parse(text) as TechnologyProfile;
    if (profile.schema_version !== PROFILE_VERSION || !Array.isArray(profile.languages)) return undefined;
    return { profile, stale: profile.fingerprint !== (await fingerprintOf(root, (await scanTree(root)).files)) };
  } catch {
    return undefined;
  }
}

/** The stored profile when it is current; otherwise a new one, which is stored where Foker already has a folder. */
export async function technologyProfile(
  root: string,
  options: DetectOptions & { refresh?: boolean; save?: boolean } = {},
): Promise<{ profile: TechnologyProfile; cached: boolean; saved: boolean }> {
  if (!options.refresh) {
    const stored = await readTechnologyProfile(root);
    if (stored && !stored.stale) return { profile: stored.profile, cached: true, saved: true };
  }
  const profile = await detectTechnology(root, options);
  let saved = false;
  if (options.save !== false) {
    const initialized = await lstat(join(root, '.foker')).then(
      (info) => info.isDirectory(),
      () => false,
    );
    if (initialized) {
      saved = await atomicJson(join(root, PROFILE_PATH), profile).then(
        () => true,
        () => false,
      );
    }
  }
  return { profile, cached: false, saved };
}

/** Languages and technologies as plain names, for choosing skills, agents and rules. */
export function technologyIds(profile: TechnologyProfile): Set<string> {
  return new Set([...profile.languages.map((l) => l.id), ...profile.technologies.map((t) => t.id)]);
}
