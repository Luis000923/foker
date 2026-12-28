import { createHash } from 'node:crypto';
/**
 * Performance Engine in Autofoker (ADR-059): findings become backlog tasks, so every optimisation goes
 * through the ledger and its gates, and the plan item `O01` closes only while the thresholds pass.
 */
import { posix } from 'node:path';
import {
  type Area,
  type Finding,
  type MeasureResult,
  type PerformanceReport,
  performanceFingerprint,
  runPerformance,
  type ThresholdFailure,
  thresholdsNeedMeasures,
  writeFileAtomic,
} from '@foker/engine';
import type { AutofokerItem, AutofokerState } from '@foker/schemas';
import { msg } from './messages.js';
import { PERFORMANCE_ITEM } from './performance-item.js';
import { readInside } from './store.js';
import { type AddTasksResult, addTasks, applyTasks, requestOf, stopKey, type TaskInput } from './tasks.js';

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
 * What the gate compares against: the errors that existed when the run was planned. The file is written once
 * and its hash is kept in the Autofoker state; `.foker/` is protected from tasks. This detects accidents and
 * silent edits, not someone who can rewrite both the record and the state.
 */
export const GATE_PATH = '.foker/performance/gate.json';
const GATE_SCHEMA = 'foker.performance-gate/1';
type GateState = NonNullable<AutofokerState['performance_gate']>;

export interface GateResult {
  pass: boolean;
  /** Configured thresholds that did not pass. */
  failures: ThresholdFailure[];
  /** Errors that did not exist when the run was planned. */
  new_errors: number;
  areas: Area[];
  /** Only what makes the gate fail: it never queues work that cannot make it pass. */
  findings: Finding[];
  /** What the analysis skipped: a new error there is not seen. */
  not_analysed: string[];
  /** The record cannot be trusted: the gate stays closed. */
  problem?: string;
  /** Measure results to remember for identical inputs. */
  measured?: GateState['measured'];
}

interface Recorded {
  id: string;
  path: string;
  fingerprint: string;
}

const recordHash = (content: string) => createHash('sha256').update(content).digest('hex');
/** Errors about a whole file: the file may be edited without the error being a new one. */
const FILE_LEVEL = new Set(['PERF-SEO-001', 'PERF-FE-001']);

const errorsOf = (findings: Finding[]): Recorded[] =>
  findings
    .filter((f) => f.severity === 'error')
    // A build file name and content change on every build: bundle errors are counted, not located.
    .map((f) =>
      f.id === 'PERF-FE-005'
        ? { id: f.id, path: '', fingerprint: '' }
        : { id: f.id, path: f.path, fingerprint: f.fingerprint ?? '' },
    );

/**
 * Current errors without a counterpart in the record. Matched one to one: first in place, then by content
 * anywhere (a renamed file), then, for whole-file errors only, by path (an edited page).
 */
function newFindings(recorded: Recorded[], findings: Finding[]): Finding[] {
  let pending = findings.filter((f) => f.severity === 'error');
  const left = [...recorded];
  const passes: ((r: Recorded, f: Recorded) => boolean)[] = [
    (r, f) => r.path === f.path && r.fingerprint === f.fingerprint,
    (r, f) => r.fingerprint === f.fingerprint,
    (r, f) => FILE_LEVEL.has(f.id) && r.path === f.path,
  ];
  for (const same of passes)
    pending = pending.filter((finding) => {
      const current = errorsOf([finding])[0] as Recorded;
      const at = left.findIndex((r) => r.id === current.id && same(r, current));
      if (at < 0) return true;
      left.splice(at, 1);
      return false;
    });
  return pending;
}

const analyse = (root: string, options: Parameters<typeof runPerformance>[1]) =>
  runPerformance(root, { defaults: false, maxFindings: 20_000, ...options });

/** Called when a run is planned: writes the record and returns the hash the state must keep. */
export async function recordPerformanceState(root: string): Promise<GateState> {
  const report = await analyse(root, {});
  const content = `${JSON.stringify({ schema: GATE_SCHEMA, errors: errorsOf(report.findings) })}\n`;
  await writeFileAtomic(root, GATE_PATH, content);
  return { record_hash: recordHash(content) };
}

/** The record, only if it is byte for byte the one the state knows. */
async function loadRecord(root: string, expected: string | undefined): Promise<Recorded[] | null> {
  try {
    const content = await readInside(root, GATE_PATH, 16 * 1024 * 1024);
    if (content === undefined || !expected || recordHash(content) !== expected) return null;
    const data = JSON.parse(content) as { schema?: string; errors?: Recorded[] };
    return data.schema === GATE_SCHEMA && Array.isArray(data.errors) ? data.errors : null;
  } catch {
    return null;
  }
}

/** New errors against the record, plus the thresholds a person configured. No implicit threshold. */
export async function performanceGate(
  root: string,
  gate: AutofokerState['performance_gate'],
  trustBaseDir?: string,
): Promise<GateResult> {
  const recorded = await loadRecord(root, gate?.record_hash);
  if (!recorded)
    return {
      pass: false,
      failures: [],
      new_errors: 0,
      areas: [],
      findings: [],
      not_analysed: [],
      problem: msg('optimize.gateRecord'),
    };
  const trust = trustBaseDir ? { trustBaseDir } : {};
  const measure = await thresholdsNeedMeasures(root);
  const inputs = measure ? await performanceFingerprint(root, trust) : '';
  // Only the measure results are reused; the analysis and the verdict are always computed here.
  const reused =
    measure && gate?.measured?.inputs_hash === inputs ? (gate.measured.results as MeasureResult[]) : undefined;
  const report = await analyse(root, { measure, ...(reused ? { measured: reused } : {}), ...trust });
  const failures = report.thresholds.failures;
  const fresh = newFindings(recorded, report.findings);
  const failed = new Set(failures.filter((f) => f.reason === 'exceeded').map((f) => f.threshold));
  return {
    pass: report.thresholds.pass && fresh.length === 0,
    failures,
    new_errors: fresh.length,
    areas: report.areas,
    not_analysed: report.truncated.slice(0, 20),
    // A tool that failed or is missing may work next time: only complete results are remembered.
    ...(measure && report.measures.every((m) => m.status === 'measured')
      ? { measured: { inputs_hash: inputs, results: report.measures } }
      : {}),
    findings: report.findings.filter(
      (f) =>
        fresh.includes(f) ||
        (failed.has('max_errors') && f.severity === 'error') ||
        (failed.has('max_warnings') && f.severity === 'warning') ||
        (failed.has('max_image_kb') && f.id === 'PERF-FE-001') ||
        (failed.has('max_bundle_gzip_kb') && f.id === 'PERF-FE-005'),
    ),
  };
}

export const describeFailures = (gate: GateResult): string =>
  [
    ...(gate.problem ? [gate.problem] : []),
    ...(gate.new_errors ? [`${gate.new_errors} new error(s)`] : []),
    ...gate.failures.map(
      (f) => `${f.threshold} ${f.reason}${f.actual === null ? '' : ` (${f.actual}, limit ${f.limit})`}`,
    ),
    ...(gate.not_analysed.length ? [`not analysed: ${gate.not_analysed.join(', ')}`] : []),
  ]
    .join('; ')
    .slice(0, 400);

/**
 * The gate failed after `O01` was submitted: queue the fixes and make `O01` wait for them. Returns false when
 * there is nothing new to queue (the item then stays blocked; a person can cancel it).
 */
export function queueGateFixes(
  state: AutofokerState,
  gate: GateResult,
  protectedPaths: readonly string[],
  resumed: ReadonlySet<string> = new Set(),
): boolean {
  const item = state.items.find((i) => i.id === PERFORMANCE_ITEM);
  const tasks = performanceTasks({
    areas: gate.areas,
    findings: gate.findings,
    thresholds: { pass: gate.pass, failures: gate.failures },
  });
  // An area whose fix somebody cancelled is not queued again, also with one finding more: the gate stays blocked, and a
  // person decides.
  const stands = (i: AutofokerItem) => i.status === 'cancelled' && !(i.stop && resumed.has(stopKey(i.stop, i.title)));
  const cancelled = new Set(state.items.filter(stands).map((i) => requestOf(i.title)));
  const wanted = tasks.filter((t) => !cancelled.has(requestOf(t.title)));
  if (!item || !wanted.length) return false;
  const { added } = applyTasks(state, wanted, { defaultScope: ['**'], protectedPaths, resumed });
  if (!added.length) return false;
  item.deps = [...new Set([...item.deps, ...added.map((a) => a.id)])];
  return true;
}
