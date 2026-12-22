/**
 * Private temporary directory per test run (vitest globalSetup).
 *
 * Every `os.tmpdir()` call in the test processes, and in the child processes they spawn with the inherited
 * environment, lands in `<TMPDIR>/foker-vitest-XXXXXX`, created here and removed when the run ends, also when
 * tests fail. The parent directory comes from TMPDIR/TMP/TEMP or the system default (`os.tmpdir()`).
 *
 * Leak detection is a heuristic with a narrow contract: Foker fixture names (see FIXTURE) that appear during the
 * run, owned by this user, directly in the parent directory or in the system default temporary directory, outside
 * the run directory. They are reported at the end of the run; in CI or with FOKER_TEST_LEAKS=fail they, and an
 * incomplete cleanup, fail the run. Another process of the same user that creates such names at the same time is
 * indistinguishable; that is why local runs only warn.
 *
 * A run killed abruptly (SIGKILL, power loss) cannot clean up: the next run lists those directories (owner process
 * gone, owner file missing or older than a day) with the command to remove them. Nothing outside the run's own
 * directory is ever deleted, and symbolic links are never followed.
 *
 * The run directory is removed only where the removal can be shown never to follow a link: on Linux with
 * /proc, through descriptors opened with O_NOFOLLOW at every level. Elsewhere (macOS, Windows, Linux without
 * procfs) a path-based recursive removal could be redirected by a link swapped in mid-removal, so the run
 * directory is kept and listed with the command to remove it. That is a documented limitation, not a failure.
 *
 * Threat model: the run directory is created by mkdtemp with mode 0700, so only processes of the same user can
 * change it while it is removed. Against them the guarantee is: no link is ever followed, at any depth. A
 * concurrent process of the same user that renames real directories into or out of the tree mid-removal is
 * not covered (as with `rm -rf`); such a process can already delete those files itself.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

export const RUN_PREFIX = 'foker-vitest-';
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
/** No test run lasts this long: an older owner file means a dead run even if its pid was reused. */
const MAX_RUN_MS = 24 * 60 * 60 * 1000;

export interface TestTmpOptions {
  /** Parent directory; defaults to `os.tmpdir()` (TMPDIR/TMP/TEMP or the system default). */
  parent?: string;
  /** Extra directories watched for leaks (default: the system temporary directory if it differs). */
  watch?: string[];
  /** Environment to redirect; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Throw on leaks or on an incomplete cleanup instead of warning. */
  strict?: boolean;
  log?: (message: string) => void;
  /** Liveness probe for the owner of a run directory. */
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  /** Test seam: called during removal, after the run directory is pinned and before anything is deleted. */
  onPinned?: (dir: string) => void;
  /** Test seam: called when the run directory is empty, just before it is removed. */
  onEmptied?: (dir: string) => void;
  /** Test seam: called before a nested directory is opened during the removal. */
  onDescend?: (path: string) => void;
  /**
   * Test seam: whether a removal that never follows a swapped link is possible here. Default: Linux with
   * /proc/self/fd (macOS, Windows and Linux without procfs keep the run directory).
   */
  safeRemoval?: boolean;
}

export interface TestTmp {
  dir: string;
  /** False where the removal cannot be shown to stay inside the run directory: it is then kept and listed. */
  removable: boolean;
  /** Run directories left by runs that were killed: reported, never removed. */
  stale: string[];
  /** Restores the environment, removes the run directory and returns the leaked entries. */
  teardown: () => string[];
}

/** Run directories of this process that are still active (several runs may share a parent). */
const active = new Set<string>();

/**
 * Whether directories can be listed through an O_NOFOLLOW descriptor (/proc/self/fd): a property of the system,
 * probed on the working directory.
 */
export function probe(): boolean {
  let fd: number | null = null;
  try {
    fd = openSync('.', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    readdirSync(`/proc/self/fd/${fd}`);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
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
    if (!lstat(ownerPath)?.isFile()) {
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
  let removable = options.safeRemoval ?? process.platform === 'linux';
  const system = process.platform === 'win32' ? undefined : '/tmp';
  const watch = [parent, ...(options.watch ?? (system && system !== parent ? [system] : []))];

  const stale = staleRuns(parent, options.isAlive ?? alive, now());
  if (stale.length > 0)
    log(
      `foker tests: ${stale.length} run director${stale.length === 1 ? 'y' : 'ies'} left by an earlier run ` +
        `(interrupted, or kept where a safe removal is not possible). ` +
        `Nothing was deleted. Remove ${stale.length === 1 ? 'it' : 'them'} with: ${removeCommand(stale)}`,
    );

  const started = Date.now() - 1000; // file times are real time; allow coarse timestamps
  const before = watch.map((d) => fixtureEntries(d));
  const dir = mkdtempSync(join(parent, RUN_PREFIX));
  active.add(dir);
  // The capability is probed, not assumed: a descriptor-relative listing must work (procfs mounted and usable).
  if (removable && options.safeRemoval === undefined) removable = probe();
  const identity = lstatSync(dir);
  // The directory the run directory was created in (resolved: TMPDIR may itself be a link, e.g. on macOS).
  const parentIdentity = statSync(parent);
  const owner = `${JSON.stringify({ pid: process.pid, started: new Date(now()).toISOString() })}\n`;
  writeFileSync(join(dir, OWNER_FILE), owner, { flag: 'wx' });
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  for (const k of ENV_KEYS) env[k] = dir;

  /** The run directory is still the one created here: a real directory with the same identity. */
  const ours = () => {
    const st = lstat(dir);
    return st?.isDirectory() && st.dev === identity.dev && st.ino === identity.ino;
  };

  const NOFOLLOW_DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  /** Entries older than the run directory found while emptying it: kept, never removed. */
  const doubtful: string[] = [];
  // Without birth times (statx btime) entries moved in from outside cannot be told apart: keep the directory.
  if (removable && !(identity.birthtimeMs > 0)) removable = false;

  /**
   * An O_NOFOLLOW descriptor of the run directory, verified to be the one created here. Paths under
   * `/proc/self/fd/N` resolve against that inode, never through a link put in its place.
   */
  const pinned = (): number => {
    const fd = openSync(dir, NOFOLLOW_DIR);
    const st = fstatSync(fd);
    if (st.dev !== identity.dev || st.ino !== identity.ino) {
      closeSync(fd);
      throw new Error('run directory replaced');
    }
    return fd;
  };

  /**
   * Empties the directory open as `fd`. Every operation names an entry directly under a pinned descriptor, and
   * each nested directory is opened with O_NOFOLLOW from its parent's descriptor before it is emptied: a
   * directory swapped for a link at any depth is never traversed (the link itself is unlinked, or the removal
   * stops). unlink and rmdir never follow the last component.
   */
  const empty = (fd: number, rel: string, keep?: string): void => {
    const base = `/proc/self/fd/${fd}`;
    for (const name of readdirSync(base)) {
      if (name === keep) continue;
      const path = `${base}/${name}`;
      options.onDescend?.(join(dir, rel, name));
      // Nothing born before the run directory is removed: an entry moved in from outside (a same-user rename,
      // which no descriptor can prevent) keeps its birth time, so pre-existing data is kept and reported.
      const born = (st: Stats) => st.birthtimeMs >= identity.birthtimeMs;
      // Opened, never checked first: O_NOFOLLOW|O_DIRECTORY refuses a link (ELOOP) and anything that is not a
      // directory (ENOTDIR); that entry is unlinked as it is (unlink never follows a link, nor removes a directory).
      let child: number;
      try {
        child = openSync(path, NOFOLLOW_DIR);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ELOOP' && code !== 'ENOTDIR') throw error;
        if (born(lstatSync(path))) unlinkSync(path);
        else doubtful.push(join(dir, rel, name));
        continue;
      }
      try {
        // Checked on the open descriptor: the directory that is emptied is the one whose birth time was read.
        if (!born(fstatSync(child))) {
          doubtful.push(join(dir, rel, name));
          continue;
        }
        empty(child, join(rel, name));
      } finally {
        closeSync(child);
      }
      rmdirSync(path);
    }
  };

  // Never throws. The owner file goes last: if a worker is still writing (Ctrl-C) and something cannot be
  // removed, the directory keeps its owner file and the next run reports it.
  let removed = false;
  const remove = (): boolean => {
    if (removed) return true;
    if (!lstat(dir)) {
      // Gone before teardown (renamed or deleted by someone else): its contents may survive under another name.
      log(`foker tests: ${dir} disappeared before cleanup; if it was moved, its contents were not removed`);
      return false;
    }
    if (!removable) return false;
    if (!ours()) {
      log(`foker tests: ${dir} is no longer the run directory created by this run; it was not touched`);
      return false;
    }
    let fd: number | null = null;
    let parentFd: number | null = null;
    try {
      fd = pinned();
      // The parent is pinned too, reached from the pinned run directory (its `..`, never a path), and must be the
      // one the run directory was created in: the final rmdir names the run directory under that descriptor, so
      // no ancestor swapped for a link is resolved.
      parentFd = openSync(`/proc/self/fd/${fd}/..`, constants.O_RDONLY | constants.O_DIRECTORY);
      const p = fstatSync(parentFd);
      if (p.dev !== parentIdentity.dev || p.ino !== parentIdentity.ino) throw new Error('parent replaced');
      options.onPinned?.(dir);
      empty(fd, '', OWNER_FILE);
      const base = `/proc/self/fd/${fd}`;
      if (readdirSync(base).some((name) => name !== OWNER_FILE)) throw new Error('still being written');
      rmSync(`${base}/${OWNER_FILE}`, { force: true });
      // The entry under the pinned parent must still be our (now empty) directory; rmdir never follows a link.
      // The descriptor stays open so that a late write (rmdir fails) still gets its owner file back below.
      const entry = `/proc/self/fd/${parentFd}/${basename(dir)}`;
      const st = lstat(entry);
      if (!st?.isDirectory() || st.dev !== identity.dev || st.ino !== identity.ino)
        throw new Error('run directory replaced');
      options.onEmptied?.(dir);
      rmdirSync(entry);
      closeSync(fd);
      closeSync(parentFd);
      removed = true;
      return true;
    } catch {
      if (parentFd !== null) {
        try {
          closeSync(parentFd);
        } catch {
          // Already closed.
        }
      }
      if (fd !== null) {
        try {
          // Restored through the pinned descriptor: never written through a swapped path.
          const ownerPath = `/proc/self/fd/${fd}/${OWNER_FILE}`;
          if (!lstat(ownerPath)) writeFileSync(ownerPath, owner, { flag: 'wx' });
        } catch {
          // The next run still reports it once it is idle (no owner file).
        }
        try {
          closeSync(fd);
        } catch {
          // Already closed.
        }
      }
      log(
        doubtful.length
          ? `foker tests: kept ${doubtful.length} entr${doubtful.length === 1 ? 'y' : 'ies'} older than the run ` +
              `directory (moved in from outside?), with the directory itself; review before removing:\n  ` +
              doubtful.slice(0, 20).join('\n  ')
          : `foker tests: could not remove ${dir} completely; the next run lists it if it is still there under ` +
              `that name. Remove it with: ${removeCommand([dir])}`,
      );
      return false;
    }
  };
  /** Removes the run directory, or says where it was kept and how to remove it. */
  const finish = (): boolean => {
    const removed = remove();
    if (!removable && lstat(dir))
      log(
        `foker tests: the run directory is kept: a removal that cannot follow a swapped link needs Linux with ` +
          `/proc (here: ${process.platform}). Remove it with: ${removeCommand([dir])}`,
      );
    return removed;
  };
  const onExit = () => {
    finish();
  };
  // Last resort for an orderly exit that skipped the teardown (e.g. an uncaught error in the runner).
  process.once('exit', onExit);

  let done = false;
  const teardown = () => {
    if (done) return [];
    done = true;
    process.removeListener('exit', onExit);
    for (const k of ENV_KEYS) {
      const value = saved[k];
      if (value === undefined) delete env[k];
      else env[k] = value;
    }
    const removed = finish();
    // This run is over: a kept directory is listed by the next run, also in this process.
    active.delete(dir);
    const leaks: string[] = [];
    watch.forEach((d, i) => {
      for (const [path, e] of fixtureEntries(d))
        if (e.ctime >= started && before[i]?.get(path)?.id !== e.id) leaks.push(path);
    });
    leaks.sort();
    const problems: string[] = [];
    if (leaks.length > 0)
      problems.push(
        `foker tests: ${leaks.length} temporary entr${leaks.length === 1 ? 'y' : 'ies'} written outside the run ` +
          `directory (hard-coded path or a child process without the inherited TMPDIR):\n  ${leaks.slice(0, 20).join('\n  ')}`,
      );
    if (!removed && removable) problems.push(`foker tests: the run directory ${dir} was not removed completely`);
    if (problems.length > 0) {
      if (options.strict) throw new Error(problems.join('\n'));
      for (const p of problems) log(p);
    }
    return leaks;
  };
  return { dir, removable, stale, teardown };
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
