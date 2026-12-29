/** What the disk does not show, and names and entries that are not a plain file: HEAD, the index, modes, submodules. */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TaskEvidence } from '@foker/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust } from '../src/authz/trust.js';
import { heldSinceBegin } from '../src/tasks/baseline.js';
import { TaskStore } from '../src/tasks/index.js';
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
const files = (root: string) => ({
  root,
  put: (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  },
  rm: (path: string) => rmSync(join(root, path), { recursive: true, force: true }),
  git: (...args: string[]) => git(root, ...args),
});
type Project = ReturnType<typeof files>;
type Step = (p: Project) => void;
const nothing: Step = () => {};
const inside = (p: Project, path: string, ...args: string[]) => git(join(p.root, path), ...args);
const posix = process.platform !== 'win32';

/** One task over `src/**`: what was there before `begin`, and what happens while it is open. */
async function task(before: Step, during: Step, isolation: 'in_place' | 'snapshot', submodule = false) {
  const p = files(temp('hidden-'));
  p.put(
    'foker.config.yaml',
    'version: 1\nvalidation: { profiles: { default: { checks: [s] } }, checks: { s: { builtin: secret-scan } } }\n',
  );
  p.put('.gitignore', '.foker/\n');
  p.put('src/a.ts', 'export const a = 1;\n');
  p.put('run.sh', 'zero\n');
  p.put('lib/x', '1\n');
  p.git('init', '-q');
  p.git('config', 'core.autocrlf', 'false');
  if (submodule) {
    const other = files(temp('other-'));
    other.put('f', '0\n');
    other.git('init', '-q');
    other.git('add', '-A');
    other.git('commit', '-qm', 'o');
    p.git('submodule', '--quiet', 'add', other.root, 'sub');
  }
  p.git('add', '-A');
  p.git('commit', '-qm', 'base');
  const trustBaseDir = temp('trust-');
  await approveLegacyTrust(p.root, { trustBaseDir, approvedBy: 'test' });
  before(p);
  const { task_id } = await new TaskStore(p.root).begin({
    description: 't',
    scope: { paths: ['src/**'] },
  });
  p.put('src/a.ts', 'export const a = 2;\n');
  during(p);
  const out = await submitTask(p.root, task_id, { trustBaseDir, mode: isolation });
  const evidence = JSON.parse(readFileSync(join(p.root, out.evidence as string), 'utf8')) as TaskEvidence;
  // The mode that was asked for is the one that ran.
  const runs = join(p.root, '.foker/runs', task_id);
  const seal = (readdirSync(runs, { recursive: true }) as string[]).find((f) => /r1[\\/]evidence\.json$/.test(f));
  expect(JSON.parse(readFileSync(join(runs, seal as string), 'utf8')).mode).toBe(isolation);
  const findings = evidence.gates.flatMap((g) => g.findings);
  const named = (rule: string) => findings.filter((f) => f.rule === rule).map((f) => f.file);
  return { p, state: out.state, evidence, findings, named };
}

describe.each(['in_place', 'snapshot'] as const)('what the disk does not show (%s)', (isolation) => {
  it.each<[string, Step, string]>([
    [
      'staged, and the disk put back',
      (p) => {
        p.put('run.sh', 'other\n');
        p.git('add', 'run.sh');
        p.put('run.sh', 'zero\n');
      },
      'run.sh',
    ],
    [
      'a new file that is staged and removed from the disk',
      (p) => {
        p.put('n.txt', 'other\n');
        p.git('add', 'n.txt');
        p.rm('n.txt');
      },
      'n.txt',
    ],
    [
      'committed, and the disk put back',
      (p) => {
        p.put('run.sh', 'other\n');
        p.git('commit', '-qm', 'x', '--', 'run.sh');
        p.put('run.sh', 'zero\n');
      },
      'run.sh',
    ],
    ['removed from the index only', (p) => p.git('rm', '-q', '--cached', 'run.sh'), 'run.sh'],
  ])('is refused outside the scope: %s', async (_name, during, path) => {
    const out = await task(nothing, during, isolation);
    expect(out.state).toBe('REJECTED');
    expect(out.named('scope/out-of-scope')).toEqual([path]);
  });

  it('a version that is staged on top of the work of a person is refused, also when the disk is clean', async () => {
    const out = await task(
      (p) => p.put('run.sh', 'mine\n'),
      (p) => {
        p.git('add', 'run.sh');
        p.put('run.sh', 'zero\n');
      },
      isolation,
    );
    expect(out.state).toBe('REJECTED');
  });

  it('a secret that is only in the index is found, and an old line of the file is not', async () => {
    const key = `AKIA${'IOSFODNN7ABCDEFG'}`;
    const out = await task(
      nothing,
      (p) => {
        p.put('src/a.ts', `export const k = "${key}";\n`);
        p.git('add', 'src/a.ts');
        p.put('src/a.ts', 'export const a = 2;\n');
      },
      isolation,
    );
    expect(out.state).toBe('BLOCKED');
    expect(out.findings.some((f) => f.rule?.startsWith('secret/') && f.file === 'src/a.ts')).toBe(true);
    expect(JSON.stringify(out.evidence)).not.toContain(key);
  });

  it('a version in the index that is not the one that was checked is said', async () => {
    const out = await task(
      nothing,
      (p) => {
        p.git('add', 'src/a.ts');
        p.put('src/a.ts', 'export const a = 3;\n');
      },
      isolation,
    );
    expect(out.state).toBe('COMPLETED');
    expect(out.named('scope/index-differs')).toEqual(['src/a.ts']);
  });

  it('a commit of the work of the task itself is not a fault', async () => {
    const out = await task(nothing, (p) => p.git('commit', '-qam', 'work'), isolation);
    expect(out.state).toBe('COMPLETED');
    expect(out.evidence.changes.map((c) => c.path)).toEqual(['src/a.ts']);
    expect(out.named('scope/index-differs')).toEqual([]);
  });

  it.runIf(posix)('a mode that changes in a file that was clean is refused', async () => {
    expect((await task(nothing, (p) => chmodSync(join(p.root, 'run.sh'), 0o755), isolation)).state).toBe('REJECTED');
  });

  it('what a build writes in a tracked folder is still not a change of the task', async () => {
    const out = await task(
      (p) => {
        p.put('dist/x.js', '0\n');
        p.git('add', '-A');
        p.git('commit', '-qm', 'dist');
      },
      (p) => p.put('dist/x.js', '1\n'),
      isolation,
    );
    expect(out.state).toBe('COMPLETED');
  });
});

describe.each(['in_place', 'snapshot'] as const)('work of a person that is gone (%s)', (isolation) => {
  it('is named when the file is back as in the commit', async () => {
    const out = await task(
      (p) => p.put('run.sh', 'mine\n'),
      (p) => p.git('checkout', '--', 'run.sh'),
      isolation,
    );
    expect(out.state).toBe('COMPLETED');
    expect(out.named('scope/preexisting-gone')).toEqual(['run.sh']);
  });

  it('waits for a person when no commit has the file', async () => {
    const out = await task(
      (p) => p.put('n.txt', 'mine\n'),
      (p) => p.rm('n.txt'),
      isolation,
    );
    expect(out.state).toBe('AWAITING_APPROVAL');
    expect(out.evidence.changes).toContainEqual({ path: 'n.txt', change: 'deleted' });
  });
});

describe.each(['in_place', 'snapshot'] as const)('names and entries (%s)', (isolation) => {
  it.runIf(posix).each(['a\\b.txt', 'a\nb.txt', 'a"b.txt', 'C:x.txt', ' a .txt'])('a file named %j', async (name) => {
    // A name that looks like a drive is refused by the record, before and now.
    if (/^[A-Za-z]:/.test(name)) return;
    const kept = await task((p) => p.put(name, 'x\n'), nothing, isolation);
    // A copy is never written with a name that is another path in Windows: it stops, and the record stays readable.
    if (isolation === 'snapshot' && name.includes('\\')) return expect(kept.state).toBe('BLOCKED');
    expect(kept.state).toBe('COMPLETED');
    expect(kept.named('scope/preexisting-untouched')).toEqual([name]);
    const added = await task(nothing, (p) => p.put(name, 'x\n'), isolation);
    expect(added.state).toBe('REJECTED');
    expect(added.named('scope/out-of-scope')).toEqual([name]);
  });

  it('a file that is now a folder: earlier work is kept, and later work is refused', async () => {
    const swap: Step = (p) => {
      p.rm('run.sh');
      p.put('run.sh/x', 'a\n');
    };
    const kept = await task(swap, nothing, isolation);
    expect(kept.state).toBe('COMPLETED');
    expect(kept.named('scope/preexisting-untouched')).toEqual(['run.sh', 'run.sh/x']);
    expect((await task(swap, (p) => p.put('run.sh/x', 'b\n'), isolation)).state).toBe('REJECTED');
    expect((await task(nothing, swap, isolation)).state).toBe('REJECTED');
  });

  it('a folder that is now a file', async () => {
    const swap: Step = (p) => {
      p.rm('lib');
      p.put('lib', 'a\n');
    };
    expect((await task(swap, nothing, isolation)).state).toBe('COMPLETED');
    expect((await task(nothing, swap, isolation)).state).toBe('REJECTED');
  });

  it('another repository inside, without a submodule', async () => {
    const inner: Step = (p) => {
      p.put('inner/f', 'x\n');
      inside(p, 'inner', 'init', '-q');
    };
    expect((await task(inner, nothing, isolation)).state).toBe('COMPLETED');
    expect((await task(inner, (p) => p.put('inner/f', 'y\n'), isolation)).state).toBe('REJECTED');
    expect((await task(inner, (p) => inside(p, 'inner', 'add', 'f'), isolation)).state).toBe('REJECTED');
  });

  const move: Step = (p) => inside(p, 'sub', 'commit', '-q', '--allow-empty', '-m', 'm');
  const edit: Step = (p) => p.put('sub/f', 'mine\n');
  it.each<[string, Step, Step, string]>([
    ['clean', nothing, nothing, 'COMPLETED'],
    ['moved before, the same', move, nothing, 'COMPLETED'],
    ['edited before, the same', edit, nothing, 'COMPLETED'],
    ['moved before and again', move, move, 'REJECTED'],
    ['edited before and again', edit, (p) => p.put('sub/f', 'other\n'), 'REJECTED'],
    ['edited before, then staged inside', edit, (p) => inside(p, 'sub', 'add', 'f'), 'REJECTED'],
    ['moved', nothing, move, 'REJECTED'],
    ['edited', nothing, edit, 'REJECTED'],
    ['a new file', nothing, (p) => p.put('sub/new', 'x\n'), 'REJECTED'],
    [
      'moved, and hidden by the configuration',
      nothing,
      (p) => {
        p.git('config', 'submodule.sub.ignore', 'all');
        move(p);
      },
      'REJECTED',
    ],
  ])('a submodule: %s', async (_name, before, during, state) => {
    expect((await task(before, during, isolation, true)).state).toBe(state);
  });
});

describe.each(['in_place', 'snapshot'] as const)('core.autocrlf=true (%s)', (isolation) => {
  const windows: Step = (p) => {
    p.git('config', 'core.autocrlf', 'true');
    p.rm('run.sh');
    p.rm('src/a.ts');
    p.git('checkout', '--', '.');
    expect(readFileSync(join(p.root, 'run.sh'), 'utf8')).toBe('zero\r\n');
  };
  const mine: Step = (p) => {
    windows(p);
    p.put('run.sh', 'mine\r\n');
  };
  it.each<[string, Step, Step, string]>([
    ['nothing else', windows, nothing, 'COMPLETED'],
    ['earlier work, the same', mine, nothing, 'COMPLETED'],
    ['earlier work, put back with its line endings', mine, (p) => p.put('run.sh', 'zero\r\n'), 'COMPLETED'],
    ['earlier work, changed', mine, (p) => p.put('run.sh', 'other\r\n'), 'REJECTED'],
    ['earlier work, staged', mine, (p) => p.git('add', 'run.sh'), 'REJECTED'],
    ['the work of the task, staged', windows, (p) => p.git('add', 'src/a.ts'), 'COMPLETED'],
  ])('%s', async (_name, before, during, state) => {
    const out = await task(before, during, isolation);
    expect(out.state).toBe(state);
    expect(out.named('scope/index-differs')).toEqual([]);
  });
});

describe('Git that does not answer', () => {
  const broken: Step = (p) => p.git('config', 'status.showUntrackedFiles', 'bogus');
  it('a change that only Git shows is never taken as no change', async () => {
    const staged: Step = (p) => {
      p.put('run.sh', 'mine\n');
      p.git('add', 'run.sh');
      p.put('run.sh', 'zero\n');
      broken(p);
    };
    for (const isolation of ['in_place', 'snapshot'] as const)
      await expect(task(nothing, staged, isolation)).rejects.toThrow('git status failed');
  });
  it('a task is not opened without knowing what was changed before', async () => {
    await expect(task(broken, nothing, 'in_place')).rejects.toThrow('git status failed');
  });
  it('the commit of begin that is not there any more is not taken as no change', async () => {
    const gone: Step = (p) => {
      p.git('checkout', '-q', '--orphan', 'other');
      p.git('commit', '-qm', 'other');
      for (const branch of p.git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n'))
        if (branch && branch !== 'other') p.git('branch', '-qD', branch);
      p.git('reflog', 'expire', '--expire=now', '--all');
      p.git('gc', '-q', '--prune=now');
    };
    await expect(task(nothing, gone, 'in_place')).rejects.toThrow('git diff failed');
  });
});

it('a committed change is found by the difference between the two commits, and not only by the status', async () => {
  const p = files(temp('committed-'));
  p.put('run.sh', 'zero\n');
  p.put('.gitignore', '.foker/\n');
  p.git('init', '-q');
  p.git('add', '-A');
  p.git('commit', '-qm', 'base');
  const opened = await new TaskStore(p.root).begin({ description: 't', scope: { paths: ['src/**'] } });
  p.put('run.sh', 'mine\n');
  p.git('commit', '-qam', 'mine');
  // The status is clean: only the commits say it.
  expect(p.git('status', '--porcelain')).toBe('');
  expect([...(await heldSinceBegin(p.root, opened))]).toEqual(['run.sh']);
});
