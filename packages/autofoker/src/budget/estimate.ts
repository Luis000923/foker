import { FokerError } from '@foker/engine';
import type { Reservation } from './types.js';

/**
 * Deterministic token estimator. Every constant below is a heuristic hypothesis, NOT a measured
 * value: until enough same-kind history exists the output is a rough range, not a prediction.
 */
export type EstimateKind = 'docs' | 'test' | 'fix' | 'feature' | 'refactor' | 'review' | 'research' | 'other';
type Level = 'low' | 'medium' | 'high';

export const ESTIMATE_KINDS: readonly EstimateKind[] = [
  'docs',
  'test',
  'fix',
  'feature',
  'refactor',
  'review',
  'research',
  'other',
];

export interface EstimateFeatures {
  kind: EstimateKind;
  /** Known context size in tokens, or `null` to derive it from files/symbols/dependencies. */
  context_tokens: number | null;
  files: number;
  symbols: number;
  dependencies: number;
  complexity: Level;
  risk: Level;
  tests: number;
  agents: number;
  expected_output_tokens?: number | null;
  /** Fraction of attempts that were retried (0 = never). Inflates the expected value by 1 + rate. */
  historical_retry_rate?: number | null;
}

export interface EstimatorConfig {
  per_file: number;
  per_symbol: number;
  per_dependency: number;
  per_test: number;
  base_by_kind: Record<EstimateKind, number>;
  output_ratio_by_kind: Record<EstimateKind, number>;
  complexity_factor: Record<Level, number>;
  risk_factor: Record<Level, number>;
  per_extra_agent: number;
  optimistic_ratio: number;
  conservative_ratio: number;
  min_samples: number;
}

/** Heuristic hypotheses (unmeasured). Replace through calibration from real reservations. */
export const ESTIMATOR_DEFAULTS: EstimatorConfig = {
  // Hypothesis: average tokens of context read per touched file.
  per_file: 1800,
  // Hypothesis: tokens of context per symbol inspected.
  per_symbol: 250,
  // Hypothesis: tokens of context per dependency traced.
  per_dependency: 600,
  // Hypothesis: tokens to write and read one test.
  per_test: 900,
  // Hypothesis: fixed prompt/instruction overhead per task kind.
  base_by_kind: {
    docs: 2500,
    test: 4000,
    fix: 5000,
    feature: 8000,
    refactor: 7000,
    review: 4500,
    research: 6000,
    other: 4000,
  },
  // Hypothesis: output tokens as a fraction of input tokens per kind.
  output_ratio_by_kind: {
    docs: 0.5,
    test: 0.45,
    fix: 0.25,
    feature: 0.4,
    refactor: 0.35,
    review: 0.15,
    research: 0.2,
    other: 0.3,
  },
  // Hypothesis: multiplier for task complexity.
  complexity_factor: { low: 0.7, medium: 1, high: 1.6 },
  // Hypothesis: multiplier for risk (more verification and care).
  risk_factor: { low: 1, medium: 1.15, high: 1.35 },
  // Hypothesis: coordination overhead per agent beyond the first.
  per_extra_agent: 2500,
  // Hypothesis: best case is 60% of expected.
  optimistic_ratio: 0.6,
  // Hypothesis: worst plausible case is 2x expected.
  conservative_ratio: 2,
  // Same-kind samples required before history replaces the heuristic.
  min_samples: 5,
};

export interface HistorySample {
  kind: string;
  estimated_expected: number;
  actual: number;
  retries: number;
}

export interface TokenEstimate {
  optimistic: number;
  expected: number;
  conservative: number;
  input: number;
  output: number;
  basis: 'heuristic' | 'calibrated';
  samples: number;
  factors: Record<string, number>;
  note: string;
}

const MAX_TOKENS = 1e12;

function clamp(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(MAX_TOKENS, Math.round(n));
}

function nonNegative(n: unknown, name: string): number {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0)
    throw new FokerError('FKR-INP-001', `${name}: must be a finite number >= 0`);
  return n;
}

function pick<T>(table: Record<string, T>, key: string, name: string): T {
  const v = Object.hasOwn(table, key) ? table[key] : undefined;
  if (v === undefined) throw new FokerError('FKR-INP-001', `${name}: unknown value "${key.slice(0, 40)}"`);
  return v;
}

function quantile(sorted: number[], q: number): number {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

function median(sorted: number[]): number {
  const n = sorted.length;
  const mid = n >> 1;
  return n % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function estimateTask(
  f: EstimateFeatures,
  history: HistorySample[] = [],
  config: Partial<EstimatorConfig> = {},
): TokenEstimate {
  const c: EstimatorConfig = { ...ESTIMATOR_DEFAULTS, ...config };
  const files = nonNegative(f.files, 'files');
  const symbols = nonNegative(f.symbols, 'symbols');
  const dependencies = nonNegative(f.dependencies, 'dependencies');
  const tests = nonNegative(f.tests, 'tests');
  const agents = Math.max(1, nonNegative(f.agents, 'agents'));
  if (f.context_tokens !== null) nonNegative(f.context_tokens, 'context_tokens');
  const retry = Math.min(5, nonNegative(f.historical_retry_rate ?? 0, 'historical_retry_rate'));
  const base = pick(c.base_by_kind, f.kind, 'kind');
  const complexity = pick(c.complexity_factor, f.complexity, 'complexity');
  const risk = pick(c.risk_factor, f.risk, 'risk');
  const ratio = pick(c.output_ratio_by_kind, f.kind, 'kind');

  const context = f.context_tokens ?? files * c.per_file + symbols * c.per_symbol + dependencies * c.per_dependency;
  const raw = base + context + tests * c.per_test + (agents - 1) * c.per_extra_agent;
  const input = clamp(raw * complexity * risk);
  const output = clamp(
    f.expected_output_tokens != null ? nonNegative(f.expected_output_tokens, 'expected_output_tokens') : input * ratio,
  );
  const heuristic = (input + output) * (1 + retry);

  const factors: Record<string, number> = { base, context, complexity, risk, retry_inflation: 1 + retry };
  const same = history.filter(
    (h) => h.kind === f.kind && h.estimated_expected > 0 && Number.isFinite(h.actual) && h.actual >= 0,
  );
  let expected = heuristic;
  let optimistic = heuristic * c.optimistic_ratio;
  let conservative = heuristic * c.conservative_ratio;
  let basis: TokenEstimate['basis'] = 'heuristic';
  let note =
    'Heuristic range from unmeasured hypotheses, not a prediction; it calibrates after enough same-kind samples.';
  if (same.length >= c.min_samples) {
    const ratios = same.map((h) => h.actual / h.estimated_expected).sort((a, b) => a - b);
    const med = median(ratios);
    expected = heuristic * med;
    optimistic = heuristic * quantile(ratios, 0.2);
    conservative = heuristic * quantile(ratios, 0.8);
    basis = 'calibrated';
    factors['calibration_median'] = med;
    note = `Calibrated from ${same.length} completed ${f.kind} samples (median actual/estimated ratio ${med.toFixed(3)}).`;
  }
  const e = clamp(expected);
  const o = Math.min(e, clamp(optimistic));
  const k = Math.max(e, clamp(conservative));
  return { optimistic: o, expected: e, conservative: k, input, output, basis, samples: same.length, factors, note };
}

export function estimationError(estimated: number, actual: number): { absolute: number; relative: number | null } {
  nonNegative(estimated, 'estimated');
  nonNegative(actual, 'actual');
  return {
    absolute: Math.abs(actual - estimated),
    relative: actual > 0 ? Math.abs(actual - estimated) / actual : null,
  };
}

/** Learns from reconciled reservations that carry an estimate and a fully known consumption. */
export function historyFromReservations(rs: Reservation[], kindOf?: (r: Reservation) => string): HistorySample[] {
  const out: HistorySample[] = [];
  for (const r of rs) {
    if (r.status !== 'reconciled' || !r.estimate || r.consumed_unknown || !(r.consumed_tokens > 0)) continue;
    out.push({
      kind: kindOf ? kindOf(r) : (r.note ?? 'other'),
      estimated_expected: r.estimate.expected,
      actual: r.consumed_tokens,
      retries: 0,
    });
  }
  return out;
}

const KIND_WORDS: [EstimateKind, RegExp][] = [
  ['docs', /\b(doc|docs|documentation|readme|changelog)\b/i],
  ['test', /\b(test|tests|spec|coverage)\b/i],
  ['fix', /\b(fix|bug|hotfix|regression)\b/i],
  ['refactor', /\b(refactor|cleanup|rename|migrate)\b/i],
  ['review', /\b(review|audit)\b/i],
  ['research', /\b(research|investigate|spike|explore)\b/i],
];

/** Maps a backlog item to estimator features. Deterministic; `extra` overrides any field. */
export function featuresFromItem(
  item: { kind?: string; scope?: string[]; deps?: string[]; title?: string },
  extra: Partial<EstimateFeatures> = {},
): EstimateFeatures {
  const scope = item.scope ?? [];
  const title = item.title ?? '';
  let kind: EstimateKind = 'other';
  if ((ESTIMATE_KINDS as readonly string[]).includes(item.kind ?? '')) kind = item.kind as EstimateKind;
  else {
    const hit = KIND_WORDS.find(([, re]) => re.test(`${item.kind ?? ''} ${title}`));
    if (hit) kind = hit[0];
    else if (item.kind === 'task' || item.kind === 'implement') kind = 'feature';
  }
  const files = scope.length;
  const risky = /\b(auth|secret|security|crypto|payment|migration|permission)\b/i.test(`${title} ${scope.join(' ')}`);
  return {
    kind,
    context_tokens: null,
    files,
    symbols: files * 4,
    dependencies: (item.deps ?? []).length,
    complexity: files > 6 ? 'high' : files > 2 ? 'medium' : 'low',
    risk: risky ? 'high' : 'low',
    tests: kind === 'docs' ? 0 : Math.max(1, Math.ceil(files / 2)),
    agents: 1,
    ...extra,
  };
}
