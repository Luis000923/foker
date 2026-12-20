import { mkdtempSync, rmSync } from 'node:fs';
import { type FileHandle, mkdir, open, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertOpenedPathIsRegular, classifyFailedOpen, readHandleBounded } from '../src/dependencies/fs-bounded.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'foker-pol-race-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('readHandleBounded', () => {
  const bounded = async (size: number, max: number) => {
    const path = join(dir, `f-${size}`);
    await writeFile(path, Buffer.alloc(size, 0x61));
    const handle = await open(path, 'r');
    try {
      return await readHandleBounded(handle, max);
    } finally {
      await handle.close();
    }
  };

  it('accepts exactly max bytes and rejects max + 1', async () => {
    expect((await bounded(100_000, 100_000))?.length).toBe(100_000);
    expect(await bounded(100_001, 100_000)).toBeNull();
    expect((await bounded(0, 10))?.length).toBe(0);
  });

  it('stops at max + 1 bytes when the file grew after stat', async () => {
    let served = 0;
    const growing = {
      read: async (buffer: Buffer, offset: number, length: number) => {
        buffer.fill(0x61, offset, offset + length);
        served += length;
        return { bytesRead: length, buffer };
      },
    } as unknown as FileHandle;
    expect(await readHandleBounded(growing, 200_000)).toBeNull();
    expect(served).toBe(200_001);
  });
});

describe('classifyFailedOpen', () => {
  const err = (code: string) => Object.assign(new Error(code), { code });

  it('leaves every error to the caller when O_NOFOLLOW exists', async () => {
    expect(await classifyFailedOpen(err('ENOENT'), join(dir, 'nope'), true)).toBe('other');
  });

  it('classifies a missing path and a directory when O_NOFOLLOW is unavailable', async () => {
    await mkdir(join(dir, 'sub'));
    expect(await classifyFailedOpen(err('ENOENT'), join(dir, 'nope'), false)).toBe('missing');
    expect(await classifyFailedOpen(err('EISDIR'), join(dir, 'sub'), false)).toBe('directory');
    expect(await classifyFailedOpen(err('EPERM'), join(dir, 'sub'), false)).toBe('directory');
    expect(await classifyFailedOpen(err('EISDIR'), join(dir, 'nope'), false)).toBe('other');
    expect(await classifyFailedOpen(err('EMFILE'), join(dir, 'sub'), false)).toBe('other');
  });

  it.skipIf(process.platform === 'win32')('classifies a dangling symbolic link as a link, not as missing', async () => {
    await symlink(join(dir, 'gone'), join(dir, 'dangling'));
    expect(await classifyFailedOpen(err('ENOENT'), join(dir, 'dangling'), false)).toBe('symlink');
  });
});

describe.skipIf(process.platform === 'win32')(
  'assertOpenedPathIsRegular (fallback forced with hasNoFollow=false)',
  () => {
    const opened = async (name: string, content = 'one') => {
      const path = join(dir, name);
      await writeFile(path, content);
      return { path, handle: await open(path, 'r') };
    };

    it('accepts an unchanged regular file', async () => {
      const { path, handle } = await opened('same.txt');
      try {
        expect(await assertOpenedPathIsRegular(handle, path, false)).toBe(true);
      } finally {
        await handle.close();
      }
    });

    it('win32 identity (size and timestamps): accepts an unchanged regular file', async () => {
      const { path, handle } = await opened('win-same.txt');
      try {
        expect(await assertOpenedPathIsRegular(handle, path, false, 'win32')).toBe(true);
      } finally {
        await handle.close();
      }
    });

    it('win32 identity (size and timestamps): rejects a path swapped for a file of another size', async () => {
      const { path, handle } = await opened('win-swap.txt');
      try {
        await writeFile(join(dir, 'win-other.txt'), 'a different, longer content');
        await rename(join(dir, 'win-other.txt'), path);
        expect(await assertOpenedPathIsRegular(handle, path, false, 'win32')).toBe(false);
      } finally {
        await handle.close();
      }
    });

    it('rejects a path replaced by a different regular file', async () => {
      const { path, handle } = await opened('swap.txt');
      try {
        await writeFile(join(dir, 'other.txt'), 'two');
        await rename(join(dir, 'other.txt'), path);
        expect(await assertOpenedPathIsRegular(handle, path, false)).toBe(false);
      } finally {
        await handle.close();
      }
    });

    it('rejects a path replaced by a symlink to the opened file', async () => {
      const { path, handle } = await opened('link.txt');
      try {
        await rename(path, join(dir, 'moved.txt'));
        await symlink(join(dir, 'moved.txt'), path);
        expect(await assertOpenedPathIsRegular(handle, path, false)).toBe(false);
      } finally {
        await handle.close();
      }
    });

    it('fails closed when the path disappears after open', async () => {
      const { path, handle } = await opened('gone.txt');
      try {
        await unlink(path);
        expect(await assertOpenedPathIsRegular(handle, path, false)).toBe(false);
      } finally {
        await handle.close();
      }
    });

    it('issues no lstat when O_NOFOLLOW exists: accepted even after the path was replaced', async () => {
      const { path, handle } = await opened('nofollow.txt');
      try {
        await unlink(path);
        expect(await assertOpenedPathIsRegular(handle, path, true)).toBe(true);
      } finally {
        await handle.close();
      }
    });
  },
);
