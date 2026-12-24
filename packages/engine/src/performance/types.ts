/** `foker.performance/1`: findings, metrics and verdict of the Performance Engine (ADR-059). */
export const PERFORMANCE_SCHEMA = 'foker.performance/1' as const;

export const AREAS = [
  'frontend',
  'backend',
  'database',
  'infrastructure',
  'dependencies',
  'seo',
  'accessibility',
] as const;
export type Area = (typeof AREAS)[number];
export type Severity = 'error' | 'warning' | 'info';
export type Confidence = 'high' | 'medium' | 'low';

export interface Finding {
  /** Rule id (`PERF-<AREA>-NNN`); stable across runs. */
  id: string;
  area: Area;
  severity: Severity;
  path: string;
  line?: number;
  message: string;
  /** Why it matters, in one sentence. */
  consequence?: string;
  evidence: string;
  fix: string;
  auto_fixable: boolean;
  /** A fixer exists for this finding: `safe` runs with `--fix`, `review` only when selected with `--only`. */
  fix_class?: 'safe' | 'review';
  /** Hash of the content the finding is about (errors only need it: the performance gate matches by it). */
  fingerprint?: string;
  confidence: Confidence;
}

export interface Metrics {
  findings: Record<Severity, number>;
  files_scanned: number;
  images: { count: number; total_bytes: number; largest_bytes: number };
  /** `null` when there is no build output to measure. */
  bundle: { files: number; raw_bytes: number; gzip_bytes: number; largest_gzip_bytes: number } | null;
}

export type MeasureStatus = 'measured' | 'failed' | 'unavailable' | 'untrusted' | 'invalid';
export interface MeasureResult {
  name: string;
  status: MeasureStatus;
  metrics: Record<string, number>;
  /** Metric names this measure is configured to deliver. */
  provides?: string[];
  note?: string;
}

export interface ThresholdFailure {
  threshold: string;
  /** `partial`: some of the data was skipped; `not_evaluated`: the area was not analysed. Neither is a pass. */
  reason: 'exceeded' | 'below' | 'unmeasured' | 'partial' | 'not_evaluated';
  limit: number | null;
  actual: number | null;
}

export interface PerformanceReport {
  schema: typeof PERFORMANCE_SCHEMA;
  areas: Area[];
  findings: Finding[];
  metrics: Metrics;
  measures: MeasureResult[];
  thresholds: { pass: boolean; failures: ThresholdFailure[] };
  /** What was cut by a cap; empty when everything was read. */
  truncated: string[];
}

export interface PerformanceConfig {
  lang?: string;
  exclude?: string[];
  thresholds?: Thresholds;
  measures?: Record<string, MeasureConfig>;
}

export interface Thresholds {
  max_errors?: number;
  max_warnings?: number;
  max_bundle_gzip_kb?: number;
  max_image_kb?: number;
  min_scores?: { performance?: number; accessibility?: number; seo?: number; best_practices?: number };
  max_lcp_ms?: number;
  max_cls?: number;
  max_inp_ms?: number;
  max_tbt_ms?: number;
  max_fcp_ms?: number;
  metrics?: Record<string, { max?: number; min?: number }>;
}

export interface MeasureConfig {
  run: string[];
  parser: 'lighthouse' | 'json' | 'regex-number';
  /** Report file written by the command (relative to the root); stdout is parsed when absent. */
  report?: string;
  /** `json`: metric name → dot path. `regex-number`: metric name → pattern with one capture group. */
  metrics?: Record<string, string>;
  timeout_s?: number;
  cwd?: string;
}
