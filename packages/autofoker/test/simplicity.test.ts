import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutofokerItem } from '@foker/schemas';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addTasks,
  applyPlan,
  foldTestInputs as foldInputs,
  isBareTests,
  mergeSiblings,
  optimizePrompt,
  planItems,
  planProject,
  resolveProject,
  SMALLEST_CHANGE,
  StateStore,
  simplicitySteps,
  topoOrder,
} from '../src/index.js';
import { ANSWERS, TARGET } from './helpers.js';

const balanced = { schema_version: 1, execution: { simplicity: 'balanced' } } as never;
const foldTestInputs = (inputs: Parameters<typeof foldInputs>[0], existing: string[] = [], tested = false) =>
  foldInputs(inputs, new Map(existing.map((k) => [k, tested])));
const prompt = (text: string, on: boolean) =>
  optimizePrompt({
    recognition: null,
    skills: [],
    text,
    language: 'en',
    ...(on ? { balanced: { existing: new Map() } } : {}),
  }).tasks;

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

  it('are not other work on tests', () => {
    for (const title of [
      'fix the tests',
      'delete the tests',
      'refactor the tests',
      'elimina las pruebas',
      'arregla las pruebas',
      'Test the application',
      'pruebas de toda la aplicación',
    ])
      expect(isBareTests(title), title).toBe(false);
  });

  it.each([
    ['a unit that cannot take them', ['Fix the cart total', 'fix the security hole in login', 'add tests'], []],
    ['a unit that is already in the backlog', ['Create login page', 'write tests'], ['create login page']],
  ])('stay a unit with %s', (_case, titles, existing) => {
    const inputs = titles.map((title) => ({ title }));
    expect(foldTestInputs(inputs, existing)).toEqual(inputs);
  });

  it('are not added again when the backlog unit already has them', () => {
    const out = foldTestInputs([{ title: 'Create login page' }, { title: 'write tests' }], ['create login page'], true);
    expect(out.map((o) => o.title)).toEqual(['Create login page']);
  });

  it('reach the work written after them too', () => {
    const out = foldTestInputs(
      ['Create the dashboard', 'Create tests', 'Create the billing page'].map((title) => ({ title })),
    );
    expect(out.map((o) => [o.title, o.acceptance])).toEqual([
      ['Create the dashboard', ['Create tests']],
      ['Create the billing page', ['Create tests']],
    ]);
  });

  it('take away the narrower scope proposed for the work alone', () => {
    const [unit] = foldTestInputs([
      { title: 'Create the dashboard', scope: ['app/**'] },
      { title: 'write tests', scope: ['tests/**'] },
    ]);
    expect(unit).toEqual({ title: 'Create the dashboard', acceptance: ['write tests'] });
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

  it('leaves private pages, people, access and money alone', () => {
    const names = ['User', 'Role', 'Sessions', 'Tokens', 'Invoice', 'CreditCard', 'Pagos', 'Cuenta'];
    expect(mergeSiblings(names.map((n, i) => unit(`T0${i}`, `Modelo ${n}`)))).toHaveLength(names.length);
    const page = (id: string) => unit(id, `Ruta /${id}: x`, { kind: 'feature' });
    expect(mergeSiblings([page('T01'), page('T02')])).toHaveLength(2);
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
  type Route = { path: string; purpose?: string; auth?: boolean };
  const answers = (routes: Route[]) => ({
    ...ANSWERS,
    requirements: {
      ...ANSWERS.requirements,
      architecture: { routes, entities: [{ name: 'Product' }, { name: 'Customer' }] },
    },
  });
  const pages: Route[] = [{ path: '/', purpose: 'Inicio; Ruta de compra' }, { path: '/about' }];
  const plan = (routes = pages) => planProject(root, answers(routes), { mode: 'guided', target: TARGET });
  const begin = async () => {
    const begun = await plan();
    await applyPlan(root, begun, { mode: 'guided' });
    await new StateStore(root).update(async (state) => {
      for (const item of state.items) if (/^T/.test(item.id)) item.status = 'done';
    });
    return begun.items;
  };
  const joined = (items: AutofokerItem[]) => items.some((i) => i.title === 'Modelo Product; Modelo Customer');

  it.each([
    ['off', 'balanced'],
    ['balanced', 'off'],
  ])('from %s to %s', async (first, then) => {
    await set(first);
    const begun = await begin();
    expect(joined(begun)).toBe(first === 'balanced');
    await set(then);
    const again = await applyPlan(root, await plan(), { mode: 'guided' });
    expect(again.items.map((i) => i.title)).toEqual(begun.map((i) => i.title));
    expect(again.replanned).toMatchObject({ added: [], removed: [] });
  });

  it('and a new page does not open the joined ones again', async () => {
    await set('balanced');
    const pagesDone = (await begin()).find((i) => i.title.includes('/about'));
    const again = await applyPlan(root, await plan([...pages, { path: '/faq' }]), { mode: 'guided' });
    expect(again.items.find((i) => i.id === pagesDone?.id)).toMatchObject({ title: pagesDone?.title, status: 'done' });
    expect(again.items.find((i) => i.title.startsWith('Ruta /faq'))?.status).toBe('pending');
  });

  it.each([
    ['a purpose changes', [pages[0], { path: '/about', purpose: 'Otro' }, { path: '/faq' }]],
    ['the pages change order', [{ path: '/faq' }, pages[0], { path: '/about' }]],
    ['a page goes away', [pages[0], { path: '/faq' }]],
  ] as [string, Route[]][])('and paused work stays paused when %s', async (_case, routes) => {
    await set('balanced');
    await applyPlan(root, await plan([...pages, { path: '/faq' }]), { mode: 'guided' });
    await new StateStore(root).update(async (state) => {
      for (const item of state.items)
        if (/^T/.test(item.id)) Object.assign(item, { status: 'paused', paused_from: 'pending' });
    });
    const again = await applyPlan(root, await plan(routes), { mode: 'guided' });
    expect(again.items.filter((i) => /^T/.test(i.id) && i.status !== 'paused')).toEqual([]);
  });

  it('and a state that cannot be read does not stop a plan that writes nothing', async () => {
    await set('off');
    await begin();
    await writeFile(join(root, '.foker/autofoker/state.json'), '{broken');
    expect((await plan()).items.length).toBeGreaterThan(0);
  });

  it('and what waited for a joined unit waits for the part that leaves it', async () => {
    await set('balanced');
    await applyPlan(root, await plan([...pages, { path: '/faq' }]), { mode: 'guided' });
    const next = [pages[0] as Route, { path: '/about', auth: true }, { path: '/faq' }];
    const { items } = await applyPlan(root, await plan(next), { mode: 'guided' });
    const about = items.find((i) => i.title.startsWith('Ruta /about'))?.id;
    expect(about).toBeDefined();
    for (const id of ['Q01', 'S01']) expect(items.find((i) => i.id === id)?.deps, id).toContain(about);
  });

  it('but tasks of the person before the first plan do not decide it', async () => {
    await set('balanced');
    await addTasks(root, [{ title: 'Fix typo' }], { defaultScope: ['src/**'] });
    expect(joined((await plan()).items)).toBe(true);
  });
});
