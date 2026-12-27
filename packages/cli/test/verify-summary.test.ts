import type { ScenarioResult } from '@foker/autofoker';
import { describe, expect, it } from 'vitest';
import { everyDifference, summarizeFailures } from '../src/commands/verify-summary.js';

const difference = (step: number, request: string, field: string, original: string, migrated: string) =>
  ({ step, request, field, original, migrated, accepted: null }) as ScenarioResult['differences'][number];
const scenario = (id: string, differences: ScenarioResult['differences']): ScenarioResult => ({
  id,
  covers: ['C03', 'R02'],
  verdict: differences.some((d) => !d.accepted) ? 'FAILED' : 'VERIFIED',
  steps: 30,
  evidence: 'requests',
  differences,
});

describe('summarizeFailures', () => {
  it('tells one fault once, however many steps pass through it', () => {
    const page = 'Falta el nombre '.repeat(12);
    const all = Array.from({ length: 8 }, (_, n) =>
      scenario(
        `form-${n}`,
        Array.from({ length: 10 }, (_, i) => [
          difference(i + 1, 'POST /pedir.php', 'status', '422', '200'),
          difference(i + 1, 'POST /pedir.php', 'text', page, 'Pedir turno'),
        ]).flat(),
      ),
    );
    const found = summarizeFailures([...all, scenario('ok', [])]);
    expect(found).toMatchObject({ passed: 1, failed: 8, components: ['C03'], later_steps: 72 });
    expect(found.problems).toHaveLength(1);
    expect(found.problems[0]).toContain('form-0 #1 POST /pedir.php: status «422» → «200» (+7: form-1');
    expect(JSON.stringify(found).length).toBeLessThan(400);
    // Nothing is lost: the whole answer has a line for each of them.
    expect(everyDifference(all)).toHaveLength(160);
  });

  it('never merges two faults that only look the same', () => {
    const start = 'Mi tienda de siempre, con todo lo de casa: ';
    const found = summarizeFailures([
      scenario('a', [difference(1, 'GET /?page=a', 'status', '200', '500')]),
      scenario('b', [difference(1, 'GET /?page=b', 'status', '200', '500')]),
      scenario('c', [difference(1, 'GET /', 'text', `${start}abierto`, `${start}cerrado`)]),
      scenario('d', [difference(1, 'GET /', 'text', `${start}12 €`, `${start}13 €`)]),
      { ...scenario('e', []), verdict: 'NOT_TESTED' },
    ]);
    expect(found.problems).toHaveLength(4);
    expect(found.problems[2]).toContain('abierto» → «');
    expect(found.problems[3]).toContain('12 €» → «');
    expect(found.not_tested).toBe(1);
  });

  it('keeps apart faults that are different, and counts the ones it does not print', () => {
    const found = summarizeFailures([
      scenario('a', [difference(1, 'GET /a', 'status', '200', '500')]),
      scenario('b', [difference(1, 'GET /b?x=1', 'text', 'one', 'two')]),
      scenario('c', [difference(1, 'GET /b?x=1', 'text', 'one', 'two')]),
      ...['d', 'e', 'f', 'g'].map((id) =>
        scenario(id, [difference(1, `GET /${id}`, 'connection', 'answers', 'Error')]),
      ),
    ]);
    expect(found.problems[0]).toContain('b #1 GET /b?x=1: text «one» → «two» (+1: c)');
    expect(found.problems.at(-1)).toBe('+2 more');
    expect(found.failed).toBe(7);
  });

  it('does not present as a fault what a person accepted', () => {
    const accepted = { ...difference(1, 'GET /', 'text', 'a', 'b'), accepted: 'asked for' };
    const found = summarizeFailures([scenario('x', [accepted, difference(2, 'GET /z', 'title', 'A', 'B')])]);
    expect(found.problems).toEqual(['x #2 GET /z: title «A» → «B»']);
    expect(found.later_steps).toBe(0);
  });
});
