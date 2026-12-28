import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { isolatedEnv } from '../../../scripts/lib/isolation.mjs';
import { cutsOf, partsFor } from './fixtures/cuts.js';

const every = (writes: number) => Array.from({ length: writes }, (_, i) => i + 1);

it.each([1, 7, 63, 130, 131])('FOKER_FAULTS=all cuts each one of %i writes once, between all the parts', (writes) => {
  const parts = partsFor('all');
  expect(parts).toHaveLength(4);
  expect(parts.flatMap((part) => cutsOf(writes, part, true)).sort((a, b) => a - b)).toEqual(every(writes));
});

it('Linux cuts every write without the variable', () => {
  const [whole] = partsFor(undefined);
  expect(partsFor('')).toEqual([whole]);
  expect(whole && cutsOf(130, whole, true)).toEqual(every(130));
});

it('the sample is always the same: the first three, the last five and one of each seven', () => {
  const [whole] = partsFor(undefined);
  const sample = whole && cutsOf(63, whole, false);
  expect(sample).toEqual([1, 2, 3, 7, 14, 21, 28, 35, 42, 49, 56, 59, 60, 61, 62, 63]);
  expect(whole && cutsOf(130, whole, false)).toHaveLength(25);
});

it('the variable reaches the tests, and the nightly run and the CI of a stable tag set it', () => {
  expect(isolatedEnv({ root: tmpdir(), base: { FOKER_FAULTS: 'all' } }).env['FOKER_FAULTS']).toBe('all');
  const workflow = (name: string) =>
    readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), 'utf8');
  expect(workflow('nightly.yml')).toMatch(/^ {10}FOKER_FAULTS: all$/m);
  expect(workflow('ci.yml')).toContain("FOKER_FAULTS: ${{ startsWith(github.ref, 'refs/tags/v') && 'all' || '' }}");
});
