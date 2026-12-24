// Installs Foker with the published `@foker/install` from the npm registry, once per package manager (#46).
//
// Usage: node scripts/smoke-registry-installer.mjs VERSION [--managers npm,pnpm,yarn,bun]
//
// VERSION is an exact version or a dist-tag. Each manager runs the documented command (`npx`, `pnpm dlx`, `yarn dlx`,
// `bunx`) twice in new projects, with a cache of its own that is empty the first time: the difference between the two
// times is mostly the download. Without --managers, those not on PATH are reported as SKIP; those named must exist.
// Nothing is published and the repository is not used. Exits with 1 if any manager fails.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateProcess } from './lib/isolation.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--managers');
const named = at === -1 ? null : (args[at + 1] ?? '').split(',').filter(Boolean);
const version = args[0];
/** @type {Record<string, string[]>} */
const COMMANDS = {
  npm: ['npx', '--yes'],
  pnpm: ['pnpm', 'dlx'],
  yarn: ['yarn', 'dlx'],
  bun: ['bunx'],
};
if (!version || !/^[\w.+-]+$/.test(version) || version.startsWith('-') || named?.some((m) => !COMMANDS[m])) {
  console.error('usage: smoke-registry-installer.mjs VERSION [--managers npm,pnpm,yarn,bun]');
  process.exit(2);
}

const shell = process.platform === 'win32';
const work = mkdtempSync(join(tmpdir(), 'foker-registry-installer-'));
let failed = false;
// Temporary HOME and configuration for everything this script starts (scripts/lib/isolation.mjs).
isolateProcess(work);

/** @param {string} manager @param {string} name */
function project(manager, name) {
  const dir = join(work, `${manager}-${name}`);
  mkdirSync(dir);
  const yarn = manager === 'yarn' ? spawnSync('yarn', ['--version'], { cwd: dir, shell, encoding: 'utf8' }) : null;
  const pin = yarn ? { packageManager: `yarn@${yarn.stdout.trim()}` } : {};
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'demo', version: '1.0.0', ...pin })}\n`);
  if (manager === 'pnpm') writeFileSync(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  if (manager === 'bun') writeFileSync(join(dir, 'bunfig.toml'), '');
  // Yarn: a lockfile marks the project root; node_modules lets the installed commands run without Plug'n'Play.
  if (manager === 'yarn') {
    writeFileSync(join(dir, 'yarn.lock'), '');
    writeFileSync(join(dir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
  }
  return dir;
}

try {
  for (const manager of named ?? Object.keys(COMMANDS)) {
    const command = /** @type {string[]} */ (COMMANDS[manager]);
    const program = /** @type {string} */ (command[0]);
    if (spawnSync(program, ['--version'], { cwd: work, shell }).status !== 0) {
      console.log(`${named ? 'FAIL' : 'SKIP'} ${manager}: ${program} is not available`);
      failed ||= named !== null;
      continue;
    }
    const cache = join(work, `cache-${manager}`);
    const env = {
      ...process.env,
      CI: '',
      XDG_CONFIG_HOME: join(work, 'config'),
      npm_config_cache: cache,
      npm_config_store_dir: join(cache, 'store'),
      pnpm_config_store_dir: join(cache, 'store'), // pnpm 11 and later do not read npm_config_*
      XDG_CACHE_HOME: join(cache, 'xdg'),
      YARN_GLOBAL_FOLDER: cache,
      BUN_INSTALL_CACHE_DIR: cache,
    };
    /** @type {number[]} */
    const seconds = [];
    for (const name of ['cold', 'warm']) {
      const dir = project(manager, name);
      const started = performance.now();
      const run = spawnSync(
        program,
        [
          ...command.slice(1),
          `@foker/install@${version}`,
          ...['--non-interactive', '--language', 'en', '--host', 'claude-code'],
        ],
        { cwd: dir, env, shell, encoding: 'utf8', timeout: 600_000 },
      );
      seconds.push((performance.now() - started) / 1000);
      const bin = join(dir, 'node_modules/@foker/cli/dist/bin.js');
      const declared = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).devDependencies ?? {};
      const cli = existsSync(bin)
        ? spawnSync(process.execPath, [bin, '--version'], { cwd: dir, encoding: 'utf8' }).stdout.trim()
        : '';
      /** @type {[string, boolean][]} */
      const checks = [
        ['installer exits with 0', run.status === 0],
        ['both packages declared', Boolean(declared['@foker/cli'] && declared['@foker/install'])],
        ['the CLI runs with the declared version', cli !== '' && cli === declared['@foker/cli']],
        ['the requested version', !/^\d/.test(version) || cli === version],
        ['project configured', existsSync(join(dir, 'foker.config.yaml')) && existsSync(join(dir, '.mcp.json'))],
      ];
      for (const [label, ok] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${manager} (${name}): ${label}`);
      if (checks.some(([, ok]) => !ok)) {
        failed = true;
        console.log(`${run.stdout ?? ''}${run.stderr ?? ''}`.slice(-3000));
        break;
      }
    }
    console.log(`time ${manager}: ${seconds.map((s, i) => `${i ? 'warm' : 'cold'} ${s.toFixed(1)} s`).join(', ')}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
process.exitCode = failed ? 1 : 0;
