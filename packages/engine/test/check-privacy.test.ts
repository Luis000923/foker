/**
 * scripts/check-privacy.mjs: agent session links and identifiers are refused in files, commit messages and pull
 * request text, and the report never repeats the matched text.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { scanText } from '../../../scripts/check-privacy.mjs';

const SCRIPT = fileURLToPath(new URL('../../../scripts/check-privacy.mjs', import.meta.url));
// Built from parts: this test file must pass the check it tests.
const id = `${'session'}_01${'A'.repeat(24)}`;
const link = `https://${'claude'}.ai/code/${id}`;
const trailer = `${'Claude'}-Session: ${link}`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(): { root: string; git: (...a: string[]) => string } {
  const root = mkdtempSync(join(tmpdir(), 'foker-privacy-'));
  dirs.push(root);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, 'a.txt'), 'clean\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  return { root, git };
}
const run = (root: string, args: string[], input = '', extraEnv: Record<string, string> = {}) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: root,
    input,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });

describe('check-privacy', () => {
  it('flags session links, trailers and identifiers by line, and leaves ordinary links alone', () => {
    expect(scanText(`ok\n${link}\n`).map((f: { line: number }) => f.line)).toContain(2);
    expect(scanText(trailer).map((f: { kind: string }) => f.kind)).toContain('session trailer');
    expect(scanText(`id ${id}`).map((f: { kind: string }) => f.kind)).toEqual(['session identifier']);
    expect(scanText('see https://claude.com/claude-code and https://github.com/x/y')).toEqual([]);
  });

  it('refuses a commit message or a file in the range, and pull request text, without printing the match', () => {
    const { root, git } = repo();
    const base = git('rev-parse', 'HEAD').trim();
    writeFileSync(join(root, 'b.txt'), 'fine\n');
    git('add', '-A');
    git('commit', '-qm', `feat: x\n\n${trailer}`);
    const msg = run(root, ['--range', `${base}..HEAD`]);
    expect(msg.status).toBe(1);
    expect(msg.stderr).toMatch(/message:3: session trailer/);
    expect(msg.stderr).not.toContain(id);
    git('reset', '-q', '--hard', base);
    writeFileSync(join(root, 'c.md'), `notes\n${link}\n`);
    git('add', '-A');
    git('commit', '-qm', 'docs: notes');
    const file = run(root, ['--range', `${base}..HEAD`]);
    expect(file.status).toBe(1);
    expect(file.stderr).toMatch(/c\.md:2: agent session link/);
    expect(run(root, ['--text-env', 'PR_TEXT'], '', { PR_TEXT: `body ${link}` }).status).toBe(1);
    expect(run(root, ['--text-env', 'PR_TEXT'], '', { PR_TEXT: 'clean body' }).status).toBe(0);
    // Title and body apart: a trailer at the very start of the body is still at the start of a line.
    const pr = run(root, ['--text-env', 'PR_TITLE', '--text-env', 'PR_BODY'], '', {
      PR_TITLE: 'feat: x',
      PR_BODY: `${'Claude'}-Session: x`,
    });
    expect(pr.status).toBe(1);
    expect(pr.stderr).toMatch(/PR_BODY:1: session trailer/);
    // Staged and tracked files are read through listings, never one argument per path.
    writeFileSync(join(root, 'staged.md'), `${link}\n`);
    git('add', 'staged.md');
    expect(run(root, ['--staged']).stderr).toMatch(/staged\.md:1: agent session link/);
  });

  it('finds a link added in one commit and removed in a later one, and withholds a matching file name', () => {
    const { root, git } = repo();
    const base = git('rev-parse', 'HEAD').trim();
    writeFileSync(join(root, 'notes.md'), `draft\n${link}\n`);
    git('add', '-A');
    git('commit', '-qm', 'docs: draft');
    writeFileSync(join(root, 'notes.md'), 'draft\n');
    git('add', '-A');
    git('commit', '-qm', 'docs: clean');
    const out = run(root, ['--range', `${base}..HEAD`]);
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/notes\.md:2: agent session link/);
    // A file whose name carries an identifier: reported without printing the name.
    writeFileSync(join(root, `${id}.txt`), `${link}\n`);
    git('add', '-A');
    git('commit', '-qm', 'chore: add');
    const named = run(root, ['--range', `${base}..HEAD`]);
    expect(named.status).toBe(1);
    expect(named.stderr).toMatch(/<file name withheld>/);
    expect(named.stderr).not.toContain(id);
  });

  it('reads whole blobs: a binary file, and a name with control characters is withheld', () => {
    const { root, git } = repo();
    const base = git('rev-parse', 'HEAD').trim();
    writeFileSync(join(root, 'blob.bin'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(`\n${link}\n`)]));
    git('add', '-A');
    git('commit', '-qm', 'chore: bin');
    writeFileSync(join(root, 'blob.bin'), Buffer.from([0, 1, 2]));
    git('add', '-A');
    git('commit', '-qm', 'chore: bin clean');
    const bin = run(root, ['--range', `${base}..HEAD`]);
    expect(bin.status).toBe(1);
    expect(bin.stderr).toMatch(/blob\.bin:2: agent session link/);
    git('reset', '-q', '--hard', base);
    // Built in the index (Windows file systems reject a tab in a file name; git trees do not).
    writeFileSync(join(root, 'payload.tmp'), `${link}\n`);
    const blob = git('hash-object', '-w', 'payload.tmp').trim();
    rmSync(join(root, 'payload.tmp'));
    // Git for Windows refuses such a path in the index unless NTFS protection is off for this one command.
    git('-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},odd\tname.md`);
    git('commit', '-qm', 'docs: odd');
    const odd = run(root, ['--range', `${base}..HEAD`]);
    expect(odd.status).toBe(1);
    expect(odd.stderr).toMatch(/<file name withheld>:1: agent session link/);
    expect(odd.stderr).not.toContain('odd');
  });

  it('checks the commits of a merged side branch and the message of a pushed annotated tag', () => {
    const { root, git } = repo();
    const base = git('rev-parse', 'HEAD').trim();
    git('checkout', '-qb', 'side');
    writeFileSync(join(root, 'side.md'), `${link}\n`);
    git('add', '-A');
    git('commit', '-qm', 'side: add');
    writeFileSync(join(root, 'side.md'), 'clean\n');
    git('add', '-A');
    git('commit', '-qm', 'side: clean');
    git('checkout', '-q', 'main');
    writeFileSync(join(root, 'main.md'), 'x\n');
    git('add', '-A');
    git('commit', '-qm', 'main: x');
    git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    const merged = run(root, ['--range', `${base}..HEAD`]);
    expect(merged.status).toBe(1);
    expect(merged.stderr).toMatch(/side\.md:1: agent session link/);
    git('tag', '-a', 'v9', '-m', `release\n\n${trailer}`);
    const tag = git('rev-parse', 'v9').trim();
    const head = git('rev-parse', 'HEAD').trim();
    const out = run(root, ['--pre-push', 'origin'], `refs/tags/v9 ${tag} refs/tags/v9 ${head}\n`);
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/tag [0-9a-f]{12} message:\d+: session trailer/);
  });

  it('history checks refuse a shallow clone; nested annotated tags are followed to the end', () => {
    const { root, git } = repo();
    writeFileSync(join(root, 'g.txt'), 'x\n');
    git('add', '-A');
    git('commit', '-qm', 'second');
    const shallow = mkdtempSync(join(tmpdir(), 'foker-privacy-shallow-'));
    dirs.push(shallow);
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${root}`, shallow]);
    const out = run(shallow, ['--range', 'HEAD~0..HEAD']);
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/shallow clone/);
    // A tag whose message matches, behind twelve clean tags.
    git('tag', '-a', 't0', '-m', `deep\n\n${trailer}`);
    for (let i = 1; i <= 12; i++) git('tag', '-a', `t${i}`, '-m', 'clean', `t${i - 1}`);
    const top = git('rev-parse', 't12').trim();
    const head = git('rev-parse', 'HEAD').trim();
    const tags = run(root, ['--pre-push', 'origin'], `refs/tags/t12 ${top} refs/tags/t12 ${head}\n`);
    expect(tags.status).toBe(1);
    expect(tags.stderr).toMatch(/session trailer/);
  });

  it('a tag to a blob is scanned as content, and a clean one is accepted', () => {
    const { root, git } = repo();
    const head = git('rev-parse', 'HEAD').trim();
    const blob = (text: string) =>
      execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: text, encoding: 'utf8' }).trim();
    git('tag', '-a', 'bad', '-m', 'blob', blob(`${link}\n`));
    git('tag', '-a', 'good', '-m', 'blob', blob('clean\n'));
    const push = (name: string) =>
      run(
        root,
        ['--pre-push', 'origin'],
        `refs/tags/${name} ${git('rev-parse', name).trim()} refs/tags/${name} ${head}\n`,
      );
    const bad = push('bad');
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/agent session link/);
    expect(push('good').status).toBe(0);
    expect(run(root, ['--tag-ref', 'refs/tags/good']).status).toBe(0);
    expect(run(root, ['--tag-ref', 'refs/tags/bad']).status).toBe(1);
    // A tag to a tree: entry names are scanned too, gitlinks included.
    const commit = git('rev-parse', 'HEAD').trim();
    const tree = execFileSync('git', ['mktree'], {
      cwd: root,
      input: `160000 commit ${commit}\t${id}\n`,
      encoding: 'utf8',
    }).trim();
    git('tag', '-a', 'gl', '-m', 'tree', tree);
    const gl = run(root, ['--tag-ref', git('rev-parse', 'gl').trim()]);
    expect(gl.status).toBe(1);
    expect(gl.stderr).toMatch(/session identifier/);
    // A tag to a commit that no origin branch has: its commits are checked.
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '--detach');
    writeFileSync(join(root, 'h.txt'), 'x\n');
    git('add', '-A');
    git('commit', '-qm', `fix: tagged\n\n${trailer}`);
    git('tag', '-a', 'rel', '-m', 'release');
    const rel = run(root, ['--tag-ref', 'refs/tags/rel']);
    expect(rel.status).toBe(1);
    expect(rel.stderr).toMatch(/commit [0-9a-f]{12} message:3: session trailer/);
  });

  it('pre-push lists the push URL, not the fetch remote, when they differ', () => {
    const { root, git } = repo();
    const fetchRemote = mkdtempSync(join(tmpdir(), 'foker-privacy-fetch-'));
    const pushRemote = mkdtempSync(join(tmpdir(), 'foker-privacy-push-'));
    dirs.push(fetchRemote, pushRemote);
    execFileSync('git', ['init', '-q', '--bare', fetchRemote]);
    execFileSync('git', ['init', '-q', '--bare', pushRemote]);
    git('remote', 'add', 'origin', fetchRemote);
    git('remote', 'set-url', '--push', 'origin', pushRemote);
    // The fetch remote already has a commit with a trailer; the push destination does not.
    writeFileSync(join(root, 'k.txt'), 'x\n');
    git('add', '-A');
    git('commit', '-qm', `feat: k\n\n${trailer}`);
    execFileSync('git', ['push', '-q', fetchRemote, 'HEAD:refs/heads/main'], { cwd: root });
    const head = git('rev-parse', 'HEAD').trim();
    const zero = '0'.repeat(40);
    const input = `refs/heads/main ${head} refs/heads/main ${zero}\n`;
    const out = run(root, ['--pre-push', 'origin', '--push-url', pushRemote], input);
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/session trailer/);
  });

  it('fails on an option it does not know, so a caller for another version never passes unchecked', () => {
    const { root } = repo();
    expect(run(root, ['--all', '--new-option', 'x']).status).toBe(2);
    expect(run(root, ['--since']).status).toBe(2);
    expect(run(root, ['--text-env', '--all']).status).toBe(2);
    expect(run(root, []).status).toBe(2);
  });

  it('pre-push refuses when the remote cannot be listed (no stale base is trusted)', () => {
    const { root, git } = repo();
    git('update-ref', 'refs/remotes/nowhere/main', 'HEAD');
    writeFileSync(join(root, 'f.txt'), 'x\n');
    git('add', '-A');
    git('commit', '-qm', 'feat: clean');
    const head = git('rev-parse', 'HEAD').trim();
    const zero = '0'.repeat(40);
    const out = run(root, ['--pre-push', 'nowhere'], `refs/heads/t ${head} refs/heads/t ${zero}\n`);
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/cannot list the remote:/);
    expect(out.stderr).not.toContain('nowhere');
  });

  it('CI with no usable base checks what the default branch lacks, even if another branch has it', () => {
    const { root, git } = repo();
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-qb', 'topic');
    writeFileSync(join(root, 'e.txt'), `${link}\n`);
    git('add', '-A');
    git('commit', '-qm', 'feat: z');
    writeFileSync(join(root, 'e.txt'), 'clean\n');
    git('add', '-A');
    git('commit', '-qm', 'feat: clean');
    // Two branches pushed together at the same tip.
    git('update-ref', 'refs/remotes/origin/topic', 'HEAD');
    git('update-ref', 'refs/remotes/origin/twin', 'HEAD');
    const out = run(root, ['--since', 'main']);
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/e\.txt:1: agent session link/);
  });

  it('pre-push checks what the push adds, also for a new branch', () => {
    const { root, git } = repo();
    const remote = mkdtempSync(join(tmpdir(), 'foker-privacy-remote-'));
    dirs.push(remote);
    execFileSync('git', ['init', '-q', '--bare', remote]);
    git('remote', 'add', 'origin', remote);
    git('push', '-q', 'origin', 'main');
    writeFileSync(join(root, 'd.txt'), 'x\n');
    git('add', '-A');
    git('commit', '-qm', `fix: y\n\n${trailer}`);
    const head = git('rev-parse', 'HEAD').trim();
    const zero = '0'.repeat(40);
    const out = run(root, ['--pre-push', 'origin'], `refs/heads/topic ${head} refs/heads/topic ${zero}\n`);
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/session trailer/);
    git('commit', '-q', '--amend', '-m', 'fix: y');
    const clean = git('rev-parse', 'HEAD').trim();
    expect(run(root, ['--pre-push', 'origin'], `refs/heads/topic ${clean} refs/heads/topic ${zero}\n`).status).toBe(0);
  });
});
