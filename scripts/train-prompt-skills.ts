// Trains the skill classifier of `foker prompt` (ADR-063) from the labelled requests in bench/prompt/train/.
// Deterministic, local and without dependencies. The final evaluation sets are never read here.
//   node scripts/train-prompt-skills.ts                 writes packages/autofoker/model/skills.bin
//   node scripts/train-prompt-skills.ts --out FILE      writes somewhere else
//   node scripts/train-prompt-skills.ts --without a,b   leaves those sets out (to measure on them)
//   node scripts/train-prompt-skills.ts --by-author     measures each author with a model that did not see them
//   node scripts/train-prompt-skills.ts --check         trains and compares the choices with the shipped model
// Run after `pnpm build`.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { SkillModel } from '../packages/autofoker/src/prompt/classifier.ts';

// The built file, with the types of its source: type checking runs without a build.
const { choose, decodeModel, encodeModel, features, predict, vector } = (await import(
  new URL('../packages/autofoker/dist/prompt/classifier.js', import.meta.url).href
)) as typeof import('../packages/autofoker/src/prompt/classifier.ts');

interface Example {
  t: string;
  need?: string[];
  allow?: string[];
}
interface Row {
  text: string;
  need: ReadonlySet<string>;
  allow: ReadonlySet<string>;
}
/** Sparse matrix by rows. */
interface Matrix {
  starts: number[];
  columns: number[];
  values: number[];
}

const FEATURES = 45_000;
/** Inverse of the regularisation strength. */
const COST = 10;
const FOLDS = 4;
const MAX_SKILLS = 4;
/** Sets written by the same author. `published` holds sets by the author of `d`, so it is left out with it. */
const AUTHORS = [['a'], ['b'], ['c'], ['d', 'published'], ['e', 'j'], ['f'], ['g', 'k'], ['h'], ['i'], ['l']];
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export function trainingRows(without: readonly string[] = [], only?: readonly string[]): Row[] {
  const folder = here('../bench/prompt/train/');
  const seen = new Set<string>();
  return readdirSync(folder)
    .filter((file) => file.endsWith('.json') && !without.includes(file.replace('.json', '')))
    .filter((file) => !only || only.includes(file.replace('.json', '')))
    .sort()
    .flatMap((file) => JSON.parse(readFileSync(`${folder}${file}`, 'utf8')) as Example[])
    .filter(({ t }) => !seen.has(t) && seen.add(t))
    .map(({ t, need = [], allow = [] }) => ({ text: t, need: new Set(need), allow: new Set(allow) }));
}

/** Known features and their IDF. */
function vocabulary(rows: readonly Row[], keep?: ReadonlySet<number>): Pick<SkillModel, 'hashes' | 'idf'> {
  const seen = new Map<number, number>();
  for (const { text } of rows) for (const id of features(text).keys()) seen.set(id, (seen.get(id) ?? 0) + 1);
  const hashes = Uint32Array.from([...seen.keys()].filter((id) => !keep || keep.has(id))).sort();
  const idf = Float32Array.from(hashes, (id) => Math.log((1 + rows.length) / (1 + (seen.get(id) ?? 0))) + 1);
  return { hashes, idf };
}

function matrix(rows: readonly Row[], words: Pick<SkillModel, 'hashes' | 'idf'>): Matrix {
  const out: Matrix = { starts: [0], columns: [], values: [] };
  for (const { text } of rows) {
    for (const { at, value } of vector(text, words)) {
      out.columns.push(at);
      out.values.push(value);
    }
    out.starts.push(out.columns.length);
  }
  return out;
}

/**
 * Logistic regression with L2 regularisation, by dual coordinate descent (Yu, Huang and Lin, 2011). `sign` is +1 or
 * -1 per row, or 0 to leave the row out. Both classes weigh the same in total.
 */
function fit(x: Matrix, sign: readonly number[], size: number): { w: Float64Array; bias: number } {
  const used = sign.flatMap((s, i) => (s ? [i] : []));
  const positive = used.filter((i) => (sign[i] as number) > 0).length;
  const w = new Float64Array(size);
  let bias = 0;
  if (positive < 2) return { w, bias: -9 };
  const cost = (i: number) =>
    (COST * used.length) / (2 * ((sign[i] as number) > 0 ? positive : used.length - positive));
  const alpha = new Float64Array(sign.length);
  const square = new Float64Array(sign.length);
  const step = (i: number, change: number) => {
    for (let k = x.starts[i] as number; k < (x.starts[i + 1] as number); k++) {
      const c = x.columns[k] as number;
      w[c] = (w[c] as number) + change * (x.values[k] as number);
    }
    bias += change;
  };
  for (const i of used) {
    let sum = 1;
    for (let k = x.starts[i] as number; k < (x.starts[i + 1] as number); k++) sum += (x.values[k] as number) ** 2;
    square[i] = sum;
    alpha[i] = Math.min(0.001 * cost(i), 1e-8);
    step(i, (alpha[i] as number) * (sign[i] as number));
  }
  let seed = 1;
  for (let round = 0; round < 400; round++) {
    for (let i = used.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      const j = seed % (i + 1);
      [used[i], used[j]] = [used[j] as number, used[i] as number];
    }
    let largest = 0;
    for (const i of used) {
      const c = cost(i);
      const y = sign[i] as number;
      const a = square[i] as number;
      let margin = bias;
      for (let k = x.starts[i] as number; k < (x.starts[i + 1] as number); k++)
        margin += (w[x.columns[k] as number] as number) * (x.values[k] as number);
      const old = alpha[i] as number;
      // Newton steps on one variable, kept inside (0, c).
      let z = old;
      for (let n = 0; n < 50; n++) {
        const slope = a * (z - old) + y * margin + Math.log(z / (c - z));
        if (Math.abs(slope) < 1e-6) break;
        const next = z - slope / (a + c / (z * (c - z)));
        z = next <= 0 ? z / 10 : next >= c ? c - (c - z) / 10 : next;
      }
      const change = z - old;
      if (change === 0) continue;
      largest = Math.max(largest, Math.abs(change) / c);
      alpha[i] = z;
      step(i, change * y);
    }
    if (largest < 1e-3) break;
  }
  return { w, bias };
}

const signs = (rows: readonly Row[], skill: string) =>
  rows.map((r) => (r.need.has(skill) ? 1 : r.allow.has(skill) ? 0 : -1));

function train(rows: readonly Row[], skills: string[]): SkillModel {
  const every = vocabulary(rows);
  const first = matrix(rows, every);
  const strength = new Float64Array(every.hashes.length);
  for (const skill of skills) {
    const { w } = fit(first, signs(rows, skill), every.hashes.length);
    for (let i = 0; i < w.length; i++) strength[i] = Math.max(strength[i] as number, Math.abs(w[i] as number));
  }
  // Only the features that decide something are kept, and the weights are learnt again with those.
  const ranked = [...strength.keys()].sort((a, b) => (strength[b] as number) - (strength[a] as number) || a - b);
  const known = vocabulary(rows, new Set(ranked.slice(0, FEATURES).map((i) => every.hashes[i] as number)));
  const second = matrix(rows, known);
  const fitted = skills.map((skill) => fit(second, signs(rows, skill), known.hashes.length));
  let largest = 0;
  for (const { w } of fitted) for (const v of w) largest = Math.max(largest, Math.abs(v));
  const unit = largest / 127;
  const starts = new Uint32Array(known.hashes.length + 1);
  const columns: number[] = [];
  const weights: number[] = [];
  for (let i = 0; i < known.hashes.length; i++) {
    for (const [skill, { w }] of fitted.entries()) {
      const value = Math.round((w[i] as number) / unit);
      if (Math.abs(value) <= 1) continue;
      columns.push(skill);
      weights.push(value);
    }
    starts[i + 1] = columns.length;
  }
  return {
    skills,
    bias: Float64Array.from(fitted, (f) => Math.round(f.bias * 1e6) / 1e6),
    threshold: 0.5,
    share: 0,
    confident: 0.5,
    ...known,
    starts,
    columns: Uint8Array.from(columns),
    weights: Int8Array.from(weights),
    unit,
  };
}

type Scored = { row: Row; predictions: ReturnType<typeof predict> };
function measure(scored: readonly Scored[], limits: Pick<SkillModel, 'threshold' | 'share'>) {
  let right = 0;
  let chosen = 0;
  let hit = 0;
  let needed = 0;
  for (const { row, predictions } of scored) {
    const names = choose(predictions, limits, MAX_SKILLS).map((p) => p.name);
    chosen += names.length;
    right += names.filter((n) => row.need.has(n) || row.allow.has(n)).length;
    hit += names.filter((n) => row.need.has(n)).length;
    needed += row.need.size;
  }
  const precision = right / Math.max(1, chosen);
  const recall = hit / Math.max(1, needed);
  return { precision, recall, f1: (2 * precision * recall) / Math.max(1e-9, precision + recall) };
}

/** Thresholds with the best F1 on requests that the model being measured has not seen. */
function calibrate(rows: readonly Row[], skills: string[]) {
  const scored: Scored[] = [];
  for (let fold = 0; fold < FOLDS; fold++) {
    const model = train(
      rows.filter((_, i) => i % FOLDS !== fold),
      skills,
    );
    for (const [i, row] of rows.entries())
      if (i % FOLDS === fold) scored.push({ row, predictions: predict(row.text, model) });
  }
  let best = { threshold: 0.5, share: 0, f1: -1 };
  for (const share of [0, 0.3, 0.5])
    for (let t = 2; t <= 80; t++) {
      const { f1 } = measure(scored, { threshold: t / 100, share });
      if (f1 > best.f1 + 1e-6) best = { threshold: t / 100, share, f1 };
    }
  // A choice is confident from the probability at which nine out of ten were right.
  let confident = 0.95;
  for (let t = 95; t >= best.threshold * 100; t--) {
    if (measure(scored, { threshold: t / 100, share: best.share }).precision < 0.9) break;
    confident = t / 100;
  }
  return { threshold: best.threshold, share: best.share, confident };
}

function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      without: { type: 'string' },
      check: { type: 'boolean' },
      'by-author': { type: 'boolean' },
    },
  });
  const rows = trainingRows(values.without?.split(','));
  const skills = readdirSync(here('../skills/'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const row of rows)
    for (const name of [...row.need, ...row.allow])
      if (!skills.includes(name)) throw new Error(`unknown skill in the training data: ${name}`);
  if (values['by-author']) {
    const all: Scored[] = [];
    for (const author of AUTHORS) {
      const seen = trainingRows(author);
      const model = { ...train(seen, skills), ...calibrate(seen, skills) };
      const mine = author.filter((set) => set !== 'published');
      const chosen: Scored[] = trainingRows([], mine).map((row) => ({ row, predictions: predict(row.text, model) }));
      // Each model has its own thresholds: keep only what it chooses.
      for (const s of chosen) s.predictions = choose(s.predictions, model, MAX_SKILLS);
      all.push(...chosen);
      console.log(mine.join('+'), chosen.length, JSON.stringify(measure(chosen, { threshold: 0, share: 0 })));
    }
    console.log('all', all.length, JSON.stringify(measure(all, { threshold: 0, share: 0 })));
    return;
  }
  const model = { ...train(rows, skills), ...calibrate(rows, skills) };
  const shipped = here('../packages/autofoker/model/skills.bin');
  const { threshold, share, confident } = model;
  console.log(
    JSON.stringify({
      requests: rows.length,
      features: model.hashes.length,
      weights: model.weights.length,
      threshold,
      share,
      confident,
    }),
  );
  if (values.check) {
    const old = decodeModel(readFileSync(shipped));
    const names = (m: SkillModel, text: string) =>
      choose(predict(text, m), m, MAX_SKILLS)
        .map((p) => p.name)
        .join();
    const different = rows.filter((r) => names(model, r.text) !== names(old, r.text)).length;
    console.log(`${different} of ${rows.length} requests get other skills than with the shipped model`);
    // Floating point differs a little between machines.
    process.exitCode = different > rows.length / 100 ? 1 : 0;
    return;
  }
  const out = values.out ? resolve(values.out) : shipped;
  mkdirSync(dirname(out), { recursive: true });
  const data = encodeModel(model);
  writeFileSync(out, data);
  console.log(`${out} ${data.length} bytes`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
