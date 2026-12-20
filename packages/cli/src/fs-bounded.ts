import { constants } from 'node:fs';
import { type FileHandle, lstat } from 'node:fs/promises';

/**
 * Reads at most `max` bytes from an open descriptor. Reads `max + 1` bytes at most, so a file that grew
 * after `stat()` is still detected: returns `null` when the content exceeds `max` bytes.
 */
export async function readHandleBounded(handle: FileHandle, max: number): Promise<Buffer | null> {
  const limit = max + 1;
  const buffer = Buffer.allocUnsafe(Math.min(limit, 64 * 1024));
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < limit) {
    const want = Math.min(buffer.length, limit - total);
    const { bytesRead } = await handle.read(buffer, 0, want, null);
    if (bytesRead === 0) break;
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    total += bytesRead;
  }
  return total > max ? null : Buffer.concat(chunks, total);
}

export type FailedOpen = 'missing' | 'symlink' | 'directory' | 'other';

const AMBIGUOUS_OPEN_CODES = new Set(['ENOENT', 'EISDIR', 'EPERM', 'EACCES']);

/**
 * Classifies a failed `open()` on platforms without `O_NOFOLLOW` (Windows), where a dangling link fails with
 * `ENOENT` and a directory can fail with `EISDIR`, `EPERM` or `EACCES`. `lstat` only classifies; nothing is
 * read through the path. Returns `other` when the original error must be handled by the caller as before.
 */
export async function classifyFailedOpen(
  error: unknown,
  path: string,
  hasNoFollow: boolean = constants.O_NOFOLLOW !== undefined,
): Promise<FailedOpen> {
  const code = (error as NodeJS.ErrnoException).code ?? '';
  if (hasNoFollow || !AMBIGUOUS_OPEN_CODES.has(code)) return 'other';
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return 'symlink';
    if (info.isDirectory()) return 'directory';
    return 'other';
  } catch (inner) {
    return (inner as NodeJS.ErrnoException).code === 'ENOENT' && code === 'ENOENT' ? 'missing' : 'other';
  }
}

/**
 * Post-open check for platforms without `O_NOFOLLOW` (Windows), where `open()` has already followed a link.
 * Returns `true` when `path` is still the regular file behind `handle`; `false` when it is now a link, points
 * at a different file (identity: `ino`/`dev`, or size and timestamps on Windows) or cannot be inspected (fail closed). On platforms
 * with `O_NOFOLLOW` it returns `true` at once and issues no syscall: `open()` already refused links.
 */
export async function assertOpenedPathIsRegular(
  handle: FileHandle,
  path: string,
  hasNoFollow: boolean = constants.O_NOFOLLOW !== undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (hasNoFollow) return true;
  try {
    if ((await lstat(path)).isSymbolicLink()) return false;
    const [onPath, opened] = await Promise.all([lstat(path, { bigint: true }), handle.stat({ bigint: true })]);
    // On Windows (ReFS, Dev Drive) the file id from lstat and from the open handle may differ, so identity is
    // checked by size and creation/modification times in nanoseconds, as the code did before this hardening.
    // Elsewhere the inode and device must match; an inode of 0 reports no stable identity, so only the link
    // check above applies.
    if (platform === 'win32')
      return (
        opened.size === onPath.size && opened.mtimeNs === onPath.mtimeNs && opened.birthtimeNs === onPath.birthtimeNs
      );
    if (onPath.ino === 0n || opened.ino === 0n) return true;
    return onPath.ino === opened.ino && onPath.dev === opened.dev;
  } catch {
    return false;
  }
}
