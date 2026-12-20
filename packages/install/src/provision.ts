import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  /** Direct devDependencies that are missing and will be added (exact version). */
  add: string[];
  /** Declared already: kept at the version the project chose. */
  kept: string[];
  args: string[];
  createdPackageJson: boolean;
}

/**
 * Specs to install. FOKER_INSTALL_SOURCE (a directory with locally packed tarballs) replaces the registry for
 * offline and pre-release testing; the registry spec is pinned to this build's version.
 */
function spec(name: string, env: NodeJS.ProcessEnv): string {
  const dir = env['FOKER_INSTALL_SOURCE'];
  if (dir) return `${name}@file:${resolve(dir, `${name.replace('@', '').replace('/', '-')}-${OWN_VERSION}.tgz`)}`;
  return `${name}@${OWN_VERSION}`;
}

function workspaceRoot(root: string, pm: PackageManager): boolean {
  if (pm === 'pnpm') return existsSync(join(root, 'pnpm-workspace.yaml'));
  return Array.isArray(readJson(join(root, 'package.json'))?.['workspaces']);
}

export function planProvision(root: string, env: NodeJS.ProcessEnv, explicitPm?: string): Plan {
  const createdPackageJson = !existsSync(join(root, 'package.json'));
  const { pm, source } = detectPackageManager(root, env, explicitPm);
  const manifest = readJson(join(root, 'package.json')) ?? {};
  const declared = (name: string) =>
    ['devDependencies', 'dependencies', 'optionalDependencies', 'peerDependencies'].some((f) => {
      const deps = manifest[f];
      return typeof deps === 'object' && deps !== null && name in deps;
    });
  const wanted = ['@foker/install', '@foker/cli'];
  const add = wanted.filter((n) => !declared(n));
  const kept = wanted.filter((n) => declared(n));
  const specs = add.map((n) => spec(n, env));
  const ws = workspaceRoot(root, pm);
  const args =
    pm === 'npm'
      ? ['install', '--save-dev', '--save-exact', '--ignore-scripts', '--no-fund', '--no-audit', ...specs]
      : pm === 'pnpm'
        ? ['add', '--save-dev', '--save-exact', '--ignore-scripts', ...(ws ? ['--workspace-root'] : []), ...specs]
        : pm === 'yarn'
          ? ['add', '--dev', '--exact', '--mode=skip-build', ...specs]
          : ['add', '--dev', '--exact', '--ignore-scripts', ...specs];
  return { pm, pmSource: source, add, kept, args, createdPackageJson };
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
    const manifest = readJson(join(root, 'package.json')) ?? {};
    const overrides = { ...((manifest['overrides'] as Record<string, string>) ?? {}), ...bundle.overrides };
    for (const name of plan.add) delete overrides[name];
    manifest['overrides'] = overrides;
    await writeFile(join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  }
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

export function localBin(root: string): string | undefined {
  try {
    const entry = createRequire(join(root, 'package.json')).resolve('@foker/install');
    const file = join(dirname(entry), 'bin.js');
    return existsSync(file) ? file : undefined;
  } catch {
    return undefined;
  }
}
