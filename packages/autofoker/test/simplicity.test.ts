import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutofokerItem } from '@foker/schemas';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addTasks,
  applyPlan,
  backlogOf,
  foldTestInputs as foldInputs,
  isBareTests,
  mergeSiblings as mergePlain,
  NO_OWN_CRYPTO,
  optimizePrompt,
  plainUnits,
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

  it.each(['cancelled', 'paused'] as const)('does not fold tests that a person left %s', (status) => {
    const inputs = [{ title: 'Create profile page' }, { title: 'Write tests' }];
    const stopped = (cause: string) =>
      backlogOf([{ title: 'Write tests', status, stop: { cause } } as unknown as AutofokerItem]);
    expect(foldInputs(inputs, stopped('person_request'))).toEqual(inputs);
    expect(foldInputs(inputs, stopped('agent_cancel'))).toHaveLength(1);
  });
});

/** A content site: no administrator and no rule in free text, which would keep every unit apart. */
const SITE = {
  ...ANSWERS,
  acceptance: undefined,
  requirements: { ...ANSWERS.requirements, product: { type: 'blog' } },
};

/** Every unit is plain: what the names, roles and scopes decide on their own. */
const mergeSiblings = (items: AutofokerItem[]) => mergePlain(items, new Set(items.map((i) => i.title)));

describe('plainUnits', () => {
  type Over = { architecture?: object; constraints?: object; project?: object };
  const FIELDS = ['id', 'name'];
  const base = {
    entities: [
      { name: 'Post', fields: FIELDS },
      { name: 'Topic', fields: FIELDS },
    ],
    routes: [
      { path: '/', purpose: 'Home', auth: false },
      { path: '/about', purpose: 'About us', auth: false },
    ],
    auth: { method: 'email-password' },
  };
  const plain = ({ architecture, constraints, project }: Over = {}) => {
    const answers = {
      ...SITE,
      ...project,
      requirements: {
        ...SITE.requirements,
        architecture: { ...base, ...architecture },
        ...(constraints ? { constraints } : {}),
      },
    };
    return [...plainUnits(answers as never, resolveProject(answers as never, TARGET))];
  };

  it('are the entities and pages that declare enough to know', () => {
    expect(plain()).toEqual(['Modelo Post', 'Modelo Topic', 'Ruta /: Home', 'Ruta /about: About us']);
  });

  it.each([
    ['an integration', { architecture: { integrations: ['CRM'] } }],
    ['a security rule', { constraints: { security: ['Cifrar los datos'] } }],
    ['permissions', { project: { permissions: ['editor: posts'] } }],
    ['notifications', { project: { notifications: ['weekly email'] } }],
    ['an administration panel', { project: { admin_panel: true } }],
    ['an administrator', { architecture: { auth: { method: 'email-password', roles: ['admin'] } } }],
    ['roles', { architecture: { auth: { method: 'email-password', roles: ['editor'] } } }],
    ['a restriction', { project: { constraints: ['RGPD: datos personales'] } }],
    ['a quality requirement', { project: { non_functional: ['cifrar los datos'] } }],
    ['a secondary feature', { project: { secondary_features: ['pago con tarjeta'] } }],
    ['an acceptance rule', { project: { acceptance: ['solo el autor edita'] } }],
    ['a default that nobody declared', { architecture: { entities: undefined, routes: undefined } }],
  ] as [string, Over][])('are none with %s, which may speak about any of them', (_case, over) => {
    expect(plain(over)).toEqual([]);
  });

  it.each([
    ['declares no fields', undefined],
    ['refers to other data', ['id', 'owner_id']],
    ['holds something that Foker does not know', ['id', 'iban']],
  ])('leave out an entity that %s, and every page with it', (_case, fields) => {
    const entities = [base.entities[0], { name: 'Ledger', ...(fields ? { fields } : {}) }];
    expect(plain({ architecture: { entities } })).toEqual(['Modelo Post']);
  });

  it.each([
    'Patient',
    'Employee',
    'Customer',
    'Student',
    'Account',
    'Beneficiary',
    'MedicalRecord',
    'Transaction',
    'PatientPost',
    'Paciente',
    'Salary',
    'Quote',
  ])('leave out %s, whose fields say nothing of what it holds, and every page with it', (name) => {
    const entities = [base.entities[0], { name, fields: FIELDS }];
    expect(plain({ architecture: { entities } })).toEqual(['Modelo Post']);
  });

  it('leave out a page that is private, has no purpose, does not say that it is public or does more than show content', () => {
    const routes = [
      { path: '/', purpose: 'Home', auth: false },
      { path: '/a', purpose: 'x', auth: true },
      { path: '/b', auth: false },
      { path: '/blog', purpose: 'Blog' },
      { path: '/reset', purpose: 'Reading', auth: false },
      { path: '/news', purpose: 'Formulario de contacto', auth: false },
      { path: '/faq', purpose: '---', auth: false },
    ];
    expect(plain({ architecture: { routes } }).filter((t) => t.startsWith('Ruta'))).toEqual(['Ruta /: Home']);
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

  it('does not join by the old ids of a unit that lost its place', () => {
    const held = unit('T09', 'Modelo Old; Modelo Older', { joined: ['T02'] });
    const now = [unit('T01', 'Modelo Post'), unit('T02', 'Modelo Topic')];
    const first = { ...now[0], joined: ['T02'] } as AutofokerItem;
    expect(mergePlain(now, new Set(now.map((i) => i.title)), [first, held])).toHaveLength(1);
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
  const of = (over: object) =>
    ({ title: 'Do it', kind: 'feature', scope: [], deps: [], escalations: 0, origin: 'user', ...over }) as never;

  it('is there once, only for code and only when a person turned it on', () => {
    expect(simplicitySteps(balanced, of({}))).toEqual([`${SMALLEST_CHANGE} ${NO_OWN_CRYPTO}`]);
    for (const kind of ['docs', 'security', 'approval', 'test'])
      expect(simplicitySteps(balanced, of({ kind }))).toEqual([]);
    expect(simplicitySteps(null, of({}))).toEqual([]);
    expect(simplicitySteps({ schema_version: 1, execution: { policy: 'auto' } } as never, of({}))).toEqual([]);
  });

  it('leaves out the line on cryptography only for planned work that has none', () => {
    const data = { kind: 'data', origin: 'plan', title: 'Modelo Post' };
    expect(simplicitySteps(balanced, of(data))).toEqual([SMALLEST_CHANGE]);
    for (const other of [
      { origin: 'user' },
      { kind: 'feature' },
      { title: 'Modelo Session' },
      { scope: ['lib/auth/x.ts'] },
    ])
      expect(simplicitySteps(balanced, of({ ...data, ...other }))[0]).toContain(NO_OWN_CRYPTO);
  });

  it('costs little and names what may not be cut', () => {
    expect(SMALLEST_CHANGE.length).toBeLessThan(600);
    for (const word of ['validation', 'authorization', 'error handling', 'accessibility', 'tests', 'asked for'])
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
  const declared = (r: Route): Route => ({ purpose: 'Reading', auth: false, ...r });
  const FIELDS = ['id', 'name'];
  const answers = (routes: Route[]) => ({
    ...SITE,
    requirements: {
      ...SITE.requirements,
      architecture: {
        routes: routes.map(declared),
        entities: [
          { name: 'Product', fields: FIELDS },
          { name: 'Topic', fields: FIELDS },
        ],
      },
    },
  });
  const pages: Route[] = [{ path: '/', purpose: 'Inicio; lista de productos' }, { path: '/about' }];
  const plan = (routes = pages) => planProject(root, answers(routes), { mode: 'guided', target: TARGET });
  const begin = async () => {
    const begun = await plan();
    await applyPlan(root, begun, { mode: 'guided' });
    await new StateStore(root).update(async (state) => {
      for (const item of state.items) if (/^T/.test(item.id)) item.status = 'done';
    });
    return begun.items;
  };
  const joined = (items: AutofokerItem[]) => items.some((i) => i.title === 'Modelo Product; Modelo Topic');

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
    ['a purpose changes', [pages[0], { path: '/about', purpose: 'Historia' }, { path: '/faq' }]],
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

  it('and a task of the person waits for every part of a joined unit that is cut again', async () => {
    await set('balanced');
    const { items: first } = await applyPlan(root, await plan(), { mode: 'guided' });
    const both = first.find((i) => i.title.includes('/about'));
    expect(both?.joined).toHaveLength(1);
    await addTasks(root, [{ title: 'Export to CSV', deps: [both?.id as string] }], { defaultScope: ['src/**'] });
    const next = [pages[0] as Route, { path: '/about', auth: true }];
    const { items } = await applyPlan(root, await plan(next), { mode: 'guided' });
    const parts = items.filter((i) => i.title.startsWith('Ruta /')).map((i) => i.id);
    expect(parts).toHaveLength(2);
    expect(items.find((i) => i.title === 'Export to CSV')).toMatchObject({ status: 'pending', deps: parts });
  });

  it('and two pages that share files keep the pause and what waits for them when they are cut', async () => {
    await set('balanced');
    const list = [{ path: '/products' }, { path: '/products/[id]' }];
    const { items: first } = await applyPlan(root, await plan(list), { mode: 'guided' });
    const both = first.find((i) => i.title.includes('/products/[id]'));
    expect(both?.joined).toHaveLength(1);
    await addTasks(root, [{ title: 'Export to CSV', deps: [both?.id as string] }], { defaultScope: ['src/**'] });
    await new StateStore(root).update(async (state) => {
      const item = state.items.find((i) => i.id === both?.id);
      if (item) Object.assign(item, { status: 'paused', paused_from: 'pending' });
    });
    const cut = answers(list) as { requirements: { architecture: object } };
    Object.assign(cut.requirements.architecture, { integrations: ['CRM'] });
    const next = await planProject(root, cut, { mode: 'guided', target: TARGET });
    const { items } = await applyPlan(root, next, { mode: 'guided' });
    const parts = items.filter((i) => i.title.startsWith('Ruta /products'));
    expect(parts.map((i) => i.status)).toEqual(['paused', 'paused']);
    expect(items.find((i) => i.title === 'Export to CSV')?.deps).toEqual(parts.map((i) => i.id));
  });

  it('and what waited for a joined unit stops when one of its parts is replaced', async () => {
    await set('balanced');
    const { items: first } = await applyPlan(root, await plan(), { mode: 'guided' });
    const both = first.find((i) => i.title.includes('/about'));
    await addTasks(root, [{ title: 'Export to CSV', deps: [both?.id as string] }], { defaultScope: ['src/**'] });
    const { items } = await applyPlan(root, await plan([pages[0] as Route, { path: '/faq' }]), { mode: 'guided' });
    const mine = items.find((i) => i.title === 'Export to CSV');
    expect(mine?.status).toBe('paused');
    expect(mine?.blocked_reason).toContain('Ruta /about:');
  });

  it.each(['cancelled', 'paused'] as const)(
    'and a part of a %s unit that leaves the plan is not forgotten',
    async (status) => {
      await set('balanced');
      const routes = [...pages, { path: '/faq' }] as Route[];
      const { items: first } = await applyPlan(root, await plan(routes), { mode: 'guided' });
      const both = first.find((i) => i.title.includes('/about')) as AutofokerItem;
      expect(both.title).toContain('Ruta /faq:');
      await new StateStore(root).update(async (state) => {
        const item = state.items.find((i) => i.id === both.id);
        const stop = { cause: 'person_request', actor: 'cli:ana', action: 'cancel', at: '2026-01-01T00:00:00.000Z' };
        if (item) Object.assign(item, { status, stop, ...(status === 'paused' ? { paused_from: 'pending' } : {}) });
      });
      const holds = (items: AutofokerItem[], path: string) => items.filter((i) => i.title.includes(`Ruta ${path}:`));
      const { items: less } = await applyPlan(root, await plan([...pages]), { mode: 'guided' });
      expect(holds(less, '/faq')).toMatchObject([{ status, stop: { cause: 'person_request' }, task_id: null }]);
      expect(holds(less, '/faq')[0]?.title).not.toContain('/about');
      expect(holds(less, '/about')).toMatchObject([{ status: 'paused' }]);
      // The same plan again changes nothing, and the part comes back stopped.
      expect((await applyPlan(root, await plan([...pages]), { mode: 'guided' })).items).toEqual(less);
      const { items: more } = await applyPlan(root, await plan(routes), { mode: 'guided' });
      expect(holds(more, '/faq')).toMatchObject([{ status: 'paused', stop: { cause: 'person_request' } }]);
    },
  );

  it('and a page that enters a joined unit takes its pause and what waits for it', async () => {
    await set('balanced');
    const [about, list, detail] = [{ path: '/about' }, { path: '/products' }, { path: '/products/[id]' }] as Route[];
    await applyPlan(root, await plan([about, detail] as Route[]), { mode: 'guided' });
    const { items: second } = await applyPlan(root, await plan([about, detail, list] as Route[]), { mode: 'guided' });
    const alone = second.find((i) => i.title.startsWith('Ruta /products:'));
    expect(alone?.joined).toBeUndefined();
    await addTasks(root, [{ title: 'Export to CSV', deps: [alone?.id as string] }], { defaultScope: ['src/**'] });
    await new StateStore(root).update(async (state) => {
      const item = state.items.find((i) => i.id === alone?.id);
      if (item) Object.assign(item, { status: 'paused', paused_from: 'pending' });
    });
    const { items } = await applyPlan(root, await plan([about, list, detail] as Route[]), { mode: 'guided' });
    const now = items.find((i) => i.title.includes('Ruta /products:'));
    expect(now?.joined).toHaveLength(1);
    expect(now?.status).toBe('paused');
    expect(items.find((i) => i.title === 'Export to CSV')?.deps).toEqual([now?.id]);
  });

  it('but an entity that becomes delicate leaves the joined unit', async () => {
    await set('balanced');
    await begin();
    const delicate = answers(pages);
    (delicate.requirements.architecture.entities[1] as { fields: string[] }).fields = ['id', 'owner_id'];
    const next = await planProject(root, delicate, { mode: 'guided', target: TARGET });
    expect(next.items.filter((i) => i.kind === 'data').map((i) => i.title)).toEqual(['Modelo Product', 'Modelo Topic']);
  });

  it('but tasks of the person before the first plan do not decide it', async () => {
    await set('balanced');
    await addTasks(root, [{ title: 'Fix typo' }], { defaultScope: ['src/**'] });
    expect(joined((await plan()).items)).toBe(true);
  });
});
