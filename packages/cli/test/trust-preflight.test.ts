/** FKR-POL-010 preflight on `task begin` and `foker doctor`: informs, never grants, never blocks begin. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type IO, main } from '../src/main.js';

const dirs: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function project(language: 'en' | 'es' = 'en') {
  const root = temp('tp-root-');
  const base = temp('tp-base-');
  writeFileSync(
    join(root, 'foker.config.yaml'),
    `version: 1\nintegrations:\n  language: ${language}\nvalidation:\n  profiles:\n    default: { checks: [test] }\n  checks:\n    test: { run: [npm, test] }\n`,
  );
  const script = (body: string) =>
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: body } }));
  script('node a.js');
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, '.gitignore'), '.foker/\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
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
    return { code, out: out.join(''), err: err.join('') };
  };
  return { root, base, script, run };
}

describe('task begin trust preflight', () => {
  it('begins without trust, warns on every begin, keeps the store untouched and tracks the commands', async () => {
    const p = project();
    const first = await p.run(['task', 'begin', 'work', '--scope', 'a.ts', '--json']);
    expect(first.code).toBe(0);
    const data = JSON.parse(first.out).data;
    expect(data.trust_preflight).toMatchObject({ state: 'missing', human_required: true, fix: 'foker trust' });
    expect(data.trust_preflight.notice).toContain('foker trust');
    expect(JSON.parse(first.out).warnings.map((w: { code: string }) => w.code)).toContain('FKR-POL-010');
    expect(existsSync(join(p.base, 'foker', 'trust.json'))).toBe(false);

    const second = await p.run(['task', 'begin', 'other', '--scope', 'a.ts', '--json']);
    const again = JSON.parse(second.out);
    expect(again.data.trust_preflight).toMatchObject({ state: 'missing', notice: data.trust_preflight.notice });
    expect(again.warnings.map((w: { code: string }) => w.code)).toContain('FKR-POL-010');

    p.script('node changed.js');
    const third = JSON.parse((await p.run(['task', 'begin', 'third', '--scope', 'a.ts', '--json'])).out);
    expect(third.data.trust_preflight.fingerprint).not.toBe(data.trust_preflight.fingerprint);
    // Without a previous record the state is still `missing`, and the fingerprint tracks the commands hash.
    expect(third.data.trust_preflight.notice).toContain('foker trust');
    expect(existsSync(join(p.base, 'foker', 'trust.json'))).toBe(false);
  });

  it('human output carries the warning in the configured language', async () => {
    const p = project('es');
    const { out, err } = await p.run(['task', 'begin', 'work', '--scope', 'a.ts']);
    expect(out + err).toMatch(/Confianza pendiente/);
  });
});

describe('doctor trust check', () => {
  it('reports pending trust with fix and the renewal reason, then the changed commands', async () => {
    const p = project();
    const missing = JSON.parse((await p.run(['doctor', '--json'])).out).data.checks.find(
      (c: { id: string }) => c.id === 'trust',
    );
    expect(missing).toMatchObject({
      status: 'warn',
      trust_status: 'missing',
      fix: 'foker trust',
      human_required: true,
    });
    expect(existsSync(join(p.base, 'foker', 'trust.json'))).toBe(false);

    await p.run(['trust'], true);
    p.script('node evil.js');
    const stale = JSON.parse((await p.run(['doctor', '--json'])).out).data.checks.find(
      (c: { id: string }) => c.id === 'trust',
    );
    expect(stale).toMatchObject({ trust_status: 'binding_changed', human_required: true });
    expect(stale.renewal_needed_for.join()).toContain('package.json#scripts.test');
    expect(stale.message).toContain('package.json#scripts.test');
  });
});

describe('submit without trust (regression guard)', () => {
  it('stays BLOCKED with FKR-POL-010 and unblock still requires a person', async () => {
    const p = project();
    const begun = JSON.parse((await p.run(['task', 'begin', 'work', '--scope', 'a.ts', '--json'])).out).data;
    writeFileSync(join(p.root, 'a.ts'), 'export const a = 2;\n');
    const sub = await p.run(['task', 'submit', begun.task_id, '--json']);
    expect(JSON.parse(sub.out).data.state).toBe('BLOCKED');
    expect(sub.out).toContain('FKR-POL-010');
    const unblock = await p.run(['task', 'unblock', begun.task_id, '--json']);
    expect(unblock.code).not.toBe(0);
    expect(JSON.parse((await p.run(['task', 'status', begun.task_id, '--json'])).out).data.state).toBe('BLOCKED');
  });
});
