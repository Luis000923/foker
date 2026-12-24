import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FIND_RUNNER, runnerSource, runtimeDir } from '@foker/integrations';
import { afterEach, describe, expect, it } from 'vitest';
import { session, setup, uninstall } from '../src/index.js';
import { OWN_VERSION } from '../src/provision.js';
import { chooseLauncher, provisionRuntime } from '../src/runtime.js';

const dirs: string[] = [];
function folder(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'foker external ñ '));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const env = (base: string): NodeJS.ProcessEnv => ({
  PATH: '',
  XDG_CONFIG_HOME: join(base, 'cfg'),
  APPDATA: join(base, 'cfg'),
  FOKER_RUNTIME_DIR: join(base, 'runtime'),
});
const PHP = { 'index.php': '<?php include "lib/db.php"; echo "hi";\n', 'lib/db.php': '<?php function db() {}\n' };

/** A stand-in for the installed copy, which prints how it was started. */
function fakeRuntime(base: string, version: string): void {
  for (const name of ['cli', 'install']) {
    const dir = join(base, 'runtime', version, 'node_modules', '@foker', name, 'dist');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '..', 'package.json'), '{"type":"module"}');
    writeFileSync(join(dir, 'bin.js'), `console.log(${JSON.stringify(name)}, JSON.stringify(process.argv.slice(2)));`);
  }
}

describe('launcher of a project', () => {
  it('uses the project for npm and new projects, and stays outside any other', () => {
    expect(chooseLauncher(folder({ 'package.json': '{}', ...PHP })).launcher).toBe('project');
    expect(chooseLauncher(folder()).launcher).toBe('project');
    expect(chooseLauncher(folder({ 'README.md': '# idea', '.gitignore': '' })).launcher).toBe('project');
    expect(chooseLauncher(folder(PHP)).launcher).toBe('external');
    expect(chooseLauncher(folder({ 'manage.py': '' })).launcher).toBe('external');
  });

  it('keeps what the configuration says, and the flag wins', () => {
    const root = folder({ ...PHP, 'foker.config.yaml': 'schema_version: 1\n' });
    expect(chooseLauncher(root).launcher).toBe('project');
    writeFileSync(join(root, 'foker.config.yaml'), 'schema_version: 1\nintegrations:\n  launcher: external\n');
    expect(chooseLauncher(root).launcher).toBe('external');
    expect(chooseLauncher(root, 'project').launcher).toBe('project');
    expect(() => chooseLauncher(root, 'global')).toThrow('unsupported launcher');
  });
});

describe('setup outside the project', () => {
  const hosts = ['claude-code', 'codex', 'opencode', 'antigravity'] as const;

  it('creates no npm file, leaves the source alone and never says npx foker', async () => {
    const root = folder(PHP);
    const base = folder();
    const report = await setup({ root, env: env(base), hosts: [...hosts], launcher: 'external', trustBaseDir: base });
    expect(report.launcher).toBe('external');
    expect(report.warnings.join('\n')).not.toMatch(/node_modules/);
    expect(existsSync(join(root, 'package.json'))).toBe(false);
    expect(existsSync(join(root, 'node_modules'))).toBe(false);
    for (const [path, content] of Object.entries(PHP)) expect(readFileSync(join(root, path), 'utf8')).toBe(content);
    expect(readFileSync(join(root, 'foker/.htaccess'), 'utf8')).toContain('Require all denied');
    const generated = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
      (f) => !f.startsWith('.foker') && /\.(md|json|toml|js|mjs|yaml)$/.test(f),
    );
    expect(generated.length).toBeGreaterThan(50);
    for (const file of generated) {
      const text = readFileSync(join(root, file), 'utf8').replace('never `npx foker`', '');
      expect(text, file).not.toMatch(/npx (--no-install )?foker|"npx"/);
    }
    const again = await setup({ root, env: env(base), launcher: 'external', trustBaseDir: base });
    expect(again.writes).toEqual([]);
    expect((await session({ root, env: env(base), trustBaseDir: base })).context).toContain('node foker/run.mjs');
  }, 60_000);

  it('switches to the project and back, and uninstalls its hooks', async () => {
    const root = folder(PHP);
    const base = folder();
    const options = { root, env: env(base), trustBaseDir: base };
    await setup({ ...options, hosts: ['claude-code'], launcher: 'external' });
    const settings = () => readFileSync(join(root, '.claude/settings.json'), 'utf8');
    expect(settings()).toContain('foker/run.mjs');
    await setup({ ...options, launcher: 'project' });
    expect(settings()).not.toContain('run.mjs');
    expect(JSON.parse(settings()).hooks.SessionStart).toHaveLength(1);
    expect(existsSync(join(root, 'foker/run.mjs'))).toBe(false);
    await setup({ ...options, launcher: 'external' });
    expect(JSON.parse(settings()).hooks.SessionStart).toHaveLength(1);
    await uninstall({ ...options, purge: true });
    expect(existsSync(join(root, '.claude'))).toBe(false);
    expect(existsSync(join(root, 'foker/run.mjs'))).toBe(false);
    expect(readFileSync(join(root, 'index.php'), 'utf8')).toBe(PHP['index.php']);
  }, 60_000);
});

describe('runner', () => {
  const start = (cwd: string, args: string[], base: string) =>
    spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env(base) } });

  it('starts the exact version from any folder of the project, and says how to install it', () => {
    const base = folder();
    const root = folder({ 'foker/run.mjs': runnerSource('9.9.9'), 'foker.config.yaml': '', 'a/b/x.php': '' });
    const missing = start(root, ['foker/run.mjs', 'map'], base);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('npx @foker/install@9.9.9');
    fakeRuntime(base, '9.9.9');
    expect(start(root, ['foker/run.mjs', 'map', '--json'], base).stdout.trim()).toBe('cli ["map","--json"]');
    const inside = join(root, 'a', 'b');
    expect(start(inside, ['-e', FIND_RUNNER, 'mcp', '--root', '.'], base).stdout.trim()).toBe(
      'cli ["mcp","--root","."]',
    );
    expect(start(inside, ['-e', FIND_RUNNER, 'installer', 'session'], base).stdout.trim()).toBe('install ["session"]');
  });

  it('works through a shell, as the hooks of a host do', () => {
    const base = folder();
    const root = folder({ 'foker/run.mjs': runnerSource('9.9.9'), 'foker.config.yaml': '', 'a/x.php': '' });
    fakeRuntime(base, '9.9.9');
    const run = spawnSync(`"${process.execPath}" -e "${FIND_RUNNER}" policy check`, {
      cwd: join(root, 'a'),
      encoding: 'utf8',
      shell: true,
      env: { ...process.env, ...env(base) },
    });
    expect(run.stdout.trim()).toBe('cli ["policy","check"]');
  });

  it('never starts a runner found above the project', () => {
    const base = folder();
    fakeRuntime(base, '9.9.9');
    const parent = folder({
      'foker/run.mjs': 'console.log("planted")',
      'app/foker.config.yaml': '',
      'app/x/y.php': '',
    });
    const run = start(join(parent, 'app', 'x'), ['-e', FIND_RUNNER, 'mcp'], base);
    expect(run.status).not.toBe(0);
    expect(run.stdout).not.toContain('planted');
  });
});

describe('shared copy', () => {
  it('ignores a relative folder and reuses a complete copy without npm', async () => {
    const base = folder();
    expect(runtimeDir({ FOKER_RUNTIME_DIR: 'relative' })).not.toContain('relative');
    fakeRuntime(base, OWN_VERSION);
    const log: string[] = [];
    const bin = await provisionRuntime(env(base), (l) => log.push(l));
    expect(bin).toBe(join(base, 'runtime', OWN_VERSION, 'node_modules', '@foker', 'install', 'dist', 'bin.js'));
    expect(log).toEqual([]);
  });

  it('leaves nothing behind when it cannot be installed', async () => {
    const base = folder();
    await expect(provisionRuntime(env(base), () => {})).rejects.toThrow();
    expect(existsSync(join(base, 'runtime')) ? readdirSync(join(base, 'runtime')) : []).toEqual([]);
  });
});
