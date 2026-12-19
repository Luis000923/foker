import { execFileSync } from 'node:child_process';
import { type FileHandle, mkdir, mkdtemp, open, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertOpenedPathIsRegular, classifyFailedOpen, readHandleBounded } from '../src/fs-bounded.js';
import { checkSecurity, hooksStatus, readGlobalAttribution } from '../src/index.js';
import { probePath } from '../src/integrity/baseline-gate.js';

const win32 = process.platform === 'win32';
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'foker-race-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('probePath', () => {
  it('classifies missing, file, directory and reads data only on request', async () => {
    await writeFile(join(dir, 'a.txt'), 'hello');
    await mkdir(join(dir, 'sub'));
    expect(await probePath(join(dir, 'nope'), true)).toEqual({ kind: 'missing' });
    const file = await probePath(join(dir, 'a.txt'), true);
    expect(file.kind).toBe('file');
    expect(file.kind === 'file' && file.data?.toString()).toBe('hello');
    const noData = await probePath(join(dir, 'a.txt'), false);
    expect(noData.kind === 'file' && noData.data).toBeUndefined();
    expect(await probePath(join(dir, 'sub'), false)).toEqual({ kind: 'directory' });
    expect(await probePath(join(dir, 'a.txt', 'child'), true)).toEqual({ kind: 'missing' });
  });

  it.skipIf(win32)('reports links, dangling ones included, without following them', async () => {
    await writeFile(join(dir, 'a.txt'), 'x');
    await symlink(join(dir, 'a.txt'), join(dir, 'link'));
    await symlink(join(dir, 'gone'), join(dir, 'dangling'));
    expect(await probePath(join(dir, 'link'), true)).toEqual({ kind: 'symlink' });
    expect(await probePath(join(dir, 'dangling'), true)).toEqual({ kind: 'symlink' });
  });
});

describe('readGlobalAttribution', () => {
  it('returns undefined for a missing file and parses an existing one', async () => {
    expect(await readGlobalAttribution(join(dir, 'missing.json'))).toBeUndefined();
    expect(await readGlobalAttribution(join(dir, 'no-dir', 'x.json'))).toBeUndefined();
    await writeFile(join(dir, 'ok.json'), '{}');
    expect(await readGlobalAttribution(join(dir, 'ok.json'))).toBeDefined();
  });

  it('rejects a directory, an oversize file and invalid JSON with the same codes', async () => {
    await mkdir(join(dir, 'd'));
    await expect(readGlobalAttribution(join(dir, 'd'))).rejects.toMatchObject({ code: 'FKR-INP-001' });
    await writeFile(join(dir, 'big.json'), `{"x":"${'a'.repeat(300 * 1024)}"}`);
    await expect(readGlobalAttribution(join(dir, 'big.json'))).rejects.toMatchObject({ code: 'FKR-CFG-001' });
    await writeFile(join(dir, 'bad.json'), '{nope');
    await expect(readGlobalAttribution(join(dir, 'bad.json'))).rejects.toMatchObject({ code: 'FKR-CFG-001' });
  });

  it.skipIf(win32)('rejects a symbolic link', async () => {
    await writeFile(join(dir, 'real.json'), '{}');
    await symlink(join(dir, 'real.json'), join(dir, 'link.json'));
    await expect(readGlobalAttribution(join(dir, 'link.json'))).rejects.toMatchObject({ code: 'FKR-INP-001' });
  });
});

describe('checkSecurity', () => {
  it('scans small sources and skips oversize files and non-source files', async () => {
    await writeFile(join(dir, 'a.ts'), 'export const a = 1;\n');
    await writeFile(join(dir, 'big.ts'), `// ${'x'.repeat(1024 * 1024 + 10)}\n`);
    await writeFile(join(dir, 'notes.md'), 'hello');
    await mkdir(join(dir, 'dir.ts'));
    expect((await checkSecurity(dir)).scanned).toBe(1);
  });
});

describe('hooksStatus', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });

  it('reports missing, binary, directory and regular hooks', async () => {
    git('init', '-q');
    const hooks = join(dir, '.git', 'hooks');
    await mkdir(hooks, { recursive: true });
    await writeFile(join(hooks, 'commit-msg'), Buffer.from([0x23, 0x00, 0x01]));
    await mkdir(join(hooks, 'prepare-commit-msg'));
    const byHook = Object.fromEntries((await hooksStatus(dir)).hooks.map((h) => [h.hook, h]));
    expect(byHook['commit-msg']).toMatchObject({ state: 'unsupported', reason: 'es binario' });
    expect(byHook['prepare-commit-msg']).toMatchObject({ state: 'unsupported', reason: 'no es un archivo' });
    await rm(join(hooks, 'commit-msg'));
    await rm(join(hooks, 'prepare-commit-msg'), { recursive: true });
    expect((await hooksStatus(dir)).hooks.every((h) => h.state === 'missing')).toBe(true);
    await writeFile(join(hooks, 'commit-msg'), '#!/bin/sh\necho hi\n');
    expect((await hooksStatus(dir)).hooks.find((h) => h.hook === 'commit-msg')?.state).toBe('foreign');
  });

  it.skipIf(win32)('reports a symbolic link as unsupported', async () => {
    git('init', '-q');
    const hooks = join(dir, '.git', 'hooks');
    await mkdir(hooks, { recursive: true });
    await writeFile(join(dir, 'real'), '#!/bin/sh\n');
    await symlink(join(dir, 'real'), join(hooks, 'commit-msg'));
    expect((await hooksStatus(dir)).hooks.find((h) => h.hook === 'commit-msg')).toMatchObject({
      state: 'unsupported',
      reason: 'es un enlace simbólico',
    });
  });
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

describe('size limits at the boundary', () => {
  it('hooksStatus accepts a hook of exactly 512 KiB and flags one byte more', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const hooks = join(dir, '.git', 'hooks');
    await mkdir(hooks, { recursive: true });
    const body = (size: number) => `#!/bin/sh\n${'#'.repeat(size - 11)}\n`;
    await writeFile(join(hooks, 'commit-msg'), body(512 * 1024));
    const exact = (await hooksStatus(dir)).hooks.find((h) => h.hook === 'commit-msg');
    expect(exact?.state).toBe('foreign');
    await writeFile(join(hooks, 'commit-msg'), body(512 * 1024 + 1));
    const over = (await hooksStatus(dir)).hooks.find((h) => h.hook === 'commit-msg');
    expect(over).toMatchObject({ state: 'unsupported', reason: 'mayor de 512 KiB' });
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
