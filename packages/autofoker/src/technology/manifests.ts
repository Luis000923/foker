/** Declared dependencies and language versions, read from manifests without running any package manager. */
import { basename, dirname } from 'node:path';
import { parse } from 'yaml';
import type { Registry } from './signals.js';

export interface Dependency {
  registry: Registry;
  name: string;
  version: string | null;
  dev: boolean;
  file: string;
}
export interface LanguageVersion {
  language: string;
  value: string;
  evidence: string;
}
export interface DeclaredScript {
  tool: 'npm' | 'composer' | 'make';
  name: string;
  command: string;
  file: string;
}
export interface Manifests {
  dependencies: Dependency[];
  versions: LanguageVersion[];
  scripts: DeclaredScript[];
  managers: string[];
  /** `extra` declarations that name a technology without a dependency. */
  sdks: { id: string; file: string }[];
}

type Json = Record<string, unknown>;
const object = (v: unknown): Json => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const text = (v: unknown): string | null => (typeof v === 'string' && v.length < 200 ? v : null);

const LOCKS: Record<string, string> = {
  'package-lock.json': 'npm',
  'npm-shrinkwrap.json': 'npm',
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
  'composer.lock': 'composer',
  'composer.json': 'composer',
  'poetry.lock': 'poetry',
  'uv.lock': 'uv',
  Pipfile: 'pipenv',
  'Cargo.toml': 'cargo',
  'go.mod': 'go',
  Gemfile: 'bundler',
  'pom.xml': 'maven',
  'build.gradle': 'gradle',
  'build.gradle.kts': 'gradle',
  'pubspec.yaml': 'pub',
  'bower.json': 'bower',
};
/** Files that say which version of a language is wanted, alone in the file. */
const VERSION_FILES: Record<string, string> = {
  '.nvmrc': 'node',
  '.node-version': 'node',
  '.python-version': 'python',
  '.php-version': 'php',
  '.ruby-version': 'ruby',
};
const IMAGES: Record<string, string> = {
  php: 'php',
  python: 'python',
  node: 'node',
  ruby: 'ruby',
  golang: 'go',
  rust: 'rust',
};

const MANIFEST =
  /^(package\.json|composer\.json|pyproject\.toml|requirements[\w.-]*\.txt|Pipfile|pom\.xml|build\.gradle(\.kts)?|[\w.-]+\.(cs|vb|fs)proj|packages\.config|Gemfile|go\.mod|Cargo\.toml|pubspec\.yaml|bower\.json|Dockerfile[\w.-]*|runtime\.txt|Makefile|\.nvmrc|\.(node|python|php|ruby)-version)$/i;

export const isManifestFile = (path: string): boolean => MANIFEST.test(basename(path));

export async function readManifests(
  files: readonly string[],
  read: (path: string) => Promise<string | undefined>,
): Promise<Manifests> {
  const out: Manifests = { dependencies: [], versions: [], scripts: [], managers: [], sdks: [] };
  const manager = (name: string): void => {
    if (!out.managers.includes(name)) out.managers.push(name);
  };
  const version = (language: string, value: string | null | undefined, evidence: string): void => {
    const clean = value?.trim();
    if (clean && clean.length <= 60 && /\d/.test(clean)) out.versions.push({ language, value: clean, evidence });
  };
  for (const path of files) {
    const name = basename(path);
    const lock = LOCKS[name];
    if (lock) manager(lock);
    if (!isManifestFile(path)) continue;
    const content = await read(path);
    if (content === undefined) continue;
    const dep = (registry: Registry, id: string, wanted: string | null | undefined, dev = false): void => {
      if (id && id.length < 200)
        out.dependencies.push({ registry, name: id, version: wanted?.trim() || null, dev, file: path });
    };
    try {
      if (name === 'package.json' || name === 'bower.json') {
        const data = object(JSON.parse(content));
        for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])
          for (const [id, wanted] of Object.entries(object(data[section])))
            dep('npm', id, text(wanted), section === 'devDependencies');
        version('node', text(object(data['engines'])['node']), `${path}:engines.node`);
        if (name === 'package.json')
          for (const [id, command] of Object.entries(object(data['scripts'])))
            if (typeof command === 'string') out.scripts.push({ tool: 'npm', name: id, command, file: path });
      } else if (name === 'composer.json') {
        const data = object(JSON.parse(content));
        for (const section of ['require', 'require-dev'])
          for (const [id, wanted] of Object.entries(object(data[section]))) {
            if (id === 'php') version('php', text(wanted), `${path}:${section}.php`);
            else dep('composer', id, text(wanted), section === 'require-dev');
          }
        for (const [id, command] of Object.entries(object(data['scripts'])))
          if (!/^(pre|post)-/.test(id))
            out.scripts.push({ tool: 'composer', name: id, command: [command].flat().join(' && '), file: path });
      } else if (name === 'pubspec.yaml') {
        const data = object(parse(content, { maxAliasCount: 0 }));
        for (const section of ['dependencies', 'dev_dependencies'])
          for (const [id, wanted] of Object.entries(object(data[section])))
            dep('pub', id, text(wanted), section === 'dev_dependencies');
        version('dart', text(object(data['environment'])['sdk']), `${path}:environment.sdk`);
      } else if (/^requirements/i.test(name)) {
        manager('pip');
        for (const line of content.split('\n')) {
          const match = /^\s*([A-Za-z][\w.-]*)(?:\[[^\]]*\])?\s*((?:[=<>~!]=?=?)[^;#\s]+)?/.exec(line);
          if (match) dep('pip', (match[1] ?? '').toLowerCase(), match[2]);
        }
      } else if (name === 'pyproject.toml' || name === 'Pipfile') {
        if (name === 'pyproject.toml' && /^\[tool\.poetry/m.test(content)) manager('poetry');
        for (const match of content.matchAll(
          /^[ \t]*["']([A-Za-z][\w.-]*)(?:\[[^\]]*\])?\s*([=<>~!][^"';]*)?[^"']*["']\s*,?/gm,
        ))
          dep('pip', (match[1] ?? '').toLowerCase(), match[2]);
        for (const list of content.matchAll(/=\s*\[([^\]]*)\]/g))
          for (const match of (list[1] ?? '').matchAll(
            /["']([A-Za-z][\w.-]*)(?:\[[^\]]*\])?\s*([=<>~!][^"';]*)?[^"']*["']/g,
          ))
            dep('pip', (match[1] ?? '').toLowerCase(), match[2]);
        const tables = content
          .split(/^\[/m)
          .filter((t) => /^(tool\.poetry[\w.-]*dependencies|packages|dev-packages)\]/.test(t));
        for (const table of tables)
          for (const match of table.matchAll(/^([A-Za-z][\w.-]*)\s*=\s*["'{]([^"'\n]*)/gm)) {
            if (match[1] === 'python') version('python', match[2], `${path}:python`);
            else dep('pip', (match[1] ?? '').toLowerCase(), match[2]);
          }
        version(
          'python',
          /^(?:requires-python|python_version)\s*=\s*["']([^"']+)/m.exec(content)?.[1],
          `${path}:requires-python`,
        );
      } else if (name === 'pom.xml') {
        for (const match of content.matchAll(
          /<(?:dependency|parent|plugin)>([\s\S]*?)<\/(?:dependency|parent|plugin)>/g,
        )) {
          const body = match[1] ?? '';
          const group = /<groupId>([^<]+)/.exec(body)?.[1] ?? '';
          const artifact = /<artifactId>([^<]+)/.exec(body)?.[1] ?? '';
          dep('maven', `${group}:${artifact}`, /<version>([^<]+)/.exec(body)?.[1], /<scope>test/.test(body));
        }
        version(
          'java',
          /<(?:java\.version|maven\.compiler\.(?:release|source))>([^<]+)/.exec(content)?.[1],
          `${path}:java.version`,
        );
      } else if (/^build\.gradle/.test(name)) {
        for (const match of content.matchAll(
          /\b(\w*[iI]mplementation|api|compileOnly|runtimeOnly|classpath)\s*\(?\s*["']([\w.-]+:[\w.-]+)(?::([\w.-]+))?/g,
        ))
          dep('maven', match[2] ?? '', match[3], /^test/.test(match[1] ?? ''));
        for (const match of content.matchAll(/\bid\s*\(?\s*["']([\w.-]+)["']\)?(?:\s+version\s+["']([\w.-]+))?/g))
          dep('maven', `${match[1]}:plugin`, match[2], true);
      } else if (/\.(cs|vb|fs)proj$/i.test(name) || name === 'packages.config') {
        manager('nuget');
        for (const match of content.matchAll(
          /<(?:PackageReference|package)\s+(?:Include|id)="([^"]+)"(?:\s+version="([^"]+)")?/gi,
        ))
          dep('nuget', match[1] ?? '', match[2]);
        if (/Sdk="Microsoft\.NET\.Sdk\.Web"/.test(content)) out.sdks.push({ id: 'aspnet', file: path });
        version('csharp', /<TargetFramework(?:s|Version)?>([^<]+)/.exec(content)?.[1], `${path}:TargetFramework`);
      } else if (name === 'Gemfile') {
        for (const match of content.matchAll(/^[ \t]*gem\s+['"]([\w-]+)['"](?:\s*,\s*['"]([^'"]+))?/gm))
          dep('gem', match[1] ?? '', match[2]);
        version('ruby', /^[ \t]*ruby\s+['"]([^'"]+)/m.exec(content)?.[1], `${path}:ruby`);
      } else if (name === 'go.mod') {
        for (const match of content.matchAll(/^[ \t]*(?:require\s+)?([\w.-]+\.[\w.-]+\/[\w./-]+)\s+(v[\w.+-]+)/gm))
          dep('go', match[1] ?? '', match[2]);
        version('go', /^go\s+([\d.]+)/m.exec(content)?.[1], `${path}:go`);
      } else if (name === 'Cargo.toml') {
        for (const table of content.split(/^\[/m).filter((t) => /^(workspace\.)?(dev-|build-)?dependencies\]/.test(t)))
          for (const match of table.matchAll(/^([\w-]+)\s*=\s*(?:"([^"]+)|\{[^\n]*?version\s*=\s*"([^"]+))?/gm))
            dep('cargo', match[1] ?? '', match[2] ?? match[3], table.startsWith('dev-'));
        version('rust', /^rust-version\s*=\s*"([^"]+)/m.exec(content)?.[1], `${path}:rust-version`);
      } else if (/^Dockerfile/i.test(name)) {
        for (const match of content.matchAll(/^FROM\s+(?:--\S+\s+)?(?:[\w.-]+\/)*(\w+):([\w.-]+)/gim)) {
          const language = IMAGES[(match[1] ?? '').toLowerCase()];
          if (language) version(language, /^[\d.]+/.exec(match[2] ?? '')?.[0], `${path}:FROM ${match[1]}`);
        }
      } else if (name === 'runtime.txt') {
        const match = /^(python|php|node)-([\d.]+)/.exec(content.trim());
        if (match) version(match[1] ?? '', match[2], path);
      } else if (name === 'Makefile') {
        for (const match of content.matchAll(/^([A-Za-z][\w-]*)\s*:(?!=)/gm))
          out.scripts.push({ tool: 'make', name: match[1] ?? '', command: '', file: path });
      } else {
        const language = VERSION_FILES[name];
        if (language) version(language, content.trim().split('\n')[0]?.replace(/^v/, ''), path);
      }
    } catch {
      // An invalid manifest gives no information; the rest of the project is still read.
    }
  }
  out.managers.sort();
  return out;
}

/** `true` when the file belongs to the root of the project. */
export const atRoot = (file: string): boolean => dirname(file) === '.';
