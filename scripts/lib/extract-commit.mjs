import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

/**
 * Writes every file of a commit in a directory. No shell reads the names. Not with `git archive`: it leaves out what
 * the repository marks `export-ignore`, most often its tests, which the history still counts as changed files.
 * @param {string} repo @param {string} commit @param {string} target
 */
export function extractCommit(repo, commit, target) {
  const scratch = mkdtempSync(join(tmpdir(), 'foker-index-'));
  try {
    // An index of its own: the one of the repository, and its working tree, stay as they are.
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') };
    const git = (/** @type {string[]} */ args) =>
      execFileSync('git', ['-C', repo, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    git(['read-tree', '--end-of-options', `${commit}^{tree}`]);
    git(['checkout-index', '--all', '--force', `--prefix=${resolve(target)}${sep}`]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
