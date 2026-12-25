/**
 * Intelligent continuity (issues #24/#26): one item needs a person, the independent ones keep going, dependents
 * wait with a reason, pending decisions are grouped and nothing the person decided is undone.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { actionOrigin, eventOrigin, originReason, submitTask, TaskStore } from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import {
  autonomyStatus,
  cancelItem,
  claimItem,
  explainAutonomy,
  nextItems,
  PATHS,
  pauseItem,
  reconcile,
  renderAutonomyExplain,
  renderAutonomyPending,
  renderAutonomyStatus,
  StateStore,
  setMessageLanguage,
  writeCheckpoint,
} from '../src/index.js';
import { commitAll, planned, project, work } from './helpers.js';
import { personResumes } from './person.js';

type Env = Awaited<ReturnType<typeof project>>;
const grants = (env: Env) => ({
  trustBaseDir: env.trustBaseDir,
  grantsBaseDir: env.trustBaseDir,
  authzBaseDir: env.trustBaseDir,
});

/**
 * A01 owns a real task parked in AWAITING_APPROVAL (it edits AGENTS.md). B01 and C01 are independent, D01
 * depends on A01 and E01 touches files inside A01's scope.
 */
async function scenario(extraBlocked = 0) {
  const env = await project();
  await planned(env.root, 'full');
  const tasks = new TaskStore(env.root, { authzBaseDir: env.trustBaseDir });
  const parked: string[] = [];
  for (let i = 0; i <= extraBlocked; i++)
    parked.push((await tasks.begin({ description: `blocked ${i}`, scope: { paths: ['a/**'] } })).task_id);
  env.write('a/AGENTS.md', '# Rules\n');
  for (const id of parked)
    expect((await submitTask(env.root, id, { trustBaseDir: env.trustBaseDir })).state).toBe('AWAITING_APPROVAL');
  await new StateStore(env.root).update((state) => {
    const template = state.items[0] as AutofokerItem;
    const make = (id: string, over: Partial<AutofokerItem>): AutofokerItem => ({
      ...template,
      id,
      title: `Task ${id}`,
      deps: [],
      status: 'pending',
      task_id: null,
      attempts: 0,
      escalations: 0,
      evidence_hash: null,
      blocked_reason: null,
      origin: 'user',
      priority: 1,
      ...over,
    });
    state.items = [
      ...parked.map((task_id, i) => make(`A0${i + 1}`, { scope: ['a/**'], status: 'claimed', task_id })),
      make('B01', { scope: ['b/**'] }),
      make('C01', { scope: ['c/**'] }),
      make('D01', { scope: ['d/**'], deps: ['A01'] }),
      make('E01', { scope: ['a/x/**'] }),
    ];
  });
  commitAll(env.root, 'scenario');
  await reconcile(env.root, grants(env));
  return env;
}

const complete = async (env: Env, id: string) => {
  await claimItem(env.root, id, { trustBaseDir: env.trustBaseDir });
  const item = (await new StateStore(env.root).load()).items.find((i) => i.id === id) as AutofokerItem;
  const out = await work(env.root, env.trustBaseDir, item.task_id as string, item.scope, env.write);
  expect(out.state).toBe('COMPLETED');
  await reconcile(env.root, grants(env));
};

describe('continuity with one item waiting for a person', () => {
  it('lists independent work, waiting dependents, held scopes and one grouped decision; changes nothing', async () => {
    const env = await scenario();
    const stateBefore = readFileSync(join(env.root, PATHS.state), 'utf8');
    const status = await autonomyStatus(env.root, grants(env));
    expect(readFileSync(join(env.root, PATHS.state), 'utf8')).toBe(stateBefore);
    expect(status.state).toBe('continuing_with_pending');
    expect(status.blocked).toMatchObject([{ id: 'A01', category: 'approval', who: 'human', reconcile_needed: false }]);
    expect(status.blocked[0]?.command).toEqual(expect.any(String));
    expect(status.continues.ready).toEqual(['B01', 'C01']);
    expect(status.waiting).toEqual([{ id: 'D01', title: 'Task D01', reason: 'depends_on_blocked', waits_on: ['A01'] }]);
    // E01 is independent by dependencies but touches A01's scope, so it is held, not failed or claimed.
    expect(status.continues.held).toEqual([{ id: 'E01', conflicts_with: 'A01' }]);
    expect(status.pending).toHaveLength(1);
    expect(status.pending[0]).toMatchObject({ category: 'approval', items: ['A01'] });
    expect(status.if_wait).toEqual({ continue: 2, blocked: 1, waiting: 1 });
    const task = await new TaskStore(env.root, { authzBaseDir: env.trustBaseDir }).inspect(
      status.blocked[0]?.task_id as string,
    );
    expect(task.state).toBe('AWAITING_APPROVAL');
  }, 120_000);

  it("status agrees with claim: a blocked item's uncommitted files hold independent work in this worktree", async () => {
    const env = await scenario();
    // A01 (blocked, unvalidated) leaves an uncommitted change in its scope: claim refuses B01 and C01 here.
    env.write('a/notes.md', 'unvalidated\n');
    const status = await autonomyStatus(env.root, grants(env));
    expect(status.continues.ready).toEqual([]);
    expect(status.continues.elsewhere).toEqual([
      { id: 'B01', owners: ['A01'], files: 1 },
      { id: 'C01', owners: ['A01'], files: 1 },
    ]);
    expect(status.state).toBe('waiting_for_person');
    expect(status.if_wait.continue).toBe(0);
    await expect(claimItem(env.root, 'B01', { trustBaseDir: env.trustBaseDir })).rejects.toThrow(/A01/);
    setMessageLanguage('en');
    expect(renderAutonomyStatus(status)).toContain('B01: ready, but here it waits on A01');
    setMessageLanguage('es');
    // Once the tree is clean again both are ready.
    rmSync(join(env.root, 'a/notes.md'));
    expect((await autonomyStatus(env.root, grants(env))).continues).toMatchObject({
      ready: ['B01', 'C01'],
      elsewhere: [],
    });
  }, 120_000);

  it('uncommitted finished work with no blocked owner is not reported as ready either', async () => {
    const env = await scenario();
    env.write('z/leftover.md', 'done but not committed\n');
    const status = await autonomyStatus(env.root, grants(env));
    expect(status.continues.ready).toEqual([]);
    expect(status.continues.elsewhere).toEqual([
      { id: 'B01', owners: [], files: 1 },
      { id: 'C01', owners: [], files: 1 },
    ]);
    await expect(claimItem(env.root, 'B01', { trustBaseDir: env.trustBaseDir })).rejects.toThrow(/z\/leftover\.md/);
    // A hostile file name (a bidi override, valid on every platform) never reaches the refusal as is.
    env.write('z/a\u202eb.md', 'x\n');
    const refusal = await claimItem(env.root, 'B01', { trustBaseDir: env.trustBaseDir }).catch((e: Error) => e.message);
    expect(refusal).toMatch(/z\/a/);
    expect(refusal).not.toContain('\u202e');
    setMessageLanguage('en');
    expect(renderAutonomyStatus(status)).toContain('B01: ready, but 1 uncommitted change(s) lie outside its scope');
    setMessageLanguage('es');
  }, 120_000);

  it('a claimed item whose task already completed is not running: the next step is the agent reconcile', async () => {
    const env = await scenario();
    const tasks = new TaskStore(env.root, { authzBaseDir: env.trustBaseDir });
    const task = await tasks.begin({ description: 'B01 work', scope: { paths: ['b/**'] } });
    env.write('b/x.md', 'done\n');
    expect((await submitTask(env.root, task.task_id, { trustBaseDir: env.trustBaseDir })).state).toBe('COMPLETED');
    await new StateStore(env.root).update((state) => {
      Object.assign(state.items.find((i) => i.id === 'B01') as AutofokerItem, {
        scope: ['b/**'],
        status: 'claimed',
        task_id: task.task_id,
      });
    });
    const status = await autonomyStatus(env.root, grants(env));
    expect(status.continues.running).not.toContain('B01');
    expect(status.auto_resolvable).toContain('B01');
  }, 120_000);

  it('finished work with a secret file an agent may not commit is a decision for the person, only while intact', async () => {
    const env = await scenario();
    const tasks = new TaskStore(env.root, { authzBaseDir: env.trustBaseDir });
    const task = await tasks.begin({ description: 'B01 work', scope: { paths: ['b/**', '.npmrc'] } });
    env.write('b/x.md', 'done\n');
    const markDone = () =>
      new StateStore(env.root).update((state) => {
        Object.assign(state.items.find((i) => i.id === 'B01') as AutofokerItem, {
          scope: ['b/**', '.npmrc'],
          status: 'done',
          task_id: task.task_id,
        });
      });
    const commitOf = async () =>
      (await autonomyStatus(env.root, grants(env))).pending.find((p) => p.category === 'commit') ?? null;
    // Plain finished work: the agent commits it itself, nothing for the person.
    expect((await submitTask(env.root, task.task_id, { trustBaseDir: env.trustBaseDir })).state).toBe('COMPLETED');
    await markDone();
    expect(await commitOf()).toBeNull();
    // With a secret file (written by the person) it becomes the person's decision, committing only those paths.
    const withSecret = await tasks.begin({ description: 'B01 again', scope: { paths: ['b/**', '.npmrc'] } });
    env.write('.npmrc', 'ignore-scripts=true\n');
    expect((await submitTask(env.root, withSecret.task_id, { trustBaseDir: env.trustBaseDir })).state).toBe(
      'COMPLETED',
    );
    await new StateStore(env.root).update((state) => {
      (state.items.find((i) => i.id === 'B01') as AutofokerItem).task_id = withSecret.task_id;
    });
    const files = '.npmrc b/x.md';
    expect(await commitOf()).toMatchObject({
      items: ['B01'],
      command: `git add -- ${files} && git commit -m "Commit finished work with secret files" -- ${files}`,
    });
    // Never reported as done while the person still owes that commit.
    const owed = await autonomyStatus(env.root, grants(env));
    expect(owed.state).not.toBe('done');
    expect(owed.state).toMatch(/waiting_for_person|continuing_with_pending/);
    setMessageLanguage('en');
    expect(renderAutonomyPending(await autonomyStatus(env.root, grants(env)))).toContain(
      'Check they hold no credentials',
    );
    setMessageLanguage('es');
    // A file staged outside that scope is never swept into the person's commit: no decision is offered.
    env.write('z.md', 'unrelated\n');
    execFileSync('git', ['add', 'z.md'], { cwd: env.root });
    expect(await commitOf()).toBeNull();
    execFileSync('git', ['rm', '-q', '--cached', 'z.md'], { cwd: env.root });
    rmSync(join(env.root, 'z.md'));
    expect(await commitOf()).not.toBeNull();
    // Another item, even one only planned (no task yet), that claims one of the files keeps the decision away.
    await new StateStore(env.root).update((state) => {
      (state.items.find((i) => i.id === 'C01') as AutofokerItem).scope = ['c/**', 'b/x.md'];
    });
    expect(await commitOf()).toBeNull();
    await new StateStore(env.root).update((state) => {
      (state.items.find((i) => i.id === 'C01') as AutofokerItem).scope = ['c/**'];
    });
    expect(await commitOf()).not.toBeNull();
    // Content changed after validation: not the validated candidate, so no commit is proposed.
    env.write('b/x.md', 'changed after validation\n');
    expect(await commitOf()).toBeNull();
  }, 120_000);

  it('a real secret-file block shows the person a trusted manual step before unblock, never the finding text', async () => {
    const env = await scenario();
    const tasks = new TaskStore(env.root, { authzBaseDir: env.trustBaseDir });
    const task = await tasks.begin({
      description: 'Add left-pad',
      scope: { paths: ['package.json', 'pnpm-lock.yaml', '.npmrc'] },
    });
    const sha = `sha512-${Buffer.alloc(64, 2).toString('base64')}`;
    env.write(
      'package.json',
      JSON.stringify({
        name: 'tarea-app',
        private: true,
        packageManager: 'pnpm@9.0.0',
        dependencies: { 'left-pad': '1.3.0' },
      }),
    );
    env.write(
      'pnpm-lock.yaml',
      [
        "lockfileVersion: '9.0'",
        '',
        'importers:',
        '',
        '  .:',
        '    dependencies:',
        '      left-pad:',
        '        specifier: 1.3.0',
        '        version: 1.3.0',
        '',
        'packages:',
        '',
        '  left-pad@1.3.0:',
        `    resolution: {integrity: ${sha}}`,
        '',
      ].join('\n'),
    );
    expect((await submitTask(env.root, task.task_id, { trustBaseDir: env.trustBaseDir })).state).toBe('BLOCKED');
    await new StateStore(env.root).update((state) => {
      const b01 = state.items.find((i) => i.id === 'B01') as AutofokerItem;
      Object.assign(b01, {
        scope: ['package.json', 'pnpm-lock.yaml', '.npmrc'],
        status: 'claimed',
        task_id: task.task_id,
      });
    });
    await reconcile(env.root, grants(env));
    const status = await autonomyStatus(env.root, grants(env));
    const entry = status.blocked.find((b) => b.id === 'B01');
    expect(entry?.first).toMatch(/^Solo una persona puede cambiar \.npmrc .*ignore-scripts=true.*foker task unblock /);
    // The dependency finding text ("[high] ...") is never forwarded to the person.
    expect(entry?.first).not.toContain('[high]');
    const decision = status.pending.find((p) => p.items.includes('B01'));
    expect(decision?.command).toBe(`foker task unblock ${task.task_id}`);
    expect(decision?.first).toEqual([entry?.first]);
    setMessageLanguage('en');
    const out = renderAutonomyPending(status);
    setMessageLanguage('es');
    expect(out).toContain(`First: ${entry?.first}`);
    expect((await explainAutonomy(env.root, 'B01', grants(env)))?.blocked?.first).toBe(entry?.first);
  }, 120_000);

  it('the two independent items complete while the blocked one keeps its task, evidence and reservation', async () => {
    const env = await scenario();
    await complete(env, 'B01');
    await complete(env, 'C01');
    const after = (await new StateStore(env.root).load()).items;
    expect(after.filter((i) => i.status === 'done').map((i) => i.id)).toEqual(['B01', 'C01']);
    const a01 = after.find((i) => i.id === 'A01') as AutofokerItem;
    expect(a01.status).toBe('blocked');
    expect(a01.task_id).toMatch(/^tsk_/);
    expect(after.find((i) => i.id === 'D01')?.status).toBe('pending');
    await expect(claimItem(env.root, 'D01', { trustBaseDir: env.trustBaseDir })).rejects.toThrow(/no está listo/);
    const status = await autonomyStatus(env.root, grants(env));
    expect(status.state).toBe('waiting_for_person');
    expect(status.if_wait).toEqual({ continue: 0, blocked: 1, waiting: 1 });
    // nextItems keeps the dependents out of `ready` and reports them as waiting, never failed.
    const next = nextItems(await new StateStore(env.root).load());
    expect(next.ready).toEqual([]);
    expect(next.waiting.map((w) => w.id)).toEqual(['D01']);
  }, 240_000);

  it('groups pending decisions: one bundle for two approvals and one trust command for every active item', async () => {
    const env = await scenario(1);
    const approval = await autonomyStatus(env.root, grants(env));
    expect(approval.blocked.map((b) => b.id)).toEqual(['A01', 'A02']);
    // Two approvals that a grant bundle can cover are one decision with one command, not one per task.
    expect(approval.pending).toHaveLength(1);
    expect(approval.pending[0]).toMatchObject({ category: 'approval', items: ['A01', 'A02'] });
    expect(approval.pending[0]?.command).toContain('approvals grant');
    // Stale trust adds exactly one more decision, whatever the number of active items.
    env.write('package.json', JSON.stringify({ name: 'tarea-app', private: true, scripts: { test: 'node a.js' } }));
    env.write(
      'foker.config.yaml',
      'version: 1\nvalidation:\n  profiles:\n    default: {checks: [t]}\n  checks:\n    t: {run: [npm, test]}\n',
    );
    // Committed: uncommitted changes outside B01/C01's scope would hold them in this worktree.
    commitAll(env.root, 'new validation commands');
    const empty = mkdtempSync(join(tmpdir(), 'autofoker-empty-trust-'));
    try {
      const status = await autonomyStatus(env.root, { ...grants(env), trustBaseDir: empty });
      const trust = status.pending.filter((p) => p.category === 'trust');
      expect(trust).toHaveLength(1);
      expect(trust[0]).toMatchObject({ command: 'foker trust', items: ['A01', 'A02'] });
      expect(new Set(status.pending.map((p) => p.key)).size).toBe(status.pending.length);
      expect(status.trust).toMatchObject({ human_required: true });
      // Work that does not need the person still continues.
      expect(status.continues.ready).toEqual(['B01', 'C01']);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  }, 120_000);

  it('a cancelled task is paused, never resumed, and its dependents wait on it', async () => {
    const env = await scenario();
    const tasks = new TaskStore(env.root, { authzBaseDir: env.trustBaseDir });
    const a01 = (await new StateStore(env.root).load()).items.find((i) => i.id === 'A01') as AutofokerItem;
    await tasks.cancel(a01.task_id as string);
    // Before reconcile the ledger already says CANCELLED: reported as paused, not as a pending decision.
    const early = await autonomyStatus(env.root, grants(env));
    expect(early.paused.map((p) => p.id)).toEqual(['A01']);
    expect(early.blocked).toEqual([]);
    expect(early.waiting[0]).toMatchObject({ id: 'D01', waits_on: ['A01'] });
    await reconcile(env.root, grants(env));
    await reconcile(env.root, grants(env));
    const items = (await new StateStore(env.root).load()).items;
    expect(items.find((i) => i.id === 'A01')).toMatchObject({ status: 'paused', task_id: null });
    expect(nextItems(await new StateStore(env.root).load()).ready.map((i) => i.id)).not.toContain('A01');
    const later = await autonomyStatus(env.root, grants(env));
    // Cancelled by Foker's own store (actor foker): an interruption, never the person.
    expect(later.paused).toEqual([
      { id: 'A01', command: 'foker autofoker unpause A01', cause: 'interrupted', actor: 'foker' },
    ]);
    expect(later.waiting[0]?.reason).toBe('depends_on_paused');
    expect(later.pending).toEqual([]);
  }, 120_000);

  it('the checkpoint keeps independent work and the stopped item; another session lease is left untouched', async () => {
    const env = await scenario();
    const lease = join(env.root, PATHS.session);
    const foreign = {
      schema_version: 1,
      session_id: 'ses_01HZ7ZZZZZZZZZZZZZZZZZZZZA',
      host: 'codex',
      actor: null,
      pid: process.pid,
      machine: 'other',
      started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
      epoch: 1,
      worktree: 'x',
    };
    writeFileSync(lease, JSON.stringify(foreign));
    const before = readFileSync(lease, 'utf8');
    const status = await autonomyStatus(env.root, grants(env));
    const { checkpoint } = await writeCheckpoint(env.root, 'blocked');
    expect(readFileSync(lease, 'utf8')).toBe(before);
    expect(checkpoint.session.id).toBe(foreign.session_id);
    expect(checkpoint.next_action).toContain('foker autofoker claim B01');
    expect(checkpoint.next_action).toContain('foker autonomy pending');
    expect(checkpoint.state.items.find((i) => i.id === 'A01')?.status).toBe('blocked');
    expect(status.checkpoint).toBeNull();
    expect((await autonomyStatus(env.root, grants(env))).checkpoint?.id).toBe(checkpoint.id);
  }, 120_000);

  it('explains the stopped item and the waiting one, in both languages', async () => {
    const env = await scenario();
    const blocked = await explainAutonomy(env.root, 'A01', grants(env));
    expect(blocked).toMatchObject({ id: 'A01', status: 'blocked', holds_back: ['D01'], retry: null });
    expect(blocked?.blocked?.evidence.length).toBeGreaterThan(0);
    const waiting = await explainAutonomy(env.root, 'D01', grants(env));
    expect(waiting?.waiting?.waits_on).toEqual(['A01']);
    expect(await explainAutonomy(env.root, 'Z99', grants(env))).toBeNull();
    const status = await autonomyStatus(env.root, grants(env));
    setMessageLanguage('en');
    expect(renderAutonomyStatus(status)).toMatch(
      /keep going.*If you wait: 2 independent task\(s\) go on; 1 stay blocked/s,
    );
    expect(renderAutonomyPending(status)).toContain('Decisions for you (1)');
    setMessageLanguage('es');
    expect(renderAutonomyStatus(status)).toMatch(/Si esperas: siguen 2 tarea\(s\) independiente\(s\)/);
  }, 120_000);
});

describe('pending trust comes before unblock', () => {
  it('a task BLOCKED by FKR-POL-010: the next step is `foker trust`, the unblock only after it', async () => {
    const env = await project();
    await planned(env.root, 'full');
    // A run check whose commands were never trusted: submit blocks on trust.
    env.write(
      'foker.config.yaml',
      'version: 1\nvalidation:\n  profiles:\n    default: {checks: [security, ok]}\n  checks:\n    security: {builtin: static-security}\n    ok: {run: ["node", "-e", "0"], timeout_s: 30}\n',
    );
    commitAll(env.root, 'run check');
    const tasks = new TaskStore(env.root, { authzBaseDir: env.trustBaseDir });
    const id = (await tasks.begin({ description: 'needs trust', scope: { paths: ['src/**'] } })).task_id;
    env.write('src/a.ts', 'export const a = 1;\n');
    const submitted = await submitTask(env.root, id, { trustBaseDir: env.trustBaseDir });
    expect(submitted.state).toBe('BLOCKED');
    await new StateStore(env.root).update((state) => {
      const template = state.items[0] as AutofokerItem;
      state.items = [
        { ...template, id: 'A01', title: 'Task A01', deps: [], status: 'claimed', task_id: id, scope: ['src/**'] },
      ];
    });
    const status = await autonomyStatus(env.root, grants(env));
    expect(status.trust.human_required).toBe(true);
    expect(status.blocked[0]).toMatchObject({
      id: 'A01',
      command: status.trust.fix,
      after: `foker task unblock ${id}`,
    });
    // The grouped list keeps both decisions, trust first, and never turns the unblock into a second trust.
    expect(status.pending.map((p) => [p.category, p.command])).toEqual([
      ['trust', status.trust.fix],
      ['unblock', `foker task unblock ${id}`],
    ]);
    setMessageLanguage('en');
    try {
      const text = await explainAutonomy(env.root, 'A01', grants(env));
      const rendered = text ? renderAutonomyExplain(text) : '';
      expect(rendered).toContain(`Exact next step: ${status.trust.fix}`);
      expect(rendered).toContain(`Then, and only then: foker task unblock ${id}`);
    } finally {
      setMessageLanguage('es');
    }
  });
});

describe('decisions the person is shown are exact', () => {
  it('a pending approval bundle also lists planned items with an exact-file scope, never glob scopes', async () => {
    const env = await scenario();
    await new StateStore(env.root).update((state) => {
      const template = state.items.find((i) => i.id === 'B01') as AutofokerItem;
      state.items.push({ ...template, id: 'F01', title: 'Task F01', scope: ['x/AGENTS.md'] });
    });
    const status = await autonomyStatus(env.root, grants(env));
    const entries = status.bundle?.entries ?? [];
    expect(entries.flatMap((e) => (e.item ? [e.item.id] : []))).toEqual(['F01']);
    expect(entries.flatMap((e) => e.paths)).toContain('x/AGENTS.md');
    // B01..E01 declare glob scopes: listed apart, never preauthorized.
    expect(status.bundle?.excluded_planned.map((e) => e.item_id).sort()).toEqual(['B01', 'C01', 'D01', 'E01']);
    const approval = status.pending.find((p) => p.category === 'approval');
    expect(approval?.planned).toEqual(['F01']);
    expect(renderAutonomyPending(status)).toContain('F01');
  });

  it('with several open budget requests no single request is named: the person inspects them', async () => {
    const env = await project();
    await planned(env.root, 'full');
    await new StateStore(env.root).update((state) => {
      const template = state.items[0] as AutofokerItem;
      state.items = ['A01', 'B01'].map((id) => ({
        ...template,
        id,
        title: `Task ${id}`,
        deps: [],
        status: 'blocked' as const,
        task_id: null,
        blocked_reason: 'Token Budget: Budget reservation rejected',
        scope: [`${id.toLowerCase()}/**`],
      }));
    });
    const { openBudget } = await import('../src/budget/project.js');
    const { ledger } = await openBudget(env.root);
    for (const scope of ['project', 'session:other'])
      await ledger.request({
        scope,
        original: { tokens: 10 },
        confirmed_tokens: 10,
        estimated_pending_tokens: 100,
        remaining_tokens: 0,
        increase: { tokens: 100 },
        reason: 'more work',
        pending_work: [],
        alternatives: [],
      });
    const status = await autonomyStatus(env.root, grants(env));
    expect(status.pending.filter((p) => p.category === 'budget').map((p) => p.command)).toEqual([
      'foker budget status',
    ]);
  });
});

describe('an unreadable task record is never reported as running', () => {
  it('is listed as needing reconciliation', async () => {
    const env = await scenario();
    const a01 = (await new StateStore(env.root).load()).items.find((i) => i.id === 'A01') as AutofokerItem;
    writeFileSync(join(env.root, '.foker/tasks', `${a01.task_id}.json`), '{damaged');
    const status = await autonomyStatus(env.root, grants(env));
    expect(status.continues.running).not.toContain('A01');
    expect(status.blocked.find((b) => b.id === 'A01')).toMatchObject({
      cause: 'ledger_unreadable',
      command: 'foker autofoker reconcile',
      reconcile_needed: true,
    });
    // Same when the backlog item is already marked blocked.
    await new StateStore(env.root).update((state) => {
      const item = state.items.find((i) => i.id === 'A01') as AutofokerItem;
      item.status = 'blocked';
    });
    const again = await autonomyStatus(env.root, grants(env));
    expect(again.blocked.find((b) => b.id === 'A01')).toMatchObject({
      cause: 'ledger_unreadable',
      reconcile_needed: true,
    });
  });
});

describe('who stopped an item: the person, an agent, a policy, the budget or an interruption', () => {
  it('tells the origin of a command apart; only an interactive terminal outside agents and CI is the person', () => {
    expect(actionOrigin({ CLAUDE_CODE_SESSION_ID: 'x' }, true)).toEqual({ kind: 'agent', host: 'claude-code' });
    expect(actionOrigin({ CLAUDECODE: '1' }, true)).toEqual({ kind: 'agent', host: 'claude-code' });
    expect(actionOrigin({ CODEX_THREAD_ID: 'x' }, false)).toEqual({ kind: 'agent', host: 'codex' });
    expect(actionOrigin({ FOKER_HOST_SESSION: 'x' }, true)).toEqual({ kind: 'agent', host: 'host' });
    expect(actionOrigin({ CI: 'true' }, true)).toEqual({ kind: 'unconfirmed' });
    expect(actionOrigin({}, false)).toEqual({ kind: 'unconfirmed' });
    expect(actionOrigin({}, true)).toEqual({ kind: 'terminal' });
    expect(originReason('cancel', { kind: 'agent', host: 'codex' })).toBe('cancel:agent:codex');
    expect(originReason('cancel', { kind: 'terminal' })).toBe('cancel:terminal');
    expect(originReason('cancel', { kind: 'unconfirmed' })).toBe('cancel');
    expect(eventOrigin('cli:ana', 'cancel:agent:claude-code')).toEqual({ kind: 'agent', host: 'claude-code' });
    expect(eventOrigin('cli:ana', 'cancel:terminal')).toEqual({ kind: 'terminal' });
    expect(eventOrigin('cli:ana', 'cancel')).toEqual({ kind: 'unconfirmed' });
    expect(eventOrigin('mcp:codex', 'cancel')).toEqual({ kind: 'agent', host: 'codex' });
    expect(eventOrigin('foker', 'cancel')).toEqual({ kind: 'system' });
    expect(eventOrigin('id:ana', 'cancel:agent:codex')).toEqual({ kind: 'agent', host: 'codex' });
    expect(eventOrigin('id:ana', 'cancel')).toEqual({ kind: 'unconfirmed' });
    expect(eventOrigin('id:ana', 'cancel:terminal')).toEqual({ kind: 'terminal' });
    expect(eventOrigin('foker', 'cancel:agent:codex')).toEqual({ kind: 'agent', host: 'codex' });
    expect(eventOrigin('foker', 'cancel:budget')).toEqual({ kind: 'system' });
  });

  it("an agent's cancellation is reported as the agent's, never as the person's", async () => {
    const env = await scenario();
    const a01 = (await new StateStore(env.root).load()).items.find((i) => i.id === 'A01') as AutofokerItem;
    // A01 waits for an approval: blocked by policy, recorded as such.
    expect(a01.stop).toMatchObject({ cause: 'security_policy', actor: 'foker', action: 'block', task_id: a01.task_id });
    // The agent cancels its own task from the command line (as `foker task cancel` records it).
    await new TaskStore(env.root, { actor: 'cli:ana' }).cancel(a01.task_id as string, 'cancel:agent:claude-code');
    const early = await autonomyStatus(env.root, grants(env));
    expect(early.paused).toEqual([
      { id: 'A01', command: 'foker autofoker unpause A01', cause: 'agent_cancel', actor: 'agent:claude-code' },
    ]);
    await reconcile(env.root, grants(env));
    const item = (await new StateStore(env.root).load()).items.find((i) => i.id === 'A01') as AutofokerItem;
    expect(item).toMatchObject({ status: 'paused', stop: { cause: 'agent_cancel', actor: 'agent:claude-code' } });
    const status = await autonomyStatus(env.root, grants(env));
    setMessageLanguage('en');
    try {
      const text = renderAutonomyStatus(status);
      expect(text).toContain('Stopped by an agent (agent:claude-code), not by you');
      expect(text).not.toContain('Paused by you');
    } finally {
      setMessageLanguage('es');
    }
    expect(renderAutonomyStatus(status)).not.toContain('Pausadas por ti');
    // The person decides: unpause clears the record.
    await personResumes(env.root, 'A01');
    expect(
      ((await new StateStore(env.root).load()).items.find((i) => i.id === 'A01') as AutofokerItem).stop,
    ).toBeUndefined();
  }, 120_000);

  it("cancelling an item whose task an agent already cancelled keeps the agent's decision", async () => {
    const env = await scenario();
    const a01 = (await new StateStore(env.root).load()).items.find((i) => i.id === 'A01') as AutofokerItem;
    await new TaskStore(env.root, { actor: 'cli:ana' }).cancel(a01.task_id as string, 'cancel:agent:claude-code');
    await cancelItem(env.root, 'A01', { actor: 'cli:ana', origin: { kind: 'terminal' } });
    const after = (await new StateStore(env.root).load()).items.find((i) => i.id === 'A01') as AutofokerItem;
    expect(after).toMatchObject({ status: 'cancelled', stop: { cause: 'agent_cancel', actor: 'agent:claude-code' } });
  }, 120_000);

  it('a cancellation from an interactive terminal is the person; a script or an older record is unconfirmed', async () => {
    for (const [reason, cause] of [
      ['cancel:terminal', 'person_request'],
      ['cancel', 'unconfirmed_request'],
    ] as const) {
      const env = await scenario();
      const a01 = (await new StateStore(env.root).load()).items.find((i) => i.id === 'A01') as AutofokerItem;
      await new TaskStore(env.root, { actor: 'cli:ana' }).cancel(a01.task_id as string, reason);
      await reconcile(env.root, grants(env));
      const status = await autonomyStatus(env.root, grants(env));
      expect(status.paused[0]).toMatchObject({ id: 'A01', cause, actor: 'cli:ana' });
      setMessageLanguage('en');
      try {
        const text = renderAutonomyStatus(status);
        if (cause === 'person_request') expect(text).toContain('Paused by you');
        else expect(text).toMatch(/Stopped by an unconfirmed actor .*cli:ana/);
        if (cause !== 'person_request') expect(text).not.toContain('Paused by you');
      } finally {
        setMessageLanguage('es');
      }
    }
  }, 240_000);

  it('pause and cancel record their origin; the ledger keeps who asked; an old pause without a record is not the person', async () => {
    const env = await scenario();
    await pauseItem(env.root, 'B01', { origin: { kind: 'agent', host: 'codex' }, actor: 'cli:ana' });
    await pauseItem(env.root, 'C01', { origin: { kind: 'terminal' }, actor: 'cli:ana' });
    await pauseItem(env.root, 'E01');
    const items = (await new StateStore(env.root).load()).items;
    const stop = (id: string) => (items.find((i) => i.id === id) as AutofokerItem).stop;
    expect(stop('B01')).toMatchObject({ cause: 'agent_cancel', actor: 'agent:codex', action: 'pause' });
    expect(stop('C01')).toMatchObject({ cause: 'person_request', actor: 'cli:ana', action: 'pause' });
    expect(stop('E01')).toMatchObject({ cause: 'unconfirmed_request', action: 'pause' });
    // An agent cancels a claimed item: the ledger event names the agent.
    const a01 = items.find((i) => i.id === 'A01') as AutofokerItem;
    await cancelItem(env.root, 'A01', { actor: 'cli:ana', origin: { kind: 'agent', host: 'codex' } });
    const event = await new TaskStore(env.root).cancellation(a01.task_id as string);
    // Through the API without an actor, the ledger actor is foker; the recorded agent origin still wins.
    expect(eventOrigin('foker', event?.reason ?? null)).toEqual({ kind: 'agent', host: 'codex' });
    expect(event).toMatchObject({ actor: 'cli:ana', reason: 'cancel:agent:codex' });
    const cancelled = (await new StateStore(env.root).load()).items.find((i) => i.id === 'A01') as AutofokerItem;
    expect(cancelled).toMatchObject({ status: 'cancelled', stop: { cause: 'agent_cancel', actor: 'agent:codex' } });
    // A paused item recorded before this change (no stop) is never reported as the person's.
    await new StateStore(env.root).update((state) => {
      const c01 = state.items.find((i) => i.id === 'C01') as AutofokerItem;
      delete c01.stop;
    });
    const status = await autonomyStatus(env.root, grants(env));
    expect(status.paused.find((p) => p.id === 'C01')).toMatchObject({ cause: 'unconfirmed_request', actor: 'unknown' });
  }, 120_000);
});
