/**
 * Bounded, read-only file collection. Project files are hostile input: links are never followed, secret files
 * are never opened, sizes and counts are capped and every cut is reported.
 */
import { constants } from 'node:fs';
import { type FileHandle, lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { matchGlobs } from '@foker/core';
import { assertOpenedPathIsRegular, readHandleBounded } from '../fs-bounded.js';
import { gitRead } from '../git.js';

export const LIMITS = {
  files: 5000,
  textBytes: 1024 * 1024,
  totalBytes: 64 * 1024 * 1024,
  bundleFiles: 500,
  bundleBytes: 8 * 1024 * 1024,
};

/** Build output, scanned only to measure bundles (it is normally ignored by git). */
export const BUILD_DIRS = ['dist', 'build', 'out', '.next/static', 'public/build'];
const SKIP_DIRS = new Set(['node_modules', '.git', '.foker', '.next', 'target', 'vendor', 'coverage']);
const BUILD_NAMES = new Set(['dist', 'build', 'out']);

export interface FileEntry {
  path: string;
  size: number;
}

export interface Collection {
  root: string;
  files: FileEntry[];
  truncated: string[];
  /** A file that exists but could not be analysed: the findings are partial. */
  unread: Set<string>;
  byPath: Map<string, FileEntry>;
  /** Bounded text of a collected file; `null` when too large, binary, unreadable or over the total budget. */
  read(path: string): Promise<string | null>;
}

export interface CollectOptions {
  exclude: readonly string[];
  secretGlobs: readonly string[];
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return !rel.startsWith('..') && !isAbsolute(rel);
};

/** A regular file whose real location stays inside the root, or `null`. */
async function regularFile(root: string, path: string): Promise<number | null> {
  try {
    const info = await lstat(join(root, path));
    if (!info.isFile()) return null;
    // The root itself may be reached through a link (/var on macOS, a short name on Windows).
    if (!inside(await realpath(root), await realpath(join(root, path)))) return null;
    return info.size;
  } catch {
    return null;
  }
}

/** Opens a collected file without following links and returns at most `max` bytes (`null` when larger). */
export async function readBytes(root: string, path: string, max: number): Promise<Buffer | null> {
  if ((await regularFile(root, path)) === null) return null;
  let handle: FileHandle | undefined;
  try {
    const target = join(root, path);
    handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!(await assertOpenedPathIsRegular(handle, target))) return null;
    return await readHandleBounded(handle, max);
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

/** First `max` bytes of a file (image headers). */
export async function readHead(root: string, path: string, max: number): Promise<Buffer | null> {
  if ((await regularFile(root, path)) === null) return null;
  let handle: FileHandle | undefined;
  try {
    handle = await open(join(root, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const buffer = Buffer.alloc(max);
    const { bytesRead } = await handle.read(buffer, 0, max, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

/** Walks a directory without following links. `prune` decides which directory names are skipped. */
async function walk(root: string, start: string, prune: (name: string) => boolean, cap: number): Promise<string[]> {
  const out: string[] = [];
  const queue = [start];
  while (queue.length && out.length <= cap) {
    const dir = queue.shift() as string;
    const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!prune(entry.name)) queue.push(path);
      } else if (entry.isFile()) out.push(path);
    }
  }
  return out;
}

/** Plain names and simple globs of the root `.gitignore`, only for projects without Git. */
async function ignoreGlobs(root: string): Promise<string[]> {
  const bytes = await readBytes(root, '.gitignore', 64 * 1024);
  if (!bytes) return [];
  return bytes
    .toString('utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('!'))
    .slice(0, 500)
    .flatMap((line) => {
      const anchored = line.startsWith('/');
      const name = line.replace(/^\//, '').replace(/\/$/, '');
      const base = anchored || name.includes('/') ? name : `**/${name}`;
      return [base, `${base}/**`, ...(anchored ? [] : [name, `${name}/**`])];
    });
}

/** Source files: tracked plus untracked-but-not-ignored (git), else a walk that honours `.gitignore` names. */
export async function collect(root: string, options: CollectOptions): Promise<Collection> {
  const real = await realpath(root);
  const truncated: string[] = [];
  const tracked = await gitRead(real, ['ls-files', '-z']);
  const untracked =
    tracked === null ? null : await gitRead(real, ['ls-files', '-z', '--others', '--exclude-per-directory=.gitignore']);
  let candidates: string[];
  if (tracked !== null) candidates = [...new Set(`${tracked}${untracked ?? ''}`.split('\0').filter(Boolean))];
  else {
    const ignored = await ignoreGlobs(real);
    candidates = (
      await walk(real, '', (name) => SKIP_DIRS.has(name) || BUILD_NAMES.has(name), LIMITS.files * 2)
    ).filter((path) => !matchGlobs(path, ignored));
  }
  candidates.sort();
  const files: FileEntry[] = [];
  for (const path of candidates) {
    if (path.split('/').some((part) => SKIP_DIRS.has(part) || BUILD_NAMES.has(part))) continue;
    if (matchGlobs(path, [...options.secretGlobs]) || matchGlobs(path, [...options.exclude])) continue;
    if (files.length >= LIMITS.files) {
      truncated.push(`only the first ${LIMITS.files} files were analysed`);
      break;
    }
    const size = await regularFile(real, path);
    if (size !== null) files.push({ path, size });
  }
  const cache = new Map<string, string | null>();
  let total = 0;
  const unread = new Set<string>();
  return {
    root: real,
    files,
    truncated,
    unread,
    byPath: new Map(files.map((f) => [f.path, f])),
    async read(path) {
      const hit = cache.get(path);
      if (hit !== undefined) return hit;
      let text: string | null = null;
      const bytes = total < LIMITS.totalBytes ? await readBytes(real, path, LIMITS.textBytes) : null;
      if (bytes && !bytes.includes(0)) {
        total += bytes.length;
        text = bytes.toString('utf8');
      } else if (total >= LIMITS.totalBytes) {
        unread.add(path);
        if (!truncated.includes('total read budget reached')) truncated.push('total read budget reached');
      } else if ((await regularFile(real, path)) !== null) {
        unread.add(path);
        truncated.push(`${path}: not read (too large or binary)`);
      }
      cache.set(path, text);
      return text;
    },
  };
}

/** JavaScript and CSS of the build output directories. */
export async function buildOutput(root: string, options: CollectOptions): Promise<{ files: string[]; cut: boolean }> {
  const out: string[] = [];
  for (const dir of BUILD_DIRS) {
    const info = await lstat(join(root, dir)).catch(() => null);
    if (!info?.isDirectory() || !inside(await realpath(root), await realpath(join(root, dir)))) continue;
    for (const path of await walk(root, dir, (name) => name === 'node_modules', LIMITS.bundleFiles))
      if (/\.(m?js|cjs|css)$/.test(path) && !matchGlobs(path, [...options.secretGlobs])) out.push(path);
  }
  out.sort();
  return { files: out.slice(0, LIMITS.bundleFiles), cut: out.length > LIMITS.bundleFiles };
}

/** Pixel size from the header of PNG, GIF, JPEG and WebP files. Unknown or malformed → `null`. */
export function imageSize(head: Buffer): { width: number; height: number } | null {
  const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : null);
  if (
    head.length >= 24 &&
    head.readUInt32BE(0) === 0x89504e47 &&
    head.toString('latin1', 12, 16) === 'IHDR' &&
    !head.includes('eXIf')
  )
    return ok(head.readUInt32BE(16), head.readUInt32BE(20));
  if (head.length >= 10 && /^GIF8[79]a/.test(head.toString('latin1', 0, 6)))
    return ok(head.readUInt16LE(6), head.readUInt16LE(8));
  if (head.length >= 30 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') {
    const kind = head.toString('latin1', 12, 16);
    // EXIF orientation could swap the axes: unknown.
    if (kind === 'VP8X' && (head[20] as number) & 0x08) return null;
    if (kind === 'VP8X') return ok(head.readUIntLE(24, 3) + 1, head.readUIntLE(27, 3) + 1);
    if (kind === 'VP8 ') return ok(head.readUInt16LE(26) & 0x3fff, head.readUInt16LE(28) & 0x3fff);
    if (kind === 'VP8L') {
      const bits = head.readUInt32LE(21);
      return ok((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    return null;
  }
  if (head.length > 4 && head[0] === 0xff && head[1] === 0xd8) {
    // A JPEG with an EXIF orientation that swaps the axes would give wrong attributes: unknown.
    let at = 2;
    let rotated = false;
    while (at + 9 < head.length) {
      if (head[at] !== 0xff) return null;
      const marker = head[at + 1] as number;
      const length = head.readUInt16BE(at + 2);
      if (marker === 0xe1 && head.toString('latin1', at + 4, at + 8) === 'Exif') rotated = true;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return rotated ? null : ok(head.readUInt16BE(at + 7), head.readUInt16BE(at + 5));
      if (length < 2) return null;
      at += 2 + length;
    }
  }
  return null;
}
