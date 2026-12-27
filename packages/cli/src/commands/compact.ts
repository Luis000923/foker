import { FokerError } from '@foker/core';
import {
  COMPACT_MODES,
  type CompactMode,
  compactText,
  compactUsage,
  logLimits,
  MAX_LOG_DAYS,
  pruneLogs,
  recordCompaction,
} from '@foker/engine/exec';
import { type Command, type Context, flag, type Result } from '../types.js';
import { adaptivePlan } from './exec.js';

const USAGE =
  'Uso: COMANDO 2>&1 | foker compact [--mode MODO], foker compact status, foker compact mode MODO, foker compact keep DÍAS|always';
/** Above this nothing is shortened: the text would have to be held several times in memory. */
const MAX_INPUT = 32 * 1024 * 1024;

function modeOf(value: string): CompactMode {
  if (!(COMPACT_MODES as readonly string[]).includes(value))
    throw new FokerError('FKR-INP-001', `El modo debe ser ${COMPACT_MODES.join(', ')}`);
  return value as CompactMode;
}
const preferences = () => import('@foker/engine');

async function filter(ctx: Context): Promise<Result> {
  if (!ctx.bytes) throw new FokerError('FKR-INP-001', USAGE);
  const input = await ctx.bytes.read();
  const chosen = String(ctx.flags['mode'] || '');
  const mode = chosen ? modeOf(chosen) : await (await preferences()).compactMode(ctx.cwd);
  const text = input.toString('utf8');
  const asItCame = (why: string): Result => {
    ctx.bytes?.write(input);
    ctx.log(`foker compact: ${why}`);
    return { data: { method: 'off', reason: why }, human: '', warnings: [], exitCode: 0 };
  };
  if (mode === 'off' && !ctx.flags['json']) return asItCame('modo off');
  if (input.length > MAX_INPUT) return asItCame('entrada demasiado grande');
  if (!Buffer.from(text).equals(input)) return asItCame('la entrada no es UTF-8');

  const plan = mode === 'adaptive' ? (await adaptivePlan(ctx.cwd))?.plan : undefined;
  const cap = plan?.mode === 'adaptive' ? plan.adjustments.max_tool_result_tokens : null;
  const result = await compactText(ctx.cwd, text, {
    mode,
    env: ctx.env,
    ...(cap ? { adaptiveLimit: cap } : {}),
  });
  if (mode !== 'off') await recordCompaction(ctx.cwd, result);
  return { data: result, human: result.text, warnings: [], exitCode: 0 };
}

async function status(ctx: Context): Promise<Result> {
  const mode = await (await preferences()).compactMode(ctx.cwd);
  const usage = await compactUsage(ctx.cwd);
  const human = [
    `modo: ${mode}`,
    `usos: ${usage.runs}, ${usage.shortened} acortados; ${usage.retrievals} recuperaciones`,
    `tokens estimados: ${usage.tokens_before} → ${usage.tokens_after}, ${usage.tokens_retrieved} recuperados; neto ${usage.tokens_net}${usage.full ? ' (registro lleno)' : ''}`,
    'Son estimaciones por bytes, sin contar la instrucción de cada sesión. No son dinero.',
  ].join('\n');
  return { data: { mode, usage }, human: `${human}\n`, whole: true, warnings: [], exitCode: 0 };
}

/** Days that the logs of `foker exec` and `foker compact` are kept. It deletes the older ones at once: the person asked. */
async function keep(ctx: Context, value: string): Promise<Result> {
  const days = value === 'always' ? undefined : /^\d{1,4}$/.test(value) ? Number(value) : 0;
  if (days !== undefined && (days < 1 || days > MAX_LOG_DAYS))
    throw new FokerError('FKR-INP-001', `Los días van de 1 a ${MAX_LOG_DAYS}, o «always» para no caducar`);
  await (await preferences()).saveLogDays(ctx.cwd, days);
  const removed = days ? await pruneLogs(ctx.cwd, '', await logLimits(ctx.cwd)) : [];
  return {
    data: { log_days: days ?? null, removed },
    human: `logs: ${days ? `${days} días` : 'sin caducidad'}; ${removed.length} borrados\n`,
    warnings: [],
    exitCode: 0,
  };
}

/** `foker compact` (ADR-077): a filter for output that another program already printed. It runs no command. */
export const compactCommand: Command = {
  name: 'compact',
  description: 'Acorta la salida de otro programa que llega por stdin (status, mode, keep); apagado por defecto',
  maxArgs: 2,
  flags: [flag('mode', 'string', 'Solo para esta vez: off, balanced, aggressive o adaptive')],
  async run(ctx) {
    const [action, value] = ctx.args;
    if (action === undefined) return filter(ctx);
    if (action === 'status' && value === undefined) return status(ctx);
    if (action === 'keep' && value !== undefined) return keep(ctx, value);
    if (action === 'mode' && value !== undefined) {
      const mode = modeOf(value);
      await (await preferences()).saveCompactMode(ctx.cwd, mode);
      return { data: { mode }, human: `modo: ${mode}\n`, warnings: [], exitCode: 0 };
    }
    throw new FokerError('FKR-INP-001', USAGE);
  },
};
