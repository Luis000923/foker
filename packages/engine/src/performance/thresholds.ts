/** Deterministic verdict. A configured threshold without its measurement fails as `unmeasured`. */
import type { MeasureResult, Metrics, ThresholdFailure, Thresholds } from './types.js';

export function evaluateThresholds(
  thresholds: Thresholds,
  metrics: Metrics,
  measures: MeasureResult[],
  analysed: { frontend: boolean },
): { pass: boolean; failures: ThresholdFailure[] } {
  const failures: ThresholdFailure[] = [];
  const check = (threshold: string, limit: number | undefined, actual: number | null, kind: 'max' | 'min') => {
    if (limit === undefined) return;
    if (actual === null) failures.push({ threshold, reason: 'unmeasured', limit, actual });
    else if (kind === 'max' ? actual > limit : actual < limit)
      failures.push({ threshold, reason: kind === 'max' ? 'exceeded' : 'below', limit, actual });
  };
  /** Worst value across the measures that succeeded. */
  const worst = (metric: string, kind: 'max' | 'min'): number | null => {
    const values = measures.flatMap((m) =>
      m.status === 'measured' && m.metrics[metric] !== undefined ? [m.metrics[metric] as number] : [],
    );
    if (!values.length) return null;
    return kind === 'max' ? Math.max(...values) : Math.min(...values);
  };
  check('max_errors', thresholds.max_errors ?? 0, metrics.findings.error, 'max');
  check('max_warnings', thresholds.max_warnings, metrics.findings.warning, 'max');
  const kb = (bytes: number) => Math.ceil(bytes / 1024);
  check(
    'max_bundle_gzip_kb',
    thresholds.max_bundle_gzip_kb,
    metrics.bundle ? kb(metrics.bundle.gzip_bytes) : null,
    'max',
  );
  check('max_image_kb', thresholds.max_image_kb, analysed.frontend ? kb(metrics.images.largest_bytes) : null, 'max');
  for (const [name, limit] of Object.entries(thresholds.min_scores ?? {}))
    check(`min_scores.${name}`, limit, worst(name, 'min'), 'min');
  for (const metric of ['lcp_ms', 'cls', 'inp_ms', 'tbt_ms', 'fcp_ms'] as const)
    check(`max_${metric}`, thresholds[`max_${metric}`], worst(metric, 'max'), 'max');
  for (const [key, limit] of Object.entries(thresholds.metrics ?? {})) {
    const dot = key.indexOf('.');
    const measure = measures.find((m) => m.name === key.slice(0, dot) && m.status === 'measured');
    const actual = measure?.metrics[key.slice(dot + 1)] ?? null;
    check(`metrics.${key}.max`, limit.max, actual, 'max');
    check(`metrics.${key}.min`, limit.min, actual, 'min');
  }
  return { pass: failures.length === 0, failures };
}
