/**
 * Test temporary files stay inside the per-run directory (scripts/test-tmp.ts, scripts/test-namespace.ts): on Linux a
 * private tmpfs in a user namespace that the kernel frees, elsewhere a kept and reported directory. Nothing is ever
 * deleted recursively. Writes outside it are reported. Regression for test suites that left thousands of
 * directories in /tmp.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestTmp, isOwnTmpfs, OWNER_FILE, RUN_PREFIX } from '../../../scripts/test-tmp.js';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
/** This run itself is contained: the suite was started on Linux with user namespaces available. */
const namespaces = isOwnTmpfs(tmpdir());
/** Directory links: a junction on Windows needs no privilege; the type is ignored elsewhere. */
const link = (target: string, path: string) => symlinkSync(target, path, 'junction');

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function parentDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'foker-tmpcheck-'));
  made.push(d);
  return d;
}

/** Unit tests watch only their synthetic parent, never the real system temporary directory. */
const quiet = (parent: string, extra: Partial<Parameters<typeof createTestTmp>[0]> = {}) =>
  createTestTmp({ parent, watch: [], env: {}, log: () => {}, namespaceDir: null, ...extra });

describe('test run temporary directory', () => {
  it('this process and its children write temporary files inside the private run directory', () => {
    expect(basename(tmpdir())).toMatch(new RegExp(`^${RUN_PREFIX}`));
    expect(process.env['TMPDIR']).toBe(tmpdir());
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("node:os").tmpdir())'], {
      encoding: 'utf8',
    });
    expect(child.stdout).toBe(tmpdir());
  });

  it.skipIf(process.platform !== 'linux' || process.env['FOKER_TEST_NAMESPACE'] === 'off')(
    'on Linux the suite runs on a private tmpfs when user namespaces are available, or says why not',
    () => {
      const probe = spawnSync('unshare', ['--user', '--map-root-user', '--mount', '--', '/bin/true']);
      expect(namespaces).toBe(probe.status === 0);
    },
  );

  it('outside a namespace the run directory is kept with its files, reported with its command, never deleted', () => {
    const parent = parentDir();
    const outside = parentDir();
    writeFileSync(join(outside, 'keep'), 'user data');
    const messages: string[] = [];
    const run = quiet(parent, { strict: true, log: (m) => messages.push(m) });
    expect(run.contained).toBe(false);
    writeFileSync(join(run.dir, 'autofoker-file'), 'x');
    link(outside, join(run.dir, 'autofoker-link'));
    expect(() => run.teardown()).not.toThrow();
    expect(existsSync(join(run.dir, 'autofoker-file'))).toBe(true);
    expect(existsSync(join(run.dir, OWNER_FILE))).toBe(true);
    expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('user data');
    expect(messages.join('\n')).toMatch(/run directory is kept[\s\S]*Remove it with/);
    // The next run lists it, also from this same (live) process; it still deletes nothing.
    const next = quiet(parent);
    expect(next.stale).toEqual([run.dir]);
    next.teardown();
    expect(existsSync(run.dir)).toBe(true);
  });

  it('a namespace directory that is not a private tmpfs mount is never used nor touched', () => {
    const parent = parentDir();
    const fake = parentDir();
    writeFileSync(join(fake, 'user-data'), 'keep');
    const messages: string[] = [];
    const run = quiet(parent, { namespaceDir: fake, log: (m) => messages.push(m) });
    expect(run.contained).toBe(false);
    expect(run.dir).not.toBe(fake);
    run.teardown();
    expect(readdirSync(fake)).toEqual(['user-data']);
    expect(messages.join('\n')).toMatch(/not a private tmpfs mount/);
  });

  it('a namespace mount point is active while its launcher lives, and listed (empty) once it is gone', () => {
    const parent = parentDir();
    const live = join(parent, `${RUN_PREFIX}ns${process.pid}-abc123`);
    const gone = join(parent, `${RUN_PREFIX}ns999999999-def456`);
    mkdirSync(live);
    mkdirSync(gone);
    const run = quiet(parent, { isAlive: (pid) => pid === process.pid });
    expect(run.stale).toEqual([gone]);
    run.teardown();
  });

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
    expect(existsSync(strict.dir)).toBe(true); // kept: nothing is ever deleted outside a namespace tmpfs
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
    // Same entry points as the repository config: the namespace launcher, then the run directory setup.
    writeFileSync(
      join(root, 'vitest.config.mjs'),
      `import { enterTestNamespace } from ${JSON.stringify(join(REPO, 'scripts/test-namespace.ts'))};\n` +
        'enterTestNamespace();\n' +
        `export default { test: { include: ['*.test.mjs'], globals: true, pool: ${JSON.stringify(pool)}, ` +
        `globalSetup: [${JSON.stringify(join(REPO, 'scripts/test-tmp.ts'))}] } };\n`,
    );
    writeFileSync(
      join(root, 'a.test.mjs'),
      [
        "import { linkSync, mkdirSync, mkdtempSync, renameSync, statfsSync, writeFileSync } from 'node:fs';",
        "import { tmpdir } from 'node:os';",
        "import { join } from 'node:path';",
        "test('writes temporary files, then fails', () => {",
        "  const d = mkdtempSync(join(tmpdir(), 'autofoker-'));",
        "  writeFileSync(join(d, 'f'), 'x');",
        "  if (process.env.LEAK_TO) mkdirSync(join(process.env.LEAK_TO, 'foker-leak-' + process.pid));",
        '  if (process.env.PROBE_OUTSIDE) {',
        "    const code = (f) => { try { f(); return 'done'; } catch (e) { return e.code; } };",
        "    const src = join(process.env.PROBE_OUTSIDE, 'user-data');",
        '    const tmpfs = Number(statfsSync(tmpdir()).type) === 0x01021994;',
        "    const rename = code(() => renameSync(src, join(tmpdir(), 'moved')));",
        "    const link = code(() => linkSync(src, join(tmpdir(), 'linked')));",
        "    writeFileSync(join(process.env.PROBE_OUTSIDE, 'report.json'), JSON.stringify({ tmpfs, rename, link }));",
        '  }',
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

  it.each(['forks', 'threads'] as const)('pool %s: a failing run leaves nothing behind in a namespace', (pool) => {
    const { out, left } = runVitest(pool);
    expect(out.status).not.toBe(0); // the fixture test fails on purpose
    expect(`${out.stdout}${out.stderr}`).toContain('writes temporary files, then fails');
    if (namespaces) expect(left).toEqual([]);
    else {
      // Kept and listed where containment cannot be shown; nothing else is left.
      expect(left).toHaveLength(1);
      expect(left[0]).toMatch(new RegExp(`^${RUN_PREFIX}`));
      expect(`${out.stdout}${out.stderr}`).toContain('run directory is kept');
    }
  });

  it.skipIf(!namespaces)('the tests run on a private tmpfs that no rename or link from outside can enter', () => {
    const outside = parentDir();
    writeFileSync(join(outside, 'user-data'), 'keep');
    const { out, left } = runVitest('forks', { PASS: '1', PROBE_OUTSIDE: outside });
    expect(out.status).toBe(0);
    const report = JSON.parse(readFileSync(join(outside, 'report.json'), 'utf8'));
    expect(report).toEqual({ tmpfs: true, rename: 'EXDEV', link: 'EXDEV' });
    expect(readFileSync(join(outside, 'user-data'), 'utf8')).toBe('keep');
    expect(left).toEqual([]);
  });

  it('passing tests with a write outside the run directory: strict mode alone fails the run, warn mode passes', () => {
    const warn = runVitest('forks', { FOKER_TEST_LEAKS: 'warn', LEAK_TO: 'PARENT', PASS: '1' });
    expect(warn.out.status).toBe(0);
    expect(`${warn.out.stdout}${warn.out.stderr}`).toMatch(/written outside the run directory[\s\S]*foker-leak-/);
    const { out, left } = runVitest('forks', { FOKER_TEST_LEAKS: 'fail', LEAK_TO: 'PARENT', PASS: '1' });
    expect(out.status).not.toBe(0);
    expect(`${out.stdout}${out.stderr}`).toMatch(/written outside the run directory[\s\S]*foker-leak-/);
    // The leak itself is left for the person to see; the run directory goes with the namespace.
    expect(left.filter((n) => n.startsWith(RUN_PREFIX))).toHaveLength(namespaces ? 0 : 1);
    expect(left.some((n) => n.startsWith('foker-leak-'))).toBe(true);
  });
});
