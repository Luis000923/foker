/**
 * Private temporary directory per test run (vitest globalSetup).
 *
 * Every `os.tmpdir()` call in the test processes, and in the child processes they spawn with the inherited
 * environment, lands in the run directory. The parent directory comes from TMPDIR/TMP/TEMP or the system default.
 *
 * Two modes, and no recursive deletion in either:
 *
 *  - Contained (Linux with unprivileged user namespaces): `scripts/test-namespace.ts` re-runs vitest inside a user
 *    and mount namespace with a private tmpfs mounted on the run directory. rename(2) and link(2) cannot cross
 *    file systems (EXDEV), so no file of anyone else can be moved or linked into it, and none of its files can be
 *    moved out. When the last process of the namespace exits, the kernel frees the tmpfs and every inode in it.
 *    The launcher then removes the empty mount point with rmdir, which never removes a file.
 *  - Kept (macOS, Windows, Linux without user namespaces, FOKER_TEST_NAMESPACE=off): containment cannot be
 *    shown, so the run directory is kept and reported with the command to remove it, and the next run lists it
 *    again. Never a failure, not even in strict mode. CI runners are ephemeral.
 *
 * Leak detection is a heuristic with a narrow contract: Foker fixture names (see FIXTURE_PREFIX) that appear during
 * the run, owned by this user, directly in the parent directory or in the system default temporary directory,
 * outside the run directory. They are reported at the end of the run; in CI or with FOKER_TEST_LEAKS=fail they fail
 * the run. Another process of the same user that creates such names at the same time is indistinguishable; that is
 * why local runs only warn.
 *
 * A kept run directory left by a run that was killed is listed by the next run (owner process gone, owner file
 * missing or older than a day) with the command to remove it. Nothing is ever deleted for the person.
 */
import { lstatSync, mkdtempSync, readdirSync, readFileSync, type Stats, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { launchedNamespaceDir, RUN_PREFIX } from './test-namespace.js';

export { RUN_PREFIX };
export const OWNER_FILE = '.foker-vitest-owner.json';
/** Mount point name of a namespace run: `foker-vitest-ns<launcher pid>-XXXXXX`. */
export const NS_NAME = /^foker-vitest-ns(\d+)-/;
const ENV_KEYS = ['TMPDIR', 'TMP', 'TEMP'] as const;
/**
 * What counts as a leaked fixture: known Foker prefixes, or the shape `mkdtemp` gives (a prefix ending in `-`,
 * `_`, `.` or a space, plus 6 random characters), which covers fixture prefixes added later.
 */
const FIXTURE_PREFIX = /^(?:autofoker|foker|budget|devcmd|fsde|mcp|rcv|integrations|install|policy|schemas)[- ]/i;
const MKDTEMP_SHAPE = /[-_. ][A-Za-z0-9]{6}$/;
const isFixtureName = (name: string) => FIXTURE_PREFIX.test(name) || MKDTEMP_SHAPE.test(name);
/**
 * Never fixtures: the Node compile cache, and the public per-user scratch directories that coding agents such as
 * Claude Code keep in /tmp while they run the tests (`claude-<uid>`).
 */
const NOT_FIXTURE = /^(node-compile-cache|claude-)/;
/** No test run lasts this long: an older owner file means a dead run even if its pid was reused. */
const MAX_RUN_MS = 24 * 60 * 60 * 1000;

export interface TestTmpOptions {
  /** Parent directory; defaults to `os.tmpdir()` (TMPDIR/TMP/TEMP or the system default). */
  parent?: string;
  /** Extra directories watched for leaks (default: the system temporary directory if it differs). */
  watch?: string[];
  /** Environment to redirect; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /**
   * Mount point of the namespace tmpfs prepared by `scripts/test-namespace.ts` for this process; used only when it
   * really is a tmpfs mount of its own. `null` forces the kept mode.
   */
  namespaceDir?: string | null;
  /** Throw on leaks instead of warning. */
  strict?: boolean;
  log?: (message: string) => void;
  /** Liveness probe for the owner of a run directory. */
  isAlive?: (pid: number) => boolean;
  now?: () => number;
}

export interface TestTmp {
  dir: string;
  /** True when the run directory is a namespace tmpfs that the kernel frees; false when it is kept. */
  contained: boolean;
  /** Run directories left by earlier runs: reported, never removed. */
  stale: string[];
  /** Restores the environment and returns the leaked entries. Nothing is deleted. */
  teardown: () => string[];
}

/** Run directories of this process that are still active (several runs may share a parent). */
const active = new Set<string>();

/** tmpfs magic number (statfs f_type). */
const TMPFS_MAGIC = 0x01021994;

/** Whether `dir` is a tmpfs mounted on its own (a different device from its parent), owned by this user. */
export function isOwnTmpfs(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return (
      st.isDirectory() &&
      mine(st) &&
      st.dev !== lstatSync(dirname(dir)).dev &&
      Number(statfsSync(dir).type) === TMPFS_MAGIC
    );
  } catch {
    return false;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function lstat(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function mine(st: Stats): boolean {
  return !process.getuid || st.uid === process.getuid();
}

function removeCommand(dirs: string[]): string {
  return process.platform === 'win32'
    ? `Remove-Item -Recurse -Force -LiteralPath ${dirs.map((d) => `'${d.replaceAll("'", "''")}'`).join(', ')}`
    : `rm -rf -- ${dirs.map((d) => `'${d.replaceAll("'", "'\\''")}'`).join(' ')}`;
}

function staleRuns(parent: string, isAlive: (pid: number) => boolean, now: number): string[] {
  const out: string[] = [];
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(RUN_PREFIX)) continue;
    const dir = join(parent, name);
    const st = lstat(dir);
    // Only real directories of this user; a symbolic link is never followed.
    if (!st?.isDirectory() || !mine(st)) continue;
    let dead = false;
    const ownerPath = join(dir, OWNER_FILE);
    const launcher = NS_NAME.exec(name);
    if (launcher) {
      // A namespace mount point: its launcher's pid is in the name (nothing is written into it from outside).
      dead = !isAlive(Number(launcher[1]));
    } else if (!lstat(ownerPath)?.isFile()) {
      // Killed before the owner file was written, or after it was removed: report it once it is clearly idle.
      dead = now - st.mtimeMs > 60_000;
    } else {
      // With an owner file, only the owner decides: a live owner that started less than a day ago is active.
      // This process owns no live run in this parent yet (its own is created after this scan): a directory
      // with its pid was kept by an earlier run of this same process.
      try {
        const owner = JSON.parse(readFileSync(ownerPath, 'utf8')) as { pid?: unknown; started?: unknown };
        const started = typeof owner.started === 'string' ? Date.parse(owner.started) : Number.NaN;
        dead ||=
          typeof owner.pid !== 'number' ||
          (owner.pid === process.pid && !active.has(dir)) ||
          !isAlive(owner.pid) ||
          Number.isNaN(started) ||
          now - started > MAX_RUN_MS;
      } catch {
        dead = true;
      }
    }
    if (dead) out.push(dir);
  }
  return out.sort();
}

/** Fixture entries of this user directly in `dir`, by path, with their identity. */
function fixtureEntries(dir: string): Map<string, { id: string; ctime: number }> {
  const out = new Map<string, { id: string; ctime: number }>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!isFixtureName(name) || NOT_FIXTURE.test(name) || name.startsWith(RUN_PREFIX)) continue;
    const st = lstat(join(dir, name));
    if (st && mine(st)) out.set(join(dir, name), { id: `${st.dev}:${st.ino}`, ctime: st.ctimeMs });
  }
  return out;
}

export function createTestTmp(options: TestTmpOptions = {}): TestTmp {
  const parent = options.parent ?? tmpdir();
  const env = options.env ?? process.env;
  const log = options.log ?? ((m: string) => process.stderr.write(`${m}\n`));
  const now = options.now ?? Date.now;
  const system = process.platform === 'win32' ? undefined : '/tmp';
  const watch = [parent, ...(options.watch ?? (system && system !== parent ? [system] : []))];
  const ns = options.namespaceDir === undefined ? launchedNamespaceDir() : options.namespaceDir;
  const contained = Boolean(ns && isOwnTmpfs(ns));
  if (ns && !contained)
    log(`foker tests: ${ns} is not a private tmpfs mount; it is not used and nothing in it is touched`);

  const stale = staleRuns(parent, options.isAlive ?? alive, now());
  if (stale.length > 0)
    log(
      `foker tests: ${stale.length} run director${stale.length === 1 ? 'y' : 'ies'} left by an earlier run ` +
        `(kept where containment cannot be shown, or interrupted). Nothing was deleted. ` +
        `Remove ${stale.length === 1 ? 'it' : 'them'} with: ${removeCommand(stale)}`,
    );

  const started = Date.now() - 1000; // file times are real time; allow coarse timestamps
  const before = watch.map((d) => fixtureEntries(d));
  const dir = contained ? (ns as string) : mkdtempSync(join(parent, RUN_PREFIX));
  active.add(dir);
  if (!contained) {
    const owner = `${JSON.stringify({ pid: process.pid, started: new Date(now()).toISOString() })}\n`;
    writeFileSync(join(dir, OWNER_FILE), owner, { flag: 'wx' });
  }
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  for (const k of ENV_KEYS) env[k] = dir;

  let done = false;
  const teardown = () => {
    if (done) return [];
    done = true;
    for (const k of ENV_KEYS) {
      const value = saved[k];
      if (value === undefined) delete env[k];
      else env[k] = value;
    }
    // This run is over: a kept directory is listed by the next run, also in this process.
    active.delete(dir);
    if (!contained)
      log(
        `foker tests: the run directory is kept: removing it safely needs a private tmpfs in a user namespace ` +
          `(Linux; here: ${process.platform}${process.platform === 'linux' ? ', not available or turned off' : ''}). ` +
          `Remove it with: ${removeCommand([dir])}`,
      );
    const leaks: string[] = [];
    watch.forEach((d, i) => {
      for (const [path, e] of fixtureEntries(d))
        if (e.ctime >= started && before[i]?.get(path)?.id !== e.id) leaks.push(path);
    });
    leaks.sort();
    if (leaks.length > 0) {
      const problem =
        `foker tests: ${leaks.length} temporary entr${leaks.length === 1 ? 'y' : 'ies'} written outside the run ` +
        `directory (hard-coded path or a child process without the inherited TMPDIR):\n  ${leaks.slice(0, 20).join('\n  ')}`;
      if (options.strict) throw new Error(problem);
      log(problem);
    }
    return leaks;
  };
  return { dir, contained, stale, teardown };
}

/** vitest globalSetup entry point. */
export default function setup(): () => void {
  const mode = process.env['FOKER_TEST_LEAKS'];
  const strict = mode === 'fail' || (Boolean(process.env['CI']) && mode !== 'warn');
  const run = createTestTmp({ strict });
  return () => {
    run.teardown();
  };
}
