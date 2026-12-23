import { describe, expect, it } from 'vitest';
import {
  type AdaptiveDecision,
  type AdaptiveInput,
  applyEffect,
  BudgetLedger,
  type BudgetMode,
  buildReport,
  claimItem,
  markApplied,
  planAdaptive,
  planForOperation,
  readActivity,
  StateStore,
  setMessageLanguage,
  summarizeEffects,
} from '../src/index.js';
import { planned, project } from './helpers.js';

const human = { human: true, actor: 'person' };

const input = (over: Partial<AdaptiveInput> = {}): AdaptiveInput => ({
  mode: 'adaptive',
  utilization: 0.85,
  binding_scope: 'project',
  remaining_tokens: 15000,
  item: { kind: 'docs' },
  requested_tokens: 10000,
  estimate: { optimistic: 6000, expected: 10000, conservative: 20000 },
  ...over,
});

/** 1M leaves room for the plan's QA reserve; at 92% the budget must really be short to defer. */
const limitFor = (pct: number) => (pct >= 90 ? 100_000 : 1_000_000);

async function scenario(mode: BudgetMode, pct: number) {
  const env = await project();
  await planned(env.root, 'full');
  const ledger = new BudgetLedger(env.root);
  await ledger.configure({ mode }, human);
  await ledger.setLimit('project', { tokens: limitFor(pct) }, human);
  await ledger.record({
    event_id: 'seed',
    agent: 'foker-dev',
    usage: { input: (pct * limitFor(pct)) / 100, output: 0 },
  });
  return { env, ledger };
}

async function claimAt(mode: BudgetMode, pct: number) {
  const { env, ledger } = await scenario(mode, pct);
  const brief = await claimItem(env.root, 'P01');
  const snap = await ledger.snapshot();
  const reservation = Object.values(snap.state.reservations)[0] ?? null;
  const item = (await new StateStore(env.root).load()).items.find((i) => i.id === 'P01');
  const events = (await readActivity(env.root)).filter((e) => e.kind === 'adaptive_applied');
  return { brief, reservation, item, events, env, ledger };
}

const status = (d: AdaptiveDecision | undefined, effect: string) => d?.effects.find((e) => e.effect === effect)?.status;

describe('effect statuses by mode', () => {
  it('observe, off and strict have no effects', () => {
    for (const mode of ['observe', 'off', 'strict'] as const) expect(planAdaptive(input({ mode })).effects).toEqual([]);
  });

  it('advisory marks every effect ADVISORY_ONLY and refuses to apply any', () => {
    const d = planAdaptive(input({ mode: 'advisory' }));
    expect(d.effects.length).toBeGreaterThan(0);
    expect(new Set(d.effects.map((e) => e.status))).toEqual(new Set(['ADVISORY_ONLY']));
    expect(markApplied(d, 'reserve_tokens', { before: 10, after: 5, unit: 'tokens' })).toBe(false);
    expect(d.effects.every((e) => e.status === 'ADVISORY_ONLY')).toBe(true);
  });

  it('adaptive plans only what Foker controls; the rest stays advisory or unsupported with a note', () => {
    const d = planAdaptive(
      input({
        chosen: { id: 'big', provider: 'p', tier: 'advanced', tier_rank: 2, price: 30 },
        candidates: [{ id: 'small', provider: 'p', tier: 'advanced', tier_rank: 2, price: 10 }],
        delegations: 2,
        allocation: { planning: '0.2', implementation: '0.4', testing: '0.2', review: '0.1', contingency: '0.1' },
      } as Partial<AdaptiveInput>),
    );
    const by = (id: string) => d.effects.find((e) => e.effect === id);
    expect(by('reserve_tokens')?.status).toBe('PLANNED');
    expect(by('context_budget')?.status).toBe('PLANNED');
    expect(by('command_output_cap')?.status).toBe('PLANNED');
    expect(by('prefer_cheaper')).toMatchObject({ status: 'PLANNED', evidence: null });
    for (const id of ['avoid_delegations', 'handoff', 'redistribute_shares'])
      expect(by(id)).toMatchObject({ status: 'ADVISORY_ONLY', evidence: null });
    for (const id of ['prefer_cheaper', 'avoid_delegations', 'handoff']) expect(by(id)?.note).toBeTruthy();
    expect(by('drop_redundant_refs')).toMatchObject({
      status: 'PLANNED',
      operation: 'foker.context.session',
      evidence: null,
    });
    expect(d.effects.some((e) => e.status === 'APPLIED')).toBe(false);
  });

  it('notes follow the message language', () => {
    setMessageLanguage('en');
    const en = planAdaptive(input()).effects.find((e) => e.effect === 'handoff')?.note;
    setMessageLanguage('es');
    const es = planAdaptive(input()).effects.find((e) => e.effect === 'handoff')?.note;
    expect(en).toMatch(/never trimmed/);
    expect(es).toMatch(/nunca se recorta/);
  });
});

describe('markApplied needs evidence', () => {
  it('refuses missing, non numeric or non improving evidence', () => {
    const d = planAdaptive(input());
    const bad = [
      undefined,
      null,
      { before: Number.NaN, after: 1, unit: 'tokens' },
      { before: 10, after: -1, unit: 'tokens' },
      { before: 10, after: 10, unit: 'tokens' },
      { before: 10, after: 12, unit: 'tokens' },
      { before: 10, after: 5, unit: 'bogus' },
    ];
    for (const evidence of bad)
      expect(markApplied(d, 'reserve_tokens', evidence as never), JSON.stringify(evidence)).toBe(false);
    expect(status(d, 'reserve_tokens')).toBe('PLANNED');
  });

  it('applies a PLANNED effect once, keeps advisory effects out of reach', () => {
    const d = planAdaptive(input());
    expect(markApplied(d, 'reserve_tokens', { before: 10000, after: 7500, unit: 'tokens' })).toBe(true);
    expect(d.effects.find((e) => e.effect === 'reserve_tokens')?.evidence).toEqual({
      before: 10000,
      after: 7500,
      unit: 'tokens',
      kind: 'hold',
    });
    expect(markApplied(d, 'reserve_tokens', { before: 10000, after: 5000, unit: 'tokens' })).toBe(false);
    expect(markApplied(d, 'handoff', { before: 10, after: 5, unit: 'tokens' })).toBe(false);
    expect(summarizeEffects(d.effects).APPLIED).toBe(1);
  });
});

describe('observe, advisory, adaptive and strict at 85% on the same project', () => {
  it('differ in the reservation really held in the ledger and in the evidence', async () => {
    const [off, obs, adv, ada, str] = await Promise.all(
      (['off', 'observe', 'advisory', 'adaptive', 'strict'] as const).map((m) => claimAt(m, 85)),
    );
    expect(obs?.reservation?.tokens).toBe(8505);
    expect(adv?.reservation?.tokens).toBe(8505);
    expect(str?.reservation?.tokens).toBe(8505);
    expect(off?.reservation).toBeNull();
    expect(ada?.reservation?.tokens).toBe(Math.ceil(8505 * 0.75));
    // Statuses and activity events.
    expect(obs?.brief.decision.adaptive).toBeUndefined();
    expect(str?.brief.decision.adaptive).toBeUndefined();
    expect(adv?.brief.decision.adaptive?.effects.every((e) => e.status === 'ADVISORY_ONLY')).toBe(true);
    expect(status(ada?.brief.decision.adaptive, 'reserve_tokens')).toBe('APPLIED');
    expect(ada?.brief.decision.adaptive?.effects.find((e) => e.effect === 'reserve_tokens')?.evidence).toEqual({
      before: 8505,
      after: Math.ceil(8505 * 0.75),
      unit: 'tokens',
      kind: 'hold',
    });
    expect(status(ada?.brief.decision.adaptive, 'context_budget')).toBe('PLANNED');
    for (const other of [off, obs, adv, str]) expect(other?.events).toEqual([]);
    expect(ada?.events).toHaveLength(1);
    expect(ada?.events[0]).toMatchObject({
      effect: 'reserve_tokens',
      operation: 'autofoker.claim',
      before: 8505,
      unit: 'tokens',
      source: 'foker_managed',
    });
    // Provider and model never change.
    expect(ada?.brief.decision.model).toBe(adv?.brief.decision.model);
    expect(ada?.brief.decision.provider).toBe(adv?.brief.decision.provider);
  }, 240_000);
});

describe('observe, advisory, adaptive and strict at 92% on the same project', () => {
  it('adaptive defers (APPLIED), advisory and observe claim, strict rejects with FKR-BUD-001', async () => {
    const [obs, adv, ada, str] = await Promise.all(
      (['observe', 'advisory', 'adaptive', 'strict'] as const).map((m) => claimAt(m, 92)),
    );
    expect(ada?.item?.status).toBe('blocked');
    expect(ada?.reservation).toBeNull();
    expect(status(ada?.brief.decision.adaptive, 'defer_claim')).toBe('APPLIED');
    expect(ada?.brief.decision.adaptive?.effects.find((e) => e.effect === 'defer_claim')?.evidence).toEqual({
      before: 1,
      after: 0,
      unit: 'claims',
      kind: 'measured',
    });
    // Nothing was reserved, so the reservation shrink is not counted.
    expect(status(ada?.brief.decision.adaptive, 'reserve_tokens')).toBe('PLANNED');
    // The library cannot write the checkpoint from inside the claim: it stays planned until the CLI writes it.
    expect(status(ada?.brief.decision.adaptive, 'checkpoint')).toBe('PLANNED');
    expect(ada?.events.map((e) => e.effect)).toEqual(['defer_claim']);

    expect(adv?.item?.status).toBe('claimed');
    expect(adv?.reservation?.tokens).toBe(8505);
    expect(adv?.events).toEqual([]);
    expect(obs?.item?.status).toBe('claimed');
    expect(obs?.reservation?.tokens).toBe(8505);
    expect(str?.item?.status).toBe('blocked');
    expect(str?.item?.blocked_reason).toMatch(/Token Budget/);
    expect(str?.reservation).toBeNull();
    expect(str?.events).toEqual([]);
  }, 240_000);

  it('never raises the limit and keeps the QA reserve', async () => {
    const { ledger, brief } = await claimAt('adaptive', 92);
    const snap = await ledger.snapshot();
    expect(snap.state.limits['project']).toEqual({ tokens: 100_000 });
    const keep = brief.decision.adaptive?.strategies.find((s) => s.id === 'keep_qa_reserve');
    expect(keep?.params['protected_phases']).toEqual(['review', 'testing']);
  }, 120_000);
});

describe('operation plan and report', () => {
  it('planForOperation reads without creating budget files and returns null when the mode does not plan', async () => {
    const env = await project();
    expect(await planForOperation(env.root)).toBeNull();
    const { existsSync } = await import('node:fs');
    expect(existsSync(`${env.root}/.foker/budget`)).toBe(false);
    const observed = await scenario('observe', 92);
    expect(await planForOperation(observed.env.root)).toBeNull();
  }, 120_000);

  it('planForOperation exposes context and command-output effects only, as PLANNED in adaptive and advisory-only otherwise', async () => {
    const ada = await scenario('adaptive', 92);
    const plan = await planForOperation(ada.env.root);
    expect(plan?.level).toBe('essential');
    expect(plan?.adjustments.context_multiplier).toBe(0.5);
    expect(plan?.adjustments.max_tool_result_tokens).toBe(800);
    expect(plan?.effects.map((e) => `${e.effect}:${e.status}`)).toEqual(
      expect.arrayContaining(['context_budget:PLANNED', 'command_output_cap:PLANNED']),
    );
    expect(plan?.effects.some((e) => e.effect === 'reserve_tokens' || e.effect === 'checkpoint')).toBe(false);
    const adv = await scenario('advisory', 92);
    const preview = await planForOperation(adv.env.root);
    expect(preview?.effects.every((e) => e.status === 'ADVISORY_ONLY')).toBe(true);
  }, 120_000);

  it('report counts only APPLIED effects with evidence; planned ones are not savings', async () => {
    const ada = await claimAt('adaptive', 85);
    const report = await buildReport(ada.env.root);
    expect(report.adaptive.applied_events).toBe(1);
    expect(report.adaptive.by_effect).toEqual({ reserve_tokens: 1 });
    // A smaller hold is headroom, not a saving.
    expect(report.adaptive.holds_reduced['reserve_tokens']).toEqual({
      before: 8505,
      after: Math.ceil(8505 * 0.75),
      events: 1,
    });
    expect(report.adaptive.measured).toEqual({});
    expect(report.adaptive.savings.tokens_saved).toBeNull();
    expect(report.adaptive.counts_as_savings).toBe('MEASURED_TOKENS_ONLY');
    // The PLANNED context_budget did not add any evidence.
    expect(report.adaptive.limits_applied).toEqual({});
    const adv = await claimAt('advisory', 85);
    const advReport = await buildReport(adv.env.root);
    expect(advReport.adaptive.applied_events).toBe(0);
    expect(summarizeEffects(adv.brief.decision.adaptive?.effects ?? [])).toMatchObject({ APPLIED: 0, PLANNED: 0 });
    // context_budget, command_output_cap and drop_redundant_refs stay PLANNED: a claim applies none of them.
    expect(summarizeEffects(ada.brief.decision.adaptive?.effects ?? [])).toMatchObject({ APPLIED: 1, PLANNED: 3 });
  }, 120_000);
});

describe('per-effect evidence rules', () => {
  const fresh = () => planAdaptive(input({ utilization: 0.95, remaining_tokens: 5000 }));
  const rejected: [string, string, Record<string, unknown>][] = [
    ['reserve_tokens', 'wrong unit', { before: 10, after: 5, unit: 'claims' }],
    ['reserve_tokens', 'a hold is not measured', { before: 10, after: 5, unit: 'tokens', kind: 'measured' }],
    ['reserve_tokens', 'a hold is not a limit', { before: 10, after: 5, unit: 'tokens', kind: 'limit' }],
    ['defer_claim', 'wrong unit', { before: 1, after: 0, unit: 'tokens' }],
    ['defer_claim', 'wrong kind', { before: 1, after: 0, unit: 'claims', kind: 'limit' }],
    ['context_budget', 'a limit is not measured', { before: 8000, after: 4000, unit: 'tokens', kind: 'measured' }],
    ['context_budget', 'a limit is not a hold', { before: 8000, after: 4000, unit: 'tokens', kind: 'hold' }],
    ['command_output_cap', 'a cap is not a hold', { before: 2000, after: 800, unit: 'tokens', kind: 'hold' }],
    ['command_output_cap', 'wrong unit', { before: 2000, after: 800, unit: 'checkpoints' }],
    ['checkpoint', 'needs a ref', { before: 0, after: 1, unit: 'checkpoints' }],
    ['checkpoint', 'wrong unit', { before: 0, after: 1, unit: 'tokens', ref: 'ckp1' }],
    ['checkpoint', 'must increase', { before: 1, after: 1, unit: 'checkpoints', ref: 'ckp1' }],
    ['reserve_tokens', 'observed must be numeric', { before: 10, after: 5, unit: 'tokens', observed: -3 }],
  ];
  for (const [effect, why, evidence] of rejected)
    it(`${effect} rejects ${why}`, () => {
      const d = fresh();
      expect(markApplied(d, effect as never, evidence as never)).toBe(false);
      expect(status(d, effect)).toBe('PLANNED');
    });

  it('accepts the allowed unit and kind of each effect', () => {
    const d = fresh();
    expect(markApplied(d, 'reserve_tokens', { before: 10, after: 5, unit: 'tokens', kind: 'hold' })).toBe(true);
    expect(markApplied(d, 'defer_claim', { before: 1, after: 0, unit: 'claims' })).toBe(true);
    expect(
      markApplied(d, 'context_budget', { before: 8000, after: 4000, unit: 'tokens', kind: 'limit', observed: 3000 }),
    ).toBe(true);
    expect(markApplied(d, 'command_output_cap', { before: 900, after: 700, unit: 'tokens', kind: 'measured' })).toBe(
      true,
    );
    expect(markApplied(d, 'checkpoint', { before: 0, after: 1, unit: 'checkpoints', ref: 'ckp1' })).toBe(true);
  });

  it('applyEffect reports whether the event was recorded apart from whether it was applied', async () => {
    const env = await project();
    const d = fresh();
    const ok = await applyEffect(env.root, d, 'reserve_tokens', { before: 10, after: 5, unit: 'tokens' });
    expect(ok).toEqual({ applied: true, recorded: true });
    expect((await readActivity(env.root)).filter((e) => e.kind === 'adaptive_applied')).toHaveLength(1);
    // The state directory is a file, so the event cannot be written: applied stays true, recorded is false.
    const blocked = await project();
    const { writeFileSync, mkdirSync } = await import('node:fs');
    mkdirSync(`${blocked.root}/.foker`, { recursive: true });
    writeFileSync(`${blocked.root}/.foker/budget`, 'not a directory');
    const d2 = fresh();
    const failed = await applyEffect(blocked.root, d2, 'reserve_tokens', { before: 10, after: 5, unit: 'tokens' });
    expect(failed).toEqual({ applied: true, recorded: false });
    expect(d2.effects.find((e) => e.effect === 'reserve_tokens')?.recorded).toBe(false);
    const refused = await applyEffect(env.root, fresh(), 'reserve_tokens', { before: 5, after: 10, unit: 'tokens' });
    expect(refused).toEqual({ applied: false, recorded: false });
  }, 60_000);

  it('coherentSnapshot is consistent, creates nothing and gives up when compaction keeps changing the state', async () => {
    const env = await project();
    const ledger = new BudgetLedger(env.root);
    const { existsSync } = await import('node:fs');
    expect((await ledger.coherentSnapshot())?.state.mode).toBe('observe');
    expect(existsSync(`${env.root}/.foker/budget`)).toBe(false);
    let n = 0;
    const real = ledger.loadState.bind(ledger);
    ledger.loadState = async () => {
      const state = await real();
      state.compacted.events = n++ % 2 === 0 ? 0 : 1;
      return state;
    };
    expect(await ledger.coherentSnapshot(3)).toBeNull();
  }, 60_000);
});
