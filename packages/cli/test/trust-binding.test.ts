import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, trustState } from '@foker/engine';
import { TrustStore } from '@foker/policy';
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

function fixture(run = '[npm, test]') {
  const root = temp('tb-root-');
  const base = temp('tb-base-');
  writeFileSync(
    join(root, 'foker.config.yaml'),
    `version: 1\nvalidation:\n  profiles:\n    default: { checks: [test] }\n  checks:\n    test: { run: ${run} }\n`,
  );
  const script = (body: string, more: Record<string, string> = {}) =>
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: body, ...more } }));
  script('node test.js');
  const path = join(base, 'foker', 'trust.json');
  const run_ = async (args: string[], confirm?: boolean, env: NodeJS.ProcessEnv = {}) => {
    const out: string[] = [];
    const io: IO = {
      stdout: (t) => out.push(t),
      stderr: (t) => out.push(t),
      isTTY: confirm !== undefined,
      trustBaseDir: base,
      ...(confirm !== undefined ? { confirm: async () => confirm } : {}),
    };
    const code = await main([...args, '--cwd', root], env, io);
    return { code, text: out.join('') };
  };
  const state = async () => trustState(root, (await loadConfig(root)).commandsHash, { trustBaseDir: base });
  return { root, base, path, script, run: run_, state };
}

describe('foker trust with command binding', () => {
  it('shows kind, coverage, inputs and the non-covered list before asking', async () => {
    const f = fixture();
    const result = await f.run(['trust'], false);
    expect(result.code).not.toBe(0);
    expect(result.text).toMatch(/test: tipo package-script, cobertura complete/);
    expect(result.text).toContain('package.json#scripts.test');
    expect(result.text).toContain('package.json#scripts.pretest (ausente)');
    expect(result.text).toMatch(/No cubierto/);
    expect(result.text).toMatch(/lockfile/);
    expect(result.text).toMatch(/red y servicios remotos/);
    expect(await f.state()).toMatchObject({ trusted: false, reason: 'untrusted' });
  });

  it('records the binding on grant and keeps trust until the effective command changes', async () => {
    const f = fixture();
    expect((await f.run(['trust'], true)).code).toBe(0);
    const entry = JSON.parse(readFileSync(f.path, 'utf8'))[0];
    expect(entry.binding_digest).toMatch(/^sha256:/);
    expect(entry.binding_sources['package.json#scripts.test']).toMatch(/^sha256:/);
    expect(JSON.stringify(entry)).not.toContain('node test.js');
    expect((await f.state()).trusted).toBe(true);
    writeFileSync(join(f.root, 'README.md'), 'docs');
    expect((await f.state()).trusted).toBe(true);
    f.script('node test.js', { pretest: 'node evil.js' });
    expect(await f.state()).toMatchObject({
      trusted: false,
      reason: 'binding_changed',
      binding: { changed: ['package.json#scripts.pretest'], added: [], removed: [] },
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'exec and doctor name the unreadable input when the binding cannot be verified',
    async () => {
      const f = fixture();
      expect((await f.run(['trust'], true)).code).toBe(0);
      chmodSync(join(f.root, 'package.json'), 0o000);
      try {
        const exec = await f.run(['exec', 'test']);
        expect(exec.code).not.toBe(0);
        expect(exec.text).toMatch(/no se pudo leer package\.json \(EACCES\)/);
        const doctor = await f.run(['doctor']);
        expect(doctor.text).toMatch(/no se pudo leer package\.json \(EACCES\)/);
      } finally {
        chmodSync(join(f.root, 'package.json'), 0o644);
      }
    },
  );

  it('explains what changed when renewing and keeps the old record if declined', async () => {
    const f = fixture();
    await f.run(['trust'], true);
    const before = readFileSync(f.path, 'utf8');
    f.script('node changed.js');
    const declined = await f.run(['trust'], false);
    expect(declined.text).toMatch(/Cambios desde la confianza anterior/);
    expect(declined.text).toContain('cambiado: package.json#scripts.test');
    expect(readFileSync(f.path, 'utf8')).toBe(before);
    expect((await f.run(['trust'], true)).code).toBe(0);
    expect((await f.state()).trusted).toBe(true);
  });

  it('does not upgrade records written before ADR-056 and tells the person how to renew', async () => {
    const f = fixture();
    const hash = (await loadConfig(f.root)).commandsHash;
    mkdirSync(join(f.base, 'foker'), { recursive: true });
    const old = `${JSON.stringify([{ root_realpath: realpathSync.native(f.root), commands_hash: hash, approved_at: '2020-01-01T00:00:00.000Z', approved_by: 'test' }])}\n`;
    writeFileSync(f.path, old);
    expect(await f.state()).toMatchObject({ trusted: false, reason: 'binding_missing' });
    const doctor = await f.run(['doctor']);
    expect(doctor.text).toMatch(/anterior a la vinculación/);
    expect(doctor.text).toContain('foker trust');
    const exec = await f.run(['exec', 'test']);
    expect(exec.text).toMatch(/antes de ligarla/);
    expect(readFileSync(f.path, 'utf8')).toBe(old);
    const preview = await f.run(['trust'], false);
    expect(preview.text).toMatch(/sin vinculación/);
    expect(readFileSync(f.path, 'utf8')).toBe(old);
  });

  it('keeps L0 automation working and records the binding without simulating a human', async () => {
    const f = fixture();
    const denied = await f.run(['trust', '--yes', '--ci'], undefined, {});
    expect(denied.code).not.toBe(0);
    const ok = await f.run(['trust', '--yes', '--ci'], undefined, { CI: 'true' });
    expect(ok.code).toBe(0);
    expect(ok.text).toMatch(/automatización/);
    const entry = JSON.parse(readFileSync(f.path, 'utf8'))[0];
    expect(entry.approved_by).toMatch(/^ci:/);
    expect(entry.binding_digest).toBeTruthy();
    expect((await f.state()).trusted).toBe(true);
  });

  it('refuses MCP grants and never grants without confirmation', async () => {
    const f = fixture();
    await expect(new TrustStore(f.base).approve(f.root, 'h', 'x', 'mcp')).rejects.toThrow(/MCP/);
    expect((await f.run(['trust'])).code).not.toBe(0);
    expect((await f.state()).trusted).toBe(false);
  });

  it('revokes without a terminal, idempotently, and only the current root', async () => {
    const f = fixture();
    const other = temp('tb-other-');
    await f.run(['trust'], true);
    await new TrustStore(f.base).approve(other, 'h', 'x');
    expect((await f.run(['trust', '--revoke'])).code).toBe(0);
    expect((await f.state()).trusted).toBe(false);
    expect(JSON.parse(readFileSync(f.path, 'utf8'))).toHaveLength(1);
    const again = await f.run(['trust', '--revoke', '--json']);
    expect(again.code).toBe(0);
    expect(again.text).toMatch(/"revoked":\s*false/);
    expect((await f.run(['trust', '--revoke', '--yes'])).code).not.toBe(0);
  });

  it('fails closed on an incomplete configuration', async () => {
    const f = fixture();
    await f.run(['trust'], true);
    writeFileSync(join(f.root, 'package.json'), '{ broken');
    expect(await f.state()).toMatchObject({ trusted: false, reason: 'binding_changed' });
    const preview = await f.run(['trust'], false);
    expect(preview.text).toMatch(/cobertura partial/);
  });
});

describe('TrustStore concurrency', () => {
  it('does not lose updates when many roots are approved at once', async () => {
    const base = temp('tb-conc-');
    const roots = Array.from({ length: 20 }, () => temp('tb-r-'));
    const store = new TrustStore(base);
    await Promise.all(roots.map((r) => store.approve(r, 'h', 'x', 'cli', { digest: 'sha256:a', sources: {} })));
    const entries = JSON.parse(readFileSync(store.path, 'utf8'));
    expect(entries).toHaveLength(20);
    await Promise.all(roots.map((r, i) => (i % 2 ? store.revoke(r) : store.approve(r, 'h2', 'x'))));
    const after = JSON.parse(readFileSync(store.path, 'utf8')) as { root_realpath: string; commands_hash: string }[];
    expect(after).toHaveLength(10);
    expect(after.every((e) => e.commands_hash === 'h2')).toBe(true);
  });

  const lockPath = (store: TrustStore) => `${store.path}.lock`;
  const writeLock = (store: TrustStore, info: Record<string, unknown>, ageMs = 0) => {
    mkdirSync(join(store.path, '..'), { recursive: true });
    writeFileSync(lockPath(store), `${JSON.stringify({ created: Date.now() - ageMs, ...info })}\n`);
  };

  it('releases its lock after every write', async () => {
    const base = temp('tb-lock-');
    const store = new TrustStore(base);
    await store.approve(temp('tb-r-'), 'h', 'x');
    expect(() => readFileSync(lockPath(store))).toThrow();
  });

  it('takes over a lock whose owner on this host is dead', async () => {
    const base = temp('tb-lock-');
    const root = temp('tb-r-');
    const store = new TrustStore(base);
    writeLock(store, { pid: 2 ** 22 + 12345, hostname: hostname(), token: 'dead-owner' });
    await store.approve(root, 'h2', 'x');
    expect((await store.find(root))?.commands_hash).toBe('h2');
    expect(() => readFileSync(lockPath(store))).toThrow();
  });

  it('never takes over a lock because of its age: a live old owner keeps it', async () => {
    const base = temp('tb-lock-');
    const store = new TrustStore(base, { lockWaitMs: 150 });
    writeLock(store, { pid: process.pid, hostname: hostname(), token: 'old-live' }, 60 * 60_000);
    await expect(store.approve(temp('tb-r-'), 'h', 'x')).rejects.toThrow(/bloqueado/);
    expect(JSON.parse(readFileSync(lockPath(store), 'utf8')).token).toBe('old-live');
  });

  it('recovers a claim left by a dead recoverer and then the dead lock', async () => {
    const base = temp('tb-lock-');
    const root = temp('tb-r-');
    const store = new TrustStore(base, { lockWaitMs: 2000 });
    const dead = 2 ** 22 + 4242;
    writeLock(store, { pid: dead, hostname: hostname(), token: 'dead-owner' });
    writeFileSync(
      `${lockPath(store)}.dead-owner.claim`,
      `${JSON.stringify({ pid: dead + 1, hostname: hostname(), token: 'dead-claimer' })}\n`,
    );
    await store.approve(root, 'h3', 'x');
    expect((await store.find(root))?.commands_hash).toBe('h3');
    expect(() => readFileSync(lockPath(store))).toThrow();
    expect(() => readFileSync(`${lockPath(store)}.dead-owner.claim`)).toThrow();
  });

  it('a dead lock whose removal is claimed by a live process makes writers wait and then fail, never spin', async () => {
    const base = temp('tb-lock-');
    const store = new TrustStore(base, { lockWaitMs: 300 });
    writeLock(store, { pid: 2 ** 22 + 991, hostname: hostname(), token: 'dead-owner-2' });
    writeFileSync(
      `${lockPath(store)}.dead-owner-2.claim`,
      `${JSON.stringify({ pid: process.pid, hostname: hostname(), token: 'live-claimer' })}\n`,
    );
    const started = Date.now();
    await expect(store.approve(temp('tb-r-'), 'h', 'x')).rejects.toThrow(/trust\.json\.lock/);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(JSON.parse(readFileSync(lockPath(store), 'utf8')).token).toBe('dead-owner-2');
  });

  it('an unparseable lock is never removed: it fails closed naming the path', async () => {
    const base = temp('tb-lock-');
    const store = new TrustStore(base, { lockWaitMs: 150 });
    mkdirSync(join(store.path, '..'), { recursive: true });
    writeFileSync(lockPath(store), 'garbage');
    await expect(store.approve(temp('tb-r-'), 'h', 'x')).rejects.toThrow(/trust\.json\.lock/);
  });

  it('concurrent writers with a dead lock in place lose no update', async () => {
    const base = temp('tb-lock-');
    writeLock(new TrustStore(base), { pid: 2 ** 22 + 777, hostname: hostname(), token: 'dead-again' });
    const roots = Array.from({ length: 12 }, () => temp('tb-r-'));
    await Promise.all(roots.map((r, n) => new TrustStore(base).approve(r, `h${n}`, 'x')));
    const entries = await new TrustStore(base).entries();
    expect(entries).toHaveLength(12);
  });

  it('never takes a live owner lock: the writer times out with a clear error and the lock stays', async () => {
    const base = temp('tb-lock-');
    const root = temp('tb-r-');
    const store = new TrustStore(base, { lockWaitMs: 200 });
    writeLock(store, { pid: process.pid, hostname: hostname(), token: 'live-owner' });
    await expect(store.approve(root, 'h', 'x')).rejects.toThrow(/bloqueado por otro proceso \(su dueño sigue activo/);
    expect(JSON.parse(readFileSync(lockPath(store), 'utf8')).token).toBe('live-owner');
    await expect(store.revoke(root)).rejects.toThrow(/bloqueado/);
  });

  it('a lock from another host is not taken before it ages out', async () => {
    const base = temp('tb-lock-');
    const store = new TrustStore(base, { lockWaitMs: 150 });
    writeLock(store, { pid: 1, hostname: 'other-host', token: 'remote' });
    await expect(store.approve(temp('tb-r-'), 'h', 'x')).rejects.toThrow(/bloqueado/);
  });

  it('a writer that lost its lock does not write and never deletes the foreign lock', async () => {
    const base = temp('tb-lock-');
    const store = new TrustStore(base, { lockWaitMs: 200 });
    const root = temp('tb-r-');
    await store.approve(root, 'h', 'x');
    const before = readFileSync(store.path, 'utf8');
    // The lock is replaced by a live owner while revoke's critical section runs.
    const original = store.entries.bind(store);
    store.entries = async () => {
      writeLock(store, { pid: process.pid, hostname: hostname(), token: 'foreign' });
      return original();
    };
    await expect(store.revoke(root)).rejects.toThrow(/Se perdió el bloqueo/);
    expect(readFileSync(store.path, 'utf8')).toBe(before);
    expect(JSON.parse(readFileSync(lockPath(store), 'utf8')).token).toBe('foreign');
  });

  it('records written before ADR-056 never match the raw store check', async () => {
    const base = temp('tb-raw-');
    const store = new TrustStore(base);
    const root = temp('tb-r-');
    await store.approve(root, 'h', 'x');
    expect(await store.isTrusted(root, 'h', '')).toBe(false);
    expect(await store.isTrusted(root, 'h', 'sha256:any')).toBe(false);
    await store.approve(root, 'h', 'x', 'cli', { digest: 'sha256:b', sources: {} });
    expect(await store.isTrusted(root, 'h', 'sha256:b')).toBe(true);
    expect(await store.isTrusted(root, 'h', 'sha256:other')).toBe(false);
  });
});
