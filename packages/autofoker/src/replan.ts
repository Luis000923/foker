import { splitScope } from '@foker/engine';
import type { AutofokerItem, AutofokerState } from '@foker/schemas';
import { msg } from './messages.js';
import { PERFORMANCE_ITEM } from './performance-item.js';
import { topoOrder } from './planner.js';

/**
 * A new plan over a run that already exists (ADR-079). The new plan decides the graph and what has to be proven; the
 * stored state only gives what was done, stopped or asked for apart from the plan.
 */
export interface Reconciled {
  items: AutofokerItem[];
  kept: string[];
  /** Units that start from zero: new ones and `reopened` ones. */
  added: string[];
  /** Units that were done and are not any more, because their evidence does not cover the new plan. */
  reopened: string[];
  removed: string[];
  /** Units with a live task whose work the new plan changes or drops: with any of these the plan is refused. */
  busy: string[];
}

/** Quality, security, performance and delivery speak about all the work, not about one part of it. */
const speaksOfAll = (item: AutofokerItem) => /^[QSOL]\d+$/.test(item.id);

const isBusy = (item: AutofokerItem) => item.status === 'claimed' || (item.status === 'blocked' && !!item.task_id);

export function reconcilePlan(
  state: AutofokerState,
  plan: readonly AutofokerItem[],
  protectedPaths: readonly string[],
  at: string,
): Reconciled {
  const previous = new Map(state.items.map((i) => [i.id, i]));
  // A claim takes the protected paths out of an older scope: that is still the same work.
  const split = (i: AutofokerItem) => splitScope(i.scope, protectedPaths);
  const same = (a: AutofokerItem, b: AutofokerItem) =>
    a.title === b.title &&
    a.agent === b.agent &&
    a.kind === b.kind &&
    JSON.stringify(a.tests) === JSON.stringify(b.tests) &&
    JSON.stringify(split(a)) === JSON.stringify(split(b));
  /** Ids move when the plan changes, so a unit is recognised by its files. Without files only the id is left. */
  const covers = (a: AutofokerItem, b: AutofokerItem) => {
    const files = split(b).writable.filter((p) => !p.startsWith('!'));
    if (!files.length) return a.id === b.id;
    const own = new Set(split(a).writable);
    return files.every((p) => own.has(p));
  };
  const heirOf = (old: AutofokerItem) => {
    const sameId = plan.find((i) => i.id === old.id);
    return sameId && covers(sameId, old) ? sameId : plan.find((i) => covers(i, old));
  };

  const planIds = new Set(plan.map((i) => i.id));
  const dropped = state.items.filter((i) => i.origin === 'plan' && !planIds.has(i.id));
  // Requests of the person and findings of the audit do not come from the plan, so a plan cannot drop them.
  const apart = state.items.filter((i) => i.origin !== 'plan' && !planIds.has(i.id));
  const apartIds = new Set(apart.filter((i) => i.status !== 'cancelled').map((i) => i.id));

  // 1. What changed by itself.
  const fresh = new Set(plan.filter((i) => !same(previous.get(i.id) ?? ({} as AutofokerItem), i)).map((i) => i.id));
  // A run that is already done is not reopened just to add the performance gate.
  const gate = previous.get(PERFORMANCE_ITEM);
  const skipGate = !gate && state.phase === 'done' && fresh.size === 1 && fresh.has(PERFORMANCE_ITEM);
  if (skipGate) fresh.clear();
  // Nothing waits for a gate that is not there or that a person cancelled.
  const noGate = skipGate || gate?.status === 'cancelled';

  // 2. What was proven on top of it. The plan lists each unit after those it waits for.
  const again = new Set<string>();
  const live = (i: AutofokerItem) => i.status === 'done' || isBusy(i);
  for (const item of plan) {
    const old = previous.get(item.id);
    if (!old || fresh.has(item.id) || !live(old)) continue;
    const onChanged = item.deps.some((d) => fresh.has(d));
    const all = speaksOfAll(item) && (dropped.length > 0 || item.deps.some((d) => again.has(d)));
    if (onChanged || all) again.add(item.id);
  }
  const starts = (id: string) => fresh.has(id) || again.has(id);
  const busy = state.items
    .filter((i) => i.origin === 'plan' && isBusy(i) && (!planIds.has(i.id) || starts(i.id)))
    .map((i) => i.id);

  // 3. The graph of the new plan, with what each unit already had.
  const planned = plan
    .filter((i) => !(skipGate && i.id === PERFORMANCE_ITEM))
    .map((item): AutofokerItem => {
      const old = previous.get(item.id);
      const extra = old && covers(item, old) ? old.deps.filter((d) => apartIds.has(d)) : [];
      const deps = [...new Set([...item.deps.filter((d) => !(noGate && d === PERFORMANCE_ITEM)), ...extra])];
      if (old && !starts(item.id)) return { ...old, deps };
      // A new plan changes the work, not the decision to stop it, even when the work has another id now.
      const stopped =
        old?.status === 'paused' && (covers(item, old) || !heirOf(old))
          ? old
          : state.items.find((i) => i.origin === 'plan' && i.status === 'paused' && heirOf(i)?.id === item.id);
      if (!stopped) return { ...item, deps };
      return {
        ...item,
        deps,
        status: 'paused',
        paused_from: 'pending',
        next_action: stopped.next_action?.replace(stopped.id, item.id) ?? null,
        ...(stopped.stop ? { stop: stopped.stop } : {}),
      };
    });

  // 4. A paused item that the new plan drops stays: a later plan could bring it back as pending. What a paused item
  // waits for stays too: without it the item would be ready too soon, or never.
  const stays = new Set(
    [...planned, ...dropped.filter((i) => !heirOf(i)), ...apart].filter((i) => i.status === 'paused').map((i) => i.id),
  );
  const planById = new Map(planned.map((i) => [i.id, i]));
  // A Set also visits what is added while it is walked.
  for (const id of stays) for (const dep of (planById.get(id) ?? previous.get(id))?.deps ?? []) stays.add(dep);
  const held = dropped.filter((i) => stays.has(i.id));
  const known = new Set([...planned, ...held, ...apart].map((i) => i.id));

  /** Dependencies of an item that the plan does not write, pointed at where that work is now. */
  const follow = (item: AutofokerItem): AutofokerItem => {
    const lost: string[] = [];
    const deps = item.deps.flatMap((d) => {
      const target = previous.get(d);
      if (target && (target.origin !== 'plan' || !planIds.has(d)) && known.has(d)) return [d];
      const heir = target && heirOf(target);
      if (heir && known.has(heir.id)) return heir.id === item.id ? [] : [heir.id];
      // Work that was verified before it left the plan is a condition already met.
      if (target?.status !== 'done') lost.push(target ? `${d} (${target.title.slice(0, 60)})` : d);
      return [];
    });
    const next = { ...item, deps: [...new Set(deps)] };
    if (!lost.length || !['pending', 'blocked', 'failed', 'paused'].includes(item.status)) return next;
    // What it needed is gone and was never proven: only a person knows if the work still makes sense.
    const reason = msg('replan.lostDependency', { deps: lost.join(', ') }).slice(0, 500);
    if (item.status === 'paused') return { ...next, blocked_reason: reason };
    return {
      ...next,
      status: 'paused',
      paused_from: item.status as 'pending' | 'blocked' | 'failed',
      blocked_reason: reason,
      next_action: `foker autofoker unpause ${item.id}`,
      stop: { cause: 'interrupted', actor: 'foker', action: 'pause', at, task_id: item.task_id },
    };
  };

  const items = [...planned, ...held.map(follow), ...apart.map(follow)];
  topoOrder(items);
  const here = new Set(planned.map((i) => i.id));
  return {
    items,
    kept: [...planned.filter((i) => !starts(i.id)), ...held, ...apart].map((i) => i.id),
    added: [...fresh, ...again].filter((id) => here.has(id)),
    reopened: [...fresh, ...again].filter((id) => here.has(id) && previous.get(id)?.status === 'done'),
    removed: dropped.filter((i) => !stays.has(i.id)).map((i) => i.id),
    busy,
  };
}
