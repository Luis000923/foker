/**
 * Runs vitest inside a user, mount and PID namespace with a private tmpfs as the run's temporary directory (Linux).
 *
 * Awaited at the top of vitest.config.ts. When unprivileged user namespaces are available, the current vitest
 * command is run again inside:
 *
 *   unshare --user --map-root-user --mount --pid --fork --kill-child --mount-proc
 *     sh (PID 1): mount -t tmpfs ... /tmp                       (private, when nothing the run needs is in /tmp)
 *                 mount -t tmpfs ... <TMPDIR>/foker-vitest-ns   (visible only in this mount namespace)
 *       unshare --user --map-user=UID --map-group=GID          (back to this user's uid/gid, no capabilities)
 *         node vitest ...
 *
 * - Containment: rename(2) and link(2) cannot cross file systems, so nothing outside can be moved or linked into
 *   the tmpfs and nothing in it can be moved out.
 * - Lifetime: when vitest exits, PID 1 exits and the kernel kills every process left in the PID namespace (also
 *   ones started in the background); with the mount namespace gone, the kernel frees the tmpfs and its inodes.
 *   If unshare itself is killed, its forked PID 1 is killed too (--kill-child).
 * - Attribution: with a private /tmp, an entry that appears there was written by this run. The files other programs
 *   of the same user create in the real /tmp meanwhile (a browser, another test run) are not visible (#63).
 * - No deletion: the mount point is one fixed directory per parent, created once and never removed. On the host it
 *   stays empty: runs at the same time each mount their own tmpfs on it in their own mount namespace.
 *
 * The namespaced vitest reports through an inherited descriptor that it started. If it never does (namespaces
 * restricted after the probe, mount refused), the command runs here as usual and scripts/test-tmp.ts keeps the run
 * directory and reports it. Elsewhere, or with FOKER_TEST_NAMESPACE=off, nothing happens here.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, writeSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join, posix } from 'node:path';

/** Name prefix of every run directory (scripts/test-tmp.ts lists the ones left behind). */
export const RUN_PREFIX = 'foker-vitest-';
/** The fixed mount point, never removed: one empty directory per parent. */
export const NS_DIR_NAME = `${RUN_PREFIX}ns`;
/** Caps of the run tmpfs (pages are only used when written); FOKER_TEST_TMPFS_OPTIONS replaces them. */
const TMPFS_OPTIONS = 'size=4g,nr_inodes=2097152';
/** Descriptor the namespaced vitest writes one byte to once it runs. */
const STARTED_FD = 3;

/**
 * The namespace mount point, only in the vitest process the launcher started: its parent is PID 1 of the
 * namespace. Test workers and nested vitest runs inherit the variable but not that parent: a nested run starts its
 * own namespace instead of reusing this one.
 */
export function launchedNamespaceDir(): string | undefined {
  const dir = process.env['FOKER_TEST_NS_DIR'];
  return dir && process.ppid === 1 ? dir : undefined;
}

/** The system temporary directory that the namespace replaces with a private one. */
export const SYSTEM_TMP = '/tmp';

/**
 * Whether the namespace can hide the real /tmp: the run directory may be directly in it, but nothing the command
 * needs (repository, program, a TMPDIR of its own below /tmp) can be.
 */
export function canHideSystemTmp(parent: string, needed: readonly string[]): boolean {
  // Only Linux launches a namespace: its paths are POSIX, also when a test calls this on Windows.
  const below = (path: string) => posix.resolve(path).startsWith(`${SYSTEM_TMP}/`);
  return !below(parent) && !needed.some((path) => below(path) || posix.resolve(path) === SYSTEM_TMP);
}

/** True in a vitest process the launcher started with a private /tmp. */
export function launchedWithPrivateTmp(): boolean {
  return launchedNamespaceDir() !== undefined && process.env['FOKER_TEST_PRIVATE_TMP'] === '1';
}

/** The mount point: created if missing, then a real directory of this user with mode 0700, or nothing. */
function mountPoint(): string | undefined {
  const dir = join(tmpdir(), NS_DIR_NAME);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return undefined;
  }
  try {
    const st = lstatSync(dir);
    return st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o777) === 0o700 ? dir : undefined;
  } catch {
    return undefined;
  }
}

function unshareArgs(dir: string, uid: number, gid: number, inner: string[], hideTmp = false): string[] {
  const options = process.env['FOKER_TEST_TMPFS_OPTIONS'] ?? TMPFS_OPTIONS;
  // PID 1 does not exec: it waits for vitest, and its exit takes every process of the namespace with it.
  const script =
    (hideTmp
      ? `mount -t tmpfs -o "mode=1777,$1" foker-test-tmp ${SYSTEM_TMP} || exit 125; mkdir -p -m 0700 "$0" || exit 125; `
      : '') +
    `mount -t tmpfs -o "mode=0700,$1" foker-test "$0" || exit 125; ` +
    `shift; unshare --user --map-user=${uid} --map-group=${gid} -- "$@"; status=$?; exit "$status"`;
  return [
    '--user',
    '--map-root-user',
    '--mount',
    '--pid',
    '--fork',
    '--kill-child=SIGKILL',
    '--mount-proc',
    '--',
    '/bin/sh',
    '-c',
    script,
    dir,
    options,
    ...inner,
  ];
}

/** Whether the whole chain works here: namespaces, the tmpfs mount and the way back to this user. */
export function namespaceAvailable(): boolean {
  if (process.platform !== 'linux' || process.env['FOKER_TEST_NAMESPACE'] === 'off') return false;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const dir = mountPoint();
  if (uid === undefined || gid === undefined || uid === 0 || !dir) return false;
  const probe = spawnSync('unshare', unshareArgs(dir, uid, gid, ['/bin/true']), { stdio: 'ignore', timeout: 15_000 });
  return probe.status === 0;
}

/** In the namespaced vitest: tells the launcher it started (once; the descriptor is not passed on). */
function reportStarted(): void {
  if (process.env['FOKER_TEST_NS_STARTED'] !== String(STARTED_FD)) return;
  delete process.env['FOKER_TEST_NS_STARTED'];
  try {
    writeSync(STARTED_FD, '1');
    closeSync(STARTED_FD);
  } catch {
    // The launcher is gone: nothing to tell.
  }
}

/**
 * Runs the current vitest command in the namespace and exits with its status. Returns (and the command runs here)
 * where that is not possible.
 */
export async function enterTestNamespace(): Promise<void> {
  if (launchedNamespaceDir() !== undefined) return reportStarted();
  if (!namespaceAvailable()) return;
  const uid = process.getuid?.() as number;
  const gid = process.getgid?.() as number;
  const dir = mountPoint() as string;
  const hideTmp = canHideSystemTmp(tmpdir(), [process.cwd(), process.execPath, ...process.argv.slice(1, 2)]);
  const child = spawn(
    'unshare',
    unshareArgs(dir, uid, gid, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], hideTmp),
    {
      stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
      env: {
        ...process.env,
        FOKER_TEST_NS_DIR: dir,
        FOKER_TEST_NS_STARTED: String(STARTED_FD),
        FOKER_TEST_PRIVATE_TMP: hideTmp ? '1' : '',
      },
    },
  );
  let started = false;
  child.stdio[STARTED_FD]?.on('data', () => {
    started = true;
  });
  child.stdio[STARTED_FD]?.on('error', () => {});
  // A signal for this process ends the namespace. unshare ignores SIGINT and SIGTERM while it waits for its child,
  // so it is killed; --kill-child then ends PID 1, and with it every process of the namespace.
  let received: NodeJS.Signals | undefined;
  const forward = (signal: NodeJS.Signals) => {
    received ??= signal;
    child.kill('SIGKILL');
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, forward);
  const [status, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    child.on('error', () => resolve([null, null]));
    // 'close', not 'exit': the started byte is read before the outcome is decided.
    child.on('close', (code, sig) => resolve([code, sig]));
  });
  for (const s of signals) process.removeListener(s, forward);
  if (received) process.exit(128 + constants.signals[received]);
  if (!started && signal === null) {
    process.stderr.write('foker tests: the private tmpfs could not be set up; running without it\n');
    return;
  }
  process.exit(status ?? (signal ? 128 + constants.signals[signal] : 1));
}
