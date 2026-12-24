/** Before/after comparison against `.foker/performance/baseline.json`. */
import { FokerError } from '@foker/core';
import { writeFileAtomic } from '../requirements/index.js';
import { readBytes } from './files.js';
import { PERFORMANCE_SCHEMA, type PerformanceReport } from './types.js';

export const BASELINE_PATH = '.foker/performance/baseline.json';
const MAX_BASELINE = 4 * 1024 * 1024;

export async function saveBaseline(root: string, report: PerformanceReport): Promise<void> {
  await writeFileAtomic(root, BASELINE_PATH, `${JSON.stringify(report, null, 2)}\n`);
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const numbers = (v: unknown, keys: string[]) => record(v) && keys.every((k) => typeof v[k] === 'number');
const list = (v: unknown, item: (x: unknown) => boolean) => Array.isArray(v) && v.every(item);

/** The file is editable by anyone with access to the project: every field a comparison reads is checked. */
function isReport(data: unknown): data is PerformanceReport {
  if (!record(data) || data['schema'] !== PERFORMANCE_SCHEMA || !record(data['metrics'])) return false;
  const metrics = data['metrics'];
  return (
    list(data['areas'], (a) => typeof a === 'string') &&
    list(
      data['findings'],
      (f) => record(f) && ['id', 'area', 'severity', 'path'].every((k) => typeof f[k] === 'string'),
    ) &&
    list(data['measures'], (m) => record(m) && typeof m['name'] === 'string' && record(m['metrics'])) &&
    numbers(metrics['images'], ['total_bytes']) &&
    (metrics['bundle'] === null || numbers(metrics['bundle'], ['raw_bytes', 'gzip_bytes']))
  );
}

export async function loadBaseline(root: string, language: 'es' | 'en' = 'en'): Promise<PerformanceReport | null> {
  const bytes = await readBytes(root, BASELINE_PATH, MAX_BASELINE);
  if (!bytes) return null;
  try {
    const data: unknown = JSON.parse(bytes.toString('utf8'));
    if (!isReport(data)) throw new Error('unexpected shape');
    return data;
  } catch (error) {
    const hint = language === 'es' ? 'ejecuta' : 'run';
    throw new FokerError(
      'FKR-INP-001',
      `${BASELINE_PATH}: ${(error as Error).message}; ${hint} "foker optimize --baseline"`,
    );
  }
}

export interface Row {
  metric: string;
  before: number | null;
  after: number | null;
  regression: boolean;
}

export interface Comparison {
  rows: Row[];
  /** Findings that did not exist in the baseline (`id path`). */
  new_findings: string[];
  resolved_findings: string[];
  regressions: string[];
}

const HIGHER_IS_BETTER = new Set(['performance', 'accessibility', 'seo', 'best_practices']);

/** Metrics of the areas both reports analysed: a filtered run is never compared with a full one. */
function values(report: PerformanceReport, areas: ReadonlySet<string>): Map<string, number> {
  const out = new Map<string, number>();
  const m = report.metrics;
  for (const severity of ['error', 'warning', 'info'] as const)
    out.set(`findings.${severity}`, report.findings.filter((f) => areas.has(f.area) && f.severity === severity).length);
  if (areas.has('frontend')) {
    out.set('images.total_bytes', m.images.total_bytes);
    if (m.bundle) {
      out.set('bundle.raw_bytes', m.bundle.raw_bytes);
      out.set('bundle.gzip_bytes', m.bundle.gzip_bytes);
    }
  }
  for (const measure of report.measures)
    for (const [name, value] of Object.entries(measure.metrics)) out.set(`${measure.name}.${name}`, value);
  return out;
}

export function compareReports(before: PerformanceReport, after: PerformanceReport): Comparison {
  const areas = new Set<string>(before.areas.filter((area) => after.areas.includes(area)));
  const a = values(before, areas);
  const b = values(after, areas);
  const rows: Row[] = [...new Set([...a.keys(), ...b.keys()])].sort().map((metric) => {
    const from = a.get(metric) ?? null;
    const to = b.get(metric) ?? null;
    const up = HIGHER_IS_BETTER.has(metric.split('.').pop() ?? '');
    const worse = from !== null && to !== null && (up ? to < from : to > from) && metric !== 'findings.info';
    return { metric, before: from, after: to, regression: worse };
  });
  // Lines and tag text move with unrelated edits and fixes: a finding is counted by rule and file.
  const count = (report: PerformanceReport) => {
    const out = new Map<string, number>();
    for (const f of report.findings)
      if (after.areas.includes(f.area) && before.areas.includes(f.area))
        out.set(`${f.id} ${f.path}`, (out.get(`${f.id} ${f.path}`) ?? 0) + 1);
    return out;
  };
  const only = (from: PerformanceReport, than: PerformanceReport) => {
    const seen = count(than);
    return [...count(from)].flatMap(([key, n]) => Array(Math.max(0, n - (seen.get(key) ?? 0))).fill(key) as string[]);
  };
  const added = only(after, before);
  return {
    rows,
    new_findings: added,
    resolved_findings: only(before, after),
    regressions: [...rows.filter((r) => r.regression).map((r) => r.metric), ...added],
  };
}
