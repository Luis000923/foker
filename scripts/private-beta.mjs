#!/usr/bin/env node
// Private beta on a registry of this computer. Nothing reaches npm: every publish goes to 127.0.0.1.
//
//   node scripts/private-beta.mjs build DIR [--version 0.1.6-beta.1] [--ref HEAD] [--native DIR]
//   node scripts/private-beta.mjs start DIR [--port 4873]
//   node scripts/private-beta.mjs publish DIR
//   node scripts/private-beta.mjs project DIR PATH
//   node scripts/private-beta.mjs status|stop DIR
//
// `build` exports the commit, stamps the version in the copy and packs it, so the checkout is never edited. With
// --native, the tarballs of the other platforms (artifact `tarballs-native` of release-beta.yml) are added.
// `start` runs Verdaccio on the loopback address with its storage, home and log inside DIR. Versions that are only on
// npm (0.1.5, other dependencies) are read through it. `project` makes an example project whose own .npmrc,
// .yarnrc.yml and bunfig.toml point to it: no personal or global configuration is read or written.
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertIsolated, isolatedEnv, realHomes } from './lib/isolation.mjs';
import { root } from './native-pack.mjs';

const VERDACCIO = '6.11.5';
/** Each package after the ones it depends on. */
const ORDER = [
  'schemas',
  'core-[a-z0-9-]+?',
  'core',
  'policy',
  'integrations',
  'engine',
  'mcp',
  'autofoker',
  'devcmd',
  'cli',
  'install',
];

/**
 * Replaces the version of the workspace in an exported copy. Fails if a manifest had another one.
 * @param {string} dir @param {string} version
 */
export function stamp(dir, version) {
  if (!/^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(version)) throw new Error(`not a prerelease version: ${version}`);
  const manifests = readdirSync(join(dir, 'packages')).map((name) => join(dir, 'packages', name, 'package.json'));
  const main = join(dir, 'package.json');
  const current = JSON.parse(readFileSync(main, 'utf8')).version;
  for (const file of [main, ...manifests.filter((file) => existsSync(file))]) {
    const text = readFileSync(file, 'utf8');
    if (JSON.parse(text).version !== current) throw new Error(`${file} is not at ${current}`);
    writeFileSync(file, text.replace(`"version": "${current}"`, `"version": "${version}"`));
  }
  // The addon carries the version of the crate, and @foker/core refuses one that is not its own.
  const cargo = join(dir, 'Cargo.toml');
  const text = readFileSync(cargo, 'utf8');
  if (!text.includes(`\nversion = "${current}"`)) throw new Error(`Cargo.toml is not at ${current}`);
  writeFileSync(cargo, text.replace(`\nversion = "${current}"`, `\nversion = "${version}"`));
  return current;
}

/** Tarballs in the order they must be published. @param {string[]} names @param {string} version */
export function publishOrder(names, version) {
  const tail = `-${version.replaceAll('.', '\\.')}\\.tgz$`;
  const ordered = ORDER.flatMap((name) =>
    names.filter((file) => new RegExp(`^foker-${name}${tail}`).test(file)).sort(),
  );
  const unknown = names.filter((file) => !ordered.includes(file));
  if (unknown.length) throw new Error(`unexpected tarballs: ${unknown.join(', ')}`);
  return [...new Set(ordered)];
}

/** Configuration of the registry: loopback only, its own storage, no accounts. @param {string} dir */
export const registryConfig = (dir) => `storage: ${JSON.stringify(join(dir, 'registry', 'storage'))}
auth:
  htpasswd:
    file: ${JSON.stringify(join(dir, 'registry', 'htpasswd'))}
    max_users: -1
uplinks:
  npmjs:
    url: https://registry.npmjs.org/
packages:
  '@foker/*':
    access: $all
    publish: $all
    unpublish: $all
    proxy: npmjs
  '**':
    access: $all
    publish: nobody
    proxy: npmjs
web:
  enable: false
publish:
  allow_offline: true
log: { type: file, path: ${JSON.stringify(join(dir, 'registry', 'verdaccio.log'))}, level: warn }
`;

/** @param {string} dir @returns {{ version: string, port?: number, pid?: number, started?: string }} */
const state = (dir) => JSON.parse(readFileSync(join(dir, 'beta.json'), 'utf8'));
/** @param {string} dir @param {object} value */
const save = (dir, value) => writeFileSync(join(dir, 'beta.json'), `${JSON.stringify(value, null, 2)}\n`);

/**
 * The environment of the registry and of `npm publish`: a home inside DIR, with none of the person's tokens. Refuses
 * to go on if npm would read or write anywhere else.
 * @param {string} dir
 */
export function own(dir) {
  const root = join(dir, 'registry');
  const { env, home } = isolatedEnv({ root });
  assertIsolated(env, home, { realHomes: realHomes() });
  for (const name of ['npm_config_userconfig', 'npm_config_globalconfig', 'npm_config_cache'])
    if (!env[name]?.startsWith(root)) throw new Error(`${name} is outside ${root}`);
  // A proxy must not see the requests to this computer.
  env['NO_PROXY'] = '127.0.0.1';
  env['no_proxy'] = '127.0.0.1';
  return env;
}

/**
 * What `npm publish` needs to reach only the local registry. A `.npmrc` above DIR can name another registry for
 * @foker, which wins over `--registry`, so it runs in a project of its own and names the scope as well. No proxy.
 * @param {string} dir @param {number} port
 */
export function publishing(dir, port) {
  const env = own(dir);
  for (const name of Object.keys(env)) if (/^(npm_config_)?(https?_|all_)?proxy$/i.test(name)) delete env[name];
  const cwd = join(dir, 'registry', 'publish');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'package.json'), '{ "name": "local-publish", "private": true }\n');
  // npm asks for a token before it publishes. This one is not real and is only for this address.
  writeFileSync(String(env['npm_config_userconfig']), `//127.0.0.1:${port}/:_authToken=local-only\n`, { mode: 0o600 });
  return { cwd, env, args: ['--registry', url(port), `--@foker:registry=${url(port)}`] };
}

/** @param {string} program @param {string[]} args @param {{ cwd: string, env?: NodeJS.ProcessEnv }} options */
function run(program, args, options) {
  const shell = process.platform === 'win32';
  const result = spawnSync(program, args, { stdio: ['ignore', 'inherit', 'inherit'], shell, ...options });
  if (result.status !== 0) throw new Error(`${program} ${args.slice(0, 3).join(' ')} failed`);
}

/** @param {number} port */
const url = (port) => {
  // The port comes from a file of the working directory: anything else would change the address.
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid port: ${port}`);
  return `http://127.0.0.1:${port}/`;
};
/** @param {number} port */
export const alive = async (port) => {
  // Outside the `try`: a port that is not valid is an error, not a registry that is off.
  const ping = `${url(port)}-/ping`;
  try {
    return (await fetch(ping, { redirect: 'error', signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
};

/** Is that process the registry started for this directory, still alive? A pid may be reused. @param {string} dir */
function running(dir) {
  const { pid, started } = state(dir);
  return pid !== undefined && started !== undefined && startOf(pid) === started;
}

/** When a process started, or nothing if there is none. @param {number | undefined} pid */
function startOf(pid) {
  if (pid === undefined) return undefined;
  const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
  const listed = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env });
  return listed.status === 0 ? listed.stdout.trim() || undefined : undefined;
}

/** @param {string} dir @param {{ version: string, ref: string, native?: string | undefined }} options */
function build(dir, { version, ref, native }) {
  const src = join(dir, 'src');
  const out = join(dir, 'tarballs');
  if (existsSync(src) || existsSync(out)) throw new Error(`${dir} already has a build: use a new directory`);
  mkdirSync(src, { recursive: true });
  const archive = join(dir, 'src.tar');
  run('git', ['archive', '--format=tar', '-o', archive, ref], { cwd: root });
  run('tar', ['-xf', archive, '-C', src], { cwd: dir });
  rmSync(archive);
  stamp(src, version);
  run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], { cwd: src });
  // The version of the crates changes Cargo.lock in the copy, and only their entries.
  run('cargo', ['update', '--workspace', '--offline'], { cwd: src });
  run('pnpm', ['build:native'], { cwd: src });
  run('pnpm', ['build'], { cwd: src });
  run('node', ['scripts/pack-local.mjs', '--out', out], { cwd: src });
  if (native) {
    const have = new Set(readdirSync(out));
    for (const file of readdirSync(native)) if (!have.has(file)) cpSync(join(native, file), join(out, file));
    // The core made with every platform declares all of them; the local one, only this computer's.
    const core = `foker-core-${version}.tgz`;
    if (existsSync(join(native, core))) cpSync(join(native, core), join(out, core));
  }
  run('node', ['scripts/check-packages.mjs', out], { cwd: src });
  const commit = spawnSync('git', ['rev-parse', ref], { cwd: root, encoding: 'utf8' }).stdout.trim();
  save(dir, { version, commit });
}

/** @param {string} dir @param {number} port */
async function start(dir, port) {
  if (await alive(port)) throw new Error(`port ${port} is in use`);
  const registry = join(dir, 'registry');
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(registry, 'config.yaml'), registryConfig(dir));
  const env = own(dir);
  const app = join(registry, 'app');
  if (!existsSync(join(app, 'node_modules', 'verdaccio'))) {
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{ "name": "local-registry", "private": true }\n');
    run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', `verdaccio@${VERDACCIO}`], { cwd: app, env });
  }
  const log = openSync(join(registry, 'out.log'), 'a');
  const child = spawn(
    process.execPath,
    [
      join(app, 'node_modules', 'verdaccio', 'bin', 'verdaccio'),
      '--config',
      join(registry, 'config.yaml'),
      '--listen',
      `127.0.0.1:${port}`,
    ],
    { cwd: registry, env, detached: true, stdio: ['ignore', log, log] },
  );
  child.unref();
  closeSync(log);
  save(dir, { ...state(dir), port, pid: child.pid, started: startOf(child.pid) });
  for (let i = 0; i < 60; i++) {
    if (await alive(port)) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`the registry did not start: see ${join(registry, 'out.log')}`);
}

/** @param {string} dir */
async function publish(dir) {
  const { version, port } = state(dir);
  if (port === undefined || !(await alive(port))) throw new Error('start the registry first');
  const { cwd, env, args } = publishing(dir, port);
  const out = join(dir, 'tarballs');
  for (const file of publishOrder(
    readdirSync(out).filter((name) => name.endsWith('.tgz')),
    version,
  ))
    run('npm', ['publish', join(out, file), '--tag', 'beta', '--provenance=false', ...args], {
      cwd,
      env,
    });
}

/** Files that make one project use the registry. @param {number} port @returns {Record<string, string>} */
export const projectFiles = (port) => ({
  'package.json': `${JSON.stringify({ name: 'foker-beta-project', version: '1.0.0', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
  '.npmrc': `registry=${url(port)}\ncache=.beta-cache\nstore-dir=.beta-store\n`,
  'bunfig.toml': `[install]\nregistry = "${url(port)}"\n\n[install.cache]\ndir = ".beta-cache/bun"\n`,
  // Plain HTTP is allowed for this address only. Yarn holds back versions published a short time ago; these are ours.
  '.yarnrc.yml': `npmRegistryServer: "${url(port)}"\nunsafeHttpWhitelist:\n  - "127.0.0.1"\nnodeLinker: node-modules\nnpmPreapprovedPackages:\n  - "@foker/*"\nglobalFolder: .beta-cache/yarn\n`,
  '.gitignore': 'node_modules/\n.beta-cache/\n.beta-store/\n.yarn/\n',
  'src/price.js':
    '/** Total with tax, in cents. */\nexport function total(cents, rate) {\n  return Math.round(cents * (1 + rate));\n}\n',
  'test/price.test.js':
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { total } from '../src/price.js';\n\ntest('adds the tax', () => assert.equal(total(1000, 0.13), 1130));\n",
});

/** @param {string} dir @param {string} path */
function project(dir, path) {
  const { port } = state(dir);
  if (port === undefined) throw new Error('start the registry first');
  if (existsSync(path) && readdirSync(path).length) throw new Error(`${path} is not empty`);
  for (const [file, text] of Object.entries(projectFiles(port))) {
    mkdirSync(join(path, file, '..'), { recursive: true });
    writeFileSync(join(path, file), text);
  }
  run('git', ['init', '-q'], { cwd: path });
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      version: { type: 'string', default: '0.1.6-beta.1' },
      ref: { type: 'string', default: 'HEAD' },
      native: { type: 'string' },
      port: { type: 'string', default: '4873' },
    },
  });
  const [command, where, path] = positionals;
  if (process.platform === 'win32') throw new Error('Linux and macOS only');
  if (!command || !where) throw new Error('usage: private-beta.mjs build|start|publish|project|status|stop DIR');
  const dir = resolve(where);
  if (command === 'build') build(dir, { ...values, native: values.native && resolve(values.native) });
  else if (command === 'start') await start(dir, Number(values.port));
  else if (command === 'publish') await publish(dir);
  else if (command === 'project' && path) project(dir, resolve(path));
  else if (command === 'status') console.log(JSON.stringify({ ...state(dir), running: running(dir) }, null, 2));
  else if (command === 'stop') {
    const { pid, started: _, ...rest } = state(dir);
    if (pid !== undefined && running(dir)) process.kill(pid);
    save(dir, rest);
  } else throw new Error(`unknown command: ${command}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
