import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireLock, type LockOwner, readLockOwner, reclaim } from '../src/tasks/storage.js';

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

  it('lets exactly one contender remove it', async () => {
    writeFileSync(path, JSON.stringify(dead));
    const results = await Promise.all(Array.from({ length: 12 }, () => reclaim(path, dead)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('recovers when the process that was removing it ended as well', async () => {
    writeFileSync(path, JSON.stringify(dead));
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await (await import(process.argv[1])).acquireLock(process.argv[2]);`].concat(
        new URL('../dist/tasks/storage.js', import.meta.url).href,
        path,
      ),
      { env: { ...process.env, FOKER_FAULT_INJECT: 'lock.reclaim' } },
    );
    expect(child.status).not.toBe(0);
    expect(readdirSync(dir).filter((f) => f.includes('.reclaim.'))).toHaveLength(1);
    const held = await acquireLock(path);
    expect(held.recovered).toBe(true);
    await held.release();
    // Only the unlinked temporary file of the killed process remains.
    expect(readdirSync(dir).filter((f) => !f.endsWith('.tmp'))).toEqual([]);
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
});
