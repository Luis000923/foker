/**
 * Issue #26 · recovery accounting and QA reserves: protected testing/review shares hold in the adaptive claim
 * path, a retry without new information is refused once, recoveries cost what the diagnosis says, and skipped
 * work is never a saving.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approveLegacyTrust, submitTask, TaskStore } from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import {
  autonomyStatus,
  BudgetLedger,
  buildReport,
  claimItem,
  DEFAULT_ALLOCATION,
  guardRecovery,
  nextItems,
  openSession,
  readActivity,
  reconcile,
  SESSION_TTL_MS,
  StateStore,
} from '../src/index.js';
import { commitAll, planned, project } from './helpers.js';

const human = { human: true, actor: 'person' };
const LIMIT = 1_000_000;

/** Adaptive budget with a 1M ceiling; `used` tokens already spent, optionally with the phase split on. */
async function budgeted(used: number, allocation: boolean, spentInTesting = 0) {
  const env = await project();
  await planned(env.root, 'full');
  const ledger = new BudgetLedger(env.root);
  await ledger.configure(
    { mode: 'adaptive', ...(allocation ? { settings: { allocation: DEFAULT_ALLOCATION } } : {}) },
    human,
  );
  await ledger.setLimit('project', { tokens: LIMIT }, human);
  if (used - spentInTesting > 0)
    await ledger.record({ event_id: 'seed-1', agent: 'foker-dev', usage: { input: used - spentInTesting, output: 0 } });
  if (spentInTesting > 0)
    await ledger.record({
      event_id: 'seed-2',
      agent: 'foker-qa',
      phase: 'testing',
      usage: { input: spentInTesting, output: 0 },
    });
  return { env, ledger };
}

const first = async (root: string) => nextItems(await new StateStore(root).load()).ready[0]?.id as string;

describe('protected testing/review shares in the adaptive claim path', () => {
  // testing 16% + review 10% of 1M = 260k stay unused and protected; 750k used leaves 250k < 260k.
  it('defers a non-QA claim that would eat the unused protected shares, and nothing is reserved', async () => {
    const { env, ledger } = await budgeted(750_000, true);
    const id = await first(env.root);
    const brief = await claimItem(env.root, id);
    const feasibility = brief.decision.adaptive?.feasibility;
    expect(feasibility?.qa_reserve).toBeGreaterThanOrEqual(260_000);
    expect(feasibility?.available).toBe(0);
    expect(brief.decision.adaptive?.claim.allowed).toBe(false);
    expect(brief.decision.adaptive?.effects.find((e) => e.effect === 'defer_claim')?.status).toBe('APPLIED');
    const item = (await new StateStore(env.root).load()).items.find((i) => i.id === id);
    expect(item?.status).toBe('blocked');
    expect(Object.keys((await ledger.snapshot()).state.reservations)).toEqual([]);
    // A deferred claim is held back work, never a saving.
    const report = await buildReport(env.root);
    expect(report.adaptive.savings.tokens_saved).toBeNull();
    expect(report.adaptive.holds_reduced).toEqual({});
  }, 120_000);

  it('the same usage without a phase allocation is not held back: the protected shares are what protect', async () => {
    const { env, ledger } = await budgeted(750_000, false);
    const brief = await claimItem(env.root, await first(env.root));
    expect(brief.decision.adaptive?.claim.allowed ?? true).toBe(true);
    expect(Object.keys((await ledger.snapshot()).state.reservations)).toHaveLength(1);
  }, 120_000);

  it('spent testing tokens shrink the protected reserve, so the same claim goes through', async () => {
    // 100k of the 750k went to testing: only 160k of testing + 100k of review stay protected? No: 60k + 100k.
    const { env, ledger } = await budgeted(750_000, true, 100_000);
    const brief = await claimItem(env.root, await first(env.root));
    expect(brief.decision.adaptive?.feasibility?.qa_reserve).toBeLessThan(260_000);
    expect(brief.decision.adaptive?.claim.allowed ?? true).toBe(true);
    const [reservation] = Object.values((await ledger.snapshot()).state.reservations);
    expect(reservation?.tokens).toBeGreaterThan(0);
    // The reservation never reaches into what is still protected.
    const left = LIMIT - 750_000 - (reservation?.tokens ?? 0);
    expect(left).toBeGreaterThanOrEqual(brief.decision.adaptive?.feasibility?.qa_reserve ?? 0);
  }, 120_000);
});

const diagnosis = (fingerprint: string, tokens = 0, task_id = 'tsk_01MACYMZ9APG3PTHXER61V4NQC') => ({
  task_id,
  fingerprint,
  blockers: [{ estimated_cost: { tokens_estimate: tokens, deterministic: tokens === 0 } }],
});

describe('recovery gate', () => {
  it('refuses a second attempt with the same fingerprint, records the refusal once and allows new information', async () => {
    const { env } = await budgeted(0, false);
    const same = diagnosis('a'.repeat(64));
    const one = await guardRecovery(env.root, same);
    expect(one).toMatchObject({
      allowed: true,
      reason: 'new_information',
      tokens_estimate: 0,
      accounting: 'foker_managed',
    });
    const two = await guardRecovery(env.root, same);
    expect(two).toMatchObject({ allowed: false, reason: 'same_fingerprint', recorded: true });
    const three = await guardRecovery(env.root, same);
    expect(three).toMatchObject({ allowed: false, reason: 'same_fingerprint', recorded: false });
    expect((await guardRecovery(env.root, diagnosis('b'.repeat(64)))).allowed).toBe(true);
    const events = (await readActivity(env.root)).filter((e) => e.kind === 'reconciled' && e.task_id === same.task_id);
    expect(events.map((e) => e.outcome)).toEqual(['ok', 'fail', 'ok']);
    // Deterministic recovery: Foker-managed and 0 model tokens.
    expect(events.every((e) => e.source === 'foker_managed' && e.tokens === 0)).toBe(true);
  }, 60_000);

  it('with an attempt number, looking again in the same attempt only observes; a later attempt is refused', async () => {
    const { env } = await budgeted(0, false);
    const same = diagnosis('9'.repeat(64));
    const first = await guardRecovery(env.root, same, { attempt: 1 });
    expect(first).toMatchObject({ allowed: true, recorded: true });
    // A second reconcile with no agent action: same decision, nothing recorded, never a refusal.
    for (let i = 0; i < 2; i++)
      expect(await guardRecovery(env.root, same, { attempt: 1 })).toMatchObject({ allowed: true, recorded: false });
    // The budget is re-read on every look: if it becomes unreadable, even the same attempt is deferred.
    const costly = diagnosis('8'.repeat(64), 5000);
    const { env: other } = await budgeted(0, true);
    expect(await guardRecovery(other.root, costly, { attempt: 1 })).toMatchObject({ allowed: true, recorded: true });
    writeFileSync(join(other.root, '.foker/budget/state.json'), '{not json');
    expect(await guardRecovery(other.root, costly, { attempt: 1 })).toMatchObject({
      allowed: false,
      reason: 'budget_unreadable',
    });
    const later = await guardRecovery(env.root, same, { attempt: 2 });
    expect(later).toMatchObject({ allowed: false, reason: 'same_fingerprint', recorded: true });
    const events = (await readActivity(env.root)).filter((e) => e.kind === 'reconciled' && e.task_id === same.task_id);
    expect(events.map((e) => e.outcome)).toEqual(['ok', 'fail']);
  }, 60_000);

  it('peek never records; an advisory recovery is labelled external and counted as no saving', async () => {
    const { env } = await budgeted(0, false);
    const advisory = diagnosis('c'.repeat(64), 4200);
    expect(await guardRecovery(env.root, advisory, { peek: true })).toMatchObject({ allowed: true, recorded: false });
    expect((await readActivity(env.root)).filter((e) => e.kind === 'reconciled')).toEqual([]);
    const gate = await guardRecovery(env.root, advisory);
    expect(gate).toMatchObject({ allowed: true, tokens_estimate: 4200, accounting: 'advisory' });
    const [event] = (await readActivity(env.root)).filter((e) => e.kind === 'reconciled');
    expect(event).toMatchObject({ source: 'external_unobservable', tokens: 4200, tokens_saved: null });
    const report = await buildReport(env.root);
    expect(report.adaptive.savings.tokens_saved).toBeNull();
  }, 60_000);

  it('never draws from the protected testing/review shares: an advisory recovery that would is deferred', async () => {
    const { env } = await budgeted(750_000, true);
    const gate = await guardRecovery(env.root, diagnosis('d'.repeat(64), 5000));
    expect(gate).toMatchObject({ allowed: false, reason: 'qa_reserve', accounting: 'advisory' });
    // The same recovery fits when the shares are not at stake (no allocation).
    const open = await budgeted(750_000, false);
    expect((await guardRecovery(open.env.root, diagnosis('d'.repeat(64), 5000))).allowed).toBe(true);
    // A deterministic recovery costs no model tokens, so the reserve is not involved.
    expect((await guardRecovery(env.root, diagnosis('e'.repeat(64), 0))).allowed).toBe(true);
  }, 120_000);

  it('fails closed when the activity history cannot be read: deferred, nothing recorded', async () => {
    const { env } = await budgeted(0, false);
    const activity = join(env.root, '.foker/budget/activity.jsonl');
    rmSync(activity, { force: true });
    // A directory where the file should be: reading fails with EISDIR, not with a harmless ENOENT.
    mkdirSync(activity);
    const gate = await guardRecovery(env.root, diagnosis('7'.repeat(64)), { attempt: 1 });
    expect(gate).toMatchObject({ allowed: false, reason: 'history_unreadable', recorded: false });
  }, 60_000);

  it('fails closed when a configured budget cannot be read: a costly retry is deferred, a free one is not', async () => {
    const { env } = await budgeted(0, true);
    writeFileSync(join(env.root, '.foker/budget/state.json'), '{not json');
    const gate = await guardRecovery(env.root, diagnosis('f'.repeat(64), 5000));
    expect(gate).toMatchObject({ allowed: false, reason: 'budget_unreadable' });
    expect((await guardRecovery(env.root, diagnosis('a'.repeat(63) + 'b', 0))).allowed).toBe(true);
  }, 120_000);

  it('reconcile: first look allowed; looking again only observes; the same failure on a new attempt is refused once', async () => {
    const env = await project();
    env.write(
      'foker.config.yaml',
      'version: 1\nvalidation:\n  profiles:\n    default: {checks: [fails]}\n  checks:\n    fails: {run: [node, -e, "process.exit(1)"]}\n',
    );
    await planned(env.root, 'full');
    commitAll(env.root, 'failing check');
    await approveLegacyTrust(env.root, { trustBaseDir: env.trustBaseDir, approvedBy: 'test' });
    const brief = await claimItem(env.root, await first(env.root), { trustBaseDir: env.trustBaseDir });
    env.write('work.txt', 'x\n');
    expect((await submitTask(env.root, brief.task_id as string, { trustBaseDir: env.trustBaseDir })).state).toBe(
      'REJECTED',
    );
    const opts = { grantsBaseDir: env.trustBaseDir, authzBaseDir: env.trustBaseDir };
    const one = await reconcile(env.root, opts);
    expect(one.recoveries).toEqual([
      expect.objectContaining({
        task_id: brief.task_id,
        allowed: true,
        accounting: 'advisory',
        tokens_estimate: expect.any(Number),
      }),
    ]);
    expect(one.recoveries?.[0]?.tokens_estimate).toBeGreaterThan(0);
    // Reconciling again with no new attempt only observes: no refusal is invented.
    const two = await reconcile(env.root, opts);
    expect(two.recoveries?.[0]).toMatchObject({ allowed: true, reason: 'new_information' });
    // A new attempt that fails exactly the same way brings no new information: refused, recorded once.
    // The file changes, because the same content outside the scope is not evaluated again (tasks/repeat.ts).
    env.write('work.txt', 'y\n');
    expect((await submitTask(env.root, brief.task_id as string, { trustBaseDir: env.trustBaseDir })).attempt).toBe(2);
    const three = await reconcile(env.root, opts);
    expect(three.recoveries?.[0]).toMatchObject({ allowed: false, reason: 'same_fingerprint' });
    await reconcile(env.root, opts);
    const log = await new StateStore(env.root).readLog<{ type: string }>('.foker/autofoker/events.jsonl');
    expect(log.filter((e) => e.type === 'item.retry_refused')).toHaveLength(1);
    // The item stays claimed: the agent fixes and resubmits; Foker never cancels or releases it.
    expect((await new StateStore(env.root).load()).items.find((i) => i.task_id === brief.task_id)?.status).toBe(
      'claimed',
    );
  }, 120_000);
});

describe('re-queue after a human budget raise', () => {
  /** Strict 50-token budget: the first claim is refused, its task cancelled and the item blocked. */
  async function refused() {
    const env = await project();
    await planned(env.root, 'full');
    const ledger = new BudgetLedger(env.root);
    await ledger.configure({ mode: 'strict' }, human);
    await ledger.setLimit('project', { tokens: 50 }, human);
    const id = await first(env.root);
    // Asked by a CLI caller: the refusal is still Foker's own decision.
    await claimItem(env.root, id, { trustBaseDir: env.trustBaseDir, actor: 'cli:ana' });
    const item = async () => (await new StateStore(env.root).load()).items.find((i) => i.id === id) as AutofokerItem;
    const again = async () => (await reconcile(env.root, { trustBaseDir: env.trustBaseDir })).requeue ?? [];
    return { env, ledger, id, item, again };
  }

  it('only a person widening the limit re-queues the item, once, and the next claim starts a new task for it', async () => {
    const { env, ledger, id, item, again } = await refused();
    const held = await item();
    expect(held.status).toBe('blocked');
    expect(held.budget_hold?.reason).toBe(held.blocked_reason);
    // Stopped by the budget, and the ledger names Foker (not the caller) as the one who cancelled the task.
    expect(held.stop).toMatchObject({ cause: 'budget', actor: 'foker', action: 'block' });
    expect(await new TaskStore(env.root).cancellation(held.stop?.task_id as string)).toMatchObject({
      actor: 'foker',
      reason: 'cancel:budget',
    });
    expect(await again()).toEqual([{ id, requeued: false, reason: 'no_human_raise' }]);
    // An agent can never raise it; a person lowering it is no raise; a raise still too small keeps it blocked.
    await expect(
      ledger.setLimit('project', { tokens: 50_000_000 }, { human: false, actor: 'agent' }),
    ).rejects.toThrow();
    await ledger.setLimit('project', { tokens: 40 }, human);
    expect(await again()).toEqual([{ id, requeued: false, reason: 'no_human_raise' }]);
    await ledger.setLimit('project', { tokens: 45 }, human);
    expect(await again()).toEqual([{ id, requeued: false, reason: 'budget_still_short' }]);
    expect((await item()).status).toBe('blocked');
    // Still too small: the budget decision stays with the person, also with trust pending or the session ended.
    const short = await autonomyStatus(env.root, { trustBaseDir: env.trustBaseDir });
    expect(short.pending.some((p) => p.category === 'budget' && p.items.includes(id))).toBe(true);
    const noTrust = mkdtempSync(join(tmpdir(), 'autofoker-budget-no-trust-'));
    try {
      const untrusted = await autonomyStatus(env.root, { trustBaseDir: noTrust });
      expect(untrusted.pending.some((p) => p.category === 'budget' && p.items.includes(id))).toBe(true);
    } finally {
      rmSync(noTrust, { recursive: true, force: true });
    }
    // An ended session (its lease expired) does not hide the decision either.
    const opened = Date.now() - SESSION_TTL_MS - 60_000;
    await openSession(env.root, { host: 'codex', clock: () => opened });
    // The lease is inactive: reconcile reports exactly that.
    expect(await again()).toEqual([{ id, requeued: false, reason: 'session_inactive' }]);
    const ended = await autonomyStatus(env.root, { trustBaseDir: env.trustBaseDir });
    expect(ended.pending.some((p) => p.category === 'budget' && p.items.includes(id))).toBe(true);
    await openSession(env.root, { host: 'codex', takeover: true });
    await ledger.setLimit('project', { tokens: 50_000_000 }, human);
    // Raised enough: before reconcile nothing is asked of the person again; the next step is the agent's reconcile.
    const raised = await autonomyStatus(env.root, { trustBaseDir: env.trustBaseDir });
    expect(raised.pending.some((p) => p.category === 'budget')).toBe(false);
    expect(raised.blocked.find((b) => b.id === id)).toMatchObject({
      who: 'foker',
      command: 'foker autofoker reconcile',
      reconcile_needed: true,
    });
    expect(raised.auto_resolvable).toContain(id);
    expect(await again()).toEqual([{ id, requeued: true, reason: 'human_raise' }]);
    const requeued = await item();
    expect(requeued).toMatchObject({ status: 'pending', blocked_reason: null, budget_requeues: 1 });
    expect(requeued.budget_hold).toBeUndefined();
    expect(requeued.stop).toBeUndefined();
    // Idempotent: nothing more to re-queue, and the refused task is never reused.
    expect(await again()).toEqual([]);
    const cancelled = held.task_id;
    await claimItem(env.root, id, { trustBaseDir: env.trustBaseDir });
    const claimed = await item();
    expect(claimed.status).toBe('claimed');
    expect(claimed.task_id).not.toBe(cancelled);
    expect((await new TaskStore(env.root).get(claimed.task_id as string)).item_id).toBe(id);
  });

  it('a raise of a limit that does not apply to the item, or a session that ended, keeps the hold', async () => {
    const clock = Date.now();
    const { ledger, id, env } = await refused();
    // Another agent's limit: not a decision about this item.
    await ledger.setLimit('agent:someone-else', { tokens: 50_000_000 }, human);
    const quiet = async (now: number) =>
      (await reconcile(env.root, { trustBaseDir: env.trustBaseDir, clock: () => now })).requeue ?? [];
    expect(await quiet(clock)).toEqual([{ id, requeued: false, reason: 'no_human_raise' }]);
    // A session that is no longer live: a later session reconciles when it opens.
    await openSession(env.root, { host: 'codex', clock: () => clock });
    await ledger.setLimit('project', { tokens: 50_000_000 }, human);
    expect(await quiet(clock + SESSION_TTL_MS + 60_000)).toEqual([{ id, requeued: false, reason: 'session_inactive' }]);
    expect(await quiet(clock)).toEqual([{ id, requeued: true, reason: 'human_raise' }]);
  });

  it('never re-queues an item paused by the person, blocked for another reason, from another run or waiting on dependencies', async () => {
    const { ledger, id, item, again, env } = await refused();
    await ledger.setLimit('project', { tokens: 50_000_000 }, human);
    const edit = (change: (i: AutofokerItem) => void) =>
      new StateStore(env.root).update((state) => change(state.items.find((i) => i.id === id) as AutofokerItem));
    const hold = (await item()).budget_hold;
    await edit((i) => {
      i.status = 'paused';
    });
    expect(await again()).toEqual([]);
    expect((await item()).status).toBe('paused');
    await edit((i) => {
      i.status = 'blocked';
      i.blocked_reason = 'Model Router: cooldown';
    });
    expect(await again()).toEqual([{ id, requeued: false, reason: 'blocked_for_another_reason' }]);
    await edit((i) => {
      i.blocked_reason = hold?.reason ?? null;
      if (i.budget_hold) i.budget_hold.session = 'autofoker-00000000000000000';
    });
    expect(await again()).toEqual([{ id, requeued: false, reason: 'other_run' }]);
    await edit((i) => {
      if (i.budget_hold && hold) i.budget_hold.session = hold.session;
      i.deps = ['Z99'];
    });
    expect(await again()).toEqual([{ id, requeued: false, reason: 'dependencies_pending' }]);
    expect((await item()).status).toBe('blocked');
  });

  it('keeps it blocked while trust is pending: the work would only block again at submit', async () => {
    const { ledger, id, again, env } = await refused();
    writeFileSync(
      join(env.root, 'foker.config.yaml'),
      'version: 1\nvalidation:\n  profiles:\n    default: {checks: [unit]}\n  checks:\n    unit: {run: [node, -e, "0"]}\n',
    );
    await ledger.setLimit('project', { tokens: 50_000_000 }, human);
    expect(await again()).toEqual([{ id, requeued: false, reason: 'trust_pending' }]);
  });
});
