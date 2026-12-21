import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import { BUDGET_PATHS, BudgetLedger, buildReport } from '../src/index.js';

const root = () => mkdtempSync(join(tmpdir(), 'budget-schema-'));
const human = { human: true, actor: 'person' };
const stateFile = (dir: string) => join(dir, BUDGET_PATHS.state);
const write = (dir: string, path: string, text: string) => {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), text);
};

async function seeded() {
  const dir = root();
  const ledger = new BudgetLedger(dir);
  await ledger.setLimit('project', { tokens: 1000 }, human);
  await ledger.record({ event_id: 'e1', agent: 'foker-dev', usage: { input: 10, output: 5 } });
  await ledger.reserve({ operation_id: 'op1', agent: 'foker-dev', tokens: 50 });
  return { dir, ledger };
}

describe('budget schemas', () => {
  it('a valid state and usage log round-trip through the schemas', async () => {
    const { dir, ledger } = await seeded();
    const state = JSON.parse(readFileSync(stateFile(dir), 'utf8'));
    expect(validate('budget-state', state).ok).toBe(true);
    const line = readFileSync(join(dir, BUDGET_PATHS.usage), 'utf8').trim();
    expect(validate('budget-usage-event', JSON.parse(line)).ok).toBe(true);
    expect(validate('budget-bundle', await ledger.exportBundle()).ok).toBe(true);
    expect((await new BudgetLedger(dir).loadState()).limits['project']).toEqual({ tokens: 1000 });
  });

  it('an old state without optional fields still loads', async () => {
    const { dir } = await seeded();
    const state = JSON.parse(readFileSync(stateFile(dir), 'utf8'));
    delete state.compacted.ops;
    delete state.settings.protected_phases;
    delete state.settings.retention_days;
    delete state.defaults;
    delete state.history;
    write(dir, BUDGET_PATHS.state, JSON.stringify(state));
    const loaded = await new BudgetLedger(dir).loadState();
    expect(loaded.settings.protected_phases).toEqual(['testing', 'review']);
    expect(loaded.limits['project']).toEqual({ tokens: 1000 });
  });

  it('a corrupted state is FKR-BUD-002', async () => {
    const { dir } = await seeded();
    const state = JSON.parse(readFileSync(stateFile(dir), 'utf8'));
    state.limits.project = { tokens: 'lots' };
    write(dir, BUDGET_PATHS.state, JSON.stringify(state));
    await expect(new BudgetLedger(dir).loadState()).rejects.toMatchObject({ code: 'FKR-BUD-002' });
    state.limits.project = { tokens: 5 };
    state.reservations.op1.status = 'bogus';
    write(dir, BUDGET_PATHS.state, JSON.stringify(state));
    await expect(new BudgetLedger(dir).loadState()).rejects.toMatchObject({ code: 'FKR-BUD-002' });
  });

  it('a schema-invalid usage line is not counted and is reported as bad', async () => {
    const { dir, ledger } = await seeded();
    const good = readFileSync(join(dir, BUDGET_PATHS.usage), 'utf8').trim();
    const broken = JSON.parse(good);
    broken.tokens.input = -5;
    broken.event_id = 'e2';
    appendFileSync(join(dir, BUDGET_PATHS.usage), `${JSON.stringify(broken)}\n`);
    const log = await ledger.readLog();
    expect(log.bad_lines).toBe(1);
    expect(log.events.map((e) => e.event_id)).toEqual(['e1']);
  });

  it('an invalid bundle is refused', async () => {
    const { ledger } = await seeded();
    const bundle = await ledger.exportBundle();
    const bad = { ...bundle, events: [{ ...bundle.events[0], tokens: { input: 'x' } }] };
    const target = new BudgetLedger(root());
    await expect(target.importBundle(bad as never)).rejects.toMatchObject({ code: 'FKR-INP-001' });
    await expect(target.importBundle({ ...bundle, state: { mode: 'yolo' } } as never)).rejects.toMatchObject({
      code: 'FKR-INP-001',
    });
  });

  it('a bundle cannot raise a limit', async () => {
    const { ledger } = await seeded();
    const bundle = await ledger.exportBundle();
    const target = new BudgetLedger(root());
    await target.setLimit('project', { tokens: 100 }, human);
    const generous = { ...bundle, state: { ...bundle.state, limits: { project: { tokens: 10_000 } } } };
    expect((await target.importBundle(generous)).narrowed).toEqual([]);
    expect((await target.loadState()).limits['project']).toEqual({ tokens: 100 });
  });

  it('legacy events with missing counts keep null counts', async () => {
    const dir = root();
    write(
      dir,
      BUDGET_PATHS.legacyUsage,
      `${JSON.stringify({ agent: 'foker-dev', at: '2026-01-01T00:00:00Z', input_tokens: 7 })}\n`,
    );
    const log = await new BudgetLedger(dir).readLog();
    expect(log.bad_lines).toBe(0);
    expect(log.legacy_events).toBe(1);
    expect(log.events[0]?.tokens).toMatchObject({ input: 7, output: null, cache_read: null });
  });

  it('the report schema validates buildReport output', async () => {
    const { dir } = await seeded();
    const report = await buildReport(dir);
    const result = validate('budget-report', report);
    expect(result.ok, JSON.stringify(result.ok ? [] : result.issues)).toBe(true);
    expect(validate('budget-report', { usage: {} }).ok).toBe(false);
  });
});
