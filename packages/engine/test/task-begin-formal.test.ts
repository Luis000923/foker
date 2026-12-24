/**
 * Counterexamples of formal/core/TaskBegin.tla reproduced on the real TaskStore: a task whose creation is cut or
 * observed half way. Model traces: formal/core/traces/TaskBegin-*.txt.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { builtPath } from '../../../scripts/lib/built.mjs';
import { recoverRepository, TaskStore } from '../src/tasks/index.js';
import { acquireLock } from '../src/tasks/storage.js';
import { taskId } from '../src/tasks/ulid.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'foker-begin-'));
  dirs.push(root);
  writeFileSync(join(root, 'a.txt'), 'a\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--no-verify', '-m', 'base');
  return root;
}
const input = { description: 'one', scope: { paths: ['**'] as [string] }, client_token: 'token-1' };
const files = (root: string, suffix: string) =>
  readdirSync(join(root, '.foker/tasks')).filter((n) => n.startsWith('tsk_') && n.endsWith(suffix));

const CHILD = `
const [engine, root, input] = process.argv.slice(2);
const { TaskStore } = await import(engine);
await new TaskStore(root).begin(JSON.parse(input));
`;
/** Runs begin in another process and kills it at `point`. */
function killedBegin(root: string, point: string) {
  const script = join(root, '.git', 'child.mjs');
  writeFileSync(script, CHILD);
  const r = spawnSync(
    process.execPath,
    [script, pathToFileURL(builtPath('engine')).href, root, JSON.stringify(input)],
    {
      env: { ...process.env, FOKER_FAULT_INJECT: point },
    },
  );
  expect(r.signal).toBe('SIGKILL');
}

describe('TaskStore.begin (formal/core/TaskBegin.tla)', () => {
  it('writes the first transaction under the lock of the task, so no reader can close its journal', async () => {
    const root = project();
    const now = Date.now();
    const random = () => new Uint8Array(10).fill(7);
    const id = taskId(now, random);
    mkdirSync(join(root, '.foker/tasks'), { recursive: true });
    // Another command holds the lock of the task, as `list` and `status` do while they recover its journal.
    const reader = await acquireLock(join(root, '.foker/tasks', `${id}.lock`));
    let begun = false;
    const begin = new TaskStore(root, { clock: () => now, random }).begin(input).then((task) => {
      begun = true;
      return task;
    });
    await new Promise((r) => setTimeout(r, 700));
    const early = { begun, journal: files(root, '.txn.json'), events: files(root, '.events.jsonl') };
    await reader.release();
    expect((await begin).task_id).toBe(id);
    expect(early).toEqual({ begun: false, journal: [], events: [] });
  });

  describe.skipIf(process.platform === 'win32')('killed while it creates the task', () => {
    it('after the event: list finds the task and a retry with the same token returns it', async () => {
      const root = project();
      killedBegin(root, 'task.after-append');
      expect(files(root, '.events.jsonl')).toHaveLength(1);
      const store = new TaskStore(root);
      const listed = await store.list();
      expect(listed.map((t) => t.client_token)).toEqual(['token-1']);
      expect((await store.begin(input)).task_id).toBe(listed[0]?.task_id);
      expect(files(root, '.events.jsonl')).toHaveLength(1);
      expect(files(root, '.txn.json')).toEqual([]);
    }, 30_000);

    it('after the event: foker recover finishes it', async () => {
      const root = project();
      killedBegin(root, 'task.after-append');
      const store = new TaskStore(root);
      expect((await recoverRepository(root, store, { dryRun: true })).tasks).toMatchObject([{ journal: 'pending' }]);
      const report = await recoverRepository(root, store);
      expect(report.tasks).toMatchObject([{ journal: 'rolled_forward', state: 'RUNNING' }]);
      expect(report.human_required).toEqual([]);
      expect((await recoverRepository(root, store)).tasks).toMatchObject([{ journal: 'none', state: 'RUNNING' }]);
    }, 30_000);

    it('before the event: nothing was created; list and recover undo it and a retry creates one task', async () => {
      for (const undo of ['list', 'recover'] as const) {
        const root = project();
        killedBegin(root, 'task.after-intent');
        const store = new TaskStore(root);
        if (undo === 'list') expect(await store.list()).toEqual([]);
        else {
          const report = await recoverRepository(root, store);
          expect(report.tasks).toMatchObject([{ journal: 'rolled_back', state: 'none' }]);
          expect(report.human_required).toEqual([]);
        }
        expect(files(root, '.txn.json')).toEqual([]);
        await store.begin(input);
        expect(await store.list()).toHaveLength(1);
        expect(existsSync(join(root, '.foker/tasks/begin.lock'))).toBe(false);
      }
    }, 30_000);
  });
});
