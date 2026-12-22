import type { Diagnosis } from '@foker/engine';
import { recordFokerActivity } from './activity-hook.js';
import { bindingUtilization, protectedShareReserve } from './adaptive.js';
import { openBudget } from './project.js';
import { activityKey, readActivity } from './waste.js';

/** Fields of a diagnosis the recovery guard reads; a full `Diagnosis` satisfies it. */
export type RecoveryDiagnosis = Pick<Diagnosis, 'task_id' | 'fingerprint'> & {
  /** Cause digest without the attempt number (engines that predate it: the fingerprint is used). */
  failure_key?: string;
  blockers: { estimated_cost?: { tokens_estimate: number; deterministic: boolean } }[];
};

export interface RecoveryGate {
  /** false: the retry is advised against (same failure, QA reserve, unreadable data); advice, not a lock. */
  allowed: boolean;
  reason: 'new_information' | 'same_fingerprint' | 'qa_reserve' | 'budget_unreadable' | 'history_unreadable';
  task_id: string;
  fingerprint: string;
  /** Model tokens the recovery is expected to need; 0 when Foker runs it deterministically. */
  tokens_estimate: number;
  /**
   * foker_managed: Foker runs it locally at 0 model tokens. advisory: an external agent or provider would do
   * the work, so the figure is a recommendation and Foker cannot observe the real spend.
   */
  accounting: 'foker_managed' | 'advisory';
  /** true when this call wrote an activity record (a repeated refusal is recorded once). */
  recorded: boolean;
}

const keyOf = (d: RecoveryDiagnosis) => d.failure_key ?? d.fingerprint;
const hashOf = (key: string) => key.slice(0, 32);
const attemptRef = (d: RecoveryDiagnosis, attempt?: number) =>
  `recovery:${d.task_id}:${keyOf(d)}${attempt === undefined ? '' : `:attempt=${attempt}`}`;
const refusalRef = (d: RecoveryDiagnosis, reason: string) => `recovery_refused:${reason}:${d.task_id}:${keyOf(d)}`;

/** Model tokens a diagnosis expects; missing `estimated_cost` (older engines) counts as 0. */
export function recoveryEstimate(d: RecoveryDiagnosis): number {
  return d.blockers.reduce((n, b) => n + Math.max(0, Math.floor(b.estimated_cost?.tokens_estimate ?? 0)), 0);
}

/**
 * Guards one recovery or retry of a task (issue #26). The failure key (cause without the attempt number) is the "same information" test:
 * a second attempt with the failure key of a previous one is refused, and the refusal is recorded once.
 * A new key is allowed and its estimated cost is recorded as one activity event: Foker-managed with 0
 * tokens when it is deterministic, advisory (source `external_unobservable`) when a model would do the work.
 * An advisory recovery never draws from the protected testing/review shares: it is deferred when the estimate
 * does not fit in what is left after them. Nothing here is ever counted as a saving.
 *
 * With `attempt` (the task's attempt number), looking again within the same attempt is an observation, not a
 * retry: it returns the recorded decision and writes nothing. Only a later attempt with the same failure key is
 * refused. The budget is re-read on every call. The gate is advice for the agent and the budget report (it
 * blocks nothing by itself); the hard limits are the engine's
 * (`max_attempts`, `MAX_RECOVERY_ATTEMPTS`, cycle detection), which no agent can bypass.
 */
export async function guardRecovery(
  root: string,
  diagnosis: RecoveryDiagnosis,
  options: { session_id?: string | null; clock?: () => number; peek?: boolean; attempt?: number } = {},
): Promise<RecoveryGate> {
  const tokens = recoveryEstimate(diagnosis);
  const base = {
    task_id: diagnosis.task_id,
    fingerprint: diagnosis.fingerprint,
    tokens_estimate: tokens,
    accounting: tokens > 0 ? ('advisory' as const) : ('foker_managed' as const),
  };
  const hash = hashOf(keyOf(diagnosis));
  // Without the history the "already tried" test is unknown: keep the retry deferred (nothing is recorded).
  const events = await readActivity(root).catch(() => null);
  if (!events) return { ...base, allowed: false, reason: 'history_unreadable', recorded: false };
  const sameTask = events.filter((e) => e.task_id === diagnosis.task_id && e.content_hash === hash);
  const current = activityKey(`reconciled:${attemptRef(diagnosis, options.attempt)}`);
  // Already allowed for this very attempt: an observation, not a retry (the budget is still checked below).
  const observed = options.attempt !== undefined && sameTask.some((e) => e.key === current);
  // An allowed attempt recorded earlier (another attempt number, or one recorded without it) with this fingerprint:
  // trying again brings no new information. Refusals are recorded with outcome `fail`.
  const tried = sameTask.some(
    (e) => e.kind === 'reconciled' && e.outcome === 'ok' && (options.attempt === undefined || e.key !== current),
  );
  const record = async (ref: string, outcome: 'ok' | 'fail') =>
    options.peek
      ? false
      : (await recordFokerActivity(
          root,
          {
            kind: 'reconciled',
            ref,
            task_id: diagnosis.task_id,
            session_id: options.session_id ?? null,
            content_hash: hash,
            tokens,
            outcome,
            source: base.accounting === 'advisory' ? 'external_unobservable' : 'foker_managed',
          },
          options.clock ? { clock: options.clock } : {},
        )) !== null;
  const refuse = async (reason: 'same_fingerprint' | 'qa_reserve' | 'budget_unreadable'): Promise<RecoveryGate> => {
    const ref = refusalRef(diagnosis, reason);
    const already = sameTask.some((e) => e.key === activityKey(`reconciled:${ref}`));
    return { ...base, allowed: false, reason, recorded: already ? false : await record(ref, 'fail') };
  };
  if (tried && !observed) return refuse('same_fingerprint');
  if (tokens > 0) {
    const fit = await fitAfterProtectedShares(root, tokens, options.session_id ?? null, options.clock);
    if (fit === 'exceeds') return refuse('qa_reserve');
    // A configured budget that cannot be read could hide a protected share: keep the retry deferred.
    if (fit === 'unreadable') return refuse('budget_unreadable');
  }
  return {
    ...base,
    allowed: true,
    reason: 'new_information',
    recorded: observed ? false : await record(attemptRef(diagnosis, options.attempt), 'ok'),
  };
}

/**
 * Whether the estimate fits in the binding scope after the protected testing/review shares. No budget, or a
 * budget switched off or without a limit, fits; a budget that exists but cannot be read is `unreadable`.
 */
async function fitAfterProtectedShares(
  root: string,
  tokens: number,
  session: string | null,
  clock?: () => number,
): Promise<'fits' | 'exceeds' | 'unreadable'> {
  try {
    const { ledger } = await openBudget(root, clock ? { clock } : {});
    const snap = await ledger.coherentSnapshot();
    // No coherent snapshot (the ledger is being compacted): the reserve is unknown, so nothing is advised.
    if (!snap) return 'unreadable';
    if (snap.state.mode === 'off') return 'fits';
    const scopes = session ? ['project', `session:${session}`] : ['project'];
    const binding = bindingUtilization(ledger, snap.state, snap.totals, scopes);
    if (binding.remaining === null) return 'fits';
    const reserve = protectedShareReserve(ledger, snap.state, snap.totals, binding.scope);
    return tokens > Math.max(0, binding.remaining - reserve) ? 'exceeds' : 'fits';
  } catch {
    return 'unreadable';
  }
}
