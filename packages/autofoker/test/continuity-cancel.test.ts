// ADF-035: a task cancelled in the ledger must never show as in flight nor run again on its own.
// Sources of truth: ledger (task state), state.json (item status/intent), checkpoints (history only).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { submitTask, TaskStore } from '@foker/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addTasks,
  cancelItem,
  claimItem,
  continuityStatus,
  nextItems,
  PATHS,
  reconcile,
  resumeRun,
  StateStore,
  validateContinuity,
  writeCheckpoint,
} from '../src/index.js';
import { setMessageLanguage } from '../src/messages.js';
import { commitAll, project } from './helpers.js';
import { personResumes } from './person.js';

beforeEach(() => setMessageLanguage('en'));

type Env = Awaited<ReturnType<typeof project>>;
const load = (root: string) => new StateStore(root).load();
const item = async (root: string, id: string) => (await load(root)).items.find((i) => i.id === id);
const events = (root: string) =>
  readFileSync(join(root, PATHS.events), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string; id?: string; task_id?: string; reason?: string });
const hash = (root: string, path: string) =>
  createHash('sha256')
    .update(readFileSync(join(root, path)))
    .digest('hex');

/** Two independent tasks; U01 claimed by claude-code (checkpoint 'task.started' like the real repro). */
async function claimed(): Promise<Env & { taskId: string }> {
  const env = await project();
  await addTasks(
    env.root,
    [
      { title: 'Build api', scope: ['api/**'] },
      { title: 'Build web', scope: ['web/**'] },
    ],
    { defaultScope: ['src/**'], objective: 'Ship it' },
  );
  await claimItem(env.root, 'U01', { host: 'claude-code' });
  await writeCheckpoint(env.root, 'task.started', { host: 'claude-code' });
  const taskId = (await item(env.root, 'U01'))?.task_id as string;
  return { ...env, taskId };
}
const cancelTask = (root: string, id: string) => new TaskStore(root).cancel(id);

describe('cancellation before submit', () => {
  it('resume releases the item: no in_flight, paused, not ready, claim refused until unpause, new task after', async () => {
    const env = await claimed();
    await cancelTask(env.root, env.taskId);
    const r = await resumeRun(env.root, { host: 'human' });
    expect(r.report.in_flight).toEqual([]);
    expect(r.report.released).toEqual([{ id: 'U01', task_id: env.taskId, task_state: 'CANCELLED', to: 'paused' }]);
    expect(r.handoff?.text).not.toMatch(/In flight/);
    expect(r.handoff?.text).toMatch(/Released by the ledger.*U01.*unpause U01/);
    expect(r.handoff?.text).not.toMatch(/Task contract\n- U01/);
    const u1 = await item(env.root, 'U01');
    expect(u1).toMatchObject({ status: 'paused', paused_from: 'pending', task_id: null, attempts: 1 });
    expect(u1?.next_action).toBe('foker autofoker unpause U01');
    expect(nextItems(await load(env.root)).ready.map((i) => i.id)).toEqual(['U02']);
    await expect(claimItem(env.root, 'U01')).rejects.toThrow(/no está listo/);
    await personResumes(env.root, 'U01');
    await claimItem(env.root, 'U01', { host: 'claude-code' });
    const again = await item(env.root, 'U01');
    expect(again?.status).toBe('claimed');
    expect(again?.task_id).not.toBe(env.taskId);
    // History keeps the original task id.
    expect(events(env.root).find((e) => e.type === 'item.released')).toMatchObject({
      id: 'U01',
      task_id: env.taskId,
      reason: 'CANCELLED',
    });
  }, 60_000);

  it('autofoker cancel of a claimed item cancels its task and reconcile never reopens it', async () => {
    const env = await claimed();
    const r = await cancelItem(env.root, 'U01');
    expect(r).toMatchObject({ status: 'cancelled', task_cancelled: true });
    expect((await new TaskStore(env.root).get(env.taskId)).state).toBe('CANCELLED');
    const rec = await reconcile(env.root);
    expect(rec.changes).toEqual([]);
    expect((await item(env.root, 'U01'))?.status).toBe('cancelled');
    const res = await resumeRun(env.root, { host: 'codex' });
    expect(res.report.in_flight).toEqual([]);
    expect((await item(env.root, 'U01'))?.status).toBe('cancelled');
  }, 60_000);
});

describe('cancelItem vs completed ledger task', () => {
  it('refuses to cancel an item whose task is COMPLETED but not yet reconciled', async () => {
    const env = await claimed();
    const tasks = new TaskStore(env.root);
    env.write('api/x.txt', 'ok\n');
    commitAll(env.root, 'api work');
    await submitTask(env.root, env.taskId, { trustBaseDir: env.trustBaseDir });
    expect((await tasks.get(env.taskId)).state).toBe('COMPLETED');
    await expect(cancelItem(env.root, 'U01')).rejects.toThrow(/already COMPLETED.*reconcile/);
    expect((await item(env.root, 'U01'))?.status).toBe('claimed'); // untouched
    const status = await continuityStatus(env.root);
    expect(status.report.in_flight).toEqual([]);
    expect(status.report.released).toEqual([{ id: 'U01', task_id: env.taskId, task_state: 'COMPLETED' }]);
    await reconcile(env.root);
    expect((await item(env.root, 'U01'))?.status).toBe('done');
  }, 60_000);
});

describe('cancellation during a transfer', () => {
  it('cancelled between checkpoint and resume --host codex --takeover', async () => {
    const env = await claimed();
    await resumeRun(env.root, { host: 'claude-code' });
    await cancelTask(env.root, env.taskId);
    const r = await resumeRun(env.root, { host: 'codex', takeover: true });
    expect(r.resumed).toBe(true);
    expect(r.report.in_flight).toEqual([]);
    expect(r.next_action).not.toMatch(/^Continue U01/);
    expect(r.handoff?.text).not.toMatch(/In flight/);
    expect((await item(env.root, 'U01'))?.status).toBe('paused');
  }, 60_000);
});

describe('unexpected interruption', () => {
  it('RUNNING task with a dead session stays in flight with the same task id and is not restarted', async () => {
    const env = await claimed();
    await resumeRun(env.root, { host: 'claude-code' });
    // The session dies: lease abandoned, takeover from another host.
    const r = await resumeRun(env.root, { host: 'codex', takeover: true });
    expect(r.report.in_flight).toEqual([{ id: 'U01', task_id: env.taskId }]);
    expect(r.report.released).toEqual([]);
    expect(r.next_action).toContain(`Continue U01 (task ${env.taskId})`);
    expect(r.handoff?.text).toMatch(/In flight \(continue, do not restart\): U01/);
    expect((await item(env.root, 'U01'))?.task_id).toBe(env.taskId);
    expect(events(env.root).filter((e) => e.type === 'item.claimed')).toHaveLength(1);
  }, 60_000);
});

describe('provider change and repeated resume', () => {
  it('claude-code -> codex -> human, cancelled in between: one release event, stable state', async () => {
    const env = await claimed();
    await resumeRun(env.root, { host: 'claude-code' });
    await cancelTask(env.root, env.taskId);
    const a = await resumeRun(env.root, { host: 'codex', takeover: true });
    const b = await resumeRun(env.root, { host: 'human', takeover: true });
    const c = await resumeRun(env.root, { host: 'human', takeover: true });
    for (const r of [a, b, c]) expect(r.report.in_flight).toEqual([]);
    expect(a.report.released).toHaveLength(1);
    expect(b.report.released).toEqual([]);
    expect(b.reconciled).toEqual([]);
    expect(c.reconciled).toEqual([]);
    expect(events(env.root).filter((e) => e.type === 'item.released')).toHaveLength(1);
    const u1 = await item(env.root, 'U01');
    expect(u1).toMatchObject({ status: 'paused', attempts: 1, task_id: null });
    expect((await load(env.root)).items).toHaveLength(2);
    expect(b.next_action).toMatch(/foker autofoker claim U02|U02/);
  }, 90_000);
});

describe('checkpoint older than the cancellation', () => {
  it('latest checkpoint still says claimed: status and handoff do not show it in flight, state not restored', async () => {
    const env = await claimed();
    await cancelTask(env.root, env.taskId);
    const status = await continuityStatus(env.root);
    expect(status.report.in_flight).toEqual([]);
    expect(status.report.released).toEqual([{ id: 'U01', task_id: env.taskId, task_state: 'CANCELLED' }]);
    const v = await validateContinuity(env.root);
    expect(v.report.in_flight).toEqual([]);
    const r = await resumeRun(env.root, { host: 'codex' });
    expect(r.handoff?.text).not.toMatch(/In flight/);
    expect((await item(env.root, 'U01'))?.status).toBe('paused');
    await resumeRun(env.root, { host: 'codex' });
    expect((await item(env.root, 'U01'))?.status).toBe('paused');
  }, 60_000);

  it('continuityStatus is read-only and reports released items', async () => {
    const env = await claimed();
    await cancelTask(env.root, env.taskId);
    const before = [hash(env.root, PATHS.state), hash(env.root, PATHS.events)];
    const status = await continuityStatus(env.root);
    expect(status.report.released.map((r) => r.id)).toEqual(['U01']);
    expect([hash(env.root, PATHS.state), hash(env.root, PATHS.events)]).toEqual(before);
    expect((await item(env.root, 'U01'))?.status).toBe('claimed');
  }, 60_000);
});

describe('concurrent sessions', () => {
  it('two parallel resumes: consistent state, no duplicate tasks, at most one release', async () => {
    const env = await claimed();
    await cancelTask(env.root, env.taskId);
    const results = await Promise.allSettled([
      resumeRun(env.root, { host: 'codex', takeover: true }),
      resumeRun(env.root, { host: 'human', takeover: true }),
    ]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    for (const r of results) if (r.status === 'fulfilled') expect(r.value.report.in_flight).toEqual([]);
    expect((await item(env.root, 'U01'))?.status).toBe('paused');
    expect(events(env.root).filter((e) => e.type === 'item.released')).toHaveLength(1);
    const state = await load(env.root);
    expect(new Set(state.items.map((i) => i.id)).size).toBe(state.items.length);
    expect(state.items.filter((i) => i.status === 'claimed')).toEqual([]);
  }, 90_000);
});
