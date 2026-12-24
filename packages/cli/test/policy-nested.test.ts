/** `foker policy check` with nested configurations: a subfolder can tighten the filter, never relax it. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decide, policyScopes } from '../src/commands/policy.js';

let repo: string;
let sub: string;
const config = (dir: string, policy = '') => writeFile(join(dir, 'foker.config.yaml'), `version: 1\n${policy}`);
const verdict = async (path: string) =>
  (await decide(await policyScopes(sub, sub), sub, () => ({ reads: [path], writes: [] }))).allowed;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'foker-nested-'));
  sub = join(repo, 'app');
  await mkdir(join(repo, '.git'), { recursive: true });
  await mkdir(sub);
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('nested configurations', () => {
  it('keeps the globs of an ancestor, relative to its own root', async () => {
    await config(repo, "policy:\n  secret_globs: ['app/config/private.txt']\n");
    await config(sub);
    expect(await verdict('config/private.txt')).toBe(false);
    expect(await verdict('config/public.txt')).toBe(true);
  });

  it('adds the globs of the nearest configuration', async () => {
    await config(repo);
    await config(sub, "policy:\n  secret_globs: ['config/private.txt']\n");
    expect(await verdict('config/private.txt')).toBe(false);
  });

  it('keeps protected paths of an ancestor', async () => {
    await config(repo, "policy:\n  protected_paths: ['app/generated/**']\n");
    await config(sub);
    const decision = await decide(await policyScopes(sub, sub), sub, () => ({ reads: [], writes: ['generated/a.ts'] }));
    expect(decision.allowed).toBe(false);
  });

  it('an invalid configuration relaxes nothing', async () => {
    await config(repo, "policy:\n  secret_globs: ['app/config/private.txt']\n");
    await writeFile(join(sub, 'foker.config.yaml'), 'version: 7\n');
    expect(await verdict('config/private.txt')).toBe(false);
    await config(sub, "policy:\n  secret_globs: ['config/private.txt']\n");
    await writeFile(join(repo, 'foker.config.yaml'), 'version: 7\n');
    expect(await verdict('config/private.txt')).toBe(false);
  });

  it('stops at the Git root', async () => {
    const inner = join(sub, 'inner');
    await mkdir(join(inner, '.git'), { recursive: true });
    await config(repo);
    await config(inner);
    expect((await policyScopes(inner, inner)).map((s) => s.root)).toEqual([inner]);
  });
});
