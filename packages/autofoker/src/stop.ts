import { type ActionOrigin, eventOrigin, type TaskStore } from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';

/** Why an item stopped and who caused it (declarative: it authorizes nothing). */
export type ItemStop = NonNullable<AutofokerItem['stop']>;
export type StopCause = ItemStop['cause'];

/** The cause an action origin stands for: only an interactive terminal (or a signed identity) is the person. */
export function causeOf(origin: ActionOrigin | { kind: 'system' }): StopCause {
  if (origin.kind === 'agent') return 'agent_cancel';
  if (origin.kind === 'terminal') return 'person_request';
  if (origin.kind === 'system') return 'interrupted';
  return 'unconfirmed_request';
}

/** Actor label for an origin, as shown in reports: never the OS user name for an agent. */
export function actorOf(origin: ActionOrigin, cliActor: string): string {
  return origin.kind === 'agent' ? `agent:${origin.host}` : cliActor;
}

/**
 * The stop a cancelled task stands for, read from the event that cancelled it. A task that cannot be read is
 * unconfirmed: never the person.
 */
export async function cancellationStop(tasks: TaskStore, taskId: string, at: string): Promise<ItemStop> {
  try {
    const event = await tasks.cancellation(taskId);
    if (event) {
      const origin = eventOrigin(event.actor, event.reason);
      const actor = origin.kind === 'agent' ? `agent:${origin.host}` : event.actor;
      return { cause: causeOf(origin), actor: actor.slice(0, 128), action: 'cancel', at, task_id: taskId };
    }
  } catch {
    // Unreadable ledger: fall through to unconfirmed.
  }
  return { cause: 'unconfirmed_request', actor: 'unknown', action: 'cancel', at, task_id: taskId };
}
