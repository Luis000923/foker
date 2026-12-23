import type { AutofokerModel, AutofokerModels } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import {
  BudgetLedger,
  type BudgetMode,
  buildReport,
  cheaperModel,
  claimItem,
  classifyTask,
  type RouteInput,
  readActivity,
  readBrief,
  route,
  StateStore,
  type TokenLimit,
} from '../src/index.js';
import { commitAll, planned, project } from './helpers.js';

const human = { human: true, actor: 'person' };

const model = (
  id: string,
  tier: AutofokerModel['tier'],
  price: number,
  over: Partial<AutofokerModel> = {},
): AutofokerModel => ({
  id,
  provider: 'alpha',
  tier,
  authorized: true,
  cost: { input_per_mtok: price, output_per_mtok: price },
  host_ids: { 'claude-code': `host-${id}` },
  ...over,
});

/** The router takes the lowest sufficient tier first; a higher, cheaper tier is what pressure can pick. */
const catalog = (over: Partial<AutofokerModels> = {}): AutofokerModels => ({
  schema_version: 1,
  providers: { alpha: { enabled: true }, beta: { enabled: true } },
  models: [
    model('eco', 'economy', 50),
    model('std', 'standard', 50),
    model('adv', 'advanced', 50),
    model('top', 'frontier', 2),
  ],
  ...over,
});

const input = (over: Partial<RouteInput> = {}, escalations = 0): RouteInput => ({
  config: catalog(),
  features: classifyTask({ title: 'x', kind: 'feature', scope: [], deps: [], escalations }),
  agent: 'foker-dev',
  ...over,
});
const pick = (i: RouteInput) => cheaperModel(i, route(i))?.id ?? null;

describe('cheaperModel', () => {
  it('picks the cheapest authorised model of the same provider at the required tier or above', () => {
    expect(route(input()).model).toBe('std');
    expect(pick(input())).toBe('top');
  });

  it('never goes over a preference, an escalation, a tier, an authorisation or the host', () => {
    expect(pick(input({ config: catalog({ agents: { 'foker-dev': 'std' } }) }))).toBeNull();
    expect(pick(input({ config: catalog({ preference: 'quality' }) }))).toBeNull();
    expect(pick(input({}, 1))).toBeNull();
    const only = (extra: AutofokerModel) => catalog({ models: [model('std', 'standard', 50), extra] });
    for (const extra of [
      model('below', 'economy', 1),
      model('unauthorised', 'frontier', 1, { authorized: false }),
      model('other-provider', 'frontier', 1, { provider: 'beta' }),
      model('unpriced', 'frontier', 1, { cost: {} }),
      model('dearer-output', 'frontier', 1, { cost: { input_per_mtok: 1, output_per_mtok: 60 } }),
    ])
      expect(pick(input({ config: only(extra) })), extra.id).toBeNull();
    const noHostId = only(model('nohost', 'frontier', 1, { host_ids: {} }));
    expect(pick(input({ config: noHostId, host: 'claude-code' }))).toBeNull();
    expect(pick(input({ config: noHostId }))).toBe('nohost');
  });

  it('compares prices in one currency only', () => {
    const yen = model('std', 'standard', 10, { cost: { input_per_mtok: 10, output_per_mtok: 10, currency: 'JPY' } });
    expect(pick(input({ config: catalog({ models: [yen, model('top', 'frontier', 4)] }) }))).toBeNull();
  });

  it('chooses the lowest effective price, not the lowest nominal one', () => {
    const config = catalog({
      models: [model('std', 'standard', 50), model('a', 'advanced', 20), model('b', 'frontier', 25)],
    });
    const decision = route(input({ config }));
    expect(cheaperModel(input({ config, retryRates: { advanced: 0.5 } }), decision)?.id).toBe('b');
  });

  it('does not take a cheap model that retries make more expensive', () => {
    const near = catalog({ models: [model('std', 'standard', 10), model('top', 'frontier', 9)] });
    expect(pick(input({ config: near, retryRates: { frontier: 0.5 } }))).toBeNull();
  });
});

async function claim(mode: BudgetMode, config: AutofokerModels, modelLimit?: TokenLimit) {
  const env = await project();
  await planned(env.root, 'full');
  env.write('foker/config/models.yaml', JSON.stringify(config));
  commitAll(env.root, 'catalog');
  // With five or more tiered items the router already ranks by effective price; spread the tiers (fewer than five each) so it takes
  // the lowest sufficient tier, which is where pressure can still find a cheaper model.
  await new StateStore(env.root).update((state) => {
    const tiers = ['economy', 'standard', 'advanced', 'frontier'] as const;
    state.items = state.items.slice(0, 4 * tiers.length);
    state.items.forEach((item, i) => {
      item.tier = tiers[i % tiers.length] as (typeof tiers)[number];
    });
  });
  const ledger = new BudgetLedger(env.root);
  await ledger.configure({ mode }, human);
  await ledger.setLimit('project', { tokens: 1_000_000 }, human);
  if (modelLimit) await ledger.setLimit('model:top', modelLimit, human);
  await ledger.record({ event_id: 'seed', agent: 'foker-dev', usage: { input: 850_000, output: 0 } });
  const brief = await claimItem(env.root, 'P01');
  const reservation = Object.values((await ledger.loadState()).reservations)[0];
  const effect = brief.decision.adaptive?.effects.find((e) => e.effect === 'prefer_cheaper');
  return { env, brief, reservation, effect };
}

describe('prefer_cheaper at claim', () => {
  it('switches the model, reserves under it and records the price change', async () => {
    const { env, brief, reservation, effect } = await claim('adaptive', catalog());
    expect(brief.decision.model).toBe('top');
    expect(reservation?.scopes).toContain('model:top');
    expect(effect).toMatchObject({
      status: 'APPLIED',
      evidence: { before: 100_000_000, after: 4_000_000, unit: 'micro_price', kind: 'limit', ref: 'top' },
    });
    expect((await readBrief(env.root, 'P01')).decision.model).toBe('top');
    expect(effect?.evidence?.currency).toBe('USD');
    // Finding 10: retry statistics keep the required tier, not the replacement's frontier tier.
    const item = (await new StateStore(env.root).load()).items.find((i) => i.id === 'P01');
    expect(item?.tier).toBe('standard');
    expect((await buildReport(env.root)).adaptive.limits_applied['micro_price:USD']?.events).toBe(1);
    expect((await readActivity(env.root)).filter((e) => e.effect === 'prefer_cheaper')).toHaveLength(1);
  }, 60_000);

  it('keeps the choice and says so when a preference or a model limit rules it out', async () => {
    const preferred = await claim('adaptive', catalog({ agents: { 'foker-architect': 'adv', 'foker-dev': 'adv' } }));
    const first = await claim('adaptive', catalog(), { tokens: 1 });
    expect(first.brief.decision.model).not.toBe('top');
    expect(first.effect).toMatchObject({ status: 'ADVISORY_ONLY', evidence: null });
    expect(preferred.effect?.status ?? 'ADVISORY_ONLY').not.toBe('PLANNED');
  }, 120_000);

  it('a cost limit of the new model blocks the switch', async () => {
    const { brief, effect, reservation } = await claim('adaptive', catalog(), { cost: '0.000001', currency: 'USD' });
    expect(brief.decision.model).not.toBe('top');
    expect(reservation?.scopes).not.toContain('model:top');
    expect(effect).toMatchObject({ status: 'ADVISORY_ONLY', evidence: null });
  }, 60_000);

  it('never switches outside adaptive mode', async () => {
    for (const mode of ['observe', 'advisory', 'strict', 'off'] as const) {
      const { brief, effect } = await claim(mode, catalog());
      expect(brief.decision.model, mode).not.toBe('top');
      expect(effect?.status ?? 'ADVISORY_ONLY', mode).toBe('ADVISORY_ONLY');
    }
  }, 120_000);
});
