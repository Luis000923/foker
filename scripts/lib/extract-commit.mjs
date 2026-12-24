import { execFileSync } from 'node:child_process';

/**
 * Writes the files of a commit in a directory. No shell reads the names.
 * @param {string} repo @param {string} commit @param {string} target
 */
export function extractCommit(repo, commit, target) {
  const tar = execFileSync('git', ['-C', repo, 'archive', '--format=tar', '--end-of-options', commit], {
    maxBuffer: 2 ** 30,
  });
  execFileSync('tar', ['-x', '-C', target], { input: tar });
}
