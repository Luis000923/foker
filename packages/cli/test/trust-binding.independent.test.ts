import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, trustState } from '@foker/engine';
import { TrustStore } from '@foker/policy';
import { afterEach, expect, it } from 'vitest';
import { type IO, main } from '../src/main.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'trust-binding-'));
  const base = mkdtempSync(join(tmpdir(), 'trust-base-'));
  dirs.push(root, base);
  writeFileSync(
    join(root, 'foker.config.yaml'),
    'version: 1\nvalidation:\n  profiles:\n    default: { checks: [test] }\n  checks:\n    test: { run: [npm, test] }\n',
  );
  const script = (body: string) =>
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: body } }));
  script('node test.js');
  const run = async (args: string[], confirm?: boolean) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: IO = {
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      isTTY: confirm !== undefined,
      trustBaseDir: base,
      ...(confirm !== undefined ? { confirm: async () => confirm } : {}),
    };
    const code = await main([...args, '--cwd', root], {}, io);
    return { code, text: out.join('') + err.join('') };
  };
  const state = async () => trustState(root, (await loadConfig(root)).commandsHash, { trustBaseDir: base });
  return { root, base, script, run, state, path: join(base, 'foker', 'trust.json') };
}
it('grants trust and detects changed script with an actionable explanation', async () => {
  const f = fixture();
  expect((await f.run(['trust'], true)).code).toBe(0);
  expect((await f.state()).trusted).toBe(true);
  f.script('node changed.js');
  expect(await f.state()).toMatchObject({
    trusted: false,
    reason: 'binding_changed',
    binding: { changed: ['package.json#scripts.test'] },
  });
  const doctor = await f.run(['doctor']);
  expect(doctor.text).toContain('package.json#scripts.test');
  expect(doctor.text).toContain('foker trust');
});
it('does not migrate legacy entries while checking', async () => {
  const f = fixture();
  const hash = (await loadConfig(f.root)).commandsHash;
  mkdirSync(join(f.base, 'foker'), { recursive: true });
  const old =
    JSON.stringify([
      {
        root_realpath: realpathSync.native(f.root),
        commands_hash: hash,
        approved_at: '2020-01-01T00:00:00.000Z',
        approved_by: 'test',
      },
    ]) + '\n';
  writeFileSync(f.path, old);
  expect(await f.state()).toMatchObject({ trusted: false, reason: 'binding_missing' });
  expect(readFileSync(f.path, 'utf8')).toBe(old);
});
it('shows changes before confirmation and declining preserves the record', async () => {
  const f = fixture();
  expect((await f.run(['trust'], true)).code).toBe(0);
  const before = readFileSync(f.path, 'utf8');
  f.script('node changed.js');
  const result = await f.run(['trust'], false);
  expect(result.text).toContain('package.json#scripts.test');
  expect(result.text).toMatch(/package-script/);
  expect(result.text).toMatch(/complete|partial/);
  expect(readFileSync(f.path, 'utf8')).toBe(before);
});
it('revokes idempotently', async () => {
  const f = fixture();
  await f.run(['trust'], true);
  expect((await f.run(['trust', '--revoke'])).code).toBe(0);
  expect((await f.state()).trusted).toBe(false);
  expect((await f.run(['trust', '--revoke'])).code).toBe(0);
});
it('refuses --yes without CI', async () => {
  const f = fixture();
  expect((await f.run(['trust', '--yes'])).code).not.toBe(0);
  expect((await f.state()).trusted).toBe(false);
});
it('rejects MCP grants', async () => {
  const f = fixture();
  await expect(new TrustStore(f.base).approve(f.root, 'hash', 'test', 'mcp')).rejects.toThrow();
});
it('keeps valid JSON under concurrent approvals and revocations', async () => {
  const f = fixture();
  const store = new TrustStore(f.base);
  await store.approve(f.root, 'hash', 'test');
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => (i % 2 ? store.revoke(f.root) : store.approve(f.root, 'hash', 'test'))),
  );
  expect(Array.isArray(JSON.parse(readFileSync(f.path, 'utf8')))).toBe(true);
});
