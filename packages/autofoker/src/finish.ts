import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  completedCandidateIntact,
  FokerError,
  loadConfig,
  matchGlobs,
  onlyFokerHooks,
  pathInScope,
  submitTask,
  TaskStore,
} from '@foker/engine';
import type { TaskRecord } from '@foker/schemas';
import { StateStore } from './store.js';
import { type Brief, type ClaimOptions, claimItem, nextItems, reconcile, uncommittedPaths } from './workflow.js';

/**
 * Closes a unit of work in one command: submit, commit, bring the backlog up to date and, when asked, take the next
 * one (ADR-073). It joins the commands an agent ran one after the other and adds no permission: the gates decide as in
 * `task submit`, and nothing is committed unless the ledger says COMPLETED.
 */

const run = promisify(execFile);

export interface FinishOptions extends ClaimOptions {
  /** Subject of the commit; the title of the unit by default. */
  message?: string;
  /** Leaves the commit to the caller. */
  noCommit?: boolean;
  /** Claims the next unit when exactly this session can go on with it. */
  next?: boolean;
  summary?: string;
  configPath?: string;
}

export interface Problem {
  gate: string;
  status: string;
  rule?: string;
  file?: string;
  message: string;
}

export interface FinishResult {
  id: string;
  task_id: string;
  state: TaskRecord['state'];
  commit: string | null;
  /** Why there is no commit, when there is work that was not committed. */
  not_committed: string | null;
  problems: Problem[];
  /** Items that can start now. */
  ready: string[];
  /** Items that are not done, blocked ones included: while there is one, the work is not finished. */
  open: string[];
  next: Brief | null;
  /** Why the next unit was not claimed, when it was asked for and could not be. */
  not_claimed: string | null;
}

const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'];

/** Hooks of the project that a commit would run: whoever commits decides about them. The ones Foker wrote may run. */
async function commitHooks(root: string): Promise<string[]> {
  const dir = (await run('git', ['rev-parse', '--git-path', 'hooks'], { cwd: root })).stdout.trim();
  const names = await readdir(resolve(root, dir)).catch(() => [] as string[]);
  const found = names.filter((n) => COMMIT_HOOKS.includes(n));
  if (!found.length) return found;
  const own = await onlyFokerHooks(root);
  return found.filter((n) => !own.includes(n));
}

/** Commits what the task validated and nothing else: `intact` says that the files are still the ones that the gates saw. */
async function commitWork(
  root: string,
  intact: () => Promise<boolean>,
  scope: string[],
  message: string,
  configPath?: string,
): Promise<{ commit: string | null; reason: string | null }> {
  const all = await uncommittedPaths(root);
  if (!all.length) return { commit: null, reason: null };
  const { policy } = await loadConfig(root, configPath ? { configPath } : {});
  const outside = all.filter((p) => !pathInScope(p, scope));
  if (outside.length) return { commit: null, reason: `outside the scope: ${outside.slice(0, 5).join(', ')}` };
  const secret = all.filter((p) => matchGlobs(p, policy.secret_globs));
  if (secret.length) return { commit: null, reason: `a person commits secret files: ${secret.slice(0, 5).join(', ')}` };
  const changed =
    'the files are not the ones that the gates accepted: something was edited later, so commit it yourself';
  if (!(await intact())) return { commit: null, reason: changed };
  const hooks = await commitHooks(root);
  if (hooks.length)
    return { commit: null, reason: `the project has Git hooks (${hooks.join(', ')}): commit it yourself` };
  try {
    await run('git', ['add', '-A'], { cwd: root });
    // What another program wrote in the meantime is staged too, and is not committed.
    const staged = await run('git', ['diff', '--cached', '--name-only', '--no-renames', '-z'], {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (staged.stdout.split('\0').some((p) => p && !all.includes(p)) || !(await intact()))
      return { commit: null, reason: changed };
    await run('git', ['commit', '--quiet', '-m', message], { cwd: root });
    return { commit: (await run('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim(), reason: null };
  } catch (error) {
    const text = String((error as { stderr?: string }).stderr || (error as Error).message);
    return { commit: null, reason: `git: ${text.trim().split('\n').slice(0, 2).join(' ').slice(0, 300)}` };
  }
}

/** What stopped a submission, without the gates that passed. */
export function problemsOf(task: Pick<TaskRecord, 'last_gates'>): Problem[] {
  return (task.last_gates ?? [])
    .filter((g) => !['pass', 'skipped'].includes(g.status))
    .flatMap((g) => {
      const base = { gate: String(g.gate), status: String(g.status) };
      const found = (g.findings ?? []).map((f) => ({
        ...base,
        ...(f.rule ? { rule: String(f.rule) } : {}),
        ...(f.file ? { file: String(f.file) } : {}),
        message: String(f.message ?? '').slice(0, 400),
      }));
      return found.length ? found : [{ ...base, message: '' }];
    });
}

export async function finishItem(root: string, id: string, options: FinishOptions = {}): Promise<FinishResult> {
  const store = new StateStore(root, options.clock);
  const item = (await store.load()).items.find((i) => i.id === id);
  if (!item) throw new FokerError('FKR-INP-001', `Elemento inexistente: ${id}`);
  if (!item.task_id)
    throw new FokerError('FKR-TSK-002', `${id} no está en curso: empieza con foker autofoker claim ${id}`);
  const tasks = new TaskStore(root, options.clock ? { clock: options.clock } : {});
  let task = await tasks.get(item.task_id);
  // Repeating a finish that was cut goes on from what the ledger already says.
  if (['RUNNING', 'REJECTED', 'VALIDATING'].includes(task.state)) {
    await submitTask(root, item.task_id, {
      ...(options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {}),
      ...(options.configPath ? { configPath: options.configPath } : {}),
      ...(options.summary ? { summary: options.summary } : {}),
    });
    task = await tasks.get(item.task_id);
  }
  await reconcile(root, {
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {}),
  });
  // A grant of a person may have approved it while the backlog was brought up to date.
  task = await tasks.get(item.task_id);
  const done = task.state === 'COMPLETED';
  const saved =
    done && !options.noCommit
      ? await commitWork(
          root,
          async () =>
            completedCandidateIntact(root, task, await tasks.ledger(task.task_id), {
              ...(options.configPath ? { configPath: options.configPath } : {}),
            }),
          item.scope,
          (options.message || item.title).slice(0, 2000),
          options.configPath,
        )
      : { commit: null, reason: null };
  const state = await store.load();
  const ready = nextItems(state, Number.POSITIVE_INFINITY).ready.map((i) => i.id);
  const following = ready[0];
  let next: Brief | null = null;
  let refused: string | null = null;
  if (options.next && done && following) {
    if (saved.reason || (await uncommittedPaths(root)).length) refused = 'there is work that is not committed';
    // The commit is made: a claim that fails must not hide it.
    else
      next = await claimItem(root, following, options).catch((error: unknown) => {
        refused = `${following}: ${error instanceof Error ? error.message : String(error)}`;
        return null;
      });
  }
  return {
    id,
    task_id: item.task_id,
    state: task.state,
    commit: saved.commit,
    not_committed: saved.reason,
    problems: done ? [] : problemsOf(task),
    ready: next ? ready.slice(1) : ready,
    open: state.items.filter((i) => !['done', 'cancelled'].includes(i.status)).map((i) => i.id),
    next,
    not_claimed: refused,
  };
}
