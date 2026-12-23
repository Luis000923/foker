/** Proof for the two effects that stay advice (ADR-055 amendment): no Foker operation could change anything. */
import { describe, expect, it } from 'vitest';
import { BudgetLedger, claimItem, planAdaptive, readActivity } from '../src/index.js';
import { planned, project } from './helpers.js';

const human = { human: true, actor: 'person' };

describe('advice-only effects', () => {
  it('redistribute_shares has nothing to move: unprotected phases already use all the unprotected headroom', async () => {
    const env = await project();
    const ledger = new BudgetLedger(env.root);
    await ledger.configure(
      {
        mode: 'strict',
        settings: {
          allocation: {
            exploration: '0.06',
            planning: '0.10',
            implementation: '0.48',
            testing: '0.16',
            review: '0.10',
            contingency: '0.10',
          },
        },
      },
      human,
    );
    await ledger.setLimit('task:t1', { tokens: 1000 }, human);
    const reserve = (operation_id: string, tokens: number) =>
      ledger.reserve({ operation_id, agent: 'foker-dev', task_id: 't1', phase: 'implementation', tokens });
    // Far over its 48% share, up to limit - protected testing/review (74%): admitted without any move.
    await expect(reserve('impl', 740)).resolves.toMatchObject({ granted: true, shortfalls: [] });
    // One more token would need the protected share, which no redistribution may take.
    await expect(reserve('impl-2', 1)).rejects.toMatchObject({ code: 'FKR-BUD-001' });
  });

  it('avoid_delegations stays advice: the claim changes nothing it could measure', async () => {
    const env = await project();
    await planned(env.root, 'full');
    const ledger = new BudgetLedger(env.root);
    await ledger.configure({ mode: 'adaptive' }, human);
    await ledger.setLimit('project', { tokens: 1_000_000 }, human);
    await ledger.record({ event_id: 'seed', agent: 'foker-dev', usage: { input: 850_000, output: 0 } });
    const plan = planAdaptive({
      mode: 'adaptive',
      utilization: 0.85,
      item: { kind: 'docs' },
      requested_tokens: 10,
      delegations: 3,
    });
    expect(plan.effects.find((e) => e.effect === 'avoid_delegations')).toMatchObject({
      status: 'ADVISORY_ONLY',
      evidence: null,
    });
    await claimItem(env.root, 'P01');
    expect((await readActivity(env.root)).some((e) => e.effect === 'avoid_delegations')).toBe(false);
  }, 60_000);
});
