import { resolve } from 'node:path';
import { type MessageLanguage, redact } from '@foker/autofoker';
import { estimateTokens, FokerError } from '@foker/core';
import {
  addNote,
  compareImageFiles,
  DETAIL_LEVELS,
  type DetailLevel,
  designColors,
  imageData,
  levelEstimates,
  listImages,
  NOTE_KINDS,
  type NoteKind,
  PURPOSES,
  type Purpose,
  printable,
  renderImage,
  scanImages,
  showImage,
  visionMessage,
} from '@foker/engine';
import { type Command, type Context, flag, type Result } from '../types.js';
import { applyUiLanguage } from './ui-language.js';

const MESSAGES = {
  scan: {
    es: 'Imágenes: {total} (analizadas {analyzed}, reutilizadas {reused}, retiradas {removed}). OCR: {ocr}.',
    en: 'Images: {total} (analyzed {analyzed}, reused {reused}, removed {removed}). OCR: {ocr}.',
  },
  truncated: {
    es: 'Aviso: se alcanzó el límite de archivos; faltan imágenes por indexar.',
    en: 'Warning: the file limit was reached; some images are not indexed.',
  },
  failed: { es: 'No procesadas:', en: 'Not processed:' },
  empty: {
    es: 'No hay imágenes indexadas. Ejecuta: foker vision scan',
    en: 'No images indexed. Run: foker vision scan',
  },
  corrupt: {
    es: 'El índice visual no es válido; se reconstruye con: foker vision scan',
    en: 'The visual index is invalid; rebuild it with: foker vision scan',
  },
  noted: { es: 'Nota guardada para {path} ({kind}, {host}).', en: 'Note stored for {path} ({kind}, {host}).' },
  passed: { es: 'Comparación superada', en: 'Comparison passed' },
  failedCompare: { es: 'Comparación NO superada', en: 'Comparison FAILED' },
  usage: { es: 'Uso: {usage}', en: 'Usage: {usage}' },
  rebuilt: {
    es: 'El índice no era válido: se ha vuelto a escanear todo. Las notas se conservan.',
    en: 'The index was invalid: everything was scanned again. Notes are kept.',
  },
  skippedRecord: {
    es: 'Aviso: {path} no es un archivo; se ignora.',
    en: 'Warning: {path} is not a file; it is ignored.',
  },
  sensitive: { es: 'sensible', en: 'sensitive' },
  size: { es: 'tamaño', en: 'size' },
  mismatch: { es: 'distinto', en: 'mismatch' },
  changed: {
    es: 'cambiado: {changed}% (umbral {threshold}%); diferencia media {mean}; distancia dhash {dhash}',
    en: 'changed: {changed}% (threshold {threshold}%); mean delta {mean}; dhash distance {dhash}',
  },
  region: { es: 'región', en: 'region' },
  diff: { es: 'diferencias', en: 'diff' },
  footer: {
    es: '~{tokens} tokens (estimado; brief {brief}, standard {standard}, full {full})',
    en: '~{tokens} tokens (estimated; brief {brief}, standard {standard}, full {full})',
  },
  badRegion: { es: '--region: x,y,ancho,alto', en: '--region: x,y,width,height' },
  badInteger: { es: '--{name}: entero entre 0 y {max}', en: '--{name}: integer between 0 and {max}' },
  badNumber: { es: '--{name}: número entre 0 y {max}', en: '--{name}: number between 0 and {max}' },
  frames: {
    es: 'fotogramas: {a} / {b} (solo se compara el primero)',
    en: 'frames: {a} / {b} (only the first one is compared)',
  },
} satisfies Record<string, Record<MessageLanguage, string>>;

type Say = (key: keyof typeof MESSAGES, values?: Record<string, string | number>) => string;

const speaker =
  (language: MessageLanguage): Say =>
  (key, values = {}) =>
    MESSAGES[key][language].replace(/\{(\w+)\}/g, (all, name: string) => String(values[name] ?? all));

const text = (ctx: Context, name: string): string => {
  const value = ctx.flags[name];
  if (Array.isArray(value)) return value[value.length - 1] ?? '';
  return typeof value === 'string' ? value : '';
};
const bad = (message: string): never => {
  throw new FokerError('FKR-INP-001', message);
};
const ok = (data: unknown, human: string, exitCode = 0): Result => ({ data, warnings: [], exitCode, human });

function oneOf<T extends string>(value: string, allowed: readonly T[], name: string): T | undefined {
  if (!value) return undefined;
  return allowed.includes(value as T) ? (value as T) : bad(`--${name}: ${allowed.join(', ')}`);
}

function region(value: string, say: Say) {
  if (!value) return undefined;
  const parts = /^(\d{1,5}),(\d{1,5}),(\d{1,5}),(\d{1,5})$/.exec(value);
  if (!parts) return bad(say('badRegion'));
  const [x, y, width, height] = parts.slice(1).map(Number) as [number, number, number, number];
  return { x, y, width, height };
}

function number(ctx: Context, say: Say, name: string, max: number, integer: boolean): number | undefined {
  const raw = text(ctx, name);
  if (!raw) return undefined;
  const value = Number(raw);
  if (!/^\d{1,3}(\.\d{1,6})?$/.test(raw) || value > max || (integer && !Number.isInteger(value)))
    return bad(say(integer ? 'badInteger' : 'badNumber', { name, max }));
  return value;
}

/** Paths are relative to where the person is, not to the project root found above it. */
const absolute = (ctx: Context, path: string) => resolve(ctx.flags['cwd'] ? ctx.cwd : process.cwd(), path);

type Run = (ctx: Context, root: string, say: Say, language: MessageLanguage) => Promise<Result>;

function command(
  name: string,
  description: string,
  usage: string,
  flags: ReturnType<typeof flag>[],
  [minArgs, maxArgs]: [number, number],
  run: Run,
): Command {
  return {
    name: `vision ${name}`,
    description,
    flags,
    maxArgs,
    async run(ctx) {
      const root = resolve(ctx.cwd);
      const language = await applyUiLanguage(root);
      const say = speaker(language);
      if (ctx.args.length < minArgs || ctx.args.length > maxArgs) return bad(say('usage', { usage }));
      try {
        return await run(ctx, root, say, language);
      } catch (error) {
        // Messages carry file names, which can hold terminal escape sequences.
        if (error instanceof Error) error.message = printable(visionMessage(error, language));
        throw error;
      }
    },
  };
}

const options = (ctx: Context) => ({ redact, env: ctx.env, ocr: !ctx.flags['no-ocr'] });
const noOcr = flag('no-ocr', 'boolean', 'No ejecutar OCR (tesseract local)');

const scan = command(
  'scan',
  'Indexa las imágenes del proyecto (local, incremental, sin modificarlas)',
  'foker vision scan [rutas...] [--no-ocr] [--prune-notes]',
  [noOcr, flag('prune-notes', 'boolean', 'Borrar también las notas de imágenes que ya no existen (escaneo completo)')],
  [0, 64],
  async (ctx, root, say, language) => {
    const paths = ctx.args.map((p) => absolute(ctx, p)).filter((p) => p !== root);
    const report = await scanImages(root, ctx.args.length === paths.length ? paths : [], {
      ...options(ctx),
      language,
      pruneNotes: ctx.flags['prune-notes'] === true,
    });
    const { total, analyzed, reused, removed, ocr } = report;
    const lines = [say('scan', { total, analyzed, reused, removed, ocr })];
    for (const image of report.images)
      lines.push(
        `  ${printable(image.path)} [${image.category}]${image.sensitive.length ? ` ${say('sensitive')}: ${image.sensitive.join(', ')}` : ''}`,
      );
    if (report.rebuilt) lines.push(say('rebuilt'));
    lines.push(...report.skippedRecords.map((path) => say('skippedRecord', { path: printable(path) })));
    if (report.truncated) lines.push(say('truncated'));
    if (report.failed.length)
      lines.push(say('failed'), ...report.failed.map((f) => `  ${printable(f.path)}: ${printable(f.message)}`));
    return ok(report, `${lines.join('\n')}\n`);
  },
);

const show = command(
  'show',
  'Describe una imagen en texto compacto (colores, bloques, texto, notas)',
  'foker vision show <imagen> [--detail brief|standard|full] [--region x,y,w,h] [--for design|frontend|qa|accessibility|brand]',
  [
    flag('detail', 'string', `Nivel: ${DETAIL_LEVELS.join(', ')} (por defecto standard)`),
    flag('region', 'string', 'Analizar solo la región x,y,ancho,alto (píxeles)'),
    flag('for', 'string', `Adaptar a: ${PURPOSES.join(', ')}`),
    noOcr,
  ],
  [1, 1],
  async (ctx, root, say, language) => {
    const detail: DetailLevel = oneOf(text(ctx, 'detail'), DETAIL_LEVELS, 'detail') ?? 'standard';
    const purpose: Purpose | undefined = oneOf(text(ctx, 'for'), PURPOSES, 'for');
    const wanted = region(text(ctx, 'region'), say);
    const view = await showImage(root, absolute(ctx, ctx.args[0] as string), {
      ...options(ctx),
      ...(wanted ? { region: wanted } : {}),
    });
    const rendering = {
      language,
      ...(purpose ? { purpose } : {}),
      ...(purpose === 'brand' || purpose === 'design' ? { tokens: await designColors(root) } : {}),
    };
    const body = renderImage(view, { ...rendering, detail });
    const estimates = levelEstimates(view, rendering);
    const footer = say('footer', { tokens: estimateTokens(body), ...estimates });
    return ok(
      { ...imageData(view, detail), for: purpose ?? null, estimated_tokens: estimates },
      `${body}\n${footer}\n`,
    );
  },
);

const note = command(
  'note',
  'Guarda lo que un agente vio en una imagen, para que otro lo reutilice sin volver a mirarla',
  'foker vision note <imagen> --kind ui|diagram|brand|qa|a11y --text "..." --host <anfitrión> [--region x,y,w,h]',
  [
    flag('kind', 'string', `Tipo: ${NOTE_KINDS.join(', ')}`),
    flag('text', 'string', 'Observación (máximo 2000 caracteres; los secretos se redactan)'),
    flag('host', 'string', 'Anfitrión que la escribe: claude-code, codex, gemini...'),
    flag('region', 'string', 'Región descrita x,y,ancho,alto'),
  ],
  [1, 1],
  async (ctx, root, say) => {
    const kind: NoteKind = oneOf(text(ctx, 'kind'), NOTE_KINDS, 'kind') ?? bad(`--kind: ${NOTE_KINDS.join(', ')}`);
    const where = region(text(ctx, 'region'), say);
    const stored = await addNote(
      root,
      absolute(ctx, ctx.args[0] as string),
      { kind, text: text(ctx, 'text'), host: text(ctx, 'host'), ...(where ? { region: where } : {}) },
      options(ctx),
    );
    return ok(stored, `${say('noted', { path: printable(stored.path), kind, host: stored.note.host })}\n`);
  },
);

const compare = command(
  'compare',
  'Compara una captura con su referencia (código 1 si supera el umbral)',
  'foker vision compare <referencia> <actual> [--threshold 0.01] [--tolerance 16] [--diff salida.png]',
  [
    flag('threshold', 'string', 'Fracción máxima de píxeles distintos, 0-1 (por defecto 0)'),
    flag('tolerance', 'string', 'Diferencia por canal que se ignora, 0-255 (por defecto 16)'),
    flag('diff', 'string', 'Escribir un PNG con las diferencias (archivo nuevo o bajo .foker/vision/)'),
  ],
  [2, 2],
  async (ctx, root, say) => {
    const threshold = number(ctx, say, 'threshold', 1, false);
    const tolerance = number(ctx, say, 'tolerance', 255, true);
    const diff = text(ctx, 'diff');
    const report = await compareImageFiles(
      root,
      absolute(ctx, ctx.args[0] as string),
      absolute(ctx, ctx.args[1] as string),
      {
        ...(threshold !== undefined ? { threshold } : {}),
        ...(tolerance !== undefined ? { tolerance } : {}),
        ...(diff ? { diff: absolute(ctx, diff) } : {}),
      },
    );
    const size = (s: { width: number; height: number }) => `${s.width}x${s.height}`;
    const lines = [
      `${say(report.passed ? 'passed' : 'failedCompare')}: ${printable(report.referencePath)} ↔ ${printable(report.actualPath)}`,
      `${say('size')}: ${size(report.reference)} / ${size(report.actual)}${report.sizeMismatch ? ` (${say('mismatch')})` : ''}`,
      say('changed', {
        changed: (report.changedRatio * 100).toFixed(2),
        threshold: (report.threshold * 100).toFixed(2),
        mean: report.meanDelta,
        dhash: report.dhashDistance,
      }),
      ...(report.referenceFrames !== report.actualFrames
        ? [say('frames', { a: report.referenceFrames, b: report.actualFrames })]
        : []),
      ...report.regions.slice(0, 8).map((r) => `  ${say('region')} ${r.x},${r.y} ${r.width}x${r.height}`),
      ...(report.diffPath ? [`${say('diff')}: ${printable(report.diffPath)}`] : []),
    ];
    return ok(report, `${lines.join('\n')}\n`, report.passed ? 0 : 1);
  },
);

const list = command(
  'list',
  'Lista las imágenes indexadas',
  'foker vision list',
  [],
  [0, 0],
  async (_ctx, root, say) => {
    const { images, corrupt } = await listImages(root);
    const lines = images.map(
      (i) =>
        `${printable(i.path)} [${i.category}]${i.sensitive.length ? ` ${say('sensitive')}: ${i.sensitive.join(', ')}` : ''}`,
    );
    const human = corrupt ? say('corrupt') : lines.length ? lines.join('\n') : say('empty');
    return ok({ images, corrupt }, `${human}\n`);
  },
);

export const visionCommands: Command[] = [scan, show, note, compare, list];
