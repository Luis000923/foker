import { readFileSync } from 'node:fs';
import { words } from './text.js';

/**
 * Chooses included skills from the words of a request (ADR-063): one linear classifier per skill over TF-IDF of
 * words, word pairs and pieces of words. The weights are learnt by `scripts/train-prompt-skills.ts` from labelled
 * requests in Spanish and English; nothing here names a skill or a subject. Local, no dependency and no network.
 */
export interface SkillModel {
  skills: string[];
  bias: Float64Array;
  /** Lowest probability that selects a skill. */
  threshold: number;
  /** A skill also needs this share of the best probability of the same request. */
  share: number;
  /** Probability from which a choice is not marked as weak. */
  confident: number;
  /** Sorted hashes of the known features, their IDF and where the weights of each one start. */
  hashes: Uint32Array;
  idf: Float32Array;
  starts: Uint32Array;
  /** Weights other than zero: the skill and the value, in units of `unit`. */
  columns: Uint8Array;
  weights: Int8Array;
  unit: number;
}

/** FNV-1a over UTF-16 units. A collision joins two features, which costs less than shipping their text. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

export interface Feature {
  /** Times it appears. */
  count: number;
  /** Words and pairs are normalised apart from the pieces of words. */
  piece: boolean;
  /** Word it was read from, for the reason that is shown. */
  word: string;
}

const PIECE_LENGTHS = [3, 4, 5];
/** Longer requests say nothing more about the skills they need, and time stays bounded. */
const MAX_WORDS = 600;

export function features(text: string): Map<number, Feature> {
  const found = new Map<number, Feature>();
  const add = (key: string, piece: boolean, word: string) => {
    const id = hash(key);
    const known = found.get(id);
    if (known) known.count++;
    else found.set(id, { count: 1, piece, word });
  };
  const list = words(text).slice(0, MAX_WORDS);
  for (const [i, word] of list.entries()) {
    add(`w ${word}`, false, word);
    const next = list[i + 1];
    if (next !== undefined) add(`w ${word} ${next}`, false, `${word} ${next}`);
    // How it starts tells an order ("export the list") from a report ("export stopped working").
    if (i === 0) add(`s ${word}`, false, word);
    if (i === 1) add(`s ${list[0]} ${word}`, false, word);
    const padded = ` ${word.slice(0, 60)} `;
    for (const n of PIECE_LENGTHS) {
      for (let at = 0; at + n <= padded.length; at++) add(`c${padded.slice(at, at + n)}`, true, word);
      if (padded.length <= n) break;
    }
  }
  return found;
}

/** Position of a hash among the known ones, or -1. */
function find(hashes: Uint32Array, wanted: number): number {
  let low = 0;
  let high = hashes.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const value = hashes[middle] as number;
    if (value === wanted) return middle;
    if (value < wanted) low = middle + 1;
    else high = middle - 1;
  }
  return -1;
}

/** Known features of a text with their weight; words and pieces each have length one. */
export function vector(text: string, model: Pick<SkillModel, 'hashes' | 'idf'>) {
  const out: { at: number; value: number; piece: boolean; word: string }[] = [];
  const squares = [0, 0];
  for (const [id, { count, piece, word }] of features(text)) {
    const at = find(model.hashes, id);
    if (at < 0) continue;
    const value = (1 + Math.log(count)) * (model.idf[at] as number);
    squares[Number(piece)] = (squares[Number(piece)] as number) + value * value;
    out.push({ at, value, piece, word });
  }
  for (const f of out) f.value /= Math.sqrt(squares[Number(f.piece)] as number);
  return out;
}

/** Features with a lower IDF are in more than one of every 25 requests: they explain nothing to a person. */
const COMMON = Math.log(25) + 1;

export interface Prediction {
  name: string;
  /** Between 0 and 1. It orders the skills; it is not calibrated as a real frequency. */
  probability: number;
  /** Words of the request that weighed most in favour. */
  because: string[];
}

/** Every skill of the model with its probability, highest first. None for a text without a single known word. */
export function predict(text: string, model: SkillModel): Prediction[] {
  const known = vector(text, model);
  if (known.every((f) => f.piece)) return [];
  const totals = Float64Array.from(model.bias);
  const support = model.skills.map(() => new Map<string, number>());
  for (const { at, value, piece, word } of known) {
    for (let i = model.starts[at] as number; i < (model.starts[at + 1] as number); i++) {
      const skill = model.columns[i] as number;
      const points = (model.weights[i] as number) * model.unit * value;
      totals[skill] = (totals[skill] as number) + points;
      // A pair is credited to its words, so that the reason names words of the request.
      if (points <= 0 || (model.idf[at] as number) < COMMON) continue;
      const credited = piece ? [word] : word.split(' ');
      for (const w of credited) support[skill]?.set(w, (support[skill]?.get(w) ?? 0) + points / credited.length);
    }
  }
  return model.skills
    .map((name, i) => ({
      name,
      probability: 1 / (1 + Math.exp(-(totals[i] as number))),
      because: [...(support[i] ?? [])]
        .filter(([w]) => w.length > 3)
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, 2)
        .map(([w]) => w),
    }))
    .sort((a, b) => b.probability - a.probability || (a.name < b.name ? -1 : 1));
}

/** The skills that pass both thresholds; none when nothing is likely enough. */
export function choose(
  predictions: readonly Prediction[],
  model: Pick<SkillModel, 'threshold' | 'share'>,
  max: number,
) {
  const best = predictions[0]?.probability ?? 0;
  return predictions.slice(0, max).filter((p) => p.probability >= Math.max(model.threshold, model.share * best));
}

interface Header {
  format: 1;
  skills: string[];
  bias: number[];
  threshold: number;
  share: number;
  confident: number;
  unit: number;
  features: number;
  weights: number;
}

/**
 * One line of JSON, then little-endian arrays: hashes (u32), IDF (f32), weights per feature (u8), skills (u8) and
 * values (i8).
 */
export function encodeModel(model: SkillModel): Buffer {
  const n = model.hashes.length;
  const header: Header = {
    format: 1,
    skills: model.skills,
    bias: [...model.bias],
    threshold: model.threshold,
    share: model.share,
    confident: model.confident,
    unit: model.unit,
    features: n,
    weights: model.weights.length,
  };
  const numbers = Buffer.alloc(n * 9);
  for (let i = 0; i < n; i++) {
    numbers.writeUInt32LE(model.hashes[i] as number, i * 4);
    numbers.writeFloatLE(model.idf[i] as number, n * 4 + i * 4);
    numbers.writeUInt8((model.starts[i + 1] as number) - (model.starts[i] as number), n * 8 + i);
  }
  const { columns, weights } = model;
  return Buffer.concat([
    Buffer.from(`${JSON.stringify(header)}\n`),
    numbers,
    columns,
    Buffer.from(weights.buffer, weights.byteOffset, weights.length),
  ]);
}

export function decodeModel(data: Buffer): SkillModel {
  const end = data.indexOf(10);
  const header = JSON.parse(data.toString('utf8', 0, end)) as Header;
  const { features: n, weights: m } = header;
  const at = end + 1;
  if (header.format !== 1 || data.length !== at + n * 9 + m * 2) throw new Error('unreadable skill model');
  const hashes = new Uint32Array(n);
  const idf = new Float32Array(n);
  const starts = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) {
    hashes[i] = data.readUInt32LE(at + i * 4);
    idf[i] = data.readFloatLE(at + n * 4 + i * 4);
    starts[i + 1] = (starts[i] as number) + data.readUInt8(at + n * 8 + i);
  }
  const columns = new Uint8Array(data.subarray(at + n * 9, at + n * 9 + m));
  const weights = new Int8Array(new Uint8Array(data.subarray(at + n * 9 + m)).buffer);
  return { ...header, bias: Float64Array.from(header.bias), hashes, idf, starts, columns, weights };
}

let shipped: SkillModel | undefined;
/** The model of this package, read on first use. */
export function skillModel(): SkillModel {
  shipped ??= decodeModel(readFileSync(new URL('../../model/skills.bin', import.meta.url)));
  return shipped;
}
