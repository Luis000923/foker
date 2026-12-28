import type { AutofokerItem, AutofokerState } from '@foker/schemas';
import { reopenReviews, startAgain } from './replan.js';
import { PATHS, type StateStore } from './store.js';

const OVERTAKEN = 'item.review_overtaken';

/** `unit` became done: the reviews that did not see it run again (ADR-079, rule 9). */
export async function unitDone(store: StateStore, state: AutofokerState, unit: AutofokerItem): Promise<void> {
  const { reopened, overtaken } = reopenReviews(state.items, unit);
  for (const review of reopened) await store.event('item.review_reopened', { id: review.id, by: unit.id });
  // A review that is running cannot be trusted to have seen it. The log remembers that until its task ends.
  for (const review of overtaken) await store.event(OVERTAKEN, { id: review.id, task_id: review.task_id, by: unit.id });
}

/** True when work finished while this task of a review was open: then the review starts again instead of ending. */
export async function reviewOvertaken(store: StateStore, review: AutofokerItem): Promise<boolean> {
  const events = await store.readLog<{ type: string; id?: string; task_id?: string }>(PATHS.events);
  if (!events.some((e) => e.type === OVERTAKEN && e.id === review.id && e.task_id === review.task_id)) return false;
  startAgain(review);
  await store.event('item.review_reopened', { id: review.id });
  return true;
}
