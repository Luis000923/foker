import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutofokerItem } from '@foker/schemas';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyPlan,
  foldTestInputs,
  isBareTests,
  isMerged,
  mergeSiblings,
  optimizePrompt,
  planItems,
  planProject,
  resolveProject,
  SMALLEST_CHANGE,
  simplicitySteps,
  topoOrder,
} from '../src/index.js';
import { ANSWERS, TARGET } from './helpers.js';

const balanced = { schema_version: 1, execution: { simplicity: 'balanced' } } as never;
const prompt = (text: string, on: boolean) =>
  optimizePrompt({ recognition: null, skills: [], text, language: 'en', balanced: on }).tasks;

describe('tests asked for with the work', () => {
  it.each([
    'Crea una API CRUD de pedidos con validación, base de datos y pruebas',
    'Add an orders endpoint and write tests',
    'Fix the search and add tests',
  ])('are a criterion of the unit: %s', (text) => {
    expect(prompt(text, false)).toHaveLength(2);
    const tasks = prompt(text, true);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.criteria.some((c) => c.source === 'requested' && /test|prueba/i.test(c.text))).toBe(true);
  });

  it('reach every unit of code of the request', () => {
    const out = foldTestInputs([{ title: 'Create auth' }, { title: 'Create dashboard' }, { title: 'Create tests' }]);
    expect(out.map((o) => o.acceptance)).toEqual([['Create tests'], ['Create tests']]);
  });

  it('stay a unit when they are a deliverable, stand alone or have no unit of code to go to', () => {
    for (const title of ['Add e2e tests', 'Añadir pruebas de carga', 'Write tests for the cart', 'Test the purchase'])
      expect(isBareTests(title), title).toBe(false);
    expect(foldTestInputs([{ title: 'Write tests' }])).toHaveLength(1);
    expect(foldTestInputs([{ title: 'Write the README docs' }, { title: 'Write tests' }])).toHaveLength(2);
  });

  it('are never dropped: a unit without room for one more criterion keeps them apart', () => {
    const full = { title: 'Create auth', acceptance: Array.from({ length: 20 }, (_, i) => `c${i}`) };
    expect(foldTestInputs([full, { title: 'Write tests' }])).toHaveLength(2);
  });
});

describe('mergeSiblings', () => {
  const unit = (id: string, title: string, over: Partial<AutofokerItem> = {}) =>
    ({
      id,
      title,
      agent: 'foker-database',
      kind: 'data',
      tier: 'standard',
      scope: [`lib/${id}.ts`],
      deps: [],
      spec: ['data'],
      skills: ['database-design'],
      tests: [`${id} works`],
      priority: 2,
      status: 'pending',
      task_id: null,
      attempts: 0,
      escalations: 0,
      evidence_hash: null,
      origin: 'plan',
      ...over,
    }) as AutofokerItem;

  it('joins twins and keeps every scope, test and dependency', () => {
    const items = planItems(resolveProject(ANSWERS as never, TARGET));
    const merged = mergeSiblings(items);
    const all = (list: AutofokerItem[], key: 'scope' | 'tests') => [...new Set(list.flatMap((i) => i[key]))].sort();
    expect(all(merged, 'scope')).toEqual(all(items, 'scope'));
    expect(all(merged, 'tests')).toEqual(all(items, 'tests'));
    expect(() => topoOrder(merged)).not.toThrow();
    expect(merged.filter((i) => !/^T/.test(i.id)).map((i) => i.id)).toEqual(
      items.filter((i) => !/^T/.test(i.id)).map((i) => i.id),
    );
  });

  it('redirects dependencies to the joined unit', () => {
    const out = mergeSiblings([
      unit('T01', 'Modelo A'),
      unit('T02', 'Modelo B'),
      unit('Q01', 'QA', { deps: ['T01', 'T02'] }),
    ]);
    expect(out.map((i) => [i.id, i.deps])).toEqual([
      ['T01', []],
      ['Q01', ['T01']],
    ]);
    expect(out[0]).toMatchObject({ title: 'Modelo A; Modelo B', tests: ['T01 works', 'T02 works'] });
  });

  it('leaves risky work, other roles and wide scopes alone', () => {
    expect(mergeSiblings([unit('T01', 'Modelo Payment'), unit('T02', 'Modelo Session')])).toHaveLength(2);
    expect(mergeSiblings([unit('T01', 'Modelo A'), unit('T02', 'Modelo B', { agent: 'foker-backend' })])).toHaveLength(
      2,
    );
    const wide = (id: string) => unit(id, `Modelo ${id}`, { scope: [1, 2, 3, 4].map((n) => `${id}/${n}.ts`) });
    expect(mergeSiblings([wide('T01'), wide('T02')])).toHaveLength(2);
  });

  it('does not change its input', () => {
    const items = [unit('T01', 'Modelo A'), unit('T02', 'Modelo B')];
    const before = structuredClone(items);
    mergeSiblings(items);
    expect(items).toEqual(before);
  });
});

describe('the rule in the brief', () => {
  it('is there once, only for code and only when a person turned it on', () => {
    expect(simplicitySteps(balanced, { kind: 'feature' })).toEqual([SMALLEST_CHANGE]);
    for (const kind of ['docs', 'security', 'approval', 'test'] as const)
      expect(simplicitySteps(balanced, { kind })).toEqual([]);
    expect(simplicitySteps(null, { kind: 'feature' })).toEqual([]);
    expect(simplicitySteps({ schema_version: 1, execution: { policy: 'auto' } } as never, { kind: 'feature' })).toEqual(
      [],
    );
  });

  it('costs little and names what may not be cut', () => {
    expect(SMALLEST_CHANGE.length).toBeLessThan(600);
    for (const word of [
      'validation',
      'authorization',
      'error handling',
      'accessibility',
      'tests',
      'asked for',
      'cryptography',
    ])
      expect(SMALLEST_CHANGE).toContain(word);
  });
});

describe('a run keeps the cut it began with', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'foker-simplicity-'));
    await mkdir(join(root, 'foker/config'), { recursive: true });
    await writeFile(join(root, 'foker.config.yaml'), 'version: 1\n');
  });
  afterEach(() => rm(root, { recursive: true, force: true }));
  const set = (value: string) =>
    writeFile(join(root, 'foker/config/models.yaml'), `schema_version: 1\nexecution: { simplicity: ${value} }\n`);
  const plan = () => planProject(root, ANSWERS, { mode: 'guided', target: TARGET });

  it.each([
    ['off', 'balanced'],
    ['balanced', 'off'],
  ])('from %s to %s', async (first, then) => {
    await set(first);
    const begun = await plan();
    expect(isMerged(begun.items)).toBe(first === 'balanced');
    await applyPlan(root, begun, { mode: 'guided' });
    await set(then);
    const again = await plan();
    expect(again.items.map((i) => i.title)).toEqual(begun.items.map((i) => i.title));
  });
});
