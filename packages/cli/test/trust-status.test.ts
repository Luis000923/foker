/**
 * One trust classification on every surface: Autofoker continuity (text and JSON), `foker doctor --json`,
 * MCP `foker_status`, plus the continuity line never showing the positive marker when trust is not in effect.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@foker/engine';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { stdioClient } from '../../mcp/test/stdio-client.js';
import { type IO, main } from '../src/main.js';

const dirs: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const canChmod = process.platform !== 'win32' && process.getuid?.() !== 0;
const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' });

function project(language: 'en' | 'es', checks = 'test: { run: [npm, test] }') {
  const root = temp('ts-root-');
  const base = temp('ts-base-');
  writeFileSync(
    join(root, 'foker.config.yaml'),
    `version: 1\nintegrations:\n  language: ${language}\nvalidation:\n  profiles:\n    default: { checks: [test] }\n  checks:\n    ${checks}\n`,
  );
  const script = (body: string) =>
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: body } }));
  script('node a.js');
  writeFileSync(join(root, '.gitignore'), '.foker/\n');
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  const run = async (args: string[], confirm?: boolean, json = false) => {
    const out: string[] = [];
    const io: IO = {
      stdout: (t) => out.push(t),
      stderr: (t) => out.push(t),
      isTTY: confirm !== undefined,
      trustBaseDir: base,
      ...(confirm !== undefined ? { confirm: async () => confirm } : {}),
    };
    const code = await main([...args, ...(json ? ['--json'] : []), '--cwd', root], {}, io);
    return { code, text: out.join('') };
  };
  const json = async (args: string[]) =>
    JSON.parse((await run(args, undefined, true)).text).data as Record<string, unknown>;
  const startRun = () => run(['autofoker', '--tasks', 'Build api', '--scope', 'src/**']);
  const continuityJson = async () =>
    ((await json(['autofoker', 'continuity']))['report'] as Record<string, unknown>)['trust_status'];
  const continuityTrusted = async () =>
    ((await json(['autofoker', 'continuity']))['report'] as Record<string, unknown>)['trusted'];
  const trustLine = async () =>
    (await run(['autofoker', 'continuity'])).text.split('\n').find((l) => /^\s*[✓✗] trust:/.test(l)) ?? '';
  const doctor = async () => (await json(['doctor']))['trust_status'];
  return {
    root,
    base,
    script,
    run,
    json,
    startRun,
    continuityJson,
    continuityTrusted,
    trustLine,
    doctor,
    trustJson: join(base, 'foker', 'trust.json'),
  };
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      chmodSync(join(d, 'package.json'), 0o644);
    } catch {}
    rmSync(d, { recursive: true, force: true });
  }
});

let mcp: Awaited<ReturnType<typeof stdioClient>> | undefined;
afterAll(async () => {
  await mcp?.close();
});

describe('trust status across surfaces', () => {
  async function agree(p: ReturnType<typeof project>, expected: string, positive: boolean) {
    expect(await p.continuityJson()).toBe(expected);
    expect(await p.doctor()).toBe(expected);
    // The boolean never contradicts the status (only trusted / not_applicable are positive).
    expect(await p.continuityTrusted()).toBe(positive);
    const line = await p.trustLine();
    expect(line.startsWith('  ✓'), line).toBe(positive);
    expect(line.startsWith('  ✗'), line).toBe(!positive);
    return line;
  }

  it('missing, then trusted, then missing again after --revoke', async () => {
    const p = project('en');
    await p.startRun();
    expect(await agree(p, 'missing', false)).toMatch(/No trust/);
    expect((await p.run(['trust'], true)).code).toBe(0);
    expect(await agree(p, 'trusted', true)).toMatch(/Trust in effect/);
    expect((await p.run(['trust', '--revoke'])).code).toBe(0);
    await agree(p, 'missing', false);
  });

  it('binding_changed names what changed', async () => {
    const p = project('en');
    await p.startRun();
    await p.run(['trust'], true);
    p.script('node evil.js');
    expect(await agree(p, 'binding_changed', false)).toContain('package.json#scripts.test');
  });

  it('binding_missing for a record written before the binding existed, which is left untouched', async () => {
    const p = project('en');
    await p.startRun();
    mkdirSync(join(p.base, 'foker'), { recursive: true });
    const old = `${JSON.stringify([{ root_realpath: realpathSync.native(p.root), commands_hash: (await loadConfig(p.root)).commandsHash, approved_at: '2020-01-01T00:00:00.000Z', approved_by: 'x' }])}\n`;
    writeFileSync(p.trustJson, old);
    expect(await agree(p, 'binding_missing', false)).toMatch(/predates the binding/);
    expect(readFileSync(p.trustJson, 'utf8')).toBe(old);
  });

  it.skipIf(!canChmod)('binding_unverifiable when an input cannot be read', async () => {
    const p = project('en');
    await p.startRun();
    await p.run(['trust'], true);
    chmodSync(join(p.root, 'package.json'), 0o000);
    expect(await agree(p, 'binding_unverifiable', false)).toMatch(/package\.json/);
  });

  it('not_applicable when there are no commands to trust', async () => {
    const p = project('en', 'test: { builtin: static-security }');
    await p.startRun();
    expect(await agree(p, 'not_applicable', true)).toMatch(/Not applicable/);
  });

  it('invalid, never null or positive, when the configuration cannot be evaluated', async () => {
    const p = project('en');
    await p.startRun();
    writeFileSync(join(p.root, 'foker.config.yaml'), 'version: [unclosed\n');
    expect(await p.continuityJson()).toBe('invalid');
    expect(await p.continuityTrusted()).toBe(false);
    expect((await p.trustLine()).startsWith('  ✗')).toBe(true);
  });

  it('shows the same states in Spanish', async () => {
    const p = project('es');
    await p.startRun();
    expect(await p.trustLine()).toMatch(/^ {2}✗ trust: Sin confianza/);
    await p.run(['trust'], true);
    expect(await p.trustLine()).toMatch(/^ {2}✓ trust: Confianza vigente/);
    p.script('node evil.js');
    expect(await p.trustLine()).toMatch(/^ {2}✗ trust: Cambió la definición/);
  });

  it('reports trust even before any Autofoker run exists', async () => {
    const p = project('en');
    expect(await p.continuityJson()).toBe('missing');
  });

  it('MCP foker_status reports the same status and never the positive flag when untrusted', async () => {
    const p = project('en');
    const env = { ...process.env, XDG_CONFIG_HOME: p.base, APPDATA: p.base };
    mcp = await stdioClient(
      [fileURLToPath(new URL('../dist/bin.js', import.meta.url)), 'mcp', '--root', p.root],
      p.root,
      env,
    );
    const status = async () =>
      (await mcp?.call('foker_status', {}))?.structuredContent as { trust: string; trust_status: string };
    expect(await status()).toMatchObject({ trust: 'untrusted', trust_status: 'missing' });
    await p.run(['trust'], true);
    expect(await status()).toMatchObject({ trust: 'trusted', trust_status: 'trusted' });
    p.script('node evil.js');
    expect(await status()).toMatchObject({ trust: 'untrusted', trust_status: 'binding_changed' });
    await mcp.close();
    mcp = undefined;
  }, 60_000);

  it('MCP foker_status never contradicts itself when there are no commands to authorize', async () => {
    const p = project('en', 'test: { builtin: static-security }');
    const env = { ...process.env, XDG_CONFIG_HOME: p.base, APPDATA: p.base };
    mcp = await stdioClient(
      [fileURLToPath(new URL('../dist/bin.js', import.meta.url)), 'mcp', '--root', p.root],
      p.root,
      env,
    );
    const data = (await mcp.call('foker_status', {}))?.structuredContent as { trust: string; trust_status: string };
    expect(data).toMatchObject({ trust: 'trusted', trust_status: 'not_applicable' });
    await mcp.close();
    mcp = undefined;
  }, 60_000);
});
