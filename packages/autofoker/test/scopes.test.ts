import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEngine } from '@foker/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { proposeScopes } from '../src/scopes.js';

const roots: string[] = [];
async function fixture(dependency = false, shared = false) {
  const root = await mkdtemp(join(tmpdir(), 'foker-scopes-'));
  roots.push(root);
  for (const name of ['alpha', 'bravo']) {
    await mkdir(join(root, 'packages', name), { recursive: true });
    await writeFile(
      join(root, 'packages', name, 'work.ts'),
      name === 'alpha' && dependency ? "import '../bravo/work.js';\n" : 'export const value = 1;\n',
    );
  }
  if (shared) await writeFile(join(root, 'packages/alpha/index.ts'), 'export {};\n');
  return root;
}
async function build(root: string) {
  const engine = await openEngine(root);
  await engine.refresh({ full: true });
  await engine.save();
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
describe('proposeScopes', () => {
  it('retains explicit scopes', async () => {
    const root = await fixture();
    expect(
      (await proposeScopes(root, [{ title: 'alpha', scope: ['custom/**'] }], { authorized: ['packages/**'] }))[0],
    ).toMatchObject({ scope: ['custom/**'], basis: 'explicit', parallel_safe: false });
  });
  it('falls back safely when the graph is absent or titles do not match', async () => {
    const root = await fixture();
    const result = await proposeScopes(root, [{ title: 'alpha' }, { title: 'unrelated' }], {
      authorized: ['packages/**'],
    });
    expect(result.every((p) => p.basis === 'default' && !p.parallel_safe)).toBe(true);
  });
  it('narrows independent mapped modules', async () => {
    const root = await fixture();
    await build(root);
    const result = await proposeScopes(root, [{ title: 'alpha' }, { title: 'bravo' }], { authorized: ['packages/**'] });
    expect(result.map((p) => p.scope)).toEqual([['packages/alpha/**'], ['packages/bravo/**']]);
    expect(result.every((p) => p.parallel_safe)).toBe(true);
  });
  it('serializes dependencies and shared files', async () => {
    for (const [dependency, shared] of [
      [true, false],
      [false, true],
    ]) {
      const root = await fixture(dependency, shared);
      await build(root);
      const result = await proposeScopes(root, [{ title: 'alpha' }, { title: 'bravo' }], {
        authorized: ['packages/**'],
      });
      expect(result[0]?.parallel_safe).toBe(false);
    }
  });
  it('does not widen authorization', async () => {
    const root = await fixture();
    await build(root);
    const result = await proposeScopes(root, [{ title: 'bravo' }], { authorized: ['packages/alpha/**'] });
    expect(result[0]).toMatchObject({ scope: ['packages/alpha/**'], basis: 'default', parallel_safe: false });
  });
});
