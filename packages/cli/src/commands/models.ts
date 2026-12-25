import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  applyAnthropicPreset,
  declaredAgentModel,
  loadModels,
  MODEL_PRESETS,
  modelsTemplate,
  PATHS,
  type PresetResult,
  readInside,
  roleModels,
} from '@foker/autofoker';
import { actionOrigin, FokerError, writeFileAtomic } from '@foker/engine';
import { ANTHROPIC_CATALOG_DATE, ANTHROPIC_MIN_CLAUDE_CODE, ANTHROPIC_MODELS, loadRoles } from '@foker/integrations';
import { type Command, type Context, flag, type Message, type Result } from '../types.js';
import { syncOrRestore } from './language.js';
import { writeSpec } from './spec.js';
import { preservedWarnings, runSync } from './sync.js';

/** What the person authorizes, with the prices that decide the cost. Shown before every confirmation. */
export function presetNotice(): string {
  const rows = ANTHROPIC_MODELS.map(
    (m) =>
      `  ${m.tier.padEnd(9)} ${m.id} (${m.cost.input_per_mtok}/${m.cost.output_per_mtok} USD por millón de tokens)`,
  );
  return `${rows.join('\n')}\nPrecios de la documentación oficial a ${ANTHROPIC_CATALOG_DATE}. Opus 5.6 y Sonnet 5.6 requieren Claude Code ≥ ${ANTHROPIC_MIN_CLAUDE_CODE}.\n`;
}

export const PRESET_QUESTION = '¿Autorizas estos modelos para los subagentes de Foker en Claude Code? [s/N] ';

/** Environment variables that make Claude Code ignore the model or effort of the generated agents. */
function environmentWarnings(env: NodeJS.ProcessEnv): Message[] {
  const out: Message[] = [];
  if (env['CLAUDE_CODE_SUBAGENT_MODEL_FORCE'] === '1')
    out.push({
      code: 'FKR-CFG-001',
      message: 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1: Claude Code ignora el modelo de cada agente.',
    });
  if (env['CLAUDE_CODE_EFFORT_LEVEL'])
    out.push({
      code: 'FKR-CFG-001',
      message: 'CLAUDE_CODE_EFFORT_LEVEL está definida: prevalece sobre el effort de cada agente.',
    });
  return out;
}

async function status(ctx: Context, root: string): Promise<Result> {
  const models = await loadModels(root);
  const roles = await loadRoles();
  const bound = roleModels(models, roles, 'claude-code');
  const rows = await Promise.all(
    roles.map(async (r) => {
      const routed = bound[r.name] ?? null;
      const declared = await declaredAgentModel(root, r.name);
      return { agent: r.name, tier: r.tier ?? null, routed, declared, in_sync: routed === declared };
    }),
  );
  const drift = rows.filter((r) => !r.in_sync);
  const warnings = environmentWarnings(ctx.env);
  if (drift.length)
    warnings.push({
      code: 'FKR-SYN-001',
      message: `Agentes con un modelo distinto del catálogo: ${drift.map((r) => r.agent).join(', ')}`,
      hint: 'foker sync',
    });
  const catalog = models?.models ?? [];
  const human = `${
    catalog.length
      ? `Catálogo: ${catalog.map((m) => `${m.id} (${m.tier}${m.authorized ? '' : ', no autorizado'})`).join(', ')}`
      : 'Catálogo vacío: cada subagente hereda el modelo de la sesión. Actívalo con «foker models use anthropic».'
  }\n${rows.map((r) => `${r.agent.padEnd(24)} ${(r.tier ?? '—').padEnd(9)} ${r.declared ?? '(hereda)'}${r.in_sync ? '' : ` ≠ ${r.routed ?? '(hereda)'}`}`).join('\n')}\n`;
  return { data: { catalog, agents: rows }, warnings, human, exitCode: 0 };
}

async function use(ctx: Context, root: string, preset: string | undefined): Promise<Result> {
  if (!(MODEL_PRESETS as readonly string[]).includes(preset ?? ''))
    throw new FokerError('FKR-INP-001', `foker models use <${MODEL_PRESETS.join('|')}>`);
  const previous = await readInside(root, PATHS.models);
  const result: PresetResult = applyAnthropicPreset(previous ?? modelsTemplate(), {
    authorized: true,
    force: Boolean(ctx.flags['force']),
  });
  const plan = await runSync(root, { check: true, catalog: result.config });
  const synced = plan.plan.writes.map((w) => w.path);
  const data = {
    preset,
    changed: result.changed,
    replaced: result.replaced,
    dropped: result.dropped,
    synced,
  };
  const conflicts = (list: { path: string; reason: string }[]): Result => ({
    data: { ...data, applied: false, conflicts: list },
    warnings: [],
    errors: list.map((c) => ({ code: 'FKR-SYN-001', message: `${c.path}: ${c.reason}`, hint: 'foker sync --force' })),
    exitCode: 1,
  });
  // A hand-edited agent is the person's: nothing is written until they decide.
  if (plan.plan.conflicts.length) return conflicts(plan.plan.conflicts);
  if (!result.changed && !synced.length)
    return { data: { ...data, applied: false }, warnings: [], human: 'models: sin cambios\n', exitCode: 0 };
  const summary = `${presetNotice()}${result.replaced.length ? `Sustituye: ${result.replaced.join(', ')}\n` : ''}${result.dropped.length ? `Cambia de tu catálogo: ${result.dropped.join('; ')}\n` : ''}`;
  if (ctx.flags['dry-run'])
    return {
      data: { ...data, applied: false },
      warnings: [],
      human: `${summary}Se escribirían:\n${[...(result.changed ? [PATHS.models] : []), ...synced].map((p) => `~ ${p}`).join('\n')}\n`,
      exitCode: 0,
    };
  // Choosing models is choosing a cost: only a person at a terminal authorizes it (defense in depth, ADR-048 L0).
  const origin = actionOrigin(ctx.env, true);
  if (origin.kind !== 'terminal' || ctx.nonInteractive || !ctx.confirm)
    return {
      data: { ...data, applied: false, needs: 'person' },
      warnings: [],
      human: `${summary}Autorizar modelos es decisión de una persona: ejecuta «foker models use ${preset}» en tu propio terminal.\n`,
      exitCode: 6,
    };
  ctx.display(summary);
  if (!(await ctx.confirm(PRESET_QUESTION)))
    return { data: { ...data, applied: false }, warnings: [], human: 'Sin cambios: no autorizado.\n', exitCode: 6 };
  if (result.changed)
    await writeSpec(root, [{ path: PATHS.models, content: result.content, conflict: previous !== undefined }]);
  const { result: sync, conflicted } = await syncOrRestore(
    () => runSync(root, {}),
    async () => {
      if (!result.changed) return;
      if (previous !== undefined) await writeFileAtomic(root, PATHS.models, previous);
      else await rm(join(root, PATHS.models), { force: true });
    },
  );
  if (conflicted) return conflicts(sync.plan.conflicts);
  return {
    data: { ...data, applied: true },
    warnings: [...environmentWarnings(ctx.env), ...preservedWarnings(sync.preserved)],
    human: `Modelos autorizados en ${PATHS.models}.\n${sync.plan.writes.map((w) => `~ ${w.path}`).join('\n')}\n`,
    exitCode: 0,
  };
}

export const modelsCommand: Command = {
  name: 'models',
  description:
    'Muestra el modelo de cada agente o activa un catálogo: foker models [status] | foker models use anthropic (requiere una persona)',
  maxArgs: 2,
  flags: [flag('force', 'boolean', 'use: sustituye los modelos de Anthropic ya declarados (copia en .foker/backups/)')],
  async run(ctx) {
    const [action = 'status', preset] = ctx.args;
    if (action === 'status') return status(ctx, ctx.cwd);
    if (action === 'use') return use(ctx, ctx.cwd, preset);
    throw new FokerError('FKR-INP-001', 'foker models [status] | foker models use anthropic');
  },
};
