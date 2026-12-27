import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type Baseline,
  type Burst,
  classify,
  compareBursts,
  concurrencyOf,
  parseScenarios,
  recordBaseline,
  sendBursts,
} from '../src/migration/index.js';

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

/** A list of names behind HTTP. Each kind treats two requests at the same time in a different way. */
type Kind = 'safe' | 'loses' | 'fails' | 'repeats' | 'refuses' | 'loses and fails' | 'oversells' | 'silent';
async function app(kind: Kind, stock = 3): Promise<URL> {
  let names: string[] = [];
  let busy = 0;
  const server = createServer(async (request, response) => {
    const answer = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.method === 'GET')
      return answer(200, { names: kind === 'silent' ? [] : names, left: stock - names.length });
    let text = '';
    for await (const chunk of request) text += chunk;
    const { name } = JSON.parse(text);
    busy++;
    try {
      if (busy > 1 && kind.includes('fails')) return answer(500, { error: 'secret-of-the-server' });
      if (busy > 1 && kind === 'refuses') return answer(409, {});
      if (request.url === '/stock') {
        const left = stock - names.length;
        if (kind === 'oversells') await sleep(5);
        if (left <= 0) return answer(409, {});
        names.push(name);
        return answer(201, {});
      }
      if (kind.startsWith('loses')) {
        const copy = [...names];
        await sleep(5);
        names = [...copy, name];
      } else {
        await sleep(2);
        names.push(name);
        if (kind === 'repeats' && busy > 1) names.push(name);
      }
      return answer(201, {});
    } finally {
      busy--;
    }
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
}

const file = (concurrent: string, extra = '') =>
  parseScenarios(`schema_version: 1
migration: MIG-0001
${extra}
scenarios:
  - id: at-once
    covers: [C01]
    concurrent: ${concurrent}
`);
const NAMES =
  '{ times: 8, rounds: 2, send: { path: /names, json: { name: "Ana {id}" } }, read: { path: /names }, each: "Ana {id}" }';

async function compare(before: Kind, after: Kind, text = NAMES) {
  const parsed = file(text);
  const original = await sendBursts(parsed, await app(before), 'original');
  const migrated = await sendBursts(parsed, await app(after), 'migrated');
  const [result] = compareBursts(parsed, original, migrated);
  return { result, whole: concurrencyOf(parsed, {}, original, migrated), original, migrated };
}

describe('requests at once in a migration', () => {
  it.each([
    ['safe', 'safe', 'EQUIVALENT', 'VERIFIED', 'MET', 'MET'],
    ['safe', 'fails', 'INTRODUCED_REGRESSION', 'FAILED', 'MET', 'MET'],
    ['safe', 'loses', 'INTRODUCED_REGRESSION', 'FAILED', 'MET', 'VIOLATED'],
    ['safe', 'repeats', 'INTRODUCED_REGRESSION', 'FAILED', 'MET', 'VIOLATED'],
    ['safe', 'refuses', 'INTRODUCED_REGRESSION', 'FAILED', 'MET', 'MET'],
    ['loses', 'safe', 'IMPROVED_BEHAVIOR', 'VERIFIED', 'VIOLATED', 'MET'],
    // Equivalent, and not correct: never a perfect result.
    ['loses', 'loses', 'EXISTING_DEFECT', 'REQUIRES_HUMAN_REVIEW', 'VIOLATED', 'VIOLATED'],
    // It keeps the data that the original lost, and it answers with errors that the original never gave.
    ['loses', 'fails', 'INTRODUCED_REGRESSION', 'FAILED', 'VIOLATED', 'MET'],
    ['safe', 'silent', 'INTRODUCED_REGRESSION', 'FAILED', 'MET', 'UNKNOWN'],
    ['silent', 'safe', 'INCONCLUSIVE', 'NOT_TESTED', 'UNKNOWN', 'MET'],
  ] as const)('%s, then %s: %s', async (before, after, kind, verdict, original, migrated) => {
    const { result, whole } = await compare(before, after);
    expect(result).toMatchObject({ concurrency: kind, verdict });
    expect(whole).toMatchObject({ classification: kind, integrity: { original, migrated } });
    // What an application answered never gets into the report.
    expect(JSON.stringify([result, whole])).not.toContain('secret-of-the-server');
  });

  it('checks the exact answers and the final state of a limited stock', async () => {
    const text =
      '{ times: 8, rounds: 1, send: { path: /stock, json: { name: x } }, read: { path: /names }, statuses: { 201: 3, 409: 5 }, shows: [\'"left":0\'] }';
    expect((await compare('safe', 'safe', text)).result?.concurrency).toBe('EQUIVALENT');
    const bad = await compare('safe', 'oversells', text);
    expect(bad.result).toMatchObject({ concurrency: 'INTRODUCED_REGRESSION', verdict: 'FAILED' });
    expect(bad.migrated['at-once']?.faults).toEqual({ statuses: 1, shows: 1 });
    expect(bad.result?.differences[0]).toMatchObject({
      request: 'POST /stock ×8',
      field: 'concurrency',
      original: '8 requests: 201×3, 409×5',
      migrated: '8 requests: 201×8; statuses 1, shows 1',
      accepted: null,
    });
  });

  it('a second burst against the same server is not confused by the data of the first', async () => {
    const parsed = file(NAMES);
    const url = await app('safe');
    for (let i = 0; i < 2; i++) expect((await sendBursts(parsed, url, 'original'))['at-once']?.faults).toEqual({});
  });

  it('an application that stops answering is told apart from one that answers', async () => {
    const parsed = file(NAMES);
    const gone = await sendBursts(parsed, new URL('http://127.0.0.1:9'), 'migrated');
    expect(gone['at-once']?.inconclusive).toContain('stopped answering');
    const good: Burst = { requests: 1, statuses: {}, faults: {}, inconclusive: null };
    expect(classify(good, gone['at-once'])).toBe('INTRODUCED_REGRESSION');
    expect(classify(undefined, good)).toBe('INCONCLUSIVE');
    // Another fault, although both have one, is new.
    expect(classify({ ...good, faults: { lost: 3 } }, { ...good, faults: { lost: 1, duplicated: 1 } })).toBe(
      'INTRODUCED_REGRESSION',
    );
  });

  it('asks for a burst only when a request that writes was accepted', async () => {
    const scenario = (method: string, extra = '') =>
      parseScenarios(
        `schema_version: 1\n${extra}\nscenarios:\n  - id: one\n    steps: [{ method: ${method}, path: /names, json: { name: a } }]\n`,
      );
    const url = await app('safe');
    const ask = async (f: ReturnType<typeof scenario>) => concurrencyOf(f, await recordBaseline(f, url), {}, {});
    expect(await ask(scenario('POST'))).toMatchObject({ classification: 'INCONCLUSIVE', scenarios: [] });
    expect((await ask(scenario('GET'))).classification).toBe('NOT_APPLICABLE');
    expect(await ask(scenario('POST', 'no_concurrency: only a login'))).toMatchObject({
      classification: 'NOT_APPLICABLE',
      reason: 'only a login',
    });
    const refused = { one: [{ status: 422 }] } as unknown as Baseline;
    expect(concurrencyOf(scenario('POST'), refused, {}, {}).classification).toBe('NOT_APPLICABLE');
  });

  it('refuses a scenario that cannot say whether the data is right', () => {
    const send = 'send: { path: /names, json: { name: "{id}" } }';
    for (const [text, why] of [
      [`{ ${send} }`, /each, shows o statuses/],
      [`{ ${send}, each: "{id}" }`, /necesitan read/],
      [`{ ${send}, read: { path: / }, each: "Ana" }`, /contener \{id\}/],
      [`{ send: { path: /names }, read: { path: / }, each: "{id}" }`, /send tiene que contener/],
      [`{ ${send}, read: { path: /, method: POST }, each: "{id}" }`, /solo consulta/],
      [`{ ${send}, statuses: { 201: 1 }, times: 51 }`, /times va de 2 a 50/],
      [`{ ${send}, statuses: { 201: 1 }, rounds: 9 }`, /rounds va de 1 a 5/],
      [`{ send: { path: "//example.com/x" }, statuses: { 201: 1 } }`, /una sola \//],
    ] as const)
      expect(() => file(text), text).toThrow(why);
  });
});
