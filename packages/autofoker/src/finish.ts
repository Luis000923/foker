import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  completedCandidateIntact,
  type DeliveryProblem,
  type DeliveryResult,
  deliveryProblems,
  FokerError,
  loadConfig,
  matchGlobs,
  onlyFokerHooks,
  pathInScope,
  realValues,
  submitTask,
  TaskStore,
  verifyDelivery,
} from '@foker/engine';
import type { TaskRecord } from '@foker/schemas';
import { StateStore } from './store.js';
import { isTemplate, templateProblem } from './templates.js';
import {
  type Brief,
  type ClaimOptions,
  claimItem,
  mayOwnWork,
  nextItems,
  reconcile,
  revalidateItem,
  uncommittedPaths,
} from './workflow.js';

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
  /**
   * What the gates said of the files, apart from the state of the task and from the commit. `passed_again`: they were
   * edited after a first acceptance and accepted in a new task.
   */
  validation: 'passed' | 'passed_again' | 'not_passed';
  /** Templates of environment variables in the commit, whose content was checked. */
  templates?: string[];
  problems: Problem[];
  /**
   * With the last unit: whether the commit installs and starts from an empty folder. NOT_RUN is not a pass. `broken` are
   * documented commands that name something that is not there.
   */
  delivery?: DeliveryResult & { broken?: DeliveryProblem[] };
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

interface Committed {
  commit: string | null;
  reason: string | null;
  /** Templates of environment variables in the commit: the gates exclude them, so their content was checked here. */
  templates?: { path: string; blob: string }[];
}

/** Commits what the task validated and nothing else: `intact` says that the files are still the ones that the gates saw. */
async function commitWork(
  root: string,
  intact: () => Promise<boolean>,
  mayOwn: () => Promise<boolean>,
  scope: string[],
  message: string,
  configPath?: string,
): Promise<Committed> {
  const all = await uncommittedPaths(root);
  const { policy } = await loadConfig(root, configPath ? { configPath } : {});
  const git = (...args: string[]) => run('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  // `migrate --start` leaves a template with real values out, and Git does not look at what is written in its place.
  // A person can set that mark too: a file that is still the one of the index has nothing to commit.
  const marked = (await git('ls-files', '-v', '-z')).stdout
    .split('\0')
    .filter((l) => l.startsWith('S '))
    .map((l) => l.slice(2))
    .filter((p) => isTemplate(p, policy.secret_globs) && existsSync(join(root, p)));
  const unseen: string[] = [];
  for (const path of marked) {
    const listed = (await git('ls-files', '-s', '--', `:(literal)${path}`)).stdout.split(/\s/)[1];
    const now = await git('hash-object', '--', path).catch(() => null);
    if (!listed || now?.stdout.trim() !== listed) unseen.push(path);
  }
  if (unseen.length)
    return {
      commit: null,
      reason: `Git was told not to look at ${unseen.slice(0, 5).join(', ')}, because the original may hold real values: a person commits it, or write it under another name and delete it`,
    };
  if (!all.length) return { commit: null, reason: null };
  const outside = all.filter((p) => !pathInScope(p, scope));
  if (outside.length) return { commit: null, reason: `outside the scope: ${outside.slice(0, 5).join(', ')}` };
  const secret = all.filter((p) => matchGlobs(p, policy.secret_globs));
  const templates = secret.filter((p) => isTemplate(p, policy.secret_globs));
  const person = secret.filter((p) => !templates.includes(p));
  if (person.length) return { commit: null, reason: `a person commits secret files: ${person.slice(0, 5).join(', ')}` };
  // The gates do not see a template, so nothing else says whose it is.
  if (templates.length && !(await mayOwn()))
    return {
      commit: null,
      reason: `${templates.slice(0, 5).join(', ')} changed after this unit was closed, or while another one is in progress: commit it yourself or claim a unit for it`,
    };
  const real = (await Promise.all(templates.map((p) => templateProblem(root, p)))).filter((p) => p !== null);
  if (real.length)
    return {
      commit: null,
      reason: `a template may hold real values (${real.slice(0, 5).join('; ')}): leave them empty or write a placeholder such as <value>, and repeat finish`,
    };
  const changed =
    'the files changed while they were being committed: repeat finish and the gates will check them again';
  if (!(await intact())) return { commit: null, reason: changed };
  const hooks = await commitHooks(root);
  if (hooks.length)
    return { commit: null, reason: `the project has Git hooks (${hooks.join(', ')}): commit it yourself` };
  try {
    // The manifest of the task leaves an untracked template out, so it is staged once the rest is known to be the same.
    await git('add', '-A', '--', ':(top)', ...templates.map((p) => `:(top,exclude,literal)${p}`));
    if (!(await intact())) return { commit: null, reason: changed };
    // The old name of a template that was moved with Git is in neither place, and `git add` would refuse it.
    const listed = templates.length
      ? (await git('ls-files', '-z', '--', ...templates.map((p) => `:(top,literal)${p}`))).stdout.split('\0')
      : [];
    const there = templates.filter((p) => listed.includes(p) || existsSync(join(root, p)));
    if (there.length) await git('add', '-A', '--', ...there.map((p) => `:(top,literal)${p}`));
    // What another program wrote in the meantime is staged too, and is not committed.
    const staged = (await git('diff', '--cached', '--name-only', '--no-renames', '-z')).stdout
      .split('\0')
      .filter(Boolean);
    if (staged.some((p) => !all.includes(p))) return { commit: null, reason: changed };
    // What is committed is the staged content, so that is what is checked, whatever happened to the file since.
    const blobs: { path: string; blob: string }[] = [];
    for (const path of templates.filter((p) => staged.includes(p))) {
      const blob = (await git('ls-files', '-s', '--', `:(top,literal)${path}`)).stdout.split(/\s/)[1];
      if (!blob) continue;
      if (realValues((await git('cat-file', 'blob', blob)).stdout).length) {
        await git('reset', '--quiet', '--', `:(top,literal)${path}`);
        return { commit: null, reason: changed };
      }
      blobs.push({ path, blob });
    }
    await git('commit', '--quiet', '-m', message);
    return {
      commit: (await git('rev-parse', 'HEAD')).stdout.trim(),
      reason: null,
      ...(blobs.length ? { templates: blobs } : {}),
    };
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
  let item = (await store.load()).items.find((i) => i.id === id);
  if (!item) throw new FokerError('FKR-INP-001', `Elemento inexistente: ${id}`);
  if (!item.task_id)
    throw new FokerError('FKR-TSK-002', `${id} no está en curso: empieza con foker autofoker claim ${id}`);
  const tasks = new TaskStore(root, options.clock ? { clock: options.clock } : {});
  let task = await tasks.get(item.task_id);
  const intact = async () =>
    completedCandidateIntact(root, task, await tasks.ledger(task.task_id), {
      ...(options.configPath ? { configPath: options.configPath } : {}),
    });
  // Accepted, never committed and edited since: the edit may be the correction that the commit asked for. The gates
  // decide about it in a new task; what they accepted before says nothing about these files.
  let checkedAgain = false;
  let foreign = false;
  if (task.state === 'COMPLETED' && item.status === 'done' && !(await intact())) {
    const again = options.noCommit ? null : await revalidateItem(root, id, task, options);
    if (again) {
      item = again.item;
      task = again.task;
      checkedAgain = true;
    } else foreign = (await uncommittedPaths(root)).length > 0;
  }
  const taskId = item.task_id as string;
  const closed = item.status === 'done';
  const everything = (await store.load()).items;
  const last = !everything.some((i) => i.id !== id && !['done', 'cancelled'].includes(i.status));
  const broken = last ? await deliveryProblems(root).catch(() => []) : [];
  if (['RUNNING', 'REJECTED'].includes(task.state) && broken.length) {
    // Said before the submission: it costs no attempt, and the commit does not carry a product that cannot start.
    const { policy } = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
    const held = [...policy.protected_paths, ...policy.approval_required.paths];
    const mine = broken.filter((p) => p.introduced && pathInScope(p.file, item.scope) && !matchGlobs(p.file, held));
    if (mine.length)
      return {
        id,
        task_id: taskId,
        state: task.state,
        commit: null,
        not_committed: 'a documented command of the product no longer works',
        validation: 'not_passed',
        problems: mine.map((p) => ({
          gate: 'delivery',
          status: 'fail',
          file: p.file,
          rule: `delivery/${p.reason}`,
          message: `\`${p.command}\` needs ${p.expected}, which is not there. Correct or remove the command: a change of \`scripts\` needs no approval, one of dependencies does.`,
        })),
        ready: [],
        open: everything.filter((i) => !['done', 'cancelled'].includes(i.status)).map((i) => i.id),
        next: null,
        not_claimed: null,
      };
  }
  // Repeating a finish that was cut goes on from what the ledger already says.
  if (['RUNNING', 'REJECTED', 'VALIDATING'].includes(task.state)) {
    await submitTask(root, taskId, {
      ...(options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {}),
      ...(options.configPath ? { configPath: options.configPath } : {}),
      ...(options.summary ? { summary: options.summary } : {}),
    });
    task = await tasks.get(taskId);
  }
  await reconcile(root, {
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {}),
  });
  // A grant of a person may have approved it while the backlog was brought up to date.
  task = await tasks.get(taskId);
  const done = task.state === 'COMPLETED';
  const saved: Committed = foreign
    ? {
        commit: null,
        reason:
          'the files are not the ones that were accepted for this unit, and they are not known to be its work: claim another unit for them or commit them yourself',
      }
    : done && !options.noCommit
      ? await commitWork(
          root,
          intact,
          () => mayOwnWork(root, id, closed),
          item.scope,
          (options.message || item.title).slice(0, 2000),
          options.configPath,
        )
      : { commit: null, reason: null };
  if (saved.commit)
    await store.event('item.committed', {
      id,
      task_id: taskId,
      commit: saved.commit,
      ...(saved.templates ? { templates: saved.templates } : {}),
    });
  // What this unit leaves for later: only after this may an edit be checked again as its own.
  else if (done && !foreign && (!closed || (await mayOwnWork(root, id, closed))))
    await store.event((await uncommittedPaths(root)).length ? 'item.uncommitted' : 'item.unchanged', {
      id,
      task_id: taskId,
    });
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
  const delivery =
    last && done && !saved.reason && !options.noCommit
      ? await verifyDelivery(root, {
          ...(options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {}),
          ...(options.configPath ? { configPath: options.configPath } : {}),
        }).catch(
          (error: unknown): DeliveryResult => ({
            state: 'NOT_RUN',
            commit: saved.commit,
            steps: [],
            reason: error instanceof Error ? error.message : String(error),
          }),
        )
      : null;
  return {
    id,
    task_id: taskId,
    state: task.state,
    commit: saved.commit,
    not_committed: saved.reason,
    validation: !done || foreign ? 'not_passed' : checkedAgain ? 'passed_again' : 'passed',
    ...(saved.templates ? { templates: saved.templates.map((t) => t.path) } : {}),
    problems: done ? [] : problemsOf(task),
    ...(delivery ? { delivery: { ...delivery, ...(broken.length ? { broken } : {}) } } : {}),
    ready: next ? ready.slice(1) : ready,
    open: state.items.filter((i) => !['done', 'cancelled'].includes(i.status)).map((i) => i.id),
    next,
    not_claimed: refused,
  };
}
