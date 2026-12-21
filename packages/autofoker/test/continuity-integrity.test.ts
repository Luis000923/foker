/**
 * CORE-019-020.2 · a resumed session never repeats completed work or an operation with an uncertain outcome,
 * and the compact handoff keeps decisions, constraints, evidence and pending objectives.
 * Real git repos and real Foker gates; no network, no model calls.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { estimateTokens } from '@foker/core';
import { TaskStore } from '@foker/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addTasks,
  buildHandoff,
  claimItem,
  PATHS,
  reconcile,
  recordDecision,
  resumeRun,
  StateStore,
  validateContinuity,
  writeCheckpoint,
} from '../src/index.js';
import { setMessageLanguage } from '../src/messages.js';

// Assertions read the English catalog; the CLI default is Spanish.
beforeEach(() => setMessageLanguage('en'));

import { commitAll, project, work } from './helpers.js';

const ledger = (root: string) => readdirSync(join(root, '.foker/tasks')).filter((f) => /^tsk_[0-9A-Z]+\.json$/.test(f));

describe('a resumed session does not repeat work', () => {
  it('done stays done, in-flight work is not restarted or re-submitted, across two provider switches', async () => {
    const { root, trustBaseDir, write } = await project();
    await addTasks(
      root,
      [
        { title: 'Build api', scope: ['api/**'] },
        { title: 'Build web', scope: ['web/**'] },
      ],
      { defaultScope: ['src/**'], objective: 'Ship it' },
    );
    commitAll(root, 'backlog');
    const u1 = await claimItem(root, 'U01', { host: 'claude-code' });
    expect((await work(root, trustBaseDir, u1.task_id as string, ['api/**'], write)).state).toBe('COMPLETED');
    await reconcile(root, {});
    const u2 = await claimItem(root, 'U02', { host: 'claude-code' });
    const taskU2 = u2.task_id as string;
    await writeCheckpoint(root, 'task.started', { host: 'claude-code' });
    const tasksBefore = ledger(root);
    const u2State = (await new TaskStore(root).get(taskU2))?.state;

    for (const host of ['codex', 'claude-code'] as const) {
      const resumed = await resumeRun(root, { host, takeover: true, trustBaseDir });
      expect(resumed.resumed).toBe(true);
      expect(resumed.reconciled).toEqual([]);
      const state = await new StateStore(root).load();
      expect(state.items.map((i) => [i.id, i.status, i.task_id])).toEqual([
        ['U01', 'done', u1.task_id],
        ['U02', 'claimed', taskU2],
      ]);
      // The ledger holds the same tasks: nothing was begun again and nothing was submitted on resume.
      expect(ledger(root)).toEqual(tasksBefore);
      expect((await new TaskStore(root).get(taskU2))?.state).toBe(u2State);
      expect(resumed.handoff?.text).toMatch(/In flight \(continue, do not restart\): U02/);
      expect(resumed.next_action).toMatch(/^Continue U02/);
      await expect(claimItem(root, 'U01', { host })).rejects.toThrow();
      await expect(claimItem(root, 'U02', { host })).rejects.toThrow();
    }
  });
});

describe('handoff integrity after compaction', () => {
  it('keeps objective, active decisions, constraints, acceptance, evidence and pending work', async () => {
    const { root } = await project();
    await addTasks(
      root,
      [
        { title: 'Build api', scope: ['api/**'], acceptance: ['Returns 200 on /health'] },
        { title: 'Build web', scope: ['web/**'] },
        { title: 'Write docs', scope: ['docs/**'] },
      ],
      { defaultScope: ['src/**'], objective: 'Ship the MVP to staging' },
    );
    const old = await recordDecision(root, { text: 'Use SQLite' });
    await recordDecision(root, { text: 'Use Postgres 16', supersedes: old.id });
    await recordDecision(root, { text: 'REST, not GraphQL' });
    await new StateStore(root).update((s) => {
      const docs = s.items[2];
      if (docs) {
        docs.status = 'done';
        docs.task_id = 'tsk_01HZZZZZZZZZZZZZZZZZZZZZZZ';
        docs.evidence_hash = 'c'.repeat(64);
        docs.evidence_stale = true;
      }
    });
    await writeCheckpoint(root, 'manual', { host: 'claude-code' });
    const { report, state } = await validateContinuity(root);
    const handoff = await buildHandoff(root, {
      state: state as NonNullable<typeof state>,
      report,
      host: 'codex',
      nextAction: 'foker autofoker claim U01 --host codex',
    });
    const text = handoff.text;
    expect(text).toContain('Objective: Ship the MVP to staging');
    expect(text).toContain('DEC-002: Use Postgres 16');
    expect(text).toContain('DEC-003: REST, not GraphQL');
    expect(text).not.toContain('Use SQLite');
    expect(text).toContain('this pack grants nothing');
    expect(text).toContain('only COMPLETED counts as done');
    expect(text).toContain('Accept: Returns 200 on /health');
    expect(text).toMatch(/1\/3 done · 2 pending/);
    expect(text).toContain('foker autofoker verify U03');
    expect(text).toContain('foker autofoker claim U01 --host codex');
    expect(handoff.over_budget).toBe(false);
  });

  it('when decisions exceed their budget the pack says how many more and where they are', async () => {
    const { root } = await project();
    await addTasks(root, [{ title: 'Build api', scope: ['api/**'] }], { defaultScope: ['src/**'] });
    for (let i = 1; i <= 40; i++)
      await recordDecision(root, { text: `Decision ${i}: ${'keep the public API stable and documented '.repeat(3)}` });
    const { report, state } = await validateContinuity(root);
    const handoff = await buildHandoff(root, {
      state: state as NonNullable<typeof state>,
      report,
      nextAction: 'next',
    });
    expect(handoff.text).toContain('DEC-040');
    expect(handoff.text).toMatch(
      new RegExp(`… \\d+ more \\(see ${PATHS.decisions.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`),
    );
  });

  it('compaction drops only the repeated task id: every decision, evidence reference, criterion and step survives', async () => {
    const { root } = await project();
    await addTasks(
      root,
      [
        { title: 'Build api', scope: ['api/**'], acceptance: ['Returns 200 on /health', 'Logs each request'] },
        { title: 'Write docs', scope: ['docs/**'] },
      ],
      { defaultScope: ['src/**'], objective: 'Ship the MVP to staging' },
    );
    const decisions = [];
    for (let i = 1; i <= 5; i++) decisions.push(await recordDecision(root, { text: `Keep API v${i} stable` }));
    await claimItem(root, 'U01', { host: 'claude-code' });
    await new StateStore(root).update((s) => {
      const docs = s.items[1];
      if (docs) {
        docs.status = 'done';
        docs.task_id = 'tsk_01HZZZZZZZZZZZZZZZZZZZZZZZ';
        docs.evidence_hash = 'd'.repeat(64);
      }
    });
    await writeCheckpoint(root, 'manual', { host: 'claude-code' });
    const { report, state } = await validateContinuity(root);
    const handoff = await buildHandoff(root, {
      state: state as NonNullable<typeof state>,
      report,
      host: 'codex',
      nextAction: 'Continue U01',
    });
    const text = handoff.text;
    const live = (await new StateStore(root).load()).items.find((i) => i.id === 'U01');
    // Structured fields, compared one by one against the source of truth.
    for (const d of decisions) expect(text).toContain(`${d.id}: ${d.text}`);
    for (const a of live?.acceptance ?? []) expect(text).toContain(`Accept: ${a}`);
    expect(text).toContain('Objective: Ship the MVP to staging');
    expect(text).toContain(`evidence ${'d'.repeat(12)}`);
    expect(text).toContain('In flight (continue, do not restart): U01');
    expect(text).toContain('Continue U01');
    expect(text).toContain('Scope: api/**');
    // The task id is kept exactly once (inside the command that needs it), not twice.
    const taskId = live?.task_id as string;
    expect(text.split(taskId)).toHaveLength(2);
    expect(text).toContain(`foker context --task ${taskId}`);
    // Local measurement of the saving against the previous layout (same estimator).
    const legacy = text.replace(/(\n- U01 [^\n]*)/, `$1 · task ${taskId}`);
    expect(estimateTokens(text)).toBeLessThan(estimateTokens(legacy));
  });
});
