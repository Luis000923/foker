import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { type Launcher, runtimeDir } from '@foker/integrations';
import { parse } from 'yaml';
import { OWN_VERSION, pmAvailable, spec } from './provision.js';

/**
 * Foker outside the project (ADR-066): one copy per version in a folder of the person, shared by their projects.
 * A PHP, Python or static project keeps its files as they were, without `package.json` or `node_modules`.
 */

/** Files that a folder can have before it holds a project. */
const NOT_A_PROJECT =
  /^(\..*|readme.*|licen[cs]e.*|agents\.md|claude\.md|foker|foker\.config\.yaml|requirements\.md)$/i;

/** What the project already uses wins; then its files decide. An empty folder is a new npm project, as before. */
export function chooseLauncher(root: string, explicit?: string): { launcher: Launcher; reason: string } {
  if (explicit !== undefined) {
    if (explicit !== 'project' && explicit !== 'external')
      throw new Error(`unsupported launcher: ${explicit} (project, external)`);
    return { launcher: explicit, reason: 'flag' };
  }
  const config = join(root, 'foker.config.yaml');
  if (existsSync(config)) {
    let launcher: unknown;
    try {
      launcher = (parse(readFileSync(config, 'utf8')) as { integrations?: { launcher?: unknown } } | null)?.integrations
        ?.launcher;
    } catch {
      // Reported by the setup, which validates the whole file.
    }
    return { launcher: launcher === 'external' ? 'external' : 'project', reason: 'foker.config.yaml' };
  }
  if (existsSync(join(root, 'package.json'))) return { launcher: 'project', reason: 'package.json' };
  return readdirSync(root).some((name) => !NOT_A_PROJECT.test(name))
    ? { launcher: 'external', reason: 'no package.json' }
    : { launcher: 'project', reason: 'new project' };
}

const entry = (dir: string, name: 'install' | 'cli') => join(dir, 'node_modules', '@foker', name, 'dist', 'bin.js');
const complete = (dir: string) => existsSync(entry(dir, 'cli')) && existsSync(entry(dir, 'install'));

/** Installer of the shared copy of this version, if it is installed. */
export function runtimeInstaller(env: NodeJS.ProcessEnv): string | undefined {
  const dir = join(runtimeDir(env), OWN_VERSION);
  return complete(dir) ? entry(dir, 'install') : undefined;
}

/**
 * Installs this version in the folder of the person. It is built aside and moved into place, so an interrupted run
 * never leaves half a copy, and another project that is using it is not disturbed. No lifecycle script runs.
 */
export async function provisionRuntime(env: NodeJS.ProcessEnv, log: (line: string) => void): Promise<string> {
  const target = join(runtimeDir(env), OWN_VERSION);
  const source = env['FOKER_INSTALL_SOURCE'];
  // A local bundle can change without changing its version: it is installed again.
  if (complete(target) && !source) return entry(target, 'install');
  if (!pmAvailable('npm')) throw new Error('npm is not available on PATH; it comes with Node.js');
  const building = `${target}.${process.pid}.tmp`;
  await rm(building, { recursive: true, force: true });
  await mkdir(building, { recursive: true, mode: 0o700 });
  try {
    const manifest: Record<string, unknown> = { name: 'foker-runtime', private: true };
    if (source) {
      const bundle = JSON.parse(readFileSync(join(resolve(source), 'install-local.json'), 'utf8')) as {
        overrides: Record<string, string>;
      };
      const { '@foker/cli': _cli, '@foker/install': _install, ...overrides } = bundle.overrides;
      manifest['overrides'] = overrides;
    }
    await writeFile(join(building, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    const args = ['install', '--save-exact', '--ignore-scripts', '--no-fund', '--no-audit'];
    args.push(spec('@foker/install', env), spec('@foker/cli', env));
    log(`npm ${args.join(' ')}   (in ${building})`);
    const windows = process.platform === 'win32';
    const result = spawnSync(windows ? 'npm.cmd' : 'npm', windows ? args.map(quoted) : args, {
      cwd: building,
      // npm writes its summary on stdout, which belongs to the report of the installer.
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...env, FOKER_INSTALL_CHILD: '1' },
      shell: windows,
    });
    if (result.status !== 0 || !complete(building))
      throw new Error(`npm failed (exit ${result.status ?? result.signal}); nothing was changed in the project`);
    if (source && existsSync(target)) {
      const old = `${target}.${process.pid}.old`;
      await rename(target, old);
      await rm(old, { recursive: true, force: true });
    }
    await rename(building, target).catch((error: unknown) => {
      // Another run finished first with the same version.
      if (!complete(target)) throw error;
    });
  } finally {
    await rm(building, { recursive: true, force: true });
  }
  return entry(target, 'install');
}

const quoted = (arg: string) => (/\s/.test(arg) ? `"${arg}"` : arg);
