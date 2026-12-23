import { estimationError } from './estimate.js';
import { countedOf } from './ledger.js';
import { formatMoney, parseMoney } from './money.js';
import { countedTokens, isComplete } from './normalize.js';
import { openBudget } from './project.js';
import type { BudgetMode, Reservation, ScopeTotals } from './types.js';
import { ACTIVITY_SOURCES, type ActivitySource, activitySource, detectWaste, readActivity } from './waste.js';

/**
 * Transport-neutral usage report (issue #26). Every figure carries its provenance:
 * reported by a provider, estimated, or unknown. Unknown is a count, never a zero token total, and an
 * estimate is never presented as billing. CLI, MCP and GUI adapters render this object; none of them
 * recomputes it.
 */
export type ReportDimension = 'agent' | 'provider' | 'model' | 'task' | 'session';
export const REPORT_DIMENSIONS: readonly ReportDimension[] = ['agent', 'provider', 'model', 'task', 'session'];

export interface DimensionRow {
  key: string;
  tokens: number;
  events: number;
  unknown_events: number;
  cost: Record<string, string>;
}

export interface CostSplit {
  provider_reported: string;
  estimated: string;
  other: string;
  compacted_unsplit: string;
  total: string;
}

/** Savings computed by an external simulation or benchmark. Never mixed with measured savings. */
export interface SimulationSource {
  source: string;
  tokens_saved: number;
}

export interface BudgetReportOptions {
  clock?: () => number;
  /** Dimensions to break down. Defaults to agent, provider, model and task. */
  by?: ReportDimension[];
  /** A benchmark or simulation result. Without it, simulated savings are `null` with a reason. */
  simulation?: SimulationSource | null;
}

export interface UsageBucket {
  events: number;
  /** Tokens that count toward the budget (cache reads follow the project setting). */
  tokens: number;
}

export interface Savings {
  /** `null` when no source exists; `reason` then says why. */
  tokens_saved: number | null;
  source: string | null;
  reason: string | null;
}

export interface BudgetReport {
  schema: 'foker.budget.report/1';
  generated_at: string;
  mode: BudgetMode;
  totals: {
    events: number;
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    reasoning: number;
    unknown_events: number;
    counted_tokens: number;
    cost_unknown_events: number;
    estimated_cost_events: number;
    cost: Record<string, CostSplit>;
  };
  /** Token provenance. Live (uncompacted) events only; folded events appear in `compacted_events`. */
  usage: {
    reported: UsageBucket;
    locally_measured: UsageBucket;
    estimated: UsageBucket & { reserved_tokens: number };
    /** Events with a missing token category: counted, never added as zero. */
    unknown: { events: number; known_partial_tokens: number };
    compacted_events: number;
    /**
     * Usage folded by compaction: its totals and unknown count are kept, its provenance split is not
     * (compaction stores totals per scope, not per source). Never shown as zero usage.
     */
    compacted: { events: number; tokens: number; unknown_events: number; provenance: 'unavailable' };
  };
  cost: {
    /** Provider-reported amounts: the only figures that can match an invoice. */
    confirmed: Record<string, string>;
    /** Catalog-price estimates, labelled ESTIMATED. Not billing. */
    estimated: Record<string, string>;
    estimated_label: 'ESTIMATED';
    unknown_events: number;
  };
  savings: { simulated: Savings; measured: Savings };
  /** Provenance of the recorded activity: who observed each event. */
  activity: { total: number; by_source: Record<ActivitySource, number>; by_kind: Record<string, number> };
  /**
   * Adaptive effects with evidence. Only APPLIED effects are recorded as events. Limits (a cap or budget
   * lowered) and holds (a smaller reservation) are reported apart and are never savings; only `measured`
   * token evidence (actual comparable output) counts as `savings.tokens_saved`.
   */
  adaptive: {
    applied_events: number;
    by_effect: Record<string, number>;
    limits_applied: Record<string, { before: number; after: number; events: number }>;
    holds_reduced: Record<string, { before: number; after: number; events: number }>;
    measured: Record<string, { before: number; after: number; events: number }>;
    savings: { tokens_saved: number | null; reason: string | null };
    counts_as_savings: 'MEASURED_TOKENS_ONLY';
  };
  by: Partial<Record<ReportDimension, DimensionRow[]>>;
  waste: {
    activity_events: number;
    confirmed: number;
    suspected: number;
    justified: number;
    tokens_confirmed: number;
    tokens_suspected: number;
    top: {
      rule: string;
      evidence: string;
      count: number;
      tokens_wasted: number | null;
      detail: string;
      provenance: ActivitySource[];
    }[];
  };
  reservations: {
    reconciled: number;
    pending_reconciliation: number;
    active: number;
    released: number;
    overrun: number;
    pending_tokens: number;
  };
  estimation: { samples: number; mean_absolute_tokens: number | null; mean_relative: number | null };
  projection: {
    kind: 'projection';
    guarantee: false;
    mean_tokens_per_task: number | null;
    tasks_observed: number;
    remaining_tokens: number | null;
    tasks_that_fit: number | null;
  };
  log: { bad_lines: number; torn_tail: boolean };
}

const EMPTY_TOTALS: ScopeTotals = {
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

const DEFAULT_DIMENSIONS: ReportDimension[] = ['agent', 'provider', 'model', 'task'];

export async function buildReport(root: string, options: BudgetReportOptions = {}): Promise<BudgetReport> {
  const clock = options.clock ?? Date.now;
  const { ledger } = await openBudget(root, options.clock ? { clock: options.clock } : {});
  const { state, log, totals } = await ledger.snapshot();
  const cacheReads = state.settings.cache_reads;
  const project = totals.get('project') ?? EMPTY_TOTALS;
  const compactedProject = state.compacted.totals['project'] ?? EMPTY_TOTALS;

  // Cost by origin and token provenance, from live events.
  const split: Record<string, { reported: bigint; estimated: bigint; other: bigint }> = {};
  const reported: UsageBucket = { events: 0, tokens: 0 };
  const measured: UsageBucket = { events: 0, tokens: 0 };
  const estimatedUse: UsageBucket = { events: 0, tokens: 0 };
  let unknownEvents = 0;
  let partial = 0;
  for (const e of log.events) {
    const counted = countedTokens(e.tokens, cacheReads);
    if (!isComplete(e.tokens) || e.source === 'UNKNOWN') {
      unknownEvents += 1;
      partial += counted;
    } else if (e.source === 'PROVIDER_REPORTED') {
      reported.events += 1;
      reported.tokens += counted;
    } else if (e.source === 'LOCALLY_MEASURED') {
      measured.events += 1;
      measured.tokens += counted;
    } else {
      estimatedUse.events += 1;
      estimatedUse.tokens += counted;
    }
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

  const dimension = (name: ReportDimension): DimensionRow[] =>
    [...totals.entries()]
      .filter(([k]) => k.startsWith(`${name}:`) && !k.includes('/phase:'))
      .map(([k, t]) => ({
        key: k.slice(name.length + 1),
        tokens: countedOf(t, cacheReads),
        events: t.events,
        unknown_events: t.unknown_events,
        cost: t.cost,
      }))
      .sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));
  const by: BudgetReport['by'] = {};
  for (const name of options.by ?? DEFAULT_DIMENSIONS) by[name] = dimension(name);
  const taskCount = dimension('task').length;

  const activity = await readActivity(root);
  const waste = detectWaste(activity);
  const real = waste.findings.filter((f) => !f.justified);

  const savedEvents = activity.filter(
    (e) => e.kind === 'context_retrieved' && activitySource(e) === 'foker_managed' && (e.tokens_saved ?? 0) > 0,
  );
  const bySource = Object.fromEntries(ACTIVITY_SOURCES.map((s) => [s, 0])) as Record<ActivitySource, number>;
  const byKind: Record<string, number> = {};
  for (const e of activity) {
    bySource[activitySource(e)] += 1;
    byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
  }

  const adaptiveEvents = activity.filter(
    (e) =>
      e.kind === 'adaptive_applied' &&
      activitySource(e) === 'foker_managed' &&
      typeof e.effect === 'string' &&
      typeof e.before === 'number' &&
      typeof e.after === 'number' &&
      typeof e.unit === 'string',
  );
  const adaptiveByEffect: Record<string, number> = {};
  type Sum = Record<string, { before: number; after: number; events: number }>;
  const limitsApplied: Sum = {};
  const holdsReduced: Sum = {};
  const measuredEvidence: Sum = {};
  for (const e of adaptiveEvents) {
    adaptiveByEffect[e.effect as string] = (adaptiveByEffect[e.effect as string] ?? 0) + 1;
    // An event without a kind (older line) is treated as a limit: never as a saving.
    const bucket =
      e.evidence_kind === 'measured' ? measuredEvidence : e.evidence_kind === 'hold' ? holdsReduced : limitsApplied;
    // Never add unlike quantities: holds are kept per effect (a claim's own size differs from a project total),
    // and prices per currency.
    const key =
      bucket === holdsReduced
        ? (e.effect as string)
        : e.currency
          ? `${e.unit as string}:${e.currency}`
          : (e.unit as string);
    const sum = bucket[key] ?? { before: 0, after: 0, events: 0 };
    sum.before += e.before as number;
    sum.after += e.after as number;
    sum.events += 1;
    bucket[key] = sum;
  }
  const measuredTokens = measuredEvidence['tokens'];

  const reservations = Object.values(state.reservations);
  const countBy = (status: Reservation['status']) => reservations.filter((r) => r.status === status).length;
  const open = reservations.filter((r) => r.status === 'active' || r.status === 'pending_reconciliation');
  const reconciled = reservations.filter(
    (r) => r.status === 'reconciled' && r.estimate && !r.consumed_unknown && r.consumed_tokens > 0,
  );
  const errors = reconciled.map((r) =>
    estimationError((r.estimate as { expected: number }).expected, r.consumed_tokens),
  );
  const rel = errors.filter((e) => e.relative !== null).map((e) => e.relative as number);

  const view = ledger.view(state, totals, 'project');
  const mean = taskCount ? Math.round(view.used_tokens / taskCount) : 0;

  const confirmed: Record<string, string> = {};
  const estimatedCost: Record<string, string> = {};
  for (const [currency, c] of Object.entries(cost)) {
    confirmed[currency] = c.provider_reported;
    estimatedCost[currency] = c.estimated;
  }

  return {
    schema: 'foker.budget.report/1',
    generated_at: new Date(clock()).toISOString(),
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
    usage: {
      reported,
      locally_measured: measured,
      estimated: { ...estimatedUse, reserved_tokens: open.reduce((s, r) => s + r.tokens, 0) },
      unknown: { events: unknownEvents + compactedProject.unknown_events, known_partial_tokens: partial },
      compacted_events: state.compacted.events,
      compacted: {
        events: state.compacted.events,
        tokens: countedOf(compactedProject, cacheReads),
        unknown_events: compactedProject.unknown_events,
        provenance: 'unavailable',
      },
    },
    cost: {
      confirmed,
      estimated: estimatedCost,
      estimated_label: 'ESTIMATED',
      unknown_events: project.cost_unknown_events,
    },
    savings: {
      simulated: options.simulation
        ? { tokens_saved: options.simulation.tokens_saved, source: options.simulation.source, reason: null }
        : { tokens_saved: null, source: null, reason: 'no benchmark or simulation source was provided' },
      // Local Foker accounting of tokens not re-sent through session references. Not provider billing.
      measured:
        savedEvents.length > 0
          ? {
              tokens_saved: savedEvents.reduce((total, e) => total + (e.tokens_saved ?? 0), 0),
              source: 'foker_managed context_retrieved events (local accounting, not provider billing)',
              reason: null,
            }
          : {
              tokens_saved: null,
              source: null,
              reason: 'no foker_managed context_retrieved event with saved tokens is recorded',
            },
    },
    activity: { total: activity.length, by_source: bySource, by_kind: byKind },
    adaptive: {
      applied_events: adaptiveEvents.length,
      by_effect: adaptiveByEffect,
      limits_applied: limitsApplied,
      holds_reduced: holdsReduced,
      measured: measuredEvidence,
      savings: measuredTokens
        ? { tokens_saved: Math.max(0, measuredTokens.before - measuredTokens.after), reason: null }
        : { tokens_saved: null, reason: 'no measured before/after evidence is recorded' },
      counts_as_savings: 'MEASURED_TOKENS_ONLY',
    },
    by,
    waste: {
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
          provenance: f.provenance,
        })),
    },
    reservations: {
      reconciled: countBy('reconciled'),
      pending_reconciliation: countBy('pending_reconciliation'),
      active: countBy('active'),
      released: countBy('released'),
      overrun: reservations.filter((r) => r.overrun_tokens > 0).length,
      pending_tokens: open.reduce((s, r) => s + r.tokens, 0),
    },
    estimation: {
      samples: errors.length,
      mean_absolute_tokens: errors.length
        ? Math.round(errors.reduce((s, e) => s + e.absolute, 0) / errors.length)
        : null,
      mean_relative: rel.length ? rel.reduce((s, v) => s + v, 0) / rel.length : null,
    },
    projection: {
      kind: 'projection',
      guarantee: false,
      mean_tokens_per_task: mean || null,
      tasks_observed: taskCount,
      remaining_tokens: view.remaining_tokens,
      tasks_that_fit:
        mean > 0 && view.remaining_tokens !== null ? Math.max(0, Math.floor(view.remaining_tokens / mean)) : null,
    },
    log: { bad_lines: log.bad_lines, torn_tail: log.torn_tail },
  };
}
