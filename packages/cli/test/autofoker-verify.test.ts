/**
 * ADF-036 · `foker autofoker verify <id>` on a done item: intact evidence that is still current exits 0,
 * intact evidence that is no longer current exits 1 with the "not current" line. Real git repo, no network.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { reconcile } from '@foker/autofoker';
import { loadConfig, submitTask, TrustStore } from '@foker/engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type IO, main } from '../src/main.js';

let root: string;
let trustDir: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' }).trim();
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const commit = (message: string) => {
  git('add', '-A');
  git('commit', '-qm', message);
};

async function foker(...argv: string[]) {
  const chunks: string[] = [];
  const io: IO = {
    stdout: (t) => chunks.push(t),
    stderr: () => {},
    isTTY: false,
    prompt: async () => '',
    confirm: async () => false,
    trustBaseDir: trustDir,
  };
  const code = await main([...argv, '--json', '--cwd', root], {}, io);
  // biome-ignore lint/suspicious/noExplicitAny: CLI JSON payload asserted structurally.
  const out = JSON.parse(chunks.join('')) as { data: Record<string, any> };
  return { code, out };
}

/** Human (non-JSON) output of the same command. */
async function human(...argv: string[]) {
  const chunks: string[] = [];
  const io: IO = {
    stdout: (t) => chunks.push(t),
    stderr: (t) => chunks.push(t),
    isTTY: false,
    prompt: async () => '',
    confirm: async () => false,
    trustBaseDir: trustDir,
  };
  const code = await main([...argv, '--cwd', root], {}, io);
  return { code, text: chunks.join('') };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'foker-cli-verify-'));
  trustDir = mkdtempSync(join(tmpdir(), 'foker-cli-verify-trust-'));
  write('package.json', JSON.stringify({ name: 'demo-app', private: true }));
  write(
    'foker.config.yaml',
    'version: 1\nintegrations:\n  language: en\nvalidation:\n  profiles:\n    default: {checks: [security]}\n  checks:\n    security: {builtin: static-security}\n',
  );
  write('.gitignore', '.foker/\n');
  git('init', '-q');
  commit('base');
  await new TrustStore(trustDir).approve(root, (await loadConfig(root)).commandsHash, 'test');
  expect((await foker('autofoker', '--tasks', 'Build src', '--scope', 'src/**', '--host', 'claude-code')).code).toBe(0);
  const claim = await foker('autofoker', 'claim', 'U01', '--host', 'claude-code');
  expect(claim.code).toBe(0);
  write('src/a.ts', 'export const a = 1;\n');
  expect((await submitTask(root, claim.out.data['task_id'], { trustBaseDir: trustDir })).state).toBe('COMPLETED');
  commit('work');
  await reconcile(root, { authzBaseDir: trustDir });
}, 120_000);
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(trustDir, { recursive: true, force: true });
});

describe('autofoker verify', () => {
  it('unrelated docs commit: exit 0 and the independent-changes line', async () => {
    write('docs/x.md', '# later\n');
    commit('docs');
    const r = await foker('autofoker', 'verify', 'U01');
    expect(r.code).toBe(0);
    expect(r.out.data['currency']).toBe('current_independent');
    expect(r.out.data['evidence_stale']).toBe(false);
    const h = await human('autofoker', 'verify', 'U01');
    expect(h.code).toBe(0);
    expect(h.text).toContain('U01: evidence intact and current: later changes are independent (docs/x.md)');
  }, 120_000);

  it('commit inside the scope: exit 1 and the not-current line', async () => {
    write('src/a.ts', 'export const a = 2;\n');
    commit('edit');
    const r = await foker('autofoker', 'verify', 'U01');
    expect(r.code).toBe(1);
    expect(r.out.data['currency']).toBe('revalidation_required');
    expect(r.out.data['evidence_stale']).toBe(true);
    const h = await human('autofoker', 'verify', 'U01');
    expect(h.code).toBe(1);
    expect(h.text).toContain('historical evidence intact (ok) but not current: validate again (');
    expect(h.text).toContain('related_files_changed');
  }, 120_000);
});
