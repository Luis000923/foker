import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { listenFetchable } from '../../../scripts/lib/listen.mjs';
import {
  type Baseline,
  type Burst,
  buildRequest,
  classify,
  compareBursts,
  compareWith,
  concurrencyOf,
  createPlan,
  parseScenarios,
  recordBaseline,
  rememberRaces,
  scenariosPath,
  sendBursts,
  startMigration,
  verifyMigration,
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
  let arrived = 0;
  const create = () =>
    createServer(async (request, response) => {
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
          if (kind === 'oversells') {
            // All of them read the stock before the first one writes it, also on a slow computer.
            arrived++;
            while (arrived < 8) await sleep(1);
          }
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
  const { server, port } = await listenFetchable(create);
  servers.push(server);
  return new URL(`http://127.0.0.1:${port}`);
}

/** An address where nothing listens, on a port that fetch can open. */
async function nobody(): Promise<string> {
  const { server, port } = await listenFetchable(() => createServer());
  await new Promise((done) => server.close(done));
  return `http://127.0.0.1:${port}`;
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
    const gone = await sendBursts(parsed, new URL(await nobody()), 'migrated');
    expect(gone['at-once']?.inconclusive).toContain('stopped answering');
    const good: Burst = { requests: 1, statuses: {}, faults: {}, inconclusive: null };
    expect(classify(good, gone['at-once'])).toBe('INTRODUCED_REGRESSION');
    expect(classify(undefined, good)).toBe('INCONCLUSIVE');
    // Another fault, although both have one, is new.
    expect(classify({ ...good, faults: { lost: 3 } }, { ...good, faults: { lost: 1, duplicated: 1 } })).toBe(
      'INTRODUCED_REGRESSION',
    );
  });

  it('compares the steps that come before a burst', async () => {
    const parsed = parseScenarios(
      `schema_version: 1\nscenarios:\n  - id: both\n    covers: [C01]\n    steps: [{ path: /names }]\n    concurrent: ${NAMES}\n`,
    );
    const baseline = await recordBaseline(parsed, await app('safe', 3));
    expect(baseline['both']).toHaveLength(1);
    const same = await compareWith(parsed, baseline, await app('safe', 3), async () => null as never);
    expect(same.map((r) => [r.id, r.verdict])).toEqual([['both', 'VERIFIED']]);
    const other = await compareWith(parsed, baseline, await app('safe', 9), async () => null as never);
    expect(other.map((r) => [r.id, r.verdict])).toEqual([['both', 'FAILED']]);
    const bursts = await sendBursts(parsed, await app('safe'), 'original');
    expect(compareBursts(parsed, bursts, bursts).map((r) => r.id)).toEqual(['both (at once)']);
  });

  it('remembers what the original lost, and never a refusal or an error', () => {
    const good: Burst = { requests: 1, statuses: {}, faults: {}, inconclusive: null };
    const before = { a: { ...good, faults: { lost: 2, refused: 5, server_error: 1 } } };
    expect(rememberRaces({ a: good }, before)['a']?.faults).toEqual({ lost: 2 });
    expect(rememberRaces({ a: good }, { a: { ...before.a, inconclusive: 'x' } })['a']?.faults).toEqual({});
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
      [`{ ${send}, statuses: {} }`, /al menos una respuesta/],
      [`{ ${send}, statuses: { 201: 1 }, times: 51 }`, /times va de 2 a 50/],
      [`{ ${send}, statuses: { 201: 1 }, rounds: 21 }`, /rounds va de 1 a 20/],
      [`{ send: { path: "//example.com/x" }, statuses: { 201: 1 } }`, /una sola \//],
    ] as const)
      expect(() => file(text), text).toThrow(why);
  });
});

describe('requests at once, from the plan to the verdict', () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it('a loss that the original had too never gives a perfect result, and older migrations keep their rule', async () => {
    const base = mkdtempSync(join(tmpdir(), 'foker-at-once-'));
    roots.push(base);
    const root = join(base, 'app');
    mkdirSync(root);
    writeFileSync(join(root, 'index.php'), '<?php echo "hello";\n');
    const m = await createPlan(root, buildRequest('PHP a Laravel', {}));
    const work = (await startMigration(root, undefined)).migration.workspace?.path ?? '';
    const covers = m.inventory.components.map((c) => c.id).join(', ');
    const write = (rest: string, extra = '') =>
      writeFileSync(
        join(work, scenariosPath(m.id)),
        `schema_version: 1\nmigration: ${m.id}\n${extra}\nscenarios:\n  - id: one\n    covers: [${covers}]\n    steps: [{ path: /names }, { path: /names, json: { name: a } }]\n${rest}`,
      );
    const verify = async (before: Kind, after: Kind) =>
      (
        await verifyMigration(work, undefined, {
          sourceUrl: (await app(before)).origin,
          targetUrl: (await app(after)).origin,
        })
      ).verification;

    write('');
    expect(await verify('safe', 'safe')).toMatchObject({
      overall: 'PARTIALLY_VERIFIED',
      concurrency: { classification: 'INCONCLUSIVE' },
    });
    write('', 'no_concurrency: each visitor has a list');
    expect(await verify('safe', 'safe')).toMatchObject({
      overall: 'VERIFIED',
      concurrency: { classification: 'NOT_APPLICABLE' },
    });
    write(`  - id: at-once\n    concurrent: ${NAMES}\n`);
    expect((await verify('safe', 'safe'))?.overall).toBe('VERIFIED');
    // Another burst: what the original did with the first one says nothing about it.
    write(`  - id: at-once\n    concurrent: ${NAMES.replace('times: 8', 'times: 9')}\n`);
    await expect(verifyMigration(work, undefined, { targetUrl: (await app('safe')).origin })).rejects.toThrow(
      /cambiaron/,
    );
    write(`  - id: at-once\n    concurrent: ${NAMES}\n`);
    expect(await verify('loses', 'loses')).toMatchObject({
      overall: 'REQUIRES_HUMAN_REVIEW',
      concurrency: { classification: 'EXISTING_DEFECT', integrity: { migrated: 'VIOLATED' } },
    });
    expect((await verify('safe', 'fails'))?.overall).toBe('FAILED');

    // As a version before this one left it.
    write('');
    const file = join(work, '.foker/autofoker/migrations', m.id, 'state.json');
    const { asks_concurrency: _, ...old } = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify(old));
    expect((await verify('safe', 'safe'))?.overall).toBe('VERIFIED');
  }, 60_000);
});
