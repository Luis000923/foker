import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import {
  type Billing,
  BUDGET_MODES,
  BUDGET_PHASES,
  type BudgetMode,
  type BudgetPhase,
  type BudgetState,
  catalogPrices,
  countedOf,
  countedTokens,
  DEFAULT_ALLOCATION,
  detectWaste,
  ESTIMATE_KINDS,
  type EstimateFeatures,
  estimateTask,
  estimationError,
  featuresFromItem,
  formatMoney,
  historyFromReservations,
  type IncreaseRequest,
  msg,
  openBudget,
  parseMoney,
  parseScope,
  type RawFormat,
  type RecordInput,
  type Reservation,
  type ReserveInput,
  readActivity,
  type ScopeTotals,
  type TokenLimit,
  type UsageEvent,
} from '@foker/autofoker';
import { FokerError } from '@foker/core';
import { type Command, type Context, flag, type Result } from '../types.js';
import { applyUiLanguage } from './ui-language.js';

type Sub = {
  name: string;
  description: string;
  flags: ReturnType<typeof flag>[];
  maxArgs: number;
  run(ctx: Context, root: string): Promise<Result>;
};

const text = (ctx: Context, name: string): string => {
  const value = ctx.flags[name];
  // Flag names are parsed globally: `--scope` is repeatable for tasks, so take the last value.
  if (Array.isArray(value)) return value[value.length - 1] ?? '';
  return typeof value === 'string' ? value : '';
};
const actor = () => `cli:${userInfo().username}`;
const ok = (data: unknown, human: string, exitCode = 0): Result => ({ data, warnings: [], exitCode, human });
const bad = (message: string): never => {
  throw new FokerError('FKR-INP-001', message);
};
/** A non-negative integer flag, or undefined when absent. */
function count(ctx: Context, name: string): number | undefined {
  const raw = text(ctx, name);
  if (!raw) return undefined;
  if (!/^\d{1,15}$/.test(raw)) return bad(`--${name}: non-negative integer expected`);
  return Number(raw);
}
function positive(ctx: Context, name: string): number | undefined {
  const value = count(ctx, name);
  if (value !== undefined && value < 1) return bad(`--${name}: positive integer expected`);
  return value;
}
function phaseOf(ctx: Context): BudgetPhase | undefined {
  const raw = text(ctx, 'phase');
  if (!raw) return undefined;
  if (!(BUDGET_PHASES as readonly string[]).includes(raw)) return bad(`--phase: one of ${BUDGET_PHASES.join(', ')}`);
  return raw as BudgetPhase;
}
/** Drops undefined properties (exactOptionalPropertyTypes); the target type comes from the caller. */
function defined<R = Record<string, unknown>>(value: object): R {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as R;
}
const fmtLimit = (limit: TokenLimit | null | undefined): string =>
  !limit
    ? msg('budget.noLimit')
    : [
        limit.tokens !== undefined ? `${limit.tokens} tokens` : '',
        limit.cost ? `${limit.cost} ${limit.currency ?? 'USD'}` : '',
      ]
        .filter(Boolean)
        .join(' + ') || msg('budget.noLimit');

/** True when `to` is looser than `from` (mirrors the ledger rule: the ledger re-checks it). */
function raises(from: TokenLimit | null, to: TokenLimit | null): boolean {
  if (!from) return false;
  if (!to) return true;
  if (from.tokens !== undefined && (to.tokens === undefined || to.tokens > from.tokens)) return true;
  if (from.cost !== undefined) {
    if (to.cost === undefined || (to.currency ?? 'USD') !== (from.currency ?? 'USD')) return true;
    if (parseMoney(to.cost) > parseMoney(from.cost)) return true;
  }
  return false;
}

/** Human gate: lowering never asks; anything that loosens needs an interactive confirmation. */
async function gate(ctx: Context, needed: boolean, question: string): Promise<{ human: boolean; declined: boolean }> {
  if (!needed) return { human: false, declined: false };
  if (ctx.nonInteractive || !ctx.confirm) throw new FokerError('FKR-BUD-003', msg('budget.denied'));
  const yes = await ctx.confirm(question);
  return { human: yes, declined: !yes };
}

// ---- status -------------------------------------------------------------------------------------

async function statusData(root: string, scope?: string) {
  const { ledger } = await openBudget(root);
  const { state, log, totals } = await ledger.snapshot();
  const scopes = ['project', ...Object.keys(state.limits).filter((s) => s !== 'project')];
  if (scope && !scopes.includes(scope)) scopes.push(parseScope(scope));
  const views = scopes.map((s) => {
    const v = ledger.view(state, totals, s);
    return {
      scope: v.scope,
      limit: v.limit,
      source: v.limit_source,
      used_tokens: v.used_tokens,
      held_tokens: v.held_tokens,
      remaining_tokens: v.remaining_tokens,
      overrun_tokens: v.overrun_tokens,
    };
  });
  const reservations = Object.values(state.reservations);
  return {
    mode: state.mode,
    cache_reads: state.settings.cache_reads,
    defaults: state.defaults,
    views,
    open_reservations: reservations.filter((r) => r.status === 'active').map(brief),
    pending_reconciliation: reservations.filter((r) => r.status === 'pending_reconciliation').map(brief),
    open_requests: Object.values(state.requests)
      .filter((r) => r.status === 'open')
      .map((r) => ({ id: r.id, scope: r.scope, increase: r.increase, created_at: r.created_at })),
    log: {
      events: log.events.length,
      bad_lines: log.bad_lines,
      torn_tail: log.torn_tail,
      legacy_events: log.legacy_events,
    },
    enforcement: {
      level: 'ADVISORY',
      note: 'Foker enforces only operations it manages; host-initiated model calls are observed only if reported.',
    },
  };
}
const brief = (r: Reservation) => ({
  operation_id: r.operation_id,
  agent: r.agent,
  phase: r.phase,
  tokens: r.tokens,
  consumed_tokens: r.consumed_tokens,
  expires_at: r.expires_at,
});

const status: Sub = {
  name: 'status',
  description:
    'Estado del presupuesto: modo, límites, uso, reservas, solicitudes e integridad del registro (solo lectura)',
  flags: [flag('scope', 'string', 'Ámbito adicional (project, session:ID, task:ID, agent:ID...)')],
  maxArgs: 0,
  async run(ctx, root) {
    const data = await statusData(root, text(ctx, 'scope') || undefined);
    const lines = [
      msg('budget.mode', { mode: data.mode }),
      ...data.views.map((v) =>
        msg('budget.scope', {
          scope: v.scope,
          used: v.used_tokens,
          held: v.held_tokens,
          limit: v.limit ? `${fmtLimit(v.limit)}${v.source ? ` [${v.source}]` : ''}` : msg('budget.noLimit'),
          remaining: v.remaining_tokens ?? '-',
          over: v.overrun_tokens ? msg('budget.over', { n: v.overrun_tokens }) : '',
        }),
      ),
      msg('budget.counts', {
        open: data.open_reservations.length,
        pending: data.pending_reconciliation.length,
        requests: data.open_requests.length,
      }),
      msg('budget.integrity', { bad: data.log.bad_lines, torn: String(data.log.torn_tail) }),
      msg('budget.enforcement'),
    ];
    return ok(data, `${lines.join('\n')}\n`);
  },
};

// ---- set ----------------------------------------------------------------------------------------

type Target = { scope: string | null; kind: 'session' | 'task' | 'agent' | null; limit: TokenLimit | null };

const set: Sub = {
  name: 'set',
  description:
    'Fija límites y modo: foker budget set --project 500000 --session 100000 --task 30000 (ampliar o relajar exige confirmación humana)',
  flags: [
    flag('project', 'string', 'Límite de tokens del proyecto (none lo retira)'),
    flag('session', 'string', 'Límite de tokens de sesión (con --id; sin --id fija el valor por defecto)'),
    flag('task', 'string', 'Límite de tokens de tarea (con --id; sin --id fija el valor por defecto)'),
    flag('agent', 'string', 'Límite de tokens de agente (con --id; sin --id fija el valor por defecto)'),
    flag('id', 'string', 'Identificador de la sesión, tarea o agente'),
    flag('default-session', 'string', 'Límite por defecto de las sesiones'),
    flag('default-task', 'string', 'Límite por defecto de las tareas'),
    flag('default-agent', 'string', 'Límite por defecto de los agentes'),
    flag('cost-amount', 'string', 'Límite de coste decimal (junto a --currency)'),
    flag('currency', 'string', 'Moneda ISO 4217 del límite de coste (USD por defecto)'),
    flag('mode', 'string', 'Modo: off, observe, advisory, adaptive o strict'),
    flag('allocation', 'string', 'Reparto por fase: default, off o fase=ratio,... (suma 1)'),
    flag('cache-reads', 'string', 'count o exclude (exclude relaja los límites)'),
    flag('retention-days', 'string', 'Días de eventos vivos antes de compactar (none los conserva)'),
    flag('clear', 'boolean', 'Retira los límites indicados'),
  ],
  maxArgs: 0,
  async run(ctx, root) {
    const { ledger } = await openBudget(root);
    const { state } = await ledger.snapshot();
    const clear = ctx.flags['clear'] === true;
    const costText = text(ctx, 'cost-amount');
    const currency = text(ctx, 'currency') || 'USD';
    const costPart = (): Partial<TokenLimit> =>
      costText ? { cost: formatMoney(parseMoney(costText, 'cost')), currency } : {};
    const targets: Target[] = [];
    const limitOf = (name: string): TokenLimit | null | undefined => {
      const raw = text(ctx, name);
      if (!raw) return undefined;
      if (clear || raw === 'none') return null;
      const tokens = positive(ctx, name);
      return { ...(tokens !== undefined ? { tokens } : {}), ...costPart() };
    };
    const project = limitOf('project');
    if (project !== undefined) targets.push({ scope: 'project', kind: null, limit: project });
    for (const kind of ['session', 'task', 'agent'] as const) {
      const limit = limitOf(kind);
      if (limit !== undefined) {
        const id = text(ctx, 'id');
        targets.push(id ? { scope: parseScope(`${kind}:${id}`), kind: null, limit } : { scope: null, kind, limit });
      }
      const fallback = limitOf(`default-${kind}`);
      if (fallback !== undefined) targets.push({ scope: null, kind, limit: fallback });
    }
    if (costText && project === undefined && !targets.length)
      targets.push({ scope: 'project', kind: null, limit: { ...costPart() } });

    const patchSettings: Record<string, unknown> = {};
    const modeText = text(ctx, 'mode');
    if (modeText && !(BUDGET_MODES as readonly string[]).includes(modeText))
      bad(`--mode: one of ${BUDGET_MODES.join(', ')}`);
    const cacheText = text(ctx, 'cache-reads');
    if (cacheText) {
      if (cacheText !== 'count' && cacheText !== 'exclude') bad('--cache-reads: count or exclude');
      patchSettings['cache_reads'] = cacheText;
    }
    const retention = text(ctx, 'retention-days');
    if (retention) patchSettings['retention_days'] = retention === 'none' ? null : positive(ctx, 'retention-days');
    const allocation = text(ctx, 'allocation');
    if (allocation) {
      if (allocation === 'off') patchSettings['allocation'] = null;
      else if (allocation === 'default') patchSettings['allocation'] = { ...DEFAULT_ALLOCATION };
      else {
        const ratios: Record<string, string> = {};
        for (const pair of allocation.split(',')) {
          const [k, v] = pair.split('=');
          if (!k || !v) bad('--allocation: default, off or phase=ratio,...');
          ratios[k as string] = v as string;
        }
        patchSettings['allocation'] = ratios;
      }
    }
    if (!targets.length && !modeText && !Object.keys(patchSettings).length)
      throw new FokerError('FKR-INP-001', msg('budget.setNothing'));

    // Which changes loosen the budget? Only those need a person.
    const loosening: string[] = [];
    for (const t of targets) {
      // Same rule as the ledger: an explicit limit is compared with what binds today, defaults included.
      const from = t.scope
        ? (state.limits[t.scope] ?? ledger.limitFor(state, t.scope).limit)
        : t.kind
          ? (state.defaults[t.kind] ?? null)
          : null;
      if (raises(from, t.limit)) loosening.push(t.scope ?? `default:${t.kind}`);
    }
    if (modeText && BUDGET_MODES.indexOf(modeText as BudgetMode) < BUDGET_MODES.indexOf(state.mode))
      loosening.push(`mode ${state.mode}→${modeText}`);
    if (cacheText === 'exclude' && state.settings.cache_reads === 'count') loosening.push('cache-reads');
    const prevAlloc = state.settings.allocation;
    if (prevAlloc && 'allocation' in patchSettings) {
      const next = patchSettings['allocation'] as Record<string, string> | null;
      const shrinks =
        !next ||
        state.settings.protected_phases.some((p) => parseMoney(next[p] ?? '0') < parseMoney(prevAlloc[p] ?? '0'));
      if (shrinks) loosening.push('protected phases');
    }
    const decision = await gate(
      ctx,
      loosening.length > 0,
      msg('budget.confirmRaise', { changes: loosening.join(', ') }),
    );
    if (decision.declined) return ok({ changed: false, loosening }, `${msg('budget.declined')}\n`, 6);

    const options = { human: decision.human, actor: actor() };
    const changes: string[] = [];
    for (const t of targets) {
      if (t.scope) await ledger.setLimit(t.scope, t.limit ? { ...t.limit } : null, options);
      else if (t.kind) await ledger.setDefault(t.kind, t.limit ? { ...t.limit } : null, options);
      changes.push(`${t.scope ?? `default:${t.kind}`} = ${fmtLimit(t.limit)}`);
    }
    if (modeText || Object.keys(patchSettings).length) {
      await ledger.configure(
        defined<{ mode?: BudgetMode; settings?: Partial<BudgetState['settings']> }>({
          mode: modeText ? (modeText as BudgetMode) : undefined,
          settings: Object.keys(patchSettings).length ? (patchSettings as Partial<BudgetState['settings']>) : undefined,
        }),
        options,
      );
      if (modeText) changes.push(`mode = ${modeText}`);
      for (const [k, v] of Object.entries(patchSettings))
        changes.push(`${k} = ${typeof v === 'object' && v ? 'custom' : String(v)}`);
    }
    return ok(
      { changed: true, changes, human_confirmed: decision.human },
      `${msg('budget.setDone', { changes: changes.join('; ') })}\n`,
    );
  },
};

// ---- report -------------------------------------------------------------------------------------

type CostSplit = {
  provider_reported: string;
  estimated: string;
  other: string;
  compacted_unsplit: string;
  total: string;
};

/** Single entry point for the report data: swap for a richer builder without touching the command. */
export async function reportData(root: string) {
  const { ledger } = await openBudget(root);
  const { state, log, totals } = await ledger.snapshot();
  const project: ScopeTotals = totals.get('project') ?? {
    events: 0,
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    reasoning: 0,
    unknown_events: 0,
    cost: {},
    cost_unknown_events: 0,
    estimated_cost_events: 0,
  };
  const split: Record<string, { reported: bigint; estimated: bigint; other: bigint }> = {};
  for (const e of log.events) {
    if (e.cost.amount === null || !e.cost.currency) continue;
    const bucket = split[e.cost.currency] ?? { reported: 0n, estimated: 0n, other: 0n };
    split[e.cost.currency] = bucket;
    const amount = parseMoney(e.cost.amount);
    if (e.cost.source === 'PROVIDER_REPORTED') bucket.reported += amount;
    else if (e.cost.source === 'ESTIMATED') bucket.estimated += amount;
    else bucket.other += amount;
  }
  const cost: Record<string, CostSplit> = {};
  for (const currency of new Set([...Object.keys(project.cost), ...Object.keys(split)])) {
    const s = split[currency] ?? { reported: 0n, estimated: 0n, other: 0n };
    const total = parseMoney(project.cost[currency] ?? '0');
    const rest = total - s.reported - s.estimated - s.other;
    cost[currency] = {
      provider_reported: formatMoney(s.reported),
      estimated: formatMoney(s.estimated),
      other: formatMoney(s.other),
      compacted_unsplit: formatMoney(rest > 0n ? rest : 0n),
      total: formatMoney(total),
    };
  }
  const dimension = (prefix: string) =>
    [...totals.entries()]
      .filter(([k]) => k.startsWith(`${prefix}:`) && !k.includes('/phase:'))
      .map(([k, t]) => ({
        key: k.slice(prefix.length + 1),
        tokens: countedOf(t, state.settings.cache_reads),
        events: t.events,
        unknown_events: t.unknown_events,
        cost: t.cost,
      }))
      .sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));
  const by = {
    agent: dimension('agent'),
    provider: dimension('provider'),
    model: dimension('model'),
    task: dimension('task'),
  };

  const activity = await readActivity(root);
  const waste = detectWaste(activity);
  const real = waste.findings.filter((f) => !f.justified);
  const wasteSummary = {
    activity_events: activity.length,
    confirmed: real.filter((f) => f.evidence === 'confirmed').length,
    suspected: real.filter((f) => f.evidence === 'suspected').length,
    justified: waste.findings.filter((f) => f.justified).length,
    tokens_confirmed: waste.tokens_wasted_confirmed,
    tokens_suspected: waste.tokens_wasted_suspected,
    top: [...real]
      .sort((a, b) => (b.tokens_wasted ?? 0) - (a.tokens_wasted ?? 0))
      .slice(0, 5)
      .map((f) => ({
        rule: f.rule,
        evidence: f.evidence,
        count: f.count,
        tokens_wasted: f.tokens_wasted,
        detail: f.detail,
      })),
  };

  const reservations = Object.values(state.reservations);
  const countBy = (status: Reservation['status']) => reservations.filter((r) => r.status === status).length;
  const measured = reservations.filter(
    (r) => r.status === 'reconciled' && r.estimate && !r.consumed_unknown && r.consumed_tokens > 0,
  );
  const errors = measured.map((r) => estimationError((r.estimate as { expected: number }).expected, r.consumed_tokens));
  const rel = errors.filter((e) => e.relative !== null).map((e) => e.relative as number);
  const estimation = {
    samples: errors.length,
    mean_absolute_tokens: errors.length ? Math.round(errors.reduce((s, e) => s + e.absolute, 0) / errors.length) : null,
    mean_relative: rel.length ? rel.reduce((s, v) => s + v, 0) / rel.length : null,
  };

  const view = ledger.view(state, totals, 'project');
  const tasks = by.task.length;
  const mean = tasks ? Math.round(view.used_tokens / tasks) : 0;
  const projection = {
    kind: 'projection',
    mean_tokens_per_task: mean || null,
    tasks_observed: tasks,
    remaining_tokens: view.remaining_tokens,
    tasks_that_fit:
      mean > 0 && view.remaining_tokens !== null ? Math.max(0, Math.floor(view.remaining_tokens / mean)) : null,
  };
  return {
    mode: state.mode,
    totals: {
      events: project.events,
      input: project.input,
      output: project.output,
      cache_read: project.cache_read,
      cache_write: project.cache_write,
      reasoning: project.reasoning,
      unknown_events: project.unknown_events,
      counted_tokens: view.used_tokens,
      cost_unknown_events: project.cost_unknown_events,
      estimated_cost_events: project.estimated_cost_events,
      cost,
    },
    by,
    waste: wasteSummary,
    reservations: {
      reconciled: countBy('reconciled'),
      pending_reconciliation: countBy('pending_reconciliation'),
      active: countBy('active'),
      released: countBy('released'),
      overrun: reservations.filter((r) => r.overrun_tokens > 0).length,
    },
    estimation,
    projection,
    log: { bad_lines: log.bad_lines, torn_tail: log.torn_tail },
  };
}

const report: Sub = {
  name: 'report',
  description:
    'Informe de consumo: tokens, coste (informado, estimado o desconocido), desperdicio, reservas, error de estimación y proyección',
  flags: [
    flag('by-agent', 'boolean', 'Desglosa por agente'),
    flag('by-provider', 'boolean', 'Desglosa por proveedor'),
    flag('by-model', 'boolean', 'Desglosa por modelo'),
    flag('by-task', 'boolean', 'Desglosa por tarea'),
  ],
  maxArgs: 0,
  async run(ctx, root) {
    const data = await reportData(root);
    const t = data.totals;
    const lines = [
      msg('budget.reportTokens', {
        input: t.input,
        output: t.output,
        cacheRead: t.cache_read,
        cacheWrite: t.cache_write,
        reasoning: t.reasoning,
        events: t.events,
        unknown: t.unknown_events,
      }),
      ...Object.entries(t.cost).map(([currency, c]) =>
        msg('budget.reportCost', { currency, reported: c.provider_reported, estimated: c.estimated, total: c.total }),
      ),
      msg('budget.reportCostUnknown', { n: t.cost_unknown_events }),
    ];
    for (const dim of ['agent', 'provider', 'model', 'task'] as const) {
      if (ctx.flags[`by-${dim}`] !== true) continue;
      lines.push(msg('budget.reportBy', { dimension: dim }));
      for (const row of data.by[dim])
        lines.push(msg('budget.reportRow', { key: row.key, tokens: row.tokens, events: row.events }));
    }
    const w = data.waste;
    lines.push(
      msg('budget.reportWaste', {
        confirmed: w.confirmed,
        confirmedTokens: w.tokens_confirmed,
        suspected: w.suspected,
        suspectedTokens: w.tokens_suspected,
      }),
      msg('budget.reportReservations', {
        reconciled: data.reservations.reconciled,
        pending: data.reservations.pending_reconciliation,
        active: data.reservations.active,
        released: data.reservations.released,
        overrun: data.reservations.overrun,
      }),
      data.estimation.samples
        ? msg('budget.reportEstimation', {
            samples: data.estimation.samples,
            abs: data.estimation.mean_absolute_tokens ?? '-',
            rel: data.estimation.mean_relative === null ? '-' : `${(data.estimation.mean_relative * 100).toFixed(1)}%`,
          })
        : msg('budget.reportNoEstimation'),
      data.projection.tasks_that_fit !== null
        ? msg('budget.reportProjection', {
            mean: data.projection.mean_tokens_per_task ?? 0,
            tasks: data.projection.tasks_that_fit,
          })
        : msg('budget.reportNoProjection'),
    );
    return ok(data, `${lines.join('\n')}\n`);
  },
};

// ---- estimate -----------------------------------------------------------------------------------

const LEVELS = ['low', 'medium', 'high'] as const;
const estimate: Sub = {
  name: 'estimate',
  description:
    'Estima los tokens de una tarea (optimista, esperada, conservadora): foker budget estimate "tarea" --kind fix --files 3',
  flags: [
    flag('kind', 'string', `Tipo: ${ESTIMATE_KINDS.join(', ')}`),
    flag('files', 'string', 'Archivos que se tocan'),
    flag('symbols', 'string', 'Símbolos que se inspeccionan'),
    flag('deps', 'string', 'Dependencias que se trazan'),
    flag('complexity', 'string', 'low, medium o high'),
    flag('risk', 'string', 'low, medium o high'),
    flag('tests', 'string', 'Pruebas que se ejecutan o escriben'),
    flag('agents', 'string', 'Agentes que intervienen'),
    flag('context-tokens', 'string', 'Tamaño conocido del contexto en tokens'),
  ],
  maxArgs: 1,
  async run(ctx, root) {
    const title = ctx.args[0] ?? '';
    if (!title) return bad('foker budget estimate "<task>"');
    const kind = text(ctx, 'kind');
    if (kind && !(ESTIMATE_KINDS as readonly string[]).includes(kind))
      bad(`--kind: one of ${ESTIMATE_KINDS.join(', ')}`);
    for (const name of ['complexity', 'risk'])
      if (text(ctx, name) && !(LEVELS as readonly string[]).includes(text(ctx, name)))
        bad(`--${name}: low, medium or high`);
    const files = count(ctx, 'files');
    const deps = count(ctx, 'deps');
    const base = featuresFromItem({
      title,
      ...(kind ? { kind } : {}),
      scope: Array.from({ length: files ?? 0 }, (_, i) => `f${i}`),
      deps: Array.from({ length: deps ?? 0 }, (_, i) => `d${i}`),
    });
    const features: EstimateFeatures = {
      ...base,
      ...defined<Partial<EstimateFeatures>>({
        symbols: count(ctx, 'symbols'),
        complexity: (text(ctx, 'complexity') || undefined) as EstimateFeatures['complexity'] | undefined,
        risk: (text(ctx, 'risk') || undefined) as EstimateFeatures['risk'] | undefined,
        tests: count(ctx, 'tests'),
        agents: count(ctx, 'agents'),
        context_tokens: count(ctx, 'context-tokens'),
      }),
    };
    const { ledger } = await openBudget(root);
    const { state } = await ledger.snapshot();
    const history = historyFromReservations(Object.values(state.reservations));
    const result = estimateTask(features, history);
    const data = { kind: 'estimate', features, ...result };
    return ok(
      data,
      `${msg('budget.estimateHead', { kind: features.kind, optimistic: result.optimistic, expected: result.expected, conservative: result.conservative })}\n${msg('budget.estimateBasis', { basis: result.basis, samples: result.samples, note: result.note })}\n`,
    );
  },
};

// ---- history ------------------------------------------------------------------------------------

const eventMeta = (e: UsageEvent) => ({
  event_id: e.event_id,
  at: e.at,
  agent: e.agent,
  provider: e.provider,
  model: e.model,
  session_id: e.session_id,
  task_id: e.task_id,
  phase: e.phase,
  tokens: e.tokens,
  cost: e.cost,
  source: e.source,
});

const history: Sub = {
  name: 'history',
  description: 'Cambios de límite recientes y eventos de uso recientes (solo metadatos)',
  flags: [flag('limit', 'string', 'Entradas por lista (20 por defecto)')],
  maxArgs: 0,
  async run(ctx, root) {
    const n = positive(ctx, 'limit') ?? 20;
    const { ledger } = await openBudget(root);
    const { state, log } = await ledger.snapshot();
    const limits = state.history.slice(-n);
    const events = log.events.slice(-n).map(eventMeta);
    const lines = [
      msg('budget.historyLimits'),
      ...(limits.length
        ? limits.map(
            (c) =>
              `  ${c.at} ${c.scope}: ${fmtLimit(c.from)} -> ${fmtLimit(c.to)} (${c.actor}${c.human ? ', human' : ''})`,
          )
        : [msg('budget.historyNone')]),
      msg('budget.historyEvents'),
      ...(events.length
        ? events.map(
            (e) => `  ${e.at} ${e.agent} ${e.model ?? '-'} in=${e.tokens.input ?? '?'} out=${e.tokens.output ?? '?'}`,
          )
        : [msg('budget.historyNone')]),
    ];
    return ok({ limit_changes: limits, events }, `${lines.join('\n')}\n`);
  },
};

// ---- explain ------------------------------------------------------------------------------------

const explain: Sub = {
  name: 'explain',
  description: 'Explica la cadena de límites de un ámbito (proyecto, sesión, tarea, agente, fase) y cuál limita',
  flags: [
    flag('scope', 'string', 'Ámbito (project por defecto)'),
    flag('session', 'string', 'Añade session:ID a la cadena'),
    flag('task', 'string', 'Añade task:ID a la cadena'),
    flag('agent', 'string', 'Añade agent:ID a la cadena'),
    flag('phase', 'string', 'Añade la fase a la cadena'),
  ],
  maxArgs: 0,
  async run(ctx, root) {
    const target = parseScope(text(ctx, 'scope') || 'project');
    const chain = ['project'];
    for (const kind of ['session', 'task', 'agent'] as const)
      if (text(ctx, kind)) chain.push(parseScope(`${kind}:${text(ctx, kind)}`));
    if (target !== 'project') chain.push(target);
    const phase = phaseOf(ctx);
    if (phase) {
      const task = chain.find((s) => s.startsWith('task:'));
      chain.push(task ? `${task}/phase:${phase}` : `phase:${phase}`);
    }
    const scopes = [...new Set(chain)];
    const { ledger } = await openBudget(root);
    const { state, totals } = await ledger.snapshot();
    const views = scopes.map((s) => ledger.view(state, totals, s));
    const limited = views.filter((v) => v.remaining_tokens !== null);
    const binding = limited.length
      ? limited.reduce((a, b) => ((b.remaining_tokens as number) < (a.remaining_tokens as number) ? b : a)).scope
      : null;
    const rows = views.map((v) => ({
      scope: v.scope,
      limit: v.limit,
      source: v.limit_source,
      used_tokens: v.used_tokens,
      held_tokens: v.held_tokens,
      remaining_tokens: v.remaining_tokens,
      binds: v.scope === binding,
    }));
    const lines = [
      msg('budget.explainHead', { scope: target }),
      ...rows.map((r) =>
        msg('budget.explainRow', {
          scope: r.scope,
          limit: fmtLimit(r.limit),
          source: r.source ?? '-',
          binding: r.binds ? msg('budget.explainBinds') : '',
        }),
      ),
    ];
    return ok({ scope: target, chain: rows, binding }, `${lines.join('\n')}\n`);
  },
};

// ---- export / import ----------------------------------------------------------------------------

const exportCommand: Sub = {
  name: 'export',
  description: 'Exporta estado y eventos (JSON, solo metadatos). Sin --out escribe en stdout',
  flags: [flag('out', 'string', 'Archivo de salida (0600)'), flag('force', 'boolean', 'Sobrescribe --out si existe')],
  maxArgs: 0,
  async run(ctx, root) {
    const { ledger } = await openBudget(root);
    const bundle = await ledger.exportBundle();
    const out = text(ctx, 'out');
    if (!out) return ok(bundle, `${JSON.stringify(bundle, null, 2)}\n`);
    const path = resolve(ctx.cwd, out);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(
        path,
        constants.O_WRONLY |
          constants.O_CREAT |
          (ctx.flags['force'] ? constants.O_TRUNC : constants.O_EXCL) |
          (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new FokerError('FKR-INP-001', msg('budget.exportExists', { file: out }));
      throw error;
    }
    try {
      await handle.writeFile(`${JSON.stringify(bundle, null, 2)}\n`);
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }
    return ok({ file: path, events: bundle.events.length }, `${msg('budget.exportDone', { file: out })}\n`);
  },
};

const importCommand: Sub = {
  name: 'import',
  description: 'Importa un paquete exportado: solo añade consumo y reduce límites, nunca amplía',
  flags: [],
  maxArgs: 1,
  async run(ctx, root) {
    const file = ctx.args[0];
    if (!file) return bad('foker budget import FILE');
    const raw = await readFile(resolve(ctx.cwd, file), 'utf8');
    let bundle: Parameters<Awaited<ReturnType<typeof openBudget>>['ledger']['importBundle']>[0];
    try {
      bundle = JSON.parse(raw) as typeof bundle;
    } catch {
      return bad(`${file}: invalid JSON`);
    }
    const { ledger } = await openBudget(root);
    const result = await ledger.importBundle(bundle);
    return ok(
      result,
      `${msg('budget.importDone', { added: result.added, skipped: result.skipped, narrowed: result.narrowed.join(', ') || '-' })}\n`,
    );
  },
};

// ---- record / reserve / settle / release / recover / compact -------------------------------------

const scopeFlags = [
  flag('task', 'string', 'Tarea'),
  flag('session', 'string', 'Sesión'),
  flag('provider', 'string', 'Proveedor'),
  flag('model', 'string', 'Modelo'),
  flag('phase', 'string', `Fase: ${BUDGET_PHASES.join(', ')}`),
];

const FORMATS = ['anthropic', 'openai', 'gemini', 'codex', 'normalized'] as const;
const record: Sub = {
  name: 'record',
  description:
    'Registra el uso reportado de un agente (objeto del proveedor o cifras); lo omitido queda desconocido, nunca 0',
  flags: [
    flag('agent', 'string', 'Agente (obligatorio)'),
    flag('format', 'string', `Formato de --usage-json: ${FORMATS.join(', ')}`),
    flag('usage-json', 'string', 'Objeto usage del proveedor en JSON'),
    flag('input', 'string', 'Tokens de entrada'),
    flag('output', 'string', 'Tokens de salida'),
    flag('cache-read', 'string', 'Tokens leídos de caché'),
    flag('cache-write', 'string', 'Tokens escritos en caché'),
    flag('reasoning', 'string', 'Tokens de razonamiento (subconjunto de la salida)'),
    flag('event-id', 'string', 'Id idempotente (por ejemplo el id de petición del proveedor)'),
    flag('operation', 'string', 'Operación de la reserva a la que pertenece'),
    ...scopeFlags,
    flag('cost-amount', 'string', 'Coste informado por el proveedor (decimal)'),
    flag('currency', 'string', 'Moneda ISO 4217 del coste'),
    flag('billing', 'string', 'api, subscription o unknown'),
  ],
  maxArgs: 0,
  async run(ctx, root) {
    const agent = text(ctx, 'agent');
    if (!agent) return bad('--agent is required');
    const format = (text(ctx, 'format') || 'normalized') as RawFormat;
    if (!(FORMATS as readonly string[]).includes(format)) bad(`--format: one of ${FORMATS.join(', ')}`);
    const billing = (text(ctx, 'billing') || undefined) as Billing | undefined;
    if (billing && !['api', 'subscription', 'unknown'].includes(billing))
      bad('--billing: api, subscription or unknown');
    let usage: unknown;
    if (text(ctx, 'usage-json')) {
      try {
        usage = JSON.parse(text(ctx, 'usage-json'));
      } catch {
        return bad('--usage-json: invalid JSON');
      }
    } else {
      usage = defined({
        input: count(ctx, 'input'),
        output: count(ctx, 'output'),
        cache_read: count(ctx, 'cache-read'),
        cache_write: count(ctx, 'cache-write'),
        reasoning: count(ctx, 'reasoning'),
      });
    }
    const { ledger, models } = await openBudget(root);
    const model = text(ctx, 'model');
    const costText = text(ctx, 'cost-amount');
    // A replay of the same --event-id keeps the original timestamp, so it is a no-op, not a conflict.
    const eventId = text(ctx, 'event-id');
    const prior = eventId ? (await ledger.snapshot()).log.events.find((e) => e.event_id === eventId) : undefined;
    const input = defined<RecordInput>({
      at: prior?.at,
      agent,
      format,
      usage,
      event_id: text(ctx, 'event-id') || undefined,
      operation_id: text(ctx, 'operation') || undefined,
      task_id: text(ctx, 'task') || undefined,
      session_id: text(ctx, 'session') || undefined,
      provider: text(ctx, 'provider') || undefined,
      model: model || undefined,
      phase: phaseOf(ctx),
      billing,
      cost: costText ? { amount: costText, currency: text(ctx, 'currency') || 'USD' } : undefined,
      prices: costText ? undefined : catalogPrices(models, model || null),
    });
    const result = await ledger.record(input);
    const e = result.event;
    // Same rule as every budget check: cache reads count unless the person excluded them.
    const counted = countedTokens(e.tokens, (await ledger.loadState()).settings.cache_reads);
    return ok(
      {
        event: eventMeta(e),
        duplicate: result.duplicate,
        reservation: result.reservation ? brief(result.reservation) : null,
      },
      `${result.duplicate ? msg('budget.duplicate', { id: e.event_id }) : msg('budget.recorded', { id: e.event_id, tokens: counted })}\n`,
    );
  },
};

const reserve: Sub = {
  name: 'reserve',
  description: 'Reserva tokens para una operación antes de ejecutarla (en modo strict rechaza si no caben)',
  flags: [
    flag('operation', 'string', 'Id de la operación (obligatorio, idempotente)'),
    flag('agent', 'string', 'Agente (obligatorio)'),
    flag('tokens', 'string', 'Tokens que se reservan (obligatorio)'),
    ...scopeFlags,
  ],
  maxArgs: 0,
  async run(ctx, root) {
    const operation = text(ctx, 'operation');
    const agent = text(ctx, 'agent');
    const tokens = count(ctx, 'tokens');
    if (!operation || !agent || tokens === undefined) return bad('--operation, --agent and --tokens are required');
    const { ledger } = await openBudget(root);
    const result = await ledger.reserve(
      defined<ReserveInput>({
        operation_id: operation,
        agent,
        tokens,
        task_id: text(ctx, 'task') || undefined,
        session_id: text(ctx, 'session') || undefined,
        provider: text(ctx, 'provider') || undefined,
        model: text(ctx, 'model') || undefined,
        phase: phaseOf(ctx),
      }),
    );
    const reasons = result.warnings.join('; ');
    const human = !result.granted
      ? msg('budget.reserveDenied', { id: operation, reasons })
      : `${result.existing ? msg('budget.reserveExisting', { id: operation }) : msg('budget.reserved', { id: operation, tokens })}${reasons ? `\n${msg('budget.reserveWarn', { reasons })}` : ''}`;
    return ok(result, `${human}\n`, result.granted ? 0 : 6);
  },
};

const settle: Sub = {
  name: 'settle',
  description:
    'Cierra una reserva con el uso registrado (--unknown si el consumo no se conoce: queda pendiente de conciliar)',
  flags: [flag('unknown', 'boolean', 'El consumo es desconocido')],
  maxArgs: 1,
  async run(ctx, root) {
    const id = ctx.args[0];
    if (!id) return bad('foker budget settle ID');
    const { ledger } = await openBudget(root);
    const r = await ledger.settle(id, { usage: ctx.flags['unknown'] === true ? 'unknown' : 'reported' });
    return ok({ ...brief(r), status: r.status }, `${msg('budget.settled', { id, status: r.status })}\n`);
  },
};

const release: Sub = {
  name: 'release',
  description: 'Libera una reserva con consumo incierto (exige confirmación humana)',
  flags: [],
  maxArgs: 1,
  async run(ctx, root) {
    const id = ctx.args[0];
    if (!id) return bad('foker budget release ID');
    const decision = await gate(ctx, true, msg('budget.confirmRelease', { id }));
    if (decision.declined) return ok({ released: false }, `${msg('budget.declined')}\n`, 6);
    const { ledger } = await openBudget(root);
    const r = await ledger.release(id, { human: decision.human, actor: actor() });
    return ok({ ...brief(r), status: r.status }, `${msg('budget.released', { id })}\n`);
  },
};

const recover: Sub = {
  name: 'recover',
  description: 'Recuperación idempotente: repara una cola truncada y cierra reservas caducadas',
  flags: [],
  maxArgs: 0,
  async run(_ctx, root) {
    const { ledger } = await openBudget(root);
    const r = await ledger.recover();
    return ok(
      r,
      `${msg('budget.recovered', { repaired: String(r.torn_tail_repaired), expired: r.expired.length, reconciled: r.reconciled.length })}\n`,
    );
  },
};

const compact: Sub = {
  name: 'compact',
  description: 'Pliega los eventos antiguos en totales (conserva las cifras; no reduce el consumo contado)',
  flags: [flag('older-than-days', 'string', 'Antigüedad mínima en días (por defecto retention_days)')],
  maxArgs: 0,
  async run(ctx, root) {
    const days = positive(ctx, 'older-than-days');
    const { ledger } = await openBudget(root);
    const r = await ledger.compact(days !== undefined ? { olderThanDays: days } : {});
    return ok(r, `${msg('budget.compacted', { folded: r.folded, kept: r.kept })}\n`);
  },
};

// ---- request / approve / reject ------------------------------------------------------------------

const request: Sub = {
  name: 'request',
  description:
    'Solicita ampliar el presupuesto de un ámbito tras recuperar y proponer alternativas; no cambia ningún límite',
  flags: [
    flag('scope', 'string', 'Ámbito (project, task:ID...)'),
    flag('increase', 'string', 'Tokens adicionales que se piden'),
    flag('reason', 'string', 'Motivo'),
    flag('pending', 'string', 'Trabajo pendiente, separado por comas'),
    flag('cost-amount', 'string', 'Aumento de coste decimal (opcional)'),
    flag('currency', 'string', 'Moneda del aumento de coste'),
  ],
  maxArgs: 0,
  async run(ctx, root) {
    const scope = parseScope(text(ctx, 'scope') || bad('--scope is required'));
    const tokens = positive(ctx, 'increase');
    const reason = text(ctx, 'reason');
    if (tokens === undefined || !reason) return bad('--increase and --reason are required');
    const { ledger, models } = await openBudget(root);
    await ledger.recover(); // Rescue first: expired holds may free budget before asking a person.
    const { state, log, totals } = await ledger.snapshot();
    const view = ledger.view(state, totals, scope);

    const alternatives: string[] = [];
    const pendingOps = Object.values(state.reservations)
      .filter((r) => r.status === 'pending_reconciliation' && r.scopes.includes(scope))
      .map((r) => r.operation_id);
    if (pendingOps.length) alternatives.push(msg('budget.altRelease', { ids: pendingOps.join(', ') }));
    if (state.settings.allocation) alternatives.push(msg('budget.altPhases'));
    const price = (m: { cost?: { input_per_mtok?: number; output_per_mtok?: number } }) =>
      (m.cost?.input_per_mtok ?? Number.NaN) + (m.cost?.output_per_mtok ?? Number.NaN);
    const used = new Set(log.events.filter((e) => e.model && inScope(e, scope)).map((e) => e.model));
    const cheaper = new Set<string>();
    for (const current of models?.models?.filter((m) => used.has(m.id)) ?? [])
      for (const m of models?.models ?? [])
        if (m.id !== current.id && m.authorized === true && m.tier === current.tier && price(m) < price(current))
          cheaper.add(m.id);
    if (cheaper.size) alternatives.push(msg('budget.altModels', { models: [...cheaper].sort().join(', ') }));

    const costText = text(ctx, 'cost-amount');
    const created: IncreaseRequest = await ledger.request({
      scope,
      original: view.limit ?? {},
      confirmed_tokens: view.used_tokens,
      estimated_pending_tokens: view.held_tokens,
      remaining_tokens: view.remaining_tokens,
      increase: {
        tokens,
        ...(costText
          ? { cost: formatMoney(parseMoney(costText, 'cost')), currency: text(ctx, 'currency') || 'USD' }
          : {}),
      },
      reason,
      pending_work: text(ctx, 'pending')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      alternatives,
    });
    const lines = [
      msg('budget.requestCreated', { id: created.id, scope, increase: tokens }),
      msg('budget.requestFigures', {
        original: fmtLimit(created.original),
        confirmed: created.confirmed_tokens,
        pending: created.estimated_pending_tokens,
        remaining: created.remaining_tokens ?? '-',
      }),
      ...(created.alternatives.length
        ? [msg('budget.alternatives'), ...created.alternatives.map((a) => `  - ${a}`)]
        : []),
      msg('budget.approvalNote'),
    ];
    return ok({ request: created, note: msg('budget.approvalNote') }, `${lines.join('\n')}\n`);
  },
};

function inScope(e: UsageEvent, scope: string): boolean {
  if (scope === 'project') return true;
  const [kind, ...rest] = scope.split(':');
  const value = rest.join(':');
  if (kind === 'session') return e.session_id === value;
  if (kind === 'task') return e.task_id === value;
  if (kind === 'agent') return e.agent === value;
  if (kind === 'provider') return e.provider === value;
  if (kind === 'model') return e.model === value;
  return false;
}

function decision(approve: boolean): Sub {
  return {
    name: approve ? 'approve' : 'reject',
    description: approve
      ? 'Aprueba una solicitud de ampliación (exige confirmación humana); solo eleva el presupuesto, no autoriza cambios de código, comandos ni permisos'
      : 'Rechaza una solicitud de ampliación (exige confirmación humana)',
    flags: [],
    maxArgs: 1,
    async run(ctx, root) {
      const id = ctx.args[0];
      if (!id) return bad(`foker budget ${approve ? 'approve' : 'reject'} ID`);
      const { ledger } = await openBudget(root);
      const { state } = await ledger.snapshot();
      const found = state.requests[id];
      if (!found) return bad(`No request ${id}`);
      const verb = msg(approve ? 'budget.verbApprove' : 'budget.verbReject');
      const gated = await gate(
        ctx,
        true,
        msg('budget.confirmDecide', { verb, id, scope: found.scope, increase: fmtLimit(found.increase) }),
      );
      if (gated.declined) return ok({ decided: false }, `${msg('budget.declined')}\n`, 6);
      const r = await ledger.decide(id, approve, { human: gated.human, actor: actor() });
      return ok(
        { request: r, note: msg('budget.approvalNote') },
        `${msg('budget.decided', { id, status: r.status })}\n${msg('budget.approvalNote')}\n`,
      );
    },
  };
}

const SUBS: Sub[] = [
  status,
  set,
  report,
  estimate,
  history,
  explain,
  exportCommand,
  importCommand,
  record,
  reserve,
  settle,
  release,
  recover,
  compact,
  request,
  decision(true),
  decision(false),
];

export const budgetCommands: Command[] = SUBS.map((sub) => ({
  name: `budget ${sub.name}`,
  description: sub.description,
  flags: sub.flags,
  maxArgs: sub.maxArgs,
  async run(ctx: Context) {
    const root = resolve(ctx.cwd);
    await applyUiLanguage(root);
    return sub.run(ctx, root);
  },
}));
