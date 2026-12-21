import { describe, expect, it } from 'vitest';
import { type AdaptiveInput, type AdaptiveWorkItem, BudgetLedger, claimItem, planAdaptive } from '../src/index.js';
import { planned, project } from './helpers.js';

const work = (
  id: string,
  kind: string,
  conservative: number,
  over: Partial<AdaptiveWorkItem> = {},
): AdaptiveWorkItem => ({
  id,
  kind,
  expected: Math.round(conservative * 0.6),
  conservative,
  ...over,
});

const base = (over: Partial<AdaptiveInput> = {}): AdaptiveInput => ({
  mode: 'adaptive',
  utilization: 0.92,
  binding_scope: 'project',
  remaining_tokens: 8000,
  item: { id: 'D1', kind: 'docs' },
  requested_tokens: 2000,
  estimate: { optimistic: 1000, expected: 2000, conservative: 3000 },
  remaining_work: [work('D1', 'docs', 3000), work('D2', 'docs', 3000)],
  qa_reserve_tokens: 0,
  ...over,
});

describe('adaptive feasibility policy (issue #26)', () => {
  it('92%: does not defer when all remaining work fits the budget', () => {
    const plan = planAdaptive(base());
    expect(plan.level).toBe('essential');
    expect(plan.claim.allowed).toBe(true);
    expect(plan.feasibility).toMatchObject({ fits_all: true, remaining_total: 6000, available: 8000 });
  });

  it('92%: never shrinks below the requested estimate when the whole remaining work fits', () => {
    const plan = planAdaptive(base({ utilization: 0.85 }));
    expect(plan.adjustments.effective_tokens).toBe(2000);
  });

  it('92%, insufficient budget: defers the lowest priority item, claims essential and unblocking ones', () => {
    const remaining_work = [
      work('A', 'feature', 3000, { priority: 5 }),
      work('B', 'docs', 3000, { priority: 9 }),
      work('C', 'feature', 3000, { priority: 7, unblocks: 2 }),
      work('F', 'fix', 3000, { priority: 8 }),
    ];
    const at = (id: string, kind: string) =>
      planAdaptive(base({ remaining_tokens: 8000, item: { id, kind }, remaining_work }));
    expect(at('F', 'fix').claim.allowed).toBe(true); // essential first
    expect(at('C', 'feature').claim.allowed).toBe(true); // unblocks others
    expect(at('C', 'feature').feasibility?.order_index).toBe(1);
    expect(at('A', 'feature').claim.allowed).toBe(false);
    const b = at('B', 'docs');
    expect(b.claim.allowed).toBe(false);
    expect(b.claim.reason).toMatch(/not feasible|no es viable/);
    expect(b.feasibility).toMatchObject({ fits_all: false, available: 8000, needed_until_item: 12000, order_index: 3 });
  });

  it('keeps the QA reserve: non-QA work never draws from it', () => {
    const plan = planAdaptive(
      base({ remaining_tokens: 8000, qa_reserve_tokens: 5000, remaining_work: [work('D1', 'docs', 3000)] }),
    );
    expect(plan.feasibility).toMatchObject({ available: 3000, qa_reserve: 5000 });
    expect(plan.claim.allowed).toBe(true);
    const tight = planAdaptive(
      base({ remaining_tokens: 8000, qa_reserve_tokens: 5001, remaining_work: [work('D1', 'docs', 3000)] }),
    );
    expect(tight.claim.allowed).toBe(false);
    // QA items themselves are never deferred by this rule.
    const qa = planAdaptive(
      base({
        remaining_tokens: 100,
        qa_reserve_tokens: 5000,
        item: { id: 'T1', kind: 'test' },
        phase: 'testing',
        remaining_work: [work('T1', 'test', 3000)],
      }),
    );
    expect(qa.claim.allowed).toBe(true);
  });

  it('uncertainty: same expected cost, wider spread defers', () => {
    const narrow = base({
      remaining_tokens: 4000,
      remaining_work: [{ id: 'D1', kind: 'docs', expected: 3000, conservative: 3500 }],
      estimate: { optimistic: 2800, expected: 3000, conservative: 3500 },
    });
    const wide = base({
      remaining_tokens: 4000,
      remaining_work: [{ id: 'D1', kind: 'docs', expected: 3000, conservative: 6000 }],
      estimate: { optimistic: 1500, expected: 3000, conservative: 6000 },
    });
    expect(planAdaptive(narrow).claim.allowed).toBe(true);
    expect(planAdaptive(wide).claim.allowed).toBe(false);
  });

  it('is deterministic and independent of the input array order', () => {
    const items = [
      work('X', 'feature', 2000, { priority: 3 }),
      work('Y', 'feature', 2000, { priority: 3 }),
      work('Z', 'docs', 2000, { priority: 1 }),
      work('D1', 'docs', 2000),
    ];
    const a = planAdaptive(base({ remaining_tokens: 5000, remaining_work: items }));
    const b = planAdaptive(base({ remaining_tokens: 5000, remaining_work: [...items].reverse() }));
    expect(b).toEqual(a);
    expect(planAdaptive(base({ remaining_tokens: 5000, remaining_work: items }))).toEqual(a);
  });

  it('paused keeps its behaviour; advisory never defers; strict is untouched', () => {
    const paused = planAdaptive(base({ utilization: 1.05, remaining_tokens: -10 }));
    expect(paused.claim.allowed).toBe(false);
    expect(paused.checkpoint_requested).toBe(true);
    const advisory = planAdaptive(base({ mode: 'advisory', remaining_tokens: 100 }));
    expect(advisory.applied).toBe(false);
    // The preview reports the verdict but is never applied: claimItem ignores it unless `applied`.
    expect(advisory.feasibility?.fits_all).toBe(false);
    const strict = planAdaptive(base({ mode: 'strict', remaining_tokens: 100 }));
    expect(strict.claim.allowed).toBe(true);
    expect(strict.feasibility).toBeUndefined();
  });
});

describe('QA reserve below the essential threshold', () => {
  const at50 = (over: Partial<AdaptiveInput> = {}) =>
    planAdaptive(base({ utilization: 0.5, remaining_tokens: 10_000, qa_reserve_tokens: 6000, ...over }));

  it('defers an item that would eat into the QA reserve', () => {
    // available = 10000 - 6000 = 4000; the item needs max(expected, conservative, requested) = 5000.
    const plan = at50({ estimate: { optimistic: 2000, expected: 3000, conservative: 5000 } });
    expect(plan.level).toBe('normal');
    expect(plan.claim.allowed).toBe(false);
    expect(plan.claim.reason).toMatch(/not feasible|no es viable/);
    expect(plan.feasibility).toMatchObject({ available: 4000, qa_reserve: 6000, item_need: 5000 });
  });

  it('claims an item that fits next to the QA reserve', () => {
    const plan = at50({ estimate: { optimistic: 2000, expected: 3000, conservative: 4000 } });
    expect(plan.claim.allowed).toBe(true);
  });

  it('does not walk the priority order below the threshold (only the item alone counts)', () => {
    const plan = at50({
      item: { id: 'D1', kind: 'docs' },
      remaining_work: [work('D1', 'docs', 3000), work('D2', 'docs', 9000, { priority: 0 })],
    });
    expect(plan.claim.allowed).toBe(true);
  });

  it('never defers QA items or essential kinds that fit', () => {
    expect(at50({ item: { id: 'T1', kind: 'test' }, phase: 'testing', remaining_tokens: 100 }).claim.allowed).toBe(
      true,
    );
    expect(at50({ item: { id: 'F1', kind: 'fix' }, requested_tokens: 3000 }).claim.allowed).toBe(true);
  });

  it('judges essential kinds on their conservative need, not on a reduced reservation', () => {
    // A 2000-token reservation would fit the 2500 left after the QA reserve; the 3000 need does not.
    const plan = planAdaptive(
      base({
        item: { id: 'F', kind: 'fix' },
        remaining_tokens: 6500,
        qa_reserve_tokens: 4000,
        remaining_work: [work('F', 'fix', 3000), work('T', 'test', 4000)],
      }),
    );
    expect(plan.feasibility).toMatchObject({ available: 2500, item_need: 3000 });
    expect(plan.claim.allowed).toBe(false);
  });

  it('is unchanged without remaining_work and qa_reserve_tokens', () => {
    const { remaining_work: _a, qa_reserve_tokens: _b, ...bare } = base({ utilization: 0.5, remaining_tokens: 100 });
    const plan = planAdaptive(bare as AdaptiveInput);
    expect(plan.claim.allowed).toBe(true);
    expect(plan.feasibility).toBeUndefined();
  });
});

describe('claimItem at 92% utilization', () => {
  const human = { human: true, actor: 'person' };
  async function at92(limit: number) {
    const env = await project();
    await planned(env.root, 'full');
    const ledger = new BudgetLedger(env.root);
    await ledger.configure({ mode: 'adaptive' }, human);
    await ledger.setLimit('project', { tokens: limit }, human);
    await ledger.record({
      event_id: 'seed',
      agent: 'foker-dev',
      usage: { input: Math.round(limit * 0.92), output: 0 },
    });
    return claimItem(env.root, 'P01');
  }

  it('claims when the remaining budget covers all pending work (was deferred before the policy)', async () => {
    const brief = await at92(50_000_000);
    expect(brief.decision.blocked).toBeNull();
    expect(brief.decision.adaptive).toMatchObject({ level: 'essential' });
    expect(brief.decision.adaptive?.feasibility?.fits_all).toBe(true);
  }, 120_000);

  it('defers with the feasibility breakdown when it does not fit', async () => {
    const brief = await at92(100_000);
    expect(brief.decision.blocked).toBe('budget');
    expect(brief.decision.adaptive?.feasibility?.fits_all).toBe(false);
  }, 120_000);
});
