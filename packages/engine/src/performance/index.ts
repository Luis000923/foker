import { loadConfig } from '../config.js';
import { analyzePerformance } from './analyze.js';
import { applyFixes, type Fix } from './fix.js';
import { type MeasureOptions, runMeasures } from './measure.js';
import { evaluateThresholds } from './thresholds.js';
import {
  type Area,
  type MeasureResult,
  PERFORMANCE_SCHEMA,
  type PerformanceConfig,
  type PerformanceReport,
} from './types.js';

export * from './analyze.js';
export * from './baseline.js';
export * from './finding.js';
export * from './fingerprint.js';
export * from './fix.js';
export * from './measure.js';
export * from './thresholds.js';
export * from './types.js';

export interface RunOptions extends MeasureOptions {
  areas?: readonly Area[];
  /** Execute the trusted `performance.measures`. Without it they count as unmeasured. */
  measure?: boolean;
  /** A measure that did not measure fails the verdict by itself. */
  requireMeasures?: boolean;
  /** Results already obtained over identical inputs: used instead of running the measures again. */
  measured?: MeasureResult[];
  maxFindings?: number;
  /** `false`: only thresholds a person configured (no implicit `max_errors: 0`). */
  defaults?: boolean;
}

async function settings(root: string, configPath: string | undefined) {
  const loaded = await loadConfig(root, configPath ? { configPath } : {});
  // The schema validated the shape; the generated type is looser (all-optional).
  return { loaded, performance: (loaded.config.performance ?? {}) as PerformanceConfig };
}

/** One full evaluation: static analysis, optional measures and the threshold verdict. */
export async function runPerformance(root: string, options: RunOptions = {}): Promise<PerformanceReport> {
  const { loaded, performance } = await settings(root, options.configPath);
  const measures = options.measured ?? (options.measure ? await runMeasures(root, options) : []);
  // Analysed after the measures: a build step may have produced the bundle.
  const analysis = await analyzePerformance(root, {
    ...(options.maxFindings ? { maxFindings: options.maxFindings } : {}),
    secretGlobs: loaded.policy.secret_globs,
    exclude: [...(loaded.mapConfig.exclude ?? []), ...(performance.exclude ?? [])],
    map: loaded.mapConfig,
    ...(options.areas ? { areas: options.areas } : {}),
  });
  return {
    schema: PERFORMANCE_SCHEMA,
    areas: analysis.areas,
    findings: analysis.findings,
    metrics: analysis.metrics,
    measures,
    thresholds: evaluateThresholds(performance.thresholds ?? {}, analysis.metrics, measures, {
      areas: analysis.areas,
      gaps: analysis.gaps,
      requested: Boolean(options.requireMeasures),
      ...(options.defaults === false ? { defaults: false } : {}),
    }),
    truncated: analysis.truncated,
  };
}

/** Metric names the configured thresholds can only get from measures. */
export async function thresholdsNeedMeasures(root: string, configPath?: string): Promise<boolean> {
  const { performance } = await settings(root, configPath);
  const t = performance.thresholds ?? {};
  return [t.min_scores, t.metrics, t.max_lcp_ms, t.max_cls, t.max_inp_ms, t.max_tbt_ms, t.max_fcp_ms].some(
    (value) => value !== undefined,
  );
}

export async function fixPerformance(
  root: string,
  report: PerformanceReport,
  options: { dryRun?: boolean; configPath?: string | undefined } = {},
): Promise<{ applied: Fix[]; dry_run: boolean }> {
  const { loaded, performance } = await settings(root, options.configPath);
  return applyFixes(root, report.findings, {
    secretGlobs: loaded.policy.secret_globs,
    protectedPaths: loaded.policy.protected_paths,
    exclude: performance.exclude ?? [],
    ...(performance.lang ? { lang: performance.lang } : {}),
    ...(options.dryRun ? { dryRun: true } : {}),
  });
}
