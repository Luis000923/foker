/**
 * Test temporary files stay inside the per-run directory (scripts/test-tmp.ts) and are removed afterwards; writes
 * outside it are reported. Regression for test suites that left thousands of directories in /tmp.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestTmp, OWNER_FILE, probe, RUN_PREFIX } from '../../../scripts/test-tmp.js';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
/** Removal needs descriptor pinning (Linux with /proc); elsewhere the run directory is kept and listed. */
const linux = process.platform === 'linux' && probe();
const linuxUser = linux && process.getuid?.() !== 0;
/** Directory links: a junction on Windows needs no privilege; the type is ignored elsewhere. */
const link = (target: string, path: string) => symlinkSync(target, path, 'junction');

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) {
    // Only real directories (tests lock some read-only); links and junctions are removed, never followed.
    for (const sub of existsSync(d) ? readdirSync(d) : []) {
      const path = join(d, sub);
      if (lstatSync(path).isDirectory()) chmodSync(path, 0o700);
    }
    rmSync(d, { recursive: true, force: true });
  }
});

function parentDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'foker-tmpcheck-'));
  made.push(d);
  return d;
}

/** Unit tests watch only their synthetic parent, never the real system temporary directory. */
const quiet = (parent: string, extra: Partial<Parameters<typeof createTestTmp>[0]> = {}) =>
  createTestTmp({ parent, watch: [], env: {}, log: () => {}, ...extra });

describe('test run temporary directory', () => {
  it('this process and its children write temporary files inside the private run directory', () => {
    expect(basename(tmpdir())).toMatch(new RegExp(`^${RUN_PREFIX}`));
    expect(process.env['TMPDIR']).toBe(tmpdir());
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("node:os").tmpdir())'], {
      encoding: 'utf8',
    });
    expect(child.stdout).toBe(tmpdir());
  });

  it.skipIf(!linux)('removes the run directory and everything in it, and restores the environment', () => {
    const parent = parentDir();
    const env: NodeJS.ProcessEnv = { TMPDIR: '/original' };
    const run = quiet(parent, { env });
    expect(dirname(run.dir)).toBe(parent);
    expect(env['TMPDIR']).toBe(run.dir);
    expect(env['TMP']).toBe(run.dir);
    mkdirSync(join(run.dir, 'autofoker-abc123', 'deep'), { recursive: true });
    writeFileSync(join(run.dir, 'autofoker-abc123', 'deep', 'f'), 'x');
    expect(run.teardown()).toEqual([]);
    expect(existsSync(run.dir)).toBe(false);
    expect(env['TMPDIR']).toBe('/original');
    expect(env['TMP']).toBeUndefined();
    expect(readdirSync(parent)).toEqual([]);
  });

  it.skipIf(!linux)('never follows a symbolic link inside the run directory', () => {
    const parent = parentDir();
    const outside = parentDir();
    writeFileSync(join(outside, 'keep'), 'user data');
    const run = quiet(parent);
    link(outside, join(run.dir, 'autofoker-link'));
    run.teardown();
    expect(existsSync(run.dir)).toBe(false);
    expect(existsSync(join(outside, 'keep'))).toBe(true);
  });

  it('does not touch a run directory that was replaced (by a link) before the teardown', () => {
    const parent = parentDir();
    const outside = parentDir();
    writeFileSync(join(outside, 'keep'), 'user data');
    const messages: string[] = [];
    const run = quiet(parent, { log: (m) => messages.push(m) });
    rmSync(run.dir, { recursive: true });
    link(outside, run.dir);
    run.teardown();
    expect(existsSync(join(outside, 'keep'))).toBe(true);
    expect(messages.join('\n')).toContain(linux ? 'was not touched' : 'run directory is kept');
    rmSync(run.dir);
  });

  it.skipIf(!linux)(
    'a run directory replaced by a link during the removal: only the original directory is emptied',
    () => {
      const parent = parentDir();
      const outside = parentDir();
      writeFileSync(join(outside, 'keep'), 'user data');
      const moved = join(parent, 'moved-original');
      const messages: string[] = [];
      const run = quiet(parent, {
        log: (m) => messages.push(m),
        onPinned: (dir) => {
          renameSync(dir, moved);
          link(outside, dir);
        },
      });
      writeFileSync(join(run.dir, 'autofoker-file'), 'x');
      run.teardown();
      expect(existsSync(join(outside, 'keep'))).toBe(true);
      // Emptied; its owner file is restored through the pinned descriptor, so the next run lists it.
      expect(readdirSync(moved)).toEqual([OWNER_FILE]);
      expect(messages.join('\n')).toContain('could not remove');
      rmSync(run.dir);
    },
  );

  it('reports fixture entries written outside the run directory, and fails in strict mode', () => {
    const parent = parentDir();
    mkdirSync(join(parent, 'foker-old-before'));
    const messages: string[] = [];
    const run = quiet(parent, { log: (m) => messages.push(m) });
    mkdirSync(join(parent, 'foker-tx-leak01'));
    // Fixture prefixes outside the known list are recognised by the mkdtemp shape.
    for (const n of ['recognize-Ab12Cd', 'foker Xy34Zq', 'cb-Q1w2E3', 'trust-binding-a1B2c3'])
      mkdirSync(join(parent, n));
    writeFileSync(join(parent, 'unrelated.txt'), 'not a fixture');
    mkdirSync(join(parent, 'node-compile-cache'));
    expect(run.teardown()).toEqual(
      ['cb-Q1w2E3', 'foker Xy34Zq', 'foker-tx-leak01', 'recognize-Ab12Cd', 'trust-binding-a1B2c3'].map((n) =>
        join(parent, n),
      ),
    );
    expect(messages.join('\n')).toContain('foker-tx-leak01');

    const strict = quiet(parent, { strict: true });
    mkdirSync(join(parent, 'autofoker-leak02'));
    expect(() => strict.teardown()).toThrow(/written outside the run directory/);
    expect(existsSync(strict.dir)).toBe(!strict.removable);
  });

  it('a run killed abruptly is reported by the next run (dead owner, no owner file once idle), never deleted', () => {
    const parent = parentDir();
    const dead = join(parent, `${RUN_PREFIX}dead01`);
    mkdirSync(dead);
    writeFileSync(join(dead, OWNER_FILE), JSON.stringify({ pid: 999_999_999, started: new Date().toISOString() }));
    const fresh = join(parent, `${RUN_PREFIX}fresh1`);
    mkdirSync(fresh); // no owner file yet: a run that is starting
    const idle = join(parent, `${RUN_PREFIX}idle01`);
    mkdirSync(idle); // no owner file and idle: killed before writing it
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(idle, old, old);
    const reused = join(parent, `${RUN_PREFIX}reuse1`);
    mkdirSync(reused); // live pid, but older than any run: the pid was reused
    writeFileSync(
      join(reused, OWNER_FILE),
      JSON.stringify({ pid: process.pid, started: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }),
    );
    const outside = parentDir();
    link(outside, join(parent, `${RUN_PREFIX}link01`)); // never followed

    const messages: string[] = [];
    const run = quiet(parent, { log: (m) => messages.push(m), isAlive: (pid) => pid === process.pid });
    expect(run.stale).toEqual([dead, idle, reused]);
    expect(messages.join('\n')).toMatch(/Nothing was deleted/);
    run.teardown();
    for (const d of [dead, fresh, idle, reused]) expect(existsSync(d)).toBe(true);
  });

  it.skipIf(!linuxUser)(
    'an incomplete cleanup keeps the owner file, is reported next time and fails strict mode',
    () => {
      const parent = parentDir();
      const messages: string[] = [];
      const run = quiet(parent, { log: (m) => messages.push(m) });
      const locked = join(run.dir, 'autofoker-locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'f'), 'x');
      chmodSync(locked, 0o500);
      try {
        expect(() => run.teardown()).not.toThrow();
        expect(messages.join('\n')).toContain('could not remove');
        expect(existsSync(join(run.dir, OWNER_FILE))).toBe(true);
        const next = quiet(parent, { isAlive: () => false });
        expect(next.stale).toEqual([run.dir]);
        next.teardown();

        const strict = quiet(parent, { strict: true });
        const locked2 = join(strict.dir, 'autofoker-locked');
        mkdirSync(locked2);
        writeFileSync(join(locked2, 'f'), 'x');
        chmodSync(locked2, 0o500);
        expect(() => strict.teardown()).toThrow(/not removed completely/);
        chmodSync(locked2, 0o700);
        rmSync(strict.dir, { recursive: true, force: true });
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  it('where a safe removal is not possible the run directory is kept, listed with its command and never fails', () => {
    const parent = parentDir();
    const outside = parentDir();
    writeFileSync(join(outside, 'keep'), 'user data');
    const messages: string[] = [];
    // macOS, Windows and Linux without /proc: same path.
    const run = quiet(parent, { safeRemoval: false, strict: true, log: (m) => messages.push(m) });
    expect(run.removable).toBe(false);
    writeFileSync(join(run.dir, 'autofoker-file'), 'x');
    link(outside, join(run.dir, 'autofoker-link'));
    expect(() => run.teardown()).not.toThrow();
    expect(existsSync(join(run.dir, 'autofoker-file'))).toBe(true);
    expect(existsSync(join(run.dir, OWNER_FILE))).toBe(true);
    expect(existsSync(join(outside, 'keep'))).toBe(true);
    expect(messages.join('\n')).toMatch(/run directory is kept[\s\S]*Remove it with/);
    // The next run lists it, also from this same (live) process; it still deletes nothing.
    const next = quiet(parent, { safeRemoval: false });
    expect(next.stale).toEqual([run.dir]);
    next.teardown();
    expect(existsSync(run.dir)).toBe(true);
  });

  it.skipIf(!linux)(
    'a nested directory swapped for a link during the removal: the link is dropped, never followed',
    () => {
      const parent = parentDir();
      const outside = parentDir();
      writeFileSync(join(outside, 'keep'), 'user data');
      const moved = join(parent, 'movednested');
      const run = quiet(parent, {
        onDescend: (path) => {
          if (path !== join(run.dir, 'autofoker-a', 'b')) return;
          renameSync(path, moved);
          link(outside, path);
        },
      });
      mkdirSync(join(run.dir, 'autofoker-a', 'b'), { recursive: true });
      writeFileSync(join(run.dir, 'autofoker-a', 'b', 'f'), 'x');
      expect(run.teardown()).toEqual([]);
      expect(existsSync(join(outside, 'keep'))).toBe(true);
      expect(readdirSync(moved)).toEqual(['f']);
      expect(existsSync(run.dir)).toBe(false);
    },
  );

  it.skipIf(!linux)('a write after the run directory was emptied: kept with its owner file, listed next time', () => {
    const parent = parentDir();
    const messages: string[] = [];
    const run = quiet(parent, {
      log: (m) => messages.push(m),
      onEmptied: (dir) => writeFileSync(join(dir, 'late'), 'x'),
    });
    run.teardown();
    expect(messages.join('\n')).toContain('could not remove');
    expect(readdirSync(run.dir).sort()).toEqual([OWNER_FILE, 'late'].sort());
    expect(quiet(parent).stale).toEqual([run.dir]);
  });

  it.skipIf(!linux)(
    'an ancestor swapped for a link before the final rmdir: only the original run directory goes',
    () => {
      const top = parentDir();
      const outside = parentDir();
      const parent = join(top, 'p');
      mkdirSync(parent);
      let decoy = '';
      const run = quiet(parent, {
        onEmptied: (dir) => {
          renameSync(parent, join(top, 'pmoved'));
          link(outside, parent);
          decoy = join(outside, basename(dir));
          mkdirSync(decoy);
        },
      });
      run.teardown();
      // The empty directory at the swapped path is not ours: it stays; the original was removed under its parent.
      expect(existsSync(decoy)).toBe(true);
      expect(readdirSync(join(top, 'pmoved'))).toEqual([]);
      rmSync(parent);
    },
  );

  it.skipIf(!linux)('a run directory renamed away before teardown is reported, never taken as removed', () => {
    const parent = parentDir();
    const messages: string[] = [];
    const run = quiet(parent, { strict: true, log: (m) => messages.push(m) });
    renameSync(run.dir, join(parent, 'renamed'));
    expect(() => run.teardown()).toThrow(/was not removed completely/);
    expect(messages.join('\n')).toMatch(/disappeared before cleanup/);
    // The moved directory is left as it is (it is no longer at the path this run owns).
    expect(readdirSync(join(parent, 'renamed'))).toEqual([OWNER_FILE]);
  });

  it.skipIf(!linux)(
    'data that existed before the run, renamed into its tree, is kept and reported, never removed',
    () => {
      const parent = parentDir();
      const outside = parentDir();
      mkdirSync(join(outside, 'precious'));
      writeFileSync(join(outside, 'precious', 'keep.txt'), 'user data');
      writeFileSync(join(outside, 'old.txt'), 'user data');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
      const messages: string[] = [];
      const run = quiet(parent, { strict: true, log: (m) => messages.push(m) });
      writeFileSync(join(run.dir, 'new.txt'), 'test output');
      renameSync(join(outside, 'precious'), join(run.dir, 'precious'));
      renameSync(join(outside, 'old.txt'), join(run.dir, 'old.txt'));
      expect(() => run.teardown()).toThrow(/was not removed completely/);
      expect(readFileSync(join(run.dir, 'precious', 'keep.txt'), 'utf8')).toBe('user data');
      expect(readFileSync(join(run.dir, 'old.txt'), 'utf8')).toBe('user data');
      expect(existsSync(join(run.dir, 'new.txt'))).toBe(false);
      expect(messages.join('\n')).toMatch(/older than the run directory/);
    },
  );

  it('two active runs of one process in the same parent are not listed as stale', () => {
    const parent = parentDir();
    const first = quiet(parent);
    const second = quiet(parent);
    expect(second.stale).toEqual([]);
    second.teardown();
    first.teardown();
  });

  it('teardown is idempotent', () => {
    const parent = parentDir();
    const run = quiet(parent);
    run.teardown();
    expect(run.teardown()).toEqual([]);
  });
});

describe('test run temporary directory: real vitest runs', () => {
  /** Runs vitest on a one-test fixture project; the test writes temporary files and fails. */
  function runVitest(pool: 'forks' | 'threads', extraEnv: NodeJS.ProcessEnv = {}) {
    const root = parentDir();
    const parent = parentDir();
    writeFileSync(
      join(root, 'vitest.config.mjs'),
      `export default { test: { include: ['*.test.mjs'], globals: true, pool: ${JSON.stringify(pool)}, ` +
        `globalSetup: [${JSON.stringify(join(REPO, 'scripts/test-tmp.ts'))}] } };\n`,
    );
    writeFileSync(
      join(root, 'a.test.mjs'),
      [
        "import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';",
        "import { tmpdir } from 'node:os';",
        "import { join } from 'node:path';",
        "test('writes temporary files, then fails', () => {",
        "  const d = mkdtempSync(join(tmpdir(), 'autofoker-'));",
        "  writeFileSync(join(d, 'f'), 'x');",
        "  if (process.env.LEAK_TO) mkdirSync(join(process.env.LEAK_TO, 'foker-leak-' + process.pid));",
        '  if (!process.env.PASS) expect(1).toBe(2);',
        '});',
        '',
      ].join('\n'),
    );
    const out = spawnSync(
      process.execPath,
      [join(REPO, 'node_modules/vitest/vitest.mjs'), 'run', '--root', root, '--config', 'vitest.config.mjs'],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          TMPDIR: parent,
          TMP: parent,
          TEMP: parent,
          CI: '',
          ...extraEnv,
          ...(extraEnv['LEAK_TO'] === 'PARENT' ? { LEAK_TO: parent } : {}),
        },
        timeout: 120_000,
      },
    );
    const left = readdirSync(parent).filter((n) => n !== 'node-compile-cache');
    return { out, parent, left };
  }

  it.each(['forks', 'threads'] as const)('pool %s: a failing run removes its run directory completely', (pool) => {
    const { out, left } = runVitest(pool);
    expect(out.status).not.toBe(0); // the fixture test fails on purpose
    expect(`${out.stdout}${out.stderr}`).toContain('writes temporary files, then fails');
    if (linux) expect(left).toEqual([]);
    else {
      // Kept and listed where a safe removal is not possible; nothing else is left.
      expect(left).toHaveLength(1);
      expect(left[0]).toMatch(new RegExp(`^${RUN_PREFIX}`));
      expect(`${out.stdout}${out.stderr}`).toContain('run directory is kept');
    }
  });

  it('passing tests with a write outside the run directory: strict mode alone fails the run, warn mode passes', () => {
    const warn = runVitest('forks', { FOKER_TEST_LEAKS: 'warn', LEAK_TO: 'PARENT', PASS: '1' });
    expect(warn.out.status).toBe(0);
    expect(`${warn.out.stdout}${warn.out.stderr}`).toMatch(/written outside the run directory[\s\S]*foker-leak-/);
    const { out, left } = runVitest('forks', { FOKER_TEST_LEAKS: 'fail', LEAK_TO: 'PARENT', PASS: '1' });
    expect(out.status).not.toBe(0);
    expect(`${out.stdout}${out.stderr}`).toMatch(/written outside the run directory[\s\S]*foker-leak-/);
    // The leak itself is left for the person to see; the run directory is still removed.
    expect(left.filter((n) => n.startsWith(RUN_PREFIX))).toHaveLength(linux ? 0 : 1);
    expect(left.some((n) => n.startsWith('foker-leak-'))).toBe(true);
  });
});
