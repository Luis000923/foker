import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireLock,
  activeHosts,
  declaresInstaller,
  isUnsafeRoot,
  parseHosts,
  readState,
  resolveProjectRoot,
  selectTargets,
  session,
  setup,
  uninstall,
} from '../src/index.js';

const dirs: string[] = [];
function project(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'foker install ñ '));
  dirs.push(root);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'app', devDependencies: { '@foker/install': '*' } }),
  );
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
// No host signal and an isolated trust store, whatever the machine running the tests.
const env = (root: string): NodeJS.ProcessEnv => ({ PATH: '', XDG_CONFIG_HOME: join(root, '.cfg') });

describe('host detection', () => {
  it('reads only presence of documented env signals', () => {
    expect(activeHosts({ CLAUDECODE: '1' })).toEqual(['claude-code']);
    expect(activeHosts({ OPENCODE: '1', CODEX_SANDBOX: 'seatbelt' })).toEqual(['codex', 'opencode']);
    expect(activeHosts({})).toEqual([]);
  });
  it('explicit > configured/active > all; never picks a single host silently', () => {
    const none = { installed: [], configured: [], active: [] };
    expect(selectTargets(none).source).toBe('all');
    expect(selectTargets({ ...none, configured: ['codex'], active: ['claude-code'] })).toEqual({
      targets: ['claude-code', 'codex'],
      source: 'detected',
    });
    expect(selectTargets({ ...none, active: ['claude-code'] }, ['opencode']).targets).toEqual(['opencode']);
    expect(() => parseHosts('devin')).toThrow(/unknown host/);
  });
});

describe('project root', () => {
  it('requires a declaring package.json or config and refuses unsafe roots', () => {
    const root = project();
    mkdirSync(join(root, 'src', 'deep'), { recursive: true });
    expect(resolveProjectRoot(join(root, 'src', 'deep')).root).toBe(root);
    expect(declaresInstaller({ dependencies: { other: '1' } })).toBe(false);
    expect(isUnsafeRoot('/')).toBe(true);
  });
  it('a nested workspace that declares the installer is its own project', () => {
    const root = project({
      'packages/web/package.json': JSON.stringify({ devDependencies: { '@foker/install': '*' } }),
    });
    expect(resolveProjectRoot(join(root, 'packages', 'web')).root).toBe(join(root, 'packages', 'web'));
  });
});

describe('lock', () => {
  it('serializes concurrent runs and takes over a stale lock', async () => {
    const root = project();
    const release = await acquireLock(root);
    await expect(acquireLock(root, 200)).rejects.toThrow(/another Foker install/);
    await release();
    await release();
    writeFileSync(join(root, '.foker/install/lock.9'), JSON.stringify({ pid: 2 ** 22 + 12345 }));
    const again = await acquireLock(root, 200);
    await again();
  });
});

describe('lock under contention', () => {
  it('never lets two holders overlap', async () => {
    const root = project();
    let inside = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        const release = await acquireLock(root, 20_000);
        inside++;
        max = Math.max(max, inside);
        await new Promise((r) => setTimeout(r, 20));
        inside--;
        await release();
      }),
    );
    expect(max).toBe(1);
  });
});

describe('setup / session / uninstall', () => {
  it('is idempotent, writes nothing when unchanged and never grants trust', async () => {
    const root = project({ 'src/index.ts': 'export const app = 1;\n' });
    const first = await setup({ root, env: env(root), hosts: ['claude-code'], language: 'en' });
    expect(first.writes).toContain('foker.config.yaml');
    expect(first.writes).toContain('.claude/settings.json');
    expect(first.trust.state).not.toBe('trusted');
    const second = await setup({ root, env: env(root) });
    expect(second.writes).toEqual([]);
    const s = await session({ root, env: env(root) });
    expect(s.ran).toBe(false);
    expect(s.context.length).toBeLessThan(2000);
    expect((await readState(root))?.stage).toBe('complete');
  });
  it('keeps hand-edited managed files and reports them', async () => {
    const root = project();
    await setup({ root, env: env(root), hosts: ['codex'], language: 'es' });
    const cfg = join(root, '.codex/config.toml');
    writeFileSync(cfg, `${readFileSync(cfg, 'utf8')}\n# mine\n`.replace('npx', 'node'));
    writeFileSync(join(root, 'foker.config.yaml'), `${readFileSync(join(root, 'foker.config.yaml'), 'utf8')}\n`);
    const r = await setup({ root, env: env(root), hosts: ['codex', 'opencode'] });
    expect(r.writes).toContain('foker.config.yaml');
    expect(readFileSync(cfg, 'utf8')).toContain('# mine');
  });
  it('recovers from an interrupted run and uninstall leaves only user files', async () => {
    const root = project({ 'index.js': 'app\n' });
    await setup({ root, env: env(root), hosts: ['claude-code'], language: 'es' });
    const state = JSON.parse(readFileSync(join(root, '.foker/install/state.json'), 'utf8'));
    writeFileSync(join(root, '.foker/install/state.json'), JSON.stringify({ ...state, stage: 'started' }));
    expect((await setup({ root, env: env(root) })).recovered).toBe(true);
    const u = await uninstall({ root, env: env(root), purge: true });
    expect(u.kept).toEqual([]);
    expect(existsSync(join(root, 'index.js'))).toBe(true);
    expect(existsSync(join(root, '.claude'))).toBe(false);
    expect(existsSync(join(root, 'foker.config.yaml'))).toBe(false);
  });
  it('uninstall refuses projects it did not install and supports --dry-run', async () => {
    const root = project();
    await expect(uninstall({ root, env: env(root) })).rejects.toThrow(/no foker-install state/);
    await setup({ root, env: env(root), hosts: ['claude-code'], language: 'en' });
    const preview = await uninstall({ root, env: env(root), dryRun: true });
    expect(preview.removed.length).toBeGreaterThan(0);
    expect(existsSync(join(root, '.claude/settings.json'))).toBe(true);
    expect((await readState(root))?.stage).toBe('complete');
  });
  it('session repairs deleted managed files', async () => {
    const root = project();
    await setup({ root, env: env(root), hosts: ['claude-code'], language: 'en' });
    rmSync(join(root, '.claude/skills'), { recursive: true });
    expect((await session({ root, env: env(root) })).ran).toBe(true);
    expect(existsSync(join(root, '.claude/skills/debugging/SKILL.md'))).toBe(true);
  });
});
