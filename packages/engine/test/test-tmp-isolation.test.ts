/**
 * Test temporary files stay inside the per-run directory (scripts/test-tmp.ts, scripts/test-namespace.ts): on Linux a
 * private tmpfs in a user namespace that the kernel frees, elsewhere a kept and reported directory. Nothing is ever
 * deleted recursively. Writes outside it are reported. Regression for test suites that left thousands of
 * directories in /tmp.
 */
import { spawn, spawnSync } from 'node:child_process';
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
import { canHideSystemTmp, NS_DIR_NAME, namespaceAvailable } from '../../../scripts/test-namespace.js';
import {
  createTestTmp,
  describeEntry,
  isOwnTmpfs,
  OWNER_FILE,
  pidNamespace,
  processStart,
  RUN_PREFIX,
} from '../../../scripts/test-tmp.js';

/** The PID namespace an owner record of this process carries (Linux). */
const pidns = pidNamespace() ? { pidns: pidNamespace() } : {};

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
/** This run itself is contained: its temporary directory is the private namespace tmpfs. */
const contained = isOwnTmpfs(tmpdir());
/** Fixture runs can start their own namespace here (probed with FOKER_TEST_NAMESPACE ignored). */
const namespaces = (() => {
  const saved = process.env['FOKER_TEST_NAMESPACE'];
  delete process.env['FOKER_TEST_NAMESPACE'];
  try {
    return namespaceAvailable();
  } finally {
    if (saved !== undefined) process.env['FOKER_TEST_NAMESPACE'] = saved;
  }
})();
/** Directory links: a junction on Windows needs no privilege; the type is ignored elsewhere. */
const link = (target: string, path: string) => symlinkSync(target, path, 'junction');

const made: string[] = [];
afterEach(() => {
  // Recursive removal only inside the namespace tmpfs, where nothing from outside can be moved in. Elsewhere the
  // fixtures stay in the kept run directory, which is reported with the command to remove it.
  const dirs = made.splice(0);
  if (contained) for (const d of dirs) rmSync(d, { recursive: true, force: true });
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
      // The launcher probed the same chain at start-up: available means this run is contained.
      expect(contained).toBe(namespaces);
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

  it.skipIf(process.platform !== 'linux')('a reused owner pid is told apart by its start time', () => {
    const parent = parentDir();
    const owner = (name: string, start: string | undefined) => {
      const dir = join(parent, `${RUN_PREFIX}${name}`);
      mkdirSync(dir);
      const started = new Date().toISOString();
      writeFileSync(
        join(dir, OWNER_FILE),
        JSON.stringify({ pid: process.ppid, started, ...(start ? { start } : {}), ...pidns }),
      );
      return dir;
    };
    const live = owner('live01', processStart(process.ppid));
    const reused = owner('reuse2', '1');
    // The same dead pid recorded in another PID namespace: unknown here, never with a removal command.
    const foreign = join(parent, `${RUN_PREFIX}othr01`);
    mkdirSync(foreign);
    writeFileSync(
      join(foreign, OWNER_FILE),
      JSON.stringify({ pid: 999_999_999, started: new Date().toISOString(), pidns: 'pid:[1]' }),
    );
    const run = quiet(parent);
    expect(run.stale).toEqual([reused]);
    expect(run.stale).not.toContain(live);
    expect(run.uncertain).toEqual([foreign]);
    run.teardown();
  });

  it('the permanent namespace mount point is never listed as a leftover nor touched', () => {
    const parent = parentDir();
    mkdirSync(join(parent, NS_DIR_NAME), { mode: 0o700 });
    const run = quiet(parent, { isAlive: () => false });
    expect(run.stale).toEqual([]);
    run.teardown();
    expect(existsSync(join(parent, NS_DIR_NAME))).toBe(true);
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

  it('says what a leaked entry is, without its contents', () => {
    const parent = parentDir();
    const run = quiet(parent, { strict: true });
    const leak = join(parent, 'Vqbp5bplXyAXeb-DLzl3W');
    mkdirSync(leak, { mode: 0o700 });
    writeFileSync(join(leak, 'SingletonLock'), 'private content');
    let message = '';
    try {
      run.teardown();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(leak);
    expect(message).toMatch(
      /directory, \d+ bytes, mode \d+, uid -?\d+, created \d{4}-.*, modified .*contains SingletonLock\)/,
    );
    expect(message).not.toContain('private content');
    expect(describeEntry(join(parent, 'missing'))).toMatch(/\(gone\)$/);
  });

  it('in a directory only this run can write to, every new entry is a leak whatever its name', () => {
    const parent = parentDir();
    writeFileSync(join(parent, 'before.txt'), '');
    const run = quiet(parent, { exclusive: [parent] });
    writeFileSync(join(parent, 'plain.txt'), '');
    mkdirSync(join(parent, 'claude-like'));
    expect(run.teardown().map((p) => basename(p))).toEqual(['claude-like', 'plain.txt']);
  });

  it("the runner's own directory is known by its path; another one with the same shape is a leak (#63)", () => {
    const parent = parentDir();
    const own = join(parent, 'Vqbp5bplXyAXeb-DLzl3W');
    const run = quiet(parent, { runner: [own.replaceAll('\\', '/')] });
    mkdirSync(join(own, 'ssr'), { recursive: true });
    mkdirSync(join(parent, 'Wqbp5bplXyAXeb-DLzl3W'));
    expect(run.teardown()).toEqual([join(parent, 'Wqbp5bplXyAXeb-DLzl3W')]);
  });

  it('the real /tmp is hidden only when nothing the run needs is in it', () => {
    expect(canHideSystemTmp('/tmp', ['/home/x/repo', '/usr/bin/node'])).toBe(true);
    expect(canHideSystemTmp('/var/tmp', ['/home/x/repo'])).toBe(true);
    expect(canHideSystemTmp('/tmp/mine', ['/home/x/repo'])).toBe(false);
    expect(canHideSystemTmp('/tmp', ['/tmp/repo'])).toBe(false);
    expect(canHideSystemTmp('/tmp', ['/tmp'])).toBe(false);
    expect(canHideSystemTmp('/tmp', ['/tmpfoo/repo'])).toBe(true);
  });

  it('a run killed abruptly is reported by the next run (dead owner, no owner file once idle), never deleted', () => {
    const parent = parentDir();
    const dead = join(parent, `${RUN_PREFIX}dead01`);
    mkdirSync(dead);
    writeFileSync(
      join(dead, OWNER_FILE),
      JSON.stringify({ pid: 999_999_999, started: new Date().toISOString(), ...pidns }),
    );
    const fresh = join(parent, `${RUN_PREFIX}fresh1`);
    mkdirSync(fresh); // no owner file yet: a run that is starting
    const idle = join(parent, `${RUN_PREFIX}idle01`);
    mkdirSync(idle); // no owner file and idle: owner unknown, listed for review only
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(idle, old, old);
    const reused = join(parent, `${RUN_PREFIX}reuse1`);
    mkdirSync(reused); // live pid without a start time, over a day old: a long run or a reused pid
    writeFileSync(
      join(reused, OWNER_FILE),
      JSON.stringify({ pid: 4242, started: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), ...pidns }),
    );
    const outside = parentDir();
    link(outside, join(parent, `${RUN_PREFIX}link01`)); // never followed
    const partial = join(parent, `${RUN_PREFIX}part01`);
    mkdirSync(partial); // unreadable owner record: owner unknown, never taken as gone
    writeFileSync(join(partial, OWNER_FILE), '{"pid": 12');

    const messages: string[] = [];
    const run = quiet(parent, { log: (m) => messages.push(m), isAlive: (pid) => pid === 4242 });
    expect(run.stale).toEqual([dead]);
    expect(run.uncertain).toEqual([idle, partial, reused]);
    expect(messages.join('\n')).toMatch(/Nothing was deleted/);
    expect(messages.join('\n')).toMatch(/check before removing:[\s\S]*part01[\s\S]*reuse1/);
    run.teardown();
    for (const d of [dead, fresh, idle, reused, partial]) expect(existsSync(d)).toBe(true);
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
  function fixture(pool: 'forks' | 'threads', extraEnv: NodeJS.ProcessEnv = {}) {
    const root = parentDir();
    const parent = parentDir();
    // Same entry points as the repository config: the namespace launcher, then the run directory setup.
    writeFileSync(
      join(root, 'vitest.config.mjs'),
      `import { enterTestNamespace } from ${JSON.stringify(join(REPO, 'scripts/test-namespace.ts'))};\n` +
        'await enterTestNamespace();\n' +
        `export default { test: { include: ['*.test.mjs'], globals: true, pool: ${JSON.stringify(pool)}, ` +
        `globalSetup: [${JSON.stringify(join(REPO, 'scripts/test-tmp.ts'))}] } };\n`,
    );
    writeFileSync(
      join(root, 'a.test.mjs'),
      [
        "import { linkSync, mkdirSync, mkdtempSync, renameSync, statfsSync, writeFileSync } from 'node:fs';",
        "import { spawn } from 'node:child_process';",
        "import { tmpdir } from 'node:os';",
        "import { join } from 'node:path';",
        "test('writes temporary files, then fails', async () => {",
        "  if (process.env.BACKGROUND) spawn('sleep', [process.env.BACKGROUND], { detached: true, stdio: 'ignore' }).unref();",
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
        "  if (process.env.HANG) { writeFileSync(process.env.HANG, 'ready'); await new Promise(() => {}); }",
        '  if (!process.env.PASS) expect(1).toBe(2);',
        '}, 600_000);',
        '',
      ].join('\n'),
    );
    const args = [join(REPO, 'node_modules/vitest/vitest.mjs'), 'run', '--root', root, '--config', 'vitest.config.mjs'];
    const env = {
      ...process.env,
      TMPDIR: parent,
      TMP: parent,
      TEMP: parent,
      CI: '',
      FOKER_TEST_NAMESPACE: '',
      ...extraEnv,
      ...(extraEnv['LEAK_TO'] === 'PARENT' ? { LEAK_TO: parent } : {}),
    };
    return { root, parent, args, env };
  }
  /** What a run left in its parent, besides the permanent (empty) namespace mount point. */
  const leftIn = (parent: string) => readdirSync(parent).filter((n) => n !== 'node-compile-cache' && n !== NS_DIR_NAME);

  function runVitest(pool: 'forks' | 'threads', extraEnv: NodeJS.ProcessEnv = {}) {
    const { root, parent, args, env } = fixture(pool, extraEnv);
    const out = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env, timeout: 120_000 });
    return { out, parent, left: leftIn(parent) };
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

  // Outside /tmp and never removed: fixed files of this checkout, rewritten by each run.
  const cache = join(REPO, 'node_modules/.cache/foker-leak-attribution');
  it.skipIf(!namespaces || process.env['FOKER_TEST_PRIVATE_TMP'] !== '1')(
    'a file another program makes in /tmp meanwhile is not blamed on the run; one of the run is (#63)',
    async () => {
      mkdirSync(cache, { recursive: true });
      writeFileSync(
        join(cache, 'vitest.config.mjs'),
        `import { enterTestNamespace } from ${JSON.stringify(join(REPO, 'scripts/test-namespace.ts'))};\n` +
          'await enterTestNamespace();\n' +
          "export default { test: { include: ['*.test.mjs'], globals: true, " +
          `globalSetup: [${JSON.stringify(join(REPO, 'scripts/test-tmp.ts'))}] } };\n`,
      );
      writeFileSync(
        join(cache, 'a.test.mjs'),
        "import { existsSync, mkdirSync, writeFileSync } from 'node:fs';\n" +
          "test('waits for the other program', async () => {\n" +
          "  writeFileSync(process.env.READY, 'ready');\n" +
          '  await new Promise((r) => setTimeout(r, 1500));\n' +
          '  expect(existsSync(process.env.FOREIGN)).toBe(false);\n' +
          '  if (process.env.LEAK) mkdirSync(process.env.LEAK);\n' +
          '}, 60_000);\n',
      );
      const go = async (name: string, leak: string) => {
        const ready = join(cache, `ready-${name}`);
        writeFileSync(ready, '');
        const foreign = `/tmp/.org.chromium.Chromium.${name}`;
        made.push(foreign);
        const args = [join(REPO, 'node_modules/vitest/vitest.mjs'), 'run', '--root', cache];
        const child = spawn(process.execPath, [...args, '--config', 'vitest.config.mjs'], {
          cwd: cache,
          env: {
            ...process.env,
            ...{ TMPDIR: '/tmp', TMP: '/tmp', TEMP: '/tmp', FOKER_TEST_LEAKS: 'fail', FOKER_TEST_NAMESPACE: '' },
            ...{ READY: ready, FOREIGN: foreign, LEAK: leak },
          },
        });
        let output = '';
        for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (output += d));
        const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
        await until(() => readFileSync(ready, 'utf8') === 'ready');
        mkdirSync(foreign);
        return { code: await exited, output };
      };
      const clean = await go('Ab12Cd', '');
      expect(clean.output).not.toMatch(/outside the run directory/);
      expect(clean.code).toBe(0);
      const leaky = await go('Ef34Gh', '/tmp/any name');
      expect(leaky.code).not.toBe(0);
      expect(leaky.output).toMatch(/1 temporary entry written outside[\s\S]*\/tmp\/any name \(directory/);
    },
    120_000,
  );

  /** Processes whose command line carries `marker` (a unique sleep duration): host view, from /proc. */
  const running = (marker: string) =>
    readdirSync('/proc')
      .filter((n) => /^\d+$/.test(n))
      .filter((n) => {
        try {
          return readFileSync(`/proc/${n}/cmdline`, 'utf8').split('\0').includes(marker);
        } catch {
          return false;
        }
      });
  const marker = () => `${30_000 + Math.floor(Math.random() * 9_000)}.${process.pid}`;
  async function until(check: () => boolean, ms = 30_000) {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100)))
      if (check()) return;
    throw new Error('timed out');
  }

  it.skipIf(!namespaces)('a process a test leaves running in the background ends with the run', () => {
    const sleep = marker();
    const { out, left } = runVitest('forks', { PASS: '1', BACKGROUND: sleep });
    expect(out.status).toBe(0);
    expect(running(sleep)).toEqual([]);
    expect(left).toEqual([]);
  });

  it.skipIf(!namespaces)('a signal for the launcher ends the whole run, background processes included', async () => {
    const outside = parentDir();
    const ready = join(outside, 'ready');
    const sleep = marker();
    const { root, parent, args, env } = fixture('forks', { PASS: '1', BACKGROUND: sleep, HANG: ready });
    const launcher = spawn(process.execPath, args, { cwd: root, env, stdio: 'ignore' });
    const exited = new Promise<number | null>((resolve) => launcher.on('exit', (code) => resolve(code)));
    await until(() => existsSync(ready) && running(sleep).length > 0);
    launcher.kill('SIGTERM');
    expect(await exited).not.toBe(0);
    await until(() => running(sleep).length === 0);
    // No run directory is left (the launcher's own bundler files are outside this contract).
    expect(leftIn(parent).filter((n) => n.startsWith(RUN_PREFIX))).toEqual([]);
  });

  it.skipIf(!namespaces)('tmpfs options the kernel refuses: no namespace, the run goes on, its directory kept', () => {
    const { out, left } = runVitest('forks', { PASS: '1', FOKER_TEST_TMPFS_OPTIONS: 'nr_inodes=invalid' });
    expect(out.status).toBe(0);
    expect(`${out.stdout}${out.stderr}`).toMatch(/run directory is kept/);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(new RegExp(`^${RUN_PREFIX}`));
  });

  it.skipIf(!namespaces)('a namespaced command that never starts after a good probe runs here instead', () => {
    const dir = parentDir();
    const script = join(dir, 'entry.mts');
    writeFileSync(
      script,
      `import { enterTestNamespace } from ${JSON.stringify(join(REPO, 'scripts/test-namespace.ts'))};\n` +
        // Inside the namespace: exit before reporting, as a refused mount or a failed inner unshare would.
        'if (process.env.FOKER_TEST_NS_DIR && process.ppid === 1) process.exit(3);\n' +
        'await enterTestNamespace();\n' +
        "process.stdout.write('ran here');\n",
    );
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: dir };
    delete env['FOKER_TEST_NS_DIR'];
    delete env['FOKER_TEST_NAMESPACE'];
    const out = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script], {
      encoding: 'utf8',
      env,
      timeout: 60_000,
    });
    expect(out.status).toBe(0);
    expect(out.stdout).toBe('ran here');
    expect(out.stderr).toMatch(/could not be set up; running without it/);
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
