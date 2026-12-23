/** Issue #24: the OpenCode tool calls in `foker policy check`. */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toolAction } from '../src/commands/policy.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
let root: string;
function foker(cwd: string, args: string[], input = '') {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    input,
    env: { ...process.env, CI: '', NO_COLOR: '' },
    timeout: 60_000,
  });
}
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'foker-opencode-'));
  await mkdir(join(root, 'packages', 'web'), { recursive: true });
  await writeFile(join(root, '.env'), 'API_KEY=synthetic\n');
  spawnSync('git', ['init', '-q'], { cwd: root });
  const init = foker(root, ['init', '--skip-spec', '--skip-git-hooks', '--skip-attribution', '--targets', 'opencode']);
  expect(init.status).toBe(0);
});
afterAll(() => rm(root, { recursive: true, force: true }));

const check = (tool_name: string, tool_input: Record<string, unknown>, cwd = root) => {
  const run = foker(
    root,
    ['policy', 'check', '--hook', 'opencode', '--cwd', root],
    JSON.stringify({ tool_name, tool_input, cwd }),
  );
  expect(run.status).toBe(0);
  return run.stdout;
};

describe('policy check --hook opencode', () => {
  it('denies secret reads by shell, read and grep, at any depth', () => {
    expect(check('shell', { command: 'cat .env' })).toContain('"deny"');
    expect(check('shell', { command: 'cat ../../.env' }, join(root, 'packages', 'web'))).toContain('"deny"');
    expect(check('read', { path: 'a/.env' })).toContain('"deny"');
    expect(check('read', { path: 'secrets/x' })).toContain('"deny"');
    expect(check('grep', { path: '.', include: '*.env' })).toContain('"deny"');
  });
  describe('grep, which shows lines without naming files', () => {
    const grep = (input: Record<string, unknown> = {}) => check('grep', { pattern: 'KEY', ...input });
    const denied = (input?: Record<string, unknown>) => expect(grep(input), JSON.stringify(input)).toContain('"deny"');
    const allowed = (input?: Record<string, unknown>) => expect(grep(input), JSON.stringify(input)).toBe('');
    const put = async (path: string, text = 'API_KEY=synthetic\n') => {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), text);
    };

    it('passes without include only when .gitignore leaves every secret out', async () => {
      await put('packages/web/.env');
      denied();
      denied({ path: 'packages' });
      allowed({ path: '.opencode' });
      await put('.gitignore', '.env\nsecrets/\n');
      allowed();
      await put('secrets/x');
      allowed();
      // A named directory is read although it is ignored.
      denied({ path: 'secrets' });
    });

    it('judges an include even over ignored files, and only in a safe form', async () => {
      for (const include of ['*', '*.*', '*env', '{*.ts,.e*}', '.e?v', '**/*', '!*.ts', '*.env']) denied({ include });
      for (const include of ['*.ts', '*.{ts,tsx}', '**/*.md', 'packages/web/*.ts', 'src/**/*.js']) allowed({ include });
      const started = Date.now();
      denied({ include: `${'*a'.repeat(40)}*b` });
      expect(Date.now() - started).toBeLessThan(10_000);
    });

    it('denies when an ignore file may bring a secret back', async () => {
      for (const file of ['.ignore', 'packages/.rgignore']) {
        await put(file, '!.env\n');
        denied();
        await rm(join(root, file));
      }
      allowed();
    });

    it('takes .git/info/exclude into account', async () => {
      await put('local/key.pem');
      denied();
      await put('.git/info/exclude', 'local/\n');
      allowed();
    });

    it('finds a repository inside a secret directory', async () => {
      await put('secrets/vault/note.txt');
      spawnSync('git', ['init', '-q'], { cwd: join(root, 'secrets', 'vault') });
      denied({});
      denied({ include: '*.txt' });
      denied({ path: 'secrets' });
    });

    it('finds secrets of a nested repository', async () => {
      await put('vendor/lib/a.pem');
      spawnSync('git', ['init', '-q'], { cwd: join(root, 'vendor', 'lib') });
      denied();
      denied({ path: 'vendor/lib' });
      denied({ include: '*.pem' });
      allowed({ include: '*.ts' });
    });
  });
  it('denies writes to protected paths, through edit, write and patch', () => {
    expect(check('write', { path: 'foker.config.yaml' })).toContain('"deny"');
    expect(check('edit', { path: '.opencode/plugins/foker.js' })).toContain('"deny"');
    expect(check('patch', { patchText: '*** Begin Patch\n*** Delete File: foker/rules.md\n*** End Patch' })).toContain(
      '"deny"',
    );
  });
  it('says nothing for ordinary calls and templates', () => {
    expect(check('shell', { command: 'ls' })).toBe('');
    expect(check('read', { path: 'a/.env.example' })).toBe('');
    expect(check('write', { path: 'src/a.ts' })).toBe('');
  });
  it('ignores arguments of the wrong type', () => {
    const action = toolAction('opencode', root, { tool_name: 'read', tool_input: { path: 7 } as never });
    expect(action).toEqual({ command: undefined, writes: [], reads: [] } satisfies object);
  });
});
