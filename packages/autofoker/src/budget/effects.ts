import { msg } from '../messages.js';
import type { AdaptiveDecision, StrategyId } from './adaptive.js';
import type { BudgetMode } from './types.js';

/**
 * Explicit status of every effect of an adaptive plan (issue #26). A calculated limit is a PLAN: it only
 * becomes APPLIED when a Foker-controlled operation changed something and reported numeric evidence.
 *
 * - PLANNED: Foker controls the operation and will apply it, but nothing has been applied yet.
 * - APPLIED: a Foker operation applied it; `evidence` holds the measured before/after.
 * - ADVISORY_ONLY: shown to the host or the person; Foker must not (or cannot) apply it by itself.
 * - UNSUPPORTED: no Foker operation implements it.
 */
export type AdaptiveEffectStatus = 'PLANNED' | 'APPLIED' | 'ADVISORY_ONLY' | 'UNSUPPORTED';
export const ADAPTIVE_EFFECT_STATUSES: readonly AdaptiveEffectStatus[] = [
  'PLANNED',
  'APPLIED',
  'ADVISORY_ONLY',
  'UNSUPPORTED',
];

export type AdaptiveEffectId =
  | 'reserve_tokens'
  | 'defer_claim'
  | 'context_budget'
  | 'command_output_cap'
  | 'checkpoint'
  | 'prefer_cheaper'
  | 'avoid_delegations'
  | 'redistribute_shares'
  | 'reclaim_reservations'
  | 'handoff'
  | 'drop_redundant_refs';

/** `micro_price`: catalog input + output price per Mtok, in millionths of the currency (an estimate, never billing). */
export type AdaptiveEffectUnit = 'tokens' | 'claims' | 'checkpoints' | 'micro_price';

/**
 * What the before/after numbers are.
 * - `limit`: a cap or budget was lowered. It bounds future output; it is NOT a saving.
 * - `hold`: the size of a reservation. A smaller hold frees headroom; it is NOT a saving.
 * - `measured`: actual comparable output or consumption, or a counted operation (claims, checkpoints).
 *   Only `measured` evidence in tokens is reported as savings.
 */
export type AdaptiveEvidenceKind = 'limit' | 'hold' | 'measured';

export interface AdaptiveEffectEvidence {
  before: number;
  after: number;
  unit: AdaptiveEffectUnit;
  /** Defaults to the most conservative kind the effect allows (never `measured` unless it is the only one). */
  kind?: AdaptiveEvidenceKind;
  /** Actual tokens the operation delivered (for example the returned context pack), when known. */
  observed?: number;
  /** Opaque reference (checkpoint id, log ref). Never content. */
  ref?: string;
}

export interface AdaptiveEffect {
  effect: AdaptiveEffectId;
  strategy: StrategyId | null;
  /** Foker operation that applies (or would apply) the effect, e.g. `foker.context`. */
  operation: string | null;
  status: AdaptiveEffectStatus;
  evidence: AdaptiveEffectEvidence | null;
  note?: string;
  /** False when the effect was applied but its activity event could not be recorded (not counted in reports). */
  recorded?: boolean;
}

/** Operation names used in effects and activity events. */
export const ADAPTIVE_OPERATIONS = {
  claim: 'autofoker.claim',
  checkpoint: 'autofoker.checkpoint',
  context: 'foker.context',
  exec: 'foker.exec',
  router: 'autofoker.router',
  delegation: 'autofoker.delegation',
  recover: 'autofoker.recover',
  handoff: 'autofoker.handoff',
  session: 'foker.context.session',
} as const;

export interface EffectPlanInput {
  mode: BudgetMode;
  strategies: ReadonlySet<StrategyId>;
  requested: number;
  effective: number;
  claimAllowed: boolean;
  checkpointRequested: boolean;
  contextMultiplier: number;
  toolCap: number | null;
}

/** Builds the effect list of a plan. Only adaptive and advisory modes have effects. */
export function buildEffects(input: EffectPlanInput): AdaptiveEffect[] {
  if (input.mode !== 'adaptive' && input.mode !== 'advisory') return [];
  const advisory = input.mode === 'advisory';
  const out: AdaptiveEffect[] = [];
  const push = (
    effect: AdaptiveEffectId,
    strategy: StrategyId | null,
    operation: string | null,
    kind: 'plan' | 'advisory' | 'unsupported',
    note?: string,
  ) => {
    const status: AdaptiveEffectStatus = advisory
      ? 'ADVISORY_ONLY'
      : kind === 'plan'
        ? 'PLANNED'
        : kind === 'advisory'
          ? 'ADVISORY_ONLY'
          : 'UNSUPPORTED';
    const text = advisory ? msg('adaptive.note.advisory') : note;
    out.push({ effect, strategy, operation, status, evidence: null, ...(text ? { note: text } : {}) });
  };
  // Effects a Foker-controlled operation applies.
  if (input.effective < input.requested) push('reserve_tokens', null, ADAPTIVE_OPERATIONS.claim, 'plan');
  if (!input.claimAllowed) push('defer_claim', null, ADAPTIVE_OPERATIONS.claim, 'plan');
  if (input.strategies.has('reuse_context') && input.contextMultiplier < 1)
    push('context_budget', 'reuse_context', ADAPTIVE_OPERATIONS.context, 'plan');
  if (input.toolCap !== null) push('command_output_cap', 'trim_tool_results', ADAPTIVE_OPERATIONS.exec, 'plan');
  if (input.checkpointRequested)
    push('checkpoint', 'checkpoint', ADAPTIVE_OPERATIONS.checkpoint, 'plan', msg('adaptive.note.checkpoint'));
  // Applied by the claim only when the choice really changes (see `cheaperModel`).
  if (input.strategies.has('prefer_cheaper'))
    push('prefer_cheaper', 'prefer_cheaper', ADAPTIVE_OPERATIONS.router, 'plan', msg('adaptive.note.preferCheaper'));
  // Effects Foker cannot (or must not) apply.
  if (input.strategies.has('avoid_delegations'))
    push(
      'avoid_delegations',
      'avoid_delegations',
      ADAPTIVE_OPERATIONS.delegation,
      'advisory',
      msg('adaptive.note.avoidDelegations'),
    );
  if (input.strategies.has('redistribute_shares'))
    push('redistribute_shares', 'redistribute_shares', null, 'advisory', msg('adaptive.note.redistribute'));
  if (input.strategies.has('reclaim_reservations'))
    push(
      'reclaim_reservations',
      'reclaim_reservations',
      ADAPTIVE_OPERATIONS.recover,
      'plan',
      msg('adaptive.note.reclaim'),
    );
  push('handoff', null, ADAPTIVE_OPERATIONS.handoff, 'advisory', msg('adaptive.note.handoff'));
  // `foker context --session` replaces unchanged, non-essential files already delivered by a reference. The
  // effect is APPLIED only when that removed something, with the measured delivered tokens before and after.
  if (input.strategies.has('drop_redundant_refs'))
    push(
      'drop_redundant_refs',
      'drop_redundant_refs',
      ADAPTIVE_OPERATIONS.session,
      'plan',
      msg('adaptive.note.dropRefsSession'),
    );
  return out;
}

/** Allowed unit and evidence kinds per effect; the first kind is the default. `ref` marks a mandatory reference. */
export const EFFECT_EVIDENCE: Partial<
  Record<AdaptiveEffectId, { unit: AdaptiveEffectUnit; kinds: readonly AdaptiveEvidenceKind[]; ref?: true }>
> = {
  reserve_tokens: { unit: 'tokens', kinds: ['hold'] },
  defer_claim: { unit: 'claims', kinds: ['measured'] },
  context_budget: { unit: 'tokens', kinds: ['limit'] },
  command_output_cap: { unit: 'tokens', kinds: ['limit', 'measured'] },
  drop_redundant_refs: { unit: 'tokens', kinds: ['measured'] },
  checkpoint: { unit: 'checkpoints', kinds: ['measured'], ref: true },
  // A lower catalog price is a ceiling change, never a measured saving. `ref` is the chosen model id.
  prefer_cheaper: { unit: 'micro_price', kinds: ['limit'], ref: true },
  // Holds freed from reservations whose task already ended: headroom, not a saving.
  reclaim_reservations: { unit: 'tokens', kinds: ['hold'] },
};

/** A PLANNED effect the operation could not apply goes back to advice, with the reason. */
export function declineEffect(
  decision: Pick<AdaptiveDecision, 'effects'>,
  effect: AdaptiveEffectId,
  note: string,
): void {
  const target = decision.effects.find((e) => e.effect === effect);
  if (target?.status !== 'PLANNED') return;
  target.status = 'ADVISORY_ONLY';
  target.note = note;
}

/** Evidence with its kind resolved, or null when it is not valid for the effect. */
export function resolveEvidence(
  effect: AdaptiveEffectId,
  e: AdaptiveEffectEvidence | null | undefined,
): (AdaptiveEffectEvidence & { kind: AdaptiveEvidenceKind }) | null {
  const rule = EFFECT_EVIDENCE[effect];
  const num = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (!rule || !e || !num(e.before) || !num(e.after)) return null;
  if (e.unit !== rule.unit) return null;
  const kind = e.kind ?? (rule.kinds[0] as AdaptiveEvidenceKind);
  if (!rule.kinds.includes(kind)) return null;
  if (e.observed !== undefined && !num(e.observed)) return null;
  if (rule.ref && !(typeof e.ref === 'string' && e.ref.length > 0)) return null;
  if (e.unit === 'checkpoints' ? !(e.after > e.before) : !(e.after < e.before)) return null;
  return { ...e, kind };
}

/**
 * Marks a PLANNED effect APPLIED. It refuses (returns false and changes nothing) unless the decision is in
 * adaptive mode, the effect is PLANNED, and the evidence is numeric and shows a real change: tokens and
 * claims must go down, checkpoints must go up. Without evidence nothing is APPLIED.
 */
export function markApplied(
  decision: Pick<AdaptiveDecision, 'mode' | 'effects'>,
  effect: AdaptiveEffectId,
  evidence: AdaptiveEffectEvidence | null | undefined,
): boolean {
  if (decision.mode !== 'adaptive') return false;
  const resolved = resolveEvidence(effect, evidence);
  if (!resolved) return false;
  const target = decision.effects.find((e) => e.effect === effect);
  if (!target || target.status !== 'PLANNED') return false;
  target.status = 'APPLIED';
  target.evidence = {
    before: resolved.before,
    after: resolved.after,
    unit: resolved.unit,
    kind: resolved.kind,
    ...(resolved.observed !== undefined ? { observed: resolved.observed } : {}),
    ...(resolved.ref ? { ref: resolved.ref } : {}),
  };
  return true;
}

/** Counts effects by status. */
export function summarizeEffects(effects: readonly AdaptiveEffect[]): Record<AdaptiveEffectStatus, number> {
  const counts: Record<AdaptiveEffectStatus, number> = { PLANNED: 0, APPLIED: 0, ADVISORY_ONLY: 0, UNSUPPORTED: 0 };
  for (const e of effects) counts[e.status] += 1;
  return counts;
}
