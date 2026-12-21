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

describe('ContextLedger shared run scope', () => {
  it('reuses a delivery of another session of the same run, by hash, and adopts it', async () => {
    const ledger = new ContextLedger(root, clock);
    const a = await ledger.plan('a', [item('x.ts', 'h1', 40)], 'r');
    await ledger.commit('a', a.send, { run: 'r' });
    const b = await ledger.plan('b', [item('x.ts', 'h1', 40)], 'r');
    expect(b.reuse).toMatchObject([{ path: 'x.ts', source: 'run', by: 'a' }]);
    expect(b.tokens_saved).toBe(40);
    await ledger.commit('b', b.send, { run: 'r', adopted: b.reuse });
    // b now holds it in its own session too, with no run needed.
    expect((await ledger.plan('b', [item('x.ts', 'h1')])).reuse[0]?.source).toBe('session');
  });

  it('invalidates only the changed hash, never essential items, never other runs', async () => {
    const ledger = new ContextLedger(root, clock);
    await ledger.commit('a', [item('x.ts', 'h1'), item('y.ts', 'k1'), item('rules.md', 'r1')], { run: 'r' });
    const plan = await ledger.plan('b', [item('x.ts', 'h2'), item('y.ts', 'k1'), item('rules.md', 'r1', 5, true)], 'r');
    expect(plan.invalidated).toEqual([{ path: 'x.ts', previous: 'h1', current: 'h2' }]);
    expect(plan.reuse.map((r) => r.path)).toEqual(['y.ts']);
    expect(plan.send.map((s) => s.path)).toEqual(['x.ts', 'rules.md']);
    expect((await ledger.plan('b', [item('y.ts', 'k1')], 'other')).reuse).toEqual([]);
  });

  it('keeps session ids and run keys apart and rejects a forged run key', async () => {
    const ledger = new ContextLedger(root, clock);
    await expect(ledger.plan('run~r', [])).rejects.toThrow();
    await expect(ledger.plan('s', [], 'a/b')).rejects.toThrow();
    await ledger.commit('s', [item('x.ts', 'h')], { run: 'r' });
    expect(existsSync(join(root, '.foker/budget/context/run~r.json'))).toBe(true);
    const data = JSON.parse(readFileSync(join(root, '.foker/budget/context/run~r.json'), 'utf8'));
    expect(Object.keys(data.entries['x.ts']).sort()).toEqual(['at', 'by', 'content_hash', 'path', 'tokens']);
  });

  it('delivers a duplicate path and hash inside one pack once', async () => {
    const ledger = new ContextLedger(root, clock);
    const plan = await ledger.plan('s', [item('x.ts', 'h', 7), item('x.ts', 'h', 7)]);
    expect(plan.send).toHaveLength(1);
  });
});
