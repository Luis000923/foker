/**
 * `foker autonomy` (issues #24/#26): read-only view of what Foker does on its own, what a person must decide and
 * what happens if they wait. It never approves, unblocks, trusts or resumes anything.
 */
import { resolve } from 'node:path';
import {
  type AutonomyOptions,
  autonomyStatus,
  explainAutonomy,
  msg,
  renderAutonomyExplain,
  renderAutonomyPending,
  renderAutonomyStatus,
} from '@foker/autofoker';
import { FokerError } from '@foker/core';
import type { Command, Context } from '../types.js';
import { applyUiLanguage } from './ui-language.js';

const options = (ctx: Context): AutonomyOptions => ({
  ...(ctx.trustBaseDir
    ? { trustBaseDir: ctx.trustBaseDir, grantsBaseDir: ctx.trustBaseDir, authzBaseDir: ctx.trustBaseDir }
    : {}),
  ...(ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {}),
});

const group = (
  name: string,
  description: string,
  maxArgs: number,
  run: (ctx: Context, root: string) => ReturnType<Command['run']>,
): Command => ({
  name: `autonomy ${name}`,
  description,
  flags: [],
  maxArgs,
  async run(ctx) {
    const root = resolve(ctx.cwd);
    await applyUiLanguage(root);
    return run(ctx, root);
  },
});

export const autonomyCommands: Command[] = [
  group(
    'status',
    'Qué hace Foker sola, qué espera una decisión tuya y cuánto trabajo independiente sigue (solo lectura)',
    0,
    async (ctx, root) => {
      const status = await autonomyStatus(root, options(ctx));
      return { data: status, warnings: [], exitCode: 0, human: renderAutonomyStatus(status) };
    },
  ),
  group(
    'pending',
    'Decisiones humanas pendientes, agrupadas y sin duplicados: un comando exacto por decisión (solo lectura)',
    0,
    async (ctx, root) => {
      const status = await autonomyStatus(root, options(ctx));
      return {
        data: { schema: status.schema, pending: status.pending, bundle: status.bundle, if_wait: status.if_wait },
        warnings: [],
        exitCode: 0,
        human: renderAutonomyPending(status),
      };
    },
  ),
  group(
    'explain',
    'Explica por qué una tarea o elemento está detenido, quién puede resolverlo y qué pasa si esperas (solo lectura)',
    1,
    async (ctx, root) => {
      const ref = ctx.args[0];
      if (!ref) throw new FokerError('FKR-INP-001', 'Falta el id de la tarea o del elemento');
      const explain = await explainAutonomy(root, ref, options(ctx));
      if (!explain) throw new FokerError('FKR-INP-001', msg('tasks.unknownItem', { id: ref }));
      return { data: explain, warnings: [], exitCode: 0, human: renderAutonomyExplain(explain) };
    },
  ),
];
