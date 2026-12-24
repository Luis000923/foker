// Ejecutar con el CLI y el addon locales ya compilados. Todos los datos son sintéticos.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolateProcess } from './lib/isolation.mjs';

const cli = fileURLToPath(new URL('../packages/cli/dist/bin.js', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'foker-isolation-'));
const root = join(temp, 'principal');
const linked = join(root, 'checkout');
const nested = join(root, 'anidado');
const upstream = join(temp, 'origen');
const sub = join(root, 'modulo');
// Temporary HOME and configuration for everything this script starts (scripts/lib/isolation.mjs).
isolateProcess(temp);
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith('GIT_')) delete env[key];
}
Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 */
function run(command, args, cwd, expected = 0) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, [command, ...args, result.stdout, result.stderr].join(' '));
  return result.stdout.trimEnd();
}

/**
 * @param {string} cwd
 * @param {...string} args
 */
function git(cwd, ...args) {
  return run('git', ['-c', 'user.name=FSDE', '-c', 'user.email=fsde@example.invalid', ...args], cwd);
}

/**
 * @param {string} cwd
 * @param {string} file
 */
function init(cwd, file) {
  mkdirSync(cwd, { recursive: true });
  git(cwd, 'init', '-q', '-b', 'principal');
  writeFileSync(join(cwd, file), 'export const inicial = 1;\n');
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', 'Base');
}

/** @param {string} cwd */
function identity(cwd) {
  const paths = git(cwd, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel');
  const [gitDir, commonDir, top] = paths.split('\n').map((path) => relative(temp, path));
  return { gitDir, commonDir, top };
}

/**
 * @param {string} cwd
 * @param {string[]} [args]
 */
function map(cwd, args = [], expected = 0) {
  const output = run(process.execPath, [cli, 'map', '--json', ...args], cwd, expected);
  return JSON.parse(output).data;
}

/**
 * @param {string} cwd
 * @returns {import("@foker/schemas").ProjectMap}
 */
function saved(cwd) {
  return JSON.parse(readFileSync(join(cwd, '.foker/project-map.json'), 'utf8'));
}

/** @param {import("@foker/schemas").ProjectMap} project */
const ids = (project) => project.files.map((file) => file.id).sort();
/**
 * @param {string} cwd
 * @param {number} status
 */
const check = (cwd, status) => map(cwd, ['--check'], status);

try {
  init(root, 'base.ts');
  git(root, 'worktree', 'add', '-q', '--detach', linked, 'HEAD');
  init(nested, 'hijo.ts');
  init(upstream, 'sub.ts');
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', upstream, 'modulo');
  git(root, 'commit', '-qm', 'Submódulo local');
  const base = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(root, '.gitignore'), 'omitido.ts\n');
  writeFileSync(join(root, 'omitido.ts'), 'export const omitido = 1;\n');
  symlinkSync('base.ts', join(root, 'alias.ts'));
  symlinkSync(upstream, join(root, 'directorio'));
  symlinkSync(join(upstream, 'sub.ts'), join(root, 'externo.ts'));
  symlinkSync('ausente.ts', join(root, 'roto.ts'));

  const identities = Object.fromEntries([root, linked, nested, sub].map((cwd) => [relative(temp, cwd), identity(cwd)]));
  assert.equal(identity(root).commonDir, identity(linked).commonDir);
  assert.notEqual(identity(root).gitDir, identity(linked).gitDir);
  assert.notEqual(identity(root).commonDir, identity(sub).commonDir);
  assert.notEqual(identity(root).commonDir, identity(nested).commonDir);

  map(root);
  const initial = saved(root);
  // FSDE-P0-01 corregido: los checkouts anidados se podan sin depender de `.gitignore`.
  assert.deepEqual(ids(initial), ['alias.ts', 'base.ts']);
  for (const path of ['anidado', 'checkout', 'modulo']) {
    assert(initial.diagnostics.some((d) => d.code === 'FKR-MAP-103' && d.subject === path));
  }
  for (const path of ['externo.ts', 'roto.ts']) {
    assert(initial.diagnostics.some((d) => d.code === 'FKR-MAP-103' && d.subject === path));
  }
  map(linked);
  assert.deepEqual(ids(saved(linked)), ['base.ts']);
  assert.equal(saved(root).content_hash, initial.content_hash);

  // Excluirlos además por `.gitignore` no cambia los archivos indexados; `--check` sigue
  // marcando el mapa como desactualizado porque cambian la configuración de ignorados y los
  // diagnósticos de poda guardados.
  writeFileSync(join(root, '.gitignore'), 'omitido.ts\n/checkout/\n/anidado/\n/modulo/\n');
  check(root, 1);
  assert.deepEqual(ids(saved(root)), ids(initial));
  map(root);
  const filtered = saved(root);
  assert.deepEqual(ids(filtered), ['alias.ts', 'base.ts']);
  check(root, 0);

  git(root, 'switch', '-qc', 'variante');
  writeFileSync(join(root, 'rama.ts'), 'export const nuevo = 2;\n');
  writeFileSync(join(root, 'base.ts'), 'export const actualizado = 20;\n');
  git(root, 'add', 'rama.ts', 'base.ts');
  git(root, 'commit', '-qm', 'Cambio de contenido');
  check(root, 1);
  assert.equal(saved(root).content_hash, filtered.content_hash);
  map(root);
  const variant = saved(root);
  assert.deepEqual(ids(variant), ['alias.ts', 'base.ts', 'rama.ts']);
  assert.notEqual(
    variant.files.find((f) => f.id === 'base.ts')?.hash,
    filtered.files.find((f) => f.id === 'base.ts')?.hash,
  );
  git(root, 'checkout', '-q', '--detach', 'HEAD');
  check(root, 0);
  git(root, 'checkout', '-q', '--detach', base);
  check(root, 1);
  map(root);
  assert.equal(saved(root).content_hash, filtered.content_hash);
  check(root, 0);
  assert.deepEqual(ids(saved(linked)), ['base.ts']);
  check(linked, 0);
  console.log(
    JSON.stringify(
      {
        git: git(root, '--version'),
        node: process.version,
        identities,
        initial: ids(initial),
        filtered: ids(filtered),
        variant: ids(variant),
        detachedBase: ids(saved(root)),
        linked: ids(saved(linked)),
        checks: {
          afterIgnore: 1,
          afterRefresh: 0,
          newContent: 1,
          detachSameCommit: 0,
          checkoutBase: 1,
          refreshedBase: 0,
        },
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
