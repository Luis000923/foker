import { loadConfig } from '../config.js';
import { analyzePerformance } from './analyze.js';
import { applyFixes, type Fix } from './fix.js';
import { type MeasureOptions, runMeasures } from './measure.js';
import { evaluateThresholds } from './thresholds.js';
import { type Area, PERFORMANCE_SCHEMA, type PerformanceConfig, type PerformanceReport } from './types.js';

export * from './analyze.js';
export * from './baseline.js';
export * from './finding.js';
export * from './fix.js';
export * from './measure.js';
export * from './thresholds.js';
export * from './types.js';

export interface RunOptions extends MeasureOptions {
  areas?: readonly Area[];
  /** Execute the trusted `performance.measures`. Without it they count as unmeasured. */
  measure?: boolean;
}

async function settings(root: string, configPath: string | undefined) {
  const loaded = await loadConfig(root, configPath ? { configPath } : {});
  // The schema validated the shape; the generated type is looser (all-optional).
  return { loaded, performance: (loaded.config.performance ?? {}) as PerformanceConfig };
}

/** One full evaluation: static analysis, optional measures and the threshold verdict. */
export async function runPerformance(root: string, options: RunOptions = {}): Promise<PerformanceReport> {
  const { loaded, performance } = await settings(root, options.configPath);
  const measures = options.measure ? await runMeasures(root, options) : [];
  // Analysed after the measures: a build step may have produced the bundle.
  const analysis = await analyzePerformance(root, {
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
      frontend: analysis.areas.includes('frontend'),
    }),
    truncated: analysis.truncated,
  };
}

export async function fixPerformance(
  root: string,
  report: PerformanceReport,
  options: { dryRun?: boolean; configPath?: string | undefined } = {},
): Promise<{ applied: Fix[]; dry_run: boolean }> {
  const { loaded, performance } = await settings(root, options.configPath);
  return applyFixes(root, report.findings, {
    secretGlobs: loaded.policy.secret_globs,
    exclude: performance.exclude ?? [],
    ...(performance.lang ? { lang: performance.lang } : {}),
    ...(options.dryRun ? { dryRun: true } : {}),
  });
}
