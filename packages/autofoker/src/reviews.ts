import type { AutofokerItem, AutofokerState } from '@foker/schemas';
import { reopenReviews, speaksOfAll, startAgain } from './replan.js';
import { PATHS, type StateStore } from './store.js';

const OVERTAKEN = 'item.review_overtaken';

/** `unit` became done: the reviews that did not see it run again (ADR-079, rule 9). */
export async function unitDone(store: StateStore, state: AutofokerState, unit: AutofokerItem): Promise<void> {
  const { reopened, overtaken } = reopenReviews(state.items, unit);
  for (const review of reopened) await store.event('item.review_reopened', { id: review.id, by: unit.id });
  // A review that is running cannot be trusted to have seen it. The log remembers that until its task ends.
  for (const review of overtaken) await store.event(OVERTAKEN, { id: review.id, task_id: review.task_id, by: unit.id });
}

/**
 * True when work finished while this task of a review was open: then the review starts again instead of ending. A log
 * that does not even have the claim of that task cannot tell, so the review starts again too.
 */
export async function reviewOvertaken(store: StateStore, review: AutofokerItem): Promise<boolean> {
  if (review.origin !== 'plan' || !speaksOfAll(review)) return false;
  const events = await store.readLog<{ type: string; id?: string; task_id?: string }>(PATHS.events);
  const about = events.filter((e) => e.id === review.id && e.task_id === review.task_id).map((e) => e.type);
  const known = about.includes('item.claimed') || about.includes('item.reopened');
  if (known && !about.includes(OVERTAKEN)) return false;
  startAgain(review);
  await store.event('item.review_reopened', { id: review.id });
  return true;
}
