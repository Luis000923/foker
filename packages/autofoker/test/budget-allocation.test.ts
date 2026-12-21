import { describe, expect, it } from 'vitest';
import {
  adaptAllocation,
  BUDGET_PHASES,
  type BudgetPhase,
  DEFAULT_ALLOCATION,
  parseMoney,
  planPhases,
} from '../src/budget/index.js';

const ONE = parseMoney('1');
const norm = (a: Record<BudgetPhase, string>) => BUDGET_PHASES.map((p) => parseMoney(a[p]));
const sum = (a: Record<BudgetPhase, string>) => BUDGET_PHASES.reduce((t, p) => t + parseMoney(a[p]), 0n);

/** mulberry32: seeded, no Math.random. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('adaptAllocation', () => {
  it('keeps the base for neutral signals', () => {
    expect(norm(adaptAllocation(DEFAULT_ALLOCATION, { complexity: 'medium', risk: 'low', context: 'medium' }))).toEqual(
      norm(DEFAULT_ALLOCATION),
    );
  });

  it('sums to exactly 1 and stays within [0.5x, 1.5x] over seeded random signals', () => {
    const rnd = prng(26);
    const lv = ['low', 'medium', 'high'] as const;
    const cx = ['small', 'medium', 'large'] as const;
    for (let i = 0; i < 300; i++) {
      const observed: Partial<Record<BudgetPhase, number>> = {};
      for (const p of BUDGET_PHASES) if (rnd() < 0.7) observed[p] = rnd();
      const a = adaptAllocation(DEFAULT_ALLOCATION, {
        complexity: lv[Math.floor(rnd() * 3)] as 'low',
        risk: lv[Math.floor(rnd() * 3)] as 'low',
        context: cx[Math.floor(rnd() * 3)] as 'small',
        observed_share: observed,
        samples: Math.floor(rnd() * 12),
      });
      expect(sum(a)).toBe(ONE);
      for (const p of BUDGET_PHASES) {
        const v = parseMoney(a[p]);
        const b = parseMoney(DEFAULT_ALLOCATION[p]);
        expect(v >= b / 2n && v <= (b * 3n) / 2n).toBe(true);
        if (p === 'testing' || p === 'review') expect(v >= b).toBe(true);
      }
    }
  });

  it('raises testing/review on high risk and exploration on large context', () => {
    const hi = adaptAllocation(DEFAULT_ALLOCATION, { complexity: 'medium', risk: 'high', context: 'large' });
    expect(parseMoney(hi.testing)).toBeGreaterThan(parseMoney(DEFAULT_ALLOCATION.testing));
    expect(parseMoney(hi.review)).toBeGreaterThan(parseMoney(DEFAULT_ALLOCATION.review));
    expect(parseMoney(hi.exploration)).toBeGreaterThan(parseMoney(DEFAULT_ALLOCATION.exploration));
  });

  it('blends observed share only with at least 5 samples', () => {
    const sig = { complexity: 'medium', risk: 'low', context: 'medium', observed_share: { exploration: 0.2 } } as const;
    expect(norm(adaptAllocation(DEFAULT_ALLOCATION, { ...sig, samples: 4 }))).toEqual(norm(DEFAULT_ALLOCATION));
    const a = adaptAllocation(DEFAULT_ALLOCATION, { ...sig, samples: 5 });
    expect(parseMoney(a.exploration)).toBeGreaterThan(parseMoney(DEFAULT_ALLOCATION.exploration));
  });

  it('rejects ratios that do not sum to 1', () => {
    expect(() =>
      adaptAllocation({ ...DEFAULT_ALLOCATION, review: '0.2' }, { complexity: 'low', risk: 'low', context: 'small' }),
    ).toThrow(/sum/);
  });
});

describe('planPhases', () => {
  const total = (p: ReturnType<typeof planPhases>) => p.phases.reduce((t, x) => t + x.allocated, 0);

  it('allocates integers summing exactly to total (seeded property)', () => {
    const rnd = prng(7);
    for (let i = 0; i < 300; i++) {
      const t = Math.floor(rnd() * 1_000_000);
      const used: Partial<Record<BudgetPhase, number>> = {};
      const completed: BudgetPhase[] = [];
      for (const p of BUDGET_PHASES) {
        if (rnd() < 0.6) used[p] = Math.floor(rnd() * (t / 3));
        if (rnd() < 0.3) completed.push(p);
      }
      const plan = planPhases(t, DEFAULT_ALLOCATION, used, { completed });
      expect(total(plan)).toBe(t);
      for (const ph of plan.phases) {
        expect(Number.isInteger(ph.allocated)).toBe(true);
        expect(ph.allocated).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('uses largest remainder', () => {
    const plan = planPhases(7, DEFAULT_ALLOCATION, {});
    expect(plan.phases.map((p) => p.allocated).reduce((a, b) => a + b, 0)).toBe(7);
  });

  it('releases unused tokens of completed phases to unfinished phases', () => {
    const plan = planPhases(1000, DEFAULT_ALLOCATION, { exploration: 10 }, { completed: ['exploration'] });
    const ex = plan.phases.find((p) => p.phase === 'exploration');
    expect(ex?.allocated).toBe(10);
    expect(total(plan)).toBe(1000);
    expect(plan.phases.find((p) => p.phase === 'implementation')?.allocated).toBeGreaterThan(480);
  });

  it('covers overrun from contingency first', () => {
    const plan = planPhases(1000, DEFAULT_ALLOCATION, { implementation: 530 });
    const by = Object.fromEntries(plan.phases.map((p) => [p.phase, p])) as Record<
      BudgetPhase,
      (typeof plan.phases)[number]
    >;
    expect(by.implementation?.allocated).toBe(530);
    expect(by.contingency?.allocated).toBe(50);
    expect(by.planning?.allocated).toBe(100);
    expect(plan.overrun).toBe(0);
    expect(total(plan)).toBe(1000);
  });

  it('then borrows from non-protected phases and never from protected ones', () => {
    const plan = planPhases(1000, DEFAULT_ALLOCATION, { implementation: 800 });
    const by = Object.fromEntries(plan.phases.map((p) => [p.phase, p])) as Record<
      BudgetPhase,
      (typeof plan.phases)[number]
    >;
    expect(by.testing?.allocated).toBe(160);
    expect(by.review?.allocated).toBe(100);
    expect(by.contingency?.allocated).toBe(0);
    expect(by.exploration?.allocated).toBe(0);
    expect(by.planning?.allocated).toBe(0);
    expect(by.implementation?.allocated).toBe(740);
    expect(plan.overrun).toBe(60);
    expect(total(plan)).toBe(1000);
  });

  it('rejects bad input', () => {
    expect(() => planPhases(-1, DEFAULT_ALLOCATION, {})).toThrow(/total/);
    expect(() => planPhases(10, DEFAULT_ALLOCATION, { testing: 1.5 })).toThrow(/used/);
  });
});
