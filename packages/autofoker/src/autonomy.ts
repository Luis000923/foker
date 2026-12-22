/**
 * Intelligent continuity (issues #19/#20/#24/#26): what a person still has to decide, what keeps going without
 * them, and why. Everything here is READ-ONLY and derived from the backlog (state.json), the task ledger and the
 * deterministic diagnosis of the resolve engine. Nothing is approved, unblocked, cancelled, released or resumed:
 * the backlog is never rewritten and a CANCELLED task stays paused until a person decides.
 */
import {
  type BundleProposal,
  type Diagnosis,
  diagnoseTask,
  proposeGrantBundle,
  type ResolveOptions,
  TaskStore,
  type TrustPreflight,
  trustPreflight,
} from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import { openBudget } from './budget/project.js';
import { guardRecovery, recoveryEstimate } from './budget/recovery.js';
import { latestCheckpoint } from './checkpoint.js';
import { msg } from './messages.js';
import { sanitizeText } from './protect.js';
import { cancellationStop, type StopCause } from './stop.js';
import { StateStore } from './store.js';
import {
  budgetRequeueCheck,
  computePhase,
  heldByUncommitted,
  nextItems,
  shortTitle,
  taskDescription,
  uncommittedSecretWork,
  type WaitingEntry,
  waitingItems,
} from './workflow.js';

export type PendingCategory = 'trust' | 'approval' | 'unblock' | 'budget' | 'router' | 'commit';
export type Authority = 'human' | 'grant' | 'agent' | 'foker';

export interface BlockedEntry {
  id: string;
  title: string;
  task_id: string | null;
  category: PendingCategory;
  /** Stable cause code (resolve engine `root_cause`, or a local code for budget/router holds). */
  cause: string;
  /** Who can lift it. `grant` and `foker` need no person. */
  who: Authority;
  risk: 'low' | 'medium' | 'high' | 'critical' | null;
  reversible: boolean | null;
  /** Exact command for the next actor, or null when only waiting helps. */
  command: string | null;
  /** Command that only works after `command` (e.g. unblock after the person trusts), or null. */
  after: string | null;
  /** A manual change only the person can make before `command` (e.g. edit a secret file), or null. */
  first: string | null;
  evidence: string[];
  /** Model tokens a recovery is expected to need; 0 when Foker runs it deterministically. */
  tokens_estimate: number;
  /** foker_managed: runs locally at 0 model tokens. advisory: an external agent or provider would do the work. */
  accounting: 'foker_managed' | 'advisory';
  /** true when the backlog still says `claimed` but the ledger already shows the block: run reconcile. */
  reconcile_needed: boolean;
  detail: string | null;
}

export interface PendingDecision {
  /** Dedupe key: one decision per command. */
  key: string;
  category: PendingCategory;
  /** Exact command the PERSON runs; null when the only option is to wait or edit configuration. */
  command: string | null;
  items: string[];
  tasks: string[];
  /** Planned items (not started) the same decision also preauthorizes, path by path (approval bundles only). */
  planned?: string[];
  /** Manual changes only the person can make before running `command`. */
  first?: string[];
}

export interface AutonomyStatus {
  schema: 'foker.autonomy/1';
  mode: string;
  phase: string;
  state: 'done' | 'working' | 'continuing_with_pending' | 'waiting_for_person' | 'idle';
  /** Independent work that continues without any person: ready to claim plus already claimed. */
  continues: {
    ready: string[];
    running: string[];
    held: { id: string; conflicts_with: string }[];
    /** Ready items that claim refuses in this worktree because uncommitted files lie outside their scope. With
     * owners, that is blocked, unvalidated work: they go on in another worktree or once a person resolves the
     * owners. Without owners, finished work is uncommitted: commit it before claiming. */
    elsewhere: { id: string; owners: string[]; files: number }[];
  };
  blocked: BlockedEntry[];
  waiting: WaitingEntry[];
  /** Stopped items that never resume alone, with why and by whom (never "the person" for an agent's decision). */
  paused: { id: string; command: string; cause: StopCause; actor: string }[];
  /** Blockers that Foker resolves by itself (pre-authorization or deterministic recovery). */
  auto_resolvable: string[];
  pending: PendingDecision[];
  bundle: BundleProposal | null;
  trust: Pick<TrustPreflight, 'state' | 'trust_status' | 'fix' | 'human_required'>;
  /** What happens if the person does not act now. */
  if_wait: { continue: number; blocked: number; waiting: number };
  recovery_cost: { foker_managed_tokens: 0; advisory_tokens: number; advisory_items: string[] };
  checkpoint: { id: string; seq: number; created_at: string } | null;
}

export interface AutonomyOptions extends ResolveOptions {
  trustBaseDir?: string;
}

const short = (text: string) => shortTitle(text);

/** Ids of items that cannot progress without a person or a retry: blocked, failed or paused. */
function stoppedIds(items: AutofokerItem[], ledgerBlocked: Set<string>): Set<string> {
  return new Set(
    items
      .filter(
        (i) => i.status === 'blocked' || i.status === 'failed' || i.status === 'paused' || ledgerBlocked.has(i.id),
      )
      .map((i) => i.id),
  );
}

const highest = (diagnosis: Diagnosis | null): BlockedEntry['risk'] => {
  const order = ['low', 'medium', 'high', 'critical'] as const;
  const risks = diagnosis?.blockers.map((b) => order.indexOf(b.risk)) ?? [];
  return risks.length ? (order[Math.max(...risks)] ?? null) : null;
};

const authorityOf = (d: Diagnosis | null): Authority => {
  if (!d) return 'human';
  if (d.resolution === 'auto' || d.recovery?.executor === 'engine') return 'foker';
  const rank: Authority[] = ['foker', 'grant', 'agent', 'human'];
  const worst = d.blockers.reduce((n, b) => Math.max(n, rank.indexOf(b.authority)), 0);
  return d.resolution === 'agent' && worst < rank.indexOf('human') ? 'agent' : (rank[worst] ?? 'human');
};

/** The person's manual step before the command (secret files); sanitized again before it is shown. */
const firstStep = (d: Diagnosis | null): string | null => {
  const action = d?.blockers.find((b) => b.kind === 'secret_file_fix' && b.authority === 'human')?.action;
  return action ? sanitizeText(action, 400) : null;
};

const commandOf = (d: Diagnosis | null): string | null => {
  const next = d?.next_allowed_action ?? d?.command ?? null;
  return next && next !== 'wait_for_human' && next !== 'none' ? next : null;
};

async function ledgerState(item: AutofokerItem, tasks: TaskStore): Promise<string | null> {
  if (!item.task_id || (item.status !== 'claimed' && item.status !== 'blocked')) return null;
  try {
    return (await tasks.get(item.task_id)).state;
  } catch {
    // Unknown is not "running": the item is reported as needing reconciliation.
    return 'UNKNOWN';
  }
}

/** Open budget increase requests (read-only; a missing or damaged budget reads as none). */
async function openBudgetRequests(root: string): Promise<{ id: string; scope: string }[]> {
  try {
    const { ledger } = await openBudget(root);
    const state = await ledger.loadState();
    return Object.values(state.requests)
      .filter((r) => r.status === 'open')
      .map((r) => ({ id: r.id, scope: r.scope }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

/** Items blocked before any task existed: a budget refusal/deferral or a model router hold. */
function holdCategory(reason: string | null): { category: PendingCategory; cause: string } {
  if (reason?.startsWith('Model Router:')) return { category: 'router', cause: 'router_blocked' };
  return { category: 'budget', cause: /deferr|defer|aplaz/i.test(reason ?? '') ? 'budget_deferred' : 'budget_limit' };
}

/** Whole picture of what is running, what is stopped and what a person must decide, in one pass. */
export async function autonomyStatus(root: string, options: AutonomyOptions = {}): Promise<AutonomyStatus> {
  const state = await new StateStore(root).load();
  const tasks = new TaskStore(root, options.now ? { clock: options.now } : {});
  const resolveOptions: ResolveOptions = {
    ...(options.grantsBaseDir ? { grantsBaseDir: options.grantsBaseDir } : {}),
    ...(options.authzBaseDir ? { authzBaseDir: options.authzBaseDir } : {}),
    ...(options.configPath ? { configPath: options.configPath } : {}),
    ...(options.now ? { now: options.now } : {}),
  };
  const trust = await trustPreflight(root, {
    ...(options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {}),
    ...(options.configPath ? { configPath: options.configPath } : {}),
  });
  const blocked: BlockedEntry[] = [];
  const ledgerBlocked = new Set<string>();
  const paused: AutonomyStatus['paused'] = [];

  for (const item of state.items) {
    if (item.status === 'paused')
      paused.push({
        id: item.id,
        command: `foker autofoker unpause ${item.id}`,
        // An older record without a stop never names the person.
        cause: item.stop?.cause ?? 'unconfirmed_request',
        actor: item.stop?.actor ?? 'unknown',
      });
    const ledger = await ledgerState(item, tasks);
    // A CANCELLED task is reported as paused and never resumed here; who cancelled it comes from the ledger.
    if (ledger === 'CANCELLED') {
      ledgerBlocked.add(item.id);
      const stop = await cancellationStop(tasks, item.task_id as string, new Date(0).toISOString());
      paused.push({ id: item.id, command: `foker autofoker unpause ${item.id}`, cause: stop.cause, actor: stop.actor });
      continue;
    }
    const unknown = ledger === 'UNKNOWN';
    const taskBlocked = ledger === 'AWAITING_APPROVAL' || ledger === 'BLOCKED' || unknown;
    if (item.status !== 'blocked' && !taskBlocked) continue;
    ledgerBlocked.add(item.id);
    let diagnosis: Diagnosis | null = null;
    if (item.task_id && (taskBlocked || ledger === null || item.status === 'blocked')) {
      try {
        diagnosis = await diagnoseTask(root, item.task_id, resolveOptions);
      } catch {
        diagnosis = null;
      }
    }
    const hold = item.task_id ? null : holdCategory(item.blocked_reason ?? null);
    const category: PendingCategory = hold
      ? hold.category
      : diagnosis?.state === 'BLOCKED' || ledger === 'BLOCKED'
        ? 'unblock'
        : 'approval';
    const first = diagnosis?.blockers[0];
    const tokens = diagnosis ? recoveryEstimate(diagnosis) : 0;
    const cause = unknown ? 'ledger_unreadable' : (hold?.cause ?? first?.root_cause ?? diagnosis?.reason ?? 'unknown');
    const own = hold
      ? null
      : unknown
        ? 'foker autofoker reconcile'
        : (commandOf(diagnosis) ??
          (item.task_id ? `foker task ${category === 'unblock' ? 'unblock' : 'approve'} ${item.task_id}` : null));
    // A person already raised a limit that applies enough for reconcile to re-queue the item: nothing more to
    // decide, the next step is the agent's reconcile. A raise still too small leaves the decision with the person.
    // Only the budget question (raise made and enough); a pending trust or an ended session has its own output.
    const raised =
      hold?.category === 'budget' && (await budgetRequeueCheck(root, state, item, { budgetOnly: true })) === null;
    // Pending trust comes first: an unblock before the person trusts the commands would only block again.
    const trustFirst =
      trust.human_required && (cause === 'trust_missing' || /FKR-POL-010/.test(item.blocked_reason ?? ''));
    blocked.push({
      id: item.id,
      title: short(item.title),
      task_id: item.task_id,
      category,
      cause,
      who: raised ? 'foker' : hold ? 'human' : authorityOf(diagnosis),
      risk: highest(diagnosis),
      reversible: diagnosis ? diagnosis.blockers.every((b) => b.reversible) : null,
      command: raised ? 'foker autofoker reconcile' : trustFirst ? trust.fix : own,
      after: trustFirst && own !== trust.fix ? own : null,
      first: firstStep(diagnosis),
      evidence: [...new Set(diagnosis?.blockers.flatMap((b) => b.evidence ?? []) ?? [])].slice(0, 6),
      tokens_estimate: tokens,
      accounting: tokens > 0 ? 'advisory' : 'foker_managed',
      reconcile_needed: raised || unknown || item.status !== 'blocked',
      detail: item.blocked_reason ? short(item.blocked_reason) : null,
    });
  }

  const stopped = stoppedIds(state.items, ledgerBlocked);
  const waiting = waitingItems(state.items, stopped);
  const waitingIds = new Set(waiting.map((w) => w.id));
  const next = nextItems(state, Number.POSITIVE_INFINITY);
  const candidates = next.ready.filter((i) => !waitingIds.has(i.id)).map((i) => i.id);
  const elsewhere = await heldByUncommitted(root, state, candidates);
  const ready = candidates.filter((id) => !elsewhere.some((e) => e.id === id));
  // A claimed item whose task already settled (completed or failed) is not running: the agent's reconcile records it.
  const settled = new Set<string>();
  for (const item of state.items)
    if (item.status === 'claimed' && !ledgerBlocked.has(item.id)) {
      const ledger = await ledgerState(item, tasks);
      if (ledger === 'COMPLETED' || ledger === 'FAILED') settled.add(item.id);
    }
  const running = state.items
    .filter((i) => i.status === 'claimed' && !ledgerBlocked.has(i.id) && !settled.has(i.id))
    .map((i) => i.id);

  const requests = await openBudgetRequests(root);
  // The person reviewing pending approvals may also decide, in the same review, on planned work: exact declared
  // paths only, one entry and one use per item, reserved for the task begun for it. Never proposed when no
  // approval is pending.
  const planned = state.items
    .filter((i) => i.kind !== 'approval' && i.status === 'pending' && !i.task_id && i.scope.length)
    .map((i) => ({ item_id: i.id, paths: [...i.scope], description: taskDescription(i) }));
  const bundle = await proposeGrantBundle(root, resolveOptions, planned).catch(() => null);
  const taskItem = new Map(blocked.filter((b) => b.task_id).map((b) => [b.task_id as string, b.id]));
  const bundled = new Set((bundle?.entries ?? []).flatMap((e) => e.tasks));
  const pending = groupPending(blocked, { trust, bundle, bundled, taskItem, requests, state });
  // Finished work an agent may not commit (secret files) waits for the person: never reported as "nothing to do".
  // An error leaves it unknown: the run is then never reported as done.
  const secretCheck = await uncommittedSecretWork(root, state, tasks).then(
    (work) => ({ work, known: true }),
    () => ({ work: null, known: false }),
  );
  const secretWork = secretCheck.work;
  if (secretWork)
    pending.push({
      key: `commit:${secretWork.command}`,
      category: 'commit',
      command: secretWork.command,
      items: secretWork.items,
      tasks: [],
    });
  const auto = [...blocked.filter((b) => b.who === 'foker' || b.who === 'grant').map((b) => b.id), ...settled];
  const independent = ready.length + running.length;
  const phase = computePhase(state.items);
  const humanPending = pending.length > 0;
  const checkpoint = await latestCheckpoint(root).catch(() => null);
  const advisory = blocked.filter((b) => b.accounting === 'advisory');
  return {
    schema: 'foker.autonomy/1',
    mode: state.mode,
    phase,
    // Done only when the person owes nothing either (a finished item can still wait on the person's commit).
    state:
      phase === 'done' && !humanPending && secretCheck.known
        ? 'done'
        : humanPending && independent > 0
          ? 'continuing_with_pending'
          : humanPending
            ? 'waiting_for_person'
            : independent > 0
              ? 'working'
              : 'idle',
    continues: { ready, running, held: next.held, elsewhere },
    blocked,
    waiting,
    paused: dedupePaused(paused),
    auto_resolvable: auto,
    pending,
    bundle,
    trust: {
      state: trust.state,
      trust_status: trust.trust_status,
      fix: trust.fix,
      human_required: trust.human_required,
    },
    if_wait: { continue: independent, blocked: blocked.length, waiting: waiting.length },
    recovery_cost: {
      foker_managed_tokens: 0,
      advisory_tokens: advisory.reduce((n, b) => n + b.tokens_estimate, 0),
      advisory_items: advisory.map((b) => b.id),
    },
    checkpoint: checkpoint ? { id: checkpoint.id, seq: checkpoint.seq, created_at: checkpoint.created_at } : null,
  };
}

const PAUSE_ORDER: StopCause[] = [
  'person_request',
  'agent_cancel',
  'unconfirmed_request',
  'interrupted',
  'security_policy',
  'budget',
];
const dedupePaused = (list: AutonomyStatus['paused']) => [...new Map(list.map((p) => [p.id, p])).values()];

/**
 * One decision per command: a single `foker trust`, one bundle for every approval a grant can cover, one unblock
 * or approval per remaining task, one budget decision per open request. Identical commands merge their items.
 */
function groupPending(
  blocked: BlockedEntry[],
  ctx: {
    trust: TrustPreflight;
    bundle: BundleProposal | null;
    bundled: Set<string>;
    taskItem: Map<string, string>;
    requests: { id: string; scope: string }[];
    state: { items: AutofokerItem[] };
  },
): PendingDecision[] {
  const byKey = new Map<string, PendingDecision>();
  const add = (
    category: PendingCategory,
    command: string | null,
    item: string | null,
    task: string | null,
    first: string | null = null,
  ) => {
    const key = `${category}:${command ?? '-'}`;
    const entry: PendingDecision = byKey.get(key) ?? { key, category, command, items: [], tasks: [] };
    if (item && !entry.items.includes(item)) entry.items.push(item);
    if (task && !entry.tasks.includes(task)) entry.tasks.push(task);
    if (first && !entry.first?.includes(first)) entry.first = [...(entry.first ?? []), first];
    byKey.set(key, entry);
  };
  const active = ctx.state.items.filter((i) => i.status === 'claimed' || i.status === 'blocked').map((i) => i.id);
  if (ctx.trust.human_required) for (const id of active) add('trust', ctx.trust.fix, id, null);
  if (ctx.trust.human_required && !active.length) add('trust', ctx.trust.fix, null, null);
  if (ctx.bundle) {
    for (const task of ctx.bundled) add('approval', ctx.bundle.command, ctx.taskItem.get(task) ?? null, task);
    const ahead = [...new Set(ctx.bundle.entries.flatMap((e) => (e.item ? [e.item.id] : [])))].sort();
    const entry = byKey.get(`approval:${ctx.bundle.command}`);
    if (entry && ahead.length) entry.planned = ahead;
  }
  for (const b of blocked) {
    if (b.who === 'foker' || b.who === 'grant' || b.who === 'agent') continue;
    if (b.task_id && ctx.bundled.has(b.task_id)) continue;
    if (b.category === 'budget') {
      // Only an unambiguous request is named: with several open requests the person inspects them first.
      const open = ctx.requests.length === 1 ? ctx.requests[0] : undefined;
      add(
        'budget',
        open
          ? `foker budget approve ${open.id}`
          : ctx.requests.length > 1
            ? 'foker budget status'
            : 'foker budget request --scope project --increase <tokens> --reason <why>',
        b.id,
        null,
      );
    } else if (b.category === 'router') add('router', 'foker autofoker route', b.id, null);
    else add(b.category, b.after ?? b.command, b.id, b.task_id, b.first);
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export interface AutonomyExplain {
  schema: 'foker.autonomy.explain/1';
  id: string;
  title: string;
  task_id: string | null;
  status: string;
  /** null when the item is not stopped. */
  blocked: BlockedEntry | null;
  waiting: WaitingEntry | null;
  safe_alternatives: string[];
  recoveries: { case: string; status: string; reason: string; command: string | null }[];
  /** Would a new recovery attempt be accepted right now (read-only check of the retry guard)? */
  retry: { allowed: boolean; reason: string } | null;
  /** Items that stay held back if this one stays stopped. */
  holds_back: string[];
  if_wait: AutonomyStatus['if_wait'];
}

/** Explains one item or task id: cause, evidence, who must act, exact command and what waiting does. */
export async function explainAutonomy(
  root: string,
  ref: string,
  options: AutonomyOptions = {},
): Promise<AutonomyExplain | null> {
  const state = await new StateStore(root).load();
  const item = state.items.find((i) => i.id === ref || i.task_id === ref);
  if (!item) return null;
  const status = await autonomyStatus(root, options);
  const blocked = status.blocked.find((b) => b.id === item.id) ?? null;
  const waiting = status.waiting.find((w) => w.id === item.id) ?? null;
  let diagnosis: Diagnosis | null = null;
  if (blocked?.task_id) {
    diagnosis = await diagnoseTask(root, blocked.task_id, {
      ...(options.grantsBaseDir ? { grantsBaseDir: options.grantsBaseDir } : {}),
      ...(options.authzBaseDir ? { authzBaseDir: options.authzBaseDir } : {}),
      ...(options.configPath ? { configPath: options.configPath } : {}),
      ...(options.now ? { now: options.now } : {}),
    }).catch(() => null);
  }
  const retry =
    diagnosis && (diagnosis.resolution === 'agent' || diagnosis.recovery)
      ? await guardRecovery(root, diagnosis, { peek: true })
      : null;
  return {
    schema: 'foker.autonomy.explain/1',
    id: item.id,
    title: short(item.title),
    task_id: item.task_id,
    status: item.status,
    blocked,
    waiting,
    safe_alternatives: [...new Set(diagnosis?.blockers.flatMap((b) => b.safe_alternatives ?? []) ?? [])],
    recoveries: (diagnosis?.recoveries ?? []).map((r) => ({
      case: r.case,
      status: r.status,
      reason: r.reason,
      command: r.command,
    })),
    retry: retry ? { allowed: retry.allowed, reason: retry.reason } : null,
    holds_back: status.waiting.filter((w) => w.waits_on.includes(item.id)).map((w) => w.id),
    if_wait: status.if_wait,
  };
}

// ---- human text (es/en following `integrations.language`) ------------------------------------------------

const MAX_WAITING_LINES = 6;
const list = (ids: string[]) => (ids.length ? ids.join(', ') : '—');

export function renderAutonomyStatus(status: AutonomyStatus): string {
  const lines = [msg('autonomy.title', { phase: status.phase, mode: status.mode })];
  const independent = status.continues.ready.length + status.continues.running.length;
  lines.push(
    msg(`autonomy.state.${status.state}` as 'autonomy.state.done', {
      independent,
      pending: status.pending.length,
    }),
  );
  if (status.continues.running.length) lines.push(msg('autonomy.running', { ids: list(status.continues.running) }));
  if (status.continues.ready.length) lines.push(msg('autonomy.ready', { ids: list(status.continues.ready) }));
  for (const e of status.continues.elsewhere)
    lines.push(
      e.owners.length
        ? msg('autonomy.elsewhere', { id: e.id, owners: list(e.owners) })
        : msg('autonomy.elsewhereDirty', { id: e.id, n: e.files }),
    );
  if (status.auto_resolvable.length) lines.push(msg('autonomy.auto', { ids: list(status.auto_resolvable) }));
  if (status.waiting.length)
    lines.push(
      msg('autonomy.waitingHead', { n: status.waiting.length }),
      ...status.waiting
        .slice(0, MAX_WAITING_LINES)
        .map(
          (w) =>
            `  ${w.id} ← ${msg(`autonomy.waitReason.${w.reason}` as 'autonomy.waitReason.depends_on_blocked', { ids: list(w.waits_on) })}`,
        ),
      ...(status.waiting.length > MAX_WAITING_LINES
        ? [msg('autonomy.more', { n: status.waiting.length - MAX_WAITING_LINES })]
        : []),
    );
  if (status.pending.length) {
    lines.push(msg('autonomy.pendingHead', { n: status.pending.length }));
    status.pending.forEach((p, n) => {
      lines.push(
        `  ${n + 1}. [${msg(`autonomy.cat.${p.category}` as 'autonomy.cat.trust')}] ${p.command ?? msg('autonomy.noCommand')}`,
      );
      lines.push(`     ${msg(`autonomy.why.${p.category}` as 'autonomy.why.trust')}`);
      for (const step of p.first ?? []) lines.push(`     ${msg('autonomy.first', { step })}`);
      if (p.items.length) lines.push(`     ${msg('autonomy.affects', { ids: list(p.items) })}`);
      if (p.planned?.length) lines.push(`     ${msg('autonomy.planned', { ids: list(p.planned) })}`);
    });
    lines.push(
      msg('autonomy.ifWait', {
        continue: status.if_wait.continue,
        blocked: status.if_wait.blocked,
        waiting: status.if_wait.waiting,
      }),
    );
  } else lines.push(msg('autonomy.noPending'));
  for (const cause of PAUSE_ORDER) {
    const group = status.paused.filter((p) => p.cause === cause);
    if (!group.length) continue;
    const actors = [...new Set(group.map((p) => p.actor))].join(', ');
    lines.push(
      msg(`autonomy.paused.${cause}` as 'autonomy.paused.person_request', {
        ids: list(group.map((p) => p.id)),
        actors,
      }),
    );
  }
  if (status.recovery_cost.advisory_tokens > 0)
    lines.push(msg('autonomy.advisoryCost', { tokens: status.recovery_cost.advisory_tokens }));
  return `${lines.join('\n')}\n`;
}

export function renderAutonomyPending(status: AutonomyStatus): string {
  if (!status.pending.length) return `${msg('autonomy.noPending')}\n`;
  const lines = [msg('autonomy.pendingHead', { n: status.pending.length })];
  status.pending.forEach((p, n) => {
    lines.push(
      `${n + 1}. [${msg(`autonomy.cat.${p.category}` as 'autonomy.cat.trust')}] ${p.command ?? msg('autonomy.noCommand')}`,
    );
    lines.push(`   ${msg(`autonomy.why.${p.category}` as 'autonomy.why.trust')}`);
    for (const step of p.first ?? []) lines.push(`   ${msg('autonomy.first', { step })}`);
    if (p.items.length) lines.push(`   ${msg('autonomy.affects', { ids: list(p.items) })}`);
    if (p.planned?.length) lines.push(`   ${msg('autonomy.planned', { ids: list(p.planned) })}`);
  });
  lines.push(
    msg('autonomy.ifWait', {
      continue: status.if_wait.continue,
      blocked: status.if_wait.blocked,
      waiting: status.if_wait.waiting,
    }),
  );
  return `${lines.join('\n')}\n`;
}

export function renderAutonomyExplain(e: AutonomyExplain): string {
  const lines = [msg('autonomy.explain.head', { id: e.id, title: e.title, status: e.status })];
  if (e.waiting)
    lines.push(
      msg(`autonomy.waitReason.${e.waiting.reason}` as 'autonomy.waitReason.depends_on_blocked', {
        ids: list(e.waiting.waits_on),
      }),
    );
  const b = e.blocked;
  if (b) {
    lines.push(
      msg('autonomy.explain.cause', { cause: b.cause, who: msg(`autonomy.who.${b.who}` as 'autonomy.who.human') }),
    );
    if (b.risk)
      lines.push(
        msg('autonomy.explain.risk', {
          risk: b.risk,
          reversible: b.reversible ? msg('autonomy.yes') : msg('autonomy.no'),
        }),
      );
    if (b.evidence.length) lines.push(msg('autonomy.explain.evidence', { refs: b.evidence.join(', ') }));
    if (e.safe_alternatives.length)
      lines.push(msg('autonomy.explain.alternatives', { list: e.safe_alternatives.join(', ') }));
    lines.push(
      b.tokens_estimate > 0
        ? msg('autonomy.explain.costAdvisory', { tokens: b.tokens_estimate })
        : msg('autonomy.explain.costManaged'),
    );
    if (b.first) lines.push(msg('autonomy.first', { step: b.first }));
    lines.push(msg('autonomy.explain.next', { command: b.command ?? msg('autonomy.noCommand') }));
    if (b.after) lines.push(msg('autonomy.explain.then', { command: b.after }));
    if (b.reconcile_needed) lines.push(msg('autonomy.explain.reconcile'));
    if (e.retry && !e.retry.allowed)
      lines.push(msg(`autonomy.retry.${e.retry.reason}` as 'autonomy.retry.same_fingerprint'));
  }
  if (e.holds_back.length) lines.push(msg('autonomy.explain.holdsBack', { ids: list(e.holds_back) }));
  if (b || e.waiting)
    lines.push(
      msg('autonomy.ifWait', {
        continue: e.if_wait.continue,
        blocked: e.if_wait.blocked,
        waiting: e.if_wait.waiting,
      }),
    );
  else lines.push(msg('autonomy.explain.notStopped'));
  return `${lines.join('\n')}\n`;
}
