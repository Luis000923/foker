import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireLock,
  type LockOwner,
  pidReused,
  publishLock,
  readLockOwner,
  reclaim,
  removeAbandonedLockFiles,
} from '../src/tasks/storage.js';

/** Issue #65: a contender with an outdated view of the lock must never disturb the lock of a live process. */
describe('reclaiming the lock of an ended process', () => {
  let dir: string;
  let path: string;
  /** The owner a process that has already ended would have written. */
  let dead: LockOwner;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'foker-reclaim-'));
    path = join(dir, 'x.lock');
    const held = await acquireLock(join(dir, 'model.lock'));
    await held.release();
    const pid = spawnSync(process.execPath, ['-e', '']).pid;
    dead = { ...held.owner, token: 'dead', pid, start_time: null };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('never moves a live lock taken after the view was read', async () => {
    const held = await acquireLock(path);
    let missing = 0;
    let done = false;
    const watch = (async () => {
      while (!done) {
        if (!existsSync(path)) missing++;
        await new Promise((r) => setImmediate(r));
      }
    })();
    for (let i = 0; i < 100; i++) expect(await reclaim(path, dead)).toBe(false);
    done = true;
    await watch;
    expect(missing).toBe(0);
    expect(await readLockOwner(path)).toEqual(held.owner);
    await held.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('without hard links the lock is still taken by one process only', async () => {
    const temporary = join(dir, 'temporary');
    writeFileSync(temporary, JSON.stringify(dead));
    const link = () => Promise.reject(Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' }));
    await publishLock(temporary, path, link);
    expect(await readLockOwner(path)).toEqual(dead);
    await expect(publishLock(temporary, path, link)).rejects.toMatchObject({ code: 'EEXIST' });
    const refused = () => Promise.reject(Object.assign(new Error('EINVAL'), { code: 'EINVAL' }));
    await expect(publishLock(temporary, join(dir, 'other'), refused)).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('removes what ended processes left around the lock and nothing of a live one', async () => {
    const live = { ...dead, pid: process.pid };
    const id = '01234567-89ab-cdef-0123-456789abcde';
    const hex = '0123456789abcdef0123456789abcde';
    const files: [string, string, boolean][] = [
      [`x.lock.${id}0.tmp`, JSON.stringify(dead), false],
      [`x.lock.${id}1.tmp`, JSON.stringify(live), true],
      [`x.lock.${id}2.tmp`, '', true], // still being written
      [`x.lock.reclaim.${hex}0`, JSON.stringify(dead), false],
      [`x.lock.reclaim.${hex}1`, JSON.stringify(live), true],
      [`x.lock.reclaim.${hex}0.${id}3.tmp`, JSON.stringify(dead), false],
      ['x.lock.notes', JSON.stringify(dead), true],
      ['x.lock', JSON.stringify(dead), true], // the lock itself is taken with `acquireLock`
    ];
    for (const [name, text] of files) writeFileSync(join(dir, name), text);
    await removeAbandonedLockFiles(path);
    const kept = files.filter(([, , keep]) => keep).map(([name]) => name);
    expect(readdirSync(dir).sort()).toEqual(kept.sort());
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(dir, `x.lock.${id}2.tmp`), old, old);
    await removeAbandonedLockFiles(path);
    expect(existsSync(join(dir, `x.lock.${id}2.tmp`))).toBe(false);
  });

  it('lets exactly one contender remove it', async () => {
    writeFileSync(path, JSON.stringify(dead));
    const results = await Promise.all(Array.from({ length: 12 }, () => reclaim(path, dead)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(readdirSync(dir)).toEqual([]);
  });

  /** Ends while it is removing the lock, holding the right to do so. */
  const endWhileReclaiming = () => {
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'await (await import(process.argv[1])).acquireLock(process.argv[2]);',
        new URL('../dist/tasks/storage.js', import.meta.url).href,
        path,
      ],
      { env: { ...process.env, FOKER_FAULT_INJECT: 'lock.reclaim' } },
    );
    expect(child.status).not.toBe(0);
  };
  const rights = () => readdirSync(dir).filter((f) => f.includes('.reclaim.') && !f.endsWith('.tmp'));

  it('recovers after several processes ended while removing it, without longer and longer names', async () => {
    writeFileSync(path, JSON.stringify(dead));
    for (let i = 0; i < 6; i++) endWhileReclaiming();
    expect(new Set(rights().map((f) => f.length)).size).toBe(1);
    const held = await acquireLock(path);
    expect(held.recovered).toBe(true);
    await held.release();
    // Only the temporary files of the killed processes remain.
    expect(readdirSync(dir).filter((f) => !f.endsWith('.tmp'))).toEqual([]);
  });

  it('recovers in a single attempt when the right was left behind', async () => {
    writeFileSync(path, JSON.stringify(dead));
    endWhileReclaiming();
    expect(rights()).toHaveLength(1);
    await (await acquireLock(path, { waitMs: 0 })).release();
    expect(rights()).toEqual([]);
  });

  it('respects the right of a live process and names the files to check', async () => {
    writeFileSync(path, JSON.stringify(dead));
    endWhileReclaiming();
    const right = join(dir, rights()[0] ?? '');
    const live = await acquireLock(join(dir, 'other.lock'));
    writeFileSync(right, JSON.stringify(live.owner));
    expect(await reclaim(path, dead)).toBe(false);
    expect(await readLockOwner(right)).toEqual(live.owner);
    expect(await readLockOwner(path)).toEqual(dead);
    await expect(acquireLock(path, { waitMs: 0 })).rejects.toThrow(/x\.lock\.reclaim\.\*/);
    await live.release();
  });

  it('keeps contenders exclusive while owners end one after another', async () => {
    let inside = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let i = 0; i < 5; i++) {
          const held = await acquireLock(path, { waitMs: 60_000 });
          most = Math.max(most, ++inside);
          await new Promise((r) => setImmediate(r));
          inside--;
          await held.release();
          // As if a process had ended without releasing it.
          try {
            writeFileSync(path, JSON.stringify({ ...dead, token: `${i}-${Math.random()}` }), { flag: 'wx' });
          } catch {
            // Another contender holds it.
          }
        }
      }),
    );
    expect(most).toBe(1);
  }, 90_000);

  /** The system can be asked when a process was created. The Linux containers of CI may not have `ps`. */
  const canAsk = process.platform === 'win32' || existsSync('/bin/ps');

  it.skipIf(!canAsk)(
    'recovers a lock whose pid now belongs to a later process',
    async () => {
      const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      try {
        await new Promise((r) => other.once('spawn', r));
        const reused = { ...dead, pid: other.pid as number, started_ms: Date.now() - 60_000 };
        writeFileSync(path, JSON.stringify(reused));
        const held = await acquireLock(path, { waitMs: 15_000 });
        expect(held.recovered).toBe(true);
        await held.release();
        // Same process, true start time: it is the owner, and its lock stays.
        writeFileSync(path, JSON.stringify({ ...reused, started_ms: Date.now() }));
        await expect(acquireLock(path, { waitMs: 1200 })).rejects.toMatchObject({ code: 'FKR-VAL-003' });
        expect(existsSync(path)).toBe(true);
      } finally {
        other.kill('SIGKILL');
      }
    },
    40_000,
  );

  it.skipIf(!canAsk)(
    'keeps the answer while another process holds the right to remove the lock',
    async () => {
      const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      try {
        await new Promise((r) => other.once('spawn', r));
        const reused = { ...dead, pid: other.pid as number, started_ms: Date.now() - 60_000 };
        const taken = JSON.stringify({ ...reused, token: 'live', started_ms: Date.now() });
        // Two rounds: the right belongs to a live process for a while, and then to one whose pid was reused.
        for (const [holder, busyMs] of [
          [taken, 1800],
          [JSON.stringify({ ...reused, token: 'right' }), 0],
        ] as const) {
          writeFileSync(path, JSON.stringify(reused));
          const id = createHash('sha256')
            .update(`x.lock\n${JSON.stringify(reused)}`)
            .digest('hex')
            .slice(0, 32);
          const right = `${path}.reclaim.${id}`;
          writeFileSync(right, holder);
          if (busyMs) setTimeout(() => rmSync(right), busyMs);
          const held = await acquireLock(path, { waitMs: 20_000 });
          expect(held.recovered).toBe(true);
          await held.release();
          expect(readdirSync(dir)).toEqual([]);
        }
      } finally {
        other.kill('SIGKILL');
      }
    },
    60_000,
  );

  it('respects the lock of this very process after asking the system', async () => {
    const held = await acquireLock(path);
    expect(await pidReused({ ...held.owner, start_time: null, started_ms: Math.round(performance.timeOrigin) })).toBe(
      false,
    );
    await expect(acquireLock(path, { waitMs: 1200 })).rejects.toMatchObject({ code: 'FKR-VAL-003' });
    await held.release();
  }, 40_000);
});
