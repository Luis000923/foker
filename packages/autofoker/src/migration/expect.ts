import { redact } from '../protect.js';

/**
 * What an answer has to show, and why it does not. JSON is compared as data: the order of the keys and the spaces mean
 * nothing, and the order of an array, a `null`, a missing field and the type of a value do. A text is compared as text
 * only when it was asked for as `text`, or when it is no piece of JSON.
 */

export interface ExpectAt {
  /** `order.total`, `items[0].sku`; empty for the whole answer. */
  path: string;
  /** The same value, with nothing more and nothing less. */
  equals?: unknown;
  /** At least these fields; what else the answer has does not matter. */
  contains?: unknown;
  exists?: boolean;
  /** Arrays that mean a set: the same elements in any order. */
  unordered?: boolean;
}
export type Expectation = string | { text: string } | ExpectAt;

export type Reason =
  | 'value_mismatch'
  | 'type_mismatch'
  | 'missing'
  | 'unexpected'
  | 'length_mismatch'
  | 'order_mismatch'
  | 'text_not_found'
  | 'not_found'
  | 'not_json';

export interface CheckFailure {
  check: string;
  path: string;
  expected: string;
  actual: string;
  reason: Reason;
}

/** An answer as it came and, when it is JSON, as data. */
export interface Seen {
  source: string;
  /** `undefined` when it is not JSON: `null` is a value. */
  data: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const MAX_VALUE = 80;
const PRIVATE = /pass|secret|token|cookie|session|authoriz|credential|api[-_]?key|clave|contrase/i;

/** Reads JSON without losing the digits of a large integer: two different numbers must not become the same. */
export function readJsonValue(text: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')
      ? BigInt(context?.source as string)
      : value;
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}
/** `JSON.stringify` for those values. */
export const writeJsonValue = (value: unknown): string =>
  typeof value === 'bigint'
    ? String(value)
    : Array.isArray(value)
      ? `[${value.map(writeJsonValue).join(',')}]`
      : isRecord(value)
        ? `{${Object.entries(value)
            .map(([k, v]) => `${JSON.stringify(k)}:${writeJsonValue(v)}`)
            .join(',')}}`
        : (JSON.stringify(value) ?? 'undefined');

/** Hides the value of a private field at any depth before a report shows it. */
const hidden = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(hidden)
    : isRecord(value)
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, PRIVATE.test(k) ? '[hidden]' : hidden(v)]))
      : value;
function shown(value: unknown, path: string): string {
  if (value === undefined) return '(nothing)';
  if (PRIVATE.test(path)) return '[hidden]';
  // Cut first with room to spare: a private value that starts in what is shown is still whole when it is looked for.
  const text = redact(writeJsonValue(hidden(value)).slice(0, 4000));
  return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE - 1)}…` : text;
}
/** An answer that is no data has no fields to hide: one that speaks of something private is not shown. */
const shownAnswer = (seen: Seen): string =>
  seen.data !== undefined
    ? shown(seen.data, '')
    : PRIVATE.test(seen.source)
      ? `[hidden: a text of ${seen.source.length} characters]`
      : shown(seen.source, '');

const typeOf = (v: unknown) =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'bigint' ? 'number' : typeof v;
const child = (path: string, key: string | number) =>
  typeof key === 'number'
    ? `${path}[${key}]`
    : /^[\p{L}_$][\p{L}\p{N}_$-]*$/u.test(key)
      ? path
        ? `${path}.${key}`
        : key
      : `${path}[${JSON.stringify(key)}]`;

type Found = Omit<CheckFailure, 'check'>;
interface Rules {
  /** Fields that the expected value does not name are allowed. */
  partial?: boolean;
  unordered?: boolean;
}

/** A number as its digits, so that a large one is the same whether it came as a number or as a `BigInt`. */
const digits = (v: number | bigint): string => (Number.isInteger(v) ? BigInt(v) : v).toString();
const sameScalar = (a: unknown, b: unknown): boolean =>
  a === b || (typeOf(a) === 'number' && typeOf(b) === 'number' && digits(a as number) === digits(b as number));

/** One text for each value: two values are the same when their texts are. `unordered` sorts the arrays. */
const keyOf = (value: unknown, unordered: boolean): string => {
  if (Array.isArray(value)) {
    const keys = value.map((x) => keyOf(x, unordered));
    return `[${(unordered ? keys.sort() : keys).join(',')}]`;
  }
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${keyOf(value[k], unordered)}`)
      .join(',')}}`;
  return typeOf(value) === 'number' ? digits(value as number) : String(JSON.stringify(value));
};

/** For each expected element, another one of the answer that meets it: the index of the first without one, or -1. */
function unmatched(expected: readonly unknown[], actual: readonly unknown[], rules: Rules): number {
  const owner = new Map<number, number>();
  const place = (i: number, tried: Set<number>): boolean => {
    // One that nobody has, first: it is the usual case, and it moves nothing.
    const free = actual.findIndex((x, j) => !owner.has(j) && same(expected[i], x, rules));
    if (free >= 0) {
      owner.set(free, i);
      return true;
    }
    for (let j = 0; j < actual.length; j++) {
      if (tried.has(j) || !same(expected[i], actual[j], rules)) continue;
      tried.add(j);
      const other = owner.get(j);
      // Its element may be content with another one: `{a}` leaves `{a, b}` to the one that needs both.
      if (other === undefined || place(other, tried)) {
        owner.set(j, i);
        return true;
      }
    }
    return false;
  };
  return expected.findIndex((_, i) => !place(i, new Set()));
}

/** Whether two values are the same. It writes nothing, so it can be asked of every element of a long answer. */
function same(expected: unknown, actual: unknown, rules: Rules): boolean {
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (rules.unordered)
      return rules.partial
        ? unmatched(expected, actual, rules) < 0
        : expected.length === actual.length && keyOf(expected, true) === keyOf(actual, true);
    return expected.length === actual.length && expected.every((x, i) => same(x, actual[i], rules));
  }
  if (isRecord(expected) && isRecord(actual)) {
    const keys = Object.keys(expected);
    return (
      (rules.partial || keys.length === Object.keys(actual).length) &&
      keys.every((k) => Object.hasOwn(actual, k) && same(expected[k], actual[k], rules))
    );
  }
  return sameScalar(expected, actual);
}

/** The first place where two values part, or null when they are the same. */
export function firstDifference(expected: unknown, actual: unknown, rules: Rules = {}, path = ''): Found | null {
  const at = (reason: Reason, ...[e, a, where]: [unknown?, unknown?, string?]): Found => ({
    path: where ?? path,
    expected: shown(e, where ?? path),
    actual: shown(a, where ?? path),
    reason,
  });
  if (typeOf(expected) !== typeOf(actual)) return at('type_mismatch', expected, actual);
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (rules.unordered) {
      if (same(expected, actual, rules)) return null;
      if (rules.partial) {
        const i = unmatched(expected, actual, rules);
        return at('missing', expected[i], undefined, child(path, i));
      }
      const left = new Map<string, number>();
      for (const x of actual) left.set(keyOf(x, true), (left.get(keyOf(x, true)) ?? 0) + 1);
      for (const [i, x] of expected.entries()) {
        const n = left.get(keyOf(x, true)) ?? 0;
        if (!n) return at('missing', x, undefined, child(path, i));
        left.set(keyOf(x, true), n - 1);
      }
      const extra = actual.findLast((x) => (left.get(keyOf(x, true)) ?? 0) > 0);
      return at('unexpected', undefined, extra);
    }
    const first = expected.findIndex((x, i) => i < actual.length && !same(x, actual[i], rules));
    if (first >= 0)
      return expected.length === actual.length && keyOf(expected, true) === keyOf(actual, true)
        ? at('order_mismatch', expected, actual)
        : firstDifference(expected[first], actual[first], rules, child(path, first));
    return expected.length === actual.length ? null : at('length_mismatch', expected.length, actual.length);
  }
  if (isRecord(expected) && isRecord(actual)) {
    for (const [key, value] of Object.entries(expected)) {
      if (!Object.hasOwn(actual, key)) return at('missing', value, undefined, child(path, key));
      const inside = firstDifference(value, actual[key], rules, child(path, key));
      if (inside) return inside;
    }
    const more = rules.partial ? undefined : Object.keys(actual).find((k) => !Object.hasOwn(expected, k));
    return more === undefined ? null : at('unexpected', undefined, actual[more], child(path, more));
  }
  return sameScalar(expected, actual) ? null : at('value_mismatch', expected, actual);
}

/** `items[0].sku` or `items.0.sku` or `["a key"]`, as the steps to walk. Null when it cannot be read. */
export function parsePath(path: string): (string | number)[] | null {
  const steps: (string | number)[] = [];
  const pattern = /\.?(?:\[(\d+)\]|\[("(?:[^"\\]|\\.)*")\]|([^.[\]]+))/y;
  while (pattern.lastIndex < path.length) {
    const found = pattern.exec(path);
    if (!found) return null;
    if (found[1] !== undefined) steps.push(Number(found[1]));
    else if (found[2] !== undefined)
      try {
        steps.push(JSON.parse(found[2]) as string);
      } catch {
        return null;
      }
    else steps.push(found[3] as string);
  }
  return steps;
}
function valueAt(data: unknown, steps: readonly (string | number)[]): { found: boolean; value: unknown } {
  let value = data;
  for (const step of steps) {
    if (Array.isArray(value) && /^\d+$/.test(String(step)) && Number(step) < value.length) value = value[Number(step)];
    else if (isRecord(value) && Object.hasOwn(value, String(step))) value = value[String(step)];
    else return { found: false, value: undefined };
  }
  return { found: true, value };
}

/** The data that a text writes as JSON: a whole object or array, or its fields without the braces. */
function fragment(text: string): Record<string, unknown> | unknown[] | null {
  const trimmed = text.trim();
  const candidates = /^[[{]/.test(trimmed) ? [trimmed] : /^"(?:[^"\\]|\\.)*"\s*:/.test(trimmed) ? [`{${trimmed}}`] : [];
  for (const candidate of candidates)
    try {
      const value = readJsonValue(candidate);
      if (Array.isArray(value) || (isRecord(value) && Object.keys(value).length)) return value;
    } catch {
      // Half a value, as `"name":"An`: it can only be looked for as text.
    }
  return null;
}

/** Every value inside an answer, with the place where it is. */
function* walk(value: unknown, path = ''): Generator<[string, unknown]> {
  yield [path, value];
  if (Array.isArray(value)) for (const [i, x] of value.entries()) yield* walk(x, child(path, i));
  else if (isRecord(value)) for (const [k, x] of Object.entries(value)) yield* walk(x, child(path, k));
}

const times = (text: string, part: string) => (part ? text.split(part).length - 1 : 0);

/** How often an answer shows a text. A piece of JSON is counted as data: once for each object that holds it. */
export function countShown(text: string, seen: Seen, canonical: string): number {
  const wanted = seen.data === undefined ? null : fragment(text);
  if (!wanted) return Math.max(times(canonical, text), times(seen.source, text));
  let n = 0;
  for (const [, value] of walk(seen.data)) if (same(wanted, value, { partial: !Array.isArray(wanted) })) n++;
  return n;
}

/** How near a value is to `wanted`: the fields that it has right, and then the ones that it has. It finds the place meant. */
const closeness = (wanted: Record<string, unknown>, value: unknown): number => {
  if (!isRecord(value)) return 0;
  const there = Object.entries(wanted).filter(([k]) => Object.hasOwn(value, k));
  return there.filter(([k, v]) => same(v, value[k], { partial: true })).length * 1000 + there.length;
};

/** Checks one expectation. Null when it is met; the answer says enough to correct it without reading this file. */
export function checkExpectation(
  expected: Expectation,
  seen: Seen,
  canonical: string,
  check = 'shows',
): CheckFailure | null {
  if (typeof expected === 'string') {
    if (countShown(expected, seen, canonical) > 0) return null;
    const wanted = seen.data === undefined ? null : fragment(expected);
    if (!wanted)
      return {
        check,
        path: '',
        expected: shown(expected, ''),
        actual: shownAnswer(seen),
        reason: 'text_not_found',
      };
    if (!Array.isArray(wanted)) {
      let best: { path: string; value: unknown; score: number } | null = null;
      for (const [path, value] of walk(seen.data)) {
        const score = closeness(wanted, value);
        if (score > (best?.score ?? 0)) best = { path, value, score };
      }
      const inside = best && firstDifference(wanted, best.value, { partial: true }, best.path);
      if (inside) return { check, ...inside };
    }
    return { check, path: '', expected: shown(wanted, ''), actual: shown(seen.data, ''), reason: 'not_found' };
  }
  if ('text' in expected)
    return seen.source.includes(expected.text)
      ? null
      : {
          check,
          path: '',
          expected: shown(expected.text, ''),
          actual: shownAnswer(seen),
          reason: 'text_not_found',
        };
  if (seen.data === undefined)
    return {
      check,
      path: expected.path,
      expected: 'JSON',
      actual: shownAnswer(seen),
      reason: 'not_json',
    };
  const { found, value } = valueAt(seen.data, parsePath(expected.path) ?? []);
  const wanted = expected.equals !== undefined ? expected.equals : expected.contains;
  if (expected.exists === false)
    return found
      ? { check, path: expected.path, expected: '(nothing)', actual: shown(value, expected.path), reason: 'unexpected' }
      : null;
  if (!found)
    return {
      check,
      path: expected.path,
      expected: shown(wanted === undefined ? 'any value' : wanted, expected.path),
      actual: '(nothing)',
      reason: 'missing',
    };
  if (wanted === undefined) return null;
  const rules: Rules = { partial: expected.equals === undefined, unordered: Boolean(expected.unordered) };
  const difference = firstDifference(wanted, value, rules, expected.path);
  return difference && { check, ...difference };
}

const rounded = (value: unknown): boolean =>
  typeof value === 'number'
    ? Number.isInteger(value) && !Number.isSafeInteger(value)
    : Array.isArray(value)
      ? value.some(rounded)
      : isRecord(value) && Object.values(value).some(rounded);

/** Reads one expectation of a scenario; the text is what is wrong with it. */
export function parseExpectation(x: unknown): Expectation | string[] {
  if (!isRecord(x)) return x === null || typeof x === 'object' ? ['a text or an object'] : String(x);
  const keys = Object.keys(x);
  if (keys.length === 1 && typeof x['text'] === 'string' && x['text']) return { text: x['text'] };
  const unknown = keys.filter((k) => !['path', 'equals', 'contains', 'exists', 'unordered'].includes(k));
  if (unknown.length) return [`unknown field ${unknown.join(', ')}`];
  const path = x['path'] ?? '';
  if (typeof path !== 'string' || !parsePath(path)) return ['path: use order.total or items[0].sku'];
  const said = ['equals', 'contains', 'exists'].filter((k) => k in x);
  if (said.length !== 1) return ['one of equals, contains or exists'];
  // The file was read as YAML, which already rounded it: a wrong answer could pass, and a right one fail.
  if (rounded(x['equals']) || rounded(x['contains']))
    return [`a number that large loses its digits here: write it as a piece of JSON, as '"id":12345678901234567890'`];
  if ('exists' in x && typeof x['exists'] !== 'boolean') return ['exists: true or false'];
  return {
    path,
    ...('equals' in x ? { equals: x['equals'] } : {}),
    ...('contains' in x ? { contains: x['contains'] } : {}),
    ...('exists' in x ? { exists: x['exists'] as boolean } : {}),
    ...(x['unordered'] === true ? { unordered: true } : {}),
  };
}

/** `order.total: expected 25, got 30 (value_mismatch)`. */
export const describeFailure = (f: CheckFailure): string =>
  `${f.check}${f.path ? ` ${f.path}` : ''}: expected ${f.expected}, got ${f.actual} (${f.reason})`;
