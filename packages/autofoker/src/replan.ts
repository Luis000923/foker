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

/** What a title names, without what can change in it: the purpose of a page or the way to sign in. */
const nameOf = (item: AutofokerItem) =>
  (item.joined ? null : /^(?:Ruta \S+:|Autenticación)/.exec(item.title)?.[0]) ?? item.title;

/** Quality, security, performance and delivery speak about all the work, not about one part of it. */
const speaksOfAll = (item: AutofokerItem) => /^[QSOL]\d+$/.test(item.id);

/** `liveTasks`: tasks that did not end, because a paused unit can still have one. */
export function reconcilePlan(
  state: AutofokerState,
  plan: readonly AutofokerItem[],
  protectedPaths: readonly string[],
  at: string,
  liveTasks: ReadonlySet<string> = new Set(),
): Reconciled {
  const isBusy = (i: AutofokerItem) => i.status === 'claimed' || (!!i.task_id && liveTasks.has(i.task_id));
  const previous = new Map(state.items.map((i) => [i.id, i]));
  // A claim takes the protected paths out of an older scope: that is still the same work.
  const split = (i: AutofokerItem) => splitScope(i.scope, protectedPaths);
  const same = (a: AutofokerItem, b: AutofokerItem) =>
    a.title === b.title &&
    a.agent === b.agent &&
    a.kind === b.kind &&
    JSON.stringify(a.tests) === JSON.stringify(b.tests) &&
    JSON.stringify(split(a)) === JSON.stringify(split(b));
  const covers = (a: AutofokerItem, b: AutofokerItem) => {
    const files = split(b).writable.filter((p) => !p.startsWith('!'));
    if (!files.length) return a.id === b.id;
    const own = new Set(split(a).writable);
    return files.every((p) => own.has(p));
  };
  const shares = (a: AutofokerItem, b: AutofokerItem) => {
    const own = new Set(split(a).writable);
    return split(b).writable.some((p) => own.has(p));
  };
  /**
   * Where the work of a stored unit is now. Ids move when the plan changes and two pages can share files, so the name
   * comes first. The files only find a unit with a new name, and then more than one can be the answer.
   */
  const names = new Set(state.items.filter((i) => i.origin === 'plan').map(nameOf));
  const heirsOf = (old: AutofokerItem): AutofokerItem[] => {
    const named = plan.find((i) => nameOf(i) === nameOf(old) && i.agent === old.agent);
    if (named) return [named];
    // A joined unit (ADR-078) that the new plan cuts again goes on in all its parts.
    const parts = plan.filter(
      (i) => old.joined && !names.has(nameOf(i)) && shares(i, old) && (i.joined || old.title.includes(nameOf(i))),
    );
    if (parts.length) return parts;
    const renamed = plan.filter((i) => !names.has(nameOf(i)) && covers(i, old));
    const sameId = renamed.find((i) => i.id === old.id);
    return sameId ? [sameId] : renamed;
  };
  /** Planned works in some units. Pages can share files, so the files do not tell that one is missing. */
  const works = (units: AutofokerItem[]) => units.reduce((n, i) => n + 1 + (i.joined?.length ?? 0), 0);
  const comesFrom = (item: AutofokerItem) =>
    state.items.filter((i) => i.origin === 'plan' && heirsOf(i).some((h) => h.id === item.id));

  const planIds = new Set(plan.map((i) => i.id));
  const dropped = state.items.filter((i) => i.origin === 'plan' && !planIds.has(i.id));
  const droppedIds = new Set(dropped.map((i) => i.id));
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
  // Work cancelled so that the plan could change is work again. The performance gate has its own rule above.
  const settled = (i: AutofokerItem) =>
    i.status === 'done' || isBusy(i) || (i.status === 'cancelled' && i.id !== PERFORMANCE_ITEM);
  for (const item of plan) {
    const old = previous.get(item.id);
    if (!old || fresh.has(item.id) || !settled(old)) continue;
    const onChanged = item.deps.some((d) => fresh.has(d));
    // What it looked at is gone, starts again, or was never there for it.
    const all =
      speaksOfAll(item) &&
      (item.deps.some(
        (d) =>
          again.has(d) || (d !== PERFORMANCE_ITEM && previous.get(d)?.status !== 'cancelled' && !old.deps.includes(d)),
      ) ||
        old.deps.some((d) => droppedIds.has(d)));
    if (onChanged || all) again.add(item.id);
  }
  const starts = (id: string) => fresh.has(id) || again.has(id);
  // A paused unit that the new plan has nowhere stays: a later plan could bring it back as pending. If other work has
  // its id now, it takes a free one.
  const gone = state.items.filter((i) => i.origin === 'plan' && i.status === 'paused' && !heirsOf(i).length);
  const moved = new Map<string, string>();
  let last = Math.max(
    0,
    ...[...plan, ...state.items].flatMap((i) => (/^T\d+$/.test(i.id) ? [Number(i.id.slice(1))] : [])),
  );
  for (const i of gone) if (planIds.has(i.id)) moved.set(i.id, `T${String(++last).padStart(2, '0')}`);
  const goneIds = new Set(gone.map((i) => i.id));
  const busy = state.items
    .filter((i) => i.origin === 'plan' && isBusy(i) && !goneIds.has(i.id) && (!planIds.has(i.id) || starts(i.id)))
    .map((i) => i.id);

  // 3. The graph of the new plan, with what each unit already had.
  const planned = plan
    .filter((i) => !(skipGate && i.id === PERFORMANCE_ITEM))
    .map((item): AutofokerItem => {
      const old = previous.get(item.id);
      const before = comesFrom(item);
      const extra = before.flatMap((i) => i.deps.filter((d) => apartIds.has(d)));
      const deps = [...new Set([...item.deps.filter((d) => !(noGate && d === PERFORMANCE_ITEM)), ...extra])];
      if (old && !starts(item.id)) return { ...old, deps };
      // A new plan changes the work, not the decision to stop it, even when the work has another id now.
      const stopped = before.find((i) => i.status === 'paused');
      // The token of a claim holds the id and this count: the ended task of the old unit must not come back.
      const requeues = (old?.budget_requeues ?? 0) + (old?.task_id ? 1 : 0);
      const next = { ...item, deps, ...(requeues ? { budget_requeues: requeues } : {}) };
      if (!stopped) return next;
      return {
        ...next,
        status: 'paused',
        paused_from: 'pending',
        next_action: stopped.next_action?.replace(stopped.id, item.id) ?? null,
        ...(stopped.stop ? { stop: stopped.stop } : {}),
      };
    });

  // 4. What a paused item waits for stays too, unless the plan has it: without it the item would be ready too soon, or
  // never.
  const planById = new Map(planned.map((i) => [i.id, i]));
  const stays = new Set([...gone, ...[...planned, ...apart].filter((i) => i.status === 'paused')].map((i) => i.id));
  // A Set also visits what is added while it is walked.
  for (const id of stays)
    for (const dep of ((goneIds.has(id) ? undefined : planById.get(id)) ?? previous.get(id))?.deps ?? []) {
      const target = previous.get(dep);
      if (target && droppedIds.has(dep) && !heirsOf(target).length) stays.add(dep);
    }
  const held = state.items
    .filter((i) => goneIds.has(i.id) || (droppedIds.has(i.id) && stays.has(i.id)))
    .map((i): AutofokerItem => {
      const id = moved.get(i.id);
      return id ? { ...i, id, next_action: i.next_action?.replace(i.id, id) ?? null } : i;
    });
  const known = new Set([...planned, ...held, ...apart].map((i) => i.id));

  /** Dependencies of an item that the plan does not write, pointed at where that work is now. */
  const follow = (item: AutofokerItem): AutofokerItem => {
    const lost: string[] = [];
    const deps = item.deps.flatMap((d) => {
      const target = previous.get(d);
      if (target && target.origin !== 'plan' && known.has(d)) return [d];
      const heirs = (target ? heirsOf(target) : []).filter((i) => known.has(i.id));
      const name = target ? `${d} (${target.title.slice(0, 60)})` : d;
      if (target && heirs.length) {
        if (target.joined && target.status !== 'done' && works(heirs) < works([target])) lost.push(name);
        return heirs.map((i) => i.id).filter((id) => id !== item.id);
      }
      const now = moved.get(d) ?? d;
      if (target && (goneIds.has(d) || droppedIds.has(d)) && known.has(now)) return [now];
      // Work that was verified before it left the plan is a condition already met.
      if (target?.status !== 'done') lost.push(name);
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
