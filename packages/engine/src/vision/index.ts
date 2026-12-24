/** Foker Vision Engine (ADR-060): scan, show, note and compare project images, locally and without models. */
import { analyzeImage, compareImages, FokerError, hashBytes, type ImageComparison, matchGlobs } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import type { VisionAnalysis, VisionEntry, VisionIndex, VisionNote, VisionRecord, VisionRegion } from '@foker/schemas';
import { loadConfig } from '../config.js';
import { writeFileAtomic } from '../requirements/index.js';
import { classify } from './classify.js';
import { discoverImages } from './discover.js';
import { type FileStat, IMAGE_EXTENSIONS, inspectPath, projectId, readImage } from './files.js';
import { type VisionLanguage, visionError, visionMessage } from './messages.js';
import { findTesseract, noOcr, runOcr } from './ocr.js';
import {
  collectRecords,
  listRecords,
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
  /** Language of the error messages listed in a scan report. */
  language?: VisionLanguage;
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
  /** Same file as indexed: nothing about it changes and its record is not read. */
  untouched: boolean;
  /** The record of this content has notes. */
  noted: boolean;
}

/** A raster image whose text could still be read once `tesseract` works. A failure is retried too. */
const ocrPending = (record: VisionRecord) =>
  record.kind === 'raster' && ['unavailable', 'skipped', 'failed'].includes(record.ocr.status);

/** `true` when a cached record can answer for this run without recomputing it. */
function current(record: VisionRecord | undefined, context: Session): record is VisionRecord {
  if (!record || record.engine !== VISION_ENGINE) return false;
  return !(ocrPending(record) && context.tesseract);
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
  const pending = ocrPending(record) ? { ocrPending: true } : {};
  return { path: id, hash: record.hash, ...stat, ...classify(id, record.analysis), sensitive, ...pending };
}

/** Looks an image up in the cache (size, modification and change times first, then content hash) and analyses it when needed. */
async function processImage(
  context: Session,
  input: string,
  known: Map<string, VisionEntry>,
  hasRecord: (hash: string) => Promise<boolean>,
): Promise<Processed> {
  const { id, stat } = await inspectPath(context.root, input, context.secretGlobs);
  const previous = known.get(id);
  const untouched =
    stat &&
    previous &&
    previous.size === stat.size &&
    previous.mtimeMs === stat.mtimeMs &&
    previous.ctimeMs === stat.ctimeMs;
  if (untouched && !(previous.ocrPending && context.tesseract) && (await hasRecord(previous.hash)))
    return { entry: previous, record: undefined, reused: true, untouched: true, noted: false };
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
    untouched: false,
    noted: record.notes.length > 0,
  };
}

/** Merges processed images into the index. Records are read only for new or changed images. Run under the lock. */
async function commit(context: Session, processed: Processed[]): Promise<VisionIndex> {
  const { index, lost } = await readIndex(context.root);
  const entries = new Map(index.entries.map((entry) => [entry.path, entry]));
  // The note of each path, kept even while the image is gone. Rebuilt from the records when the index is lost.
  const noted = lost ? await notedPaths(context.root) : new Map(index.noted.map((n) => [n.path, n.hash]));
  for (const { entry, record, untouched, noted: hasNotes } of processed) {
    if (untouched) {
      if (!entries.has(entry.path)) entries.set(entry.path, entry);
      continue;
    }
    let notes = hasNotes;
    if (record) {
      const stored = await readRecord(context.root, record.hash);
      notes = (stored?.notes ?? record.notes).length > 0;
      await writeRecord(context.root, { ...record, notes: stored?.notes ?? record.notes });
    }
    const previous = entries.get(entry.path);
    if (previous && previous.hash !== entry.hash && (await readRecord(context.root, previous.hash))?.notes.length)
      noted.set(entry.path, previous.hash);
    if (notes) noted.set(entry.path, entry.hash);
    const { notedHash: _, ...next } = entry;
    const notedHash = noted.get(entry.path);
    entries.set(entry.path, { ...next, ...(notedHash ? { notedHash } : {}) });
  }
  return toIndex(entries, noted);
}

function toIndex(entries: Map<string, VisionEntry>, noted: Map<string, string>): VisionIndex {
  return {
    schema: VISION_SCHEMA,
    engine: VISION_ENGINE,
    entries: [...entries.values()].slice(0, 5000),
    noted: [...noted].map(([path, hash]) => ({ path, hash })).slice(-5000),
  };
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
  /** Record paths that are a link or a directory: left as they are. */
  skippedRecords: string[];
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
  const known = knownEntries(previous.index);
  const records = await listRecords(root);
  const hashes = new Set(records.hashes);
  const processed: Processed[] = [];
  const failed: ScanReport['failed'] = [];
  for (const id of [...wanted].sort()) {
    try {
      processed.push(await processImage(context, id, known, async (hash) => hashes.has(hash)));
    } catch (error) {
      if (!(error instanceof FokerError)) throw error;
      failed.push({ path: id, message: visionMessage(error, options.language) });
    }
  }
  const removed = await withVisionLock(root, async () => {
    const merged = await commit(context, processed);
    const entries = new Map(merged.entries.map((entry) => [entry.path, entry]));
    let gone = 0;
    for (const path of [...entries.keys()].filter(under)) {
      // Pruned only when the file is gone, became a link or is now a secret path.
      const present = await inspectPath(root, path, context.secretGlobs).then(
        (found) => found.stat !== undefined,
        () => false,
      );
      if (!present && entries.delete(path)) gone++;
    }
    const noted = new Map(merged.noted.map((n) => [n.path, n.hash]));
    // Pruning notes also forgets which paths had them.
    if (options.pruneNotes)
      for (const path of [...noted.keys()].filter(under)) if (!entries.has(path)) noted.delete(path);
    const next = toIndex(entries, noted);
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
    skippedRecords: records.skipped,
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

/** Indexed entries that can be reused without reading their records. */
const knownEntries = (index: VisionIndex) =>
  new Map(index.engine === VISION_ENGINE ? index.entries.map((entry) => [entry.path, entry]) : []);

async function ensure(context: Session, input: string): Promise<{ entry: VisionEntry; record: VisionRecord }> {
  const known = knownEntries((await readIndex(context.root)).index);
  const processed = await processImage(context, input, known, async (hash) =>
    current(await readRecord(context.root, hash), context),
  );
  return withVisionLock(context.root, async () => {
    const index = await commit(context, [processed]);
    await writeIndex(context.root, index);
    const entry = index.entries.find((e) => e.path === processed.entry.path);
    const record = entry && (await readRecord(context.root, entry.hash));
    if (!entry || !record)
      throw visionError(
        'FKR-INT-001',
        `${processed.entry.path}: the visual record could not be stored`,
        `${processed.entry.path}: no se pudo guardar el registro visual`,
      );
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
    if (record.kind === 'svg')
      throw visionError(
        'FKR-INP-001',
        '--region applies to raster images',
        '--region solo sirve para imágenes rasterizadas',
      );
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
  if (!NOTE_KINDS.includes(note.kind))
    throw visionError('FKR-INP-001', `kind: one of ${NOTE_KINDS.join(', ')}`, `kind: uno de ${NOTE_KINDS.join(', ')}`);
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(note.host))
    throw visionError(
      'FKR-INP-001',
      'host: lower-case name of at most 40 characters',
      'host: nombre en minúsculas de 40 caracteres como máximo',
    );
  const clean = cleanText(note.text, MAX_NOTE_CHARS, options.redact);
  if (!clean.text) throw visionError('FKR-INP-001', 'The note text is empty', 'El texto de la nota está vacío');
  if (clean.truncated)
    throw visionError(
      'FKR-INP-001',
      `The note exceeds ${MAX_NOTE_CHARS} characters`,
      `La nota supera los ${MAX_NOTE_CHARS} caracteres`,
    );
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
    if (!record)
      throw visionError(
        'FKR-INT-001',
        `${entry.path}: missing visual record`,
        `${entry.path}: falta el registro visual`,
      );
    // One note per kind, host and region: a newer observation replaces the older one.
    const key = (n: VisionNote) => `${n.kind}\n${n.host}\n${JSON.stringify(n.region ?? null)}`;
    const notes = [...record.notes.filter((n) => key(n) !== key(stored)), stored].slice(-MAX_NOTES);
    await writeRecord(root, { ...record, notes: notes as VisionRecord['notes'] });
    const { index } = await readIndex(root);
    const target = index.entries.find((e) => e.path === entry.path);
    if (target) {
      target.notedHash = entry.hash;
      index.noted = [...index.noted.filter((n) => n.path !== entry.path), { path: entry.path, hash: entry.hash }].slice(
        -5000,
      ) as VisionIndex['noted'];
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
  const bad = (en: string, es: string) => visionError('FKR-POL-001', `${id}: ${en}`, `${id}: ${es}`);
  if (!/\.png$/i.test(id))
    throw visionError('FKR-INP-001', '--diff must be a .png file', '--diff debe ser un archivo .png');
  if (inputs.includes(id))
    throw bad('the compared images are never modified', 'las imágenes comparadas nunca se modifican');
  const own = id.startsWith(`${VISION_DIR}/`);
  if (!own && matchGlobs(id, context.protectedPaths)) throw bad('protected path', 'ruta protegida');
  const { stat } = await inspectPath(context.root, id, context.secretGlobs);
  if (stat && !own) throw bad('already exists; choose a new file name', 'ya existe; elige un nombre nuevo');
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
    throw visionError(
      'FKR-INP-001',
      'compare needs raster images: export the SVG to PNG first',
      'compare necesita imágenes rasterizadas: exporta antes el SVG a PNG',
    );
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
export { type VisionLanguage, visionMessage } from './messages.js';
