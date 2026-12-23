import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { session, setup, status, uninstall } from '../src/bootstrap.js';
import { resolveProjectRoot } from '../src/environment.js';
import { ensureSessionHook, hasSessionHook, removeSessionHook, SESSION_HOOKS } from '../src/session-hooks.js';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(): { root: string; env: NodeJS.ProcessEnv } {
  const base = mkdtempSync(join(tmpdir(), 'foker-review-'));
  dirs.push(base);
  const root = join(base, 'p');
  mkdirSync(root);
  writeFileSync(join(root, 'package.json'), '{"name":"p","version":"1.0.0"}');
  return {
    root,
    env: {
      PATH: process.env['PATH'],
      TMPDIR: process.env['TMPDIR'],
      HOME: base,
      XDG_CONFIG_HOME: join(base, 'config'),
    },
  };
}
const read = (root: string, file: string) => readFileSync(join(root, file), 'utf8');
const json = (root: string, file: string) => JSON.parse(read(root, file));
const hook = (host: string) => SESSION_HOOKS.find((h) => h.host === host) as (typeof SESSION_HOOKS)[number];

describe('session hooks, review findings', () => {
  it('does not report a nested start from the .agents directory Antigravity runs hooks in', async () => {
    const { root, env } = project();
    await setup({ root, env, hosts: ['antigravity'], language: 'en' });
    const r = spawnSync(process.execPath, [BIN, 'session', '--host', 'antigravity'], {
      cwd: join(root, '.agents'),
      env,
      encoding: 'utf8',
    });
    expect(r.stdout).toContain('is set up in this project');
    expect(r.stdout).not.toContain('below the project root');
  });

  it.each([
    ['an older version', { version: '0.0.1' }],
    ['the same version without the hooks', { hooks_revision: undefined }],
  ])('adds the hooks of every configured host after %s', async (_name, stale) => {
    const { root, env } = project();
    await setup({ root, env, hosts: ['claude-code', 'codex'], language: 'en' });
    await session({ root, env, hosts: ['claude-code'] });
    rmSync(join(root, '.codex', 'hooks.json'));
    const state = json(root, '.foker/install/state.json');
    writeFileSync(join(root, '.foker/install/state.json'), JSON.stringify({ ...state, ...stale }));
    await session({ root, env, hosts: ['claude-code'] });
    expect(await hasSessionHook(root, hook('codex'))).toBe(true);
    expect(await hasSessionHook(root, hook('antigravity'))).toBe(false);
  });

  it('finishes the uninstall when a hook file of the person is not strict JSON', async () => {
    const { root, env } = project();
    await setup({ root, env, hosts: ['claude-code', 'codex'], language: 'en' });
    mkdirSync(join(root, '.agents'), { recursive: true });
    const foreign = '// mine\n{"other": {}}\n';
    writeFileSync(join(root, '.agents/hooks.json'), foreign);
    const edited = `// mine\n${read(root, '.codex/hooks.json')}`;
    writeFileSync(join(root, '.codex/hooks.json'), edited);
    const result = await uninstall({ root, env });
    expect(read(root, '.agents/hooks.json')).toBe(foreign);
    expect(read(root, '.codex/hooks.json')).toBe(edited);
    expect(result.kept.map((k) => k.path)).toContain('.codex/hooks.json');
    expect(result.kept.map((k) => k.path)).not.toContain('.agents/hooks.json');
    expect((await status({ root, env })).state).toBeNull();
  });

  it('keeps the own events of the person in the Antigravity set', async () => {
    const { root } = project();
    mkdirSync(join(root, '.agents'));
    const mine = [{ matcher: '.*', hooks: [{ type: 'command', command: 'mine' }] }];
    writeFileSync(join(root, '.agents/hooks.json'), JSON.stringify({ 'foker-session': { PreToolUse: mine } }));
    await ensureSessionHook(root, hook('antigravity'), false);
    expect(json(root, '.agents/hooks.json')['foker-session'].PreToolUse).toEqual(mine);
    await removeSessionHook(root, hook('antigravity'));
    expect(json(root, '.agents/hooks.json')).toEqual({ 'foker-session': { PreToolUse: mine } });
  });

  it('keeps SessionStart groups without hooks', async () => {
    const { root } = project();
    mkdirSync(join(root, '.codex'));
    const groups = [{ matcher: 'startup' }, { hooks: [] }];
    writeFileSync(join(root, '.codex/hooks.json'), JSON.stringify({ hooks: { SessionStart: groups } }));
    await ensureSessionHook(root, hook('codex'), false);
    expect(json(root, '.codex/hooks.json').hooks.SessionStart.slice(0, 2)).toEqual(groups);
    await removeSessionHook(root, hook('codex'));
    expect(json(root, '.codex/hooks.json').hooks.SessionStart).toEqual(groups);
  });

  it('a session below a configured project does not take a package that declares the installer', () => {
    const { root } = project();
    writeFileSync(join(root, 'foker.config.yaml'), 'version: 1\n');
    const sub = join(root, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'package.json'), '{"devDependencies":{"@foker/install":"*"}}');
    expect(resolveProjectRoot(sub).root).toBe(sub);
    expect(resolveProjectRoot(sub, { configuredFirst: true }).root).toBe(root);
  });

  it('never brings back a host the person removed, when its old hook runs', async () => {
    const { root, env } = project();
    await setup({ root, env, hosts: ['claude-code', 'codex'], language: 'en' });
    const config = read(root, 'foker.config.yaml')
      .replace(/^\s*- codex\n/m, '')
      .replace(/codex,\s*|,\s*codex/, '');
    writeFileSync(join(root, 'foker.config.yaml'), config);
    await session({ root, env, hosts: ['codex'] });
    expect(read(root, 'foker.config.yaml')).toBe(config);
    expect(await hasSessionHook(root, hook('codex'))).toBe(false);
    expect(await hasSessionHook(root, hook('claude-code'))).toBe(true);
  });

  it('lists a file it keeps once', async () => {
    const { root, env } = project();
    await setup({ root, env, hosts: ['claude-code'], language: 'en' });
    writeFileSync(join(root, '.claude/settings.json'), `// mine\n${read(root, '.claude/settings.json')}`);
    const paths = (await uninstall({ root, env })).kept.map((k) => k.path);
    expect(paths).toContain('.claude/settings.json');
    expect(new Set(paths).size).toBe(paths.length);
  });
});
