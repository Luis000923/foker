import type { AutofokerModel, AutofokerModels } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import {
  BudgetLedger,
  claimItem,
  classifyTask,
  readUsage,
  reconcile,
  recordUsage,
  retryRatesFromItems,
  route,
  runBudgetScope,
  StateStore,
  spentSoFar,
} from '../src/index.js';
import { planned, project, work } from './helpers.js';

const human = { human: true, actor: 'person' };

describe('Autofoker × Token Budget', () => {
  it('a claim reserves, reported usage reconciles it and completion settles it', async () => {
    const env = await project();
    await planned(env.root, 'full');
    const brief = await claimItem(env.root, 'P01');
    const state = await new StateStore(env.root).load();
    const item = state.items.find((i) => i.id === 'P01');
    if (!item?.task_id) throw new Error('no task');
    const ledger = new BudgetLedger(env.root);
    let snap = await ledger.snapshot();
    const reservation = snap.state.reservations[`claim-${item.task_id}`];
    expect(reservation).toMatchObject({ status: 'active', agent: item.agent });
    expect(reservation?.scopes).toContain(`session:${runBudgetScope(state)}`);
    expect(reservation?.estimate?.expected).toBeGreaterThan(0);
    expect(brief.decision.blocked).toBeNull();
    // The host reports usage for the task: it links to the claim and the run scope.
    await recordUsage(
      env.root,
      { agent: 'foker-dev', task_id: item.task_id, input_tokens: 1200, output_tokens: 300 },
      null,
    );
    await work(env.root, env.trustBaseDir, item.task_id, item.scope, env.write);
    await reconcile(env.root);
    snap = await ledger.snapshot();
    expect(snap.state.reservations[`claim-${item.task_id}`]).toMatchObject({
      status: 'reconciled',
      consumed_tokens: 1500,
    });
    expect(ledger.view(snap.state, snap.totals, `session:${runBudgetScope(state)}`).used_tokens).toBe(1500);
    expect(await spentSoFar(env.root)).toEqual({ tokens: 1500, cost: 0 });
  }, 120_000);

  it('strict budget too small blocks the claim, cancels its task and keeps the item resumable', async () => {
    const env = await project();
    await planned(env.root, 'full');
    const ledger = new BudgetLedger(env.root);
    await ledger.configure({ mode: 'strict' }, human);
    await ledger.setLimit('project', { tokens: 10 }, human);
    const brief = await claimItem(env.root, 'P01');
    expect(brief.decision.blocked).toBe('budget');
    const item = (await new StateStore(env.root).load()).items.find((i) => i.id === 'P01');
    expect(item?.status).toBe('blocked');
    expect(item?.blocked_reason).toMatch(/Token Budget/);
    expect(item?.task_id ?? null).toBeNull();
  }, 60_000);

  it('usage without token counts stays unknown instead of zero', async () => {
    const env = await project();
    const rec = await recordUsage(env.root, { agent: 'foker-dev', output_tokens: 5 }, null);
    expect(rec.input_tokens).toBeNull();
    expect((await readUsage(env.root))[0]?.input_tokens).toBeNull();
  });
});

describe('Model Router × budget', () => {
  const model = (id: string, tier: AutofokerModel['tier'], price: number): AutofokerModel => ({
    id,
    provider: 'alpha',
    tier,
    authorized: true,
    cost: { input_per_mtok: price, output_per_mtok: price },
  });
  const config: AutofokerModels = {
    schema_version: 1,
    preference: 'balanced',
    models: [model('cheap', 'standard', 1), model('solid', 'advanced', 1.6)],
  };
  const features = classifyTask(
    { title: 'implement api', kind: 'fix', scope: ['src/**'], deps: [], escalations: 0 } as never,
    'standard',
  );

  it('without history the cheapest sufficient model wins (unchanged behaviour)', () => {
    expect(route({ config, features, agent: 'foker-dev' }).model).toBe('cheap');
  });
  it('a cheap model retried often loses to a dearer one with lower expected cost', () => {
    const decision = route({ config, features, agent: 'foker-dev', retryRates: { standard: 0.6, advanced: 0.05 } });
    expect(decision.model).toBe('solid');
    expect(decision.reasons.join(' ')).toMatch(/coste efectivo/);
  });
  it('never drops below the required tier and works with a single model', () => {
    const single: AutofokerModels = { ...config, models: [model('only', 'advanced', 9)] };
    expect(route({ config: single, features, agent: 'foker-dev', retryRates: { advanced: 0.5 } }).model).toBe('only');
    const premiumOnly = classifyTask(
      { title: 'x', kind: 'fix', scope: [], deps: [], escalations: 0 } as never,
      'advanced',
    );
    expect(route({ config, features: premiumOnly, agent: 'foker-dev', retryRates: { standard: 0 } }).model).toBe(
      'solid',
    );
  });
  it('retry rates need 5 samples per tier', () => {
    const items = Array.from({ length: 5 }, (_, i) => ({
      tier: 'standard' as const,
      escalations: i < 2 ? 1 : 0,
      status: 'done',
    }));
    expect(retryRatesFromItems(items)).toEqual({ standard: 0.4 });
    expect(retryRatesFromItems(items.slice(0, 4))).toEqual({});
  });
});
