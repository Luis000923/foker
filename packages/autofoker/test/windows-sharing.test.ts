/** #65: a lease or a checkpoint directory that Windows does not let us read now is not a missing one. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizePath } from '@foker/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const faults = { open: 0, readdir: 0, code: 'EBUSY' };
const fail = (op: 'open' | 'readdir') => {
  if (faults[op] <= 0) return;
  faults[op]--;
  throw Object.assign(new Error(`${faults.code}: injected ${op}`), { code: faults.code });
};
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      fail('open');
      return real.open(...args);
    },
    readdir: async (path: string) => {
      fail('readdir');
      return real.readdir(path);
    },
  };
});
const { openSession, readCheckpoints, readSession } = await import('../src/checkpoint.js');

const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'autofoker-sharing-'));
  mkdirSync(join(root, '.foker/autofoker/checkpoints'), { recursive: true });
  // The native addon is chosen by platform: load the real one before pretending to be on Windows.
  normalizePath(root, 'x');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
});
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  Object.assign(faults, { open: 0, readdir: 0 });
  rmSync(root, { recursive: true, force: true });
});

describe('unreadable is not absent', () => {
  it('reads the lease after a transient failure and never takes a busy one for a free one', async () => {
    const { session } = await openSession(root, { host: 'codex' });
    faults.open = 3;
    expect((await readSession(root))?.session_id).toBe(session.session_id);
    faults.open = Number.POSITIVE_INFINITY;
    await expect(readSession(root)).rejects.toThrow(/EBUSY/);
  });
  it('a missing or damaged lease is still no lease', async () => {
    expect(await readSession(root)).toBeNull();
    writeFileSync(join(root, '.foker/autofoker/session.json'), '{');
    expect(await readSession(root)).toBeNull();
  });
  it('a checkpoint directory that cannot be listed is an error, not an empty history', async () => {
    faults.readdir = 3;
    expect(await readCheckpoints(root)).toEqual({ valid: [], corrupt: [] });
    faults.readdir = Number.POSITIVE_INFINITY;
    await expect(readCheckpoints(root)).rejects.toThrow(/EBUSY/);
    faults.readdir = 0;
    rmSync(join(root, '.foker/autofoker/checkpoints'), { recursive: true });
    expect(await readCheckpoints(root)).toEqual({ valid: [], corrupt: [] });
  });
});
