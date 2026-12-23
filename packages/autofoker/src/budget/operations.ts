import { recordFokerActivity } from './activity-hook.js';
import { type AdaptiveDecision, adaptiveSettings, bindingUtilization, planAdaptive } from './adaptive.js';
import { ADAPTIVE_OPERATIONS, type AdaptiveEffectEvidence, type AdaptiveEffectId, markApplied } from './effects.js';
import { openBudget } from './project.js';

const SESSION_ID = /^[A-Za-z0-9._:@/-]{1,128}$/;

/** Operations whose effects are decided by the claim itself and not by a standalone Foker command. */
const CLAIM_OPERATIONS: ReadonlySet<string | null> = new Set([
  ADAPTIVE_OPERATIONS.claim,
  ADAPTIVE_OPERATIONS.checkpoint,
]);

/**
 * Adaptive plan for a standalone Foker operation (`foker context`, `foker exec`). Read-only: it never creates
 * budget files and costs one small state read when the project has no budget or is not in advisory/adaptive
 * mode (then it returns null and the caller behaves exactly as before). A damaged budget never breaks the
 * operation either: it returns null.
 */
export async function planForOperation(
  root: string,
  options: { session?: string | null; clock?: () => number } = {},
): Promise<AdaptiveDecision | null> {
  try {
    const { ledger } = await openBudget(root, options.clock ? { clock: options.clock } : {});
    const early = await ledger.loadState();
    if (early.mode !== 'adaptive' && early.mode !== 'advisory') return null;
    // A standalone plan is a point-in-time read and can be stale; claims still reserve under the ledger lock.
    const snap = await ledger.coherentSnapshot();
    if (!snap) return null;
    const { state, totals } = snap;
    const scopes = ['project'];
    if (options.session && SESSION_ID.test(options.session)) scopes.push(`session:${options.session}`);
    const binding = bindingUtilization(ledger, state, totals, scopes);
    const plan = planAdaptive({
      mode: state.mode,
      thresholds: adaptiveSettings(state.settings),
      utilization: binding.utilization,
      binding_scope: binding.scope,
      remaining_tokens: binding.remaining,
      item: { kind: 'context' },
      requested_tokens: 0,
      protected_phases: state.settings.protected_phases,
    });
    // Claim-only effects (reservation, deferral, checkpoint) do not belong to a standalone operation.
    return { ...plan, effects: plan.effects.filter((e) => !CLAIM_OPERATIONS.has(e.operation)) };
  } catch {
    return null;
  }
}

/**
 * Marks an effect APPLIED (with valid evidence for that effect) and records one metadata-only
 * `adaptive_applied` activity event. `applied` says whether the effect changed status; `recorded` says
 * whether the event was stored (a failure to record is not hidden: the effect is flagged `recorded: false`
 * and the report does not count it).
 */
export async function applyEffect(
  root: string,
  decision: AdaptiveDecision,
  effect: AdaptiveEffectId,
  evidence: AdaptiveEffectEvidence,
  who: { session_id?: string | null; task_id?: string | null; agent?: string } = {},
): Promise<{ applied: boolean; recorded: boolean }> {
  if (!markApplied(decision, effect, evidence)) return { applied: false, recorded: false };
  const target = decision.effects.find((e) => e.effect === effect);
  const stored = target?.evidence;
  const event = await recordFokerActivity(root, {
    kind: 'adaptive_applied',
    ref: `${effect}:${stored?.ref ?? ''}:${evidence.before}->${evidence.after}`,
    session_id: who.session_id ?? null,
    task_id: who.task_id ?? null,
    agent: who.agent ?? 'foker',
    source: 'foker_managed',
    effect,
    operation: target?.operation ?? null,
    before: evidence.before,
    after: evidence.after,
    unit: evidence.unit,
    evidence_kind: stored?.kind ?? null,
    observed: stored?.observed ?? null,
    currency: stored?.currency ?? null,
  });
  if (target) target.recorded = event !== null;
  return { applied: true, recorded: event !== null };
}
