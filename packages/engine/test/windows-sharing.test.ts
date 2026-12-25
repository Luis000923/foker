/**
 * #65: transient Windows sharing violations around locks. The errors are injected on any platform; the test does
 * not claim to reproduce the scheduling of a real Windows machine.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Op = 'link' | 'unlink' | 'open' | 'rename';
const faults: { op: Op; match: RegExp; code: string; times: number }[] = [];
const fail = (op: Op, path: unknown) => {
  const fault = faults.find((f) => f.op === op && f.times > 0 && f.match.test(String(path)));
  if (!fault) return;
  fault.times--;
  throw Object.assign(new Error(`${fault.code}: injected, ${op} '${path}'`), { code: fault.code });
};
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    link: async (from: string, to: string) => {
      fail('link', to);
      return real.link(from, to);
    },
    unlink: async (path: string) => {
      fail('unlink', path);
      return real.unlink(path);
    },
    rename: async (from: string, to: string) => {
      fail('rename', to);
      return real.rename(from, to);
    },
    open: async (path: string, ...rest: [number, number]) => {
      fail('open', path);
      return real.open(path, ...rest);
    },
  };
});
const { acquireLock, atomicJson, isSharingError, retrySharing, withLock } = await import('../src/tasks/storage.js');

const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const on = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { ...platform, value });
let dir: string;
let lock: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'foker-sharing-'));
  lock = join(dir, 'x.lock');
});
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  faults.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe('sharing violations on Windows', () => {
  it.each([
    ['delete of the lock', 'unlink', 'EBUSY'],
    ['delete of the lock, access denied', 'unlink', 'EPERM'],
    ['read of the owner on release', 'open', 'EBUSY'],
    ['link over a lock that is being deleted', 'link', 'EPERM'],
    ['link, access denied', 'link', 'EACCES'],
  ] as const)('a transient failure is not an error and leaves no lock: %s', async (_name, op, code) => {
    on('win32');
    faults.push({ op, match: /x\.lock$/, code, times: 3 });
    let ran = 0;
    await withLock(lock, async () => void ran++);
    expect(ran).toBe(1);
    expect(faults[0]?.times).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('a persistent failure is reported with its own code, within a bound', async () => {
    on('win32');
    faults.push({ op: 'link', match: /x\.lock$/, code: 'EPERM', times: Number.POSITIVE_INFINITY });
    await expect(acquireLock(lock, { waitMs: 60 })).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  // A server lives for days: what it could not delete must not block the others until it ends.
  it('a lock that could not be deleted on release goes away while its process lives', async () => {
    on('win32');
    faults.push({ op: 'unlink', match: /x\.lock$/, code: 'EBUSY', times: 12 });
    const held = await acquireLock(lock);
    await expect(held.release()).rejects.toThrow(/EBUSY/);
    expect(existsSync(lock)).toBe(true);
    const next = await acquireLock(lock, { waitMs: 6000 });
    await next.release();
    expect(readdirSync(dir)).toEqual([]);
  }, 15_000);

  it('a right that could not be deleted does not keep the abandoned lock', async () => {
    const dead = {
      schema: 'foker.lock/1',
      token: 'dead',
      pid: 2 ** 30,
      host: hostname(),
      boot_id: null,
      start_time: null,
    };
    writeFileSync(lock, JSON.stringify(dead));
    on('win32');
    // Something holds the lock and the right for longer than the retries: this attempt cannot recover it.
    faults.push({ op: 'unlink', match: /x\.lock$/, code: 'EBUSY', times: 10 });
    faults.push({ op: 'unlink', match: /\.reclaim\.[0-9a-f]{32}$/, code: 'EBUSY', times: 12 });
    const held = await acquireLock(lock, { waitMs: 9000 });
    expect(held.recovered).toBe(true);
    await held.release();
    expect(readdirSync(dir)).toEqual([]);
  }, 20_000);

  it('never releases the lock of another owner', async () => {
    on('win32');
    const held = await acquireLock(lock);
    await atomicJson(lock, { ...held.owner, token: 'other' });
    await expect(held.release()).rejects.toThrow(/ya no pertenece/);
    expect(existsSync(lock)).toBe(true);
  });

  it('elsewhere the same codes are real errors: no retry', async () => {
    on('linux');
    faults.push({ op: 'link', match: /x\.lock$/, code: 'EPERM', times: 1 });
    await expect(withLock(lock, async () => {})).rejects.toThrow(/EPERM/);
    let calls = 0;
    const denied = Object.assign(new Error('x'), { code: 'EBUSY' });
    const operation = () => {
      calls++;
      return Promise.reject(denied);
    };
    await expect(retrySharing(operation)).rejects.toBe(denied);
    expect(calls).toBe(1);
    expect(isSharingError(denied)).toBe(false);
    expect(isSharingError({ code: 'ENOENT' }, 'win32')).toBe(false);
  });
});
