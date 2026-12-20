import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FokerError } from '@foker/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { drainGitWarnings, GIT_UNAVAILABLE_WARNING, gitDirtyFiles, gitRead, isExpectedGitFailure } from '../src/git.js';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('gitRead', () => {
  let dir: string;
  let path: string | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'foker-git-'));
    path = process.env['PATH'];
    drainGitWarnings();
  });
  afterEach(async () => {
    process.env['PATH'] = path;
    drainGitWarnings();
    await rm(dir, { recursive: true, force: true });
  });

  describe('ENOENT: git no disponible (modo degradado explícito)', () => {
    it('devuelve null y deja un aviso visible, sin lanzar', async () => {
      process.env['PATH'] = join(dir, 'sin-binarios');
      expect(await gitRead(dir, ['rev-parse', 'HEAD'])).toBeNull();
      expect(drainGitWarnings()).toEqual([GIT_UNAVAILABLE_WARNING]);
      expect(GIT_UNAVAILABLE_WARNING).toContain('instantáneas de hashes');
    });

    it('los avisos se deduplican y drainGitWarnings los vacía', async () => {
      process.env['PATH'] = join(dir, 'sin-binarios');
      await gitRead(dir, ['status']);
      await gitRead(dir, ['rev-parse', 'HEAD']);
      expect(drainGitWarnings()).toHaveLength(1);
      expect(drainGitWarnings()).toEqual([]);
    });

    it('los derivados degradan en silencio funcional: sin cambios locales, sin romper', async () => {
      process.env['PATH'] = join(dir, 'sin-binarios');
      expect(await gitDirtyFiles(dir)).toEqual([]);
      expect(drainGitWarnings()).toEqual([GIT_UNAVAILABLE_WARNING]);
    });

    it('un directorio de trabajo inexistente NO es «git no disponible»: se propaga', async () => {
      const failure = await gitRead(join(dir, 'no-existe'), ['status']).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(FokerError);
      expect((failure as FokerError).code).toBe('FKR-MAP-001');
      expect((failure as FokerError).message).toContain('ENOENT');
      expect(drainGitWarnings()).toEqual([]);
    });
  });

  describe.skipIf(!hasGit)('con git instalado', () => {
    it('devuelve null fuera de un repositorio (exit 128) sin avisos', async () => {
      const outside = await mkdtemp(join(tmpdir(), 'foker-nogit-'));
      try {
        process.env['GIT_CEILING_DIRECTORIES'] = tmpdir();
        expect(await gitRead(outside, ['rev-parse', 'HEAD'])).toBeNull();
        expect(drainGitWarnings()).toEqual([]);
      } finally {
        delete process.env['GIT_CEILING_DIRECTORIES'];
        await rm(outside, { recursive: true, force: true });
      }
    });

    it('maxBuffer se propaga como FKR-MAP-001 y no se confunde con un timeout', async () => {
      const failure = await gitRead(dir, ['--version'], { timeoutMs: 5000, maxBufferBytes: 1 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(FokerError);
      expect((failure as FokerError).code).toBe('FKR-MAP-001');
      expect((failure as FokerError).message).toContain('salida mayor de 1 bytes');
      expect((failure as FokerError).message).not.toContain('timeout');
      expect(drainGitWarnings()).toEqual([]);
    });

    it('timeout se propaga como FKR-MAP-001', async () => {
      const repo = await mkdtemp(join(tmpdir(), 'foker-git-repo-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: repo });
        // `cat-file --batch` espera por stdin, que execFile deja abierto: bloquea hasta el timeout.
        const failure = await gitRead(repo, ['cat-file', '--batch'], { timeoutMs: 300, maxBufferBytes: 1024 }).catch(
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(FokerError);
        expect((failure as FokerError).code).toBe('FKR-MAP-001');
        expect((failure as FokerError).message).toContain('timeout de 300 ms');
        expect(drainGitWarnings()).toEqual([]);
      } finally {
        // En Windows el git matado por el timeout puede retener su cwd un instante (EBUSY): se reintenta.
        await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    });
  });

  it('clasifica fallos esperados y de entorno', () => {
    expect(isExpectedGitFailure({ code: 128 })).toBe(true);
    expect(isExpectedGitFailure({ code: 1 })).toBe(true);
    expect(isExpectedGitFailure({ code: 129 })).toBe(false);
    expect(isExpectedGitFailure({ code: 'ENOENT' })).toBe(false);
    expect(isExpectedGitFailure({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })).toBe(false);
    expect(isExpectedGitFailure({ code: null, killed: true, signal: 'SIGTERM' })).toBe(false);
    expect(isExpectedGitFailure({ code: 'ETIMEDOUT' })).toBe(false);
  });
});

describe('gitRead argument guard', () => {
  it('refuses options that run programs or write files, and accepts read-only arguments', async () => {
    const { assertSafeGitArgs, gitRead } = await import('../src/git.js');
    for (const bad of [
      '--upload-pack=touch x',
      '--output=/tmp/x',
      '-c',
      '-ccore.pager=sh',
      '--exec=sh',
      '-Oorder',
      '--textconv',
      '--filters',
      '--textc',
      '--out=x',
      '--upload=x',
      '--show-signature',
      '--unknown-option',
      '--ext-diff',
    ])
      expect(() => assertSafeGitArgs(['diff', bad])).toThrow(/Unsafe git argument/);
    expect(() => assertSafeGitArgs(['diff', '--name-only', '-z', 'a'.repeat(40), 'b'.repeat(40)])).not.toThrow();
    expect(() => assertSafeGitArgs(['status', '--porcelain', '-z', '--untracked-files=all'])).not.toThrow();
    expect(() => assertSafeGitArgs(['diff', '--no-color', '--text', '--name-status'])).not.toThrow();
    // Paths after '--' are data, even when they look like options.
    expect(() => assertSafeGitArgs(['ls-files', '-z', '--', '-config', '--output=x'])).not.toThrow();
    // Writing or networked subcommands are refused whatever their arguments.
    for (const sub of ['config', 'fetch', 'commit', 'push', 'gc'])
      expect(() => assertSafeGitArgs([sub, 'user.name', 'x'])).toThrow(/Unsafe git argument/);
    await expect(gitRead(process.cwd(), ['diff', '--output=/tmp/foker-never'])).rejects.toThrow(/Unsafe git argument/);
  });
  // POSIX shell used to stage the repository and as the would-be external program.
  it.skipIf(process.platform === 'win32')(
    'diff never runs an external diff configured in the environment',
    async () => {
      const { gitRead } = await import('../src/git.js');
      const repo = await mkdtemp(join(tmpdir(), 'foker-extdiff-'));
      try {
        const git = (...a: string[]) =>
          execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repo });
        git('init', '-q');
        execFileSync('sh', ['-c', 'echo a > f.txt'], { cwd: repo });
        git('add', '-A');
        git('commit', '-qm', 'a');
        execFileSync('sh', ['-c', 'echo b > f.txt'], { cwd: repo });
        const marker = join(repo, 'ran');
        const saved = process.env['GIT_EXTERNAL_DIFF'];
        process.env['GIT_EXTERNAL_DIFF'] = `sh -c 'touch ${marker}'`;
        try {
          // A patch diff is what an external diff driver would replace.
          const out = await gitRead(repo, ['diff']);
          expect(out).toContain('+b');
          expect(existsSync(marker)).toBe(false);
        } finally {
          if (saved === undefined) delete process.env['GIT_EXTERNAL_DIFF'];
          else process.env['GIT_EXTERNAL_DIFF'] = saved;
        }
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    },
  );
});
