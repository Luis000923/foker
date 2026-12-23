/** Foker Vision Engine (ADR-060): scan, show, note and compare project images, locally and without models. */
import { analyzeImage, compareImages, FokerError, hashBytes, type ImageComparison, matchGlobs } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import type { VisionAnalysis, VisionEntry, VisionNote, VisionRecord, VisionRegion } from '@foker/schemas';
import { loadConfig } from '../config.js';
import { writeFileAtomic } from '../requirements/index.js';
import { classify } from './classify.js';
import { discoverImages } from './discover.js';
import { type FileStat, IMAGE_EXTENSIONS, inspectPath, projectId, readImage } from './files.js';
import { findTesseract, noOcr, runOcr } from './ocr.js';
import {
  collectRecords,
  notedPaths,
  readIndex,
  readRecord,
  VISION_DIR,
  VISION_ENGINE,
  VISION_SCHEMA,
  withVisionLock,
  writeIndex,
  writeRecord,
} from './store.js';
import { summarizeSvg } from './svg.js';
import { cleanText, type Redactor } from './text.js';

export { classify } from './classify.js';
export { discoverImages } from './discover.js';
export * from './render.js';
export { VISION_DIR, VISION_ENGINE } from './store.js';
export { summarizeSvg } from './svg.js';
export { printable, type Redactor } from './text.js';

export const NOTE_KINDS = ['ui', 'diagram', 'brand', 'qa', 'a11y'] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
const MAX_NOTES = 20;
const MAX_NOTE_CHARS = 2000;

export interface VisionOptions {
  /** Extra redaction applied to text before it is stored, on top of the shared secret catalog. */
  redact?: Redactor;
  /** `false` never runs OCR. */
  ocr?: boolean;
  env?: NodeJS.ProcessEnv;
}

interface Session {
  root: string;
  secretGlobs: string[];
  protectedPaths: string[];
  exclude: string[];
  tesseract: string | undefined;
  options: VisionOptions;
  /** Records built in this run and not written yet, by content hash. */
  built: Map<string, VisionRecord>;
}

async function session(root: string, options: VisionOptions): Promise<Session> {
  const loaded = await loadConfig(root);
  const env = options.env ?? process.env;
  return {
    root,
    secretGlobs: loaded.policy.secret_globs ?? DEFAULT_POLICY.secret_globs,
    protectedPaths: loaded.policy.protected_paths ?? DEFAULT_POLICY.protected_paths,
    exclude: loaded.mapConfig.exclude ?? [],
    tesseract: options.ocr === false ? undefined : await findTesseract(root, env),
    options,
    built: new Map(),
  };
}

interface Processed {
  entry: VisionEntry;
  /** Present when the record has to be written. */
  record: VisionRecord | undefined;
  reused: boolean;
}

/** `true` when a cached record can answer for this run without recomputing it. */
function current(record: VisionRecord | undefined, context: Session): record is VisionRecord {
  if (!record || record.engine !== VISION_ENGINE) return false;
  // A failure is retried too: the language data may have been installed since.
  const pending = ['unavailable', 'skipped', 'failed'].includes(record.ocr.status);
  return !(record.kind === 'raster' && pending && context.tesseract);
}

async function build(context: Session, id: string, bytes: Buffer, hash: string): Promise<VisionRecord> {
  const base = { schema: VISION_SCHEMA, hash, engine: VISION_ENGINE, bytes: bytes.length, notes: [] } as const;
  const { redact, env = process.env, ocr } = context.options;
  if (/\.svg$/i.test(id)) {
    const svg = summarizeSvg(bytes.toString('utf8'), redact);
    return { ...base, notes: [], kind: 'svg', svg, ocr: noOcr('skipped') };
  }
  const analysis = (await analyzeImage(bytes, { blocks: 32 })) as VisionAnalysis;
  const text = context.tesseract
    ? await runOcr(context.tesseract, bytes, analysis.format, env, redact)
    : noOcr(ocr === false ? 'skipped' : 'unavailable');
  return { ...base, notes: [], kind: 'raster', analysis, ocr: text };
}

function entryOf(id: string, record: VisionRecord, stat: FileStat): VisionEntry {
  const sensitive: VisionEntry['sensitive'] = [];
  if (record.analysis?.hasGps) sensitive.push('gps');
  if (record.ocr.redacted || record.svg?.redacted) sensitive.push('secret-text');
  return { path: id, hash: record.hash, ...stat, ...classify(id, record.analysis), sensitive };
}

/** Looks an image up in the cache (size, modification and change times first, then content hash) and analyses it when needed. */
async function processImage(context: Session, input: string, known: Map<string, VisionEntry>): Promise<Processed> {
  const { id, stat } = await inspectPath(context.root, input, context.secretGlobs);
  const previous = known.get(id);
  const untouched =
    stat &&
    previous &&
    previous.size === stat.size &&
    previous.mtimeMs === stat.mtimeMs &&
    previous.ctimeMs === stat.ctimeMs;
  if (untouched) {
    if (current(await readRecord(context.root, previous.hash), context))
      return { entry: previous, record: undefined, reused: true };
  }
  const file = await readImage(context.root, id, context.secretGlobs);
  const hash = hashBytes(file.bytes).replace(/^blake3:/, '');
  const twin = context.built.get(hash);
  const cached = twin ?? (await readRecord(context.root, hash));
  const reused = twin !== undefined || current(cached, context);
  const record = reused && cached ? cached : await build(context, id, file.bytes, hash);
  if (!reused) context.built.set(hash, record);
  return {
    entry: entryOf(id, record, file.stat),
    record: reused ? undefined : record,
    reused,
  };
}

/** Merges processed images into the index and records. Must run under the vision lock. */
async function commit(context: Session, processed: Processed[]): Promise<Map<string, VisionEntry>> {
  const { index } = await readIndex(context.root);
  const entries = new Map(index.entries.map((entry) => [entry.path, entry]));
  let noted: Map<string, string> | undefined;
  for (const { entry, record } of processed) {
    if (record) {
      const stored = await readRecord(context.root, record.hash);
      await writeRecord(context.root, { ...record, notes: stored?.notes ?? record.notes });
    }
    const previous = entries.get(entry.path);
    const { notedHash: _, ...next } = entry;
    const own = (await readRecord(context.root, entry.hash))?.notes.length ? entry.hash : undefined;
    let fallback = previous?.notedHash;
    if (previous && previous.hash !== entry.hash && (await readRecord(context.root, previous.hash))?.notes.length)
      fallback = previous.hash;
    let notedHash = own ?? fallback;
    if (!notedHash) {
      noted ??= await notedPaths(context.root);
      notedHash = noted.get(entry.path);
    }
    entries.set(entry.path, { ...next, ...(notedHash ? { notedHash } : {}) });
  }
  return entries;
}

export interface ScanReport {
  total: number;
  analyzed: number;
  reused: number;
  removed: number;
  truncated: boolean;
  /** The index was invalid: everything was scanned again and no record was removed. */
  rebuilt: boolean;
  ocr: 'available' | 'unavailable' | 'disabled';
  images: VisionEntry[];
  failed: { path: string; message: string }[];
}

/** Indexes the images of the project, or only those under `paths`. Images are never modified. */
export async function scanImages(
  root: string,
  paths: string[] = [],
  options: VisionOptions & { pruneNotes?: boolean } = {},
): Promise<ScanReport> {
  const context = await session(root, options);
  const found = await discoverImages(root, { secretGlobs: context.secretGlobs, exclude: context.exclude });
  const previous = await readIndex(root);
  // A partial scan cannot rebuild a lost index: scan everything instead.
  const prefixes = previous.corrupt ? [] : paths.map((p) => projectId(root, p)).map((p) => (p === '.' ? '' : p));
  const under = (id: string) => !prefixes.length || prefixes.some((p) => !p || id === p || id.startsWith(`${p}/`));
  const wanted = new Set(found.files.filter(under));
  // A file named explicitly is indexed even when discovery would leave it out (ignored by Git).
  for (const prefix of prefixes) if (prefix && !wanted.has(prefix) && IMAGE_EXTENSIONS.test(prefix)) wanted.add(prefix);
  const known = new Map(previous.index.entries.map((entry) => [entry.path, entry]));
  const processed: Processed[] = [];
  const failed: ScanReport['failed'] = [];
  for (const id of [...wanted].sort()) {
    try {
      processed.push(await processImage(context, id, known));
    } catch (error) {
      if (!(error instanceof FokerError)) throw error;
      failed.push({ path: id, message: error.message });
    }
  }
  const removed = await withVisionLock(root, async () => {
    const entries = await commit(context, processed);
    let gone = 0;
    for (const path of [...entries.keys()].filter(under)) {
      // Pruned only when the file is gone, became a link or is now a secret path.
      const present = await inspectPath(root, path, context.secretGlobs).then(
        (found) => found.stat !== undefined,
        () => false,
      );
      if (!present && entries.delete(path)) gone++;
    }
    const index = { schema: VISION_SCHEMA, engine: VISION_ENGINE, entries: [...entries.values()] } as const;
    const next = { ...index, entries: index.entries.slice(0, 5000) };
    await writeIndex(root, next);
    // Only a full scan has seen enough to know that a record is unused.
    if (prefixes.every((p) => !p) && !previous.corrupt) await collectRecords(root, next, options.pruneNotes === true);
    return gone;
  });
  return {
    total: processed.length,
    analyzed: processed.filter((p) => !p.reused).length,
    reused: processed.filter((p) => p.reused).length,
    removed,
    truncated: found.truncated,
    rebuilt: previous.corrupt,
    ocr: options.ocr === false ? 'disabled' : context.tesseract ? 'available' : 'unavailable',
    images: processed.map((p) => p.entry),
    failed,
  };
}

export type NoteState = 'current' | 'stale' | 'none';

export interface ImageView {
  path: string;
  entry: VisionEntry;
  record: VisionRecord;
  note: NoteState;
  /** Live analysis of the requested region. */
  region?: VisionAnalysis;
}

async function ensure(context: Session, input: string): Promise<{ entry: VisionEntry; record: VisionRecord }> {
  const known = new Map((await readIndex(context.root)).index.entries.map((entry) => [entry.path, entry]));
  const processed = await processImage(context, input, known);
  return withVisionLock(context.root, async () => {
    const entries = await commit(context, [processed]);
    await writeIndex(context.root, {
      schema: VISION_SCHEMA,
      engine: VISION_ENGINE,
      entries: [...entries.values()].slice(0, 5000),
    });
    const entry = entries.get(processed.entry.path) as VisionEntry;
    const record = await readRecord(context.root, entry.hash);
    if (!record) throw new FokerError('FKR-INT-001', `${entry.path}: the visual record could not be stored`);
    return { entry, record };
  });
}

/**
 * Records on disk are data that a project can carry: every free string is cleaned and redacted again before it
 * is shown. The rest of the record is constrained by the schema.
 */
function sanitizeRecord(record: VisionRecord, redact: Redactor | undefined): VisionRecord {
  const clean = (text: string, max = 4000) => cleanText(text, max, redact).text;
  const line = (text: string) => clean(text, 64).replace(/\n/g, ' ');
  const svg = record.svg;
  return {
    ...record,
    ocr: { ...record.ocr, text: clean(record.ocr.text) },
    notes: record.notes.map((n) => ({ ...n, text: clean(n.text) })) as VisionRecord['notes'],
    ...(svg
      ? {
          svg: {
            ...svg,
            text: clean(svg.text),
            colors: svg.colors.map((c) => ({ ...c, value: line(c.value) })) as typeof svg.colors,
            elements: svg.elements.map((e) => ({ ...e, name: line(e.name) })) as typeof svg.elements,
            ...(svg.viewBox ? { viewBox: line(svg.viewBox) } : {}),
            ...(svg.width ? { width: line(svg.width) } : {}),
            ...(svg.height ? { height: line(svg.height) } : {}),
          },
        }
      : {}),
  };
}

/** Record of one image (analysed now if needed) and whether it has a current note. */
export async function showImage(
  root: string,
  input: string,
  options: VisionOptions & { region?: VisionRegion } = {},
): Promise<ImageView> {
  const context = await session(root, options);
  const { entry, record } = await ensure(context, input);
  const note: NoteState = record.notes.length ? 'current' : entry.notedHash ? 'stale' : 'none';
  const safe = sanitizeRecord(record, options.redact);
  const view: ImageView = {
    path: entry.path,
    entry: { ...entry, ...classify(entry.path, safe.analysis) },
    record: safe,
    note,
  };
  if (options.region) {
    if (record.kind === 'svg') throw new FokerError('FKR-INP-001', '--region applies to raster images');
    const { bytes } = await readImage(root, entry.path, context.secretGlobs);
    view.region = (await analyzeImage(bytes, { region: options.region, blocks: 32 })) as VisionAnalysis;
  }
  return view;
}

export interface NoteInput {
  kind: NoteKind;
  text: string;
  host: string;
  region?: VisionRegion;
}

/** Stores what a host saw in an image, bound to its content hash, so that other hosts reuse it. */
export async function addNote(
  root: string,
  input: string,
  note: NoteInput,
  options: VisionOptions = {},
): Promise<{ path: string; hash: string; note: VisionNote; notes: number }> {
  if (!NOTE_KINDS.includes(note.kind)) throw new FokerError('FKR-INP-001', `kind: one of ${NOTE_KINDS.join(', ')}`);
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(note.host))
    throw new FokerError('FKR-INP-001', 'host: lower-case name of at most 40 characters');
  const clean = cleanText(note.text, MAX_NOTE_CHARS, options.redact);
  if (!clean.text) throw new FokerError('FKR-INP-001', 'The note text is empty');
  if (clean.truncated) throw new FokerError('FKR-INP-001', `The note exceeds ${MAX_NOTE_CHARS} characters`);
  const context = await session(root, { ...options, ocr: false });
  const { entry } = await ensure(context, input);
  const stored: VisionNote = {
    kind: note.kind,
    text: clean.text,
    host: note.host,
    path: entry.path,
    ...(note.region ? { region: note.region } : {}),
    at: new Date().toISOString(),
    redacted: clean.redacted,
    untrusted: true,
  };
  const count = await withVisionLock(root, async () => {
    const record = await readRecord(root, entry.hash);
    if (!record) throw new FokerError('FKR-INT-001', `${entry.path}: missing visual record`);
    // One note per kind, host and region: a newer observation replaces the older one.
    const key = (n: VisionNote) => `${n.kind}\n${n.host}\n${JSON.stringify(n.region ?? null)}`;
    const notes = [...record.notes.filter((n) => key(n) !== key(stored)), stored].slice(-MAX_NOTES);
    await writeRecord(root, { ...record, notes: notes as VisionRecord['notes'] });
    const { index } = await readIndex(root);
    const target = index.entries.find((e) => e.path === entry.path);
    if (target) {
      target.notedHash = entry.hash;
      await writeIndex(root, index);
    }
    return notes.length;
  });
  return { path: entry.path, hash: entry.hash, note: stored, notes: count };
}

/** Indexed images. Reads only the index. */
export async function listImages(root: string): Promise<{ images: VisionEntry[]; corrupt: boolean }> {
  const { index, corrupt } = await readIndex(root);
  return { images: index.entries, corrupt };
}

export interface ComparisonReport extends Omit<ImageComparison, 'diffPng'> {
  referencePath: string;
  actualPath: string;
  threshold: number;
  passed: boolean;
  diffPath?: string;
}

/** Where the diff image may be written: a new PNG, or anything under `.foker/vision/`. */
async function diffTarget(context: Session, output: string, inputs: string[]): Promise<string> {
  const id = projectId(context.root, output);
  const bad = (why: string) => new FokerError('FKR-POL-001', `${id}: ${why}`);
  if (!/\.png$/i.test(id)) throw new FokerError('FKR-INP-001', '--diff must be a .png file');
  if (inputs.includes(id)) throw bad('the compared images are never modified');
  const own = id.startsWith(`${VISION_DIR}/`);
  if (!own && matchGlobs(id, context.protectedPaths)) throw bad('protected path');
  const { stat } = await inspectPath(context.root, id, context.secretGlobs);
  if (stat && !own) throw bad('already exists; choose a new file name');
  return id;
}

/** Compares an implementation capture with its reference. Passes when sizes match and changes ≤ threshold. */
export async function compareImageFiles(
  root: string,
  reference: string,
  actual: string,
  options: { threshold?: number; tolerance?: number; diff?: string } = {},
): Promise<ComparisonReport> {
  const context = await session(root, { ocr: false });
  const a = await readImage(root, reference, context.secretGlobs);
  const b = await readImage(root, actual, context.secretGlobs);
  if ([a, b].some((f) => /\.svg$/i.test(f.id)))
    throw new FokerError('FKR-INP-001', 'compare needs raster images: export the SVG to PNG first');
  const target = options.diff ? await diffTarget(context, options.diff, [a.id, b.id]) : undefined;
  const { diffPng, ...result } = await compareImages(a.bytes, b.bytes, {
    ...(options.tolerance !== undefined ? { tolerance: options.tolerance } : {}),
    diff: target !== undefined,
  });
  if (target && diffPng) await writeFileAtomic(root, target, diffPng);
  const threshold = options.threshold ?? 0;
  return {
    ...result,
    referencePath: a.id,
    actualPath: b.id,
    threshold,
    passed: !result.sizeMismatch && result.referenceFrames === result.actualFrames && result.changedRatio <= threshold,
    ...(target ? { diffPath: target } : {}),
  };
}
