import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { locate } from '../src/authz/authority.js';
import { repoIdFor, repoInfo, worktreeIdFor } from '../src/integrity/snapshot.js';

const base = mkdtempSync(join(tmpdir(), 'repo-info-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function compare(root: string) {
  const top = realpathSync(git(root, 'rev-parse', '--show-toplevel'));
  const gitDir = realpathSync(git(top, 'rev-parse', '--absolute-git-dir'));
  const common = git(top, 'rev-parse', '--git-common-dir');
  const commonDir = realpathSync(isAbsolute(common) ? common : join(top, common));
  const objectFormat = git(top, 'rev-parse', '--show-object-format');
  const fileMode = git(top, 'config', '--bool', 'core.filemode') !== 'false';
  const info = await repoInfo(root);
  expect(info).toEqual({ toplevel: top, gitDir, commonDir, objectFormat, fileMode });
  let head: string | null = null;
  try {
    head = git(top, 'rev-parse', '--verify', '-q', 'HEAD^{commit}');
  } catch {}
  const location = await locate(root);
  expect(location).toEqual({
    repo_id: await repoIdFor(info, head),
    worktree_id: worktreeIdFor(info),
    commonDir,
    toplevel: top,
  });
}

it('matches separate Git queries for worktrees, unborn and sha256 repositories', async () => {
  for (const format of ['sha1', 'sha256']) {
    const root = join(base, `repo space ü ${format}`);
    mkdirSync(root);
    git(root, 'init', '-q', `--object-format=${format}`);
    git(root, 'config', 'core.filemode', 'false');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    mkdirSync(join(root, 'sub'));
    const link = join(base, `link ${format}`);
    symlinkSync(root, link, 'junction');
    await compare(join(link, 'sub'));
    git(root, 'commit', '-qm', 'initial', '--allow-empty');
    await compare(join(root, 'sub'));
    const linked = join(base, `linked ${format}`);
    git(root, 'worktree', 'add', '-q', '-b', `branch-${format}`, linked);
    await compare(linked);
  }
});

it.skipIf(process.platform === 'win32')('a repository path with a newline falls back to separate queries', async () => {
  const root = join(base, 'two\nlines');
  mkdirSync(root);
  git(root, 'init', '-q');
  await compare(root);
});

it('preserves errors for non-repositories and bare repositories', async () => {
  const empty = join(base, 'empty');
  const bare = join(base, 'bare');
  mkdirSync(empty);
  mkdirSync(bare);
  git(bare, 'init', '--bare', '-q');
  for (const dir of [empty, bare]) {
    await expect(repoInfo(dir)).rejects.toMatchObject({
      code: 'FKR-MAP-001',
      message: expect.stringContaining('git rev-parse falló'),
    });
  }
});
