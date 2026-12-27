import { TaskStore } from '@foker/engine';
import type { AutofokerItem, AutofokerState } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import {
  addTasks,
  applyPlan,
  cancelItem,
  claimItem,
  mergeSiblings,
  nextItems,
  plainUnits,
  planItems,
  planProject,
  reconcile,
  reconcilePlan,
  resolveProject,
  StateStore,
  waitingItems,
} from '../src/index.js';
import { ANSWERS, commitAll, project, TARGET, work } from './helpers.js';

type Route = { path: string; purpose?: string; auth?: boolean };
interface Needs {
  entities: string[];
  routes: Route[];
  auth?: string;
  integrations?: string[];
  fields?: string[];
}
const page = (path: string, auth = false): Route => ({ path, purpose: 'Reading', auth });
const answers = (n: Needs) => ({
  ...ANSWERS,
  // No administrator and no rule in free text: they would keep every unit apart (ADR-078).
  acceptance: undefined,
  requirements: {
    ...ANSWERS.requirements,
    product: { type: 'blog' },
    architecture: {
      auth: { method: n.auth ?? 'email-password' },
      entities: n.entities.map((name) => ({ name, ...(n.fields ? { fields: n.fields } : {}) })),
      routes: n.routes,
      integrations: n.integrations ?? [],
    },
  },
});
const planOf = (n: Needs) => planItems(resolveProject(answers(n) as never, TARGET));
const stateOf = (items: AutofokerItem[]) => ({ items, phase: 'development' }) as unknown as AutofokerState;
const AT = '2026-01-01T00:00:00.000Z';
const replan = (items: AutofokerItem[], next: Needs) =>
  reconcilePlan(stateOf(structuredClone(items)), planOf(next), [], AT);
const finished = (n: Needs) => planOf(n).map((i): AutofokerItem => ({ ...i, status: 'done' }));
const named = (items: AutofokerItem[], start: string) => items.find((i) => i.title.startsWith(start)) as AutofokerItem;
const asked = (over: Partial<AutofokerItem>): AutofokerItem => ({
  ...(planOf({ entities: ['A'], routes: [page('/')] })[0] as AutofokerItem),
  id: 'U01',
  title: 'Asked by the person',
  origin: 'user',
  scope: ['src/asked.ts'],
  ...over,
});
const dangling = (items: AutofokerItem[]) => {
  const ids = new Set(items.map((i) => i.id));
  return items.flatMap((i) => i.deps.filter((d) => !ids.has(d)).map((d) => `${i.id}->${d}`));
};

describe('a page that changes who may see it', () => {
  const open: Needs = { entities: ['A'], routes: [page('/'), page('/x')] };
  const shut: Needs = { entities: ['A'], routes: [page('/'), page('/x', true)] };

  it('waits for the authentication when it becomes private', () => {
    const { items } = replan(planOf(open), shut);
    expect(named(items, 'Ruta /x').deps).toContain(named(items, 'Autenticación').id);
    expect(named(items, 'Ruta /x').tests.join()).toContain('exige sesión');
  });

  it.each([
    ['private', open, shut],
    ['public', shut, open],
  ])('is not done any more when it becomes %s, nor is what spoke about it', (_case, from, to) => {
    const { items, reopened } = replan(finished(from), to);
    const x = named(items, 'Ruta /x');
    expect(x).toMatchObject({ status: 'pending', evidence_hash: null, task_id: null });
    expect(reopened.sort()).toEqual([x.id, named(items, 'SEO').id, 'Q01', 'S01', 'O01', 'L01'].sort());
    expect(named(items, 'Ruta /:').status).toBe('done');
    expect(named(items, 'Autenticación').status).toBe('done');
  });

  it('opens the private pages again when the way to sign in changes', () => {
    const { items } = replan(finished(shut), { ...shut, auth: 'sso' });
    expect(named(items, 'Autenticación').status).toBe('pending');
    expect(named(items, 'Ruta /x').status).toBe('pending');
    expect(named(items, 'Ruta /:').status).toBe('done');
  });

  it('cannot be private in a plan without authentication', () => {
    expect(() => planOf({ ...shut, auth: 'none' })).toThrow(/auth: true/);
    expect(() => planOf({ ...open, auth: 'none' })).not.toThrow();
  });
});

describe('a plan that gets smaller or larger', () => {
  const big: Needs = { entities: ['A', 'B'], routes: [page('/'), page('/x'), page('/y')] };

  it('leaves no dependency on work that is not there, and quality and security keep all that is', () => {
    const { items } = replan(planOf(big), { entities: ['A'], routes: [page('/')] });
    expect(dangling(items)).toEqual([]);
    const units = items.filter((i) => /^T/.test(i.id)).map((i) => i.id);
    for (const id of ['Q01', 'S01']) expect(items.find((i) => i.id === id)?.deps).toEqual(units);
  });

  it('opens quality and security again for a page that they did not see', () => {
    const { items } = replan(finished(big), { ...big, routes: [...big.routes, page('/z', true)] });
    for (const id of ['Q01', 'S01', 'O01', 'L01']) expect(items.find((i) => i.id === id)?.status).toBe('pending');
  });

  it('opens a unit again when what it has to prove changes', () => {
    const before = finished({ ...big, fields: ['id', 'name'] });
    expect(named(replan(before, { ...big, fields: ['id', 'name', 'email'] }).items, 'Modelo A').status).toBe('pending');
  });

  it('changes nothing when nothing changed', () => {
    const before = finished(big);
    expect(replan(before, big)).toMatchObject({ items: before, added: [], reopened: [], removed: [], busy: [] });
  });
});

describe('work that the plan did not write', () => {
  const two: Needs = { entities: ['A', 'B'], routes: [page('/'), page('/x')] };
  const less: Needs = { entities: ['A'], routes: [page('/'), page('/x')] };

  it('stays, and follows the unit it waits for to its new id', () => {
    const before = planOf(two);
    const x = named(before, 'Ruta /x').id;
    const { items } = replan([...before, asked({ deps: [x] })], less);
    const now = named(items, 'Ruta /x').id;
    expect(now).not.toBe(x);
    expect(items.find((i) => i.id === 'U01')).toMatchObject({ status: 'pending', deps: [now] });
  });

  it('stops and says why when what it needed left the plan without being done', () => {
    const before = planOf(two);
    const { items } = replan([...before, asked({ deps: [named(before, 'Modelo B').id] })], less);
    const mine = items.find((i) => i.id === 'U01');
    expect(mine).toMatchObject({ status: 'paused', paused_from: 'pending', deps: [], stop: { cause: 'interrupted' } });
    expect(mine?.blocked_reason).toContain('Modelo B');
  });

  it('goes on when what it needed was verified before it left', () => {
    const before = finished(two);
    const { items } = replan([...before, asked({ deps: [named(before, 'Modelo B').id] })], less);
    expect(items.find((i) => i.id === 'U01')).toMatchObject({ status: 'pending', deps: [] });
  });

  it('keeps the fixes that the performance gate waits for', () => {
    const before = [...planOf(two), asked({})];
    before.find((i) => i.id === 'O01')?.deps.push('U01');
    const { items } = replan(before, less);
    expect(items.find((i) => i.id === 'O01')?.deps).toEqual(['Q01', 'S01', 'U01']);
    expect(dangling(items)).toEqual([]);
  });

  it('does not make delivery wait for a gate that a person cancelled', () => {
    const before = planOf(two).map((i): AutofokerItem => (i.id === 'O01' ? { ...i, status: 'cancelled' } : i));
    expect(replan(before, less).items.find((i) => i.id === 'L01')?.deps).toEqual(['Q01', 'S01']);
  });
});

it('a pause goes with the work when its id changes, and does not stop other work', () => {
  const before = planOf({ entities: ['A', 'B'], routes: [page('/'), page('/x')] });
  Object.assign(named(before, 'Ruta /:'), { status: 'paused', paused_from: 'pending' });
  const { items } = replan(before, { entities: ['A'], routes: [page('/'), page('/x')] });
  expect(items.filter((i) => i.status === 'paused').map((i) => i.title)).toEqual(['Ruta /: Reading']);
});

describe('units that share files', () => {
  const list: Needs = { entities: ['A', 'B'], routes: [page('/'), page('/p'), page('/p/[id]')] };
  const less = { ...list, entities: ['A'] };

  it('keep each one its pause and what waits for it', () => {
    const before = planOf(list);
    const detail = named(before, 'Ruta /p/[id]');
    Object.assign(detail, { status: 'paused', paused_from: 'pending' });
    const { items } = replan([...before, asked({ deps: [detail.id] })], less);
    expect(items.filter((i) => i.status === 'paused').map((i) => i.title)).toEqual(['Ruta /p/[id]: Reading']);
    expect(items.find((i) => i.id === 'U01')?.deps).toEqual([named(items, 'Ruta /p/[id]').id]);
  });

  it('are told apart by their path when their purposes change too', () => {
    const before = planOf(list);
    const p = named(before, 'Ruta /p:');
    Object.assign(p, { status: 'paused', paused_from: 'pending' });
    const routes = less.routes.map((r) => ({ ...r, purpose: 'other' }));
    const { items } = replan([...before, asked({ deps: [p.id] })], { ...less, routes });
    expect(items.filter((i) => i.status === 'paused').map((i) => i.title)).toEqual(['Ruta /p: other']);
    expect(items.find((i) => i.id === 'U01')?.deps).toEqual([named(items, 'Ruta /p:').id]);
  });

  it('do not stop the authentication with the login page', () => {
    const needs = { ...list, routes: [page('/'), page('/login')] };
    const before = planOf(needs);
    Object.assign(named(before, 'Ruta /login'), { status: 'paused', paused_from: 'pending' });
    const { items } = replan(before, { ...needs, entities: ['A'] });
    expect(items.filter((i) => i.status === 'paused').map((i) => i.title)).toEqual(['Ruta /login: Reading']);
  });
});

describe('work cancelled to change the plan', () => {
  const small: Needs = { entities: ['A'], routes: [page('/')] };
  const more = { ...small, routes: [page('/'), page('/x')] };
  const cancelled = (id: string) =>
    finished(small).map((i): AutofokerItem => (i.id === id ? { ...i, status: 'cancelled', task_id: 'tsk_1' } : i));

  it.each(['Q01', 'S01', 'L01'])('opens %s again when what it covers changes, and only then', (id) => {
    expect(replan(cancelled(id), more).items.find((i) => i.id === id)?.status).toBe('pending');
    expect(replan(cancelled(id), small).items.find((i) => i.id === id)?.status).toBe('cancelled');
  });

  it('does not open the performance gate again', () => {
    expect(replan(cancelled('O01'), more).items.find((i) => i.id === 'O01')?.status).toBe('cancelled');
  });

  it.each(['Q01', 'S01'])('does not open the gate again for a cancelled %s', (id) => {
    const before = cancelled(id);
    const gate = before.find((i) => i.id === 'O01') as AutofokerItem;
    gate.deps = gate.deps.filter((d) => d !== id);
    expect(replan(before, small).added).toEqual([]);
  });

  it('asks for another task than the cancelled one', () => {
    expect(replan(cancelled('Q01'), more).items.find((i) => i.id === 'Q01')).toMatchObject({ budget_requeues: 1 });
  });
});

describe('a paused unit that the new plan does not have', () => {
  const two: Needs = { entities: ['A', 'B'], routes: [page('/')] };

  it('stays under a free id when other work takes its own, and gets its place back', () => {
    const before = planOf(two);
    const b = named(before, 'Modelo B');
    Object.assign(b, { status: 'paused', paused_from: 'pending', next_action: `foker autofoker unpause ${b.id}` });
    const { items } = replan([...before, asked({ deps: [b.id] })], { ...two, entities: ['A', 'C'] });
    expect(named(items, 'Modelo C')).toMatchObject({ id: b.id, status: 'pending' });
    const held = named(items, 'Modelo B');
    expect(held).toMatchObject({ status: 'paused', next_action: `foker autofoker unpause ${held.id}` });
    expect(items.find((i) => i.id === 'U01')?.deps).toEqual([held.id]);
    const back = replan(items, two).items.filter((i) => i.title === 'Modelo B');
    expect(back).toMatchObject([{ id: b.id, status: 'paused' }]);
  });

  it('does not open quality again each time the same plan is made', () => {
    const before = finished(two);
    Object.assign(named(before, 'Modelo B'), { status: 'paused', paused_from: 'pending' });
    const less = { ...two, entities: ['A'] };
    const { items } = replan(before, less);
    for (const i of items) if (i.status === 'pending') i.status = 'done';
    expect(replan(items, less).added).toEqual([]);
  });

  it('does not keep a second copy of work that only changed its id', () => {
    const before = planOf(two);
    const seo = named(before, 'SEO');
    const { items } = replan([...before, asked({ status: 'paused', paused_from: 'pending', deps: [seo.id] })], {
      ...two,
      entities: ['A'],
    });
    const now = items.filter((i) => i.title === seo.title);
    expect(now).toHaveLength(1);
    expect(items.find((i) => i.id === 'U01')?.deps).toEqual([now[0]?.id]);
  });

  it('is refused when its task is alive and the plan changes the work', () => {
    const before = planOf(two);
    const b = named(before, 'Modelo B');
    Object.assign(b, { status: 'paused', paused_from: 'blocked', task_id: 'tsk_live' });
    const next = planOf({ ...two, fields: ['id', 'other'] });
    const run = (live: string[]) => reconcilePlan(stateOf(before), next, [], AT, new Set(live)).busy;
    expect(run(['tsk_live'])).toEqual([b.id]);
    expect(run([])).toEqual([]);
  });
});

it('opens quality again when an older version left it done without seeing a page', () => {
  const needs: Needs = { entities: ['A'], routes: [page('/'), page('/x')] };
  const before = finished(needs);
  const q = before.find((i) => i.id === 'Q01') as AutofokerItem;
  q.deps = q.deps.filter((d) => d !== named(before, 'Ruta /x').id);
  const { items, reopened } = replan(before, needs);
  expect(reopened).toEqual(['Q01', 'O01', 'L01']);
  expect(replan(items, needs).reopened).toEqual([]);
});

it('says what is missing in a state written by a version that left loose dependencies', () => {
  const items = [asked({ deps: ['T09'] })];
  expect(waitingItems(items, new Set())).toMatchObject([
    { id: 'U01', reason: 'depends_on_missing', waits_on: ['T09'] },
  ]);
});

describe('over real tasks', () => {
  const start = async (needs: Needs) => {
    const env = await project();
    const store = new StateStore(env.root);
    const plan = async (n: Needs) => {
      const done = await applyPlan(
        env.root,
        await planProject(env.root, answers(n), { mode: 'full', target: TARGET }),
        { mode: 'full' },
      );
      commitAll(env.root);
      return done;
    };
    const ready = () =>
      store.update(async (s) => {
        for (const i of s.items) if (/^[PAD]/.test(i.id)) i.status = 'done';
      });
    const get = async (title: string) => named((await store.load()).items, title);
    const finish = async (title: string) => {
      const { id } = await get(title);
      await claimItem(env.root, id);
      const item = await get(title);
      await work(env.root, env.trustBaseDir, item.task_id as string, item.scope, env.write);
      await reconcile(env.root, { trustBaseDir: env.trustBaseDir });
      commitAll(env.root);
      return get(title);
    };
    await plan(needs);
    await ready();
    return { env, store, plan, get, finish };
  };
  const both: Needs = { entities: ['A', 'B'], routes: [page('/')] };

  it('work that comes back to the plan is not done with the evidence of the first time', async () => {
    const run = await start(both);
    const first = await run.finish('Modelo B');
    expect(first.status).toBe('done');
    await run.plan({ ...both, entities: ['A'] });
    await run.plan(both);
    const { id } = await run.get('Modelo B');
    await claimItem(run.env.root, id);
    await reconcile(run.env.root, { trustBaseDir: run.env.trustBaseDir });
    const again = await run.get('Modelo B');
    expect(again.status).toBe('claimed');
    expect(again.task_id).not.toBe(first.task_id);
  }, 60_000);

  it('other work can use the id of finished work', async () => {
    const run = await start(both);
    const first = await run.finish('Modelo B');
    await run.plan({ ...both, entities: ['A', 'C'] });
    expect((await run.get('Modelo C')).id).toBe(first.id);
    expect((await run.finish('Modelo C')).status).toBe('done');
  }, 60_000);

  it('a live task that a cut claim left for other work is closed', async () => {
    const run = await start(both);
    const { id } = await run.get('Modelo B');
    const before = await run.store.load();
    await claimItem(run.env.root, id);
    const left = (await run.get('Modelo B')).task_id as string;
    await run.store.update(async (s) => void Object.assign(s, before));
    await run.plan({ ...both, entities: ['A', 'C'] });
    await claimItem(run.env.root, id);
    const tasks = new TaskStore(run.env.root);
    expect((await tasks.get(left)).state).toBe('CANCELLED');
    expect((await tasks.get((await run.get('Modelo C')).task_id as string)).state).toBe('RUNNING');
  }, 60_000);

  it('a plan that changes work in progress is refused before it writes', async () => {
    const run = await start(both);
    const { id } = await run.get('Modelo B');
    await claimItem(run.env.root, id);
    const before = await run.store.load();
    await expect(run.plan({ ...both, entities: ['A'] })).rejects.toMatchObject({ code: 'FKR-TSK-002' });
    expect(await run.store.load()).toEqual(before);
    // A page more does not touch it.
    await run.plan({ ...both, routes: [page('/'), page('/new')] });
    expect((await run.get('Modelo B')).status).toBe('claimed');
  }, 60_000);

  it('after cancelling and planning again the unit can be claimed', async () => {
    const run = await start({ ...both, fields: ['id'] });
    const { id } = await run.get('Modelo B');
    await claimItem(run.env.root, id);
    const next = { ...both, fields: ['id', 'name'] };
    await expect(run.plan(next)).rejects.toMatchObject({ code: 'FKR-TSK-002' });
    await cancelItem(run.env.root, id);
    await run.plan(next);
    await claimItem(run.env.root, id);
    expect((await run.get('Modelo B')).status).toBe('claimed');
  }, 60_000);

  it('a plan that writes nothing does not need a state that can be read', async () => {
    const run = await start(both);
    run.env.write('.foker/autofoker/state.json', '{broken');
    const plan = await planProject(run.env.root, answers(both), { mode: 'full', target: TARGET });
    expect(plan.items.length).toBeGreaterThan(0);
    await expect(applyPlan(run.env.root, plan, { mode: 'full' })).rejects.toThrow();
  }, 60_000);

  it('a claim does not cancel the live task of a paused unit that lost its id', async () => {
    const run = await start(both);
    const { id } = await run.get('Modelo B');
    await claimItem(run.env.root, id);
    const live = (await run.get('Modelo B')).task_id as string;
    await run.store.update(async (s) => {
      Object.assign(named(s.items, 'Modelo B'), { status: 'paused', paused_from: 'blocked' });
    });
    // Its count goes with it, so the token of the next unit with the id is the same.
    await run.plan({ ...both, entities: ['A'] });
    await run.plan({ ...both, entities: ['A', 'C'] });
    await run.store.update(async (s) => {
      const c = named(s.items, 'Modelo C');
      c.id = id;
      delete c.budget_requeues;
    });
    await claimItem(run.env.root, id);
    expect((await new TaskStore(run.env.root).get(live)).state).toBe('RUNNING');
    expect((await run.get('Modelo C')).task_id).not.toBe(live);
  }, 60_000);

  it('the tasks of the person are still there', async () => {
    const run = await start(both);
    await addTasks(run.env.root, [{ title: 'Export to CSV' }], { defaultScope: ['src/**'] });
    await run.plan({ ...both, entities: ['A'] });
    expect((await run.get('Export to CSV')).status).toBe('pending');
  }, 60_000);
});

/**
 * Random sequences, not a proof. The seed of a failure is in its message: add it to `SEEDS` to keep it.
 */
describe('sequences of changes', () => {
  const SEEDS = Array.from({ length: 150 }, (_, i) => i + 1);
  const random = (seed: number) => {
    let a = seed;
    return (n: number) => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
  };

  let joined = 0;
  const CASES = SEEDS.flatMap((seed) => [[seed, 'off'] as const, [seed, 'balanced'] as const]);

  it.each(CASES)('keep the graph whole: seed %i, simplicity %s', (seed, simplicity) => {
    const pick = random(seed);
    const log: string[] = [];
    const many = simplicity === 'balanced';
    // A run joins only when it begins, so it has to begin with something to join.
    const needs: Needs = {
      entities: many ? ['Post', 'Tag', 'Topic'] : ['A'],
      routes: many ? [page('/'), page('/a'), page('/a/[id]')] : [page('/')],
      integrations: [],
      fields: ['id', 'name'],
    };
    const cut = (items?: AutofokerItem[]) => {
      if (simplicity === 'off') return planOf(needs);
      const said = answers(needs) as never;
      const units = items?.filter((i) => /^T/.test(i.id));
      return mergeSiblings(planOf(needs), plainUnits(said, resolveProject(said, TARGET)), units);
    };
    let state = stateOf(cut());
    let serial = 0;
    const flip = <T>(list: T[], value: T) => {
      const at = list.indexOf(value);
      if (at >= 0) list.splice(at, 1);
      else list.splice(pick(list.length + 1), 0, value);
    };
    const change = () => {
      const what = pick(6);
      if (what === 0)
        flip(needs.entities, (many ? ['Post', 'Tag', 'Topic', 'User'] : ['A', 'B', 'C', 'User'])[pick(4)] as string);
      if (what === 1) {
        const path = ['/a', '/a/[id]', '/login'][pick(3)] as string;
        const at = needs.routes.findIndex((r) => r.path === path);
        if (at >= 0) needs.routes.splice(at, 1);
        else needs.routes.splice(pick(needs.routes.length + 1), 0, page(path, pick(2) === 1));
      }
      if (what === 2) {
        const route = needs.routes[pick(needs.routes.length)] as Route;
        route.auth = !route.auth;
      }
      if (what === 3) needs.auth = ['email-password', 'sso', 'none'][pick(3)] as string;
      if (what === 4) flip(needs.integrations as string[], ['Stripe', 'Mail'][pick(2)] as string);
      if (what === 5) needs.routes.reverse();
      if (!needs.entities.length) needs.entities.push('A');
      if (needs.auth === 'none') for (const r of needs.routes) r.auth = false;
    };
    const check = () => {
      const { items } = state;
      const where = `seed ${seed}: ${log.join(' ')}`;
      const byId = new Map(items.map((i) => [i.id, i]));
      expect(byId.size, `unique ids, ${where}`).toBe(items.length);
      expect(dangling(items), where).toEqual([]);
      const left = new Map(items.map((i) => [i.id, new Set(i.deps)]));
      for (let moved = true; moved; ) {
        moved = false;
        for (const [id, deps] of left) if (![...deps].some((d) => left.has(d))) moved = left.delete(id) || moved;
      }
      expect([...left.keys()], `cycles, ${where}`).toEqual([]);
      const wanted = cut(items);
      joined += items.filter((i) => i.joined).length;
      // Nothing of the plan is lost by joining.
      const all = (list: AutofokerItem[]) => new Set(list.flatMap((i) => [...i.tests, ...i.scope]));
      expect(all(wanted), where).toEqual(all(planOf(needs)));
      const auth = wanted.find((i) => i.title.startsWith('Autenticación'))?.id;
      for (const w of wanted) {
        const item = byId.get(w.id) as AutofokerItem;
        for (const d of w.deps) expect(item.deps, `${w.id}, ${where}`).toContain(d);
        expect([item.title, item.tests], where).toEqual([w.title, w.tests]);
        if (w.tests.join().includes('exige sesión')) expect(item.deps, where).toContain(auth);
      }
      const units = wanted.filter((i) => /^T/.test(i.id)).map((i) => byId.get(i.id)?.status);
      for (const id of ['Q01', 'S01'])
        if (byId.get(id)?.status === 'done')
          expect(
            units.every((s) => s === 'done'),
            `${id} covers all, ${where}`,
          ).toBe(true);
      for (const i of nextItems(state, 99).ready)
        expect(
          i.deps.every((d) => byId.get(d)?.status === 'done'),
          `${i.id} too soon, ${where}`,
        ).toBe(true);
    };
    for (let step = 0; step < 25; step++) {
      const { items } = state;
      const ready = items.filter(
        (i) => i.status === 'pending' && i.deps.every((d) => items.find((x) => x.id === d)?.status === 'done'),
      );
      const one = ready[pick(ready.length || 1)];
      const what = pick(9);
      if (what <= 2) {
        for (const i of what === 0 ? ready : one ? [one] : []) i.status = 'done';
        log.push(what === 0 ? 'work-all' : `work:${one?.id}`);
      } else if (what === 3 && one) {
        Object.assign(one, { status: 'claimed', task_id: `tsk_${one.id}` });
        log.push(`claim:${one.id}`);
      } else if (what === 4 && one && one.kind !== 'approval') {
        Object.assign(one, { status: 'paused', paused_from: 'pending' });
        log.push(`pause:${one.id}`);
      } else if (what === 5) {
        for (const i of items) if (i.status === 'paused') i.status = 'pending';
        log.push('resume');
      } else if (what === 6) {
        const id = `U${String(++serial).padStart(2, '0')}`;
        const on = items[pick(items.length)] as AutofokerItem;
        items.push(asked({ id, title: `Asked ${id}`, scope: [`src/${id}.ts`], deps: [on.id] }));
        log.push(`ask:${id}->${on.id}`);
      } else {
        const old = structuredClone(needs);
        change();
        const before = structuredClone(state);
        const result = reconcilePlan(state, cut(state.items), [], AT);
        expect(state, 'its input is not changed').toEqual(before);
        log.push(`plan:${JSON.stringify(needs)}`);
        if (result.busy.length) {
          Object.assign(needs, old, { auth: old.auth ?? 'email-password' });
          // As the person would: what was in progress ends.
          for (const i of items) if (i.status === 'claimed') i.status = 'done';
          log.push(`refused:${result.busy}`);
        } else {
          const where = `seed ${seed}: ${log.join(' ')}`;
          for (const i of items.filter((x) => x.origin === 'user'))
            expect(
              result.items.some((x) => x.id === i.id),
              `${i.id} lost, ${where}`,
            ).toBe(true);
          // The way to sign in is part of a title, and a joined unit has the titles of its parts.
          const parts = (list: AutofokerItem[]) =>
            list.filter((i) => i.origin === 'plan').flatMap((i) => i.title.replace(/ \(.*\)/, '').split('; '));
          const stopped = (list: AutofokerItem[]) => new Set(parts(list.filter((i) => i.status === 'paused')));
          const now = parts(result.items);
          expect(new Set(now).size, `one unit for each work, ${where}`).toBe(now.length);
          const [was, is] = [stopped(items), stopped(result.items)];
          if (simplicity === 'off') expect(is, `pauses, ${where}`).toEqual(was);
          // Work that joins a paused unit stops with it. The other way round is what may not happen.
          else for (const t of was) if (now.includes(t)) expect(is.has(t), `${t} released, ${where}`).toBe(true);
          for (const was of items.filter((x) => x.origin === 'user' && x.status === 'pending')) {
            const is = result.items.find((x) => x.id === was.id) as AutofokerItem;
            const wanted = parts(items.filter((x) => was.deps.includes(x.id) && x.status !== 'done'));
            const waits = parts(result.items.filter((x) => is.deps.includes(x.id)));
            if (is.status === 'pending') expect(waits, `${was.id}, ${where}`).toEqual(expect.arrayContaining(wanted));
          }
          for (const i of result.items)
            if (i.status === 'done') expect(items.find((x) => x.id === i.id)?.status, where).toBe('done');
          state = { ...state, items: result.items };
          expect(reconcilePlan(state, cut(state.items), [], AT).added, `again, ${where}`).toEqual([]);
        }
      }
      check();
    }
  });

  it('and some of them had joined units', () => {
    expect(joined).toBeGreaterThan(100);
  });
});
