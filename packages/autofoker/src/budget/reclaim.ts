import { FokerError, TaskStore } from '@foker/engine';
import type { BudgetLedger } from './ledger.js';

const ENDED: ReadonlySet<string> = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const CLAIM = /^claim-(tsk_[0-9A-HJKMNP-TV-Z]{26})$/;

/** True only when the task ledger proves the task ended or does not exist. Any other read error keeps the hold. */
async function taskEnded(tasks: TaskStore, taskId: string): Promise<boolean> {
  try {
    return ENDED.has((await tasks.get(taskId)).state);
  } catch (error) {
    return error instanceof FokerError && error.code === 'FKR-TSK-001';
  }
}

/**
 * Releases the holds of claims that are provably dead. Terminal task states have no way out, so reading them
 * before taking the ledger lock is safe; the reservation itself is re-checked under the lock.
 */
export async function reclaimDeadHolds(
  root: string,
  ledger: BudgetLedger,
): Promise<{ released: string[]; before: number; after: number }> {
  const state = await ledger.loadState();
  const tasks = new TaskStore(root);
  const dead: string[] = [];
  for (const r of Object.values(state.reservations)) {
    const taskId = CLAIM.exec(r.operation_id)?.[1];
    if (r.status !== 'active' || !taskId || !r.scopes.includes(`task:${taskId}`)) continue;
    if (await taskEnded(tasks, taskId)) dead.push(r.operation_id);
  }
  return dead.length ? ledger.settleDead(dead) : { released: [], before: 0, after: 0 };
}
