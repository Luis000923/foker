import { execFileSync } from 'node:child_process';
import {
  type FileHandle,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executionPaths } from '@foker/integrations';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { manageExecution } from '../src/commands/agent-files.js';
import { readAnswersFile } from '../src/commands/spec.js';
import { assertOpenedPathIsRegular, classifyFailedOpen, readHandleBounded } from '../src/fs-bounded.js';
import { type IO, main } from '../src/main.js';

const at = (cwd: string) => ({ cwd, flags: { cwd } });

let root: string;
let dir: string;
let config: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'foker-race-'));
  dir = root;
  config = await mkdtemp(join(tmpdir(), 'foker-race-cfg-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(config, { recursive: true, force: true });
});

const run = async (args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: IO = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    isTTY: false,
    confirm: async () => false,
    prompt: async () => '',
  };
  const code = await main(args, { XDG_CONFIG_HOME: config, APPDATA: config }, io);
  return { code, out: out.join(''), err: err.join('') };
};

describe('readAnswersFile', () => {
  it.skipIf(process.platform === 'win32')('rejects a symbolic link with FKR-INP-001', async () => {
    await writeFile(join(root, 'real.yaml'), 'name: demo\n');
    await symlink(join(root, 'real.yaml'), join(root, 'link.yaml'));
    await expect(readAnswersFile(at(root), 'link.yaml')).rejects.toMatchObject({ code: 'FKR-INP-001' });
  });
  it('parses a regular file', async () => {
    await writeFile(join(root, 'a.yaml'), 'name: demo\n');
    expect(await readAnswersFile(at(root), 'a.yaml')).toEqual({ name: 'demo' });
  });

  it('keeps the error contract for missing, directory, oversize and malformed input', async () => {
    await expect(readAnswersFile(at(root), 'missing.yaml')).rejects.toMatchObject({
      code: 'FKR-INP-001',
      message: expect.stringContaining('No se puede leer'),
    });
    await mkdir(join(root, 'dir'));
    await expect(readAnswersFile(at(root), 'dir')).rejects.toMatchObject({
      code: 'FKR-INP-001',
      message: expect.stringContaining('no es un archivo regular'),
    });
    await writeFile(join(root, 'big.yaml'), `# ${'x'.repeat(1024 * 1024)}\n`);
    await expect(readAnswersFile(at(root), 'big.yaml')).rejects.toMatchObject({
      code: 'FKR-INP-001',
      message: expect.stringContaining('supera'),
    });
    await writeFile(join(root, 'bad.yaml'), 'a: [unclosed\n');
    await expect(readAnswersFile(at(root), 'bad.yaml')).rejects.toMatchObject({ code: 'FKR-INP-001' });
  });
});

describe('manageExecution reads without a separate existence check', () => {
  it('treats a directory in place of the config as foreign and leaves it untouched', async () => {
    await mkdir(join(root, executionPaths.codex), { recursive: true });
    await expect(manageExecution(root, 'codex', '/bin.js', { hash: 'x', checks: ['t'] }, true)).rejects.toMatchObject({
      code: 'FKR-SYN-001',
    });
    await expect(readFile(join(root, executionPaths.codex, 'x'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('git-sanitizer hook', () => {
  const hook = (file: string) => run(['git-sanitizer', 'hook', 'commit-msg', file, '--cwd', root]);

  it('cleans a message, skips an oversize one and does not fail on a missing file', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await writeFile(join(root, 'MSG'), 'feat: x\n\n@claude body\n');
    expect((await hook('MSG')).code).toBe(0);
    expect(await readFile(join(root, 'MSG'), 'utf8')).not.toContain('@claude');
    const big = `feat: x\n\n@claude ${'a'.repeat(1024 * 1024)}\n`;
    await writeFile(join(root, 'BIG'), big);
    const skipped = await hook('BIG');
    expect(skipped.code).toBe(0);
    expect(await readFile(join(root, 'BIG'), 'utf8')).toBe(big);
    const missing = await hook('NOPE');
    expect(missing.code).toBe(0);
    expect(missing.err).toContain('foker git-sanitizer');
  });
});

describe('doctor --fix', () => {
  const RULES = '.foker/*\n!.foker/project.json\n';

  it('creates .gitignore with exactly the Foker rules when the file is missing', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const result = await run(['doctor', '--fix', '--cwd', root]);
    // Warnings (no config, no sandbox) never fail; only a failed check exits 1.
    expect(result.code).toBe(0);
    expect(result.out).not.toContain('✗');
    expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe(RULES);
  });

  it('appends the rules to an existing .gitignore without losing its content', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await writeFile(join(root, '.gitignore'), 'node_modules\n');
    const result = await run(['doctor', '--fix', '--cwd', root]);
    expect(result.code).toBe(0);
    expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe(`node_modules\n${RULES}`);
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
  it('readAnswersFile accepts exactly 256 KiB and rejects one byte more', async () => {
    const max = 256 * 1024;
    const yaml = (size: number) => `name: demo\n#${'a'.repeat(size - 13)}\n`;
    await writeFile(join(root, 'exact.yaml'), yaml(max));
    await writeFile(join(root, 'over.yaml'), yaml(max + 1));
    expect(await readAnswersFile(at(root), 'exact.yaml')).toEqual({ name: 'demo' });
    await expect(readAnswersFile(at(root), 'over.yaml')).rejects.toMatchObject({
      code: 'FKR-INP-001',
      message: expect.stringContaining(`supera ${max} bytes`),
    });
  });

  it('git-sanitizer hook cleans exactly 1 MiB and skips one byte more', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const max = 1024 * 1024;
    const message = (size: number) => `feat: x\n\n@claude ${'a'.repeat(size - 18)}\n`;
    const exact = message(max);
    expect(Buffer.byteLength(exact)).toBe(max);
    await writeFile(join(root, 'EXACT'), exact);
    expect((await run(['git-sanitizer', 'hook', 'commit-msg', 'EXACT', '--cwd', root])).code).toBe(0);
    expect(await readFile(join(root, 'EXACT'), 'utf8')).not.toContain('@claude');
    const over = message(max + 1);
    await writeFile(join(root, 'OVER'), over);
    expect((await run(['git-sanitizer', 'hook', 'commit-msg', 'OVER', '--cwd', root])).code).toBe(0);
    expect(await readFile(join(root, 'OVER'), 'utf8')).toBe(over);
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
