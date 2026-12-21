import { describe, expect, it } from 'vitest';
import {
  ESTIMATOR_DEFAULTS,
  type EstimateFeatures,
  estimateTask,
  estimationError,
  featuresFromItem,
  type HistorySample,
  historyFromReservations,
  type Reservation,
} from '../src/budget/index.js';

const base: EstimateFeatures = {
  kind: 'feature',
  context_tokens: null,
  files: 4,
  symbols: 12,
  dependencies: 2,
  complexity: 'medium',
  risk: 'low',
  tests: 2,
  agents: 1,
};

function samples(n: number, ratio: number): HistorySample[] {
  return Array.from({ length: n }, (_, i) => ({
    kind: 'feature',
    estimated_expected: 10_000,
    actual: Math.round(10_000 * ratio * (1 + i * 0.01)),
    retries: 0,
  }));
}

describe('estimateTask', () => {
  it('returns ordered integers labelled as heuristic', () => {
    const e = estimateTask(base);
    expect(e.optimistic).toBeLessThanOrEqual(e.expected);
    expect(e.expected).toBeLessThanOrEqual(e.conservative);
    for (const v of [e.optimistic, e.expected, e.conservative, e.input, e.output])
      expect(Number.isInteger(v)).toBe(true);
    expect(e.basis).toBe('heuristic');
    expect(e.note).toMatch(/heuristic/i);
    expect(e.expected).toBeGreaterThan(0);
  });

  it('grows with files and risk, and retries inflate expected', () => {
    const a = estimateTask(base);
    expect(estimateTask({ ...base, files: 10 }).expected).toBeGreaterThan(a.expected);
    expect(estimateTask({ ...base, risk: 'high' }).expected).toBeGreaterThan(a.expected);
    const r = estimateTask({ ...base, historical_retry_rate: 0.5 });
    expect(r.expected).toBe(Math.round((a.input + a.output) * 1.5));
  });

  it('uses known context when given and explicit output when given', () => {
    const e = estimateTask({ ...base, context_tokens: 50_000, expected_output_tokens: 1000 });
    expect(e.output).toBe(1000);
    expect(e.input).toBeGreaterThan(50_000);
  });

  it('calibrates only at min_samples and moves toward actual', () => {
    const h = estimateTask(base);
    expect(estimateTask(base, samples(4, 3)).basis).toBe('heuristic');
    const c = estimateTask(base, samples(5, 3));
    expect(ESTIMATOR_DEFAULTS.min_samples).toBe(5);
    expect(c.basis).toBe('calibrated');
    expect(c.samples).toBe(5);
    expect(c.expected).toBeGreaterThan(h.expected * 2);
    expect(c.optimistic).toBeLessThanOrEqual(c.expected);
    expect(c.expected).toBeLessThanOrEqual(c.conservative);
  });

  it('ignores other kinds and rejects bad input', () => {
    const other = samples(8, 3).map((s) => ({ ...s, kind: 'docs' }));
    expect(estimateTask(base, other).basis).toBe('heuristic');
    expect(() => estimateTask({ ...base, files: -1 })).toThrow(/FKR-INP-001|files/);
    expect(() => estimateTask({ ...base, kind: 'bogus' as never })).toThrow();
  });

  it('clamps huge values', () => {
    expect(estimateTask({ ...base, context_tokens: 1e15 }).conservative).toBeLessThanOrEqual(1e12);
  });
});

describe('estimationError', () => {
  it('computes absolute and relative error', () => {
    expect(estimationError(80, 100)).toEqual({ absolute: 20, relative: 0.2 });
    expect(estimationError(5, 0)).toEqual({ absolute: 5, relative: null });
  });
});

describe('historyFromReservations', () => {
  const res = (over: Partial<Reservation>): Reservation => ({
    operation_id: 'op',
    scopes: [],
    agent: 'a',
    phase: null,
    tokens: 100,
    cost: null,
    currency: null,
    estimate: { optimistic: 50, expected: 100, conservative: 200 },
    status: 'reconciled',
    created_at: '',
    expires_at: '',
    settled_at: null,
    owner: { pid: 1, host: 'h' },
    consumed_tokens: 120,
    consumed_unknown: false,
    overrun_tokens: 0,
    note: 'fix',
    ...over,
  });
  it('keeps only fully known reconciled reservations with an estimate', () => {
    const out = historyFromReservations([
      res({}),
      res({ status: 'active' }),
      res({ estimate: null }),
      res({ consumed_unknown: true }),
      res({ consumed_tokens: 0 }),
      res({ note: null }),
    ]);
    expect(out).toEqual([
      { kind: 'fix', estimated_expected: 100, actual: 120, retries: 0 },
      { kind: 'other', estimated_expected: 100, actual: 120, retries: 0 },
    ]);
    expect(historyFromReservations([res({})], () => 'docs')[0]?.kind).toBe('docs');
  });
});

describe('featuresFromItem', () => {
  it('derives features deterministically and honours overrides', () => {
    const f = featuresFromItem({ title: 'Fix auth bug', scope: ['a/**', 'b/**'], deps: ['x'] }, { agents: 2 });
    expect(f.kind).toBe('fix');
    expect(f.risk).toBe('high');
    expect(f.dependencies).toBe(1);
    expect(f.agents).toBe(2);
    expect(featuresFromItem({ title: 'Update readme' }).kind).toBe('docs');
  });
});
