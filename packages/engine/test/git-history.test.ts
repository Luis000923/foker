/** Earlier changes for the ranking of the context (ADR-069): what is read, and what reading them never does. */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gatherContextInputs } from '../src/context.js';
import { assertSafeGitArgs, gitHistory } from '../src/git.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
function repository() {
  const root = mkdtempSync(join(tmpdir(), 'git-history-'));
  dirs.push(root);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root });
  git('init', '-q');
  const commit = (subject: string, files: string[]) => {
    for (const file of files) {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), `${subject}\n`);
    }
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', subject);
  };
  return { root, git, commit };
}

describe('gitHistory', () => {
  it('gives the subject and the files of each change, newest first, without sweeps', async () => {
    const { root, commit } = repository();
    commit('Add the invoice\n\nA body that nobody asked for', ['src/invoice.ts', 'src/página de pago.ts']);
    commit(
      'Format everything',
      Array.from({ length: 21 }, (_, n) => `gen/${n}.ts`),
    );
    commit('Correct the total', ['src/invoice.ts']);
    expect(await gitHistory(root)).toEqual([
      { subject: 'Correct the total', files: ['src/invoice.ts'] },
      { subject: 'Add the invoice', files: ['src/invoice.ts', 'src/página de pago.ts'] },
    ]);
  });

  it('gives paths relative to the project when it is a folder of the repository', async () => {
    const { root, commit } = repository();
    commit('Both', ['app/a.ts', 'other/b.ts']);
    commit('Only the other', ['other/b.ts']);
    expect(await gitHistory(join(root, 'app'))).toEqual([{ subject: 'Both', files: ['a.ts'] }]);
  });

  it('is empty without commits and without Git, and the request goes on', async () => {
    expect(await gitHistory(repository().root)).toEqual([]);
    const plain = mkdtempSync(join(tmpdir(), 'git-history-'));
    dirs.push(plain);
    expect(await gitHistory(plain)).toEqual([]);
    expect(await gatherContextInputs(plain)).not.toHaveProperty('history');
  });

  it.skipIf(process.platform === 'win32')('starts no program that the repository configures', async () => {
    const { root, git, commit } = repository();
    commit('One', ['a.ts']);
    const mark = join(root, 'ran');
    const program = join(root, 'program.sh');
    writeFileSync(program, `#!/bin/sh\ntouch '${mark}'\ncat\n`);
    chmodSync(program, 0o755);
    writeFileSync(join(root, '.gitattributes'), '* diff=own\n');
    git('config', 'gpg.program', program);
    git('config', 'log.showSignature', 'true');
    git('config', 'diff.external', program);
    git('config', 'diff.own.textconv', program);
    git('config', 'core.fsmonitor', program);
    git('config', 'core.pager', program);
    rmSync(mark, { force: true });
    expect(await gitHistory(root)).toHaveLength(1);
    expect(existsSync(mark)).toBe(false);
  });

  it('refuses a format that verifies signatures and options that write or show contents', () => {
    expect(() => assertSafeGitArgs(['log', '--format=%s'])).not.toThrow();
    for (const arg of [
      '--format=%G?',
      '--format=%+G?',
      '--format=named',
      '--format',
      '--format=%s%n%GK',
      '--output=x',
      '--show-signature',
      '-p',
      '--ext-diff',
    ])
      expect(() => assertSafeGitArgs(['log', arg]), arg).toThrow();
  });
});
