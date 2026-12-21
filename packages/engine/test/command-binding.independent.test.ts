import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig, resolveCommandBinding } from '@foker/engine';
import { afterEach, expect, it } from 'vitest';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function project(run = ['npm', 'test']) {
  const root = mkdtempSync(join(tmpdir(), 'binding-'));
  dirs.push(root);
  const write = (path: string, value: string) => {
    const p = join(root, path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, value);
  };
  const pkg = (scripts: Record<string, string>, extra: Record<string, unknown> = {}) =>
    write('package.json', JSON.stringify({ scripts, ...extra }));
  write(
    'foker.config.yaml',
    `version: 1\nvalidation:\n  profiles:\n    default: { checks: [test] }\n  checks:\n    test: ${JSON.stringify({ run })}\n`,
  );
  pkg({ test: 'node test.js' });
  const binding = async () => resolveCommandBinding(root, (await loadConfig(root)).config.validation);
  return { root, write, pkg, binding };
}
const sources = (b: Awaited<ReturnType<ReturnType<typeof project>['binding']>>) =>
  b.checks['test']?.inputs.map((i) => i.source);

it('is deterministic and detects a changed test script', async () => {
  const p = project();
  const a = await p.binding();
  expect(await p.binding()).toEqual(a);
  p.pkg({ test: 'node other.js' });
  const b = await p.binding();
  expect(b.digest).not.toBe(a.digest);
  expect(sources(b)).toContain('package.json#scripts.test');
  expect(b.checks['test']?.inputs.find((i) => i.source === 'package.json#scripts.test')?.digest).not.toBe(
    a.checks['test']?.inputs.find((i) => i.source === 'package.json#scripts.test')?.digest,
  );
});
it('includes npm hooks and referenced scripts but excludes unrelated scripts', async () => {
  const p = project();
  const a = await p.binding();
  p.pkg({ test: 'node test.js', pretest: 'node pre.js' });
  expect((await p.binding()).digest).not.toBe(a.digest);
  p.pkg({ test: 'npm run lint', lint: 'node lint.js', unused: 'one' });
  const b = await p.binding();
  p.pkg({ test: 'npm run lint', lint: 'node other.js', unused: 'one' });
  const c = await p.binding();
  expect(c.digest).not.toBe(b.digest);
  p.pkg({ test: 'npm run lint', lint: 'node other.js', unused: 'two' });
  expect((await p.binding()).digest).toBe(c.digest);
});
it('ignores documentation and source files', async () => {
  const p = project();
  const a = await p.binding();
  for (const f of ['README.md', 'docs/x.md', 'src/x.ts']) p.write(f, 'changed');
  expect((await p.binding()).digest).toBe(a.digest);
});
it('binds relevant npm configuration only', async () => {
  const p = project();
  p.write('.npmrc', 'script-shell=sh\nfund=true\n');
  const a = await p.binding();
  p.write('.npmrc', 'script-shell=sh\nfund=false\n');
  expect((await p.binding()).digest).toBe(a.digest);
  p.write('.npmrc', 'script-shell=bash\nfund=false\n');
  expect((await p.binding()).digest).not.toBe(a.digest);
});
it('includes recursive workspace scripts but not workspace scripts for a root command', async () => {
  const recursive = project(['pnpm', '-r', 'test']);
  recursive.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  for (const name of ['a', 'b'])
    recursive.write(`packages/${name}/package.json`, JSON.stringify({ name, scripts: { test: 'one' } }));
  const a = await recursive.binding();
  recursive.write('packages/b/package.json', JSON.stringify({ name: 'b', scripts: { test: 'two' } }));
  expect((await recursive.binding()).digest).not.toBe(a.digest);
  const root = project();
  root.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  root.write('packages/b/package.json', JSON.stringify({ name: 'b', scripts: { test: 'one' } }));
  const b = await root.binding();
  root.write('packages/b/package.json', JSON.stringify({ name: 'b', scripts: { test: 'two' } }));
  expect((await root.binding()).digest).toBe(b.digest);
});
it('tracks manager identity and lockfile presence, not lockfile contents', async () => {
  const p = project();
  p.pkg({ test: 'node test.js' }, { packageManager: 'npm@10' });
  p.write('package-lock.json', 'one');
  const a = await p.binding();
  p.write('package-lock.json', 'two');
  expect((await p.binding()).digest).toBe(a.digest);
  p.pkg({ test: 'node test.js' }, { packageManager: 'pnpm@9' });
  expect((await p.binding()).digest).not.toBe(a.digest);
});
it('fails closed on invalid package metadata', async () => {
  const p = project();
  const a = await p.binding();
  p.write('package.json', '{');
  const b = await p.binding();
  expect(b.checks['test']?.coverage).toBe('partial');
  expect(b.digest).not.toBe(a.digest);
});
it('binds Makefile content', async () => {
  const p = project(['make', 'test']);
  p.write('Makefile', 'test:\n\t@echo one\n');
  const a = await p.binding();
  expect(a.checks['test']?.kind).toBe('make');
  p.write('Makefile', 'test:\n\t@echo two\n');
  expect((await p.binding()).digest).not.toBe(a.digest);
});
it('marks unknown argv as partial', async () => {
  const b = await project(['cargo', 'test']).binding();
  expect(b.checks['test']).toMatchObject({ kind: 'argv', coverage: 'partial', inputs: [] });
});
it('binds local files', async () => {
  const p = project(['node', 'scripts/check.mjs']);
  p.write('scripts/check.mjs', 'one');
  const a = await p.binding();
  expect(a.checks['test']?.kind).toBe('local-file');
  expect(sources(a)).toContain('scripts/check.mjs');
  p.write('scripts/check.mjs', 'two');
  expect((await p.binding()).digest).not.toBe(a.digest);
});
it.skipIf(process.platform === 'win32')('marks an external symlink partial', async () => {
  const p = project(['node', 'check.mjs']);
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  dirs.push(outside);
  writeFileSync(join(outside, 'x'), 'x');
  symlinkSync(join(outside, 'x'), join(p.root, 'check.mjs'));
  expect((await p.binding()).checks['test']?.coverage).toBe('partial');
});
it.each(['npm-run-all lint', '$npm_execpath run lint'])('marks dynamic script %s partial', async (body) => {
  const p = project();
  p.pkg({ test: body, lint: 'echo ok' });
  expect((await p.binding()).checks['test']?.coverage).toBe('partial');
});
it('terminates on script cycles', async () => {
  const p = project();
  p.pkg({ test: 'npm run a', a: 'npm run b', b: 'npm run a' });
  expect((await p.binding()).digest).toBeTruthy();
}, 2000);
it('resolves 50 workspace packages within a generous bound', async () => {
  const p = project(['pnpm', '-r', 'test']);
  p.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  for (let i = 0; i < 50; i++)
    p.write(`packages/p${i}/package.json`, JSON.stringify({ name: `p${i}`, scripts: { test: 'node test.js' } }));
  const start = performance.now();
  await p.binding();
  const elapsed = performance.now() - start;
  console.log(`50-package binding: ${elapsed.toFixed(1)} ms`);
  expect(elapsed).toBeLessThan(2000);
});
