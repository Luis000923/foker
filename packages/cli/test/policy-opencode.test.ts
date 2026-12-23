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
  it('denies a grep whose tree holds a secret file that the include does not leave out', async () => {
    const dir = join(root, 'packages', 'web');
    await writeFile(join(dir, '.env'), 'API_KEY=synthetic\n');
    expect(check('grep', { pattern: 'KEY' })).toContain('secret_globs');
    expect(check('grep', { pattern: 'KEY', path: 'packages' })).toContain('web/.env');
    expect(check('grep', { pattern: 'KEY', include: '*.{env,txt}' })).toContain('"deny"');
    expect(check('grep', { pattern: 'KEY', include: '**/*' })).toContain('"deny"');
    expect(check('grep', { pattern: 'KEY', include: '*.ts' })).toBe('');
    expect(check('grep', { pattern: 'KEY', path: '.opencode' })).toBe('');
    // ripgrep leaves out what .gitignore lists, unless the ignored directory is named.
    await writeFile(join(root, '.gitignore'), '.env\nsecrets/\n');
    expect(check('grep', { pattern: 'KEY' })).toBe('');
    await mkdir(join(root, 'secrets'), { recursive: true });
    await writeFile(join(root, 'secrets', 'x'), 'synthetic\n');
    expect(check('grep', { pattern: 'KEY', path: 'secrets' })).toContain('"deny"');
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
