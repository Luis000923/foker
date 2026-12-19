import { mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectExecutionHosts, type ExecutionHost, executionPaths, executionRoute } from '@foker/integrations';
import { expect, it } from 'vitest';
import { manageExecution } from '../src/commands/agent-files.js';

it('no confunde marcadores de proyecto, entorno ambiguo y cliente activo', () => {
  expect(detectExecutionHosts((p) => p === '.devin' || p === '.codex', {})).toEqual({
    project: ['codex', 'devin'],
    active_hint: null,
  });
  expect(detectExecutionHosts(() => false, { DEVIN_PROJECT_DIR: 'x', CLAUDE_PROJECT_DIR: 'y' }).active_hint).toBeNull();
});

/** Missing-file assertion that reads instead of checking first, so the test has no check-then-use of its own. */
const expectMissing = (path: string) => expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });

it.each(Object.keys(executionPaths) as ExecutionHost[])(
  'ciclo reversible sin permisos o cambios ajenos: %s',
  async (host) => {
    const root = await mkdtemp(join(tmpdir(), 'fsde-client-'));
    const base = { hash: 'old', checks: ['lint'] };
    const run = (binding = base, apply = true, remove = false) =>
      manageExecution(root, host, '/cli.js', binding, apply, remove);
    expect((await run(base, false)).action).toBe('create');
    const path = join(root, executionPaths[host]);
    await expectMissing(path);
    expect((await run()).action).toBe('create');
    expect((await run()).action).toBe('none');
    expect((await run({ ...base, hash: 'new' })).action).toBe('update');
    const body = await readFile(path, 'utf8');
    expect(body).not.toMatch(/permissions|sandbox_mode|allowTools/);
    await writeFile(path, `${body}\n`);
    await expect(run(base, true, true)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(`${body}\n`);
    await writeFile(path, body);
    expect((await run(base, true, true)).action).toBe('remove');
    await expectMissing(path);
    await writeFile(path, '{}');
    await expect(run()).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('{}');
  },
);

it.skipIf(process.platform === 'win32')('no sigue enlaces ni adopta archivos de terceros', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fsde-link-'));
  const other = await mkdtemp(join(tmpdir(), 'fsde-out-'));
  await symlink(other, join(root, '.codex'));
  await expect(manageExecution(root, 'codex', '/bin.js', { hash: 'x', checks: ['t'] }, true)).rejects.toThrow();
  await expectMissing(join(other, 'config.toml'));
});

it('router: equivalencia exacta o fallback; no sustituye el permiso original', () => {
  const ctx = {
    root: '/repo',
    hash: 'rev',
    trusted: true,
    published: ['test-rust'],
    checks: { 'test-rust': { run: ['cargo', 'test', '--workspace', '-q'] } },
  };
  const base = {
    cwd: '/repo',
    hash: 'rev',
    argv: ctx.checks['test-rust'].run,
    original: 'allow',
    adapter: 'allow',
    contract: 'foker-spawn/v1',
    transport: 'mcp',
    timeout_s: 300,
  };
  const route = (extra: object) => executionRoute(ctx, { ...base, ...extra }).route;
  const read = {
    intent: 'read-result',
    original: 'allow',
    adapter: 'allow',
    hash: 'rev',
    ref: 'LOG-0001',
    check: 'test-rust',
    connected: true,
  };
  expect(executionRoute(ctx, read).route).toBe('page');
  expect(executionRoute(ctx, { ...read, available: true }).route).toBe('existing');
  expect(executionRoute(ctx, { ...read, original: 'ask' }).route).toBe('authorize');
  const costs = { native: 50, cli: 48, mcp: 20, setup: 430, operations: 2 };
  const auto = (extra: object) => route({ transport: 'auto', costs: { ...costs, ...extra } });
  expect(auto({})).toBe('exec');
  expect(auto({ operations: 19 })).toBe('mcp');
  expect(auto({ native: 2 })).toBe('native');
  expect(auto({ setup: -1 })).toBe('native');
  expect(auto({ setup: 0 })).toBe('mcp');
  expect(route({ transport: 'auto', costs, original: 'deny' })).toBe('reject');
  expect(route({})).toBe('mcp');
  expect(route({ transport: 'cli' })).toBe('exec');
  for (const extra of [
    { cwd: '/repo/sub' },
    { shell: 'bash' },
    { argv: 'cargo test --workspace -q' },
    { argv: ['cargo', 'test'] },
    { env: {} },
    { hash: 'old' },
    { timeout_s: 1 },
    { transport: ['mcp'] },
    { adapter: 'deny' },
  ])
    expect(route(extra)).toBe('native');
  for (const token of ['|', ';', '>', '$(pwd)', '&&', 'FOO=1', '--extra'])
    expect(route({ argv: [...base.argv, token] })).toBe('native');
  expect(route({ original: 'deny' })).toBe('reject');
  expect(route({ original: 'ask' })).toBe('authorize');
  expect(executionRoute({ ...ctx, trusted: false }, base).route).toBe('authorize');
  expect(executionRoute({ ...ctx, checks: { ...ctx.checks, duplicate: ctx.checks['test-rust'] } }, base).route).toBe(
    'native',
  );
});
