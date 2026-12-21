import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUDGET_PATHS,
  BudgetLedger,
  costOfTokens,
  DEFAULT_ALLOCATION,
  formatMoney,
  normalizeUsage,
  parseMoney,
} from '../src/index.js';

const root = () => mkdtempSync(join(tmpdir(), 'budget-'));
const human = { human: true, actor: 'person' };
const agent = { human: false, actor: 'foker-dev' };
const usage = (input: number, output: number, extra: Record<string, number> = {}) => ({ input, output, ...extra });

async function strict(dir: string, clock?: () => number) {
  const ledger = new BudgetLedger(dir, clock ? { clock } : {});
  await ledger.configure({ mode: 'strict' }, human);
  return ledger;
}

describe('money', () => {
  it('is exact where floats drift', () => {
    let units = 0n;
    for (let i = 0; i < 10; i++) units += parseMoney('0.1');
    expect(formatMoney(units)).toBe('1');
    expect(0.1 * 10 === 1 && 0.1 + 0.2 !== 0.3).toBe(true);
    expect(formatMoney(costOfTokens(1, '3'))).toBe('0.000003');
    expect(formatMoney(costOfTokens(1_234_567, '0.3'))).toBe('0.3703701');
  });
});

describe('normalizeUsage', () => {
  it('Anthropic input already excludes cache; nothing is subtracted twice', () => {
    const n = normalizeUsage('anthropic', {
      input_tokens: 10,
      output_tokens: 50,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 200,
    });
    expect(n.tokens).toEqual({ input: 10, output: 50, cache_read: 1000, cache_write: 200, reasoning: null });
  });
  it('OpenAI cached tokens are subtracted from input once', () => {
    const n = normalizeUsage('openai', {
      input_tokens: 1200,
      input_tokens_details: { cached_tokens: 1000 },
      output_tokens: 300,
      output_tokens_details: { reasoning_tokens: 100 },
    });
    expect(n.tokens).toMatchObject({ input: 200, cache_read: 1000, output: 300, reasoning: 100 });
  });
  it('Gemini thoughts are added to output, cached removed from prompt', () => {
    const n = normalizeUsage('gemini', {
      promptTokenCount: 900,
      cachedContentTokenCount: 600,
      candidatesTokenCount: 40,
      thoughtsTokenCount: 60,
    });
    expect(n.tokens).toMatchObject({ input: 300, cache_read: 600, output: 100, reasoning: 60 });
  });
  it('missing fields stay unknown (null), never zero', () => {
    expect(normalizeUsage('codex', { input_tokens: 5 }).tokens.output).toBeNull();
    expect(() => normalizeUsage('openai', { input_tokens: 1, input_tokens_details: { cached_tokens: 5 } })).toThrow();
  });
});

describe('BudgetLedger', () => {
  it('a project without budget only observes and status writes nothing', async () => {
    const dir = root();
    const ledger = new BudgetLedger(dir);
    const snap = await ledger.snapshot();
    expect(snap.state.mode).toBe('observe');
    expect(existsSync(join(dir, '.foker/budget'))).toBe(false);
    const r = await ledger.reserve({ operation_id: 'op1', agent: 'foker-dev', tokens: 10_000_000 });
    expect(r.granted).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it('enforces task, agent, session and project limits in strict mode', async () => {
    const dir = root();
    const ledger = await strict(dir);
    await ledger.setLimit('project', { tokens: 1000 }, human);
    await ledger.setLimit('session:s1', { tokens: 600 }, human);
    await ledger.setLimit('task:t1', { tokens: 300 }, human);
    await ledger.setLimit('agent:foker-dev', { tokens: 200 }, human);
    const base = { agent: 'foker-dev', session_id: 's1', task_id: 't1' };
    await expect(ledger.reserve({ ...base, operation_id: 'a', tokens: 250 })).rejects.toThrow(/agent:foker-dev/);
    await ledger.reserve({ ...base, operation_id: 'b', tokens: 200 });
    await expect(ledger.reserve({ ...base, agent: 'foker-other', operation_id: 'c', tokens: 150 })).rejects.toThrow(
      /task:t1/,
    );
    await ledger.reserve({ ...base, agent: 'foker-other', task_id: 't2', operation_id: 'd', tokens: 400 });
    await expect(
      ledger.reserve({ ...base, agent: 'foker-other', task_id: 't3', operation_id: 'e', tokens: 1 }),
    ).rejects.toThrow(/session:s1/);
    await expect(
      ledger.reserve({ agent: 'foker-other', session_id: 's2', operation_id: 'f', tokens: 401 }),
    ).rejects.toThrow(/project/);
  });

  it('a child limit never widens its parent', async () => {
    const ledger = await strict(root());
    await ledger.setLimit('project', { tokens: 100 }, human);
    await ledger.setLimit('task:t1', { tokens: 10_000 }, human);
    await expect(ledger.reserve({ operation_id: 'x', agent: 'foker-dev', task_id: 't1', tokens: 101 })).rejects.toThrow(
      /project/,
    );
  });

  it('reservations are idempotent per operation and released on reconciliation', async () => {
    const ledger = await strict(root());
    await ledger.setLimit('project', { tokens: 1000 }, human);
    const first = await ledger.reserve({ operation_id: 'op', agent: 'foker-dev', tokens: 800 });
    const again = await ledger.reserve({ operation_id: 'op', agent: 'foker-dev', tokens: 800 });
    expect(again.existing).toBe(true);
    expect(first.reservation?.operation_id).toBe('op');
    await expect(ledger.reserve({ operation_id: 'op2', agent: 'foker-dev', tokens: 300 })).rejects.toThrow();
    await ledger.record({ agent: 'foker-dev', operation_id: 'op', usage: usage(100, 50) });
    const settled = await ledger.settle('op', { usage: 'reported' });
    expect(settled.status).toBe('reconciled');
    // 150 consumed, the rest of the 800 hold is free again.
    await ledger.reserve({ operation_id: 'op2', agent: 'foker-dev', tokens: 850 });
  });

  it('records an overrun in full and blocks new work after it', async () => {
    const ledger = await strict(root());
    await ledger.setLimit('task:t', { tokens: 100 }, human);
    await ledger.reserve({ operation_id: 'op', agent: 'foker-dev', task_id: 't', tokens: 100 });
    const rec = await ledger.record({ agent: 'foker-dev', task_id: 't', operation_id: 'op', usage: usage(120, 30) });
    expect(rec.reservation?.overrun_tokens).toBe(50);
    const { state, totals } = await ledger.snapshot();
    const view = ledger.view(state, totals, 'task:t');
    expect(view.used_tokens).toBe(150);
    expect(view.overrun_tokens).toBe(50);
    await expect(ledger.reserve({ operation_id: 'op2', agent: 'foker-dev', task_id: 't', tokens: 1 })).rejects.toThrow(
      /FKR-BUD-001|rejected/,
    );
  });

  it('a duplicated event does not count twice; a reused id with other content is refused', async () => {
    const ledger = new BudgetLedger(root());
    const input = { event_id: 'req_1', agent: 'foker-dev', at: '2026-12-20T00:00:00Z', usage: usage(10, 5) };
    expect((await ledger.record(input)).duplicate).toBe(false);
    expect((await ledger.record(input)).duplicate).toBe(true);
    await expect(ledger.record({ ...input, usage: usage(11, 5) })).rejects.toThrow(/different content/);
    const { totals, state } = await ledger.snapshot();
    expect(ledger.view(state, totals, 'project').used_tokens).toBe(15);
  });

  it('a retried delivery with the same event id and no explicit time is a duplicate', async () => {
    let now = 1_000;
    const ledger = new BudgetLedger(root(), { clock: () => now });
    await ledger.record({ event_id: 'req_x', agent: 'foker-dev', usage: usage(4, 4) });
    now += 5_000;
    expect((await ledger.record({ event_id: 'req_x', agent: 'foker-dev', usage: usage(4, 4) })).duplicate).toBe(true);
  });

  it('usage arriving before or after settle reconciles the same way (out of order)', async () => {
    const ledger = new BudgetLedger(root());
    await ledger.reserve({ operation_id: 'op', agent: 'foker-dev', tokens: 100 });
    expect((await ledger.settle('op', { usage: 'reported' })).status).toBe('pending_reconciliation');
    const late = await ledger.record({ agent: 'foker-dev', operation_id: 'op', usage: usage(20, 10) });
    expect(late.reservation?.status).toBe('reconciled');
    const events = [
      { event_id: 'e2', at: '2026-12-20T00:00:02Z', agent: 'foker-dev', usage: usage(1, 1) },
      { event_id: 'e1', at: '2026-12-20T00:00:01Z', agent: 'foker-dev', usage: usage(2, 2) },
    ];
    for (const e of events) await ledger.record(e);
    const { totals, state } = await ledger.snapshot();
    expect(ledger.view(state, totals, 'project').used_tokens).toBe(36);
  });

  it('unknown usage keeps the hold: never auto-released, only by a person', async () => {
    let now = Date.parse('2026-12-20T00:00:00Z');
    const dir = root();
    const ledger = await strict(dir, () => now);
    await ledger.setLimit('project', { tokens: 100 }, human);
    await ledger.reserve({ operation_id: 'op', agent: 'foker-dev', tokens: 80 });
    await ledger.record({ agent: 'foker-dev', operation_id: 'op', usage: { input: 10 } });
    const settled = await ledger.settle('op', { usage: 'reported' });
    expect(settled.status).toBe('pending_reconciliation');
    await expect(ledger.reserve({ operation_id: 'op2', agent: 'foker-dev', tokens: 30 })).rejects.toThrow();
    await expect(ledger.release('op', agent)).rejects.toThrow(/FKR-BUD-003|person/);
    await ledger.release('op', human);
    await ledger.reserve({ operation_id: 'op2', agent: 'foker-dev', tokens: 30 });
    // Interruption: a reservation whose process died expires into pending, idempotently.
    await ledger.reserve({ operation_id: 'op3', agent: 'foker-dev', tokens: 10 });
    now += 2 * 3600_000;
    const first = await ledger.recover();
    const second = await ledger.recover();
    expect(first.expired).toContain('op3');
    expect(second.expired).toEqual([]);
    const { state } = await ledger.snapshot();
    expect(state.reservations['op3']?.status).toBe('pending_reconciliation');
  });

  it('a torn final line is set aside and never counted; later appends stay valid', async () => {
    const dir = root();
    const ledger = new BudgetLedger(dir);
    await ledger.record({ agent: 'foker-dev', usage: usage(10, 10) });
    appendFileSync(join(dir, BUDGET_PATHS.usage), '{"schema":"foker.budget.usage/1","event_id":"half');
    const torn = await ledger.snapshot();
    expect(torn.log.torn_tail).toBe(true);
    expect(torn.log.events).toHaveLength(1);
    await ledger.record({ agent: 'foker-dev', usage: usage(1, 1) });
    const after = await ledger.snapshot();
    expect(after.log).toMatchObject({ torn_tail: false, bad_lines: 0 });
    expect(after.log.events).toHaveLength(2);
    expect(readdirSync(join(dir, BUDGET_PATHS.recovered))).toHaveLength(1);
  });

  it('an edited line fails its checksum and strict mode refuses new reservations', async () => {
    const dir = root();
    const ledger = await strict(dir);
    await ledger.record({ agent: 'foker-dev', usage: usage(500, 0) });
    const path = join(dir, BUDGET_PATHS.usage);
    writeFileSync(path, readFileSync(path, 'utf8').replace('"input":500', '"input":5'));
    const { log } = await ledger.snapshot();
    expect(log.bad_lines).toBe(1);
    await expect(ledger.reserve({ operation_id: 'x', agent: 'foker-dev', tokens: 1 })).rejects.toThrow(/unreadable/);
  });

  it('switching provider or model keeps the accumulated budget and reports each apart', async () => {
    const ledger = await strict(root());
    await ledger.setLimit('session:s', { tokens: 1000 }, human);
    await ledger.record({
      agent: 'foker-dev',
      session_id: 's',
      provider: 'anthropic',
      model: 'opus',
      usage: usage(300, 100),
    });
    await ledger.record({
      agent: 'foker-dev',
      session_id: 's',
      provider: 'openai',
      model: 'codex',
      format: 'codex',
      usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 50 },
    });
    const { state, totals } = await ledger.snapshot();
    expect(ledger.view(state, totals, 'session:s').used_tokens).toBe(850);
    expect(totals.get('provider:anthropic')?.input).toBe(300);
    expect(totals.get('provider:openai')).toMatchObject({ input: 300, cache_read: 100, output: 50 });
    expect(totals.get('model:codex')?.events).toBe(1);
    await expect(
      ledger.reserve({ operation_id: 'x', agent: 'foker-dev', session_id: 's', tokens: 151 }),
    ).rejects.toThrow();
  });

  it('cache reads count by default and can be excluded only by a person', async () => {
    const ledger = new BudgetLedger(root());
    await ledger.record({
      agent: 'foker-dev',
      format: 'anthropic',
      usage: { input_tokens: 5, output_tokens: 5, cache_read_input_tokens: 990 },
    });
    let snap = await ledger.snapshot();
    expect(ledger.view(snap.state, snap.totals, 'project').used_tokens).toBe(1000);
    await expect(ledger.configure({ settings: { cache_reads: 'exclude' } }, agent)).rejects.toThrow(/person/);
    await ledger.configure({ settings: { cache_reads: 'exclude' } }, human);
    snap = await ledger.snapshot();
    expect(ledger.view(snap.state, snap.totals, 'project').used_tokens).toBe(10);
  });

  it('unknown cost stays unknown; subscriptions get no fictitious amount; catalog costs are estimates', async () => {
    const ledger = new BudgetLedger(root());
    const prices = { input_per_mtok: 3, output_per_mtok: 15, currency: 'USD', version: 'models:abc' };
    const unknown = await ledger.record({ agent: 'foker-dev', usage: usage(1, 1) });
    expect(unknown.event.cost).toMatchObject({ amount: null, source: 'UNKNOWN' });
    const sub = await ledger.record({ agent: 'foker-dev', billing: 'subscription', prices, usage: usage(2, 2) });
    expect(sub.event.cost.amount).toBeNull();
    const est = await ledger.record({ agent: 'foker-dev', billing: 'api', prices, usage: usage(1_000_000, 100_000) });
    expect(est.event.cost).toEqual({
      amount: '4.5',
      currency: 'USD',
      source: 'ESTIMATED',
      pricing_version: 'models:abc',
    });
    const rep = await ledger.record({
      agent: 'foker-dev',
      cost: { amount: '0.1', currency: 'USD' },
      usage: usage(3, 3),
    });
    expect(rep.event.cost.source).toBe('PROVIDER_REPORTED');
    const { totals } = await ledger.snapshot();
    expect(totals.get('project')).toMatchObject({
      cost: { USD: '4.6' },
      cost_unknown_events: 2,
      estimated_cost_events: 1,
    });
  });

  it('monetary limits are checked in exact decimals', async () => {
    const ledger = await strict(root());
    await ledger.setLimit('project', { cost: '1.00', currency: 'USD' }, human);
    for (let i = 0; i < 9; i++)
      await ledger.record({ agent: 'foker-dev', cost: { amount: '0.1', currency: 'USD' }, usage: usage(1, 1) });
    await ledger.reserve({
      operation_id: 'ok',
      agent: 'foker-dev',
      tokens: 1,
      cost: { amount: '0.1', currency: 'USD' },
    });
    await expect(
      ledger.reserve({
        operation_id: 'no',
        agent: 'foker-dev',
        tokens: 1,
        cost: { amount: '0.000000001', currency: 'USD' },
      }),
    ).rejects.toThrow(/cost/);
  });

  it('an agent cannot raise, remove or relax its limits; it can lower them', async () => {
    const ledger = await strict(root());
    await ledger.setLimit('agent:foker-dev', { tokens: 100 }, human);
    await expect(ledger.setLimit('agent:foker-dev', { tokens: 101 }, agent)).rejects.toThrow(/FKR-BUD-003|person/);
    await expect(ledger.setLimit('agent:foker-dev', null, agent)).rejects.toThrow();
    await expect(ledger.configure({ mode: 'advisory' }, agent)).rejects.toThrow();
    await ledger.setLimit('agent:foker-dev', { tokens: 50 }, agent);
    const req = await ledger.request({
      scope: 'agent:foker-dev',
      original: { tokens: 50 },
      confirmed_tokens: 40,
      estimated_pending_tokens: 30,
      remaining_tokens: 10,
      increase: { tokens: 50 },
      reason: 'tests pending',
      pending_work: ['run tests'],
      alternatives: ['use economy tier'],
    });
    await expect(ledger.decide(req.id, true, agent)).rejects.toThrow();
    const decided = await ledger.decide(req.id, true, human);
    expect(decided.status).toBe('approved');
    expect((await ledger.snapshot()).state.limits['agent:foker-dev']).toEqual({ tokens: 100 });
  });

  it('protected phases keep their share: implementation cannot eat testing and review', async () => {
    const ledger = await strict(root());
    await ledger.configure({ settings: { allocation: DEFAULT_ALLOCATION } }, human);
    await ledger.setLimit('task:t', { tokens: 1000 }, human);
    // testing 16% + review 10% = 260 tokens protected.
    await expect(
      ledger.reserve({ operation_id: 'impl', agent: 'foker-dev', task_id: 't', phase: 'implementation', tokens: 741 }),
    ).rejects.toThrow(/protected/);
    await ledger.reserve({
      operation_id: 'impl',
      agent: 'foker-dev',
      task_id: 't',
      phase: 'implementation',
      tokens: 740,
    });
    await ledger.reserve({ operation_id: 'test', agent: 'foker-dev', task_id: 't', phase: 'testing', tokens: 160 });
    await ledger.reserve({ operation_id: 'rev', agent: 'foker-dev', task_id: 't', phase: 'review', tokens: 100 });
  });

  it('advisory and adaptive modes warn but do not block', async () => {
    const ledger = new BudgetLedger(root());
    await ledger.configure({ mode: 'advisory' }, human);
    await ledger.setLimit('project', { tokens: 10 }, human);
    const r = await ledger.reserve({ operation_id: 'x', agent: 'foker-dev', tokens: 11 });
    expect(r).toMatchObject({ granted: true, enforced: false });
    expect(r.warnings[0]).toMatch(/project/);
  });

  it('models.yaml budget is honoured and a local limit can only narrow it', async () => {
    const dir = root();
    const ledger = new BudgetLedger(dir, { legacyBudget: { max_tokens: 500 } });
    await ledger.configure({ mode: 'strict' }, human);
    await ledger.setLimit('project', { tokens: 900 }, human);
    const { state } = await ledger.snapshot();
    expect(ledger.limitFor(state, 'project')).toEqual({ limit: { tokens: 500 }, source: 'min(explicit,models.yaml)' });
    await expect(ledger.reserve({ operation_id: 'x', agent: 'foker-dev', tokens: 501 })).rejects.toThrow();
  });

  it('legacy autofoker usage records are read once, never doubled', async () => {
    const dir = root();
    mkdirSync(join(dir, '.foker/autofoker'), { recursive: true });
    const line = JSON.stringify({
      at: '2026-01-01T00:00:00.000Z',
      agent: 'foker-dev',
      input_tokens: 7,
      output_tokens: 3,
      cost: 0.5,
      currency: 'USD',
      cost_source: 'provider',
    });
    writeFileSync(join(dir, BUDGET_PATHS.legacyUsage), `${line}\n${line}\n`);
    const { log, totals } = await new BudgetLedger(dir).snapshot();
    expect(log.legacy_events).toBe(1);
    expect(totals.get('project')).toMatchObject({ input: 7, output: 3, cost: { USD: '0.5' } });
  });

  it('compaction folds old events without double counting, even if the rewrite is lost', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const dir = root();
    const ledger = new BudgetLedger(dir, { clock: () => now });
    await ledger.record({ event_id: 'old', agent: 'foker-dev', usage: usage(100, 0) });
    const before = readFileSync(join(dir, BUDGET_PATHS.usage), 'utf8');
    now += 40 * 86_400_000;
    await ledger.record({ event_id: 'new', agent: 'foker-dev', usage: usage(1, 0) });
    const result = await ledger.compact({ olderThanDays: 30 });
    expect(result.folded).toBe(1);
    let snap = await ledger.snapshot();
    expect(ledger.view(snap.state, snap.totals, 'project').used_tokens).toBe(101);
    // Simulate a crash after the state write: the old line comes back in the log.
    appendFileSync(join(dir, BUDGET_PATHS.usage), before);
    snap = await ledger.snapshot();
    expect(ledger.view(snap.state, snap.totals, 'project').used_tokens).toBe(101);
    expect((await ledger.record({ event_id: 'old', agent: 'foker-dev', usage: usage(100, 0) })).duplicate).toBe(true);
  });

  it('an imported bundle adds usage and narrows limits, never raises or erases', async () => {
    const a = new BudgetLedger(root());
    await a.setLimit('project', { tokens: 50 }, human);
    await a.record({ event_id: 'x1', agent: 'foker-dev', usage: usage(10, 10) });
    const bundle = await a.exportBundle();
    const b = new BudgetLedger(root());
    await b.setLimit('project', { tokens: 100 }, human);
    await b.record({ event_id: 'x2', agent: 'foker-dev', usage: usage(1, 1) });
    const generous = { ...bundle, state: { ...bundle.state, limits: { project: { tokens: 10_000 } } } };
    expect((await b.importBundle(generous)).narrowed).toEqual([]);
    expect((await b.importBundle(bundle)).narrowed).toEqual(['project']);
    const again = await b.importBundle(bundle);
    expect(again).toMatchObject({ added: 0, skipped: 1 });
    const { state, totals } = await b.snapshot();
    expect(state.limits['project']).toEqual({ tokens: 50 });
    expect(ledger(b, state, totals)).toBe(22);
  });

  it('never stores prompt text: events hold metadata only', async () => {
    const ledger = new BudgetLedger(root());
    const r = await ledger.record({ agent: 'foker-dev', usage: { ...usage(1, 1) } });
    expect(Object.keys(r.event).sort()).not.toContain('prompt');
    await expect(
      ledger.record({ agent: 'foker-dev', usage: { input: 1, output: 1, prompt: 'sk-secret' } as never }),
    ).resolves.toBeTruthy();
    const text = readFileSync(join(ledger.root, BUDGET_PATHS.usage), 'utf8');
    expect(text).not.toContain('sk-secret');
  });

  describe('TLC counterexamples (formal/budget)', () => {
    it('compacted unknown usage reported before its reservation still keeps the reservation unknown', async () => {
      let now = Date.parse('2026-01-01T00:00:00Z');
      const l = new BudgetLedger(root(), { clock: () => now });
      // Out of order: unknown usage for op-1 arrives before the reservation exists.
      await l.record({
        event_id: 'early',
        agent: 'foker-dev',
        operation_id: 'op-1',
        usage: { input: 5, output: null },
      });
      now += 40 * 86_400_000;
      expect((await l.compact({ olderThanDays: 30 })).folded).toBe(1);
      const r = await l.reserve({ operation_id: 'op-1', agent: 'foker-dev', tokens: 100 });
      expect(r.reservation?.consumed_unknown).toBe(true);
      expect(r.reservation?.consumed_tokens).toBe(5);
      const settled = await l.settle('op-1', { usage: 'reported' });
      expect(settled.status).toBe('pending_reconciliation');
    });
    it('compaction never lowers what an open reservation consumed', async () => {
      let now = Date.parse('2026-01-01T00:00:00Z');
      const l = new BudgetLedger(root(), { clock: () => now });
      await l.reserve({ operation_id: 'op-2', agent: 'foker-dev', tokens: 100 });
      await l.record({ event_id: 'a', agent: 'foker-dev', operation_id: 'op-2', usage: usage(30, 10) });
      now += 40 * 86_400_000;
      await l.compact({ olderThanDays: 30 });
      const after = await l.record({ event_id: 'b', agent: 'foker-dev', operation_id: 'op-2', usage: usage(1, 1) });
      expect(after.reservation?.consumed_tokens).toBe(42);
      await l.recover();
      expect((await l.snapshot()).state.reservations['op-2']?.consumed_tokens).toBe(42);
    });
  });

  describe('final review findings (Codex)', () => {
    it('a state compacted before per-operation tallies keeps reservation usage and unknowns', async () => {
      let now = Date.parse('2026-01-01T00:00:00Z');
      const dir = root();
      const l = new BudgetLedger(dir, { clock: () => now });
      await l.reserve({ operation_id: 'op-3', agent: 'foker-dev', tokens: 100 });
      await l.record({ event_id: 'k', agent: 'foker-dev', operation_id: 'op-3', usage: usage(30, 10) });
      await l.record({ event_id: 'u', agent: 'foker-dev', operation_id: 'op-3', usage: { input: 5, output: null } });
      now += 40 * 86_400_000;
      await l.compact({ olderThanDays: 30 });
      // Simulate a state written by the earlier compaction: no per-operation tallies.
      const statePath = join(dir, BUDGET_PATHS.state);
      const raw = JSON.parse(readFileSync(statePath, 'utf8'));
      delete raw.compacted.ops;
      writeFileSync(statePath, JSON.stringify(raw));
      const after = await l.record({ event_id: 'n', agent: 'foker-dev', operation_id: 'op-3', usage: usage(1, 1) });
      expect(after.reservation?.consumed_tokens).toBe(47);
      expect(after.reservation?.consumed_unknown).toBe(true);
      expect((await l.settle('op-3', { usage: 'reported' })).status).toBe('pending_reconciliation');
      expect((await l.snapshot()).state.compacted.ops_partial).toBe(true);
    });
  });

  describe('independent review findings (Codex)', () => {
    it('an explicit limit cannot widen an inherited default without a person', async () => {
      const l = await strict(root());
      await l.setDefault('task', { tokens: 100 }, human);
      await expect(l.setLimit('task:a', { tokens: 1000 }, agent)).rejects.toThrow(/FKR-BUD-003|person/);
      await l.setLimit('task:a', { tokens: 50 }, agent);
    });
    it('a bundle with compacted usage is refused instead of losing it', async () => {
      let now = Date.parse('2026-01-01T00:00:00Z');
      const a = new BudgetLedger(root(), { clock: () => now });
      await a.record({ event_id: 'old', agent: 'foker-dev', usage: usage(100, 0) });
      now += 40 * 86_400_000;
      await a.compact({ olderThanDays: 30 });
      const bundle = await a.exportBundle();
      await expect(new BudgetLedger(root()).importBundle(bundle)).rejects.toThrow(/compacted/);
    });
    it('a cost-limited scope rejects unpriced reservations in strict mode', async () => {
      const l = await strict(root());
      await l.setLimit('project', { cost: '5', currency: 'USD' }, human);
      await expect(l.reserve({ operation_id: 'x', agent: 'foker-dev', tokens: 1 })).rejects.toThrow(/no cost/);
      await expect(
        l.reserve({ operation_id: 'y', agent: 'foker-dev', tokens: 1, cost: { amount: '1', currency: 'EUR' } }),
      ).rejects.toThrow(/no cost/);
      await l.reserve({ operation_id: 'z', agent: 'foker-dev', tokens: 1, cost: { amount: '1', currency: 'USD' } });
    });
    it('a crash between append and state save is repaired from the log', async () => {
      const dir = root();
      const l = new BudgetLedger(dir);
      await l.reserve({ operation_id: 'op', agent: 'foker-dev', tokens: 100 });
      const before = readFileSync(join(dir, BUDGET_PATHS.state), 'utf8');
      await l.record({ event_id: 'e', agent: 'foker-dev', operation_id: 'op', usage: usage(30, 10) });
      writeFileSync(join(dir, BUDGET_PATHS.state), before); // state write lost
      expect((await l.snapshot()).state.reservations['op']?.consumed_tokens).toBe(0);
      const replay = await l.record({ event_id: 'e', agent: 'foker-dev', operation_id: 'op', usage: usage(30, 10) });
      expect(replay.duplicate).toBe(true);
      expect(replay.reservation?.consumed_tokens).toBe(40);
      writeFileSync(join(dir, BUDGET_PATHS.state), before);
      await l.recover();
      expect((await l.snapshot()).state.reservations['op']?.consumed_tokens).toBe(40);
    });
    it('an agent cannot drop the allocation or shrink protected shares', async () => {
      const l = new BudgetLedger(root());
      await l.configure({ settings: { allocation: DEFAULT_ALLOCATION } }, human);
      await expect(l.configure({ settings: { allocation: null } }, agent)).rejects.toThrow(/protected|person/);
      await expect(l.configure({ settings: { protected_phases: ['testing'] } }, agent)).rejects.toThrow();
      const shifted = { ...DEFAULT_ALLOCATION, testing: '0.06', implementation: '0.58' };
      await expect(l.configure({ settings: { allocation: shifted } }, agent)).rejects.toThrow();
      const more = { ...DEFAULT_ALLOCATION, testing: '0.20', implementation: '0.44' };
      await l.configure({ settings: { allocation: more } }, agent);
    });
    it('free text in requests is redacted before it is stored', async () => {
      const l = new BudgetLedger(root());
      const r = await l.request({
        scope: 'project',
        original: { tokens: 1 },
        confirmed_tokens: 0,
        estimated_pending_tokens: 0,
        remaining_tokens: 1,
        increase: { tokens: 1 },
        reason: `need more, key ${['sk', 'ant', 'SYNTHETICabcdefghijklmnopqrstuvwxyz'].join('-')}`,
        pending_work: [],
        alternatives: [],
      });
      expect(r.reason).not.toContain('SYNTHETICabcdefghijklmnop');
    });
    it('an operation id cannot be reused for a closed or different reservation', async () => {
      const l = new BudgetLedger(root());
      await l.reserve({ operation_id: 'op', agent: 'foker-dev', tokens: 10 });
      await expect(l.reserve({ operation_id: 'op', agent: 'foker-dev', tokens: 20 })).rejects.toThrow(/other terms/);
      await l.record({ agent: 'foker-dev', operation_id: 'op', usage: usage(1, 1) });
      await l.settle('op', { usage: 'reported' });
      await expect(l.reserve({ operation_id: 'op', agent: 'foker-dev', tokens: 10 })).rejects.toThrow(/reconciled/);
    });
  });
});

const ledger = (
  l: BudgetLedger,
  state: Parameters<BudgetLedger['view']>[0],
  totals: Parameters<BudgetLedger['view']>[1],
) => l.view(state, totals, 'project').used_tokens;
