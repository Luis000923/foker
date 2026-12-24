// Installs the private beta the way a person would, once per package manager, and checks the result: from nothing,
// again, uninstall, from 0.1.5 and back. Needs the registry of `private-beta.mjs` running. Everything happens in a
// temporary home.
//   node scripts/check-private-beta.mjs DIR [npm,pnpm,yarn,bun]
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isolateProcess } from './lib/isolation.mjs';
import { projectFiles } from './private-beta.mjs';

const OLD = '0.1.5';
/** @type {Record<string, { lock?: [string, string], run: string[], add: string[] }>} */
const MANAGERS = {
  npm: { run: ['npx', '--yes'], add: ['npm', 'install', '-D'] },
  pnpm: { lock: ['pnpm-lock.yaml', "lockfileVersion: '9.0'\n"], run: ['pnpm', 'dlx'], add: ['pnpm', 'add', '-D'] },
  yarn: { lock: ['yarn.lock', ''], run: ['yarn', 'dlx'], add: ['yarn', 'add', '-D'] },
  bun: { run: ['bunx'], add: ['bun', 'add', '-d'] },
};

const [where, wanted = 'npm,pnpm,yarn,bun'] = process.argv.slice(2);
if (!where) throw new Error('usage: check-private-beta.mjs DIR [npm,pnpm,yarn,bun]');
if (process.platform === 'win32') throw new Error('Linux and macOS only');
const { version, port } = JSON.parse(readFileSync(join(resolve(where), 'beta.json'), 'utf8'));
if (port === undefined) throw new Error('start the registry first');
const work = mkdtempSync(join(tmpdir(), 'foker-beta-'));
isolateProcess(work);
process.env['CI'] = '';
// bunx keeps what it installs in the temporary folder of the user, by tag: another build would be reused.
const scratch = join(work, 'tmp');
mkdirSync(scratch);
for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = scratch;
// bunx reads neither the .npmrc nor the bunfig.toml of the project.
process.env['BUN_CONFIG_REGISTRY'] = `http://127.0.0.1:${port}/`;

let failed = 0;
/** @param {string[]} command @param {string} cwd */
function sh(command, cwd) {
  const [program = '', ...args] = command;
  const r = spawnSync(program, args, { cwd, encoding: 'utf8', timeout: 300_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ?? ''}` };
}
/** @param {string} label @param {boolean} ok @param {string} [out] */
function check(label, ok, out = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
  if (ok) return;
  failed++;
  console.log(out.slice(-2000));
}

try {
  for (const name of wanted.split(',')) {
    const manager = MANAGERS[name];
    if (!manager) throw new Error(`unknown package manager: ${name}`);
    const found = sh([name, '--version'], work);
    if (!found.ok) {
      check(`${name} is available`, false, found.out);
      continue;
    }
    console.log(`${name} ${found.out.trim()}`);
    /** @param {string} kind */
    const make = (kind) => {
      const dir = join(work, `${name}-${kind}`);
      const files = Object.entries({
        ...projectFiles(port),
        ...(manager.lock ? { [manager.lock[0]]: manager.lock[1] } : {}),
      });
      for (const [file, text] of files) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), text);
      }
      sh(['git', 'init', '-q'], dir);
      return dir;
    };
    /** @param {string} dir @param {string[]} args */
    const foker = (dir, ...args) =>
      sh([process.execPath, join(dir, 'node_modules/@foker/cli/dist/bin.js'), ...args], dir);
    /** @param {string} dir */
    const current = (dir) => foker(dir, '--version').out.trim();
    /** @param {string} dir */
    const install = (dir) =>
      sh(
        [
          ...manager.run,
          '@foker/install@beta',
          ...['--non-interactive', '--language', 'es', '--host', 'claude-code,codex,opencode,antigravity'],
        ],
        dir,
      );
    /** @param {string} path */
    const count = (path) => (existsSync(path) ? readdirSync(path).length : 0);

    const fresh = make('fresh');
    let r = install(fresh);
    check(`${name}: install from nothing`, r.ok && current(fresh) === version, r.out);
    const made = ['.claude/agents', '.codex/agents', '.claude/skills', '.agents/skills'].map((p) =>
      count(join(fresh, p)),
    );
    check(`${name}: agents and skills generated (${made.join(', ')})`, made.every(Boolean));
    r = foker(fresh, 'doctor');
    check(`${name}: doctor`, r.ok, r.out);
    r = foker(fresh, 'map');
    check(`${name}: map (native addon)`, r.ok, r.out);
    r = foker(fresh, 'context', 'total con impuesto', '--json');
    check(`${name}: context finds the file`, r.out.includes('src/price.js'), r.out);
    r = install(fresh);
    check(`${name}: installing again changes nothing`, r.ok && current(fresh) === version, r.out);
    r = sh([process.execPath, join(fresh, 'node_modules/@foker/install/dist/bin.js'), 'uninstall'], fresh);
    check(`${name}: uninstall`, r.ok && !count(join(fresh, '.claude/agents')), r.out);

    const old = make('update');
    r = sh([...manager.add, '@foker/cli@latest'], old);
    check(`${name}: latest is still ${OLD}`, current(old) === OLD, r.out);
    r = foker(old, 'init');
    check(`${name}: init with ${OLD}`, r.ok, r.out);
    const config = join(old, 'foker.config.yaml');
    copyFileSync(config, join(work, 'config.yaml'));
    r = install(old);
    check(`${name}: update ${OLD} to ${version}`, r.ok && current(old) === version, r.out);
    r = foker(old, 'doctor');
    check(`${name}: doctor after the update`, r.ok, r.out);
    // Going back takes the previous configuration too: the older CLI rejects keys it does not know.
    copyFileSync(join(work, 'config.yaml'), config);
    r = sh([...manager.add, `@foker/cli@${OLD}`], old);
    check(`${name}: back to ${OLD}`, current(old) === OLD, r.out);
    r = foker(old, 'sync', '--force');
    check(`${name}: sync with ${OLD}`, r.ok, r.out);
    r = foker(old, 'doctor');
    check(`${name}: doctor with ${OLD}`, r.ok, r.out);
  }
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failed ? `${failed} FAILED` : 'private beta: OK');
process.exitCode = failed ? 1 : 0;
