import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ContextLedger, MAX_CONTEXT_ENTRIES } from '../src/budget/context-cache.js';

let root: string;
let now: number;
const clock = () => now++;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-ctx-'));
  now = 1_700_000_000_000;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const item = (path: string, hash: string, tokens = 10, essential?: boolean) => ({
  path,
  content_hash: hash,
  tokens,
  ...(essential === undefined ? {} : { essential }),
});

describe('ContextLedger', () => {
  it('sends everything on first delivery then reuses unchanged items', async () => {
    const ledger = new ContextLedger(root, clock);
    const first = await ledger.plan('s', [item('a.ts', 'h1', 30), item('b.ts', 'h2', 20)]);
    expect(first.send).toHaveLength(2);
    expect(first.reuse).toEqual([]);
    await ledger.commit('s', first.send);
    const second = await ledger.plan('s', [item('a.ts', 'h1', 30), item('b.ts', 'h2', 20)]);
    expect(second.send).toEqual([]);
    expect(second.reuse.map((r) => r.path)).toEqual(['a.ts', 'b.ts']);
    expect(second.tokens_saved).toBe(50);
  });

  it('invalidates and resends a changed hash', async () => {
    const ledger = new ContextLedger(root, clock);
    await ledger.commit('s', [item('a.ts', 'h1')]);
    const plan = await ledger.plan('s', [item('a.ts', 'h2')]);
    expect(plan.invalidated).toEqual([{ path: 'a.ts', previous: 'h1', current: 'h2' }]);
    expect(plan.send.map((s) => s.content_hash)).toEqual(['h2']);
    expect(plan.tokens_saved).toBe(0);
  });

  it('always sends essential items', async () => {
    const ledger = new ContextLedger(root, clock);
    await ledger.commit('s', [item('rules.md', 'h1')]);
    const plan = await ledger.plan('s', [item('rules.md', 'h1', 10, true)]);
    expect(plan.send).toHaveLength(1);
    expect(plan.reuse).toEqual([]);
    expect(plan.tokens_saved).toBe(0);
  });

  it('isolates sessions, supports invalidate and clear', async () => {
    const ledger = new ContextLedger(root, clock);
    await ledger.commit('s1', [item('a.ts', 'h')]);
    expect((await ledger.plan('s2', [item('a.ts', 'h')])).reuse).toEqual([]);
    expect(await ledger.invalidate('s1', ['a.ts', 'missing.ts'])).toBe(1);
    expect((await ledger.plan('s1', [item('a.ts', 'h')])).reuse).toEqual([]);
    await ledger.commit('s1', [item('a.ts', 'h')]);
    await ledger.clear('s1');
    expect((await ledger.plan('s1', [item('a.ts', 'h')])).reuse).toEqual([]);
  });

  it('rejects unsafe session ids and writes no path outside the cache', async () => {
    const ledger = new ContextLedger(root, clock);
    for (const bad of ['../x', 'a/b', '', 'x'.repeat(65), '..']) await expect(ledger.plan(bad, [])).rejects.toThrow();
  });

  it('stores metadata only', async () => {
    const ledger = new ContextLedger(root, clock);
    await ledger.commit('s', [item('a.ts', 'h1', 5)]);
    const file = join(root, '.foker/budget/context/s.json');
    expect(existsSync(file)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries['a.ts']).sort()).toEqual([
      'at',
      'content_hash',
      'path',
      'tokens',
    ]);
  });

  it('survives a corrupt cache file by resending', async () => {
    const ledger = new ContextLedger(root, clock);
    await ledger.commit('s', [item('a.ts', 'h1')]);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(root, '.foker/budget/context/s.json'), '{not json');
    const plan = await ledger.plan('s', [item('a.ts', 'h1')]);
    expect(plan.send).toHaveLength(1);
  });

  it('bounds entries dropping the oldest', async () => {
    const ledger = new ContextLedger(root, clock);
    const many = Array.from({ length: MAX_CONTEXT_ENTRIES + 3 }, (_, i) => item(`f${i}.ts`, 'h'));
    for (let i = 0; i < many.length; i += 1000) await ledger.commit('s', many.slice(i, i + 1000));
    const data = JSON.parse(readFileSync(join(root, '.foker/budget/context/s.json'), 'utf8'));
    expect(Object.keys(data.entries)).toHaveLength(MAX_CONTEXT_ENTRIES);
    expect(data.entries['f0.ts']).toBeUndefined();
    expect(data.entries[`f${MAX_CONTEXT_ENTRIES + 2}.ts`]).toBeDefined();
  });
});
