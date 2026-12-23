import { resolve } from 'node:path';
import { addPerformanceTasks, msg } from '@foker/autofoker';
import { FokerError } from '@foker/core';
import {
  AREAS,
  type Area,
  type Comparison,
  compareReports,
  fixPerformance,
  loadBaseline,
  type PerformanceReport,
  runPerformance,
  saveBaseline,
} from '@foker/engine';
import { type Command, type Context, flag, type Result } from '../types.js';
import { applyUiLanguage } from './ui-language.js';

const MAX_SHOWN = 40;

function areasOf(ctx: Context): Area[] {
  const raw = ctx.flags['area'];
  const list = (Array.isArray(raw) ? raw : raw ? [String(raw)] : []).flatMap((v) => v.split(',')).filter(Boolean);
  for (const area of list)
    if (!(AREAS as readonly string[]).includes(area))
      throw new FokerError('FKR-INP-001', msg('optimize.area', { areas: AREAS.join(', ') }));
  return list as Area[];
}

function table(comparison: Comparison): string {
  const cell = (v: number | null) => (v === null ? '—' : String(v));
  const rows = comparison.rows.map(
    (r) =>
      `  ${r.metric.padEnd(28)} ${cell(r.before).padStart(10)} ${cell(r.after).padStart(10)}${r.regression ? ' !' : ''}`,
  );
  return [
    `  ${msg('optimize.metric').padEnd(28)} ${msg('optimize.before').padStart(10)} ${msg('optimize.after').padStart(10)}`,
    ...rows,
    msg('optimize.changes', {
      resolved: comparison.resolved_findings.length,
      added: comparison.new_findings.length,
      regressions: comparison.regressions.length,
    }),
  ].join('\n');
}

export function renderPerformance(report: PerformanceReport): string {
  const counts = report.metrics.findings;
  const lines = [msg('optimize.summary', { ...counts, files: report.metrics.files_scanned })];
  for (const f of report.findings.slice(0, MAX_SHOWN))
    lines.push(`  ${f.severity.padEnd(7)} ${f.id} ${f.path}${f.line ? `:${f.line}` : ''} ${f.message}`);
  if (report.findings.length > MAX_SHOWN)
    lines.push(msg('optimize.more', { count: report.findings.length - MAX_SHOWN }));
  for (const m of report.measures)
    lines.push(
      `  ${m.name}: ${m.status}${m.note ? ` (${m.note})` : ''} ${Object.entries(m.metrics)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')}`.trimEnd(),
    );
  for (const t of report.truncated.slice(0, 10)) lines.push(msg('optimize.truncated', { what: t }));
  lines.push(report.thresholds.pass ? msg('optimize.pass') : msg('optimize.fail'));
  for (const f of report.thresholds.failures)
    lines.push(`  ${f.threshold}: ${f.reason}${f.actual === null ? '' : ` ${f.actual}`} (limit ${f.limit})`);
  return lines.join('\n');
}

async function run(ctx: Context): Promise<Result> {
  const root = resolve(ctx.cwd);
  await applyUiLanguage(root);
  const on = (name: string) => Boolean(ctx.flags[name]);
  const dryRun = on('dry-run');
  if (dryRun && !on('fix')) throw new FokerError('FKR-INP-001', msg('optimize.dryRun'));
  const areas = areasOf(ctx);
  const configPath = ctx.flags['config'] ? String(ctx.flags['config']) : undefined;
  const options = {
    ...(areas.length ? { areas } : {}),
    ...(configPath ? { configPath } : {}),
    ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
    env: ctx.env,
    measure: on('measure'),
    // Asked for measures: one that did not measure is a failure.
    requireMeasures: on('measure'),
  };
  let report = await runPerformance(root, options);
  const human: string[] = [];
  let fixes: Awaited<ReturnType<typeof fixPerformance>> | undefined;
  if (on('fix')) {
    fixes = await fixPerformance(root, report, { dryRun, configPath });
    human.push(
      msg(fixes.dry_run ? 'optimize.wouldFix' : 'optimize.fixed', { count: fixes.applied.length }),
      ...fixes.applied.map((f) => `  ${f.id} ${f.path}: ${f.change}`),
    );
    if (!fixes.dry_run && fixes.applied.length) report = await runPerformance(root, options);
  }
  // A baseline run records the state; otherwise an existing one is the "before" of the comparison.
  // `--dry-run` writes nothing, whatever else was asked.
  const save = on('baseline') && !dryRun;
  const baseline = on('baseline') ? null : await loadBaseline(root);
  if (on('compare') && !baseline) throw new FokerError('FKR-INP-001', msg('optimize.noBaseline'));
  const comparison = baseline ? compareReports(baseline, report) : undefined;
  if (save) await saveBaseline(root, report);
  human.push(renderPerformance(report));
  if (comparison) human.push(table(comparison));
  if (save) human.push(msg('optimize.saved'));
  let tasks: Awaited<ReturnType<typeof addPerformanceTasks>> | undefined;
  if (on('tasks') && !dryRun) {
    tasks = await addPerformanceTasks(root, report);
    human.push(msg('optimize.tasks', { ids: tasks?.added.map((t) => t.id).join(', ') || '—' }));
  }
  return {
    data: {
      ...report,
      ...(comparison ? { comparison } : {}),
      ...(fixes ? { fixes } : {}),
      ...(tasks ? { tasks } : {}),
    },
    warnings: report.truncated.map((message) => ({ code: 'FKR-INP-001', message })),
    exitCode: report.thresholds.pass ? 0 : 1,
    human: `${human.join('\n')}\n`,
  };
}

export const optimizeCommand: Command = {
  name: 'optimize',
  description: 'Analiza y optimiza el rendimiento del producto (ADR-059)',
  maxArgs: 0,
  flags: [
    flag('area', 'string[]', `Áreas: ${AREAS.join(', ')}`),
    flag('baseline', 'boolean', 'Guarda el estado actual como línea base'),
    flag('compare', 'boolean', 'Exige línea base y muestra antes/después'),
    flag('measure', 'boolean', 'Ejecuta performance.measures (requiere foker trust)'),
    flag('fix', 'boolean', 'Aplica solo correcciones que no cambian el comportamiento (árbol limpio)'),
    flag('dry-run', 'boolean', 'Con --fix: previsualiza sin escribir nada'),
    flag('tasks', 'boolean', 'Añade los hallazgos como tareas de Autofoker'),
  ],
  run,
};
