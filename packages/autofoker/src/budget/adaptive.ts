import { FokerError } from '@foker/engine';
import { getMessageLanguage } from '../messages.js';
import type { BudgetLedger } from './ledger.js';
import type { BudgetMode, BudgetPhase, BudgetSettings, BudgetState, Reservation, ScopeTotals } from './types.js';

/**
 * Adaptive Token Budget planner. Pure and deterministic: the same input always yields the same plan.
 *
 * It never raises a limit, never switches provider, never lowers the required model tier, never
 * shrinks a protected (testing/review) share and never frees an uncertain reservation. Every numeric
 * constant below is a HYPOTHESIS to be tuned with measured evidence, not a verified optimum.
 */
export type AdaptiveLevel = 'normal' | 'optimize' | 'reduce' | 'essential' | 'paused';
export const ADAPTIVE_LEVELS: readonly AdaptiveLevel[] = ['normal', 'optimize', 'reduce', 'essential', 'paused'];

/** Utilization (used + held) / limit at which each level starts. Ascending; `pause` is usually 1. */
export interface AdaptiveThresholds {
  optimize: number;
  reduce: number;
  essential: number;
  pause: number;
}

/** Hypothesis: 60% optimize context, 80% cut redundancy, 90% essential work only, 100% pause. */
export const DEFAULT_ADAPTIVE_THRESHOLDS: AdaptiveThresholds = {
  optimize: 0.6,
  reduce: 0.8,
  essential: 0.9,
  pause: 1,
};

const THRESHOLD_KEYS: (keyof AdaptiveThresholds)[] = ['optimize', 'reduce', 'essential', 'pause'];

/** Throws FKR-INP-001 unless the thresholds are finite, in (0, 2] and strictly ascending. */
export function validateAdaptiveThresholds(t: AdaptiveThresholds): void {
  if (!t || typeof t !== 'object') throw new FokerError('FKR-INP-001', 'adaptive_thresholds: object expected');
  let prev = 0;
  for (const key of THRESHOLD_KEYS) {
    const v = t[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 2)
      throw new FokerError('FKR-INP-001', `adaptive_thresholds.${key}: number in (0, 2] expected`);
    if (v <= prev) throw new FokerError('FKR-INP-001', 'adaptive_thresholds: values must be strictly ascending');
    prev = v;
  }
  if (Object.keys(t).some((k) => !(THRESHOLD_KEYS as string[]).includes(k)))
    throw new FokerError('FKR-INP-001', 'adaptive_thresholds: unknown key');
}

/** True when `next` lets the budget run hotter before any intervention (a loosening: needs a person). */
export function loosensAdaptiveThresholds(prev: AdaptiveThresholds, next: AdaptiveThresholds): boolean {
  return THRESHOLD_KEYS.some((k) => next[k] > prev[k]);
}

export function levelFor(utilization: number | null, t: AdaptiveThresholds): AdaptiveLevel {
  if (utilization === null || !Number.isFinite(utilization)) return 'normal';
  if (utilization >= t.pause) return 'paused';
  if (utilization >= t.essential) return 'essential';
  if (utilization >= t.reduce) return 'reduce';
  if (utilization >= t.optimize) return 'optimize';
  return 'normal';
}

const rank = (l: AdaptiveLevel) => ADAPTIVE_LEVELS.indexOf(l);

export type StrategyId =
  | 'reuse_context'
  | 'drop_redundant_refs'
  | 'trim_tool_results'
  | 'reclaim_reservations'
  | 'redistribute_shares'
  | 'prefer_cheaper'
  | 'avoid_delegations'
  | 'continue_independent'
  | 'keep_qa_reserve'
  | 'checkpoint';

export interface AdaptiveStrategy {
  id: StrategyId;
  reason: string;
  params: Record<string, unknown>;
}

/** Hypotheses: reservation size multiplier per level (never below the optimistic estimate). */
export const RESERVATION_MULTIPLIER: Record<AdaptiveLevel, number> = {
  normal: 1,
  optimize: 0.9,
  reduce: 0.75,
  essential: 0.6,
  paused: 0.5,
};
/** Hypotheses: multiplier for the context a task may load. */
export const CONTEXT_MULTIPLIER: Record<AdaptiveLevel, number> = {
  normal: 1,
  optimize: 0.85,
  reduce: 0.65,
  essential: 0.5,
  paused: 0.5,
};
/** Hypotheses: cap on the tokens of one tool result kept in context. */
export const MAX_TOOL_RESULT_TOKENS: Record<AdaptiveLevel, number | null> = {
  normal: null,
  optimize: 4000,
  reduce: 1500,
  essential: 800,
  paused: 800,
};

/** Item kinds that stay claimable at `essential`: validation and security-critical repair. */
export const ESSENTIAL_KINDS: readonly string[] = ['test', 'fix', 'security'];

export interface AdaptiveReservationView {
  operation_id: string;
  status: Reservation['status'];
  tokens: number;
  consumed_tokens: number;
  consumed_unknown: boolean;
  /** True when `expires_at` has passed. */
  expired: boolean;
  phase: BudgetPhase | null;
}

export interface AdaptiveModelOption {
  id: string;
  provider: string;
  tier: string;
  /** Rank of the tier; larger is more capable. */
  tier_rank: number;
  /** Combined catalog price per Mtok, or null when unpriced. */
  price: number | null;
}

export interface AdaptiveInput {
  mode: BudgetMode;
  thresholds?: AdaptiveThresholds;
  /** (used + held) / limit of the binding scope, or null when no token limit applies. */
  utilization: number | null;
  binding_scope?: string | null;
  /** Tokens still available in the binding scope (may be negative), or null when unbounded. */
  remaining_tokens?: number | null;
  phase?: BudgetPhase | null;
  item: { kind: string };
  /** Attempts already made or escalations of this item. */
  retries?: number;
  requested_tokens: number;
  estimate?: { optimistic: number; expected: number; conservative: number } | null;
  reservations?: AdaptiveReservationView[];
  protected_phases?: BudgetPhase[];
  /** Phase shares (decimal strings); `null` when allocation is off. */
  allocation?: Record<BudgetPhase, string> | null;
  /** Model chosen by the router (never changed here). */
  chosen?: AdaptiveModelOption | null;
  /** Catalog candidates; only the same provider at an equal or higher tier than required qualify. */
  candidates?: AdaptiveModelOption[];
  required_tier_rank?: number;
  delegations?: number;
  independent_ready?: number;
}

export interface AdaptiveDecision {
  /** True only in `adaptive` mode: the plan is applied. In `advisory` it is a warning-only preview. */
  applied: boolean;
  mode: BudgetMode;
  level: AdaptiveLevel;
  utilization: number | null;
  binding_scope: string | null;
  thresholds: AdaptiveThresholds;
  strategies: AdaptiveStrategy[];
  adjustments: {
    reservation_multiplier: number;
    context_multiplier: number;
    /** Cap for command output and logs only; task-scope file content is never truncated. */
    max_tool_result_tokens: number | null;
    /** Tokens to reserve when applied; equals the request when nothing shrinks. */
    effective_tokens: number;
  };
  claim: { allowed: boolean; reason: string | null };
  /** A checkpoint should be written before the budget is exhausted. */
  checkpoint_requested: boolean;
  warnings: string[];
}

const PROTECTED_DEFAULT: BudgetPhase[] = ['testing', 'review'];

/** Pure planner. Observe, off and strict never intervene: they get a level but no strategies. */
export function planAdaptive(input: AdaptiveInput): AdaptiveDecision {
  const thresholds = input.thresholds ?? DEFAULT_ADAPTIVE_THRESHOLDS;
  const level = levelFor(input.utilization, thresholds);
  const requested = Math.max(0, Math.floor(input.requested_tokens));
  const base: AdaptiveDecision = {
    applied: false,
    mode: input.mode,
    level,
    utilization: input.utilization,
    binding_scope: input.binding_scope ?? null,
    thresholds,
    strategies: [],
    adjustments: {
      reservation_multiplier: 1,
      context_multiplier: 1,
      max_tool_result_tokens: null,
      effective_tokens: requested,
    },
    claim: { allowed: true, reason: null },
    checkpoint_requested: false,
    warnings: [],
  };
  if (input.mode !== 'adaptive' && input.mode !== 'advisory') return base;
  if (level === 'normal') return { ...base, applied: input.mode === 'adaptive' };

  const lvl = rank(level);
  const protectedPhases = input.protected_phases ?? PROTECTED_DEFAULT;
  const shielded =
    (input.phase ? protectedPhases.includes(input.phase) : false) ||
    input.item.kind === 'test' ||
    input.item.kind === 'review';
  const retries = Math.max(0, input.retries ?? 0);
  const strategies: AdaptiveStrategy[] = [];
  const add = (id: StrategyId, reason: string, params: Record<string, unknown> = {}) =>
    strategies.push({ id, reason, params });

  const contextMultiplier = CONTEXT_MULTIPLIER[level];
  const toolCap = MAX_TOOL_RESULT_TOKENS[level];

  add('reuse_context', 'Reuse the current session context by reference instead of reloading it.', {
    context_multiplier: contextMultiplier,
  });
  if (lvl >= rank('reduce'))
    add('drop_redundant_refs', 'Aggressively drop references already present in the session context.', {
      aggressive: true,
    });
  if (toolCap !== null)
    // Only command output and logs are capped. File content inside the task scope is never truncated:
    // the five-mode benchmark showed that capping it drops content the task needs and lowers quality.
    add('trim_tool_results', 'Cap oversized command output and logs kept in context (never task-scope files).', {
      max_tool_result_tokens: toolCap,
      applies_to: 'command_output',
      never_truncate: 'task_scope_files',
    });

  if (lvl >= rank('reduce')) {
    const open = (input.reservations ?? []).filter(
      (r) => r.status === 'active' || r.status === 'pending_reconciliation',
    );
    // Only an expired active reservation with complete linked usage can be settled by `recover`.
    const reclaimable = open
      .filter((r) => r.status === 'active' && r.expired && r.consumed_tokens > 0 && !r.consumed_unknown)
      .map((r) => r.operation_id)
      .sort();
    // Everything else is uncertain: it stays held until usage arrives or a person releases it.
    const needsPerson = open
      .filter((r) => !reclaimable.includes(r.operation_id) && (r.status === 'pending_reconciliation' || r.expired))
      .map((r) => r.operation_id)
      .sort();
    if (reclaimable.length || needsPerson.length)
      add('reclaim_reservations', 'Settle reconciled leftovers via recover; uncertain holds still need a person.', {
        via: 'recover',
        reclaimable,
        needs_person: needsPerson,
        auto_release: false,
      });
    if (input.allocation) {
      const donors = (Object.keys(input.allocation) as BudgetPhase[])
        .filter((p) => !protectedPhases.includes(p))
        .sort();
      add(
        'redistribute_shares',
        'Unused non-QA shares may be redistributed; testing/review shares are never touched.',
        {
          from_phases: donors,
          never_from: [...protectedPhases].sort(),
        },
      );
    }
    const chosen = input.chosen;
    if (chosen) {
      const floor = input.required_tier_rank ?? chosen.tier_rank;
      const cheaper = (input.candidates ?? [])
        .filter(
          (m) =>
            m.provider === chosen.provider &&
            m.tier_rank >= floor &&
            m.price !== null &&
            (chosen.price === null || m.price < chosen.price),
        )
        .map((m) => m.id)
        .sort();
      if (cheaper.length)
        add('prefer_cheaper', 'Cheaper authorized models of the same provider at or above the required tier.', {
          candidates: cheaper,
          same_provider: chosen.provider,
          min_tier_rank: floor,
        });
    }
    if ((input.delegations ?? 0) > 0)
      add('avoid_delegations', 'Avoid delegations that duplicate context; do the work in the current agent.', {
        open_delegations: input.delegations ?? 0,
      });
  }
  if (lvl >= rank('essential') && (input.independent_ready ?? 0) > 0)
    add('continue_independent', 'Continue viable independent tasks instead of waiting on the exhausted scope.', {
      ready: input.independent_ready ?? 0,
    });
  add('keep_qa_reserve', 'Testing and review reserves stay intact at every level.', {
    protected_phases: [...protectedPhases].sort(),
  });
  if (lvl >= rank('essential'))
    add('checkpoint', 'Write a checkpoint before the budget is exhausted.', { urgent: level === 'paused' });

  // Reservation size: never below the optimistic estimate, never shrink protected phases, and be
  // cautious after retries (a shrunk reservation that is then exceeded wastes more than it saves).
  let multiplier = RESERVATION_MULTIPLIER[level];
  if (shielded) multiplier = 1;
  else if (retries > 0) multiplier = Math.max(multiplier, 0.9);
  const floorTokens = Math.min(requested, input.estimate?.optimistic ?? 0);
  const effective = Math.min(requested, Math.max(floorTokens, Math.ceil(requested * multiplier)));

  // Claim gate.
  const claim: AdaptiveDecision['claim'] = { allowed: true, reason: null };
  if (level === 'essential' && !shielded && !ESSENTIAL_KINDS.includes(input.item.kind)) {
    claim.allowed = false;
    claim.reason = adaptiveText('deferNonEssential', { kind: input.item.kind });
  } else if (level === 'paused') {
    const remaining = input.remaining_tokens ?? null;
    if (remaining === null || effective > remaining) {
      claim.allowed = false;
      claim.reason = adaptiveText('deferPaused', { requested: effective, remaining: Math.max(0, remaining ?? 0) });
    }
  }

  const pct = input.utilization === null ? 0 : Math.round(input.utilization * 100);
  const warnings = [adaptiveText('level', { level, pct, scope: input.binding_scope ?? 'project' })];
  if (!claim.allowed && claim.reason) warnings.push(claim.reason);
  if (effective < requested)
    warnings.push(adaptiveText('shrink', { from: requested, to: effective, multiplier: multiplier.toFixed(2) }));

  return {
    ...base,
    applied: input.mode === 'adaptive',
    strategies,
    adjustments: {
      reservation_multiplier: multiplier,
      context_multiplier: contextMultiplier,
      max_tool_result_tokens: toolCap,
      effective_tokens: effective,
    },
    claim,
    checkpoint_requested: lvl >= rank('essential'),
    warnings,
  };
}

/** Utilization of the most constrained token limit across a scope chain. */
export function bindingUtilization(
  ledger: BudgetLedger,
  state: BudgetState,
  totals: Map<string, ScopeTotals>,
  scopes: string[],
): { utilization: number | null; scope: string | null; remaining: number | null } {
  let best: { utilization: number; scope: string; remaining: number } | null = null;
  for (const scope of scopes) {
    const v = ledger.view(state, totals, scope);
    const limit = v.limit?.tokens;
    if (limit === undefined || limit <= 0) continue;
    const u = (v.used_tokens + v.held_tokens) / limit;
    if (!best || u > best.utilization)
      best = { utilization: u, scope, remaining: limit - v.used_tokens - v.held_tokens };
  }
  return best
    ? { utilization: best.utilization, scope: best.scope, remaining: best.remaining }
    : { utilization: null, scope: null, remaining: null };
}

export function reservationViews(state: BudgetState, now: number): AdaptiveReservationView[] {
  return Object.values(state.reservations).map((r) => ({
    operation_id: r.operation_id,
    status: r.status,
    tokens: r.tokens,
    consumed_tokens: r.consumed_tokens,
    consumed_unknown: r.consumed_unknown,
    expired: Date.parse(r.expires_at) <= now,
    phase: r.phase,
  }));
}

export function adaptiveSettings(settings: Pick<BudgetSettings, 'adaptive_thresholds'>): AdaptiveThresholds {
  return settings.adaptive_thresholds ?? DEFAULT_ADAPTIVE_THRESHOLDS;
}

/** English and Spanish texts. Move into the central message catalog when convenient. */
export const ADAPTIVE_MESSAGES = {
  en: {
    level: 'Token Budget {level}: {scope} at {pct}% of its limit.',
    shrink: 'Reservation {from} -> {to} tokens (x{multiplier}).',
    deferNonEssential:
      'Token Budget (adaptive): only essential or validation work is claimed at this level; {kind} is deferred, not failed.',
    deferPaused:
      'Token Budget (adaptive): paused, {requested} tokens do not fit in the {remaining} remaining; checkpoint requested.',
  },
  es: {
    level: 'Token Budget {level}: {scope} al {pct}% de su limite.',
    shrink: 'Reserva {from} -> {to} tokens (x{multiplier}).',
    deferNonEssential:
      'Token Budget (adaptive): en este nivel solo se reclama trabajo esencial o de validacion; {kind} se aplaza, no falla.',
    deferPaused:
      'Token Budget (adaptive): en pausa, {requested} tokens no caben en los {remaining} restantes; checkpoint solicitado.',
  },
} as const;

export type AdaptiveMessageKey = keyof (typeof ADAPTIVE_MESSAGES)['en'];

export function adaptiveText(key: AdaptiveMessageKey, params: Record<string, string | number> = {}): string {
  const table = ADAPTIVE_MESSAGES[getMessageLanguage()] ?? ADAPTIVE_MESSAGES.en;
  return table[key].replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ''));
}
