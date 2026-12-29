import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashCanonicalJson } from '@foker/core';
import type { TaskEvidence } from '@foker/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { TaskStore } from '../src/tasks/index.js';
import { standsRefused } from '../src/tasks/repeat.js';
import { submitTask, type TransactionOptions } from '../src/tasks/transaction.js';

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
    submit: (id: string, options: TransactionOptions = {}) => submitTask(root, id, { trustBaseDir, ...options }),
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
    await expect(p.submit(id)).rejects.toThrow(/nothing changed since its scope was refused/);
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

  it.each<[string, Step, string]>([
    ['the same', nothing, 'COMPLETED'],
    ['another content', (p) => writeFileSync(join(p.root, 'lib/s.txt'), '2\n'), 'REJECTED'],
  ])('a submodule that was already changed: %s', async (_n, later, state) => {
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
    expect((await p.submit(id)).state).toBe(state);
  });

  it.each<[string, Step]>([
    ['the working copy is staged over the version of the person', (p) => git(p.root, 'add', 'run.sh')],
    [
      'another content is put only in the index',
      (p) => {
        const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: p.root, input: 'hidden\n' });
        git(p.root, 'update-index', '--cacheinfo', `100644,${String(oid).trim()},run.sh`);
      },
    ],
    ['the version of the person is taken out of the index', (p) => git(p.root, 'reset', '-q', '--', 'run.sh')],
    ['it is committed, and the file and the index stay the same', (p) => git(p.root, 'commit', '-qm', 'agent')],
    ['its change is hidden from git status', (p) => git(p.root, 'update-index', '--assume-unchanged', 'run.sh')],
    ['its change is hidden as not in the tree', (p) => git(p.root, 'update-index', '--skip-worktree', 'run.sh')],
  ])('what Git holds of the person is part of the proof: %s', async (_name, later) => {
    const p = await project();
    p.put('run.sh', 'staged by a person\n');
    git(p.root, 'add', 'run.sh');
    p.put('run.sh', 'and not staged\n');
    const id = await p.begin();
    later(p);
    expect((await p.submit(id)).state).toBe('REJECTED');
  });

  it.each<[string, Step]>([
    ['not staged', (p) => p.put('run.sh', 'one\n')],
    ['not tracked', (p) => p.put('notes.txt', 'mine\n')],
    [
      'staged',
      (p) => {
        p.put('run.sh', 'staged\n');
        git(p.root, 'add', 'run.sh');
      },
    ],
  ])('the evaluation in a copy looks at the index of the person: %s', async (_name, earlier) => {
    const p = await project();
    earlier(p);
    const id = await p.begin();
    p.put('src/a.ts', 'export const a = 2;\n');
    const out = await p.submit(id, { mode: 'snapshot' });
    expect(out.state).toBe('COMPLETED');
    expect(p.evidence(out.evidence).changes.map((c) => c.path)).toEqual(['src/a.ts']);
  });

  it('only the paths of the person are asked to Git, also when a name looks like a pattern', async () => {
    const p = await project();
    const names = ['data/[a].txt', 'data/a.txt', 'data/ñ and space.txt', ':(top)x.txt'].filter(
      (n) => process.platform !== 'win32' || !n.includes(':'),
    );
    for (const n of names) p.put(n, 'x\n');
    git(p.root, 'add', '-A');
    const { exactly } = await import('../src/tasks/baseline.js');
    const found = await exactly(p.root, names);
    for (const n of names) expect(found[n], n).toMatch(/^100644:\w+ index H 100644 \w+ 0$/);
    expect((await exactly(p.root, ['src/a.ts']))['src/a.ts']).toMatch(/ head 100644 blob \w+ index H 100644 /);
  });

  it.each([
    ['a mandatory commit', { commit_required: true }],
    ['a unit of Autofoker', { item_id: 'T-1' }],
  ])('%s keeps its attempts: they run out and somebody is called', async (_name, extra) => {
    const p = await project();
    const id = await p.begin(extra);
    p.put('run.sh', 'outside\n');
    const states = [];
    for (let i = 0; i < 3; i++) states.push((await p.submit(id)).state);
    expect(states.at(-1)).toBe('FAILED');
    expect(await standsRefused(p.root, await p.store.get(id))).toBe(false);
  });

  it('thousands of files that were there are read a few at a time', async () => {
    const p = await project();
    for (let i = 0; i < 400; i++) p.put(`data/${i}.txt`, `${i}\n`);
    let open = 0;
    let most = 0;
    const { exactly } = await import('../src/tasks/baseline.js');
    const paths = Array.from({ length: 400 }, (_, i) => `data/${i}.txt`);
    const watch = setInterval(() => {
      open = process.platform === 'linux' ? readdirSync('/proc/self/fd').length : 0;
      most = Math.max(most, open);
    }, 0);
    const before = process.platform === 'linux' ? readdirSync('/proc/self/fd').length : 0;
    expect(Object.keys(await exactly(p.root, paths))).toHaveLength(400);
    clearInterval(watch);
    expect(most - before).toBeLessThan(64);
  });

  it('a new process still knows the refusal after an interruption, and a commit by somebody else ends it', async () => {
    const p = await project();
    const id = await p.begin();
    p.put('run.sh', 'outside\n');
    expect((await p.submit(id)).state).toBe('REJECTED');
    const again = new TaskStore(p.root);
    expect(await standsRefused(p.root, await again.get(id))).toBe(true);
    git(p.root, 'commit', '-qam', 'somebody else');
    expect(await standsRefused(p.root, await again.get(id))).toBe(false);
  });
});
