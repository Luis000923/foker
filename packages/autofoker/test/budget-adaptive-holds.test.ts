/** reclaim_reservations is advice: no hold of an agent that may still be running is ever released. */
import { TaskStore } from '@foker/engine';
import { describe, expect, it } from 'vitest';
import { BudgetLedger, buildReport, claimItem, openHolds, reconcile, recordFokerActivity } from '../src/index.js';
import { planned, project } from './helpers.js';

const human = { human: true, actor: 'person' };

async function setup() {
  const env = await project();
  await planned(env.root, 'full');
  const ledger = new BudgetLedger(env.root);
  await ledger.configure({ mode: 'adaptive' }, human);
  await ledger.setLimit('project', { tokens: 1_000_000 }, human);
  return { ...env, ledger };
}

async function begin(root: string, name: string, clock?: () => number) {
  const tasks = new TaskStore(root, { maxActive: 50, ...(clock ? { clock } : {}) });
  const task = await tasks.begin({
    description: name,
    scope: { paths: [`${name}/**`] },
    profile: 'default',
    max_attempts: 3,
    client_token: name,
  });
  return { tasks, taskId: task.task_id };
}

/** A claim-shaped hold with a first, complete, partial-so-far usage report. */
async function hold(ledger: BudgetLedger, taskId: string, tokens: number) {
  const operation = `claim-${taskId}`;
  await ledger.reserve({ operation_id: operation, agent: 'foker-dev', task_id: taskId, tokens });
  await ledger.record({
    event_id: `first-${taskId}`,
    agent: 'foker-dev',
    task_id: taskId,
    operation_id: operation,
    usage: { input: 1000, output: 0 },
  });
  return operation;
}

const MISSING = 'tsk_01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('reclaim_reservations', () => {
  it('keeps the hold of a cancelled task, so late usage cannot break the limit', async () => {
    const { root, ledger } = await setup();
    const { tasks, taskId } = await begin(root, 'live');
    const operation = await hold(ledger, taskId, 900_000);
    await tasks.cancel(taskId, 'cancel');
    const brief = await claimItem(root, 'P01');
    await reconcile(root);
    expect((await ledger.loadState()).reservations[operation]?.status).toBe('active');
    const effect = brief.decision.adaptive?.effects.find((e) => e.effect === 'reclaim_reservations');
    expect(effect).toMatchObject({ status: 'ADVISORY_ONLY', evidence: null });
    expect(effect?.note).toContain('899000');
    expect(effect?.note).toContain(`foker budget release ${operation}`);
    await ledger.configure({ mode: 'strict' }, human);
    await expect(ledger.reserve({ operation_id: 'other', agent: 'b', tokens: 990_000 })).rejects.toMatchObject({
      code: 'FKR-BUD-001',
    });
  }, 60_000);

  it('keeps the hold of a missing task record', async () => {
    const { root, ledger } = await setup();
    const operation = await hold(ledger, MISSING, 900_000);
    await claimItem(root, 'P01');
    await reconcile(root);
    expect((await ledger.loadState()).reservations[operation]?.status).toBe('active');
    expect(await openHolds(root, await ledger.loadState())).toEqual([
      expect.objectContaining({ operation_id: operation, action: 'release', tokens: 899_000 }),
    ]);
  }, 60_000);

  it('reads task records without expiring an idle running task', async () => {
    const { root, ledger } = await setup();
    const past = () => Date.now() - 5 * 3600_000;
    const { tasks, taskId } = await begin(root, 'idle', past);
    await hold(ledger, taskId, 100_000);
    const before = await tasks.inspect(taskId);
    expect(await openHolds(root, await ledger.loadState())).toEqual([]);
    expect(await new TaskStore(root).inspect(taskId)).toEqual(before);
  }, 60_000);
});

describe('report holds', () => {
  it('never adds holds of different effects together', async () => {
    const { root } = await setup();
    for (const [effect, before, after] of [
      ['reserve_tokens', 100, 80],
      ['reclaim_reservations', 9000, 0],
    ] as const)
      await recordFokerActivity(root, {
        kind: 'adaptive_applied',
        ref: effect,
        agent: 'foker',
        effect,
        operation: 'autofoker.claim',
        before,
        after,
        unit: 'tokens',
        evidence_kind: 'hold',
      });
    expect((await buildReport(root)).adaptive.holds_reduced).toEqual({
      reserve_tokens: { before: 100, after: 80, events: 1 },
      reclaim_reservations: { before: 9000, after: 0, events: 1 },
    });
  }, 60_000);
});
