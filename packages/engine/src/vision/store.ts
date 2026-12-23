/**
 * `.foker/vision/`: a path index plus one record per image content hash. Records hold no paths, so a moved or
 * copied image reuses them. Files are validated on read and written atomically under one lock.
 */
import { readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type VisionIndex, type VisionRecord, validate } from '@foker/schemas';
import { writeFileAtomic } from '../requirements/index.js';
import { withLock } from '../tasks/storage.js';
import { inspectPath, readProjectText } from './files.js';

export const VISION_DIR = '.foker/vision';
export const VISION_SCHEMA = 'foker.vision/1';
/** Analysis version; equals the native `engineVersion` (a test checks it). Part of every cache key. */
export const VISION_ENGINE = 'vision/1';

const INDEX = `${VISION_DIR}/index.json`;
const RECORDS = `${VISION_DIR}/records`;
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_RECORD_BYTES = 512 * 1024;

export const emptyIndex = (): VisionIndex => ({ schema: VISION_SCHEMA, engine: VISION_ENGINE, entries: [] });

const recordId = (hash: string) => `${RECORDS}/${hash}.json`;

async function parsed<T>(root: string, id: string, ref: 'vision#/$defs/index' | 'vision#/$defs/record', max: number) {
  if (!(await inspectPath(root, id, [])).stat) return undefined;
  const text = await readProjectText(root, id, max);
  if (text === undefined) return { corrupt: true as const };
  try {
    const result = validate<T>(ref, JSON.parse(text));
    return result.ok ? { value: result.value } : { corrupt: true as const };
  } catch {
    return { corrupt: true as const };
  }
}

/** The index, or an empty one. `corrupt` means the file exists and cannot be used. */
export async function readIndex(root: string): Promise<{ index: VisionIndex; corrupt: boolean }> {
  const found = await parsed<VisionIndex>(root, INDEX, 'vision#/$defs/index', MAX_INDEX_BYTES);
  if (found && 'value' in found) return { index: found.value, corrupt: false };
  return { index: emptyIndex(), corrupt: found !== undefined };
}

export async function readRecord(root: string, hash: string): Promise<VisionRecord | undefined> {
  if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
  const found = await parsed<VisionRecord>(root, recordId(hash), 'vision#/$defs/record', MAX_RECORD_BYTES);
  return found && 'value' in found && found.value.hash === hash ? found.value : undefined;
}

/** Writes a record; an unreadable previous one is kept aside, because it may hold notes. */
export async function writeRecord(root: string, record: VisionRecord): Promise<void> {
  const id = recordId(record.hash);
  if ((await inspectPath(root, id, [])).stat && !(await readRecord(root, record.hash)))
    await rename(join(root, id), join(root, `${id}.corrupt`));
  await writeFileAtomic(root, id, `${JSON.stringify(record)}\n`);
}

export async function writeIndex(root: string, index: VisionIndex): Promise<void> {
  index.entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  await writeFileAtomic(root, INDEX, `${JSON.stringify(index)}\n`);
}

/** Removes records that no index entry points to. */
export async function collectRecords(root: string, index: VisionIndex): Promise<number> {
  const used = new Set(index.entries.flatMap((e) => [e.hash, ...(e.notedHash ? [e.notedHash] : [])]));
  // inspectPath refuses a linked `records` directory before anything is removed from it.
  await inspectPath(root, `${RECORDS}/probe`, []);
  const names = await readdir(join(root, RECORDS)).catch(() => []);
  let removed = 0;
  for (const name of names) {
    const hash = /^([0-9a-f]{64})\.json$/.exec(name)?.[1];
    if (!hash || used.has(hash)) continue;
    await rm(join(root, RECORDS, name), { force: true });
    removed++;
  }
  return removed;
}

export async function withVisionLock<T>(root: string, body: () => Promise<T>): Promise<T> {
  // Refuse a linked `.foker` or `.foker/vision` before creating the lock file.
  await inspectPath(root, `${VISION_DIR}/probe`, []);
  return withLock(join(root, VISION_DIR, 'vision.lock'), body, { waitMs: 30_000, busy: 'Vision index busy' });
}
