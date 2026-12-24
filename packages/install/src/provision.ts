import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { STATE_DIR } from './state.js';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

const LOCKFILES: Record<string, PackageManager> = {
  'package-lock.json': 'npm',
  'npm-shrinkwrap.json': 'npm',
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
};

const MIN_NODE: [number, number] = [22, 14];

export function nodeSupported(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Package manager of the project, never mixed: the lockfile wins, then the `packageManager` field, then the
 * runner that started this process (npx, pnpm dlx, yarn dlx, bunx set npm_config_user_agent), then npm.
 * Several different lockfiles are ambiguous and stop the install unless `explicit` resolves them.
 */
export function detectPackageManager(
  root: string,
  env: NodeJS.ProcessEnv,
  explicit?: string,
): { pm: PackageManager; source: string } {
  if (explicit) {
    if (!['npm', 'pnpm', 'yarn', 'bun'].includes(explicit)) throw new Error(`unsupported package manager: ${explicit}`);
    return { pm: explicit as PackageManager, source: 'flag' };
  }
  // A workspace member uses the lockfile of its workspace root: look upward to the nearest directory with one,
  // stopping at a Git root.
  let dir = resolve(root);
  let found: PackageManager[] = [];
  while (true) {
    const here = dir;
    found = [
      ...new Set(
        Object.entries(LOCKFILES)
          .filter(([f]) => existsSync(join(here, f)))
          .map(([, pm]) => pm),
      ),
    ];
    const parent = dirname(dir);
    if (found.length || parent === dir || existsSync(join(dir, '.git'))) break;
    dir = parent;
  }
  if (found.length > 1)
    throw new Error(
      `several lockfiles (${found.join(', ')}): pass --pm <manager> so Foker does not mix package managers`,
    );
  if (found[0]) return { pm: found[0], source: 'lockfile' };
  const field = readJson(join(root, 'package.json'))?.['packageManager'];
  if (typeof field === 'string') {
    const name = field.split('@')[0] as PackageManager;
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) return { pm: name, source: 'packageManager' };
  }
  const agent = (env['npm_config_user_agent'] ?? '').split('/')[0] as PackageManager;
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(agent)) return { pm: agent, source: 'runner' };
  return { pm: 'npm', source: 'default' };
}

/** Version of this @foker/install build: the CLI is pinned to it so both always match. */
export const OWN_VERSION = (createRequire(import.meta.url)('../package.json') as { version: string }).version;

/** Where this code runs from: the project's own node_modules, or a temporary npx/dlx cache. */
export function runsFromProject(root: string): boolean {
  const project = localBin(root);
  if (!project) return false;
  try {
    return realpathSync(dirname(project)) === realpathSync(dirname(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
}

/**
 * Every install runs with lifecycle scripts disabled (Yarn Berry: --mode=skip-build): adding Foker must not run
 * the project's or any dependency's scripts before the workspace is trusted (ADR-050). Foker needs none: its
 * native addon ships prebuilt as an optional dependency.
 */
export interface Plan {
  pm: PackageManager;
  pmSource: string;
  /** Direct devDependencies that are missing or older and will be added (exact version). */
  add: string[];
  /** Declared already: kept at the version the project chose. */
  kept: string[];
  /** Declared at an older registry version than this build: also in `add`. */
  updated: string[];
  /**
   * Missing packages the project already overrides, with the literal override spec. They are written to
   * devDependencies as they are instead of being passed to the package manager (see `overriddenSpec`).
   */
  pinned: Record<string, string>;
  args: string[];
  createdPackageJson: boolean;
}

/**
 * Specs to install. FOKER_INSTALL_SOURCE (a directory with locally packed tarballs) replaces the registry for
 * offline and pre-release testing; the registry spec is pinned to this build's version.
 */
export function spec(name: string, env: NodeJS.ProcessEnv): string {
  const dir = env['FOKER_INSTALL_SOURCE'];
  if (dir) return `${name}@file:${resolve(dir, `${name.replace('@', '').replace('/', '-')}-${OWN_VERSION}.tgz`)}`;
  return `${name}@${OWN_VERSION}`;
}

/** Negative if `a` precedes `b`. Covers what Foker publishes: x.y.z with an optional prerelease. */
export function compareVersions(a: string, b: string): number {
  const split = (version: string) => {
    const [core = '', ...rest] = (version.split('+')[0] ?? '').split('-');
    return { core: core.split('.').map(Number), pre: rest.join('-').split('.').filter(Boolean) };
  };
  const [x, y] = [split(a), split(b)];
  for (let i = 0; i < 3; i++) {
    const difference = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (difference) return difference;
  }
  // A release follows its prereleases.
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === q) continue;
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const [m, n] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (m && n) return Number(p) - Number(q);
    if (m !== n) return m ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** Version of the package that the project resolves, here or in a parent directory. */
function installedVersion(root: string, name: string): string | undefined {
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    const version = readJson(join(dir, 'node_modules', name, 'package.json'))?.['version'];
    if (typeof version === 'string') return version;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * The CLI of the project, when it is older than this installer. It must stop there: the configuration written by
 * this version can have keys that the older CLI rejects, and every later command would fail.
 */
export function outdatedCli(root: string): string | undefined {
  // Plug'n'Play has no node_modules: an exact version says as much.
  const text = declaredSpec(readJson(join(root, 'package.json')) ?? {}, '@foker/cli') ?? '';
  const version = installedVersion(root, '@foker/cli') ?? (/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(text) ? text : undefined);
  return version !== undefined && compareVersions(version, OWN_VERSION) < 0 ? version : undefined;
}

/** Does package.json already ask for this version or a later one? The installed copy may be behind until an install. */
export function declaresCurrentCli(root: string): boolean {
  const text = declaredSpec(readJson(join(root, 'package.json')) ?? {}, '@foker/cli') ?? '';
  const floor = /^[~^]?(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(text)?.[1];
  return floor !== undefined && compareVersions(floor, OWN_VERSION) >= 0;
}

type Manifest = Record<string, unknown>;
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const DEPENDENCY_FIELDS = ['devDependencies', 'dependencies', 'optionalDependencies', 'peerDependencies'];
function declaredSpec(manifest: Manifest, name: string): string | undefined {
  for (const field of DEPENDENCY_FIELDS) {
    const value = record(manifest[field])[name];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/** Overrides that apply to direct dependencies of `root`, from the file the package manager reads them from. */
function projectOverrides(root: string, pm: PackageManager, manifest: Manifest): Record<string, unknown> {
  if (pm === 'npm') return record(manifest['overrides']);
  if (pm !== 'pnpm') return {};
  // pnpm: the nearest pnpm-workspace.yaml (a member uses the one of its workspace root), or the older
  // package.json field.
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    const file = join(dir, 'pnpm-workspace.yaml');
    if (existsSync(file)) {
      let workspace: Manifest = {};
      try {
        workspace = record(parse(readFileSync(file, 'utf8')));
      } catch {
        // Invalid YAML: pnpm reports it better than this function could.
      }
      return { ...record(record(manifest['pnpm'])['overrides']), ...record(workspace['overrides']) };
    }
    if (dirname(dir) === dir || existsSync(join(dir, '.git'))) break;
  }
  return record(record(manifest['pnpm'])['overrides']);
}

/**
 * Literal spec that the project's overrides impose on `name`, if any. npm refuses a direct dependency whose text
 * differs from its override (EOVERRIDE), also when both resolve to the same version, and `--save-exact` rewrites
 * ranges and file paths; pnpm asks the registry for the requested version before it applies the override. Both
 * accept a direct dependency declared with the text of the override. Yarn and Bun apply theirs by themselves.
 */
export function overriddenSpec(overrides: Record<string, unknown>, manifest: Manifest, name: string) {
  for (const [key, value] of Object.entries(overrides)) {
    // A key can be limited to a version. Only the forms that cover the requested version for sure are used: a
    // rule for another version does not apply to this dependency.
    if (![name, `${name}@*`, `${name}@${OWN_VERSION}`].includes(key)) continue;
    const spec = typeof value === 'string' ? value : record(value)['.'];
    // No spec of its own (only nested rules), or pnpm's "remove this dependency": nothing to match.
    if (typeof spec !== 'string' || spec === '' || spec === '-') continue;
    if (!spec.startsWith('$')) return spec;
    // "$other" follows the spec of another direct dependency; "$name" follows this one, so any spec is valid.
    const target = spec.slice(1);
    return target === name ? undefined : declaredSpec(manifest, target);
  }
  return undefined;
}

function workspaceRoot(root: string, pm: PackageManager): boolean {
  if (pm === 'pnpm') return existsSync(join(root, 'pnpm-workspace.yaml'));
  return Array.isArray(readJson(join(root, 'package.json'))?.['workspaces']);
}

export function planProvision(root: string, env: NodeJS.ProcessEnv, explicitPm?: string): Plan {
  const createdPackageJson = !existsSync(join(root, 'package.json'));
  const { pm, source } = detectPackageManager(root, env, explicitPm);
  const manifest = readJson(join(root, 'package.json')) ?? {};
  const declared = (name: string) => DEPENDENCY_FIELDS.some((f) => name in record(manifest[f]));
  const wanted = ['@foker/install', '@foker/cli'];
  const pinned: Record<string, string> = {};
  // Asking for this installer is asking for its version. Only a plain registry version is replaced: a tag, a wide
  // range, a path, another dependency field or an override is a choice of the project.
  const own = env['FOKER_INSTALL_SOURCE'] ? {} : projectOverrides(root, pm, manifest);
  const updated = wanted.filter((name) => {
    // Declared elsewhere as well: adding it to devDependencies would move it.
    const elsewhere = DEPENDENCY_FIELDS.slice(1).some((field) => name in record(manifest[field]));
    if (elsewhere || overriddenSpec(own, manifest, name)) return false;
    // A range can already be at a later version.
    const present = installedVersion(root, name);
    if (present !== undefined && compareVersions(present, OWN_VERSION) >= 0) return false;
    const text = record(manifest['devDependencies'])[name];
    const version = typeof text === 'string' ? /^[~^]?(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(text)?.[1] : undefined;
    return version !== undefined && compareVersions(version, OWN_VERSION) < 0;
  });
  const add = wanted.filter((n) => !declared(n) || updated.includes(n));
  const kept = wanted.filter((n) => !add.includes(n));
  // With a local bundle its tarballs decide; `provision` writes matching overrides.
  if (!env['FOKER_INSTALL_SOURCE']) {
    const overrides = projectOverrides(root, pm, manifest);
    for (const name of add) {
      const value = overriddenSpec(overrides, manifest, name);
      if (value) pinned[name] = value;
    }
  }
  const specs = add.filter((n) => !(n in pinned)).map((n) => spec(n, env));
  const ws = workspaceRoot(root, pm);
  const args =
    pm === 'npm'
      ? ['install', '--save-dev', '--save-exact', '--ignore-scripts', '--no-fund', '--no-audit', ...specs]
      : pm === 'pnpm' && !specs.length
        ? // Everything is in package.json already; in CI pnpm would refuse to update the lockfile.
          ['install', '--ignore-scripts', '--no-frozen-lockfile']
        : pm === 'pnpm'
          ? ['add', '--save-dev', '--save-exact', '--ignore-scripts', ...(ws ? ['--workspace-root'] : []), ...specs]
          : pm === 'yarn'
            ? ['add', '--dev', '--exact', '--mode=skip-build', ...specs]
            : ['add', '--dev', '--exact', '--ignore-scripts', ...specs];
  return { pm, pmSource: source, add, kept, updated, pinned, args, createdPackageJson };
}

/** Edits package.json in place, keeping its indentation and final newline. */
async function editManifest(root: string, edit: (manifest: Manifest) => void): Promise<void> {
  const file = join(root, 'package.json');
  const text = readFileSync(file, 'utf8');
  const manifest = JSON.parse(text.replace(/^\uFEFF/, '')) as Manifest;
  edit(manifest);
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? '  ';
  await writeFile(file, `${JSON.stringify(manifest, null, indent)}${text.endsWith('\n') ? '\n' : ''}`);
}

/** Executable for a package manager; on Windows the shims are .cmd files. */
function bin(pm: PackageManager): string {
  return process.platform === 'win32' && pm !== 'bun' ? `${pm}.cmd` : pm;
}

export function pmAvailable(pm: PackageManager): boolean {
  try {
    execFileSync(bin(pm), ['--version'], { stdio: 'ignore', shell: process.platform === 'win32' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Adds the missing direct devDependencies with the project's own package manager. Before running it, the
 * manifest and lockfile are copied to `.foker/install/backup/<timestamp>/`; if the package manager fails,
 * both are restored byte for byte. node_modules is the package manager's own state and is not rolled back:
 * rerunning the command (or the package manager's install) repairs it.
 */
export async function provision(
  root: string,
  plan: Plan,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<{ backup?: string }> {
  if (plan.add.length && env['FOKER_INSTALL_SOURCE'] && plan.pm !== 'npm')
    throw new Error(
      'FOKER_INSTALL_SOURCE (local bundle) is supported with npm only; use a registry for pnpm, Yarn and Bun',
    );
  // Check before writing anything: an unavailable package manager leaves the project untouched.
  if (plan.add.length && !pmAvailable(plan.pm))
    throw new Error(`${plan.pm} is not available on PATH; install it or pass --pm`);
  if (plan.createdPackageJson) {
    const name = packageName(basename(root));
    await writeFile(join(root, 'package.json'), `${JSON.stringify({ name, private: true }, null, 2)}\n`);
  }
  if (!plan.add.length) return {};
  // Evidence and rollback point for the files the package manager edits. Files that did not exist are recorded as
  // absent so a failure restores their absence too.
  const backup = join(root, STATE_DIR, 'backup', new Date().toISOString().replace(/[:.]/g, '-'));
  await mkdir(backup, { recursive: true });
  const tracked = ['package.json', ...Object.keys(LOCKFILES)];
  const existed = new Set<string>();
  for (const file of tracked) {
    if (file === 'package.json' && plan.createdPackageJson) continue;
    if (existsSync(join(root, file))) {
      await copyFile(join(root, file), join(backup, file));
      existed.add(file);
    }
  }
  await writeFile(
    join(backup, 'manifest.json'),
    JSON.stringify({ existed: [...existed], created_package_json: plan.createdPackageJson, args: plan.args }, null, 2),
  );
  const source = env['FOKER_INSTALL_SOURCE'];
  if (source) {
    // Local bundle (pnpm pack:local output): pin every @foker/* package to its tarball, as install-local.json does.
    const bundle = JSON.parse(readFileSync(join(resolve(source), 'install-local.json'), 'utf8')) as {
      overrides: Record<string, string>;
    };
    await editManifest(root, (manifest) => {
      const own = record(manifest['overrides']);
      const overrides = { ...own, ...bundle.overrides };
      for (const name of [...plan.add, ...plan.kept]) {
        // A direct dependency must not differ from its override (EOVERRIDE): the added ones are requested by
        // tarball path and the kept ones stay as the project declared them.
        if (plan.kept.includes(name) && name in own) overrides[name] = own[name] as string;
        else delete overrides[name];
      }
      manifest['overrides'] = overrides;
    });
  }
  if (Object.keys(plan.pinned).length)
    await editManifest(root, (manifest) => {
      const merged = { ...record(manifest['devDependencies']), ...plan.pinned };
      manifest['devDependencies'] = Object.fromEntries(Object.entries(merged).sort(([a], [b]) => (a < b ? -1 : 1)));
    });
  log(`${plan.pm} ${plan.args.join(' ')}`);
  // Windows runs the .cmd shims through a shell: quote arguments that contain spaces (paths of local bundles).
  const args = process.platform === 'win32' ? plan.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : plan.args;
  const result = spawnSync(bin(plan.pm), args, {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
    // FOKER_INSTALL_CHILD guards against recursion if anything re-enters the installer.
    env: { ...env, FOKER_INSTALL_CHILD: '1' },
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    for (const file of tracked) {
      if (existed.has(file)) await copyFile(join(backup, file), join(root, file));
      else await rm(join(root, file), { force: true });
    }
    throw new Error(
      `${plan.pm} failed (exit ${result.status ?? result.signal}); package.json and the lockfile were restored (evidence kept in ${backup}). node_modules is the package manager's state and was not rolled back: rerun "npx @foker/install" when the cause is fixed`,
    );
  }
  await rm(backup, { recursive: true, force: true });
  return {};
}

/** Entry file of the project's own @foker/install, after provisioning. */
/** npm-valid name from a directory name. Linear: trims with index scans, not a backtracking regex. */
export function packageName(dir: string): string {
  const slug = dir
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._~-]+/g, '-');
  let start = 0;
  let end = slug.length;
  while (start < end && '-._'.includes(slug.charAt(start))) start++;
  while (end > start && slug.charAt(end - 1) === '-') end--;
  return slug.slice(start, end) || 'app';
}

/**
 * The installer that the project itself has in node_modules, here or in a parent directory. Node's own resolution
 * also looks in NODE_PATH, which the launchers of `pnpm dlx` point at their temporary cache: the copy that is running
 * would pass for the project's and nothing would be installed. Plug'n'Play has no directories to look at.
 */
export function localBin(root: string): string | undefined {
  if (process.versions['pnp']) {
    try {
      const entry = createRequire(join(root, 'package.json')).resolve('@foker/install');
      const file = join(dirname(entry), 'bin.js');
      return existsSync(file) ? file : undefined;
    } catch {
      return undefined;
    }
  }
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    const file = join(dir, 'node_modules', '@foker', 'install', 'dist', 'bin.js');
    if (existsSync(file)) return file;
    if (dirname(dir) === dir) return undefined;
  }
}
