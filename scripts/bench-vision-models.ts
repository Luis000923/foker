#!/usr/bin/env node
// Vision Engine benchmark with REAL models (issue #25). Without --run it calls nothing: it prints the plan, the
// number of calls and what they would cost. Method, budget and limits: docs/benchmarks/vision-models.md.
//
//   pnpm build && node scripts/bench-vision-models.ts                                  plan and budget only
//   FOKER_BENCH_API_KEY=... node scripts/bench-vision-models.ts --run --max-usd 8 --log run.jsonl --out result.json
//   node scripts/bench-vision-models.ts --run --max-usd 1 --base-url http://127.0.0.1:PORT --log x.jsonl   SIMULATED
//
// The key has a name of its own: a key that is already in the environment for other work is never spent.
// Running again with the same --log continues: answers in the log are neither asked nor paid for twice.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type Color, png, type Rect } from '../packages/engine/test/vision-images.ts';

const API = 'https://api.anthropic.com';
/** USD per million tokens, https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-23). */
export const PRICES_READ = '2026-12-23';
export const MODELS: Record<string, { input: number; output: number }> = {
  'claude-opus-5-6': { input: 4, output: 20 },
  'claude-sonnet-5-6': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
};
/** Thinking cannot be turned off in two of the models: low effort, and room for it. */
const MAX_TOKENS = 1024;
const EXPECTED_OUTPUT = 200;

const COLORS: Record<string, Color> = {
  blue: [16, 64, 192],
  red: [200, 16, 32],
  green: [24, 140, 64],
  orange: [240, 140, 16],
  purple: [120, 40, 160],
  black: [24, 24, 28],
};
const SIZES = [
  [1280, 720],
  [1920, 1080],
  [390, 844],
  [1024, 768],
] as const;

export interface Question {
  id: string;
  text: string;
  /** Accepted answers, normalised. A colour value is compared channel by channel. */
  answers: string[];
  color?: Color;
}
export interface Scene {
  id: string;
  width: number;
  height: number;
  image: Buffer;
  questions: Question[];
}
export type Arm = 'image' | 'record';
export interface Answer {
  key: string;
  model: string;
  scene: string;
  question: string;
  arm: Arm;
  repetition: number;
  text: string;
  correct: boolean;
  unknown: boolean;
  stop: string;
  input_tokens: number;
  output_tokens: number;
  usd: number;
  ms: number;
  simulated: boolean;
}

/** Small deterministic generator: the same scenes on every computer. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Synthetic screens with known ground truth. Half of them hold a disc, which a list of blocks may not describe. */
export function buildScenes(count = 12, seed = 25): Scene[] {
  const next = random(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  return Array.from({ length: count }, (_, n) => {
    const [width, height] = SIZES[n % SIZES.length] as (typeof SIZES)[number];
    const names = Object.keys(COLORS).sort(() => next() - 0.5);
    const [header, card, button, disc] = names as [string, string, string, string];
    const unit = Math.floor(Math.min(width, height) / 12);
    // A third of the scenes have a button larger than a card: the answer cannot be guessed from the question.
    const large = n % 3 === 1;
    const cards = (large ? 3 : 2) + Math.floor(next() * (large ? 2 : 3));
    const gap = Math.floor(width / 40);
    const cardWidth = Math.floor((width - gap * (cards + 1)) / cards);
    const right = pick([true, false]);
    const rects: Rect[] = [[0, 0, width, unit, COLORS[header] as Color]];
    for (let i = 0; i < cards; i++)
      rects.push([gap + i * (cardWidth + gap), unit * 2, cardWidth, unit * 3, COLORS[card] as Color]);
    const buttonWidth = Math.floor(large ? width * 0.45 : width / 5);
    const buttonHeight = large ? unit * 3 : unit;
    const buttonX = right ? width - gap - buttonWidth : gap;
    rects.push([buttonX, Math.floor(unit * 8.5), buttonWidth, buttonHeight, COLORS[button] as Color]);
    const round = n % 2 === 0;
    const centre = [Math.floor(width / 2), Math.floor(unit * 7)] as const;
    for (let dy = -unit; round && dy <= unit; dy++) {
      const half = Math.floor(Math.sqrt(unit * unit - dy * dy));
      if (half) rects.push([centre[0] - half, centre[1] + dy, half * 2, 1, COLORS[disc] as Color]);
    }
    const color = COLORS[header] as Color;
    const list = Object.keys(COLORS).join(', ');
    return {
      id: `scene-${String(n + 1).padStart(2, '0')}`,
      width,
      height,
      image: png(width, height, rects),
      questions: [
        {
          id: 'header-colour',
          text: `Which colour is the bar at the top? One of: ${list}.`,
          answers: [header],
        },
        { id: 'header-hex', text: 'Give the colour of the bar at the top as #rrggbb.', answers: [], color },
        { id: 'cards', text: `How many ${card} rectangles are there? A number.`, answers: [String(cards)] },
        {
          id: 'button-side',
          text: `Is the ${button} rectangle in the left half or the right half? "left" or "right".`,
          answers: [right ? 'right' : 'left'],
        },
        {
          id: 'larger',
          text: `Which covers more area: one ${card} rectangle, or the ${button} rectangle? Answer with the colour.`,
          answers: [cardWidth * unit * 3 > buttonWidth * buttonHeight ? card : button],
        },
        { id: 'circle', text: 'Is there a circle in the picture? "yes" or "no".', answers: [round ? 'yes' : 'no'] },
      ],
    };
  });
}

/** The last line without punctuation: models may write a sentence before the answer. */
const normalise = (text: string) =>
  (text.trim().split('\n').at(-1) ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9# ]/g, '')
    .trim();

export function grade(question: Question, text: string): { correct: boolean; unknown: boolean } {
  const answer = normalise(text);
  if (answer === 'unknown') return { correct: false, unknown: true };
  if (question.color) {
    const hex = /^#?([0-9a-f]{6})$/.exec(answer)?.[1];
    const channels = hex ? [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) : [];
    // 16 of 255 per channel: closer than anyone tells apart in a flat area.
    const near = channels.length === 3 && channels.every((c, i) => Math.abs(c - (question.color?.[i] ?? 0)) <= 16);
    return { correct: near, unknown: false };
  }
  return { correct: question.answers.includes(answer), unknown: false };
}

/** Visual tokens of the high-resolution tier (all three models). */
export function imageTokens(width: number, height: number): number {
  const long = Math.max(width, height);
  for (let edge = Math.min(long, 2576); edge > 0; edge--) {
    const tokens = Math.ceil((width * edge) / long / 28 - 1e-9) * Math.ceil((height * edge) / long / 28 - 1e-9);
    if (tokens <= 4784) return tokens;
  }
  return 0;
}

const SYSTEM =
  'You answer one question about a screenshot. You get either the picture or a text record of it. Reply with only the answer, no explanation. If what you were given does not say, reply UNKNOWN.';
const usd = (model: string, input: number, output: number) => {
  const price = MODELS[model];
  if (!price) throw new Error(`no price for ${model}`);
  return (input * price.input + output * price.output) / 1e6;
};

export interface Job {
  key: string;
  model: string;
  scene: Scene;
  question: Question;
  arm: Arm;
  repetition: number;
  record: string;
  /** Never less than the real count: two bytes per token, and the overhead of a request. */
  maxInput: number;
  expectedInput: number;
}

export function plan(scenes: Scene[], records: Map<string, string>, models: string[], repetitions: number): Job[] {
  const jobs: Job[] = [];
  for (let repetition = 1; repetition <= repetitions; repetition++)
    for (const scene of scenes)
      for (const question of scene.questions)
        for (const model of models)
          for (const arm of ['image', 'record'] as const) {
            const record = records.get(scene.id) ?? '';
            const text = Buffer.byteLength(SYSTEM + question.text + (arm === 'record' ? record : ''));
            const picture = arm === 'image' ? imageTokens(scene.width, scene.height) : 0;
            jobs.push({
              key: [model, scene.id, question.id, arm, repetition].join('/'),
              ...{ model, scene, question, arm, repetition, record },
              maxInput: picture + Math.ceil(text / 2) + 200,
              expectedInput: picture + Math.ceil(text / 3.2) + 20,
            });
          }
  return jobs;
}

export const worstCase = (job: Job) => usd(job.model, job.maxInput, MAX_TOKENS);
export const expectedCost = (job: Job) => usd(job.model, job.expectedInput, EXPECTED_OUTPUT);

export function requestBody(job: Job) {
  const source = { type: 'base64', media_type: 'image/png', data: job.scene.image.toString('base64') };
  return {
    model: job.model,
    max_tokens: MAX_TOKENS,
    output_config: { effort: 'low' },
    system: SYSTEM,
    messages: [
      {
        role: 'user',
        content: [
          job.arm === 'image'
            ? { type: 'image', source }
            : { type: 'text', text: `<record>\n${job.record}\n</record>` },
          { type: 'text', text: job.question.text },
        ],
      },
    ],
  };
}

export interface RunOptions {
  baseUrl: string;
  apiKey: string;
  maxUsd: number;
  done: Answer[];
  /** What earlier runs of the same log counted for calls without an answer. */
  charged?: number;
  onAnswer: (answer: Answer) => void;
  /** A call that may have been billed but gave no answer: keep it, or the limit is lost when the run continues. */
  onCharge?: (usd: number) => void;
  /** Milliseconds before the first retry. */
  backoff?: number;
}

/**
 * Asks every job that `done` lacks, one at a time. A call starts only if its worst case still fits below `maxUsd`,
 * so the limit holds even when every answer is as long as allowed. A call without an answer counts as fully spent.
 */
export async function run(jobs: Job[], options: RunOptions): Promise<{ stopped: string | null; spent: number }> {
  const done = new Set(options.done.map((a) => a.key));
  let spent = options.done.reduce((sum, a) => sum + a.usd, options.charged ?? 0);
  const charge = (job: Job) => {
    spent += worstCase(job);
    options.onCharge?.(worstCase(job));
  };
  let failures = 0;
  for (const job of jobs) {
    if (done.has(job.key)) continue;
    let answered = false;
    for (let attempt = 0; attempt < 4 && !answered; attempt++) {
      if (spent + worstCase(job) > options.maxUsd) return { stopped: 'spending limit', spent };
      if (attempt) await new Promise((next) => setTimeout(next, (options.backoff ?? 2000) * 2 ** (attempt - 1)));
      const started = performance.now();
      let response: Response;
      try {
        response = await fetch(`${options.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'anthropic-version': '2026-10-21',
            'x-api-key': options.apiKey,
          },
          body: JSON.stringify(requestBody(job)),
          redirect: 'error',
          signal: AbortSignal.timeout(120_000),
        });
      } catch {
        charge(job); // it may have been served and billed
        continue;
      }
      if (response.status === 429 || response.status >= 500) continue; // not billed
      if (!response.ok) {
        const type = /"type"\s*:\s*"([a-z_]+_error)"/.exec(await response.text())?.[1] ?? 'unknown error';
        return { stopped: `HTTP ${response.status} (${type})`, spent };
      }
      let message: {
        content: { type: string; text?: string }[];
        stop_reason: string;
        usage: { input_tokens: number; output_tokens: number };
      };
      let text: string;
      let cost: number;
      try {
        message = (await response.json()) as typeof message;
        text = message.content.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('');
        cost = usd(job.model, message.usage.input_tokens, message.usage.output_tokens);
        if (!Number.isFinite(cost)) throw new Error('no usage');
      } catch {
        charge(job); // served, and the body was cut or is not what the API documents
        continue;
      }
      const { input_tokens, output_tokens } = message.usage;
      spent += cost;
      answered = true;
      options.onAnswer({
        ...{ key: job.key, model: job.model, scene: job.scene.id, question: job.question.id, arm: job.arm },
        ...{ repetition: job.repetition, text: text.slice(0, 200), ...grade(job.question, text) },
        ...{ stop: message.stop_reason, input_tokens, output_tokens, usd: cost },
        ...{ ms: Math.round(performance.now() - started), simulated: options.baseUrl !== API },
      });
    }
    failures = answered ? 0 : failures + 1;
    if (failures === 3) return { stopped: 'three calls in a row without an answer', spent };
  }
  return { stopped: null, spent };
}

const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / (list.length || 1);
const quantile = (list: number[], q: number) =>
  [...list].sort((a, b) => a - b)[Math.max(0, Math.ceil(q * list.length) - 1)] ?? 0;
const round = (value: number, digits = 4) => Number(value.toFixed(digits));

/**
 * Three ways of working, from two measured arms. `record+image` is the documented one: the record first, and the
 * picture only when the record does not say. It pays both calls in that case.
 */
export function summarise(answers: Answer[], complete = true, samples = 2000) {
  const byKey = new Map(answers.map((a) => [a.key, a]));
  const models: Record<string, unknown> = {};
  for (const model of new Set(answers.map((a) => a.model))) {
    const pairs = answers
      .filter((a) => a.model === model && a.arm === 'record')
      .flatMap((record) => {
        const image = byKey.get(record.key.replace('/record/', '/image/'));
        return image ? [{ record, image }] : [];
      });
    if (!pairs.length) continue;
    const ways = {
      image: pairs.map(({ image }) => [image]),
      record: pairs.map(({ record }) => [record]),
      'record+image': pairs.map(({ record, image }) => (record.unknown ? [record, image] : [record])),
    };
    const correct = (calls: Answer[]) => (calls.at(-1)?.correct ? 1 : 0);
    // Answers about one picture are not independent: scenes are resampled, not answers.
    const scenes = [...new Set(pairs.map((p) => p.record.scene))];
    const difference = new Map(
      scenes.map((scene) => [
        scene,
        pairs.flatMap(({ record }, i) =>
          record.scene === scene
            ? [correct(ways['record+image'][i] as Answer[]) - correct(ways.image[i] as Answer[])]
            : [],
        ),
      ]),
    );
    const next = random(1);
    const resampled = Array.from({ length: samples }, () =>
      mean(scenes.flatMap(() => difference.get(scenes[Math.floor(next() * scenes.length)] as string) ?? [])),
    );
    const interval = [quantile(resampled, 0.025), quantile(resampled, 0.975)] as const;
    models[model] = {
      questions: pairs.length,
      ways: Object.fromEntries(
        Object.entries(ways).map(([name, list]) => [
          name,
          {
            accuracy: round(mean(list.map(correct))),
            input_tokens_mean: round(mean(list.map((c) => c.reduce((s, a) => s + a.input_tokens, 0))), 1),
            output_tokens_mean: round(mean(list.map((c) => c.reduce((s, a) => s + a.output_tokens, 0))), 1),
            usd_total: round(list.flat().reduce((s, a) => s + a.usd, 0)),
            ms_median: quantile(
              list.map((c) => c.reduce((s, a) => s + a.ms, 0)),
              0.5,
            ),
          },
        ]),
      ),
      unknown_rate: round(mean(pairs.map((p) => (p.record.unknown ? 1 : 0)))),
      accuracy_difference: round(mean([...difference.values()].flat())),
      accuracy_difference_95: interval.map((v) => round(v)),
      // Fixed before any run: a loss of more than 5 points must be excluded. An unfinished run, or one with few
      // pictures, has no verdict: the interval of a handful of scenes says nothing.
      not_worse: complete && scenes.length >= 10 ? interval[0] >= -0.05 : null,
    };
  }
  return models;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      run: { type: 'boolean', default: false },
      'max-usd': { type: 'string' },
      'base-url': { type: 'string' },
      models: { type: 'string', default: Object.keys(MODELS).join(',') },
      scenes: { type: 'string', default: '12' },
      repetitions: { type: 'string', default: '2' },
      log: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const models = values.models.split(',');
  const scenes = buildScenes(Number(values.scenes));
  const repetitions = Number(values.repetitions);
  if (models.some((m) => !MODELS[m]) || !(scenes.length > 0) || !(repetitions > 0)) throw new Error('invalid options');

  // Loaded at run time: the type check runs before the packages are built.
  const { renderImage, showImage }: typeof import('../packages/engine/src/index.ts') = await import(
    new URL('../packages/engine/dist/index.js', import.meta.url).href
  );
  const root = mkdtempSync(join(tmpdir(), 'foker-bench-vision-models-'));
  const records = new Map<string, string>();
  try {
    for (const scene of scenes) {
      const file = `${scene.id}.png`;
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), scene.image);
      records.set(scene.id, renderImage(await showImage(root, file, { ocr: false }), { detail: 'standard' }));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const jobs = plan(scenes, records, models, repetitions);
  const budget = (list: Job[]) => ({
    calls: list.length,
    expected_usd: round(
      list.reduce((s, j) => s + expectedCost(j), 0),
      2,
    ),
    worst_case_usd: round(
      list.reduce((s, j) => s + worstCase(j), 0),
      2,
    ),
  });
  const outline = {
    issue: 25,
    prices_read: PRICES_READ,
    ...{ scenes: scenes.length, questions: jobs.length / models.length / repetitions / 2, repetitions },
    budget: { status: 'ESTIMATED', total: budget(jobs) } as Record<string, unknown>,
  };
  for (const model of models) outline.budget[model] = budget(jobs.filter((j) => j.model === model));
  if (!values.run) {
    console.log(JSON.stringify({ ...outline, result: 'NOT RUN: no model was called' }, null, 2));
    return 0;
  }

  const maxUsd = Number(values['max-usd']);
  if (!(maxUsd > 0)) throw new Error('--run needs --max-usd with the most you accept to spend');
  if (!values.log) throw new Error('--run needs --log FILE: it keeps every paid answer');
  const baseUrl = values['base-url'] ?? API;
  const simulated = baseUrl !== API;
  if (simulated && !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(baseUrl))
    throw new Error('--base-url only accepts a server on this computer');
  // A simulated server never receives a real key.
  const apiKey = simulated ? 'simulated' : process.env['FOKER_BENCH_API_KEY'];
  if (!apiKey) throw new Error('set FOKER_BENCH_API_KEY to a key meant for this benchmark');
  const log = resolve(values.log);
  const known = new Set(jobs.map((j) => j.key));
  type Charge = { charged_usd: number; simulated: boolean };
  const lines: (Answer | Charge)[] = existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  const charges = lines.filter((l): l is Charge => 'charged_usd' in l);
  const answers = lines.filter((l): l is Answer => !('charged_usd' in l));
  if (answers.some((a) => !known.has(a.key)) || lines.some((l) => l.simulated !== simulated))
    throw new Error('the log belongs to another plan, or mixes real and simulated answers');
  const { stopped, spent } = await run(jobs, {
    ...{ baseUrl, apiKey, maxUsd, done: [...answers] },
    charged: charges.reduce((sum, c) => sum + c.charged_usd, 0),
    onCharge: (charged_usd) => appendFileSync(log, `${JSON.stringify({ charged_usd, simulated })}\n`),
    onAnswer: (answer) => {
      answers.push(answer);
      appendFileSync(log, `${JSON.stringify(answer)}\n`);
    },
  });
  const report = `${JSON.stringify(
    {
      result: `${stopped ? 'INCOMPLETE, no conclusion. ' : ''}${
        simulated ? 'SIMULATED: a local server answered, not a model' : 'MEASURED with real models'
      }`,
      complete: stopped === null,
      stopped,
      spent_usd: round(spent),
      ...outline,
      models: summarise(answers, stopped === null),
    },
    null,
    2,
  )}\n`;
  process.stdout.write(report);
  if (values.out) writeFileSync(resolve(values.out), report);
  return stopped === null ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    },
  );
