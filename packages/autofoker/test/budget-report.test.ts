import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildReport, openBudget } from '../src/budget/index.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-report-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const CLOCK = () => Date.parse('2026-01-01T00:00:00Z');

async function ledger() {
  return (await openBudget(root, { clock: CLOCK, models: null })).ledger;
}

describe('buildReport', () => {
  it('is empty and has no savings sources on a fresh project', async () => {
    const r = await buildReport(root, { clock: CLOCK });
    expect(r.schema).toBe('foker.budget.report/1');
    expect(r.generated_at).toBe('2026-01-01T00:00:00.000Z');
    expect(r.usage.unknown.events).toBe(0);
    expect(r.savings.simulated).toMatchObject({ tokens_saved: null, source: null });
    expect(r.savings.simulated.reason).toBeTruthy();
    expect(r.savings.measured.tokens_saved).toBeNull();
    expect(r.savings.measured.reason).toBeTruthy();
    expect(r.projection.guarantee).toBe(false);
  });

  it('separates reported, estimated and unknown usage and never counts unknown as zero', async () => {
    const l = await ledger();
    await l.record({
      agent: 'dev',
      format: 'normalized',
      usage: { input: 100, output: 50 },
      source: 'PROVIDER_REPORTED',
    });
    await l.record({ agent: 'dev', format: 'normalized', usage: { input: 30 } });
    const r = await buildReport(root, { clock: CLOCK });
    expect(r.usage.reported).toEqual({ events: 1, tokens: 150 });
    expect(r.usage.unknown).toEqual({ events: 1, known_partial_tokens: 30 });
    expect(r.usage.reported.tokens + r.usage.estimated.tokens).toBe(150);
    expect(r.totals.unknown_events).toBe(1);
  });

  it('labels catalog costs ESTIMATED and keeps them apart from confirmed cost', async () => {
    const l = await ledger();
    await l.record({
      agent: 'dev',
      format: 'normalized',
      usage: { input: 10, output: 5 },
      source: 'PROVIDER_REPORTED',
      cost: { amount: '0.5', currency: 'USD' },
    });
    await l.record({
      agent: 'dev',
      format: 'normalized',
      usage: { input: 1000, output: 1000 },
      source: 'PROVIDER_REPORTED',
      prices: { input_per_mtok: 3, output_per_mtok: 15, currency: 'USD', version: 'v1' },
    });
    const r = await buildReport(root, { clock: CLOCK });
    expect(r.cost.estimated_label).toBe('ESTIMATED');
    expect(r.cost.confirmed['USD']).toBe('0.5');
    expect(Number(r.cost.estimated['USD'])).toBeGreaterThan(0);
    expect(r.cost.confirmed['USD']).not.toBe(r.cost.estimated['USD']);
  });

  it('reports simulated savings only when a source is passed', async () => {
    const r = await buildReport(root, { clock: CLOCK, simulation: { source: 'bench:120', tokens_saved: 4200 } });
    expect(r.savings.simulated).toEqual({ tokens_saved: 4200, source: 'bench:120', reason: null });
    expect(r.savings.measured.tokens_saved).toBeNull();
  });

  it('groups by the requested dimensions only', async () => {
    const l = await ledger();
    await l.record({
      agent: 'a',
      session_id: 's1',
      task_id: 't1',
      format: 'normalized',
      usage: { input: 5, output: 5 },
    });
    await l.record({
      agent: 'b',
      session_id: 's2',
      task_id: 't1',
      format: 'normalized',
      usage: { input: 20, output: 20 },
    });
    const r = await buildReport(root, { clock: CLOCK, by: ['agent', 'session'] });
    expect(Object.keys(r.by).sort()).toEqual(['agent', 'session']);
    expect(r.by.agent?.map((x) => x.key)).toEqual(['b', 'a']);
    expect(r.by.session?.map((x) => x.key)).toEqual(['s2', 's1']);
    expect(r.by.task).toBeUndefined();
  });

  it('keeps compacted unknown usage visible instead of showing zero', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const { ledger: l } = await openBudget(root, { clock: () => now, models: null });
    await l.record({ event_id: 'u1', agent: 'foker-dev', usage: { input: 7, output: null } });
    await l.record({ event_id: 'k1', agent: 'foker-dev', usage: { input: 3, output: 2 } });
    now += 40 * 86_400_000;
    await l.compact({ olderThanDays: 30 });
    const r = await buildReport(root, { clock: () => now });
    expect(r.usage.unknown.events).toBe(1);
    expect(r.usage.compacted).toEqual({ events: 2, tokens: 12, unknown_events: 1, provenance: 'unavailable' });
  });
});
