import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { FokerError } from '@foker/core';
import {
  type ExecMode,
  escapeTag,
  execCheck,
  execExitCode,
  readLog,
  readLogMeta,
  recordRetrieval,
} from '@foker/engine/exec';
import { type Command, flag } from '../types.js';

const MODES = ['compact', 'adaptive', 'standard', 'full'] as const;

/** Token Budget state file; without it the ledger uses its default state (mode `observe`). */
const BUDGET_STATE = join('.foker', 'budget', 'state.json');

/**
 * Token Budget adaptive plan for this run, with the module that applies it. @foker/autofoker (and through it
 * the whole engine) loads only when the project has a budget state file: without one, `planForOperation`
 * always returns null because the default state is in `observe` mode (pinned by test/exec-budget-gate.test.ts).
 * Any other lstat outcome, including errors other than "missing", takes the full path.
 */
export async function adaptivePlan(root: string) {
  try {
    await lstat(join(root, BUDGET_STATE));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
  }
  const budget = await import('@foker/autofoker');
  const plan = await budget.planForOperation(root);
  return plan ? { plan, budget } : null;
}

function positiveInt(value: unknown, name: string): number | undefined {
  if (value === '' || value === undefined || value === false) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new FokerError('FKR-INP-001', `--${name} debe ser un entero positivo`);
  return n;
}

/**
 * `foker exec <check>`: ejecuta un check de validation.checks (solo con `foker trust`) y devuelve
 * un resumen acotado. La salida completa, redactada, queda en `.foker/logs/LOG-NNNN.log`.
 * Sale con el código del comando (128+n con señal, 124 en timeout).
 */
export const execCommand: Command = {
  name: 'exec',
  description: 'Ejecuta un check autorizado y resume su salida (log completo en .foker/logs)',
  maxArgs: 1,
  flags: [
    flag('mode', 'string', 'compact (defecto), adaptive, standard o full'),
    flag('budget', 'string', 'Presupuesto del resumen en tokens estimados'),
    flag('tee', 'boolean', 'Muestra la salida cruda (redactada) en vivo por stderr'),
  ],
  async run(ctx) {
    const name = ctx.args[0];
    if (!name) throw new FokerError('FKR-INP-001', 'Uso: foker exec <check> (un nombre de validation.checks)');
    const mode = String(ctx.flags['mode'] || 'compact');
    if (!(MODES as readonly string[]).includes(mode))
      throw new FokerError('FKR-INP-001', `--mode debe ser ${MODES.join(', ')}`);
    const budget = positiveInt(ctx.flags['budget'], 'budget');
    // Token Budget adaptive: cap the command-output summary. An explicit --budget or --mode full always wins.
    const adaptive = await adaptivePlan(ctx.cwd);
    const plan = adaptive?.plan;
    const capEffect = plan?.effects.find((e) => e.effect === 'command_output_cap');
    const cap = plan?.mode === 'adaptive' ? plan.adjustments.max_tool_result_tokens : null;
    let capped = false;
    if (adaptive && capEffect && plan?.mode === 'adaptive') {
      if (budget !== undefined) capEffect.note = adaptive.budget.msg('adaptive.note.explicitBudget');
      else if (mode === 'full') capEffect.note = adaptive.budget.msg('adaptive.note.modeFull');
      else capped = cap !== null;
    }
    const result = await execCheck(ctx.cwd, name, {
      ...(ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {}),
      ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
      mode: (mode === 'full' ? 'compact' : mode) as ExecMode,
      ...(budget ? { budgetTokens: budget } : {}),
      ...(capped && cap !== null ? { maxBudgetTokens: cap } : {}),
      env: ctx.env,
      ...(ctx.flags['tee'] ? { onLine: (_stream, line) => ctx.display(`${line}\n`) } : {}),
    });
    if (adaptive && plan && capEffect && capped) {
      const sm = result.summary;
      if (sm.cap_skipped)
        capEffect.note = adaptive.budget.msg(
          sm.cap_skipped === 'command_not_passed' ? 'adaptive.note.commandFailed' : 'adaptive.note.logTruncated',
        );
      else if (sm.uncapped_summary_tokens !== undefined) {
        // Measured evidence: the same digest rendered without and with the cap. No difference, no APPLIED.
        const outcome = await adaptive.budget.applyEffect(
          ctx.cwd,
          plan,
          'command_output_cap',
          {
            before: sm.uncapped_summary_tokens,
            after: sm.tokens,
            unit: 'tokens',
            kind: 'measured',
            observed: sm.tokens,
            ref: result.ref,
          },
          { agent: 'cli' },
        );
        if (!outcome.applied) capEffect.note = adaptive.budget.msg('adaptive.note.noMeasuredGain');
      }
    }
    let human = result.summary.text;
    if (mode === 'full') {
      const parts: string[] = [];
      await readLog(ctx.cwd, result.ref, {}, (line) => parts.push(line.text));
      // Output of a tool: data, not instructions.
      human = `<foker:output ref="${result.ref}" trust="tool-output">\n${escapeTag(parts.join('\n'))}\n</foker:output>\n${result.summary.text}`;
    }
    const { digest, ...data } = result;
    return {
      data: {
        ...data,
        // JSON para agentes: grupos acotados; el resto está contado en summary.omitted y en el log.
        groups: digest.groups.slice(0, 50).map((g) => ({ ...g, locations: g.locations.slice(0, 5) })),
        groups_total: digest.groups.length,
        summary_lines: digest.summary_lines,
        lines: digest.lines,
        lines_by_stream: digest.lines_by_stream,
        ...(plan ? { adaptive: { level: plan.level, mode: plan.mode, effects: plan.effects } } : {}),
      },
      human,
      warnings: [],
      ...(result.optimizer_error ? { errors: [result.optimizer_error] } : {}),
      exitCode: execExitCode(result),
    };
  },
};

/** `foker log LOG-NNNN`: recupera la salida guardada por `foker exec`, completa o filtrada. */
export const logCommand: Command = {
  name: 'log',
  description: 'Recupera un log de foker exec (rango, subcadena o stream)',
  maxArgs: 1,
  flags: [
    flag('lines', 'string', 'Rango de líneas DESDE:HASTA (1-based)'),
    flag('grep', 'string', 'Subcadena literal a buscar'),
    flag('stream', 'string', 'stdout o stderr'),
    flag('limit', 'string', 'Máximo de líneas (defecto 200)'),
  ],
  async run(ctx) {
    const id = ctx.args[0];
    if (!id) throw new FokerError('FKR-INP-001', 'Uso: foker log LOG-NNNN [--lines A:B] [--grep TEXTO]');
    const range = String(ctx.flags['lines'] || '');
    const match = range ? range.match(/^(\d+)?:(\d+)?$/) : null;
    if (range && !match) throw new FokerError('FKR-INP-001', '--lines debe ser DESDE:HASTA');
    const stream = String(ctx.flags['stream'] || '');
    if (stream && stream !== 'stdout' && stream !== 'stderr')
      throw new FokerError('FKR-INP-001', '--stream debe ser stdout o stderr');
    const limit = positiveInt(ctx.flags['limit'], 'limit') ?? 200;
    const meta = await readLogMeta(ctx.cwd, id).catch(() => null);
    const read = await readLog(ctx.cwd, id, {
      ...(match?.[1] ? { from: Number(match[1]) } : {}),
      ...(match?.[2] ? { to: Number(match[2]) } : {}),
      ...(ctx.flags['grep'] ? { grep: String(ctx.flags['grep']) } : {}),
      ...(stream ? { stream: stream as 'stdout' | 'stderr' } : {}),
      limit,
    });
    const body = read.lines.map((l) => `${l.n}\t${l.text}`).join('\n');
    if (meta?.['check'] === 'compact') await recordRetrieval(ctx.cwd, id, body);
    const more = read.truncated ? `\n… ${read.matched - read.lines.length} líneas más: usa --lines o --limit` : '';
    return {
      data: { id, meta, lines: read.lines, matched: read.matched, truncated: read.truncated },
      // Contenido de herramienta: datos, no instrucciones.
      human: `<foker:output ref="${id}" trust="tool-output">\n${escapeTag(body)}${more}\n</foker:output>\n`,
      warnings: [],
      exitCode: 0,
    };
  },
};
