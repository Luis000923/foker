/**
 * Counterexamples of formal/core/RunControl.tla reproduced on the real claim. A claim writes the task, the budget and
 * the state, in this order: restoring the state of before is what a process killed at the end leaves on disk.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TaskStore } from '@foker/engine';
import { describe, expect, it } from 'vitest';
import { BudgetLedger } from '../src/budget/ledger.js';
import { claimItem, reconcile, StateStore } from '../src/index.js';
import { planned, project } from './helpers.js';
import { personResumes } from './person.js';

const human = { actor: 'user', human: true };
async function run() {
  const env = await project();
  await planned(env.root, 'full');
  const file = join(env.root, '.foker/autofoker/state.json');
  const before = readFileSync(file, 'utf8');
  const item = async () => {
    const found = (await new StateStore(env.root).load()).items.find((i) => i.id === 'P01');
    if (!found) throw new Error('no item');
    return found;
  };
  const tasks = new TaskStore(env.root);
  const active = async () => (await tasks.list()).filter((t) => t.state !== 'CANCELLED').map((t) => t.task_id);
  return { ...env, item, tasks, active, cut: () => writeFileSync(file, before) };
}

describe('claim that was cut before it saved the state (formal/core/RunControl.tla)', () => {
  it('is finished with the same task and the same reservation', async () => {
    const f = await run();
    await claimItem(f.root, 'P01');
    const first = (await f.item()).task_id;
    f.cut();
    await claimItem(f.root, 'P01');
    expect((await f.item()).task_id).toBe(first);
    expect(await f.active()).toEqual([first]);
  }, 60_000);

  it('is not refused for ever when the estimate changed: the leftovers are closed and the item is claimed', async () => {
    const f = await run();
    await claimItem(f.root, 'P01');
    const first = (await f.item()).task_id as string;
    f.cut();
    // The first claim had reserved another amount.
    const ledger = join(f.root, '.foker/budget/state.json');
    const budget = JSON.parse(readFileSync(ledger, 'utf8'));
    budget.reservations[`claim-${first}`].tokens += 1;
    writeFileSync(ledger, JSON.stringify(budget));
    const brief = await claimItem(f.root, 'P01');
    expect(brief.decision.blocked).toBeNull();
    const now = await f.item();
    expect(now.status).toBe('claimed');
    expect(await f.active()).toEqual([now.task_id]);
    const { state } = await new BudgetLedger(f.root).snapshot();
    // Uncertain usage is never freed by a command.
    expect(state.reservations[`claim-${first}`]?.status).toBe('pending_reconciliation');
    expect(state.reservations[`claim-${now.task_id}`]?.status).toBe('active');
  }, 60_000);

  it('never claims the task that a cut and refused claim had cancelled', async () => {
    const f = await run();
    const ledger = new BudgetLedger(f.root);
    await ledger.configure({ mode: 'strict' }, human);
    await ledger.setLimit('project', { tokens: 10 }, human);
    expect((await claimItem(f.root, 'P01')).decision.blocked).toBe('budget');
    f.cut();
    await ledger.setLimit('project', { tokens: 100_000_000 }, human);
    expect((await claimItem(f.root, 'P01')).decision.blocked).toBeNull();
    const now = await f.item();
    expect((await f.tasks.get(now.task_id as string)).state).toBe('RUNNING');
    await reconcile(f.root);
    expect((await f.item()).status).toBe('claimed');
  }, 60_000);

  it('waits for a person when somebody cancelled its task meanwhile', async () => {
    const f = await run();
    await claimItem(f.root, 'P01');
    const first = (await f.item()).task_id as string;
    f.cut();
    await new TaskStore(f.root, { actor: 'cli:person' }).cancel(first);
    expect((await claimItem(f.root, 'P01')).decision.blocked).toBe('cancelled');
    expect(await f.item()).toMatchObject({ status: 'paused', task_id: null });
    expect(await f.active()).toEqual([]);
    await expect(claimItem(f.root, 'P01')).rejects.toThrow();
    await personResumes(f.root, 'P01');
    await claimItem(f.root, 'P01');
    expect(await f.active()).toEqual([(await f.item()).task_id]);
  }, 60_000);
});
