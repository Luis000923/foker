import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ActivityEvent,
  activityHash,
  activitySource,
  buildReport,
  detectWaste,
  readActivity,
  recordActivity,
  recordFokerActivity,
} from '../src/budget/index.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-activity-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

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
    source: 'foker_managed',
    ...over,
  };
}

const NEW_KINDS = [
  'task_created',
  'task_planned',
  'context_retrieved',
  'delegated',
  'retried',
  'checkpoint',
  'handoff',
  'validation',
  'reconciled',
  'routed',
] as const;

describe('recordFokerActivity', () => {
  it('records every new kind as foker_managed metadata only', async () => {
    for (const kind of NEW_KINDS)
      await recordFokerActivity(root, {
        kind,
        ref: 'SECRET PROMPT TEXT: do the thing',
        task_id: 'tsk_1',
        content_hash: activityHash('full response text'),
        tokens: 10,
        tokens_saved: 4,
        refs: 2,
        duration_ms: 5,
      });
    const raw = readFileSync(join(root, '.foker/budget/activity.jsonl'), 'utf8');
    expect(raw).not.toContain('SECRET');
    expect(raw).not.toContain('full response');
    const events = await readActivity(root);
    expect(events.map((e) => e.kind)).toEqual([...NEW_KINDS]);
    for (const e of events) {
      expect(e.source).toBe('foker_managed');
      expect(e.key).toMatch(/^[0-9a-f]{16}$/);
      expect(e.tokens_saved).toBe(4);
      expect(e.refs).toBe(2);
      expect(e.duration_ms).toBe(5);
    }
  });

  it('stores explicit host_reported and external_unobservable sources', async () => {
    await recordFokerActivity(root, { kind: 'model_call', ref: 'x', source: 'host_reported' });
    await recordFokerActivity(root, { kind: 'model_call', ref: 'y', source: 'external_unobservable' });
    expect((await readActivity(root)).map((e) => e.source)).toEqual(['host_reported', 'external_unobservable']);
  });

  it('never throws and warns on invalid input or I/O errors', async () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    expect(
      await recordFokerActivity(root, { kind: 'handoff', ref: 'x', task_id: 'bad id with spaces' }, { warn }),
    ).toBeNull();
    expect(await recordFokerActivity(root, { kind: 'handoff', ref: 'x', tokens: -1 }, { warn })).toBeNull();
    // A file where the budget directory should be makes every write fail.
    writeFileSync(join(root, '.foker'), 'not a directory');
    expect(await recordFokerActivity(root, { kind: 'handoff', ref: 'x' }, { warn })).toBeNull();
    expect(warnings).toHaveLength(3);
    expect(warnings.join('\n')).not.toContain('bad id with spaces');
  });

  it('keeps old lines readable and classifies them by kind', async () => {
    mkdirSync(join(root, '.foker/budget'), { recursive: true });
    const old = (kind: string) =>
      JSON.stringify({
        schema: 'foker.budget.activity/1',
        at: '2026-01-01T00:00:00.000Z',
        session_id: null,
        task_id: null,
        agent: 'a',
        kind,
        key: 'k',
        content_hash: null,
        tokens: 1,
        tier: null,
        complexity: null,
        outcome: null,
        tree_hash: null,
        independent: false,
      });
    writeFileSync(
      join(root, '.foker/budget/activity.jsonl'),
      `${['context', 'validate', 'read', 'model_call'].map(old).join('\n')}\n`,
    );
    const events = await readActivity(root);
    expect(events.map((e) => e.source)).toEqual(['foker_managed', 'foker_managed', 'unknown', 'unknown']);
    expect(activitySource({ kind: 'plan', source: 'bogus' })).toBe('foker_managed');
    // A new line written without a source for a host-side kind is not claimed as Foker's.
    await recordActivity(root, {
      session_id: null,
      task_id: null,
      agent: 'a',
      kind: 'tool_result',
      raw_key: 'x',
      content_hash: null,
      tokens: 1,
      tier: null,
      complexity: null,
      outcome: null,
      tree_hash: null,
      independent: false,
    });
    expect((await readActivity(root)).at(-1)?.source).toBe('unknown');
  });
});

describe('detectWaste with Foker-observed events', () => {
  it('confirms repeated validation only when Foker observed both sides', () => {
    const base = { key: 'v', tree_hash: 'T' };
    const both = detectWaste([
      ev({ kind: 'validation', outcome: 'ok', ...base }),
      ev({ kind: 'validation', outcome: 'ok', ...base }),
    ]);
    expect(both.findings[0]).toMatchObject({
      rule: 'repeated-validation',
      evidence: 'confirmed',
      provenance: ['foker_managed'],
    });
    const mixed = detectWaste([
      ev({ kind: 'validation', outcome: 'ok', source: 'host_reported', ...base }),
      ev({ kind: 'validation', outcome: 'ok', ...base }),
    ]);
    expect(mixed.findings[0]).toMatchObject({
      evidence: 'suspected',
      provenance: ['foker_managed', 'host_reported'],
    });
    expect(
      detectWaste([
        ev({ kind: 'validation', outcome: 'ok', ...base }),
        ev({ kind: 'validation', outcome: 'ok', key: 'v', tree_hash: 'T2' }),
      ]).findings,
    ).toEqual([]);
  });

  it('flags a task planned twice with the same content', () => {
    const r = detectWaste([
      ev({ kind: 'task_planned', key: 'p', content_hash: 'h' }),
      ev({ kind: 'task_planned', key: 'p', content_hash: 'h' }),
    ]);
    expect(r.findings[0]).toMatchObject({
      rule: 'repeated-planning',
      evidence: 'confirmed',
      count: 1,
      tokens_wasted: 100,
    });
    expect(
      detectWaste([
        ev({ kind: 'task_planned', key: 'p', content_hash: 'h1' }),
        ev({ kind: 'task_planned', key: 'p', content_hash: 'h2' }),
      ]).findings,
    ).toEqual([]);
  });

  it('flags redundant delegations but not independent ones', () => {
    const r = detectWaste([
      ev({ kind: 'delegated', key: 'd', outcome: 'ok' }),
      ev({ kind: 'delegated', key: 'd', outcome: 'ok' }),
      ev({ kind: 'delegated', key: 'e', outcome: 'ok' }),
      ev({ kind: 'delegated', key: 'e', outcome: 'ok', independent: true }),
    ]);
    const waste = r.findings.filter((f) => !f.justified);
    expect(waste).toHaveLength(1);
    expect(waste[0]).toMatchObject({ rule: 'redundant-delegation', evidence: 'confirmed' });
    expect(r.findings.filter((f) => f.justified)).toHaveLength(1);
  });

  it('flags retries without progress and handoffs that resend unchanged content', () => {
    const retry = detectWaste([
      ev({ kind: 'retried', key: 'r', outcome: 'fail', tree_hash: 'T' }),
      ev({ kind: 'retried', key: 'r', outcome: 'fail', tree_hash: 'T' }),
    ]);
    expect(retry.findings[0]).toMatchObject({ rule: 'identical-retry', evidence: 'confirmed' });
    const handoff = detectWaste([
      ev({ kind: 'handoff', key: 'h', content_hash: 'H', tokens: 900 }),
      ev({ kind: 'handoff', key: 'h', content_hash: 'H', tokens: 900 }),
      ev({ kind: 'handoff', key: 'h', content_hash: 'H2', tokens: 900 }),
    ]);
    expect(handoff.findings).toHaveLength(1);
    expect(handoff.findings[0]).toMatchObject({ rule: 'redundant-handoff', count: 1, tokens_wasted: 900 });
    expect(
      detectWaste([
        ev({ kind: 'handoff', key: 'h', content_hash: 'H', session_id: 's1' }),
        ev({ kind: 'handoff', key: 'h', content_hash: 'H', session_id: 's2' }),
      ]).findings,
    ).toEqual([]);
  });

  it('treats context_retrieved like context for rebuild detection', () => {
    const r = detectWaste([
      ev({ kind: 'context_retrieved', key: 'c', content_hash: 'S', tokens: 3000 }),
      ev({ kind: 'context_retrieved', key: 'c', content_hash: 'S', tokens: 3000 }),
    ]);
    expect(r.findings[0]).toMatchObject({ rule: 'full-context-rebuild', evidence: 'confirmed' });
  });
});

describe('buildReport activity provenance and measured savings', () => {
  it('reports no measured savings without recorded events', async () => {
    await recordFokerActivity(root, { kind: 'handoff', ref: 'x', tokens: 10 });
    const r = await buildReport(root);
    expect(r.savings.measured.tokens_saved).toBeNull();
  });

  it('sums tokens_saved from foker_managed context_retrieved events only', async () => {
    await recordFokerActivity(root, { kind: 'context_retrieved', ref: 'a', tokens: 100, tokens_saved: 400 });
    await recordFokerActivity(root, { kind: 'context_retrieved', ref: 'b', tokens: 100, tokens_saved: 100 });
    await recordFokerActivity(root, {
      kind: 'context_retrieved',
      ref: 'c',
      source: 'host_reported',
      tokens_saved: 9999,
    });
    await recordFokerActivity(root, { kind: 'handoff', ref: 'h', tokens_saved: 7777 });
    const r = await buildReport(root);
    expect(r.savings.measured.tokens_saved).toBe(500);
    expect(r.savings.measured.source).toContain('not provider billing');
    expect(r.savings.simulated.tokens_saved).toBeNull();
    expect(r.activity.total).toBe(4);
    expect(r.activity.by_source).toMatchObject({ foker_managed: 3, host_reported: 1, external_unobservable: 0 });
    expect(r.activity.by_kind['context_retrieved']).toBe(3);
  });
});
