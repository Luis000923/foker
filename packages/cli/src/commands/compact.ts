import { FokerError } from '@foker/core';
import {
  CAVEMAN_BINARY,
  COMPACT_MODES,
  type CompactMode,
  cavemanState,
  compactText,
  compactUsage,
  disableCaveman,
  enableCaveman,
  findCaveman,
  recordCompaction,
  runCaveman,
} from '@foker/engine/exec';
import { type Command, type Context, flag, type Result } from '../types.js';
import { adaptivePlan } from './exec.js';

const USAGE =
  'Uso: COMANDO 2>&1 | foker compact [--mode MODO], foker compact status, foker compact mode MODO, foker compact caveman on|off';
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
  const caveman = mode === 'off' ? undefined : await cavemanState(ctx.cwd, ctx.env, ctx.trustBaseDir);
  const result = await compactText(ctx.cwd, text, {
    mode,
    env: ctx.env,
    ...(cap ? { adaptiveLimit: cap } : {}),
    ...(caveman?.state === 'ready'
      ? { external: { name: 'caveman', run: (safe: string) => runCaveman(caveman.approval, safe) } }
      : {}),
  });
  if (mode !== 'off') await recordCompaction(ctx.cwd, result);
  return { data: result, human: result.text, warnings: [], exitCode: 0 };
}

async function status(ctx: Context): Promise<Result> {
  const mode = await (await preferences()).compactMode(ctx.cwd);
  const caveman = await cavemanState(ctx.cwd, ctx.env, ctx.trustBaseDir);
  const usage = await compactUsage(ctx.cwd);
  const external = {
    not_installed: 'no instalado (opcional)',
    not_enabled: 'instalado, sin activar: foker compact caveman on',
    changed: 'el programa cambió y no se usa: foker compact caveman on',
    ready: caveman.state === 'ready' ? `activo (${caveman.approval.version})` : '',
  }[caveman.state];
  const human = [
    `modo: ${mode}`,
    `caveman: ${external}`,
    `usos: ${usage.runs}, ${usage.shortened} acortados; ${usage.retrievals} recuperaciones`,
    `tokens estimados: ${usage.tokens_before} → ${usage.tokens_after}, ${usage.tokens_retrieved} recuperados; neto ${usage.tokens_net}${usage.full ? ' (registro lleno)' : ''}`,
    'Son estimaciones por bytes, sin contar la instrucción de cada sesión. No son dinero.',
  ].join('\n');
  return { data: { mode, caveman, usage }, human: `${human}\n`, whole: true, warnings: [], exitCode: 0 };
}

async function caveman(ctx: Context, value: string | undefined): Promise<Result> {
  if (value === 'off') {
    await disableCaveman(ctx.trustBaseDir);
    return { data: { caveman: 'off' }, human: 'caveman: desactivado\n', warnings: [], exitCode: 0 };
  }
  if (value !== 'on') throw new FokerError('FKR-INP-001', 'Uso: foker compact caveman on|off');
  if (ctx.nonInteractive || !ctx.confirm)
    throw new FokerError(
      'FKR-POL-010',
      'Activar un programa externo lo decide una persona: ejecuta «foker compact caveman on» en un terminal.',
    );
  const found = await findCaveman(ctx.cwd, ctx.env);
  if (!found)
    throw new FokerError('FKR-VAL-004', `No hay ${CAVEMAN_BINARY} en el PATH. Foker no lo instala y funciona sin él.`);
  ctx.display(
    `${found.path}\nsha256 ${found.sha256}\nFoker le pasará la salida de herramientas ya redactada. No comprueba quién hizo el programa ni le impide usar la red.\n`,
  );
  if (!(await ctx.confirm('¿Usar este programa? [s/N] '))) throw new FokerError('FKR-POL-010', 'Programa no activado');
  const entry = await enableCaveman(found, ctx.trustBaseDir);
  return {
    data: { caveman: 'on', ...entry },
    human: `caveman: activo (${entry.version}). Se usa si el modo no es off.\n`,
    warnings: [],
    exitCode: 0,
  };
}

/** `foker compact` (ADR-077): a filter for output that another program already printed. It runs no command. */
export const compactCommand: Command = {
  name: 'compact',
  description: 'Acorta la salida de otro programa que llega por stdin (status, mode, caveman); apagado por defecto',
  maxArgs: 2,
  flags: [flag('mode', 'string', 'Solo para esta vez: off, balanced, aggressive o adaptive')],
  async run(ctx) {
    const [action, value] = ctx.args;
    if (action === undefined) return filter(ctx);
    if (action === 'status' && value === undefined) return status(ctx);
    if (action === 'caveman') return caveman(ctx, value);
    if (action === 'mode' && value !== undefined) {
      const mode = modeOf(value);
      await (await preferences()).saveCompactMode(ctx.cwd, mode);
      return { data: { mode }, human: `modo: ${mode}\n`, warnings: [], exitCode: 0 };
    }
    throw new FokerError('FKR-INP-001', USAGE);
  },
};
