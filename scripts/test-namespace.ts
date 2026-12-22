/**
 * Runs vitest inside a user and mount namespace with a private tmpfs as the run's temporary directory (Linux).
 *
 * Called at the top of vitest.config.ts. When unprivileged user namespaces are available, the current vitest
 * command is run again inside:
 *
 *   unshare --user --map-root-user --mount     (namespace root, mapped to this user, can mount)
 *     mount -t tmpfs ... <mount point>          (visible only in this mount namespace)
 *     unshare --user --map-user=UID --map-group=GID   (back to this user's uid/gid, no capabilities)
 *       node vitest ...
 *
 * rename(2) and link(2) cannot cross file systems, so nothing outside can be moved or linked into the tmpfs and
 * nothing in it can be moved out; when the namespace's last process exits the kernel frees it. No file is deleted
 * by this code: the mount point is created empty and removed with rmdir, which only removes an empty directory.
 *
 * Elsewhere, or with FOKER_TEST_NAMESPACE=off, nothing happens here and scripts/test-tmp.ts keeps the run
 * directory and reports it.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, rmdirSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';

/** Name prefix of every run directory (scripts/test-tmp.ts lists the ones left behind). */
export const RUN_PREFIX = 'foker-vitest-';

/** Caps of the run tmpfs (pages are only used when written). */
const TMPFS_OPTIONS = 'mode=0700,size=4g,nr_inodes=2097152';

function sameDir(path: string, id: { dev: number; ino: number }): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && st.dev === id.dev && st.ino === id.ino;
  } catch {
    return false;
  }
}

/** The empty mount point goes with rmdir only, and only if it is still the directory created here. */
function removeMountPoint(dir: string, id: { dev: number; ino: number }): void {
  if (!sameDir(dir, id)) return;
  try {
    rmdirSync(dir);
  } catch {
    // Not empty or busy: left for the person; the next run lists it once its launcher is gone.
  }
}

function unshareArgs(dir: string, uid: number, gid: number, inner: string[]): string[] {
  const script = `mount -t tmpfs -o ${TMPFS_OPTIONS} foker-test "$0" && exec unshare --user --map-user=${uid} --map-group=${gid} -- "$@"`;
  return ['--user', '--map-root-user', '--mount', '--', '/bin/sh', '-c', script, dir, ...inner];
}

/**
 * The namespace mount point, only in the vitest process this launcher started (the unshare and sh steps exec, so
 * its parent is the launcher). Test workers and nested vitest runs inherit the variables but not that parent:
 * a nested run starts its own namespace instead of reusing this one.
 */
export function launchedNamespaceDir(): string | undefined {
  const dir = process.env['FOKER_TEST_NS_DIR'];
  const launcher = Number(process.env['FOKER_TEST_NS_LAUNCHER']);
  return dir && Number.isInteger(launcher) && launcher > 0 && process.ppid === launcher ? dir : undefined;
}

/** Runs the current vitest command in the namespace and exits with its status; returns if not possible. */
export function enterTestNamespace(): void {
  if (process.platform !== 'linux') return;
  if (launchedNamespaceDir() !== undefined || process.env['FOKER_TEST_NAMESPACE'] === 'off') return;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined || uid === 0) return;
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), `${RUN_PREFIX}ns${process.pid}-`));
  } catch {
    return;
  }
  const id = lstatSync(dir);
  // The capability is probed, not assumed (distributions may restrict unprivileged user namespaces).
  const probe = spawnSync('unshare', unshareArgs(dir, uid, gid, ['/bin/true']), { stdio: 'ignore', timeout: 15_000 });
  if (probe.status !== 0) {
    removeMountPoint(dir, id);
    return;
  }
  // The child receives the terminal's signals itself; this process waits for it and then cleans up.
  const ignore = () => {};
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, ignore);
  const child = spawnSync(
    'unshare',
    unshareArgs(dir, uid, gid, [process.execPath, ...process.execArgv, ...process.argv.slice(1)]),
    { stdio: 'inherit', env: { ...process.env, FOKER_TEST_NS_DIR: dir, FOKER_TEST_NS_LAUNCHER: String(process.pid) } },
  );
  removeMountPoint(dir, id);
  const signal = child.signal ? constants.signals[child.signal] : undefined;
  process.exit(child.status ?? (signal ? 128 + signal : 1));
}
