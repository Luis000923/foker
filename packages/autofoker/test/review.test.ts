import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TaskStore } from '@foker/engine';
import type { AutofokerItem, AutofokerState } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import {
  addTasks,
  applyPlan,
  cancelItem,
  claimItem,
  computePhase,
  confirmPersonStep,
  finishItem,
  pauseItem,
  performanceTasks,
  planProject,
  queueGateFixes,
  reconcile,
  reopenReviews,
  StateStore,
  unpauseItem,
} from '../src/index.js';
import { resumedCancellations, stopKey } from '../src/tasks.js';
import { commitAll, concrete, project, SMALL_ANSWERS, TARGET, work } from './helpers.js';
import { asAgent, personResumes } from './person.js';

const REVIEWS = ['Q01', 'S01', 'O01', 'L01'];
const terminal = { actor: 'cli:ana', origin: { kind: 'terminal' as const } };

/** A planned run. The units of the plan that are not under test are marked done by hand. */
async function start(first: unknown = SMALL_ANSWERS, models?: string) {
  const env = await project();
  if (models) env.write('foker/config/models.yaml', models);
  const store = new StateStore(env.root);
  const plan = async (answers: unknown = SMALL_ANSWERS) => {
    const out = await applyPlan(env.root, await planProject(env.root, answers, { mode: 'full', target: TARGET }), {
      mode: 'full',
    });
    commitAll(env.root);
    return out;
  };
  await plan(first);
  const get = async (id: string) => (await store.load()).items.find((i) => i.id === id) as AutofokerItem;
  const close = (skip: string[] = []) =>
    store.update(async (s) => {
      for (const i of s.items) if (!skip.includes(i.id) && i.status === 'pending') i.status = 'done';
      s.phase = computePhase(s.items);
    });
  const end = async (id: string) => {
    const item = await get(id);
    await work(env.root, env.trustBaseDir, item.task_id as string, item.scope, env.write);
    const out = await reconcile(env.root, { trustBaseDir: env.trustBaseDir });
    commitAll(env.root);
    return out;
  };
  const finish = async (id: string) => {
    await claimItem(env.root, id);
    return end(id);
  };
  const statuses = async () => Promise.all(REVIEWS.map(async (id) => (await get(id)).status));
  const phase = async () => computePhase((await store.load()).items);
  return { ...env, store, plan, get, close, end, finish, statuses, phase };
}

const scoped = (title: string, glob = 'extra/**') => ({ title, scope: [glob] });
const allOpen = REVIEWS.map(() => 'pending');

describe('work that finishes after a review is reviewed (ADR-079, rule 9)', () => {
  it('a unit that left the plan, resumed after the reviews, opens them again', async () => {
    const { root, store, plan, get, close, finish, statuses, phase } = await start();
    const fewer = {
      ...SMALL_ANSWERS,
      requirements: {
        ...SMALL_ANSWERS.requirements,
        architecture: { routes: [{ path: '/' }], entities: [{ name: 'Task' }] },
      },
    };
    const tasksRoute = async () =>
      (await store.load()).items.find((i) => i.title.startsWith('Ruta /tasks'))?.id as string;
    await pauseItem(root, await tasksRoute(), terminal);
    await plan(fewer);
    const id = await tasksRoute();
    await close();
    expect((await get(id)).status).toBe('paused');
    expect(await statuses()).toEqual(['done', 'done', 'done', 'done']);

    await personResumes(root, id);
    await finish(id);

    expect((await get(id)).status).toBe('done');
    expect(await statuses()).toEqual(allOpen);
    expect(await phase()).toBe('hardening');
    await plan(fewer);
    expect(await statuses()).toEqual(allOpen);
    // The finished unit is not in the new plan, and the plan does not bring it back.
    expect((await store.load()).items.map((i) => i.title)).not.toContain('Ruta /tasks: Por definir');
  }, 120_000);

  it('an event that a cut left before the state was saved is told once, also after a half-written line', async () => {
    const { root, store } = await start();
    const path = join(root, '.foker/autofoker/events.jsonl');
    const told = async () =>
      (await store.readLog<{ type: string; n?: number }>('.foker/autofoker/events.jsonl')).flatMap((e) => e.n ?? []);
    const cut = (n: number) =>
      store.update(async () => {
        await store.event('item.failed', { id: 'T01', n });
        throw new Error('cut');
      });
    const tell = (n: number) => store.update(() => store.event('item.failed', { id: 'T01', n }));
    await new Promise((done) => setTimeout(done, 5));
    await expect(cut(1)).rejects.toThrow('cut');
    await tell(1);
    expect(await told()).toEqual([1]);
    // The same event in a later update is another one.
    await new Promise((done) => setTimeout(done, 5));
    await tell(1);
    expect(await told()).toEqual([1, 1]);
    appendFileSync(path, '{"at":"2');
    await tell(2);
    expect(await told()).toEqual([1, 1, 2]);
  }, 60_000);

  it('no event is lost when the clock goes back', async () => {
    const { root, store } = await start();
    let now = Date.now() + 3 * 3_600_000;
    const moved = new StateStore(root, () => (now += 1000));
    const tell = () => moved.update(() => moved.event('item.paused', { id: 'T01' }));
    await tell();
    await tell();
    now -= 2 * 3_600_000;
    for (let i = 0; i < 3; i++) await tell();
    const events = await store.readLog<{ type: string }>('.foker/autofoker/events.jsonl');
    expect(events.filter((e) => e.type === 'item.paused')).toHaveLength(5);
  }, 60_000);

  it('a review whose log was lost while it ran starts again', async () => {
    const { root, store, get, close, end } = await start();
    await close(['Q01']);
    await claimItem(root, 'Q01');
    writeFileSync(join(root, '.foker/autofoker/events.jsonl'), '');
    await end('Q01');
    expect(await get('Q01')).toMatchObject({ status: 'pending', task_id: null });
    await claimItem(root, 'Q01');
    await end('Q01');
    expect((await get('Q01')).status).toBe('done');
    expect((await store.load()).items.filter((i) => i.id.startsWith('T')).map((i) => i.status)).not.toContain(
      'pending',
    );
  }, 120_000);

  it('a review starts a new task and the ledger keeps the old one', async () => {
    const { root, store, get, close, finish } = await start();
    await close(['Q01']);
    await finish('Q01');
    const first = (await get('Q01')).task_id as string;
    await close();
    await addTasks(root, [scoped('Add billing')], { defaultScope: ['src/**'] });
    await finish('U01');

    expect(await get('Q01')).toMatchObject({ status: 'pending', task_id: null });
    const brief = await claimItem(root, 'Q01');
    expect(brief.task_id).not.toBe(first);
    expect((await new TaskStore(root).get(first)).state).toBe('COMPLETED');
    const events = await store.readLog<{ type: string; id?: string }>('.foker/autofoker/events.jsonl');
    expect(events.filter((e) => e.type === 'item.done' && e.id === 'Q01')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'item.review_reopened' && e.id === 'Q01')).toHaveLength(1);
  }, 120_000);

  it('a review that was running when the work finished runs again', async () => {
    const { root, trustBaseDir, write, get, close, end } = await start();
    await close(['Q01']);
    await addTasks(root, [scoped('Add billing')], { defaultScope: ['src/**'] });
    const unit = await claimItem(root, 'U01');
    await work(root, trustBaseDir, unit.task_id as string, ['extra/**'], write);
    const running = (await claimItem(root, 'Q01')).task_id;
    await reconcile(root, { trustBaseDir });
    expect((await get('U01')).status).toBe('done');
    expect(await get('Q01')).toMatchObject({ status: 'claimed', task_id: running });

    await end('Q01');
    expect(await get('Q01')).toMatchObject({ status: 'pending', task_id: null });
    expect((await claimItem(root, 'Q01')).task_id).not.toBe(running);
    await end('Q01');
    expect((await get('Q01')).status).toBe('done');
  }, 120_000);

  it('accepted work that was edited and checked again is reviewed again', async () => {
    const { root, trustBaseDir, write, get, close, statuses } = await start();
    await addTasks(root, [scoped('Add billing')], { defaultScope: ['src/**'] });
    await claimItem(root, 'U01');
    const file = concrete('extra/**');
    const hook = join(root, '.git/hooks/pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    write(file, 'export const first = true;\n');
    expect(await finishItem(root, 'U01', { trustBaseDir })).toMatchObject({ commit: null });
    rmSync(hook);
    await close();
    write(file, 'export const changed = true;\n');
    await finishItem(root, 'U01', { trustBaseDir });
    expect((await get('U01')).status).toBe('done');
    expect(await statuses()).toEqual(allOpen);
  }, 120_000);

  it('a step that a person confirms is reviewed', async () => {
    const { root, close, statuses } = await start();
    await close();
    const added = await addTasks(root, [scoped('Change the Foker config', 'foker.config.yaml')], {
      defaultScope: ['src/**'],
    });
    await confirmPersonStep(root, added.added[0]?.id as string, terminal);
    expect(await statuses()).toEqual(allOpen);
  }, 60_000);

  it('does not lift a pause or a cancellation of a review, and leaves the design approval', async () => {
    const { root, get, close, finish } = await start();
    await close(['Q01', 'S01']);
    await pauseItem(root, 'Q01', terminal);
    await cancelItem(root, 'S01', terminal);
    await addTasks(root, [scoped('Add billing')], { defaultScope: ['src/**'] });
    await finish('U01');
    expect((await get('Q01')).status).toBe('paused');
    expect((await get('S01')).status).toBe('cancelled');
    expect((await get('D02')).status).toBe('done');
    expect((await get('O01')).status).toBe('pending');
  }, 120_000);

  it.each([
    ['a task of a person', { id: 'U01', origin: 'user', kind: 'docs' }],
    ['a fix of the audit', { id: 'X01', origin: 'audit', kind: 'fix' }],
    ['a joined unit of the plan', { id: 'T01', origin: 'plan', kind: 'feature', joined: ['a', 'b'] }],
  ])('%s opens the reviews that are done', (_name, unit) => {
    const items = ['Q01', 'P01'].map((id) => ({ id, origin: 'plan', status: 'done' }) as AutofokerItem);
    expect(reopenReviews(items, unit as AutofokerItem).reopened.map((i) => i.id)).toEqual(['Q01']);
  });
});

describe('the permission of a person for work that was cancelled', () => {
  it('lasts until a person cancels that work again', async () => {
    const { root } = await project();
    const add = () => addTasks(root, [scoped('Build api', 'api/**')], { defaultScope: ['src/**'] });
    const load = async () => (await new StateStore(root).load()).items;
    const end = (status: 'done' | 'cancelled') =>
      new StateStore(root).update(async (s) => {
        const last = s.items.at(-1) as AutofokerItem;
        last.status = status;
      });
    await add();
    await cancelItem(root, 'U01', terminal);
    expect((await add()).to_confirm).toEqual(['U02']);
    await asAgent(() => expect(unpauseItem(root, 'U02', { confirm: async () => true })).rejects.toThrow());
    expect((await load()).at(-1)?.status).toBe('paused');
    await personResumes(root, 'U02');
    await end('done');
    expect(await add()).toMatchObject({ added: [], to_confirm: [] });

    await end('cancelled');
    expect(await add()).toMatchObject({ added: [{ id: 'U03' }], to_confirm: [] });
    await cancelItem(root, 'U03', terminal);
    expect((await add()).to_confirm).toEqual(['U04']);
    expect((await load()).at(-1)?.status).toBe('paused');
  }, 60_000);

  it('is about the work that the person resumed, not about all that the same cancellation stopped', async () => {
    const { root, store } = await start();
    const report = (...areas: string[]) => ({
      areas,
      findings: areas.map((area) => ({ id: `PERF-${area}`, area, severity: 'warning', path: `${area}/x.ts` })),
      thresholds: { pass: false, failures: [] },
    });
    const failed = (...areas: string[]) =>
      ({ ...report(...areas), pass: false, failures: [] }) as unknown as Parameters<typeof queueGateFixes>[1];
    const ask = (...areas: string[]) =>
      addTasks(root, performanceTasks(report(...areas) as never), { defaultScope: ['**'] });
    await store.update(async (s) => {
      queueGateFixes(s, failed('frontend', 'backend'), []);
    });
    await cancelItem(root, 'O01', terminal);
    const [frontend] = (await ask('frontend')).to_confirm;
    await personResumes(root, frontend as string);

    const both = await ask('frontend', 'backend');
    expect(both.added.map((a) => a.id)).toEqual(both.to_confirm);
    expect(both.to_confirm).toHaveLength(1);
    const waits = (await store.load()).items.find((i) => i.id === both.to_confirm[0]);
    expect(waits).toMatchObject({ status: 'paused', title: expect.stringContaining('(backend)') });

    const state = await store.load();
    state.items = state.items.filter((i) => i.id !== waits?.id);
    queueGateFixes(state, failed('backend'), [], await resumedCancellations(store));
    expect(state.items.filter((i) => i.title.includes('(backend)')).map((i) => i.status)).toEqual(['cancelled']);
  }, 60_000);

  it('does not cover the other parts of a joined unit', async () => {
    const names = (...entities: string[]) => ({
      ...SMALL_ANSWERS,
      app_kind: undefined,
      acceptance: undefined,
      requirements: {
        ...SMALL_ANSWERS.requirements,
        product: { type: 'blog' },
        architecture: {
          routes: [{ path: '/' }],
          entities: entities.map((name) => ({ name, fields: ['title', 'slug'] })),
        },
      },
    });
    const { root, store, plan } = await start(
      names('Post', 'Tag', 'Page', 'Category'),
      'schema_version: 1\nexecution: { simplicity: balanced }\n',
    );
    const joined = (await store.load()).items.find((i) => i.joined && i.title.includes('Page')) as AutofokerItem;
    await cancelItem(root, joined.id, terminal);
    // Before any new plan, each part waits for the person as the whole does.
    const part = await addTasks(root, [scoped('Modelo Page')], { defaultScope: ['src/**'] });
    expect(part.to_confirm).toEqual(part.added.map((a) => a.id));
    expect(part.to_confirm).toHaveLength(1);
    await store.update(async (s) => {
      s.items = s.items.filter((i) => i.id !== part.to_confirm[0]);
    });
    await plan(names('Post', 'Tag'));
    const paused = (await store.load()).items.filter((i) => i.status === 'paused');
    expect(paused.map((i) => i.title).join()).toContain('Post');
    for (const i of paused) await personResumes(root, i.id);
    const again = await addTasks(root, [scoped('Modelo Page')], { defaultScope: ['src/**'] });
    expect(again.to_confirm).toEqual(again.added.map((a) => a.id));
    expect(again.to_confirm).toHaveLength(1);
  }, 60_000);

  it('also counts for the fixes of the performance gate', () => {
    const report = {
      areas: ['frontend'],
      findings: [{ id: 'PERF-FE-001', area: 'frontend', severity: 'warning', path: 'public/a.png' }],
      thresholds: { pass: false, failures: [] },
    };
    const gate = { ...report, pass: false, failures: [] } as unknown as Parameters<typeof queueGateFixes>[1];
    const wanted = performanceTasks(report as never);
    const stop = { cause: 'person_request', action: 'cancel', actor: 'cli:ana', at: '2027-01-01T00:00:00Z' };
    const state = () =>
      ({
        items: [
          { id: 'O01', status: 'claimed', deps: [], title: 'Gate' },
          { id: 'U01', status: 'cancelled', deps: [], title: wanted[0]?.title, origin: 'user', stop },
        ],
      }) as unknown as AutofokerState;
    expect(queueGateFixes(state(), gate, [])).toBe(false);
    const resumed = new Set([stopKey(stop as never, wanted[0]?.title as string)]);
    const after = state();
    expect(queueGateFixes(after, gate, [], resumed)).toBe(true);
    expect(after.items.at(-1)?.status).toBe('pending');
  });
});
