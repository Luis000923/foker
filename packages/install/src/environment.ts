import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve, sep } from 'node:path';

export const PACKAGE_NAME = '@foker/install';

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** True when the manifest declares @foker/install itself (not through another dependency). */
export function declaresInstaller(manifest: Record<string, unknown> | undefined): boolean {
  if (!manifest) return false;
  return ['devDependencies', 'dependencies', 'optionalDependencies'].some((field) => {
    const deps = manifest[field];
    return typeof deps === 'object' && deps !== null && PACKAGE_NAME in deps;
  });
}

/** Directories that can never be a project root: the filesystem root and the home directory itself. */
export function isUnsafeRoot(path: string): boolean {
  const abs = resolve(path);
  return abs === parse(abs).root || abs === resolve(homedir());
}

function walkUp(start: string, test: (dir: string) => boolean): string | undefined {
  let dir = resolve(start);
  while (true) {
    if (!dir.split(sep).includes('node_modules') && test(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Project root for the installer, never guessed beyond verifiable files: an existing foker.config.yaml wins
 * (the project is already Foker's), then the nearest package.json that declares @foker/install, then the
 * current directory if it holds a package.json. A dependency of another package never qualifies, because
 * it does not declare @foker/install in its consumer's manifest.
 */
export function resolveProjectRoot(
  cwd: string,
  options: { allowNew?: boolean; configuredFirst?: boolean } = {},
): { root: string; reason: string } {
  const configured = walkUp(cwd, (dir) => existsSync(join(dir, 'foker.config.yaml')));
  const declaring = walkUp(cwd, (dir) => declaresInstaller(readJson(join(dir, 'package.json'))));
  // The nearest of both: a nested workspace that declares the installer is its own project.
  const candidates = [configured, declaring].filter((d): d is string => Boolean(d));
  // A session hook belongs to a configured project: started below it, a package that declares the installer must not
  // become a second project (the MCP server and `foker` pick the configured one too).
  const nearest =
    options.configuredFirst && configured ? configured : candidates.sort((a, b) => b.length - a.length)[0];
  const root = nearest ?? (existsSync(join(cwd, 'package.json')) ? resolve(cwd) : undefined);
  if (!root) {
    // A directory without package.json becomes a new project only when the caller allows it (npx @foker/install).
    if (options.allowNew && !isUnsafeRoot(cwd)) return { root: resolve(cwd), reason: 'new project' };
    throw new Error('no project found: run inside a directory with package.json (or pass --cwd)');
  }
  if (isUnsafeRoot(root)) throw new Error(`refusing to configure ${root}: not a project directory`);
  const reason =
    root === configured ? 'foker.config.yaml' : root === declaring ? 'package.json declares @foker/install' : 'cwd';
  return { root, reason };
}
