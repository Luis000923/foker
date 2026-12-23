import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TaskStore } from '@foker/engine';
import { describe, expect, it } from 'vitest';
import {
  BudgetLedger,
  type BudgetMode,
  buildReport,
  claimItem,
  readActivity,
  reclaimDeadHolds,
  reconcile,
} from '../src/index.js';
import { planned, project } from './helpers.js';

const human = { human: true, actor: 'person' };
const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');

async function setup(mode: BudgetMode = 'adaptive') {
  const env = await project();
  await planned(env.root, 'full');
  const ledger = new BudgetLedger(env.root);
  await ledger.configure({ mode }, human);
  await ledger.setLimit('project', { tokens: 1_000_000 }, human);
  return { ...env, ledger };
}

/** A claim-shaped reservation of 100k for a real task, with the usage and end state asked for. */
async function hold(
  root: string,
  ledger: BudgetLedger,
  name: string,
  options: { usage?: 'complete' | 'partial' | 'none'; end?: 'cancel' | 'live'; settle?: boolean } = {},
) {
  const tasks = new TaskStore(root, { maxActive: 50 });
  const task = await tasks.begin({
    description: name,
    scope: { paths: [`${name}/**`] },
    profile: 'default',
    max_attempts: 3,
    client_token: name,
  });
  const operation = `claim-${task.task_id}`;
  await ledger.reserve({ operation_id: operation, agent: 'foker-dev', task_id: task.task_id, tokens: 100_000 });
  const usage = options.usage ?? 'complete';
  if (usage !== 'none')
    await ledger.record({
      event_id: `use-${name}`,
      agent: 'foker-dev',
      task_id: task.task_id,
      operation_id: operation,
      usage: usage === 'complete' ? { input: 1000, output: 0 } : { input: 1000 },
    });
  if (options.settle) await ledger.settle(operation, { usage: 'unknown' });
  if ((options.end ?? 'cancel') === 'cancel') await tasks.cancel(task.task_id, 'cancel');
  return { operation, taskId: task.task_id };
}

const statusOf = async (ledger: BudgetLedger, op: string) => (await ledger.loadState()).reservations[op]?.status;

describe('reclaim_reservations', () => {
  it('releases only provably dead holds and is idempotent', async () => {
    const { root, ledger } = await setup();
    const dead = await hold(root, ledger, 'dead');
    const gone = await hold(root, ledger, 'gone', { end: 'live' });
    rmSync(join(root, '.foker/tasks', `${gone.taskId}.json`));
    const kept = [
      await hold(root, ledger, 'live', { end: 'live' }),
      await hold(root, ledger, 'silent', { usage: 'none' }),
      await hold(root, ledger, 'partial', { usage: 'partial' }),
      await hold(root, ledger, 'pending', { settle: true }),
    ];
    const corrupt = await hold(root, ledger, 'corrupt');
    writeFileSync(join(root, '.foker/tasks', `${corrupt.taskId}.json`), '{"state":');
    // A manual reservation has no owner task: never touched.
    await ledger.reserve({ operation_id: 'manual-1', agent: 'foker-dev', tokens: 500 });

    const before = (await ledger.loadState()).reservations;
    const first = await reclaimDeadHolds(root, ledger);
    expect(first.released.sort()).toEqual([dead.operation, gone.operation].sort());
    expect(first.before - first.after).toBe(2 * 99_000);
    expect(await statusOf(ledger, dead.operation)).toBe('reconciled');
    for (const k of [...kept, corrupt]) expect(await statusOf(ledger, k.operation)).toBe(before[k.operation]?.status);
    expect(await statusOf(ledger, kept[3]?.operation as string)).toBe('pending_reconciliation');
    expect(await statusOf(ledger, 'manual-1')).toBe('active');
    expect((await reclaimDeadHolds(root, ledger)).released).toEqual([]);
  }, 60_000);

  it('closes nothing while the usage log has unreadable lines', async () => {
    const { root, ledger } = await setup();
    const dead = await hold(root, ledger, 'dead');
    appendFileSync(join(root, '.foker/budget/usage.jsonl'), 'not json\n');
    expect((await reclaimDeadHolds(root, ledger)).released).toEqual([]);
    expect(await statusOf(ledger, dead.operation)).toBe('active');
  }, 60_000);

  it('a claim under pressure reclaims first, with held tokens before and after', async () => {
    const { root, ledger } = await setup();
    const dead = await hold(root, ledger, 'dead');
    await ledger.record({ event_id: 'seed', agent: 'foker-dev', usage: { input: 800_000, output: 0 } });
    const brief = await claimItem(root, 'P01');
    const effect = brief.decision.adaptive?.effects.find((e) => e.effect === 'reclaim_reservations');
    expect(effect).toMatchObject({ status: 'APPLIED', evidence: { unit: 'tokens', kind: 'hold' } });
    expect((effect?.evidence?.before ?? 0) - (effect?.evidence?.after ?? 0)).toBe(99_000);
    expect(await statusOf(ledger, dead.operation)).toBe('reconciled');
    const events = (await readActivity(root)).filter((e) => e.effect === 'reclaim_reservations');
    expect(events).toHaveLength(1);
    const report = await buildReport(root);
    expect(report.adaptive.holds_reduced['tokens']?.events).toBeGreaterThanOrEqual(1);
    expect(report.adaptive.savings.tokens_saved).toBeNull();
  }, 60_000);

  it('a claim with nothing dead reports the effect as advice', async () => {
    const { root, ledger } = await setup();
    await hold(root, ledger, 'uncertain', { settle: true });
    await ledger.record({ event_id: 'seed', agent: 'foker-dev', usage: { input: 750_000, output: 0 } });
    const brief = await claimItem(root, 'P01');
    const effect = brief.decision.adaptive?.effects.find((e) => e.effect === 'reclaim_reservations');
    expect(effect).toMatchObject({ status: 'ADVISORY_ONLY', evidence: null });
  }, 60_000);

  it('reconcile reclaims under pressure in adaptive mode only', async () => {
    for (const mode of ['adaptive', 'advisory', 'strict', 'observe', 'off'] as const) {
      const { root, ledger } = await setup('observe');
      const dead = await hold(root, ledger, 'dead');
      await ledger.record({ event_id: 'seed', agent: 'foker-dev', usage: { input: 850_000, output: 0 } });
      await ledger.configure({ mode }, human);
      const result = await reconcile(root);
      expect(Boolean(result.reclaimed), mode).toBe(mode === 'adaptive');
      expect(await statusOf(ledger, dead.operation), mode).toBe(mode === 'adaptive' ? 'reconciled' : 'active');
    }
  }, 120_000);

  it('concurrent processes release each dead hold exactly once', async () => {
    expect(existsSync(dist), 'run `pnpm --filter @foker/autofoker build` first').toBe(true);
    const { root, ledger } = await setup();
    const dead: string[] = [];
    for (const name of ['a', 'b', 'c', 'd']) dead.push((await hold(root, ledger, name)).operation);
    const script = `
      const [dist, root] = process.argv.slice(1);
      const { BudgetLedger, reclaimDeadHolds } = await import(dist);
      for (let attempt = 0; attempt < 200; attempt++) {
        try {
          const r = await reclaimDeadHolds(root, new BudgetLedger(root));
          console.log(JSON.stringify(r.released));
          process.exit(0);
        } catch (e) {
          if (!String(e && e.message).includes('busy')) throw e;
          await new Promise((res) => setTimeout(res, 20 + attempt));
        }
      }
      process.exit(1);
    `;
    const run = () =>
      new Promise<string[]>((done, fail) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, pathToFileURL(dist).href, root]);
        let out = '';
        let err = '';
        child.stdout.on('data', (c) => {
          out += c;
        });
        child.stderr.on('data', (c) => {
          err += c;
        });
        child.on('close', (code) => (code === 0 ? done(JSON.parse(out.trim())) : fail(new Error(err.slice(0, 500)))));
      });
    const results = await Promise.all(Array.from({ length: 6 }, run));
    expect(results.flat().sort()).toEqual(dead.sort());
    const state = await ledger.loadState();
    expect(dead.map((op) => state.reservations[op]?.status)).toEqual(dead.map(() => 'reconciled'));
    expect(ledger.held(state, 'project')).toBe(0);
    expect(readdirSync(join(root, '.foker/budget')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  }, 60_000);
});
