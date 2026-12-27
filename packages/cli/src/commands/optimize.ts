import { resolve } from 'node:path';
import { addPerformanceTasks, type MessageKey, type MessageLanguage, msg } from '@foker/autofoker';
import { FokerError } from '@foker/core';
import {
  AREAS,
  type Area,
  type Comparison,
  compareReports,
  fixPerformance,
  loadBaseline,
  type PerformanceReport,
  restorePerformance,
  runPerformance,
  saveBaseline,
} from '@foker/engine';
import { type Command, type Context, flag, type Result } from '../types.js';
import { toConfirm } from './to-confirm.js';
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

/** Once per rule: what it is, why it matters, what to do and how `--fix` treats it. */
function explain(report: PerformanceReport): string[] {
  const rules = new Map<string, PerformanceReport['findings'][number]>();
  for (const f of report.findings.slice(0, MAX_SHOWN)) if (!rules.has(f.id) || f.fix_class) rules.set(f.id, f);
  if (!rules.size) return [];
  const lines = [msg('optimize.explain')];
  for (const f of rules.values()) {
    const how = f.fix_class ? msg(`optimize.class.${f.fix_class}`, { id: f.id }) : msg('optimize.class.manual');
    lines.push(
      `  ${f.id} ${f.message} [${how}]`,
      ...(f.consequence ? [`    ${msg('optimize.consequence')}: ${f.consequence}`] : []),
      `    ${msg('optimize.solution')}: ${f.fix}`,
    );
  }
  return lines;
}

export function renderPerformance(report: PerformanceReport): string {
  const counts = report.metrics.findings;
  const lines = [msg('optimize.summary', { ...counts, files: report.metrics.files_scanned })];
  for (const f of report.findings.slice(0, MAX_SHOWN))
    lines.push(`  ${f.severity.padEnd(7)} ${f.id} ${f.path}${f.line ? `:${f.line}` : ''} ${f.message}`);
  if (report.findings.length > MAX_SHOWN)
    lines.push(msg('optimize.more', { count: report.findings.length - MAX_SHOWN }));
  lines.push(...explain(report));
  for (const m of report.measures)
    lines.push(
      `  ${m.name}: ${msg(`optimize.status.${m.status}` as MessageKey)}${m.note ? ` (${m.note})` : ''} ${Object.entries(
        m.metrics,
      )
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')}`.trimEnd(),
    );
  for (const t of report.truncated.slice(0, 10)) lines.push(msg('optimize.truncated', { what: t }));
  lines.push(report.thresholds.pass ? msg('optimize.pass') : msg('optimize.fail'));
  for (const f of report.thresholds.failures)
    lines.push(
      `  ${f.threshold}: ${msg(`optimize.reason.${f.reason}` as MessageKey)}${f.actual === null ? '' : ` ${f.actual}`}` +
        `${f.limit === null ? '' : ` (${msg('optimize.limit')} ${f.limit})`}`,
    );
  return lines.join('\n');
}

const diffText = (diffs: { diff: string }[]) => diffs.map((d) => d.diff.replace(/\n$/, ''));

function renderFixes(fixes: Awaited<ReturnType<typeof fixPerformance>>): string[] {
  const lines = [
    msg(fixes.dry_run ? 'optimize.wouldFix' : 'optimize.fixed', { count: fixes.applied.length }),
    ...fixes.applied.map((f) => `  ${f.id} ${f.path}: ${f.change}`),
    ...diffText(fixes.diffs),
  ];
  if (fixes.skipped.length)
    lines.push(
      msg('optimize.skipped', { count: fixes.skipped.length }),
      ...fixes.skipped.slice(0, MAX_SHOWN).map((f) => `  ${f.id} ${f.path}: ${f.reason}`),
    );
  return lines;
}

/** What to do after writing: how to go back, what to install and what to validate. Nothing is run here. */
function afterFixes(fixes: Awaited<ReturnType<typeof fixPerformance>>): string[] {
  if (fixes.dry_run || !fixes.applied.length) return [];
  return [
    ...(fixes.restore_id ? [msg('optimize.undo', { id: fixes.restore_id })] : []),
    ...(fixes.install ? [msg('optimize.install', { command: fixes.install })] : []),
    fixes.validate.length
      ? msg('optimize.validate', { command: fixes.validate.join(', ') })
      : msg('optimize.validateManual'),
  ];
}

async function restore(
  root: string,
  ctx: Context,
  language: MessageLanguage,
  configPath: string | undefined,
): Promise<Result> {
  const result = await restorePerformance(root, {
    id: ctx.args[0],
    dryRun: Boolean(ctx.flags['dry-run']),
    configPath,
    language,
  });
  const failed = result.conflicts.length > 0;
  const human = failed
    ? [msg('optimize.conflict', { id: result.id }), ...result.conflicts.map((p) => `  ${p}`)]
    : [
        msg(result.dry_run ? 'optimize.wouldRestore' : 'optimize.restored', {
          id: result.id,
          count: result.restored.length,
        }),
        ...result.restored.map((p) => `  ${p}`),
        ...diffText(result.diffs),
      ];
  return { data: { restore: result }, warnings: [], exitCode: failed ? 1 : 0, human: `${human.join('\n')}\n` };
}

async function run(ctx: Context): Promise<Result> {
  const root = resolve(ctx.cwd);
  const language = await applyUiLanguage(root);
  const on = (name: string) => Boolean(ctx.flags[name]);
  const dryRun = on('dry-run');
  const rawOnly = ctx.flags['only'];
  const only = (Array.isArray(rawOnly) ? rawOnly : rawOnly ? [String(rawOnly)] : [])
    .flatMap((v) => v.split(','))
    .filter(Boolean);
  const configPath = ctx.flags['config'] ? String(ctx.flags['config']) : undefined;
  if (on('restore')) {
    if (['fix', 'baseline', 'compare', 'measure', 'tasks'].some(on) || only.length || areasOf(ctx).length)
      throw new FokerError('FKR-INP-001', msg('optimize.restoreAlone'));
    return restore(root, ctx, language, configPath);
  }
  if (ctx.args.length) throw new FokerError('FKR-INP-001', msg('optimize.argument'));
  // `--dry-run` alone previews what `--fix` would do.
  const fixing = on('fix') || dryRun;
  if (only.length && !fixing) throw new FokerError('FKR-INP-001', msg('optimize.only'));
  const areas = areasOf(ctx);
  const options = {
    ...(areas.length ? { areas } : {}),
    ...(configPath ? { configPath } : {}),
    ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
    env: ctx.env,
    measure: on('measure'),
    // Asked for measures: one that did not measure is a failure.
    requireMeasures: on('measure'),
    language,
  };
  let report = await runPerformance(root, options);
  const human: string[] = [];
  let fixes: Awaited<ReturnType<typeof fixPerformance>> | undefined;
  let change: Comparison | undefined;
  if (fixing) {
    fixes = await fixPerformance(root, report, { dryRun, only, configPath, language });
    human.push(...renderFixes(fixes));
    if (!fixes.dry_run && fixes.applied.length) {
      const before = report;
      report = await runPerformance(root, options);
      change = compareReports(before, report);
    }
  }
  // A baseline run records the state; otherwise an existing one is the "before" of the comparison.
  // `--dry-run` writes nothing, whatever else was asked.
  const save = on('baseline') && !dryRun;
  const baseline = on('baseline') ? null : await loadBaseline(root, language);
  if (on('compare') && !baseline) throw new FokerError('FKR-INP-001', msg('optimize.noBaseline'));
  const comparison = baseline ? compareReports(baseline, report) : undefined;
  if (save) await saveBaseline(root, report);
  human.push(renderPerformance(report));
  if (comparison) human.push(table(comparison));
  // Without a baseline, what the fixes changed is shown against the analysis made just before them.
  else if (change) human.push(table(change));
  if (fixes) human.push(...afterFixes(fixes));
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
      ...(change ? { fix_comparison: change } : {}),
      ...(tasks ? { tasks } : {}),
    },
    warnings: [
      ...report.truncated.map((message) => ({ code: 'FKR-INP-001', message })),
      ...toConfirm(tasks?.to_confirm),
    ],
    exitCode: report.thresholds.pass ? 0 : 1,
    human: `${human.join('\n')}\n`,
  };
}

export const optimizeCommand: Command = {
  name: 'optimize',
  description: 'Analiza y optimiza el rendimiento del producto (ADR-059)',
  maxArgs: 1,
  flags: [
    flag('area', 'string[]', `Áreas: ${AREAS.join(', ')}`),
    flag('baseline', 'boolean', 'Guarda el estado actual como línea base'),
    flag('compare', 'boolean', 'Exige línea base y muestra antes/después'),
    flag('measure', 'boolean', 'Ejecuta performance.measures (requiere foker trust)'),
    flag('fix', 'boolean', 'Aplica las correcciones seguras (árbol limpio, reversibles)'),
    flag(
      'only',
      'string[]',
      'Con --fix: solo estas reglas (PERF-XXX-NNN); obligatorio para las que requieren revisión',
    ),
    flag('dry-run', 'boolean', 'Muestra el diff de --fix o --restore sin escribir nada'),
    flag('restore', 'boolean', 'Revierte la última corrección, o la del id indicado'),
    flag('tasks', 'boolean', 'Añade los hallazgos como tareas de Autofoker'),
  ],
  run,
};
