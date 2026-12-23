import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { session, setup, status, uninstall } from '../src/bootstrap.js';
import { installedHosts } from '../src/hosts.js';
import { nestedStart } from '../src/nested.js';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(PACKAGE, 'dist', 'bin.js');
const dirs: string[] = [];
function project(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'foker hooks ñ '));
  dirs.push(root);
  const manifest = JSON.stringify({ name: 'app', devDependencies: { '@foker/install': '*' } });
  for (const [path, content] of Object.entries({ 'package.json': manifest, ...files })) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const env = (root: string): NodeJS.ProcessEnv => ({
  PATH: process.env['PATH'],
  TMPDIR: process.env['TMPDIR'],
  XDG_CONFIG_HOME: join(root, '.cfg'),
  APPDATA: join(root, '.cfg'),
});
const json = (root: string, path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const ALL = ['antigravity', 'claude-code', 'codex', 'opencode'] as const;

describe('session hooks per host (#43)', () => {
  it('adds one hook per host that documents the event, keeps the user entries and never approves anything', async () => {
    const root = project({
      '.codex/hooks.json': JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] },
      }),
      '.agents/hooks.json': JSON.stringify({ mine: { Stop: [{ type: 'command', command: 'echo mine' }] } }),
    });
    const first = await setup({ root, env: env(root), hosts: [...ALL], language: 'en' });
    expect(first.warnings.join('\n')).toContain('/hooks');
    const codex = json(root, '.codex/hooks.json').hooks;
    expect(JSON.stringify(codex.SessionStart)).toContain('foker-install session --host codex');
    expect(JSON.stringify(codex.SessionStart)).toContain('echo mine');
    expect(codex.PreToolUse).toHaveLength(1);
    const agy = json(root, '.agents/hooks.json');
    expect(agy['foker-session'].SessionStart[0].command).toContain('session --host antigravity');
    expect(Object.keys(agy).sort()).toEqual(['foker-policy', 'foker-session', 'mine']);
    expect(JSON.stringify(codex)).not.toContain('trusted_hash');

    const report = await status({ root, env: env(root) });
    expect(report.session_hooks.map((h) => [h.host, h.installed])).toEqual([
      ['claude-code', true],
      ['codex', true],
      ['antigravity', true],
      ['opencode', true],
    ]);
    expect(report.session_hooks.find((h) => h.host === 'codex')?.approval).toContain('/hooks');
    expect(report.session_hooks.find((h) => h.host === 'opencode')?.approval).toBeUndefined();

    expect((await setup({ root, env: env(root) })).writes).toEqual([]);
    await uninstall({ root, env: env(root) });
    expect(readFileSync(join(root, '.codex/hooks.json'), 'utf8')).toContain('echo mine');
    expect(readFileSync(join(root, '.codex/hooks.json'), 'utf8')).not.toContain('foker');
    expect(Object.keys(json(root, '.agents/hooks.json'))).toEqual(['mine']);
  });

  it('keeps the cached session free of writes, under 500 tokens and without approval notes', async () => {
    const root = project();
    await setup({ root, env: env(root), hosts: [...ALL], language: 'en' });
    const first = await session({ root, env: env(root) });
    // About four characters per token: the block must stay far below 500 tokens.
    expect(first.context.length).toBeLessThan(1500);
    expect(first.context).not.toContain('/hooks');
    const before = statSync(join(root, '.foker/install/state.json')).mtimeMs;
    expect(await session({ root, env: env(root) })).toEqual({ context: first.context, ran: false });
    expect(statSync(join(root, '.foker/install/state.json')).mtimeMs).toBe(before);
  });

  it('refuses a hook file that is not a JSON object instead of rewriting it', async () => {
    for (const content of ['{ not json', '[1]', '{"hooks":{"SessionStart":{}}}']) {
      const root = project({ '.claude/settings.json': content });
      await expect(setup({ root, env: env(root), hosts: ['claude-code'], language: 'en' })).rejects.toThrow(
        /settings\.json/,
      );
      const after = readFileSync(join(root, '.claude/settings.json'), 'utf8');
      // `foker sync` may add its own keys to a valid object; the value it could not read is never replaced.
      if (content.includes('SessionStart')) expect(JSON.parse(after).hooks.SessionStart).toEqual({});
      else expect(after).toBe(content);
    }
  });

  it('adds a host later without prompts (#44)', async () => {
    const root = project();
    await setup({ root, env: env(root), hosts: ['codex'], language: 'en' });
    const later = await setup({
      root,
      env: env(root),
      hosts: ['opencode'],
      prompt: async () => {
        throw new Error('asked');
      },
    });
    expect(later.writes).toContain('opencode.json');
    expect(later.writes).toContain('.opencode/plugins/foker.js');
    expect(readFileSync(join(root, 'foker.config.yaml'), 'utf8')).toMatch(/codex[\s\S]*opencode/);
  });

  it('finds Antigravity by the name of its CLI as well (#44)', () => {
    const root = project({ 'bin/agy': '' });
    expect(installedHosts({ PATH: [join(root, 'bin')].join(delimiter) })).toEqual(['antigravity']);
  });
});

describe('starting below the project root (#47)', () => {
  it('names what Claude Code loses, and says nothing at the root or outside', () => {
    const root = project();
    expect(nestedStart(root, root)).toBeUndefined();
    expect(nestedStart(root, tmpdir())).toBeUndefined();
    const nested = nestedStart(root, join(root, 'packages', 'web'));
    expect(nested?.directory).toBe(join('packages', 'web'));
    expect(nested?.hosts['claude-code']).toContain(`open the agent at ${root}`);
  });

  it.skipIf(process.platform === 'win32')('resolves the hook executables from a nested directory', async () => {
    const root = project({ 'packages/web/package.json': '{"name":"web"}' });
    mkdirSync(join(root, 'node_modules', '@foker'), { recursive: true });
    mkdirSync(join(root, 'node_modules', '.bin'));
    symlinkSync(PACKAGE, join(root, 'node_modules', '@foker', 'install'), 'dir');
    symlinkSync(BIN, join(root, 'node_modules', '.bin', 'foker-install'));
    chmodSync(BIN, 0o755);
    await setup({ root, env: env(root), hosts: [...ALL], language: 'en' });
    const nested = join(root, 'packages', 'web');
    const run = (command: string, args: string[]) =>
      spawnSync(command, args, {
        cwd: nested,
        encoding: 'utf8',
        env: { ...env(root), CLAUDE_PROJECT_DIR: root },
        input: '{}',
        timeout: 60_000,
      });

    const claude = json(root, '.claude/settings.json').hooks.SessionStart[0].hooks[0];
    const fromClaude = run(
      claude.command,
      claude.args.map((a: string) => a.replace('${CLAUDE_PROJECT_DIR}', root)),
    );
    expect(fromClaude.stdout).toContain('is set up in this project');
    expect(fromClaude.stdout).not.toContain('below the project root');

    const fromCodex = run('sh', ['-c', json(root, '.codex/hooks.json').hooks.SessionStart[0].hooks[0].command]);
    expect(fromCodex.stdout).toContain('is set up in this project');
    expect(fromCodex.stdout).toContain('below the project root');

    const agy = json(root, '.agents/hooks.json')['foker-session'].SessionStart[0].command;
    const answer = JSON.parse(run('sh', ['-c', agy]).stdout);
    expect(answer.injectSteps[0].systemMessage.systemMessage).toContain('is set up in this project');
  });
});
