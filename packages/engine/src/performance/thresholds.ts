/**
 * Deterministic verdict. A configured threshold without its complete measurement is never a pass:
 * `unmeasured` (no value), `partial` (some data skipped) or `not_evaluated` (area not analysed).
 */
import type { Gaps } from './analyze.js';
import type { Area, MeasureResult, Metrics, ThresholdFailure, Thresholds } from './types.js';

export interface Evaluation {
  areas: readonly Area[];
  gaps?: Gaps;
  /** Apply `max_errors: 0` when it is not configured. */
  defaults?: boolean;
  /** `--measure` was asked: a measure that did not measure fails on its own. */
  requested?: boolean;
}

const VITALS = ['lcp_ms', 'cls', 'inp_ms', 'tbt_ms', 'fcp_ms'] as const;

export function evaluateThresholds(
  thresholds: Thresholds,
  metrics: Metrics,
  measures: MeasureResult[],
  evaluation: Evaluation,
): { pass: boolean; failures: ThresholdFailure[] } {
  const failures: ThresholdFailure[] = [];
  const fail = (threshold: string, reason: ThresholdFailure['reason'], limit: number | null, actual: number | null) =>
    failures.push({ threshold, reason, limit, actual });
  const check = (
    threshold: string,
    limit: number | undefined,
    actual: number | null,
    kind: 'max' | 'min',
    partial = false,
  ) => {
    if (limit === undefined) return;
    if (actual === null) fail(threshold, 'unmeasured', limit, actual);
    else if (kind === 'max' ? actual > limit : actual < limit)
      fail(threshold, kind === 'max' ? 'exceeded' : 'below', limit, actual);
    else if (partial) fail(threshold, 'partial', limit, actual);
  };
  const gaps = evaluation.gaps ?? { findings: false, images: false, bundle: false };
  const filtered = evaluation.areas.length < 7;
  const frontend = evaluation.areas.includes('frontend');

  for (const [name, actual] of [
    ['max_errors', metrics.findings.error],
    ['max_warnings', metrics.findings.warning],
  ] as const) {
    const configured = thresholds[name];
    const limit = configured ?? (name === 'max_errors' && evaluation.defaults !== false ? 0 : undefined);
    // Only a limit a person configured needs every area and every file.
    check(name, limit, actual, 'max', configured !== undefined && (gaps.findings || filtered));
  }
  const kb = (bytes: number) => Math.ceil(bytes / 1024);
  for (const [name, actual, partial] of [
    ['max_bundle_gzip_kb', metrics.bundle ? kb(metrics.bundle.gzip_bytes) : null, gaps.bundle],
    ['max_image_kb', kb(metrics.images.largest_bytes), gaps.images],
  ] as const) {
    const limit = thresholds[name];
    if (limit !== undefined && !frontend) fail(name, 'not_evaluated', limit, null);
    else check(name, limit, actual, 'max', partial);
  }
  /** Worst value of the measures that succeeded; `partial` when one that should provide it did not. */
  const measured = (metric: string, kind: 'max' | 'min') => {
    const values = measures.flatMap((m) =>
      m.status === 'measured' && m.metrics[metric] !== undefined ? [m.metrics[metric] as number] : [],
    );
    const partial = measures.some(
      (m) => (m.provides ?? []).includes(metric) && m.status !== 'measured' && values.length > 0,
    );
    if (!values.length) return { value: null, partial };
    return { value: kind === 'max' ? Math.max(...values) : Math.min(...values), partial };
  };
  for (const [name, limit] of Object.entries(thresholds.min_scores ?? {})) {
    const { value, partial } = measured(name, 'min');
    check(`min_scores.${name}`, limit, value, 'min', partial);
  }
  for (const metric of VITALS) {
    const { value, partial } = measured(metric, 'max');
    check(`max_${metric}`, thresholds[`max_${metric}`], value, 'max', partial);
  }
  for (const [key, limit] of Object.entries(thresholds.metrics ?? {})) {
    const dot = key.indexOf('.');
    const measure = measures.find((m) => m.name === key.slice(0, dot) && m.status === 'measured');
    const actual = measure?.metrics[key.slice(dot + 1)] ?? null;
    check(`metrics.${key}.max`, limit.max, actual, 'max');
    check(`metrics.${key}.min`, limit.min, actual, 'min');
  }
  if (evaluation.requested)
    for (const m of measures) if (m.status !== 'measured') fail(`measure:${m.name}`, 'unmeasured', null, null);
  return { pass: failures.length === 0, failures };
}
