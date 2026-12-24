/** `foker policy check` with nested configurations: a subfolder can tighten the filter, never relax it. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decide, policyScopes, toolAction } from '../src/commands/policy.js';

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

  it('writing outside a nested folder but inside the project stays allowed', async () => {
    await config(repo);
    await config(sub);
    await mkdir(join(repo, 'lib'));
    const call = async (hook: string, project: string, path: string) => {
      const input =
        hook === 'opencode'
          ? { tool_name: 'write', tool_input: { path }, cwd: sub }
          : { tool_name: 'Write', tool_input: { file_path: path }, cwd: sub };
      const scopes = await policyScopes(project, sub, true);
      return (await decide(scopes, sub, (root) => toolAction(hook, root, input, sub))).allowed;
    };
    // OpenCode passes the root of its plugin; Claude Code resolves the nearest configuration.
    expect(await call('opencode', repo, '../notes.txt')).toBe(true);
    expect(await call('opencode', repo, '../lib/a.ts')).toBe(true);
    expect(await call('opencode', repo, '../../elsewhere.txt')).toBe(false);
    expect(await call('opencode', repo, '../.git/config')).toBe(false);
    expect(await call('claude-code', sub, '../notes.txt')).toBe(false);
    expect(await call('claude-code', sub, '../lib/a.ts')).toBe(false);
  });

  it('without a nested configuration, outside the project is refused as before', async () => {
    await config(sub);
    const scopes = await policyScopes(sub, sub, true);
    expect((await decide(scopes, sub, () => ({ reads: [], writes: ['../notes.txt'] }))).allowed).toBe(false);
  });

  it('without Git, a configuration above the project is not picked up', async () => {
    await rm(join(repo, '.git'), { recursive: true });
    await config(repo);
    await config(sub);
    const inner = join(sub, 'inner');
    await mkdir(inner);
    await config(inner);
    expect((await policyScopes(sub, inner)).map((s) => s.root).sort()).toEqual([sub, inner]);
  });

  it('a single invalid configuration: defaults in a hook, an error otherwise', async () => {
    await writeFile(join(sub, 'foker.config.yaml'), 'version: 7\n');
    await expect(policyScopes(sub, sub)).rejects.toThrow();
    const scopes = await policyScopes(sub, sub, true);
    expect((await decide(scopes, sub, () => ({ reads: ['.env'], writes: [] }))).allowed).toBe(false);
    expect((await decide(scopes, sub, () => ({ reads: ['notes.txt'], writes: [] }))).allowed).toBe(true);
  });
});
