import { describe, expect, it } from 'vitest';
import { classify, compareBursts, concurrencyOf } from '../src/migration/concurrency.js';
import { parseScenarios } from '../src/migration/equivalence.js';
import {
  checkExpectation,
  countShown,
  describeFailure,
  type Expectation,
  firstDifference,
  parseExpectation,
  parsePath,
  readJsonValue,
} from '../src/migration/expect.js';

const seen = (source: string) => {
  try {
    return { source, data: readJsonValue(source) };
  } catch {
    return { source, data: undefined };
  }
};
const check = (expected: unknown, source: string) => {
  const read = parseExpectation(expected);
  if (Array.isArray(read)) throw new Error(read.join());
  return checkExpectation(read as Expectation, seen(source), source);
};
const ANSWER = '{"order":{"total":30,"lines":[{"sku":"A","n":1},{"sku":"B","n":2}],"note":null},"ok":true}';

describe('a piece of JSON in `shows`', () => {
  // The case of the benchmark of beta.9: the answer was right and Foker said VIOLATED for both applications.
  it('is found whatever the order of the keys and the spaces', () => {
    const answer = '[{"sku":"MOL-3", "nombre":"Molinillo", "precio":4995, "stock":0}]';
    for (const text of [
      '"sku":"MOL-3","stock":0',
      '"stock":0,"sku":"MOL-3"',
      '{ "precio": 4995, "sku": "MOL-3" }',
      '"precio":4995,"sku":"MOL-3","stock":0',
    ])
      expect(check(text, answer), text).toBeNull();
  });

  it('is not found in two different objects, nor with another value or type', () => {
    const answer = '[{"sku":"A","stock":0},{"sku":"B","stock":3}]';
    expect(check('"sku":"A","stock":3', answer)).toMatchObject({ path: '[0].stock', expected: '3', actual: '0' });
    expect(check('"sku":"B","stock":"3"', answer)).toMatchObject({ reason: 'type_mismatch', path: '[1].stock' });
    // As text `"stock":3` is also the start of `"stock":30`.
    expect(check('"stock":3', '[{"stock":30}]')).not.toBeNull();
  });

  it('stays a text when it is not JSON', () => {
    expect(check('Molinillo', '<p>Molinillo</p>')).toBeNull();
    expect(check('Cafetera', '<p>Molinillo</p>')).toMatchObject({ reason: 'text_not_found' });
    expect(check('"name":"An', '{"name":"Ana"}')).toBeNull();
  });
});

describe('a place with its value', () => {
  it.each([
    ['the value', { path: 'order.total', equals: 30 }, null],
    ['another value', { path: 'order.total', equals: 25 }, ['order.total', '25', '30', 'value_mismatch']],
    ['another type', { path: 'order.total', equals: '30' }, ['order.total', '"30"', '30', 'type_mismatch']],
    ['a null that is there', { path: 'order.note', equals: null }, null],
    [
      'a null is not a missing field',
      { path: 'order.gone', equals: null },
      ['order.gone', 'null', '(nothing)', 'missing'],
    ],
    ['a null is not an empty text', { path: 'order.note', equals: '' }, ['order.note', '""', 'null', 'type_mismatch']],
    ['a field that is there', { path: 'order.note', exists: true }, null],
    [
      'a field that must not be',
      { path: 'order.total', exists: false },
      ['order.total', '(nothing)', '30', 'unexpected'],
    ],
    ['part of an object', { path: 'order.lines[1]', contains: { sku: 'B' } }, null],
    [
      'a whole object',
      { path: 'order.lines[1]', equals: { sku: 'B' } },
      ['order.lines[1].n', '(nothing)', '2', 'unexpected'],
    ],
    ['a longer array', { path: 'order.lines', contains: [{ sku: 'A' }] }, ['order.lines', '1', '2', 'length_mismatch']],
  ])('%s', (_name, expected, want) => {
    const failure = check(expected, ANSWER);
    if (!want) return expect(failure).toBeNull();
    expect(failure && [failure.path, failure.expected, failure.actual, failure.reason]).toEqual(want);
  });

  it('keeps the order of an array unless it says that it does not matter', () => {
    const swapped = [
      { sku: 'B', n: 2 },
      { n: 1, sku: 'A' },
    ];
    expect(check({ path: 'order.lines', equals: swapped }, ANSWER)).toMatchObject({ reason: 'order_mismatch' });
    expect(check({ path: 'order.lines', equals: swapped, unordered: true }, ANSWER)).toBeNull();
    expect(firstDifference([1, 1, 2], [1, 2, 2], { unordered: true })).not.toBeNull();
  });

  it('compares exact text when it is asked for', () => {
    expect(check({ text: '"total":30' }, ANSWER)).toBeNull();
    expect(check({ text: '"total": 30' }, ANSWER)).toMatchObject({ reason: 'text_not_found' });
    expect(check({ path: 'a', equals: 1 }, 'plain')).toMatchObject({ reason: 'not_json' });
  });

  it('does not take two large numbers for the same', () => {
    expect(firstDifference(readJsonValue('9007199254740993'), readJsonValue('9007199254740992'))).not.toBeNull();
    expect(firstDifference(readJsonValue('1.0'), readJsonValue('1'))).toBeNull();
  });

  it('never looks at what an object inherits', () => {
    expect(check({ path: 'constructor', exists: true }, '{}')).toMatchObject({ reason: 'missing' });
    expect(check({ path: '__proto__', exists: true }, '{}')).toMatchObject({ reason: 'missing' });
    expect(firstDifference(readJsonValue('{"__proto__":1}'), readJsonValue('{}'))).not.toBeNull();
  });
});

it('says enough to correct it, and nothing private', () => {
  const failure = check({ path: 'order.total', equals: 25 }, ANSWER);
  expect(failure && describeFailure(failure)).toBe('shows order.total: expected 25, got 30 (value_mismatch)');
  for (const [expected, answer] of [
    [{ path: 'token', equals: 'x1' }, '{"token":"abcdef0123"}'],
    [{ path: 'user', equals: { name: 'Ana' } }, '{"user":{"name":"Eva","password":"abcdef0123"}}'],
    [{ path: '', equals: [] }, '{"session_id":"abcdef0123"}'],
    ['"name":"Ana"', '{"apiKey":"abcdef0123"}'],
  ] as const)
    expect(JSON.stringify(check(expected, answer))).not.toContain('abcdef0123');
  expect((check('nothing', `"${'x'.repeat(5000)}"`)?.actual ?? '').length).toBeLessThan(100);
});

it('counts each request once, as data', () => {
  const answer = '[{"n":"Ana 1","id":1},{"id":11,"n":"Ana 11"},{"n":"Ana 1","id":2}]';
  expect(countShown('"n":"Ana 1"', seen(answer), answer)).toBe(2);
  expect(countShown('Ana 11', seen(answer), answer)).toBe(1);
});

it('refuses what it does not understand, with the reason', () => {
  expect(parsePath('items[0]["a key"].x')).toEqual(['items', 0, 'a key', 'x']);
  const file = (shows: string) =>
    `schema_version: 1\nmigration: MIG-0001\nscenarios:\n  - id: a\n    covers: [C01]\n    concurrent: { times: 2, send: { path: /x, form: { a: "{id}" } }, read: { path: /x }, shows: [${shows}] }\n`;
  expect(() => parseScenarios(file('{ path: a, equal: 1 }'))).toThrow(/unknown field equal/);
  expect(() => parseScenarios(file('{ path: a }'))).toThrow(/one of equals, contains or exists/);
  expect(parseScenarios(file('{ path: a, equals: null }, text')).scenarios[0]?.concurrent?.shows).toEqual([
    { path: 'a', equals: null },
    'text',
  ]);
});

describe('a burst recorded by an earlier version', () => {
  const file = parseScenarios(
    'schema_version: 1\nmigration: MIG-0001\nscenarios:\n  - id: a\n    covers: [C01]\n    concurrent: { times: 2, send: { path: /x, form: { a: "{id}" } }, read: { path: /x }, shows: [text] }\n',
  );
  const burst = (faults: object, checks?: 2) =>
    ({ statuses: { 200: 2 }, faults, inconclusive: null, ...(checks ? { checks } : {}) }) as never;
  it('does not blame the original for a `shows` that was read as text', () => {
    const old = { a: burst({ shows: 1 }) };
    const now = { a: burst({}, 2) };
    expect(concurrencyOf(file, {}, old, now).classification).toBe('INCONCLUSIVE');
    expect(compareBursts(file, old, now)[0]?.verdict).not.toBe('VERIFIED');
    // What it lost or repeated was counted right.
    expect(classify(burst({ lost: 1 }), now.a)).toBe('IMPROVED_BEHAVIOR');
  });
  it('says when both give the same answer to an expectation', () => {
    const failures = [{ check: 'shows', path: 'a', expected: '1', actual: '2', reason: 'value_mismatch' }];
    const same = { a: { ...(burst({ shows: 1 }, 2) as object), failures } as never };
    const result = concurrencyOf(file, {}, same, same);
    expect(result.classification).toBe('EXISTING_DEFECT');
    expect(result.scenarios[0]).toMatchObject({ checks: failures, hint: expect.stringContaining('scenarios.yaml') });
  });
});

it('shows nothing private of an answer that was looked at as text', () => {
  for (const source of ['{"password":"s3cretvalue"}', '<input name=password value=s3cretvalue>'])
    expect(JSON.stringify(check({ text: 'zzz' }, source)), source).not.toContain('s3cretvalue');
  expect(JSON.stringify(check('zzz', '<input name=password value=s3cretvalue>'))).not.toContain('s3cretvalue');
});

it('compares every digit of a large number, and refuses one that YAML already rounded', () => {
  expect(check('"n":9007199254740993', '{"n":9007199254740993}')).toBeNull();
  expect(check('"n":9007199254740993', '{"n":9007199254740992}')).toMatchObject({ reason: 'value_mismatch' });
  for (const n of ['9007199254740993', '12345678901234567890'])
    expect(parseExpectation({ path: '', contains: { a: [Number(n)] } })).toEqual([expect.stringContaining('digits')]);
  expect(Array.isArray(parseExpectation({ path: 'n', equals: Number.MAX_SAFE_INTEGER }))).toBe(false);
});

it('gives each element of a set the one that it needs', () => {
  const expected = { path: '', contains: [{ a: 1 }, { a: 1, b: 2 }], unordered: true };
  expect(check(expected, '[{"a":1,"b":2},{"a":1}]')).toBeNull();
  expect(check(expected, '[{"a":1,"b":2},{"a":2}]')).toMatchObject({ reason: 'missing' });
});

it('compares a long answer in a short time', () => {
  const rows = Array.from({ length: 20_000 }, (_, id) => ({ id, name: `n${id}`, tags: ['a', 'b'] }));
  const other = [...rows].reverse();
  const started = Date.now();
  expect(firstDifference(rows, other)).toMatchObject({ reason: 'order_mismatch' });
  expect(firstDifference(rows, other, { unordered: true })).toBeNull();
  expect(countShown('"name":"n7","id":7', { source: '', data: rows }, '')).toBe(1);
  const alike = Array.from({ length: 2000 }, (_, i) => ({ v: 'x', i }));
  const few = alike.map(() => ({ v: 'x' }));
  expect(firstDifference(few, alike, { partial: true, unordered: true })).toBeNull();
  // Three minutes were not enough when each try wrote what it had compared.
  expect(Date.now() - started).toBeLessThan(10_000);
}, 30_000);
