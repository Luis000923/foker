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
  /** Cancelled units whose work the new plan changes or asks for again: they wait for a person. */
  to_confirm: string[];
}

/**
 * What a title names, without what can change in it: the purpose of a page or the way to sign in. A joined unit
 * (ADR-078) names each of its parts.
 */
const nameOf = (title: string): string => /^(?:Ruta \S+:|Autenticación)/.exec(title)?.[0] ?? title;
export const titlesOf = (item: AutofokerItem): string[] =>
  item.joined ? item.title.split(/; (?=Modelo |Ruta \/)/) : [item.title];
const namesOf = (item: AutofokerItem): string[] => titlesOf(item).map(nameOf);

/** Quality, security, performance and delivery speak about all the work, not about one part of it. */
export const speaksOfAll = (item: AutofokerItem) => /^[QSOL]\d+$/.test(item.id);

/** Any unit that can change files of the project: a unit of the plan, a task of a person or a fix of the audit. */
const changesProject = (item: AutofokerItem): boolean =>
  item.kind !== 'approval' && (/^T\d+$/.test(item.id) || item.origin === 'user' || item.origin === 'audit');

/**
 * A review says nothing about work that finishes after it (ADR-079, rule 9). Once `unit` is done, each finished review
 * starts from zero; its ended task stays in the ledger. A paused or cancelled review is not touched. `overtaken` are
 * the reviews that have a task now: the caller must not take that task as their end.
 */
export function reopenReviews(
  items: AutofokerItem[],
  unit: AutofokerItem,
): { reopened: AutofokerItem[]; overtaken: AutofokerItem[] } {
  const reviews = changesProject(unit) ? items.filter((i) => i.origin === 'plan' && speaksOfAll(i)) : [];
  const reopened = reviews.filter((i) => i.status === 'done');
  for (const review of reopened) startAgain(review);
  return { reopened, overtaken: reviews.filter((i) => i.status !== 'done' && !!i.task_id) };
}

/** A new claim of `review` makes a new task: the count is part of the token of the claim. */
export function startAgain(review: AutofokerItem): void {
  review.status = 'pending';
  review.task_id = null;
  review.evidence_hash = null;
  delete review.evidence_stale;
  review.blocked_reason = null;
  review.next_action = null;
  review.budget_requeues = (review.budget_requeues ?? 0) + 1;
}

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
  /** The same work under another id. The checks of a unit begin with its id. */
  const sameWork = (a: AutofokerItem, b: AutofokerItem) =>
    same({ ...a, tests: a.tests.map((t) => t.replace(a.id, b.id)) }, b);
  const covers = (a: AutofokerItem, b: AutofokerItem) => {
    const files = split(b).writable.filter((p) => !p.startsWith('!'));
    if (!files.length) return a.id === b.id;
    const own = new Set(split(a).writable);
    return files.every((p) => own.has(p));
  };
  /**
   * Where the work of a stored unit is now. Ids move when the plan changes and two pages can share files, so the name
   * comes first. The files only find a unit with a new name, and then more than one can be the answer.
   */
  const names = new Set(state.items.filter((i) => i.origin === 'plan').flatMap(namesOf));
  const isNamed = (item: AutofokerItem, name: string, old: AutofokerItem) =>
    item.agent === old.agent && namesOf(item).includes(name);
  const heirsOf = (old: AutofokerItem): AutofokerItem[] => {
    const named = namesOf(old).flatMap((name) => {
      const all = plan.filter((i) => isNamed(i, name, old));
      return all.find((i) => i.id === old.id) ?? all[0] ?? [];
    });
    if (named.length) return [...new Set(named)];
    const renamed = plan.filter((i) => !namesOf(i).some((name) => names.has(name)) && covers(i, old));
    const sameId = renamed.find((i) => i.id === old.id);
    return sameId ? [sameId] : renamed;
  };
  /** Parts of a joined unit that none of its heirs has. */
  const missing = (old: AutofokerItem, heirs: AutofokerItem[]) => {
    const there = new Set(heirs.flatMap(namesOf));
    return old.joined ? namesOf(old).filter((name) => !there.has(name)) : [];
  };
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
  // What a cancelled unit does then is decided below. The performance gate has its own rule above.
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
  // A paused or cancelled unit that the new plan does not name stays, even if other work has its files: a later plan
  // could bring it back as pending. If other work has its id now, it takes a free one.
  const isStopped = (i: AutofokerItem) => i.status === 'paused' || i.status === 'cancelled';
  const unnamed = (i: AutofokerItem) => namesOf(i).filter((name) => !plan.some((p) => isNamed(p, name, i)));
  const gone = state.items.filter((i) => i.origin === 'plan' && isStopped(i) && unnamed(i).length > 0);
  const moved = new Map<string, string>();
  let last = Math.max(
    0,
    ...[...plan, ...state.items].flatMap((i) => (/^T\d+$/.test(i.id) ? [Number(i.id.slice(1))] : [])),
  );
  // The plan has some parts of a joined unit: only the others stay, as a unit that never began.
  const partly = new Map(
    gone
      .map((i) => [i.id, unnamed(i)] as const)
      .filter(([id, lost]) => {
        const old = previous.get(id) as AutofokerItem;
        return lost.length < namesOf(old).length;
      }),
  );
  for (const i of gone)
    if (planIds.has(i.id) || partly.has(i.id)) moved.set(i.id, `T${String(++last).padStart(2, '0')}`);
  const goneIds = new Set(gone.map((i) => i.id));
  const busy = state.items
    .filter(
      (i) =>
        i.origin === 'plan' &&
        isBusy(i) &&
        (!goneIds.has(i.id) || heirsOf(i).length > 0) &&
        (!planIds.has(i.id) || starts(i.id)),
    )
    .map((i) => i.id);

  const toConfirm: string[] = [];
  /**
   * Foker never cancels a unit by itself (it only cancels its tasks), so a cancelled one is a decision that no plan can
   * undo. The same work stays cancelled, whatever its id. Work that changed, or that comes back after a plan without it,
   * could be wanted again: only a person knows, so it waits in a pause.
   */
  const afterCancel = (cancelled: AutofokerItem, item: AutofokerItem, deps: string[]): AutofokerItem => {
    const old = previous.get(item.id);
    const requeues = Math.max((old?.budget_requeues ?? 0) + (old?.task_id ? 1 : 0), cancelled.budget_requeues ?? 0);
    const count = requeues ? { budget_requeues: requeues } : {};
    const returns = /^T\d+$/.test(cancelled.id) && !state.items.some((i) => i.deps.includes(cancelled.id));
    const changed = returns || !sameWork(cancelled, item) || (speaksOfAll(item) && starts(item.id));
    if (!changed)
      return cancelled.id === item.id
        ? { ...cancelled, deps }
        : { ...cancelled, ...count, id: item.id, tests: item.tests, deps };
    toConfirm.push(item.id);
    return {
      ...item,
      ...count,
      deps,
      status: 'paused',
      paused_from: 'pending',
      blocked_reason: msg('replan.cancelledWork'),
      next_action: `foker autofoker unpause ${item.id}`,
      stop: cancelled.stop ?? { cause: 'unconfirmed_request', actor: 'unknown', action: 'cancel', at },
    };
  };

  // 3. The graph of the new plan, with what each unit already had.
  const planned = plan
    .filter((i) => !(skipGate && i.id === PERFORMANCE_ITEM))
    .map((item): AutofokerItem => {
      const old = previous.get(item.id);
      const before = comesFrom(item);
      const extra = before.flatMap((i) => i.deps.filter((d) => apartIds.has(d)));
      const deps = [...new Set([...item.deps.filter((d) => !(noGate && d === PERFORMANCE_ITEM)), ...extra])];
      const cancelled = before.find((i) => i.status === 'cancelled' && i.id !== PERFORMANCE_ITEM);
      if (cancelled && !before.some((i) => i.status === 'paused')) return afterCancel(cancelled, item, deps);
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
  const stays = new Set(
    [...gone.filter((i) => i.status === 'paused'), ...[...planned, ...apart].filter((i) => i.status === 'paused')].map(
      (i) => i.id,
    ),
  );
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
      const parts = partly.get(i.id);
      if (id && parts) {
        const { joined, ...rest } = i;
        const lost = titlesOf(i).filter((title) => parts.includes(nameOf(title)));
        return {
          ...rest,
          id,
          title: lost.join('; '),
          // Always ids before its own, so they own no unit of a later plan (`joinedOwners`).
          ...(lost.length > 1 ? { joined: joined?.slice(0, lost.length - 1) } : {}),
          task_id: null,
          evidence_hash: null,
          next_action: i.next_action?.replace(i.id, id) ?? null,
        } as AutofokerItem;
      }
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
        if (target.status !== 'done') lost.push(...missing(target, heirs).map((part) => `${d} (${part.slice(0, 60)})`));
        return heirs.map((i) => i.id).filter((id) => id !== item.id);
      }
      const now = moved.get(d) ?? d;
      if (target && target.status !== 'cancelled' && (goneIds.has(d) || droppedIds.has(d)) && known.has(now))
        return [now];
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
  const here = new Set(planned.filter((i) => i.status !== 'cancelled').map((i) => i.id));
  return {
    items,
    kept: [...planned.filter((i) => !starts(i.id)), ...held, ...apart].map((i) => i.id),
    added: [...fresh, ...again].filter((id) => here.has(id)),
    reopened: [...fresh, ...again].filter((id) => here.has(id) && previous.get(id)?.status === 'done'),
    removed: dropped.filter((i) => !stays.has(i.id) && !goneIds.has(i.id)).map((i) => i.id),
    busy,
    to_confirm: toConfirm,
  };
}
