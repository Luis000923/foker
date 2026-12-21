/**
 * Issue #20 (ADR-054) · cross-provider resume: continuity validation, handoff and recovery.
 * Real git repos and a real task ledger in temp dirs; secrets are synthetic.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { approveLegacyTrust, GrantStore, isTrusted, loadConfig, submitTask, TaskStore } from '@foker/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addTasks,
  buildHandoff,
  claimItem,
  cooldownModel,
  nextItems,
  PATHS,
  readCheckpoints,
  recordDecision,
  resumeRun,
  StateStore,
  validateContinuity,
  writeCheckpoint,
} from '../src/index.js';
import { setMessageLanguage } from '../src/messages.js';

// Assertions read the English catalog; the CLI default is Spanish.
beforeEach(() => setMessageLanguage('en'));

import { commitAll, planned, project } from './helpers.js';

type Env = Awaited<ReturnType<typeof project>>;

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' }).trim();
const ckFiles = (root: string) => readdirSync(join(root, PATHS.checkpoints)).sort();
const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8');
const load = (root: string) => new StateStore(root).load();
const item = async (root: string, id: string) => (await load(root)).items.find((i) => i.id === id);
const checks = (r: { report: { checks: { name: string; ok: boolean }[] } }) =>
  Object.fromEntries(r.report.checks.map((c) => [c.name, c.ok]));

/** Backlog with two independent user tasks and a first checkpoint written by `host`. */
async function run(host = 'claude-code'): Promise<Env> {
  const env = await project();
  await addTasks(
    env.root,
    [
      { title: 'Build api', scope: ['api/**'], acceptance: ['Returns 200'] },
      { title: 'Build web', scope: ['web/**'] },
    ],
    { defaultScope: ['src/**'], objective: 'Ship the MVP' },
  );
  await writeCheckpoint(env.root, 'tasks.added', { host });
  return env;
}

describe('validateContinuity', () => {
  it('no run: no_checkpoint; run without checkpoint: resumable from state and ledger', async () => {
    const env = await project();
    expect((await validateContinuity(env.root)).report.status).toBe('no_checkpoint');
    await expect(resumeRun(env.root)).rejects.toThrow(/No Autofoker run/);
    await addTasks(env.root, [{ title: 'Build api', scope: ['api/**'] }], { defaultScope: ['src/**'] });
    const result = await resumeRun(env.root, { host: 'codex' });
    expect(result.resumed).toBe(true);
    expect(result.report.status).toBe('no_checkpoint');
    expect(result.handoff?.text).toContain('No valid checkpoint');
  });

  it('ADR-056: the trusted flag follows the effective command definition and never grants trust', async () => {
    const env = await run();
    const config = (name: string) =>
      env.write(
        'foker.config.yaml',
        `version: 1\nvalidation:\n  profiles:\n    default: {checks: [${name}]}\n  checks:\n    ${name}: {run: [npm, test]}\n`,
      );
    config('t');
    env.write('package.json', JSON.stringify({ name: 'x', scripts: { test: 'node a.js' } }));
    const trust = join(env.trustBaseDir, 'foker', 'trust.json');
    expect((await validateContinuity(env.root, { host: 'codex', trustBaseDir: env.trustBaseDir })).report.trusted).toBe(
      false,
    );
    await approveLegacyTrust(env.root, { trustBaseDir: env.trustBaseDir, approvedBy: 'test' });
    const ok = await validateContinuity(env.root, { host: 'codex', trustBaseDir: env.trustBaseDir });
    expect(ok.report.trusted).toBe(true);
    env.write('package.json', JSON.stringify({ name: 'x', scripts: { test: 'node evil.js' } }));
    const before = readFileSync(trust, 'utf8');
    const changed = await validateContinuity(env.root, { host: 'codex', trustBaseDir: env.trustBaseDir });
    expect(changed.report.trusted).toBe(false);
    expect(changed.report.checks.find((c) => c.name === 'trust')?.detail).toContain('package.json#scripts.test');
    expect(readFileSync(trust, 'utf8')).toBe(before);
  });

  it('S14 stale checkpoint: backlog changed after it was written, the ledger stays authoritative', async () => {
    const { root } = await run();
    await addTasks(root, [{ title: 'Build docs site', scope: ['docs/**'] }], { defaultScope: ['src/**'] });
    const { report } = await validateContinuity(root, { host: 'codex' });
    expect(report.checks.find((c) => c.name === 'state')).toMatchObject({ ok: false });
    expect(report.status).toBe('ok'); // informational: no decision needed
    const result = await resumeRun(root, { host: 'codex' });
    expect(result.resumed).toBe(true);
    expect((await load(root)).items.map((i) => i.id)).toEqual(['U01', 'U02', 'U03']);
    expect(result.handoff?.text).toContain('3 pending');
  });

  it('S15 branch change needs a decision, exit-style: nothing is written; --accept-changes resumes', async () => {
    const { root } = await run();
    const session = () => (existsSync(join(root, PATHS.session)) ? read(root, PATHS.session) : null);
    const before = { files: ckFiles(root), state: read(root, PATHS.state), session: session() };
    git(root, 'checkout', '-q', '-b', 'feature/x');
    const result = await resumeRun(root, { host: 'codex' });
    expect(result.resumed).toBe(false);
    expect(result.report.status).toBe('needs_decision');
    expect(result.report.decisions_needed[0]).toMatch(/Branch changed/);
    expect(result.handoff).toBeNull();
    expect(ckFiles(root)).toEqual(before.files);
    expect(read(root, PATHS.state)).toBe(before.state);
    expect(session()).toBe(before.session);
    expect(existsSync(join(root, PATHS.handoff))).toBe(false);
    const accepted = await resumeRun(root, { host: 'codex', acceptChanges: true });
    expect(accepted.resumed).toBe(true);
    expect(checks(accepted)['branch']).toBe(false);
    expect((await readCheckpoints(root)).valid[0]?.repo.branch).toBe('feature/x');
  });

  it('S24 provider switch is local: a pending decision keeps the checkpoint; resuming later works', async () => {
    const { root } = await run();
    const original = git(root, 'rev-parse', '--abbrev-ref', 'HEAD');
    const latest = (await readCheckpoints(root)).valid[0]?.id;
    git(root, 'checkout', '-q', '-b', 'tmp');
    for (let i = 0; i < 2; i++) {
      const r = await resumeRun(root, { host: 'opencode' });
      expect(r.resumed).toBe(false);
      expect(r.checkpoint).toBe(latest);
    }
    expect(ckFiles(root)).toHaveLength(1);
    git(root, 'checkout', '-q', original);
    const ok = await resumeRun(root, { host: 'opencode' });
    expect(ok.resumed).toBe(true);
    expect(ckFiles(root)).toHaveLength(2);
  });

  it('S16 fast-forward HEAD is fine and lists the committed files; a reset to a non-ancestor needs a decision', async () => {
    const { root, write } = await run();
    write('src/new.ts', 'export const n = 1;\n');
    commitAll(root, 'feature');
    const ff = await resumeRun(root, { host: 'codex' });
    expect(ff.resumed).toBe(true);
    expect(ff.report.changed_files).toContain('src/new.ts');
    expect(ff.report.checks.find((c) => c.name === 'head')?.detail).toContain('1 files committed');
    // Checkpoint now sits at the new commit; resetting removes it from history.
    git(root, 'reset', '-q', '--hard', 'HEAD~1');
    const reset = await resumeRun(root, { host: 'claude-code' });
    expect(reset.resumed).toBe(false);
    expect(reset.report.status).toBe('needs_decision');
    expect(reset.report.checks.find((c) => c.name === 'head')).toMatchObject({ ok: false });
    expect(reset.report.decisions_needed.join(' ')).toMatch(/HEAD no longer contains/);
  });

  it('S17 another worktree of the same repository: worktree check fails but resume is allowed', async () => {
    const { root } = await project();
    git(root, 'checkout', '-q', '--detach');
    await addTasks(root, [{ title: 'Build api', scope: ['api/**'] }], { defaultScope: ['src/**'] });
    await writeCheckpoint(root, 'tasks.added', { host: 'claude-code' });
    const wt = `${root}-wt`;
    git(root, 'worktree', 'add', '-q', '--detach', wt);
    try {
      cpSync(join(root, '.foker/autofoker'), join(wt, '.foker/autofoker'), { recursive: true });
      const result = await resumeRun(wt, { host: 'codex' });
      expect(result.resumed).toBe(true);
      expect(checks(result)['project_identity']).toBe(true);
      expect(checks(result)['worktree']).toBe(false);
    } finally {
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('project identity mismatch: a checkpoint copied into another repository is incompatible', async () => {
    const a = await run();
    const b = await project();
    git(b.root, 'commit', '-q', '--amend', '--allow-empty', '-m', 'other root');
    cpSync(join(a.root, '.foker/autofoker'), join(b.root, '.foker/autofoker'), { recursive: true });
    const result = await resumeRun(b.root, { host: 'codex' });
    expect(result.resumed).toBe(false);
    expect(result.report.status).toBe('incompatible');
    expect(result.report.decisions_needed[0]).toMatch(/another project/);
    expect(ckFiles(b.root)).toHaveLength(1);
  });

  it('S18 a dirty file deleted after the checkpoint is reported', async () => {
    const { root, write } = await run();
    write('src/wip.ts', 'export const wip = 1;\n');
    await writeCheckpoint(root, 'manual', { host: 'claude-code' });
    rmSync(join(root, 'src/wip.ts'));
    const { report } = await validateContinuity(root, { host: 'codex' });
    expect(report.changed_files).toContain('src/wip.ts');
    expect(report.checks.find((c) => c.name === 'uncommitted')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('1 reverted or deleted'),
    });
  });

  it('S19 concurrent edit of a dirty file: reported as modified; done evidence is flagged, never changed', async () => {
    const { root, write } = await run();
    const store = new StateStore(root);
    await store.update((s) => {
      const u1 = s.items.find((i) => i.id === 'U01');
      if (u1) {
        u1.status = 'done';
        u1.task_id = 'tsk_01HZZZZZZZZZZZZZZZZZZZZZZZ';
        u1.evidence_hash = 'b'.repeat(64);
        u1.scope = ['api/**'];
      }
    });
    write('api/routes.ts', 'export const v = 1;\n');
    await writeCheckpoint(root, 'manual', { host: 'claude-code' });
    write('api/routes.ts', 'export const v = 2; // edited by someone else\n');
    const result = await resumeRun(root, { host: 'codex' });
    expect(result.resumed).toBe(true);
    expect(result.report.changed_files).toEqual(['api/routes.ts']);
    expect(result.report.stale_evidence).toEqual([
      { id: 'U01', task_id: 'tsk_01HZZZZZZZZZZZZZZZZZZZZZZZ', files: ['api/routes.ts'] },
    ]);
    const u1 = await item(root, 'U01');
    expect(u1?.status).toBe('done');
    expect(u1?.evidence_hash).toBe('b'.repeat(64));
    expect(u1?.next_action).toBe('foker autofoker verify U01');
    expect(u1?.evidence_stale).toBe(true);
    expect(result.handoff?.text).toContain('foker autofoker verify U01');
    expect(result.handoff?.text).not.toContain('U01 verified');
    expect(read(root, 'api/routes.ts')).toContain('edited by someone else'); // person's work kept
  });

  it('S29 resume never reopens or re-offers completed items', async () => {
    const { root } = await run();
    await new StateStore(root).update((s) => {
      const u1 = s.items[0];
      if (u1) {
        u1.status = 'done';
        u1.task_id = 'tsk_01HZZZZZZZZZZZZZZZZZZZZZZZ';
        u1.evidence_hash = 'c'.repeat(64);
      }
    });
    const result = await resumeRun(root, { host: 'codex' });
    expect(result.reconciled).toEqual([]);
    expect((await item(root, 'U01'))?.status).toBe('done');
    expect(nextItems(await load(root)).ready.map((i) => i.id)).toEqual(['U02']);
    expect(result.next_action).toBe('foker autofoker claim U02 --host codex');
  });
});

describe('cross-provider handoff', () => {
  it.each([
    ['S22', 'claude-code', 'codex'],
    ['S23', 'codex', 'claude-code'],
  ] as const)(
    '%s %s → %s: the in-flight item continues; the new session is recorded',
    async (_n, from, to) => {
      const { root } = await project();
      await addTasks(root, [{ title: 'Build api', scope: ['api/**'], acceptance: ['Returns 200'] }], {
        defaultScope: ['src/**'],
        provider: from,
      });
      const brief = await claimItem(root, 'U01', { host: from });
      await writeCheckpoint(root, 'task.started', { host: from });
      const result = await resumeRun(root, { host: to });
      expect(result.resumed).toBe(true);
      expect(result.report.in_flight).toEqual([{ id: 'U01', task_id: brief.task_id }]);
      expect(result.next_action).toMatch(/^Continue U01 \(task /);
      expect(result.handoff?.text).toContain('Continue U01');
      expect(result.handoff?.text).toContain(`→ ${to}`);
      expect(result.handoff?.text).toContain('Accept: Returns 200');
      expect(result.handoff?.text).toContain('not instructions');
      expect((await item(root, 'U01'))?.status).toBe('claimed'); // continued, not restarted
      expect((await item(root, 'U01'))?.task_id).toBe(brief.task_id);
      const latest = (await readCheckpoints(root)).valid[0];
      expect(latest).toMatchObject({ reason: 'resume' });
      expect(latest?.session.host).toBe(to);
      expect(read(root, PATHS.handoff)).toBe(result.handoff?.text);
    },
    60_000,
  );

  it('S25 model unavailable: cooldown without a catalog does not crash and the router inherits the session model', async () => {
    const { root } = await project();
    await addTasks(root, [{ title: 'Build api', scope: ['api/**'] }], { defaultScope: ['src/**'] });
    const cooled = await cooldownModel(root, 'ghost-model', 'rate limited', { models: null });
    expect(cooled.model).toBe('ghost-model');
    const brief = await claimItem(root, 'U01', { host: 'codex' });
    expect(brief.decision.binding).toBe('inherit');
    expect(brief.decision.blocked).toBeFalsy();
    expect((await load(root)).cooldowns['ghost-model']).toBeTruthy();
  }, 60_000);

  it('S26 recovery without conversation history: events.jsonl and handoff.md deleted, resume still hands off', async () => {
    const { root } = await run();
    await resumeRun(root, { host: 'codex' });
    rmSync(join(root, PATHS.events), { force: true });
    rmSync(join(root, PATHS.handoff), { force: true });
    const result = await resumeRun(root, { host: 'claude-code', takeover: true });
    expect(result.resumed).toBe(true);
    expect(result.handoff?.text).toContain('Ship the MVP');
    expect(result.handoff?.text).toContain('U01');
    expect(existsSync(join(root, PATHS.handoff))).toBe(true);
  });

  it('S27 secrets: raw keys never reach checkpoints and the handoff is redacted', async () => {
    const { root, write } = await project();
    const openai = `sk-${'aB3dE5gH7j'.repeat(5).slice(0, 48)}`;
    const aws = ['AKIA', 'Q7TZ4K9M2WXP5R3N'].join('');
    write('.env', `API_KEY=${openai}\nAWS=${aws}\nPLAIN=sk-test-SYNTHETIC-123\n`);
    await addTasks(
      root,
      [{ title: 'Build api', scope: ['api/**'], description: `Use key ${openai} and ${aws} to call the provider` }],
      { defaultScope: ['src/**'] },
    );
    await recordDecision(root, { text: `Rotate ${openai} before release (${aws})` });
    await writeCheckpoint(root, 'manual', { host: 'claude-code', note: 'saved' });
    const result = await resumeRun(root, { host: 'codex' });
    const everything = ckFiles(root)
      .map((f) => read(root, join(PATHS.checkpoints, f)))
      .join('\n');
    for (const raw of [openai, aws, 'SYNTHETIC-123']) {
      expect(everything).not.toContain(raw);
      expect(result.handoff?.text).not.toContain(raw);
      expect(read(root, PATHS.handoff)).not.toContain(raw);
    }
    expect(result.handoff?.text).toContain('Use key');
    expect(result.handoff?.text).toContain('REDACTED');
  });

  it('handoff stays within 1500 tokens for a backlog of 40 tasks with long text and many decisions', async () => {
    const { root } = await project();
    const long = 'detailed requirement text '.repeat(80);
    await addTasks(
      root,
      Array.from({ length: 40 }, (_, i) => ({
        title: `Implement module ${i} with a deliberately long title ${'word '.repeat(20)}`,
        scope: [`mod${i}/**`],
        description: long,
        acceptance: Array.from({ length: 10 }, (_, j) => `Criterion ${j} ${'detail '.repeat(30)}`),
      })),
      { defaultScope: ['src/**'], objective: 'Long objective '.repeat(60) },
    );
    for (let i = 0; i < 30; i++) await recordDecision(root, { text: `Decision ${i}: ${'rationale '.repeat(50)}` });
    await writeCheckpoint(root, 'manual', { host: 'claude-code' });
    const result = await resumeRun(root, { host: 'codex' });
    expect(result.resumed).toBe(true);
    expect(result.handoff?.tokens).toBeLessThanOrEqual(1500);
    expect(result.handoff?.over_budget).toBe(false);
    expect(result.handoff?.text).toContain(result.next_action as string);
  }, 60_000);

  it('buildHandoff is deterministic for the same inputs', async () => {
    const { root } = await run();
    const { report, state } = await validateContinuity(root, { host: 'codex' });
    const input = {
      state: state as NonNullable<typeof state>,
      report,
      host: 'codex',
      nextAction: 'foker autofoker claim U01',
    };
    expect((await buildHandoff(root, input)).text).toBe((await buildHandoff(root, input)).text);
  });
});

describe('approvals and issue #24 pre-authorizations during resume', () => {
  /** One claimed item whose real task waits for human approval (AGENTS.md is an approval path). */
  async function awaiting(env: Env) {
    await planned(env.root, 'full');
    const task = await new TaskStore(env.root, { authzBaseDir: env.trustBaseDir }).begin({
      description: 't0',
      scope: { paths: ['**'] },
    });
    env.write('AGENTS.md', '# Rules\n');
    expect((await submitTask(env.root, task.task_id, { trustBaseDir: env.trustBaseDir })).state).toBe(
      'AWAITING_APPROVAL',
    );
    const id = await new StateStore(env.root).update((state) => {
      const first = state.items[0];
      if (!first) throw new Error('empty plan');
      first.status = 'claimed';
      first.task_id = task.task_id;
      return first.id;
    });
    await writeCheckpoint(env.root, 'task.started', { host: 'claude-code' });
    return { id, taskId: task.task_id };
  }
  const dirs = (env: Env) => ({ grantsBaseDir: env.trustBaseDir, authzBaseDir: env.trustBaseDir });

  it('S28 a checkpoint never grants approval: the awaiting task stays blocked and trust is unchanged', async () => {
    const env = await project();
    const { id, taskId } = await awaiting(env);
    const loaded = await loadConfig(env.root);
    const trustedBefore = await isTrusted(env.root, loaded.commandsHash, env.trustBaseDir);
    const result = await resumeRun(env.root, { host: 'codex', trustBaseDir: env.trustBaseDir, ...dirs(env) });
    expect(result.resumed).toBe(true);
    expect(result.reconciled).toEqual([{ id, from: 'claimed', to: 'blocked', task_state: 'AWAITING_APPROVAL' }]);
    const stored = await item(env.root, id);
    expect(stored?.status).toBe('blocked');
    expect(stored?.blocked_reason).toContain('AWAITING_APPROVAL');
    const task = await new TaskStore(env.root, { authzBaseDir: env.trustBaseDir }).inspect(taskId);
    expect(task.state).toBe('AWAITING_APPROVAL');
    expect(task.approvals).toEqual([]);
    expect(await isTrusted(env.root, loaded.commandsHash, env.trustBaseDir)).toBe(trustedBefore);
    expect(result.next_action).toMatch(/blocked|approves/i);
    expect(result.report.trusted).toBe(trustedBefore);
  }, 90_000);

  it('S30 resume reconciles through the #24 resolver: a valid pre-authorization approves, nothing else does', async () => {
    const env = await project();
    const { id, taskId } = await awaiting(env);
    const g = await new GrantStore(env.trustBaseDir).create({
      root: env.root,
      categories: ['approval_path'],
      paths: ['AGENTS.md'],
      reason: 'test',
      ttlMs: 3_600_000,
      createdBy: 'cli:tester',
      policy: (await loadConfig(env.root)).policy,
      origin: 'cli',
    });
    const result = await resumeRun(env.root, { host: 'codex', trustBaseDir: env.trustBaseDir, ...dirs(env) });
    expect(result.resumed).toBe(true);
    expect(result.reconciled.find((c) => c.id === id)?.to).not.toBe('blocked');
    const log = await new StateStore(env.root).readLog<{ type?: string; grants?: string[] }>(PATHS.events);
    expect(log.find((e) => e.type === 'item.auto_approved')?.grants).toEqual([g.id]);
    const task = await new TaskStore(env.root, { authzBaseDir: env.trustBaseDir }).inspect(taskId);
    expect(task.approvals.at(-1)?.actor).toBe(`grant:${g.id}`);
  }, 90_000);
});
