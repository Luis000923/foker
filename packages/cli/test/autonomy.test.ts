/** `foker autonomy status|pending|explain` (issues #24/#26): JSON shape, es/en text, read-only behaviour. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StateStore } from '@foker/autofoker';
import { approveLegacyTrust, submitTask, TaskStore } from '@foker/engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type IO, main } from '../src/main.js';

// biome-ignore lint/suspicious/noExplicitAny: CLI JSON payloads are asserted structurally per test.
type Data = Record<string, any>;
let root: string;
let trustDir: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' }).trim();
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

async function run(argv: string[], json = true): Promise<{ code: number; raw: string; data: Data }> {
  const chunks: string[] = [];
  const io: IO = {
    stdout: (t) => chunks.push(t),
    stderr: () => {},
    isTTY: false,
    prompt: async () => '',
    confirm: async () => false,
    trustBaseDir: trustDir,
  };
  const code = await main([...argv, ...(json ? ['--json'] : []), '--cwd', root], {}, io);
  const raw = chunks.join('');
  return { code, raw, data: json ? (JSON.parse(raw).data as Data) : {} };
}

const config = (language: 'en' | 'es') =>
  `version: 1\nintegrations:\n  language: ${language}\nvalidation:\n  profiles:\n    default: {checks: [security]}\n  checks:\n    security: {builtin: static-security}\n`;

/** U01 waits for a person (approval), U02 is independent, U03 depends on U01. */
async function backlog(reconcile = true) {
  for (const [title, scope] of [
    ['Task one', 'a/**'],
    ['Task two', 'b/**'],
    ['Task three', 'c/**'],
  ] as const)
    expect((await run(['autofoker', '--tasks', title, '--scope', scope])).code).toBe(0);
  await approveLegacyTrust(root, { trustBaseDir: trustDir, approvedBy: 'test' });
  const tasks = new TaskStore(root, { authzBaseDir: trustDir });
  const parked = await tasks.begin({ description: 'U01: Task one', scope: { paths: ['a/**'] } });
  write('a/AGENTS.md', '# Rules\n');
  expect((await submitTask(root, parked.task_id, { trustBaseDir: trustDir })).state).toBe('AWAITING_APPROVAL');
  await new StateStore(root).update((state) => {
    const u01 = state.items.find((i) => i.id === 'U01');
    const u03 = state.items.find((i) => i.id === 'U03');
    if (!u01 || !u03) throw new Error('backlog not created');
    u01.status = 'claimed';
    u01.task_id = parked.task_id;
    u03.deps = ['U01'];
  });
  git('add', '-A');
  git('commit', '-qm', 'backlog');
  if (reconcile) expect((await run(['autofoker', 'reconcile'])).code).toBe(0);
  return parked.task_id;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'foker-cli-autonomy-'));
  trustDir = mkdtempSync(join(tmpdir(), 'foker-cli-autonomy-trust-'));
  write('package.json', JSON.stringify({ name: 'demo-app', private: true }));
  write('foker.config.yaml', config('en'));
  write('.gitignore', '.foker/\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(trustDir, { recursive: true, force: true });
});

describe('foker autonomy', () => {
  it('status --json: stable shape with independent work, waiting dependents and one grouped decision', async () => {
    const taskId = await backlog();
    const before = readFileSync(join(root, '.foker/autofoker/state.json'), 'utf8');
    const r = await run(['autonomy', 'status']);
    expect(r.code).toBe(0);
    expect(Object.keys(r.data).sort()).toEqual(
      [
        'auto_resolvable',
        'blocked',
        'bundle',
        'checkpoint',
        'continues',
        'if_wait',
        'mode',
        'paused',
        'pending',
        'phase',
        'recovery_cost',
        'schema',
        'state',
        'trust',
        'waiting',
      ].sort(),
    );
    expect(r.data['schema']).toBe('foker.autonomy/1');
    expect(r.data['state']).toBe('continuing_with_pending');
    expect(r.data['continues']['ready']).toEqual(['U02']);
    expect(r.data['blocked']).toMatchObject([{ id: 'U01', task_id: taskId, category: 'approval', who: 'human' }]);
    expect(r.data['waiting']).toMatchObject([{ id: 'U03', reason: 'depends_on_blocked', waits_on: ['U01'] }]);
    expect(r.data['pending']).toHaveLength(1);
    expect(r.data['if_wait']).toEqual({ continue: 1, blocked: 1, waiting: 1 });
    expect(r.data['recovery_cost']).toEqual({ foker_managed_tokens: 0, advisory_tokens: 0, advisory_items: [] });
    // Read-only: the backlog is byte-identical afterwards.
    expect(readFileSync(join(root, '.foker/autofoker/state.json'), 'utf8')).toBe(before);
  }, 120_000);

  it('the ledger is the source of truth: a stale claimed item is reported blocked with reconcile_needed', async () => {
    await backlog(false);
    const r = await run(['autonomy', 'status']);
    expect(r.data['blocked']).toMatchObject([{ id: 'U01', reconcile_needed: true }]);
    expect(r.data['waiting']).toMatchObject([{ id: 'U03', waits_on: ['U01'] }]);
    const explain = await run(['autonomy', 'explain', 'U01'], false);
    expect(explain.raw).toContain('run foker autofoker reconcile');
  }, 120_000);

  it('task resolve on a task already past approval exits 0, not 6 (nobody is needed)', async () => {
    await approveLegacyTrust(root, { trustBaseDir: trustDir, approvedBy: 'test' });
    const tasks = new TaskStore(root, { authzBaseDir: trustDir });
    const done = await tasks.begin({ description: 'plain', scope: { paths: ['b/**'] } });
    write('b/x.md', 'x\n');
    expect((await submitTask(root, done.task_id, { trustBaseDir: trustDir })).state).toBe('COMPLETED');
    const r = await run(['task', 'resolve', done.task_id]);
    expect(r.data['state']).toBe('COMPLETED');
    expect(r.code).toBe(0);
    // A task still waiting for a person keeps exit 6.
    git('add', '-A');
    git('commit', '-qm', 'plain');
    const parked = await backlog();
    expect((await run(['task', 'resolve', parked])).code).toBe(6);
  }, 120_000);

  it('pending and status text follow integrations.language (en, then es)', async () => {
    await backlog();
    const en = await run(['autonomy', 'pending'], false);
    expect(en.raw).toContain('Decisions for you (1), one per command:');
    expect(en.raw).toContain('If you wait: 1 independent task(s) go on; 1 stay blocked and 1 wait on another.');
    write('foker.config.yaml', config('es'));
    // Committed: an uncommitted change outside U02's scope would hold it in this worktree (claim refuses it).
    git('commit', '-qam', 'language es');
    const es = await run(['autonomy', 'pending'], false);
    expect(es.raw).toContain('Decisiones tuyas (1), una por comando:');
    expect(es.raw).toContain('Si esperas: siguen 1 tarea(s) independiente(s)');
    const status = await run(['autonomy', 'status'], false);
    expect(status.raw).toContain(
      'Hay 1 decisión(es) tuya(s) pendiente(s), pero 1 tarea(s) independiente(s) continúan.',
    );
  }, 120_000);

  it('pending --json carries the bundle proposal and the exact command per decision', async () => {
    await backlog();
    const r = await run(['autonomy', 'pending']);
    expect(Object.keys(r.data).sort()).toEqual(['bundle', 'if_wait', 'pending', 'schema']);
    expect(r.data['pending'][0]).toMatchObject({ category: 'approval', items: ['U01'] });
    expect(r.data['pending'][0]['command']).toContain('foker approvals grant --bundle');
    expect(r.data['bundle']['command']).toBe(r.data['pending'][0]['command']);
  }, 120_000);

  it('explain: cause, evidence, who must act, what it holds back; waiting items and unknown ids', async () => {
    const taskId = await backlog();
    const blocked = await run(['autonomy', 'explain', 'U01']);
    expect(blocked.data).toMatchObject({
      schema: 'foker.autonomy.explain/1',
      id: 'U01',
      task_id: taskId,
      status: 'blocked',
      holds_back: ['U03'],
      retry: null,
      blocked: { category: 'approval', who: 'human', accounting: 'foker_managed', tokens_estimate: 0 },
    });
    expect((await run(['autonomy', 'explain', taskId])).data['id']).toBe('U01');
    const waiting = await run(['autonomy', 'explain', 'U03']);
    expect(waiting.data['waiting']).toMatchObject({ reason: 'depends_on_blocked', waits_on: ['U01'] });
    expect(waiting.data['blocked']).toBeNull();
    const text = await run(['autonomy', 'explain', 'U01'], false);
    expect(text.raw).toContain('Holds back: U03');
    const missing = await run(['autonomy', 'explain', 'Z99']);
    expect(missing.code).not.toBe(0);
    const none = await run(['autonomy', 'explain']);
    expect(none.code).not.toBe(0);
  }, 120_000);

  it('doctor reports the pending decisions when a run exists', async () => {
    await backlog();
    const r = await run(['doctor']);
    const check = (r.data['checks'] as { id: string; status: string; hint?: string }[]).find(
      (c) => c.id === 'autonomy',
    );
    expect(check).toMatchObject({ status: 'warn', hint: 'foker autonomy pending' });
  }, 120_000);
});
