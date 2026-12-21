// ADF-035: a `foker task cancel` from another process (no session lock) after reconcile; ledger wins.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { submitTask, TaskStore } from '@foker/engine';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ afterVerify: null as null | (() => Promise<void>) }));
vi.mock('../src/workflow.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/workflow.js')>();
  // Reconcile does nothing: the cancel is only visible to the final report (the race window).
  return { ...real, reconcile: async () => ({ changes: [] }) };
});
vi.mock('@foker/engine', async (importOriginal) => {
  const real = await importOriginal<typeof import('@foker/engine')>();
  return {
    ...real,
    verifyTask: async (...args: Parameters<typeof real.verifyTask>) => {
      const out = await real.verifyTask(...args);
      await hooks.afterVerify?.();
      return out;
    },
  };
});

import {
  addTasks,
  claimItem,
  PATHS,
  resumeRun,
  runStatus,
  StateStore,
  verifyStaleItem,
  writeCheckpoint,
} from '../src/index.js';
import { setMessageLanguage } from '../src/messages.js';
import { commitAll, project } from './helpers.js';

beforeEach(() => {
  setMessageLanguage('en');
  hooks.afterVerify = null;
});

const item = async (root: string, id: string) => (await new StateStore(root).load()).items.find((i) => i.id === id);
const hash = (root: string, path: string) =>
  createHash('sha256')
    .update(readFileSync(join(root, path)))
    .digest('hex');

async function claimedPair() {
  const env = await project();
  await addTasks(
    env.root,
    [
      { title: 'Build api', scope: ['api/**'] },
      { title: 'Build web', scope: ['web/**'] },
    ],
    { defaultScope: ['src/**'], objective: 'Ship it' },
  );
  await claimItem(env.root, 'U01', { host: 'claude-code' });
  await writeCheckpoint(env.root, 'task.started', { host: 'claude-code' });
  const taskId = (await item(env.root, 'U01'))?.task_id as string;
  return { ...env, taskId };
}

describe('cancel between reconcile and report', () => {
  it('resume lists the item as released, not in flight, and the handoff does not say continue', async () => {
    const env = await claimedPair();
    await new TaskStore(env.root).cancel(env.taskId);
    const r = await resumeRun(env.root, { host: 'codex' });
    expect((await item(env.root, 'U01'))?.status).toBe('claimed'); // reconcile did not run
    expect(r.report.in_flight).toEqual([]);
    expect(r.report.released.map((x) => x.id)).toEqual(['U01']);
    expect(r.handoff?.text).not.toMatch(/In flight/);
    expect(r.handoff?.text).not.toMatch(/Task contract\n- U01/);
    expect(r.next_action).not.toMatch(/Continue U01/);
  }, 60_000);
});

describe('runStatus consults the ledger read-only', () => {
  it('a cancelled claim is reported as released, not claimed; files untouched', async () => {
    const env = await claimedPair();
    expect((await runStatus(env.root)).claimed).toEqual(['U01']);
    await new TaskStore(env.root).cancel(env.taskId);
    const before = [hash(env.root, PATHS.state), hash(env.root, PATHS.events)];
    const status = await runStatus(env.root);
    expect(status.claimed).toEqual([]);
    expect(status.released_by_ledger).toEqual([{ id: 'U01', task_id: env.taskId, task_state: 'CANCELLED' }]);
    expect(status.counts['claimed']).toBeUndefined();
    expect(status.counts['released']).toBe(1);
    expect([hash(env.root, PATHS.state), hash(env.root, PATHS.events)]).toEqual(before);
  }, 60_000);
});

describe('verifyStaleItem when the item changes during verify', () => {
  it('does not apply the result to a changed item: stays stale, reports item_changed_during_verify', async () => {
    const env = await project();
    await addTasks(env.root, [{ title: 'Build src', scope: ['src/**'] }], {
      defaultScope: ['src/**'],
      objective: 'Ship it',
    });
    await claimItem(env.root, 'U01', { host: 'claude-code' });
    const taskId = (await item(env.root, 'U01'))?.task_id as string;
    env.write('src/a.ts', 'export const a = 1;\n');
    expect((await submitTask(env.root, taskId, { trustBaseDir: env.trustBaseDir })).state).toBe('COMPLETED');
    commitAll(env.root, 'work');
    // Hand-built done item (no reconcile: reconcile is mocked out).
    await new StateStore(env.root).update((s) => {
      const u = s.items.find((i) => i.id === 'U01');
      if (u) Object.assign(u, { status: 'done', evidence_hash: 'a'.repeat(64), evidence_stale: true });
    });
    hooks.afterVerify = async () => {
      await new StateStore(env.root).update((s) => {
        const u = s.items.find((i) => i.id === 'U01');
        if (u) u.evidence_hash = 'b'.repeat(64);
      });
    };
    const out = await verifyStaleItem(env.root, 'U01', { trustBaseDir: env.trustBaseDir });
    expect(out).toMatchObject({
      matches: false,
      evidence_stale: true,
      currency: 'revalidation_required',
      reasons: ['item_changed_during_verify'],
    });
    const u1 = await item(env.root, 'U01');
    expect(u1).toMatchObject({ evidence_hash: 'b'.repeat(64), evidence_stale: true });
    expect(u1?.next_action ?? null).toBeNull();
  }, 120_000);
});
