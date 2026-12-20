import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { captureCandidate } from '../src/integrity/index.js';

// A read-only object store reproduces hosts that protect `.git` (Codex CLI `workspace-write`).
// chmod does not restrict root or Windows, so the case is POSIX non-root only.
const RESTRICTABLE = process.platform !== 'win32' && process.getuid?.() !== 0;

const dirs: string[] = [];
const locked: string[] = [];
afterEach(() => {
  for (const d of locked.splice(0)) chmodSync(d, 0o755);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'foker-ro-'));
  dirs.push(root);
  git(root, 'init', '-q');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/index.ts'), 'export const a = 1;\n');
  git(root, 'add', '-A');
  git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base');
  return root;
}

function lockGit(root: string): string[] {
  const objects = join(root, '.git/objects');
  const all = [join(root, '.git'), objects, ...readdirSync(objects).map((d) => join(objects, d))];
  for (const d of all) {
    chmodSync(d, 0o555);
    locked.push(d);
  }
  return all;
}

describe.skipIf(!RESTRICTABLE)('candidate capture with a read-only .git', () => {
  it('computes the same tree without writing to the repository', async () => {
    const root = repo();
    writeFileSync(join(root, 'src/health.ts'), "export const health = () => 'ok';\n");
    const before = execFileSync('find', ['.git', '-newer', '.git/HEAD'], { cwd: root, encoding: 'utf8' });
    lockGit(root);
    const sandboxed = await captureCandidate(root);
    expect(sandboxed.stats.object_store).toBe('overlay');
    expect(execFileSync('find', ['.git', '-newer', '.git/HEAD'], { cwd: root, encoding: 'utf8' })).toBe(before);
    expect(readdirSync(tmpdir()).some((n) => n.startsWith('foker-objects-') && n.includes(String(process.pid)))).toBe(
      false,
    );
    for (const d of locked.splice(0)) chmodSync(d, 0o755);
    const normal = await captureCandidate(root);
    expect(normal.stats.object_store).toBe('repository');
    expect(sandboxed.manifest.header.candidate_tree).toBe(normal.manifest.header.candidate_tree);
    expect(git(root, 'cat-file', '-t', normal.manifest.header.candidate_tree)).toBe('tree');
  });

  it('uses the repository store when it is writable', async () => {
    const root = repo();
    const snap = await captureCandidate(root);
    expect(snap.stats.object_store).toBe('repository');
  });
});
