/**
 * Performance Engine in Autofoker (ADR-059): findings become backlog tasks, so every optimisation goes
 * through the ledger and its gates, and the plan item `O01` closes only while the thresholds pass.
 */
import { posix } from 'node:path';
import {
  type Area,
  type Finding,
  type PerformanceReport,
  performanceFingerprint,
  runPerformance,
  type ThresholdFailure,
  thresholdsNeedMeasures,
  writeFileAtomic,
} from '@foker/engine';
import type { AutofokerState } from '@foker/schemas';
import { PERFORMANCE_ITEM } from './performance-item.js';
import { readInside } from './store.js';
import { type AddTasksResult, addTasks, applyTasks, type TaskInput } from './tasks.js';

export { PERFORMANCE_ITEM };

const AGENTS: Record<Area, string> = {
  frontend: 'foker-frontend',
  seo: 'foker-frontend',
  accessibility: 'foker-frontend',
  backend: 'foker-backend',
  dependencies: 'foker-backend',
  database: 'foker-database',
  infrastructure: 'foker-lifecycle',
};
const SKILLS: Record<Area, string[]> = {
  frontend: ['performance-optimization', 'frontend-development'],
  seo: ['performance-optimization', 'frontend-development'],
  accessibility: ['performance-optimization', 'accessibility'],
  backend: ['performance-optimization', 'backend-development'],
  dependencies: ['performance-optimization', 'dependency-audit'],
  database: ['performance-optimization', 'database-design'],
  infrastructure: ['performance-optimization'],
};
const MAX_IDS = 8;
const SAFE_PATH = /^[\w.@+-][\w./@+-]*$/;

/** Narrowest useful scope: the directories of the findings (root files one by one). */
function scopeOf(findings: Finding[]): string[] {
  const out = new Set<string>();
  for (const f of findings) {
    if (!SAFE_PATH.test(f.path) || f.path.split('/').includes('..')) continue;
    const dir = posix.dirname(f.path);
    out.add(dir === '.' ? f.path : `${dir}/**`);
    if (f.id === 'PERF-INF-003') out.add(dir === '.' ? '.dockerignore' : `${dir}/.dockerignore`);
  }
  return [...out].sort().slice(0, 32);
}

/** One task per area with errors or warnings, plus one for thresholds that findings do not explain. */
export function performanceTasks(report: Pick<PerformanceReport, 'areas' | 'findings' | 'thresholds'>): TaskInput[] {
  const tasks: TaskInput[] = [];
  for (const area of report.areas) {
    const findings = report.findings.filter((f) => f.area === area && f.severity !== 'info');
    const scope = scopeOf(findings);
    if (!scope.length) continue;
    const ids = [...new Set(findings.map((f) => f.id))].sort();
    const shown = ids.slice(0, MAX_IDS).join(', ');
    tasks.push({
      title: `Performance (${area}): ${shown}`,
      description: findings
        .slice(0, 15)
        .map((f) => `${f.id} ${f.path}${f.line ? `:${f.line}` : ''} ${f.message}. ${f.fix}.`)
        .join('\n')
        .slice(0, 2000),
      agent: AGENTS[area],
      kind: 'feature',
      scope,
      skills: SKILLS[area],
      files: [...new Set(findings.map((f) => f.path).filter((p) => SAFE_PATH.test(p)))].slice(0, 50),
      acceptance: [
        `\`foker optimize --area ${area}\` no longer reports ${shown}`,
        '`foker validate` passes: behaviour, security and tests are unchanged',
      ],
    });
  }
  // Nothing a task can fix is queued: a missing measurement needs trust or configuration, not code.
  const measured = report.thresholds.failures.filter(
    (f) => (f.reason === 'exceeded' || f.reason === 'below') && !/^max_(errors|warnings)$/.test(f.threshold),
  );
  if (measured.length) {
    const names = measured.map((f) => f.threshold).sort();
    tasks.push({
      title: `Performance thresholds: ${names.join(', ')}`.slice(0, 200),
      agent: 'foker-frontend',
      kind: 'feature',
      scope: ['**'],
      skills: ['performance-optimization'],
      acceptance: ['`foker optimize --measure` passes every configured threshold', '`foker validate` passes'],
    });
  }
  return tasks;
}

export async function addPerformanceTasks(root: string, report: PerformanceReport): Promise<AddTasksResult | null> {
  const tasks = performanceTasks(report);
  if (!tasks.length) return null;
  return addTasks(root, tasks, { defaultScope: ['**'] });
}

/**
 * What the gate compares against: the static errors that existed when the run was planned. Under `.foker/`,
 * which no task may write. `last` avoids running the measures again over an unchanged project.
 */
export const GATE_PATH = '.foker/performance/gate.json';
const GATE_SCHEMA = 'foker.performance-gate/1';

export interface GateResult {
  pass: boolean;
  /** Configured thresholds that did not pass. */
  failures: ThresholdFailure[];
  /** Errors that did not exist when the run was planned. */
  new_errors: number;
  areas: Area[];
  /** Only what makes the gate fail: it never queues work that cannot make it pass. */
  findings: Finding[];
}

interface GateRecord {
  schema: typeof GATE_SCHEMA;
  errors: Record<string, number>;
  last?: { fingerprint: string; result: GateResult };
}

/** A build file name carries a hash: bundle findings are counted, not located. */
const keyOf = (f: Finding) => (f.id === 'PERF-FE-005' ? f.id : `${f.id} ${f.path}`);

function errorCounts(findings: Finding[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const f of findings) if (f.severity === 'error') counts[keyOf(f)] = (counts[keyOf(f)] ?? 0) + 1;
  return counts;
}

async function loadRecord(root: string): Promise<GateRecord | null> {
  try {
    const data = JSON.parse((await readInside(root, GATE_PATH)) ?? 'null') as GateRecord | null;
    return data?.schema === GATE_SCHEMA && data.errors && typeof data.errors === 'object' ? data : null;
  } catch {
    return null;
  }
}

const saveRecord = (root: string, record: GateRecord) =>
  writeFileAtomic(root, GATE_PATH, `${JSON.stringify(record, null, 2)}\n`);

/** Called when a run is planned. An existing record is only replaced by a new run. */
export async function recordPerformanceState(root: string, options: { replace: boolean }): Promise<void> {
  if (!options.replace && (await loadRecord(root))) return;
  const report = await runPerformance(root, { defaults: false });
  await saveRecord(root, { schema: GATE_SCHEMA, errors: errorCounts(report.findings) });
}

/** New errors against the record, plus the thresholds a person configured. No implicit threshold. */
export async function performanceGate(root: string, trustBaseDir?: string): Promise<GateResult> {
  const trust = trustBaseDir ? { trustBaseDir } : {};
  const record = await loadRecord(root);
  const fingerprint = await performanceFingerprint(root, trust);
  if (record?.last?.fingerprint === fingerprint) return record.last.result;
  const report = await runPerformance(root, {
    measure: await thresholdsNeedMeasures(root),
    defaults: false,
    ...trust,
  });
  const failures = report.thresholds.failures;
  // Without a record nothing can be told apart from what was already there: only configured thresholds decide.
  const before = record?.errors ?? errorCounts(report.findings);
  const counts = errorCounts(report.findings);
  const fresh = new Set(Object.keys(counts).filter((key) => (counts[key] as number) > (before[key] ?? 0)));
  const newErrors = [...fresh].reduce((sum, key) => sum + (counts[key] as number) - (before[key] ?? 0), 0);
  const failed = new Set(failures.filter((f) => f.reason === 'exceeded').map((f) => f.threshold));
  const result: GateResult = {
    pass: report.thresholds.pass && newErrors === 0,
    failures,
    new_errors: newErrors,
    areas: report.areas,
    findings: report.findings.filter(
      (f) =>
        (f.severity === 'error' && (fresh.has(keyOf(f)) || failed.has('max_errors'))) ||
        (failed.has('max_warnings') && f.severity === 'warning') ||
        (failed.has('max_image_kb') && f.id === 'PERF-FE-001') ||
        (failed.has('max_bundle_gzip_kb') && f.id === 'PERF-FE-005'),
    ),
  };
  // A tool that failed or is missing may work next time: only a complete evaluation is remembered.
  const stable = report.measures.every((m) => m.status === 'measured' || m.status === 'untrusted');
  await saveRecord(root, {
    schema: GATE_SCHEMA,
    errors: before,
    ...(stable ? { last: { fingerprint, result } } : {}),
  });
  return result;
}

export const describeFailures = (gate: GateResult): string =>
  [
    ...(gate.new_errors ? [`${gate.new_errors} new error(s)`] : []),
    ...gate.failures.map(
      (f) => `${f.threshold} ${f.reason}${f.actual === null ? '' : ` (${f.actual}, limit ${f.limit})`}`,
    ),
  ]
    .join('; ')
    .slice(0, 400);

/**
 * The gate failed after `O01` was submitted: queue the fixes and make `O01` wait for them. Returns false when
 * there is nothing new to queue (the item then stays blocked; a person can cancel it).
 */
export function queueGateFixes(state: AutofokerState, gate: GateResult): boolean {
  const item = state.items.find((i) => i.id === PERFORMANCE_ITEM);
  const tasks = performanceTasks({
    areas: gate.areas,
    findings: gate.findings,
    thresholds: { pass: gate.pass, failures: gate.failures },
  });
  if (!item || !tasks.length) return false;
  const { added } = applyTasks(state, tasks, { defaultScope: ['**'] });
  if (!added.length) return false;
  item.deps = [...new Set([...item.deps, ...added.map((a) => a.id)])];
  return true;
}
