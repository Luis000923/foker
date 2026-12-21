import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validate } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import {
  type AdaptiveInput,
  BUDGET_PATHS,
  BudgetLedger,
  type BudgetMode,
  claimItem,
  DEFAULT_ADAPTIVE_THRESHOLDS,
  levelFor,
  planAdaptive,
  StateStore,
  validateAdaptiveThresholds,
} from '../src/index.js';
import { planned, project } from './helpers.js';

const human = { human: true, actor: 'person' };
const agent = { human: false, actor: 'agent' };
const T = DEFAULT_ADAPTIVE_THRESHOLDS;

const input = (over: Partial<AdaptiveInput> = {}): AdaptiveInput => ({
  mode: 'adaptive',
  utilization: 0.7,
  binding_scope: 'project',
  remaining_tokens: 30000,
  item: { kind: 'docs' },
  requested_tokens: 10000,
  estimate: { optimistic: 6000, expected: 10000, conservative: 20000 },
  ...over,
});

/** Project with a 1M project limit (the QA reserve of the plan must fit under it) already `pct`% used, in the given mode. */
async function scenario(mode: BudgetMode, pct: number) {
  const env = await project();
  await planned(env.root, 'full');
  const ledger = new BudgetLedger(env.root);
  await ledger.configure({ mode }, human);
  await ledger.setLimit('project', { tokens: 1_000_000 }, human);
  await ledger.record({ event_id: 'seed', agent: 'foker-dev', usage: { input: pct * 10_000, output: 0 } });
  return { env, ledger };
}

async function claimed(mode: BudgetMode, pct: number) {
  const { env, ledger } = await scenario(mode, pct);
  const brief = await claimItem(env.root, 'P01');
  const snap = await ledger.snapshot();
  const reservation = Object.values(snap.state.reservations)[0] ?? null;
  const item = (await new StateStore(env.root).load()).items.find((i) => i.id === 'P01');
  return { brief, reservation, item, ledger, env };
}

describe('adaptive thresholds', () => {
  it('levels change exactly at the configured boundaries', () => {
    const at = (u: number) => levelFor(u, T);
    expect([at(0), at(0.5999), at(0.6), at(0.7999), at(0.8), at(0.8999), at(0.9), at(0.9999), at(1), at(1.4)]).toEqual([
      'normal',
      'normal',
      'optimize',
      'optimize',
      'reduce',
      'reduce',
      'essential',
      'essential',
      'paused',
      'paused',
    ]);
    expect(levelFor(null, T)).toBe('normal');
  });

  it('custom thresholds move the boundaries', () => {
    const t = { optimize: 0.3, reduce: 0.5, essential: 0.7, pause: 0.95 };
    expect(levelFor(0.31, t)).toBe('optimize');
    expect(levelFor(0.7, t)).toBe('essential');
    expect(levelFor(0.95, t)).toBe('paused');
    expect(planAdaptive(input({ thresholds: t, utilization: 0.55 })).level).toBe('reduce');
  });

  it('rejects non ascending or out of range thresholds', () => {
    expect(() => validateAdaptiveThresholds({ ...T, reduce: 0.5 })).toThrow(/ascending/);
    expect(() => validateAdaptiveThresholds({ ...T, pause: 3 })).toThrow(/adaptive_thresholds/);
    expect(() => validateAdaptiveThresholds({ ...T, optimize: Number.NaN })).toThrow(/adaptive_thresholds/);
  });

  it('raising thresholds needs a person; tightening is free; old state files load defaults', async () => {
    const env = await project();
    const ledger = new BudgetLedger(env.root);
    await ledger.configure({ mode: 'adaptive' }, human);
    const raised = { ...T, optimize: 0.7 };
    await expect(ledger.configure({ settings: { adaptive_thresholds: raised } }, agent)).rejects.toMatchObject({
      code: 'FKR-BUD-003',
    });
    await ledger.configure({ settings: { adaptive_thresholds: raised } }, human);
    const tighter = { optimize: 0.5, reduce: 0.7, essential: 0.8, pause: 0.95 };
    const state = await ledger.configure({ settings: { adaptive_thresholds: tighter } }, agent);
    expect(state.settings.adaptive_thresholds).toEqual(tighter);
    // An old state file without the key loads with defaults and still validates.
    const path = join(env.root, BUDGET_PATHS.state);
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    stored.settings.adaptive_thresholds = undefined;
    writeFileSync(path, JSON.stringify(stored));
    expect(validate('budget-state', JSON.parse(readFileSync(path, 'utf8'))).ok).toBe(true);
    expect((await new BudgetLedger(env.root).loadState()).settings.adaptive_thresholds).toEqual(T);
    // A saved state with explicit thresholds validates too.
    await ledger.configure({ settings: { adaptive_thresholds: tighter } }, agent);
    expect(validate('budget-state', JSON.parse(readFileSync(path, 'utf8'))).ok).toBe(true);
  });
});

describe('planAdaptive', () => {
  it('is deterministic and tightens strategies as utilization grows', () => {
    const a = planAdaptive(input({ utilization: 0.85 }));
    expect(planAdaptive(input({ utilization: 0.85 }))).toEqual(a);
    const ids = (u: number) => planAdaptive(input({ utilization: u })).strategies.map((s) => s.id);
    expect(ids(0.3)).toEqual([]);
    expect(ids(0.65)).toEqual(['reuse_context', 'trim_tool_results', 'keep_qa_reserve']);
    expect(ids(0.85)).toContain('drop_redundant_refs');
    expect(ids(0.95)).toContain('checkpoint');
    expect(planAdaptive(input({ utilization: 0.65 })).adjustments.max_tool_result_tokens).toBeGreaterThan(
      planAdaptive(input({ utilization: 0.85 })).adjustments.max_tool_result_tokens ?? 0,
    );
  });

  it('never shrinks below the optimistic estimate nor testing/review work', () => {
    for (const u of [0.65, 0.85, 0.95, 1.2]) {
      const docs = planAdaptive(input({ utilization: u, remaining_tokens: 50000 }));
      expect(docs.adjustments.effective_tokens).toBeGreaterThanOrEqual(6000);
      expect(docs.adjustments.effective_tokens).toBeLessThanOrEqual(10000);
      const qa = planAdaptive(
        input({ utilization: u, item: { kind: 'test' }, phase: 'testing', remaining_tokens: 50000 }),
      );
      expect(qa.adjustments.effective_tokens).toBe(10000);
      expect(qa.adjustments.reservation_multiplier).toBe(1);
      expect(qa.strategies.find((s) => s.id === 'keep_qa_reserve')).toBeDefined();
      const review = planAdaptive(input({ utilization: u, phase: 'review', remaining_tokens: 50000 }));
      expect(review.adjustments.effective_tokens).toBe(10000);
    }
  });

  it('essential defers only work that does not fit; validation is never deferred by the gate', () => {
    const kinds = ['docs', 'feature', 'test', 'fix', 'security'];
    // Policy (issue #26): the 90% level is a signal. With 5000 tokens left and a conservative need of 20000, a
    // non-QA item does not fit and is deferred; test items draw from the protected QA reserve.
    const tight = (kind: string) => planAdaptive(input({ utilization: 0.95, remaining_tokens: 5000, item: { kind } }));
    expect(kinds.filter((kind) => tight(kind).claim.allowed)).toEqual(['test']);
    // With enough budget nothing is deferred, whatever the kind.
    const roomy = (kind: string) => planAdaptive(input({ utilization: 0.95, item: { kind } }));
    expect(kinds.filter((kind) => roomy(kind).claim.allowed)).toEqual(kinds);
  });

  it('paused claims nothing that exceeds the remaining authorized tokens and asks for a checkpoint', () => {
    const over = planAdaptive(input({ utilization: 1.05, remaining_tokens: -5000 }));
    expect(over.claim.allowed).toBe(false);
    expect(over.checkpoint_requested).toBe(true);
    const fits = planAdaptive(
      input({ utilization: 1, item: { kind: 'test' }, phase: 'testing', remaining_tokens: 20000 }),
    );
    expect(fits.claim.allowed).toBe(true);
  });

  it('never switches provider nor lowers the required tier', () => {
    const chosen = { id: 'a-mid', provider: 'p1', tier: 'standard', tier_rank: 2, price: 10 };
    const plan = planAdaptive(
      input({
        utilization: 0.85,
        chosen,
        required_tier_rank: 2,
        candidates: [
          chosen,
          { id: 'a-cheap', provider: 'p1', tier: 'economy', tier_rank: 0, price: 1 },
          { id: 'b-cheap', provider: 'p2', tier: 'standard', tier_rank: 2, price: 1 },
          { id: 'a-mid2', provider: 'p1', tier: 'standard', tier_rank: 2, price: 5 },
          { id: 'a-top', provider: 'p1', tier: 'advanced', tier_rank: 3, price: 4 },
        ],
      }),
    );
    expect(plan.strategies.find((s) => s.id === 'prefer_cheaper')?.params['candidates']).toEqual(['a-mid2', 'a-top']);
  });

  it('only lists legitimately reclaimable reservations; uncertain ones need a person', () => {
    const r = (operation_id: string, over: Record<string, unknown>) => ({
      operation_id,
      status: 'active' as const,
      tokens: 100,
      consumed_tokens: 0,
      consumed_unknown: false,
      expired: false,
      phase: null,
      ...over,
    });
    const plan = planAdaptive(
      input({
        utilization: 0.85,
        reservations: [
          r('known', { expired: true, consumed_tokens: 40 }),
          r('unknown', { expired: true, consumed_unknown: true, consumed_tokens: 40 }),
          r('pending', { status: 'pending_reconciliation', consumed_tokens: 40 }),
          r('fresh', {}),
        ],
      }),
    );
    const params = plan.strategies.find((s) => s.id === 'reclaim_reservations')?.params;
    expect(params).toMatchObject({ reclaimable: ['known'], needs_person: ['pending', 'unknown'], auto_release: false });
  });

  it('only redistributes non protected shares', () => {
    const allocation = {
      exploration: '0.06',
      planning: '0.1',
      implementation: '0.48',
      testing: '0.16',
      review: '0.1',
      contingency: '0.1',
    };
    const plan = planAdaptive(input({ utilization: 0.85, allocation }));
    const p = plan.strategies.find((s) => s.id === 'redistribute_shares')?.params as { from_phases: string[] };
    expect(p.from_phases).not.toContain('testing');
    expect(p.from_phases).not.toContain('review');
  });

  it('observe, strict and off never intervene', () => {
    for (const mode of ['off', 'observe', 'strict'] as const) {
      const plan = planAdaptive(input({ mode, utilization: 1.3 }));
      expect(plan).toMatchObject({ applied: false, strategies: [], claim: { allowed: true }, warnings: [] });
      expect(plan.adjustments.effective_tokens).toBe(10000);
    }
  });
});

describe('advisory vs adaptive on the same situation', () => {
  it('60-80%: adaptive shrinks the reservation, advisory only previews', async () => {
    const a = await claimed('adaptive', 70);
    const v = await claimed('advisory', 70);
    expect(v.reservation?.tokens).toBe(8505);
    expect(a.reservation?.tokens).toBe(Math.ceil(8505 * 0.9));
    expect(a.reservation?.tokens).toBeGreaterThanOrEqual(5103);
    expect(a.brief.decision.adaptive).toMatchObject({ applied: true, level: 'optimize' });
    expect(v.brief.decision.adaptive).toMatchObject({ applied: false, level: 'optimize' });
    expect(v.brief.decision.adaptive?.warnings.length).toBeGreaterThan(0);
    expect(a.item?.status).toBe('claimed');
    expect(v.item?.status).toBe('claimed');
  }, 120_000);

  it('80-90%: adaptive reduces further and adds redundancy cuts', async () => {
    const a = await claimed('adaptive', 85);
    const v = await claimed('advisory', 85);
    expect(v.reservation?.tokens).toBe(8505);
    expect(a.reservation?.tokens).toBe(Math.ceil(8505 * 0.75));
    expect(a.brief.decision.adaptive?.level).toBe('reduce');
    expect(a.brief.decision.adaptive?.strategies.map((s) => s.id)).toContain('drop_redundant_refs');
    expect(a.brief.decision.provider).toBe(v.brief.decision.provider);
    expect(a.brief.decision.model).toBe(v.brief.decision.model);
  }, 120_000);

  it('90-100%: adaptive defers non essential work (blocked, not failed); advisory claims with a warning', async () => {
    const a = await claimed('adaptive', 92);
    const v = await claimed('advisory', 92);
    expect(a.brief.decision.blocked).toBe('budget');
    expect(a.item?.status).toBe('blocked');
    expect(a.item?.blocked_reason).toMatch(/deferred|aplaza/);
    expect(a.reservation).toBeNull();
    expect(v.brief.decision.blocked).toBeNull();
    expect(v.item?.status).toBe('claimed');
    expect(v.reservation?.tokens).toBe(8505);
    expect(v.brief.decision.adaptive).toMatchObject({ applied: false, level: 'essential', checkpoint_requested: true });
  }, 120_000);

  it('>=100%: adaptive pauses and requests a checkpoint; advisory still claims; strict rejects', async () => {
    const a = await claimed('adaptive', 105);
    const v = await claimed('advisory', 105);
    const s = await claimed('strict', 105);
    expect(a.brief.decision.blocked).toBe('budget');
    expect(a.brief.decision.adaptive).toMatchObject({ level: 'paused', checkpoint_requested: true });
    expect(a.reservation).toBeNull();
    expect(v.brief.decision.blocked).toBeNull();
    expect(v.reservation?.tokens).toBe(8505);
    expect(s.brief.decision.blocked).toBe('budget');
    expect(s.brief.decision.adaptive).toBeUndefined();
  }, 180_000);

  it('adaptive never auto-releases an uncertain reservation and never raises a limit', async () => {
    const { env, ledger } = await scenario('adaptive', 70);
    await ledger.reserve({ operation_id: 'uncertain', agent: 'foker-dev', tokens: 500 });
    await ledger.settle('uncertain', { usage: 'unknown' });
    await claimItem(env.root, 'P01');
    const snap = await ledger.snapshot();
    expect(snap.state.reservations['uncertain']?.status).toBe('pending_reconciliation');
    expect(snap.state.limits['project']).toEqual({ tokens: 1_000_000 });
  }, 120_000);
});
