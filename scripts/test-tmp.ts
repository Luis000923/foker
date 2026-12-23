/**
 * Private temporary directory per test run (vitest globalSetup).
 *
 * Every `os.tmpdir()` call in the test processes, and in the child processes they spawn with the inherited
 * environment, lands in the run directory. The parent directory comes from TMPDIR/TMP/TEMP or the system default.
 *
 * Two modes, and no recursive deletion in either:
 *
 *  - Contained (Linux with unprivileged user namespaces): `scripts/test-namespace.ts` re-runs vitest inside a user,
 *    mount and PID namespace with a private tmpfs mounted on `<TMPDIR>/foker-vitest-ns`. rename(2) and link(2)
 *    cannot cross file systems (EXDEV), so no file of anyone else can be moved or linked into it, and none of its
 *    files can be moved out. When vitest exits, the kernel ends every process of the namespace and frees the tmpfs
 *    and every inode in it. The mount point is permanent and stays empty on the host: nothing is removed.
 *  - Kept (macOS, Windows, Linux without user namespaces, FOKER_TEST_NAMESPACE=off): containment cannot be
 *    shown, so the run directory is kept and reported with the command to remove it, and the next run lists it
 *    again. Never a failure, not even in strict mode. CI runners are ephemeral.
 *
 * Leak detection looks at entries that appear during the run, owned by this user, directly in the parent directory
 * or in the system default temporary directory, outside the run directory. They are reported at the end of the run
 * with what is known about them; in CI or with FOKER_TEST_LEAKS=fail they fail the run.
 *
 *  - Private /tmp (see `scripts/test-namespace.ts`): only this run can write there, so every entry counts,
 *    whatever its name.
 *  - Shared directory: a heuristic by name (see FIXTURE_PREFIX). Another process of the same user that creates such
 *    names at the same time is indistinguishable; that is why local runs only warn.
 *
 * A kept run directory left by a run that was killed is listed by the next run (owner process gone, owner file
 * missing or older than a day) with the command to remove it. Nothing is ever deleted for the person.
 */
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  type Stats,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { launchedNamespaceDir, launchedWithPrivateTmp, NS_DIR_NAME, RUN_PREFIX, SYSTEM_TMP } from './test-namespace.js';

export { RUN_PREFIX };
export const OWNER_FILE = '.foker-vitest-owner.json';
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
/** Without a recorded start time, an owner pid alive for longer than this may have been reused: listed only. */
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
  /** Watched directories that only this run can write to: every new entry in them is a leak. */
  exclusive?: string[];
  /** Exact paths that the test runner itself created and removes when it closes. */
  runner?: string[];
  /** Throw on leaks instead of warning. */
  strict?: boolean;
  log?: (message: string) => void;
  /** Liveness probe for the owner of a run directory: pid and, where recorded, its start time. */
  isAlive?: (pid: number, start: string | undefined) => boolean;
  now?: () => number;
}

export interface TestTmp {
  dir: string;
  /** True when the run directory is a namespace tmpfs that the kernel frees; false when it is kept. */
  contained: boolean;
  /** Run directories left by earlier runs whose owner is gone: reported with a command, never removed. */
  stale: string[];
  /** Run directories whose owner may still run (pid alive, no start time, over a day old): reported only. */
  uncertain: string[];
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

/**
 * Start time of a process (Linux: /proc/<pid>/stat field 22, clock ticks since boot): with the pid it identifies the
 * process, also after the pid is reused. Undefined where it cannot be read.
 */
export function processStart(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Fields after the command name, which is in parentheses and may contain spaces.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

/** PID namespace of this process (Linux: /proc/self/ns/pid): pids mean something only inside it. */
export function pidNamespace(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return undefined;
  }
}

/** Whether the owner of a run directory still runs: same pid and, where known, the same start time. */
function ownerAlive(pid: number, start: string | undefined): boolean {
  if (!alive(pid)) return false;
  return start === undefined || processStart(pid) === undefined || processStart(pid) === start;
}

interface Leftovers {
  /** Owner recorded and gone (pid not running, or running with another start time): listed with a command. */
  dead: string[];
  /**
   * Owner unknown (no owner file once idle, an unreadable one, or a pid recorded in another PID namespace), or alive
   * without a start time to tell it apart from a reused pid for over a day: listed only, never with a command.
   */
  uncertain: string[];
}

function staleRuns(
  parent: string,
  isAlive: (pid: number, start: string | undefined) => boolean,
  now: number,
): Leftovers {
  const dead: string[] = [];
  const uncertain: string[] = [];
  for (const name of readdirSync(parent)) {
    // The namespace mount point is permanent and empty on the host: never a leftover.
    if (!name.startsWith(RUN_PREFIX) || name === NS_DIR_NAME) continue;
    const dir = join(parent, name);
    const st = lstat(dir);
    // Only real directories of this user; a symbolic link is never followed.
    if (!st?.isDirectory() || !mine(st)) continue;
    const ownerPath = join(dir, OWNER_FILE);
    if (!lstat(ownerPath)?.isFile()) {
      // The owner file is renamed in, complete, right after the directory is created and never removed. Without it
      // the owner is unknown (a run paused before writing it, or one killed): listed for review once idle.
      if (now - st.mtimeMs > 60_000) uncertain.push(dir);
      continue;
    }
    // This process owns no live run in this parent yet (its own is created after this scan): a directory with its
    // pid was kept by an earlier run of this same process.
    let owner: { pid?: unknown; started?: unknown; start?: unknown; pidns?: unknown };
    try {
      owner = JSON.parse(readFileSync(ownerPath, 'utf8'));
    } catch {
      // Unreadable or malformed: the owner is unknown, never taken as gone.
      uncertain.push(dir);
      continue;
    }
    const pid = owner.pid;
    const start = typeof owner.start === 'string' ? owner.start : undefined;
    // A pid recorded in another PID namespace (a run inside or outside a test namespace) cannot be checked here.
    const ns = pidNamespace();
    const sameNamespace = ns === undefined ? owner.pidns === undefined : owner.pidns === ns;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || !sameNamespace) {
      uncertain.push(dir);
      continue;
    }
    if ((pid === process.pid && !active.has(dir)) || !isAlive(pid, start)) {
      dead.push(dir);
      continue;
    }
    const started = typeof owner.started === 'string' ? Date.parse(owner.started) : Number.NaN;
    if (start === undefined && (Number.isNaN(started) || now - started > MAX_RUN_MS)) uncertain.push(dir);
  }
  return { dead: dead.sort(), uncertain: uncertain.sort() };
}

/**
 * What is known about a leaked entry, to find the program that made it: the name alone was not enough (#63). Names
 * only, never contents.
 */
export function describeEntry(path: string): string {
  const st = lstat(path);
  if (!st) return `${path} (gone)`;
  const type = st.isDirectory()
    ? 'directory'
    : st.isSymbolicLink()
      ? 'symlink'
      : st.isSocket()
        ? 'socket'
        : st.isFIFO()
          ? 'fifo'
          : 'file';
  let inside = '';
  if (st.isDirectory())
    try {
      const names = readdirSync(path).sort();
      inside = `, contains ${names.length ? names.slice(0, 5).join(', ') : 'nothing'}${names.length > 5 ? `… (${names.length})` : ''}`;
    } catch {
      inside = ', not readable';
    }
  const at = (ms: number) => new Date(ms).toISOString();
  return (
    `${path} (${type}, ${st.size} bytes, mode ${(st.mode & 0o7777).toString(8)}, uid ${st.uid}, ` +
    `created ${at(st.birthtimeMs)}, modified ${at(st.mtimeMs)}${inside})`
  );
}

/** Fixture entries of this user directly in `dir`, by path, with their identity; all entries with `every`. */
function fixtureEntries(dir: string, every = false): Map<string, { id: string; ctime: number }> {
  const out = new Map<string, { id: string; ctime: number }>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name.startsWith(RUN_PREFIX) || (!every && (!isFixtureName(name) || NOT_FIXTURE.test(name)))) continue;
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

  const { dead: stale, uncertain } = staleRuns(parent, options.isAlive ?? ownerAlive, now());
  if (stale.length > 0)
    log(
      `foker tests: ${stale.length} run director${stale.length === 1 ? 'y' : 'ies'} left by an earlier run ` +
        `(kept where containment cannot be shown, or interrupted). Nothing was deleted. ` +
        `Remove ${stale.length === 1 ? 'it' : 'them'} with: ${removeCommand(stale)}`,
    );
  if (uncertain.length > 0)
    log(
      `foker tests: ${uncertain.length} run director${uncertain.length === 1 ? 'y' : 'ies'} whose ` +
        `owner is unknown or may still run (a long run, or a reused id). Nothing was deleted; check before removing:\n  ` +
        uncertain.join('\n  '),
    );

  const started = Date.now() - 1000; // file times are real time; allow coarse timestamps
  const exclusive = new Set(options.exclusive ?? []);
  // Vitest joins paths with `/` on Windows too: without this its own directory was never recognised there (#63).
  const runner = new Set((options.runner ?? []).map((p) => resolve(p)));
  const before = watch.map((d) => fixtureEntries(d, exclusive.has(d)));
  const dir = contained ? (ns as string) : mkdtempSync(join(parent, RUN_PREFIX));
  active.add(dir);
  if (!contained) {
    const start = processStart(process.pid);
    const pidns = pidNamespace();
    const record = {
      pid: process.pid,
      started: new Date(now()).toISOString(),
      ...(start ? { start } : {}),
      ...(pidns ? { pidns } : {}),
    };
    const owner = `${JSON.stringify(record)}\n`;
    // Written aside and renamed in: a concurrent scan sees no owner file or a complete one, never a partial one.
    const partial = join(dir, `${OWNER_FILE}.partial`);
    writeFileSync(partial, owner, { flag: 'wx' });
    renameSync(partial, join(dir, OWNER_FILE));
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
      for (const [path, e] of fixtureEntries(d, exclusive.has(d)))
        if (e.ctime >= started && before[i]?.get(path)?.id !== e.id && !runner.has(path)) leaks.push(path);
    });
    leaks.sort();
    if (leaks.length > 0) {
      const problem =
        `foker tests: ${leaks.length} temporary entr${leaks.length === 1 ? 'y' : 'ies'} written outside the run ` +
        `directory (hard-coded path or a child process without the inherited TMPDIR):\n  ${leaks.slice(0, 20).map(describeEntry).join('\n  ')}`;
      if (options.strict) throw new Error(problem);
      log(problem);
    }
    return leaks;
  };
  return { dir, contained, stale, uncertain, teardown };
}

/** The part of the Vitest project given to a global setup that says where Vitest keeps its own files. */
interface RunnerProject {
  tmpDir?: unknown;
  vitest?: { _tmpDir?: unknown };
}

/**
 * vitest globalSetup entry point. Vitest makes `<tmp>/<21 random characters>` before this runs, so TMPDIR cannot
 * redirect it, and removes it after the teardown. About 1 in 40 of those names has the mkdtemp shape: that was the
 * intermittent report of #63. It is recognised by its exact path, not by its name.
 */
export default function setup(project?: RunnerProject): () => void {
  const runner = [project?.tmpDir, project?.vitest?._tmpDir].filter((p): p is string => typeof p === 'string');
  const mode = process.env['FOKER_TEST_LEAKS'];
  const strict = mode === 'fail' || (Boolean(process.env['CI']) && mode !== 'warn');
  const run = createTestTmp({ strict, runner, ...(launchedWithPrivateTmp() ? { exclusive: [SYSTEM_TMP] } : {}) });
  return () => {
    run.teardown();
  };
}
