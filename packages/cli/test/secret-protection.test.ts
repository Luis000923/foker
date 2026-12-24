/** `foker doctor` secret protection section (issue #24): every state, on synthetic projects only. */
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { versionInfo } from '@foker/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { SecretProtection } from '../src/commands/secret-protection.js';
import { type IO, main } from '../src/main.js';

// biome-ignore lint/suspicious/noExplicitAny: host settings edited freely by the test
type Doc = any;
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const win = process.platform === 'win32';

async function put(root: string, path: string, content: string) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

async function project(targets = ['claude-code', 'codex', 'antigravity', 'opencode'], policy = '', language = 'en') {
  const root = await mkdtemp(join(tmpdir(), 'foker-protect-'));
  const base = await mkdtemp(join(tmpdir(), 'foker-protect-base-'));
  const bin = await mkdtemp(join(tmpdir(), 'foker-protect-bin-'));
  dirs.push(root, base, bin);
  await put(bin, win ? 'npx.cmd' : 'npx', '');
  await put(bin, win ? 'node.exe' : 'node', '');
  await put(
    root,
    'foker.config.yaml',
    `version: 1\nintegrations:\n  language: ${language}\n  targets: [${targets.join(', ')}]\n${policy}`,
  );
  const run = async (args: string[]) => {
    const out: string[] = [];
    const io: IO = { stdout: (t) => out.push(t), stderr: (t) => out.push(t), isTTY: false, trustBaseDir: base };
    const code = await main([...args, '--cwd', root], { PATH: bin }, io);
    return { code, text: out.join('') };
  };
  const report = async () =>
    JSON.parse((await run(['doctor', '--json'])).text).data.secret_protection as SecretProtection;
  const host = async (name: string, id = 'tool-hook') =>
    (await report()).hosts.find((h) => h.host === name)?.mechanisms.find((m) => m.id === id);
  const general = async (id: string) => (await report()).mechanisms.find((m) => m.id === id);
  const install = async (version = versionInfo().coreVersion) => {
    await put(root, 'node_modules/@foker/cli/package.json', JSON.stringify({ version }));
    await put(root, 'node_modules/@foker/cli/dist/bin.js', '');
    await put(root, 'node_modules/.bin/foker', '');
  };
  const sync = async () => expect((await run(['sync'])).code).toBe(0);
  const edit = async (path: string, change: (doc: Doc) => void) => {
    const doc = JSON.parse(await readFile(join(root, path), 'utf8'));
    change(doc);
    await put(root, path, JSON.stringify(doc));
  };
  return { root, base, bin, run, report, host, general, install, sync, edit };
}

const HOSTS = ['claude-code', 'codex', 'antigravity', 'opencode'];

describe('doctor: secret protection', () => {
  it('not synced: every hook is inactive with the sync command', async () => {
    const p = await project();
    await p.install();
    for (const name of HOSTS)
      expect(await p.host(name)).toMatchObject({ state: 'inactive', fix: expect.stringContaining('foker sync') });
  });

  it('synced and installed: approval hosts are unknown, never active; OpenCode is active', async () => {
    const p = await project();
    await p.install();
    await p.sync();
    for (const name of ['claude-code', 'codex', 'antigravity']) expect((await p.host(name))?.state).toBe('unknown');
    expect((await p.host('opencode'))?.state).toBe('active');
    // Settings Foker does not read can cancel a deny rule: complete rules are not reported as active.
    expect((await p.host('opencode', 'read-deny'))?.state).toBe('unknown');
    expect((await p.host('claude-code', 'read-deny'))?.state).toBe('unknown');
  });

  it('missing, different or partial foker binary', async () => {
    const p = await project(['codex', 'opencode']);
    await p.sync();
    expect((await p.host('codex'))?.state).toBe('inactive');
    expect((await p.host('opencode'))?.state).toBe('inactive');
    await put(p.bin, win ? 'foker.cmd' : 'foker', '');
    expect((await p.host('codex'))?.state).toBe('unknown');
    expect((await p.host('opencode'))?.state).toBe('inactive');
    await p.install('0.0.1');
    expect(await p.host('codex')).toMatchObject({ state: 'incomplete', reason: expect.stringContaining('0.0.1') });
    await rm(join(p.root, 'node_modules/@foker'), { recursive: true });
    expect(await p.host('codex')).toMatchObject({ state: 'incomplete', reason: expect.stringContaining('belong') });
    await rm(join(p.bin, win ? 'npx.cmd' : 'npx'));
    expect(await p.host('codex')).toMatchObject({ state: 'inactive', reason: expect.stringContaining('npx') });
  });

  it('edited command, narrowed matcher, extra options and disabled hooks', async () => {
    const p = await project(['claude-code', 'codex']);
    await p.install();
    await p.sync();
    await p.edit('.codex/hooks.json', (d) => {
      d.hooks.PreToolUse[0].matcher = 'Bash';
    });
    expect(await p.host('codex')).toMatchObject({ state: 'incomplete', reason: expect.stringContaining('view_image') });
    await p.edit('.codex/hooks.json', (d) => {
      d.hooks.PreToolUse[0].matcher = '*';
      d.hooks.PreToolUse[0].hooks[0].async = true;
    });
    expect(await p.host('codex')).toMatchObject({ state: 'unknown', reason: expect.stringContaining('async') });
    await p.edit('.codex/hooks.json', (d) => {
      d.hooks.PreToolUse[0].hooks[0].command += ' || true';
    });
    expect(await p.host('codex')).toMatchObject({
      state: 'incomplete',
      reason: expect.stringContaining('not the one'),
    });
    await put(p.root, '.codex/hooks.json', '{');
    expect((await p.host('codex'))?.state).toBe('incomplete');

    await put(p.root, '.claude/settings.local.json', '{"disableAllHooks": true}');
    expect(await p.host('claude-code')).toMatchObject({
      state: 'inactive',
      reason: expect.stringContaining('disableAllHooks'),
    });
  });

  it('partial read deny rules and a later allow', async () => {
    const p = await project(['claude-code', 'opencode']);
    await p.install();
    await p.sync();
    await p.edit('.claude/settings.json', (d) => {
      d.permissions.deny = d.permissions.deny.slice(1);
    });
    expect((await p.host('claude-code', 'read-deny'))?.state).toBe('incomplete');
    await p.edit('opencode.json', (d) => {
      d.permission.read['*'] = 'allow';
    });
    expect((await p.host('opencode', 'read-deny'))?.state).toBe('incomplete');
    await put(p.root, '.opencode/plugins/foker.js', 'export default {};\n');
    expect((await p.host('opencode'))?.state).toBe('incomplete');
  });

  it('OpenCode plugin without node on PATH is not active', async () => {
    const p = await project(['opencode']);
    await p.install();
    await p.sync();
    await rm(join(p.bin, win ? 'node.exe' : 'node'));
    expect(await p.host('opencode')).toMatchObject({ state: 'inactive', reason: expect.stringContaining('node') });
  });

  it('OpenCode rules that override the denial are incomplete', async () => {
    const p = await project(['opencode']);
    await p.sync();
    const original = await readFile(join(p.root, 'opencode.json'), 'utf8');
    const state = async (change: (doc: Doc) => void) => {
      await put(p.root, 'opencode.json', original);
      await p.edit('opencode.json', change);
      return (await p.host('opencode', 'read-deny'))?.state;
    };
    for (const change of [
      (d: Doc) => {
        d.permission.read['*'] = 'ask';
      },
      (d: Doc) => {
        d.permission['*'] = 'allow';
      },
      (d: Doc) => {
        d.agent = { build: { permission: { read: 'allow' } } };
      },
      (d: Doc) => {
        d.agent = { build: { tools: { read: true } } };
      },
    ])
      expect(await state(change)).toBe('incomplete');
    expect(
      await state((d) => {
        d.permission.read['notes.txt'] = 'deny';
      }),
    ).toBe('unknown');
    await put(p.root, '.opencode/agents/reader.md', '---\npermission:\n  read: allow\n---\nbody\n');
    expect(await p.host('opencode', 'read-deny')).toMatchObject({
      state: 'incomplete',
      reason: expect.stringContaining('reader.md'),
    });
  });

  it('a hand-edited rule suggests correcting it, or --force with its effect', async () => {
    const p = await project(['opencode']);
    await p.sync();
    await p.edit('opencode.json', (d) => {
      d.permission.read['.env'] = 'allow';
    });
    expect((await p.host('opencode', 'read-deny'))?.fix).toMatch(/--force, which overwrites/);
  });

  it('never prints an edited hook command', async () => {
    const p = await project(['codex']);
    await p.sync();
    await p.edit('.codex/hooks.json', (d) => {
      d.hooks.PreToolUse[0].hooks[0].command += ' --marker-value-123';
    });
    expect((await p.run(['doctor', '--json'])).text).not.toContain('marker-value-123');
  });

  it('with no host, the policy is not reported as active', async () => {
    const p = await project([]);
    for (const id of ['secret_globs', 'protected_paths']) expect((await p.general(id))?.state).toBe('inactive');
    const checks = JSON.parse((await p.run(['doctor', '--json'])).text).data.checks;
    expect(checks.find((c: Doc) => c.id === 'secret-protection').status).toBe('warn');
  });

  it('a settings path that cannot be read as a file is unknown, not missing', async () => {
    const p = await project(['codex']);
    await mkdir(join(p.root, '.codex/hooks.json'), { recursive: true });
    expect((await p.host('codex'))?.state).toBe('unknown');
  });

  it.skipIf(win)('linked state is unknown', async () => {
    const p = await project(['codex']);
    const elsewhere = await mkdtemp(join(tmpdir(), 'foker-protect-link-'));
    dirs.push(elsewhere);
    await chmod(elsewhere, 0o755);
    await symlink(elsewhere, join(p.root, '.foker'));
    expect((await p.general('state-permissions'))?.state).toBe('unknown');
    await put(elsewhere, 'trust.json', '[]');
    await mkdir(join(p.base, 'foker'), { recursive: true, mode: 0o700 });
    await symlink(join(elsewhere, 'trust.json'), join(p.base, 'foker/trust.json'));
    expect((await p.general('approval-permissions'))?.state).toBe('unknown');
  });

  it('weakened policy', async () => {
    const full = await project(['codex']);
    expect((await full.general('secret_globs'))?.state).toBe('active');
    const narrow = await project(
      ['codex'],
      "policy:\n  overrides:\n    - justification: synthetic test of a narrower policy\n      remove_secret_globs: ['.env']\n      remove_protected_paths: ['.git/**']\n",
    );
    expect(await narrow.general('secret_globs')).toMatchObject({
      state: 'incomplete',
      reason: expect.stringContaining('.env'),
    });
    expect((await narrow.general('protected_paths'))?.state).toBe('incomplete');
  });

  it('invalid configuration: hooks keep the defaults only, policy unknown, doctor fails as before', async () => {
    const p = await project(['codex']);
    await p.sync();
    await put(p.root, 'foker.config.yaml', 'version: 7\n');
    const result = await p.run(['doctor', '--json']);
    expect(result.code).toBe(1);
    expect((await p.host('codex'))?.state).toBe('inactive');
    expect((await p.general('secret_globs'))?.state).toBe('unknown');
    await p.install();
    expect(await p.host('codex')).toMatchObject({
      state: 'incomplete',
      reason: expect.stringContaining('foker.config.yaml'),
    });
  });

  it.skipIf(win)('state and approval files open to other users', async () => {
    const p = await project(['codex']);
    await mkdir(join(p.root, '.foker'), { mode: 0o700 });
    await put(p.root, '.foker/report.json', '{}');
    expect((await p.general('state-permissions'))?.state).toBe('active');
    await chmod(join(p.root, '.foker'), 0o755);
    await chmod(join(p.root, '.foker/report.json'), 0o644);
    expect(await p.general('state-permissions')).toMatchObject({
      state: 'incomplete',
      fix: "chmod -R go-rwx '.foker'",
    });
    await put(p.base, 'foker/trust.json', '[]');
    await chmod(join(p.base, 'foker/trust.json'), 0o644);
    expect((await p.general('approval-permissions'))?.state).toBe('incomplete');
  });

  it.runIf(win)('permissions are not checked on Windows', async () => {
    const p = await project(['codex']);
    expect((await p.general('state-permissions'))?.state).toBe('unknown');
  });

  it('human output in both languages, warnings only, no guarantee wording', async () => {
    const english = await project(['codex']);
    const es = await project(['codex'], '', 'es');
    const out = await english.run(['doctor']);
    expect(out.text).toContain('not isolation');
    expect(out.text).toContain('INACTIVE tool-hook');
    expect(out.text).toContain('Devin');
    const spanish = await es.run(['doctor']);
    expect(spanish.text).toContain('no son aislamiento');
    expect(spanish.text).toContain('INACTIVO tool-hook');
    for (const text of [out.text, spanish.text])
      expect(text.slice(text.indexOf('heur'))).not.toMatch(/\b(secure|protected|seguro|protegid[oa]s?)\b/i);
  });
});
