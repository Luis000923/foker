/**
 * Issue #26 conformance: random action sequences mirroring formal/budget/Budget.tla run against a real
 * BudgetLedger, plus a real multi-process strict-reservation race. Seeded PRNG, temp dirs, no network.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BudgetLedger, type BudgetState, type RecordInput } from '../src/budget/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = resolve(here, '..', 'dist', 'index.js');
const HUMAN = { human: true, actor: 't' };

/** mulberry32: small deterministic PRNG. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const codeOf = (e: unknown) => (e as { code?: string }).code;
const stable = (s: BudgetState) => JSON.stringify({ ...s, updated_at: '' });

let root: string;
let donor: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'foker-bm-'));
  donor = await mkdtemp(join(tmpdir(), 'foker-bm-donor-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(donor, { recursive: true, force: true });
});

const OPS = ['op0', 'op1', 'op2', 'op3'];
const EVENTS = Array.from({ length: 10 }, (_, i) => `ev${i}`);
const AT = '2026-01-01T00:00:00.000Z';
/** Every event id has fixed content, so a replay is identical. Every 4th event has an unknown category. */
const eventTokens = (i: number) => 1 + (i % 5);
const eventUsage = (i: number) => {
  const u: Record<string, number> = { input: eventTokens(i), output: 0, cache_read: 0, reasoning: 0 };
  if (i % 4 !== 0) u['cache_write'] = 0;
  return u;
};

describe('budget ledger conforms to the TLA+ model (random sequences)', () => {
  for (const seed of [1, 7, 42, 2026, 90210]) {
    it(`seed ${seed}`, async () => {
      const rnd = prng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
      let clock = Date.parse(AT);
      const ledger = new BudgetLedger(root, { clock: () => clock });
      await ledger.configure({ mode: 'strict' }, HUMAN);
      let limit = 40;
      await ledger.setLimit('project', { tokens: limit }, HUMAN);
      let breach = false;
      const recorded = new Map<string, number>(); // distinct event id -> tokens
      const reserved = new Set<string>();
      const inputs = new Map<string, RecordInput>();
      let importSeq = 0;

      const view = async () => {
        const { state, totals } = await ledger.snapshot();
        return { state, v: ledger.view(state, totals, 'project') };
      };

      for (let step = 0; step < 70; step++) {
        const before = (await ledger.snapshot()).state;
        const action = pick([
          'reserve',
          'reserve',
          'record',
          'record',
          'record',
          'settle',
          'release',
          'crash',
          'lower',
          'raise',
          'import',
          'switch',
        ]);
        let humanRelease: string | null = null;
        let effectful = false; // Record / limit narrowing / import may record a breach

        if (action === 'reserve') {
          const op = pick(OPS);
          const n = 1 + Math.floor(rnd() * 8);
          const known = reserved.has(op);
          const { state, v } = await view();
          try {
            const r = await ledger.reserve({
              operation_id: op,
              agent: 'agent-a',
              tokens: n,
              session_id: `s${step % 2}`,
            });
            expect(r.granted).toBe(true);
            if (known) expect(r.existing).toBe(true);
            else {
              reserved.add(op);
              // A strict grant must have fit: used + held + n <= limit.
              expect(v.used_tokens + ledger.held(state, 'project') + n).toBeLessThanOrEqual(limit);
            }
          } catch (e) {
            if (known) {
              // Reusing an operation id with other terms, or after it closed, is refused (review finding 7).
              expect(codeOf(e)).toBe('FKR-INP-001');
            } else {
              expect(codeOf(e)).toBe('FKR-BUD-001');
              expect(v.used_tokens + ledger.held(state, 'project') + n).toBeGreaterThan(limit);
            }
          }
        } else if (action === 'record') {
          const i = Math.floor(rnd() * EVENTS.length);
          const id = EVENTS[i] as string;
          const first = !recorded.has(id);
          if (first) {
            const op = rnd() < 0.8 ? pick(OPS) : undefined;
            inputs.set(id, {
              event_id: id,
              at: AT,
              agent: 'agent-a',
              session_id: `s${step % 2}`,
              ...(op ? { operation_id: op } : {}),
              usage: eventUsage(i),
            });
          }
          const input = inputs.get(id) as RecordInput;
          if (first) {
            const r = await ledger.record(input);
            expect(r.duplicate).toBe(false);
            recorded.set(id, eventTokens(i));
            effectful = true;
          } else {
            const snap = stable((await ledger.snapshot()).state);
            const events = (await ledger.snapshot()).log.events.length;
            const r = await ledger.record(input);
            expect(r.duplicate).toBe(true);
            expect(stable((await ledger.snapshot()).state)).toBe(snap);
            expect((await ledger.snapshot()).log.events.length).toBe(events);
            // Same id with different content is rejected and changes nothing.
            await expect(ledger.record({ ...input, usage: { ...eventUsage(i), input: 99 } })).rejects.toMatchObject({
              code: 'FKR-INP-001',
            });
            expect(stable((await ledger.snapshot()).state)).toBe(snap);
          }
        } else if (action === 'settle') {
          const op = pick(OPS);
          if (reserved.has(op)) await ledger.settle(op, { usage: rnd() < 0.5 ? 'reported' : 'unknown' });
        } else if (action === 'release') {
          const op = pick(OPS);
          if (reserved.has(op)) {
            await expect(ledger.release(op, { human: false, actor: 'a' })).rejects.toMatchObject({
              code: 'FKR-BUD-003',
            });
            if (rnd() < 0.3) {
              await ledger.release(op, HUMAN);
              humanRelease = op;
            }
          }
        } else if (action === 'crash') {
          clock += 4000 * 1000; // past the 3600 s TTL
          await ledger.recover();
          const once = stable((await ledger.snapshot()).state);
          const again = await ledger.recover();
          expect(again.expired).toEqual([]);
          expect(again.reconciled).toEqual([]);
          expect(stable((await ledger.snapshot()).state)).toBe(once);
        } else if (action === 'lower') {
          const to = 1 + Math.floor(rnd() * limit);
          await ledger.setLimit('project', { tokens: to }, { human: false, actor: 'agent' });
          limit = to;
          effectful = true;
        } else if (action === 'raise') {
          await expect(
            ledger.setLimit('project', { tokens: limit + 1 }, { human: false, actor: 'agent' }),
          ).rejects.toMatchObject({
            code: 'FKR-BUD-003',
          });
          if (rnd() < 0.2) {
            limit += 5;
            await ledger.setLimit('project', { tokens: limit }, HUMAN);
          }
        } else if (action === 'import') {
          const d = new BudgetLedger(donor, { clock: () => clock });
          const id = `imp${importSeq++}`;
          const tokens = 1 + Math.floor(rnd() * 3);
          await d.record({
            event_id: id,
            at: AT,
            agent: 'agent-a',
            usage: { input: tokens, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
          });
          const bundle = await d.exportBundle();
          const r = await ledger.importBundle(bundle);
          expect(r.added).toBe(1);
          recorded.set(id, tokens);
          const again = await ledger.importBundle(bundle);
          expect(again.added).toBe(0); // union of events, no double count
          effectful = true;
        } else {
          // Provider or session switch: a record under another provider adds usage once, never twice.
          const id = `sw${step}`;
          const r = await ledger.record({
            event_id: id,
            at: AT,
            agent: 'agent-a',
            provider: pick(['pa', 'pb']),
            session_id: `s${step % 3}`,
            usage: { input: 1, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
          });
          expect(r.duplicate).toBe(false);
          recorded.set(id, 1);
          effectful = true;
        }

        const { state, v } = await view();
        // Counted project usage equals the sum over distinct event ids.
        const expected = [...recorded.values()].reduce((a, b) => a + b, 0);
        expect(v.used_tokens).toBe(expected);
        expect(v.totals.events).toBe(recorded.size);
        const held = ledger.held(state, 'project');
        if (effectful && v.used_tokens + held > limit) breach = true;
        if (!breach) expect(v.used_tokens + held).toBeLessThanOrEqual(limit);
        // Overrun is recorded on the reservation.
        for (const r of Object.values(state.reservations))
          expect(r.overrun_tokens).toBe(Math.max(0, r.consumed_tokens - r.tokens));
        // A pending hold never turns released without a person.
        for (const r of Object.values(before.reservations))
          if (r.status === 'pending_reconciliation' && state.reservations[r.operation_id]?.status === 'released')
            expect(humanRelease).toBe(r.operation_id);
        expect(state.limits['project']?.tokens).toBe(limit);
      }
    }, 25_000);
  }
});

describe('budget ledger across real processes', () => {
  it('grants exactly the affordable number of strict reservations', async () => {
    expect(existsSync(distIndex), 'run `pnpm --filter @foker/autofoker build` first').toBe(true);
    const ledger = new BudgetLedger(root);
    await ledger.configure({ mode: 'strict' }, HUMAN);
    await ledger.setLimit('project', { tokens: 10 }, HUMAN);
    const script = `
      const [dist, root, id] = process.argv.slice(1);
      const { BudgetLedger } = await import(dist);
      const l = new BudgetLedger(root);
      for (let attempt = 0; attempt < 200; attempt++) {
        try {
          const r = await l.reserve({ operation_id: 'proc-' + id, agent: 'agent-a', tokens: 3 });
          console.log(JSON.stringify({ granted: r.granted }));
          process.exit(0);
        } catch (e) {
          if (e && e.code === 'FKR-BUD-001') { console.log(JSON.stringify({ granted: false })); process.exit(0); }
          await new Promise((res) => setTimeout(res, 20 + attempt));
        }
      }
      console.log(JSON.stringify({ error: 'gave up' }));
    `;
    const total = 8;
    const run = (i: number) =>
      new Promise<{ granted?: boolean; error?: string }>((done, fail) => {
        const child = spawn(
          process.execPath,
          ['--input-type=module', '-e', script, pathToFileURL(distIndex).href, root, String(i)],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let out = '';
        let err = '';
        child.stdout.on('data', (c) => {
          out += c;
        });
        child.stderr.on('data', (c) => {
          err += c;
        });
        child.on('error', fail);
        child.on('close', (code) => {
          if (code !== 0) return fail(new Error(`child ${i} exited ${code}: ${err.slice(0, 300)}`));
          done(JSON.parse(out.trim().split('\n').pop() ?? '{}'));
        });
      });
    const results = await Promise.all(Array.from({ length: total }, (_, i) => run(i)));
    expect(results.every((r) => r.error === undefined)).toBe(true);
    const granted = results.filter((r) => r.granted).length;
    expect(granted).toBe(3); // floor(10 / 3)
    const { state, totals } = await ledger.snapshot();
    const v = ledger.view(state, totals, 'project');
    expect(Object.keys(state.reservations)).toHaveLength(3);
    expect(v.held_tokens).toBe(9);
    expect(v.used_tokens + v.held_tokens).toBeLessThanOrEqual(10);
  }, 30_000);
});
