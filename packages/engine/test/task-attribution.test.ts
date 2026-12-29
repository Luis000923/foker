import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashCanonicalJson } from '@foker/core';
import type { TaskEvidence } from '@foker/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { TaskStore } from '../src/tasks/index.js';
import { standingRefusal } from '../src/tasks/repeat.js';
import { submitTask } from '../src/tasks/transaction.js';

const dirs: string[] = [];
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), name));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );

async function project(prepare: (root: string) => void = () => {}, place?: (root: string) => string) {
  const main = temp('attribution-');
  const put = (root: string, path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put(
    main,
    'foker.config.yaml',
    'version: 1\nvalidation: { profiles: { default: { checks: [s] } }, checks: { s: { builtin: secret-scan } } }\n',
  );
  put(main, '.gitignore', '.foker/\n');
  put(main, 'src/a.ts', 'export const a = 1;\n');
  put(main, 'run.sh', 'zero\n');
  put(main, '.tool.json', '0\n');
  put(main, 'dist/x.js', '0\n');
  git(main, 'init', '-q', '-b', 'main');
  prepare(main);
  git(main, 'add', '-A', '-f', '--', ':!.foker');
  git(main, 'commit', '-qm', 'base');
  const root = place ? place(main) : main;
  const trustBaseDir = temp('attribution-trust-');
  await approveLegacyTrust(root, { trustBaseDir, approvedBy: 'test' });
  const store = new TaskStore(root);
  return {
    root,
    store,
    put: (path: string, text: string) => put(root, path, text),
    begin: async (extra = {}) =>
      (await store.begin({ description: 'x', scope: { paths: ['src/**'] } }, undefined, extra)).task_id,
    submit: (id: string) => submitTask(root, id, { trustBaseDir }),
    evidence: (path: string | null | undefined) =>
      JSON.parse(readFileSync(join(root, path as string), 'utf8')) as TaskEvidence,
  };
}
type Project = Awaited<ReturnType<typeof project>>;
type Step = (p: Project) => unknown;
const nothing: Step = () => {};

describe('what a task answers for', () => {
  it.each<[string, Step, string[]]>([
    ['modified', (p) => p.put('run.sh', 'one\n'), ['run.sh']],
    ['not tracked', (p) => p.put('notes.txt', 'mine\n'), ['notes.txt']],
    ['hidden', (p) => p.put('.tool.json', '1\n'), ['.tool.json']],
    ['deleted', (p) => rmSync(join(p.root, 'run.sh')), ['run.sh']],
    ['renamed in the index', (p) => git(p.root, 'mv', 'run.sh', 'go.sh'), ['go.sh', 'run.sh']],
    [
      'staged',
      (p) => {
        p.put('run.sh', 'staged\n');
        git(p.root, 'add', 'run.sh');
      },
      ['run.sh'],
    ],
  ])('earlier work is kept, named and not refused: %s', async (_name, earlier, paths) => {
    const p = await project();
    earlier(p);
    const before = git(p.root, 'status', '--porcelain');
    const id = await p.begin();
    p.put('src/a.ts', 'export const a = 2;\n');
    const out = await p.submit(id);
    expect(out.state).toBe('COMPLETED');
    const evidence = p.evidence(out.evidence);
    expect(evidence.changes.map((c) => c.path)).toEqual(['src/a.ts']);
    const named = evidence.gates.flatMap((g) => g.findings).filter((f) => f.rule === 'scope/preexisting-untouched');
    expect(named.map((f) => f.file)).toEqual(paths);
    // The files and the index of the person are as they were.
    expect(git(p.root, 'status', '--porcelain', '--', ':!src')).toBe(before);
  });

  it.each<[string, Step, Step]>([
    ['a generated folder', (p) => p.put('dist/x.js', '1\n'), (p) => p.put('dist/x.js', '2\n')],
    ['a hidden file', (p) => p.put('.tool.json', '1\n'), (p) => p.put('.tool.json', '2\n')],
    ['a file that was not tracked', (p) => p.put('n.txt', '1\n'), (p) => p.put('n.txt', '2\n')],
    ['a file that was deleted and is back', (p) => rmSync(join(p.root, 'run.sh')), (p) => p.put('run.sh', 'two\n')],
  ])('what somebody changes again after begin is refused, whoever it was: %s', async (_name, earlier, later) => {
    const p = await project();
    earlier(p);
    const id = await p.begin();
    later(p);
    expect((await p.submit(id)).state).toBe('REJECTED');
  });

  it.skipIf(process.platform === 'win32')('a mode that changes is a change, and putting it back is heard', async () => {
    const p = await project();
    p.put('run.sh', 'one\n');
    const id = await p.begin();
    chmodSync(join(p.root, 'run.sh'), 0o755);
    expect((await p.submit(id)).state).toBe('REJECTED');
    await expect(p.submit(id)).rejects.toThrow(/nothing changed since it was refused/);
    chmodSync(join(p.root, 'run.sh'), 0o644);
    expect((await p.submit(id)).state).toBe('COMPLETED');
  });

  it('a task that an earlier version began has no proof, so the strict answer stays', async () => {
    const p = await project();
    p.put('run.sh', 'one\n');
    const id = await p.begin();
    const path = join(p.root, '.foker/tasks', `${id}.baseline.json`);
    const { dirty, ...old } = JSON.parse(readFileSync(path, 'utf8'));
    expect(Object.keys(dirty)).toEqual(['run.sh']);
    writeFileSync(path, JSON.stringify(old));
    // Without the record its seal is broken too: nobody can remove the proof, or write another one.
    expect((await p.submit(id)).state).toBe('BLOCKED');
    const record = join(p.root, '.foker/tasks', `${id}.json`);
    const task = JSON.parse(readFileSync(record, 'utf8'));
    task.baseline.snapshot_hash = hashCanonicalJson(JSON.stringify(old));
    const { untouchedSinceBegin } = await import('../src/tasks/baseline.js');
    expect(await untouchedSinceBegin(p.root, task)).toEqual(new Set());
  });

  it('a mandatory commit still refuses earlier work outside the scope', async () => {
    const p = await project();
    p.put('run.sh', 'one\n');
    const id = await p.begin({ commit_required: true });
    p.put('src/a.ts', 'export const a = 2;\n');
    const out = await p.submit(id);
    expect(out.state).not.toBe('COMPLETED');
    expect(p.evidence(out.evidence).gates.find((g) => g.gate === 'scope')?.status).toBe('fail');
  });

  it('a linked worktree answers for its own files only', async () => {
    const at = join(temp('attribution-linked-'), 'w');
    const p = await project(undefined, (main) => {
      git(main, 'worktree', 'add', '-q', at);
      writeFileSync(join(main, 'run.sh'), 'work in the other folder\n');
      return at;
    });
    p.put('notes.txt', 'mine\n');
    const id = await p.begin();
    p.put('src/a.ts', 'export const a = 2;\n');
    const out = await p.submit(id);
    expect(out.state).toBe('COMPLETED');
    expect(p.evidence(out.evidence).changes.map((c) => c.path)).toEqual(['src/a.ts']);
  });

  it.each<[string, Step]>([
    ['the same', nothing],
    ['another content', (p) => writeFileSync(join(p.root, 'lib/s.txt'), '2\n')],
  ])('a submodule that was already changed cannot be proven, so the task does not complete: %s', async (_n, later) => {
    const p = await project((main) => {
      const lib = temp('attribution-lib-');
      writeFileSync(join(lib, 's.txt'), '0\n');
      git(lib, 'init', '-q');
      git(lib, 'add', '-A');
      git(lib, 'commit', '-qm', 'lib');
      git(main, 'submodule', 'add', '-q', lib, 'lib');
    });
    p.put('lib/s.txt', '1\n');
    const id = await p.begin();
    later(p);
    expect((await p.submit(id)).state).not.toBe('COMPLETED');
  });

  it('a new process still knows the refusal after an interruption, and a commit by somebody else ends it', async () => {
    const p = await project();
    const id = await p.begin();
    p.put('run.sh', 'outside\n');
    expect((await p.submit(id)).state).toBe('REJECTED');
    const again = new TaskStore(p.root);
    expect(await standingRefusal(p.root, await again.get(id))).not.toBeNull();
    git(p.root, 'commit', '-qam', 'somebody else');
    expect(await standingRefusal(p.root, await again.get(id))).toBeNull();
  });
});
