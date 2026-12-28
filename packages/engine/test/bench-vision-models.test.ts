import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Answer,
  buildScenes,
  grade,
  type Job,
  plan,
  type Question,
  run,
  summarise,
  worstCase,
} from '../../../scripts/bench-vision-models.ts';
import { listenFetchable } from '../../../scripts/lib/listen.mjs';

const MODEL = 'claude-haiku-5-5';
const scenes = buildScenes(2);
const records = new Map(scenes.map((s) => [s.id, 'record']));
const jobs = plan(scenes, records, [MODEL], 1);

let server: Server | undefined;
afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

/** A local stand-in for the API. `reply` returns a status, or the text of the answer. */
async function api(reply: (body: ReturnType<typeof JSON.parse>, n: number) => string | number | null) {
  let calls = 0;
  const create = () =>
    createServer((request, response) => {
      let data = '';
      request.on('data', (chunk) => {
        data += chunk;
      });
      request.on('end', () => {
        const result = reply(JSON.parse(data), ++calls);
        response.statusCode = typeof result === 'number' ? result : 200;
        response.setHeader('content-type', 'application/json');
        if (result === null) return void response.end('{"content": [');
        response.end(
          typeof result === 'number'
            ? JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'private detail' } })
            : JSON.stringify({
                content: [
                  { type: 'thinking', thinking: '' },
                  { type: 'text', text: result },
                ],
                stop_reason: 'end_turn',
                usage: { input_tokens: 100, output_tokens: 10 },
              }),
        );
      });
    });
  const listening = await listenFetchable(create);
  server = listening.server;
  return { baseUrl: `http://127.0.0.1:${listening.port}`, calls: () => calls };
}

async function ask(list: Job[], baseUrl: string, maxUsd: number, done: Answer[] = [], charged = 0) {
  const answers: Answer[] = [];
  const charges: number[] = [];
  const end = await run(list, {
    ...{ baseUrl, apiKey: 'simulated', maxUsd, done, charged, backoff: 1 },
    onCharge: (usd) => charges.push(usd),
    onAnswer: (a) => answers.push(a),
  });
  return { ...end, answers, charges };
}

describe('vision benchmark with models (simulated server)', () => {
  it('builds the same scenes every time, with one answer per question', () => {
    expect(buildScenes(3).map((s) => s.image.toString('hex'))).toEqual(
      buildScenes(3).map((s) => s.image.toString('hex')),
    );
    for (const question of scenes.flatMap((s) => s.questions))
      expect(question.answers.length === 1 || question.color).toBeTruthy();
  });

  it('grades strictly', () => {
    const question = (answers: string[], color?: [number, number, number]): Question => ({
      ...{ id: 'q', text: '', answers },
      ...(color ? { color } : {}),
    });
    expect(grade(question(['blue']), 'Blue.')).toEqual({ correct: true, unknown: false });
    expect(grade(question(['blue']), 'blue or red')).toEqual({ correct: false, unknown: false });
    expect(grade(question(['blue']), 'UNKNOWN')).toEqual({ correct: false, unknown: true });
    expect(grade(question([], [16, 64, 192]), '#1244c4').correct).toBe(true);
    expect(grade(question([], [16, 64, 192]), '#4040c0').correct).toBe(false);
  });

  it('sends the picture or the record, never both', async () => {
    const seen: string[] = [];
    const { baseUrl } = await api((body) => {
      seen.push(body.messages[0].content.map((c: { type: string }) => c.type).join('+'));
      return 'yes';
    });
    await ask(jobs.slice(0, 2), baseUrl, 1);
    expect(seen).toEqual(['image+text', 'text+text']);
  });

  it('does not start a call whose worst case passes the limit', async () => {
    const { baseUrl, calls } = await api(() => 'yes');
    const limit = worstCase(jobs[0] as Job) * 1.01;
    const result = await ask(jobs, baseUrl, limit);
    expect(result.stopped).toBe('spending limit');
    expect(result.spent).toBeLessThanOrEqual(limit);
    expect(calls()).toBe(result.answers.length);
    expect((await ask(jobs, baseUrl, limit / 2)).answers).toEqual([]);
  });

  it('continues from the log without asking again', async () => {
    const { baseUrl, calls } = await api(() => 'yes');
    const first = await ask(jobs.slice(0, 3), baseUrl, 1);
    const second = await ask(jobs.slice(0, 5), baseUrl, 1, first.answers);
    expect(calls()).toBe(5);
    expect(second.spent).toBeCloseTo(first.spent + second.answers.reduce((s, a) => s + a.usd, 0));
  });

  it('retries overload, stops at a rejected request and does not repeat its message', async () => {
    const { baseUrl } = await api((_, n) => (n === 1 ? 529 : n === 2 ? 'yes' : 400));
    const result = await ask(jobs, baseUrl, 1);
    expect(result.answers).toHaveLength(1);
    expect(result.stopped).toBe('HTTP 400 (invalid_request_error)');
  });

  it('counts a call that got no answer as spent and gives up', async () => {
    const result = await ask(jobs, 'http://127.0.0.1:1', 1);
    expect(result.stopped).toMatch(/three calls/);
    expect(result.spent).toBeGreaterThan(0);
  });

  it('charges a cut answer and keeps the charge when the run continues', async () => {
    const { baseUrl } = await api((_, n) => (n === 1 ? null : 'yes'));
    const first = await ask(jobs.slice(0, 1), baseUrl, 1);
    const worst = worstCase(jobs[0] as Job);
    expect(first.charges).toEqual([worst]);
    expect(first.spent).toBeCloseTo(worst + (first.answers[0]?.usd ?? 0));
    expect((await ask(jobs, baseUrl, worst, [], worst)).stopped).toBe('spending limit');
  });

  it('gives no verdict for an unfinished run or a few pictures', async () => {
    const { baseUrl } = await api(() => 'yes');
    const { answers } = await ask(jobs, baseUrl, 1);
    for (const complete of [true, false])
      expect(summarise(answers, complete, 50)[MODEL]).toMatchObject({ not_worse: null });
  });

  it('has scenes where the button is the larger one', () => {
    const larger = buildScenes().map((s) => s.questions.find((q) => q.id === 'larger') as Question);
    const buttons = larger.filter((q) => q.text.includes(`the ${q.answers[0]} rectangle?`)).length;
    expect(buttons).toBe(4);
  });

  it('charges both calls when the record does not say', async () => {
    const { baseUrl } = await api((body) => (body.messages[0].content[0].type === 'text' ? 'UNKNOWN' : 'yes'));
    const { answers } = await ask(jobs, baseUrl, 1);
    const summary = summarise(answers, true, 50)[MODEL] as {
      unknown_rate: number;
      accuracy_difference: number;
      ways: Record<string, { usd_total: number; accuracy: number }>;
    };
    expect(summary.unknown_rate).toBe(1);
    expect(summary.accuracy_difference).toBe(0);
    expect(summary.ways['record']?.accuracy).toBe(0);
    expect(summary.ways['record+image']?.usd_total).toBeCloseTo(2 * (summary.ways['image']?.usd_total ?? 0), 3);
  });
});
