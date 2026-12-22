/**
 * Issue #24 phase 2 · `foker approvals grant --bundle`: TTY-only confirmation, mandatory expiry and risks,
 * listing with remaining uses, revocation by bundle. Grants live in a temporary trust directory.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrantStore } from '@foker/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { type IO, main } from '../src/main.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

function setup() {
  const root = temp('apb-repo-');
  const base = temp('apb-base-');
  writeFileSync(join(root, 'foker.config.yaml'), 'version: 1\n');
  const run = async (argv: string[], opts: { tty?: boolean; answer?: boolean } = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    const io: IO = {
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      isTTY: opts.tty ?? false,
      trustBaseDir: base,
      confirm: async (m) => {
        asked.push(m);
        return opts.answer ?? false;
      },
    };
    const code = await main([...argv, '--json', '--cwd', root], {}, io);
    let payload: { data?: unknown; errors?: { message: string }[] } = {};
    try {
      payload = JSON.parse(out.join(''));
    } catch {}
    return { code, payload, asked, err: err.join('') };
  };
  return { root, base, run };
}

const bundle = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    entries: [
      {
        category: 'dependency_change',
        paths: ['package.json', 'pnpm-lock.yaml'],
        ttl: '7d',
        max_uses: 3,
        reason: 'deps',
        risks: 'manifest edits',
        ...over,
      },
      {
        category: 'approval_path',
        paths: ['docs/**'],
        ttl: '1d',
        reason: 'docs',
        risks: 'docs edits',
        exclusions: ['docs/secret.md'],
      },
    ],
  });
const list = async (s: ReturnType<typeof setup>) =>
  (await s.run(['approvals', 'list'])).payload.data as { id: string; bundle?: string; revoked_at: string | null }[];

describe('approvals grant --bundle', () => {
  it('non-TTY is refused: exit 6, nothing created, no prompt', async () => {
    const s = setup();
    const r = await s.run(['approvals', 'grant', '--bundle', bundle()], { tty: false, answer: true });
    expect(r.code).toBe(6);
    expect(r.asked).toEqual([]);
    expect(await list(s)).toEqual([]);
  });

  it('TTY with a negative answer creates nothing', async () => {
    const s = setup();
    const r = await s.run(['approvals', 'grant', '--bundle', bundle()], { tty: true, answer: false });
    expect(r.code).toBe(6);
    expect(r.asked).toHaveLength(1);
    expect(await list(s)).toEqual([]);
  });

  it('TTY confirmation creates one bundle with one confirmation, listed with uses, risks and exclusions', async () => {
    const s = setup();
    const r = await s.run(['approvals', 'grant', '--bundle', bundle()], { tty: true, answer: true });
    expect(r.code).toBe(0);
    expect(r.asked).toHaveLength(1);
    expect(r.err).toContain('riesgos: manifest edits');
    const grants = await list(s);
    expect(grants).toHaveLength(2);
    expect(new Set(grants.map((g) => g.bundle)).size).toBe(1);
    const human = await s.run(['approvals', 'list']);
    expect(JSON.stringify(human.payload.data)).toContain('docs/secret.md');
  });

  it('refuses universal globs, a missing ttl and missing risks', async () => {
    const s = setup();
    for (const over of [{ paths: ['**'] }, { ttl: undefined }, { risks: '' }, { paths: ['*/**'] }]) {
      const r = await s.run(['approvals', 'grant', '--bundle', bundle(over)], { tty: true, answer: true });
      expect(r.code).not.toBe(0);
    }
    expect(await list(s)).toEqual([]);
  });

  it('revoke accepts a bundle id and revokes every entry', async () => {
    const s = setup();
    await s.run(['approvals', 'grant', '--bundle', bundle()], { tty: true, answer: true });
    const id = (await list(s))[0]?.bundle as string;
    const r = await s.run(['approvals', 'revoke', id]);
    expect(r.code).toBe(0);
    expect((await list(s)).every((g) => g.revoked_at)).toBe(true);
  });

  it('propose with nothing pending is a read-only no-op', async () => {
    const s = setup();
    const r = await s.run(['approvals', 'propose']);
    expect(r.code).toBe(0);
    expect(await list(s)).toEqual([]);
  });
});

describe('agent sessions', () => {
  it('inside a known agent session no grant is offered for confirmation, even with a TTY', async () => {
    const root = temp('apb-agent-repo-');
    const base = temp('apb-agent-base-');
    writeFileSync(join(root, 'foker.config.yaml'), 'version: 1\n');
    for (const env of [{ CLAUDECODE: '1' }, { CODEX_THREAD_ID: 'thread-1' }, { FOKER_HOST_SESSION: 's-1' }]) {
      const asked: string[] = [];
      const io: IO = {
        stdout: () => {},
        stderr: () => {},
        isTTY: true,
        trustBaseDir: base,
        confirm: async (m) => {
          asked.push(m);
          return true;
        },
      };
      for (const argv of [
        ['approvals', 'grant', '--bundle', bundle()],
        ['approvals', 'grant', '--category', 'dependency_change', '--paths', 'package.json', '--reason', 'r'],
      ]) {
        const code = await main([...argv, '--json', '--cwd', root], env, io);
        expect(code).toBe(6);
      }
      expect(asked).toEqual([]);
    }
    expect(await new GrantStore(base).entries()).toEqual([]);
  });
});
