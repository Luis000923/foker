import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ActivityEvent, activityKey, detectWaste, readActivity, recordActivity } from '../src/budget/waste.js';

let n = 0;
function ev(over: Partial<ActivityEvent> & { kind: ActivityEvent['kind']; key: string }): ActivityEvent {
  n += 1;
  return {
    schema: 'foker.budget.activity/1',
    at: new Date(1_700_000_000_000 + n * 1000).toISOString(),
    session_id: 's1',
    task_id: 't1',
    agent: 'a',
    content_hash: null,
    tokens: 100,
    tier: null,
    complexity: null,
    outcome: null,
    tree_hash: null,
    independent: false,
    ...over,
  };
}

const rules = (events: ActivityEvent[]) => detectWaste(events).findings;

describe('detectWaste', () => {
  it('flags a repeated read with unchanged content as confirmed', () => {
    const r = detectWaste([
      ev({ kind: 'read', key: 'k', content_hash: 'h1', tokens: 50 }),
      ev({ kind: 'read', key: 'k', content_hash: 'h1', tokens: 50 }),
    ]);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ rule: 'repeated-read', evidence: 'confirmed', count: 1, tokens_wasted: 50 });
    expect(r.tokens_wasted_confirmed).toBe(50);
  });

  it('does not flag a read after the content changed', () => {
    expect(
      rules([ev({ kind: 'read', key: 'k', content_hash: 'h1' }), ev({ kind: 'read', key: 'k', content_hash: 'h2' })]),
    ).toEqual([]);
  });

  it('does not flag repetition across different tasks', () => {
    expect(
      rules([
        ev({ kind: 'read', key: 'k', content_hash: 'h1', task_id: 't1' }),
        ev({ kind: 'read', key: 'k', content_hash: 'h1', task_id: 't2' }),
      ]),
    ).toEqual([]);
  });

  it('flags duplicate queries', () => {
    const f = rules([
      ev({ kind: 'query', key: 'q', content_hash: 'h' }),
      ev({ kind: 'query', key: 'q', content_hash: 'h' }),
    ]);
    expect(f.map((x) => x.rule)).toEqual(['duplicate-query']);
  });

  it('flags full context rebuilds only above the floor', () => {
    const big = (t: number) => ev({ kind: 'context', key: 'c', content_hash: 'set', tokens: t });
    expect(rules([big(500), big(500)])).toEqual([]);
    expect(rules([big(5000), big(5000)]).map((x) => x.rule)).toContain('full-context-rebuild');
  });

  it('flags an identical retry only without progress', () => {
    const fail = ev({ kind: 'retry', key: 'r', outcome: 'fail', tree_hash: 'T' });
    expect(rules([fail, ev({ kind: 'retry', key: 'r', tree_hash: 'T' })]).map((x) => x.rule)).toEqual([
      'identical-retry',
    ]);
    expect(rules([fail, ev({ kind: 'retry', key: 'r', tree_hash: 'T2' })])).toEqual([]);
  });

  it('flags redundant delegation but justifies an independent review', () => {
    const first = ev({ kind: 'delegate', key: 'd', outcome: 'ok' });
    const waste = detectWaste([first, ev({ kind: 'delegate', key: 'd' })]);
    expect(waste.findings[0]).toMatchObject({ rule: 'redundant-delegation', justified: false });
    expect(waste.tokens_wasted_confirmed).toBe(100);

    const review = detectWaste([first, ev({ kind: 'delegate', key: 'd', independent: true, agent: 'codex' })]);
    expect(review.findings[0]).toMatchObject({ justified: true });
    expect(review.findings[0]?.justification).toBeTruthy();
    expect(review.tokens_wasted_confirmed).toBe(0);

    expect(rules([ev({ kind: 'delegate', key: 'd', outcome: 'fail' }), ev({ kind: 'delegate', key: 'd' })])).toEqual(
      [],
    );
  });

  it('flags repeated validation on an unchanged passing tree', () => {
    const f = rules([
      ev({ kind: 'validate', key: 'v', outcome: 'ok', tree_hash: 'T' }),
      ev({ kind: 'validate', key: 'v', outcome: 'ok', tree_hash: 'T' }),
    ]);
    expect(f.map((x) => x.rule)).toEqual(['repeated-validation']);
    expect(
      rules([
        ev({ kind: 'validate', key: 'v', outcome: 'ok', tree_hash: 'T' }),
        ev({ kind: 'validate', key: 'v', outcome: 'ok', tree_hash: 'U' }),
      ]),
    ).toEqual([]);
  });

  it('flags planning above two identical plans', () => {
    const p = () => ev({ kind: 'plan', key: 'p', content_hash: 'P' });
    expect(rules([p(), p()])).toEqual([]);
    expect(rules([p(), p(), p()])[0]).toMatchObject({ rule: 'repeated-planning', count: 1 });
  });

  it('marks size and tier rules as suspected', () => {
    const r = detectWaste(
      [
        ev({ kind: 'model_call', key: 'm', tier: 'frontier', complexity: 'low' }),
        ev({ kind: 'tool_result', key: 'x', tokens: 9000 }),
        ev({ kind: 'context', key: 'c', tokens: 25_000 }),
      ],
      {},
    );
    expect(r.findings.map((f) => f.rule).sort()).toEqual([
      'expensive-model',
      'irrelevant-transfer',
      'long-tool-result',
      'oversized-context',
    ]);
    expect(r.findings.every((f) => f.evidence === 'suspected')).toBe(true);
    expect(r.tokens_wasted_confirmed).toBe(0);
    expect(r.tokens_wasted_suspected).toBe(1000 + 5000 + 25_000);
  });

  it('flags delivered context that was never used', () => {
    const used = activityKey('used');
    const f = rules([
      ev({ kind: 'context', key: used }),
      ev({ kind: 'context', key: 'unused' }),
      ev({ kind: 'read', key: used, content_hash: 'h' }),
    ]);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: 'irrelevant-transfer', evidence: 'suspected', count: 1 });
  });
});

describe('activity log', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'foker-activity-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const base = {
    session_id: 's1',
    task_id: null,
    agent: 'a',
    kind: 'read' as const,
    content_hash: 'abc',
    tokens: 10,
    tier: null,
    complexity: null,
    outcome: null,
    tree_hash: null,
    independent: false,
  };

  it('hashes the key and never stores raw text', async () => {
    const e = await recordActivity(root, { ...base, raw_key: 'secret/path.ts' }, () => 1_700_000_000_000);
    expect(e.key).toBe(activityKey('secret/path.ts'));
    expect(e.key).toMatch(/^[0-9a-f]{16}$/);
    const events = await readActivity(root);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('secret/path.ts');
  });

  it('skips torn and invalid lines', async () => {
    await recordActivity(root, { ...base, raw_key: 'a' });
    writeFileSync(join(root, '.foker/budget/activity.jsonl'), '{"schema":"x"}\n{torn', { flag: 'a' });
    await recordActivity(root, { ...base, raw_key: 'b' });
    expect(await readActivity(root)).toHaveLength(2);
  });

  it('returns nothing when the log is missing and rejects bad ids', async () => {
    expect(await readActivity(root)).toEqual([]);
    await expect(recordActivity(root, { ...base, raw_key: 'a', session_id: 'bad id\n' })).rejects.toThrow();
  });

  it('keeps concurrent appends intact', async () => {
    await Promise.all(Array.from({ length: 30 }, (_, i) => recordActivity(root, { ...base, raw_key: `k${i}` })));
    expect(await readActivity(root)).toHaveLength(30);
  });
});
