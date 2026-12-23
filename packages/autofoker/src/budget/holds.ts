import { FokerError, TaskStore } from '@foker/engine';
import type { BudgetState, Reservation } from './types.js';

const CLAIM = /^claim-(tsk_[0-9A-HJKMNP-TV-Z]{26})$/;

export interface OpenHold {
  operation_id: string;
  /** Tokens still held: reserved minus reported. */
  tokens: number;
  /** `reconcile` when the normal settlement closes it, `release` when only a person may. */
  action: 'reconcile' | 'release';
}

/**
 * Holds a person (or `reconcile`) may want to close. Nothing is released here: a task that was cancelled, or
 * whose record is missing, does not prove that its agent stopped, and complete usage events do not prove that
 * all usage was reported. Task records are read with `inspect`, which takes no lock and never changes state.
 */
export async function openHolds(root: string, state: BudgetState): Promise<OpenHold[]> {
  const tasks = new TaskStore(root);
  const out: OpenHold[] = [];
  const action = async (r: Reservation): Promise<OpenHold['action'] | null> => {
    if (r.status === 'pending_reconciliation') return 'release';
    const taskId = CLAIM.exec(r.operation_id)?.[1];
    if (r.status !== 'active' || !taskId) return null;
    try {
      const { state: task } = await tasks.inspect(taskId);
      if (task === 'COMPLETED' || task === 'FAILED')
        return r.consumed_tokens > 0 && !r.consumed_unknown ? 'reconcile' : 'release';
      return task === 'CANCELLED' ? 'release' : null;
    } catch (error) {
      return error instanceof FokerError && error.code === 'FKR-TSK-001' ? 'release' : null;
    }
  };
  for (const r of Object.values(state.reservations)) {
    const tokens = Math.max(0, r.tokens - r.consumed_tokens);
    const found = tokens > 0 ? await action(r) : null;
    if (found) out.push({ operation_id: r.operation_id, tokens, action: found });
  }
  return out.sort((a, b) => b.tokens - a.tokens || (a.operation_id < b.operation_id ? -1 : 1));
}
