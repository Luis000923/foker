/**
 * Performance Engine in Autofoker (ADR-059): findings become backlog tasks, so every optimisation goes
 * through the ledger and its gates, and the plan item `O01` closes only while the thresholds pass.
 */
import { posix } from 'node:path';
import { type Area, type Finding, type PerformanceReport, runPerformance } from '@foker/engine';
import type { AutofokerState } from '@foker/schemas';
import { type AddTasksResult, addTasks, applyTasks, type TaskInput } from './tasks.js';

export const PERFORMANCE_ITEM = 'O01';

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
export function performanceTasks(report: PerformanceReport): TaskInput[] {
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
    (f) => f.reason !== 'unmeasured' && !/^max_(errors|warnings)$/.test(f.threshold),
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

export const describeFailures = (report: PerformanceReport): string =>
  report.thresholds.failures
    .map((f) => `${f.threshold} ${f.reason}${f.actual === null ? '' : ` (${f.actual}, limit ${f.limit})`}`)
    .join('; ')
    .slice(0, 400);

export async function performanceGate(root: string, trustBaseDir?: string): Promise<PerformanceReport> {
  return runPerformance(root, { measure: true, ...(trustBaseDir ? { trustBaseDir } : {}) });
}

/** Only the findings a failing threshold counts: the gate never queues work that cannot make it pass. */
function blocking(report: PerformanceReport): PerformanceReport {
  const failed = new Set(report.thresholds.failures.filter((f) => f.reason !== 'unmeasured').map((f) => f.threshold));
  return {
    ...report,
    findings: report.findings.filter(
      (f) =>
        (failed.has('max_errors') && f.severity === 'error') ||
        (failed.has('max_warnings') && f.severity === 'warning') ||
        (failed.has('max_image_kb') && f.id === 'PERF-FE-001') ||
        (failed.has('max_bundle_gzip_kb') && f.id === 'PERF-FE-005'),
    ),
  };
}

/**
 * The thresholds failed after `O01` was submitted: queue the fixes and make `O01` wait for them. Returns
 * false when there is nothing new to queue (the item then stays blocked and is re-evaluated on reconcile).
 */
export function queueGateFixes(state: AutofokerState, report: PerformanceReport): boolean {
  const item = state.items.find((i) => i.id === PERFORMANCE_ITEM);
  const tasks = performanceTasks(blocking(report));
  if (!item || !tasks.length) return false;
  const { added } = applyTasks(state, tasks, { defaultScope: ['**'] });
  if (!added.length) return false;
  item.deps = [...new Set([...item.deps, ...added.map((a) => a.id)])];
  return true;
}
