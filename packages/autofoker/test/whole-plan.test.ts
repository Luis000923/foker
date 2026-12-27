/**
 * The complete default plan, item by item, until the run is `done`, with three interruptions on the way.
 *
 * `workflow.test.ts` walks a smaller plan with the same kinds of item in every CI job. This one costs about 17 real
 * submits: it runs on Linux in every CI run, and on the six platforms in `nightly.yml` (FOKER_TEST_WHOLE_PLAN=1).
 * The limit is the one that this walk has always had.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TaskStore } from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import { expect, it } from 'vitest';
import { builtPath } from '../../../scripts/lib/built.mjs';
import { isolatedEnv } from '../../../scripts/lib/isolation.mjs';
import { approveDesign, claimItem, nextItems, reconcile, runStatus, StateStore } from '../src/index.js';
import { planned, project, TARGET, work } from './helpers.js';

const WHOLE = process.platform === 'linux' || process.env['FOKER_TEST_WHOLE_PLAN'] === '1';

/** Item, agent and what it waits for. Written here: the plan must not be the only judge of itself. */
const PLAN = [
  'P01 foker-product-manager ',
  'A01 foker-architect P01',
  'D01 foker-ux-designer P01',
  'D02 foker-orchestrator D01',
  'T01 foker-frontend D02',
  'T02 foker-database A01',
  'T03 foker-database A01',
  'T04 foker-backend A01,T02',
  'T05 foker-frontend T01',
  'T06 foker-frontend T01',
  'T07 foker-frontend T01,T04',
  'T08 foker-frontend T01,T04',
  'T09 foker-frontend T05,T06,T07,T08',
  'Q01 foker-qa T01,T02,T03,T04,T05,T06,T07,T08,T09',
  'S01 foker-security T01,T02,T03,T04,T05,T06,T07,T08,T09',
  'O01 foker-qa Q01,S01',
  'L01 foker-lifecycle Q01,S01,O01',
];

/** Submits in another process that dies right after its first ledger event is on disk, before the task record. */
async function killedSubmit(root: string, trustBaseDir: string, taskId: string): Promise<string> {
  const script = join(mkdtempSync(join(tmpdir(), 'whole-plan-child-')), 'submit.mjs');
  writeFileSync(
    script,
    `const [engine, root, id, trustBaseDir] = process.argv.slice(2);
const { submitTask } = await import(engine);
await submitTask(root, id, { trustBaseDir });
process.stdout.write('finished');
`,
  );
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [script, pathToFileURL(builtPath('engine')).href, root, taskId, trustBaseDir],
      {
        env: { ...process.env, FOKER_FAULT_INJECT: 'task.after-append' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      out += d;
    });
    child.on('error', reject);
    child.on('close', () => resolve(out));
  });
}

it.skipIf(!WHOLE)(
  'walks the default plan of 17 items to done, with its agents, order, ledger and recovery',
  async () => {
    const { root, trustBaseDir, write } = await project();
    // `planned` applies the complete `ANSWERS` by default.
    const plan = await planned(root, 'full');
    expect(plan.items.map((i) => `${i.id} ${i.agent} ${i.deps.join(',')}`)).toEqual(PLAN);
    const load = () => new StateStore(root).load();
    const find = async (id: string) => (await load()).items.find((i) => i.id === id) as AutofokerItem;
    const finished: string[] = [];
    const interrupted = new Map<number, string>();
    let submits = 0;

    for (;;) {
      const before = await load();
      const next = nextItems(before, 1);
      if (next.awaiting_approval.includes('D02')) {
        await approveDesign(root, { target: TARGET, actor: 'agente', human: false });
        expect((await find('D02')).status).toBe('done');
        finished.push('D02');
        continue;
      }
      const id = next.ready[0]?.id;
      if (!id) break;

      // Dependencies: an item is offered only after every item that it waits for, and a later one is refused.
      const item = await find(id);
      expect(item.status).toBe('pending');
      for (const dep of item.deps) expect(finished, `${id} waits for ${dep}`).toContain(dep);
      const early = before.items.find((i) => i.kind !== 'approval' && i.deps.includes(id));
      if (early) await expect(claimItem(root, early.id)).rejects.toMatchObject({ code: 'FKR-TSK-002' });

      // Agent: the one of the plan, in the assignment and in the state.
      const brief = await claimItem(root, id);
      expect(brief.agent).toBe(plan.items.find((i) => i.id === id)?.agent);
      const claimed = await find(id);
      expect(claimed).toMatchObject({ status: 'claimed', task_id: brief.task_id, agent: brief.agent });
      const taskId = claimed.task_id as string;

      submits++;
      if (submits === 2) {
        // The session ends after the claim: the next one finds the same task and cannot take the item twice.
        interrupted.set(submits, id);
        expect((await reconcile(root)).changes).toEqual([]);
        await expect(claimItem(root, id)).rejects.toMatchObject({ code: 'FKR-TSK-002' });
        expect((await find(id)).task_id).toBe(taskId);
      }
      if (submits === 5) {
        // The process dies inside the submit: nothing is done, and the next submit recovers the task.
        interrupted.set(submits, id);
        expect(await killedSubmit(root, trustBaseDir, taskId)).toBe('');
        expect((await new TaskStore(root).ledger(taskId)).at(-1)?.to).toBe('VALIDATING');
        expect((await reconcile(root)).changes).toEqual([]);
        expect((await find(id)).status).toBe('claimed');
      }

      expect((await work(root, trustBaseDir, taskId, claimed.scope, write)).state).toBe('COMPLETED');
      // The task is complete and the run does not know yet: nothing that waits for it is offered.
      expect((await find(id)).status).toBe('claimed');
      const change = { id, from: 'claimed', to: 'done', task_state: 'COMPLETED' };
      expect((await reconcile(root)).changes).toEqual([change]);
      if (submits === 8) {
        // The session ends after the reconciliation: repeating it changes nothing.
        interrupted.set(submits, id);
        expect((await reconcile(root)).changes).toEqual([]);
      }
      finished.push(id);
    }

    // Every item is closed, once.
    const state = await load();
    expect([...interrupted.keys()]).toEqual([2, 5, 8]);
    expect(finished.toSorted()).toEqual(plan.items.map((i) => i.id).toSorted());
    expect(state.items.map((i) => i.status)).toEqual(plan.items.map(() => 'done'));
    expect(await runStatus(root)).toMatchObject({ phase: 'done', progress: '17/17', claimed: [], blocked: [] });

    // Ledger: one task per item, an intact chain, and only the transitions that happened.
    const store = new TaskStore(root);
    const withTask = state.items.filter((i) => i.kind !== 'approval');
    expect(new Set(withTask.map((i) => i.task_id)).size).toBe(submits);
    for (const item of withTask) {
      const id = item.task_id as string;
      expect(await store.verifyLedger(id), `ledger of ${item.id}`).toBe(true);
      expect(item.evidence_hash).toMatch(/^blake3:[0-9a-f]{64}$/);
      expect((await store.get(id)).state).toBe('COMPLETED');
      const cut = item.id === interrupted.get(5) ? ['VALIDATING', 'RUNNING'] : [];
      expect((await store.ledger(id)).map((e) => e.to)).toEqual(['RUNNING', ...cut, 'VALIDATING', 'COMPLETED']);
    }
    const done = readFileSync(join(root, '.foker/autofoker/events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; id?: string })
      .filter((e) => e.type === 'item.done');
    expect(done.map((e) => e.id)).toEqual(finished.filter((id) => id !== 'D02'));

    // The checks above can fail: one changed byte of the ledger is detected.
    const victim = withTask[0]?.task_id as string;
    const file = join(root, `.foker/tasks/${victim}.events.jsonl`);
    writeFileSync(file, readFileSync(file, 'utf8').replace('"COMPLETED"', '"CANCELLED"'));
    expect(await store.verifyLedger(victim).catch(() => false)).toBe(false);
  },
  120_000,
);

it('the nightly run asks for this walk with a variable that reaches the tests', () => {
  const nightly = readFileSync(new URL('../../../.github/workflows/nightly.yml', import.meta.url), 'utf8');
  const [, name] = /^ +(\w+WHOLE_PLAN): '1'$/m.exec(nightly) ?? [];
  expect(name).toBe('FOKER_TEST_WHOLE_PLAN');
  const root = mkdtempSync(join(tmpdir(), 'whole-plan-env-'));
  expect(isolatedEnv({ root, base: { [name as string]: '1' } }).env[name as string]).toBe('1');
});
