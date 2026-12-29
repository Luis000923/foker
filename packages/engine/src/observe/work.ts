/**
 * Experimental observer (ADR-081): the few moments that need the engine. It opens a task before the first tool that can
 * write, and submits it when the turn ends. It uses the same task, gates, trust and evidence as a person or a model would:
 * it approves nothing, it permits nothing, and what it cannot prove it says that it cannot.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FokerError } from '@foker/core';
import type { TaskEvidence, TaskRecord } from '@foker/schemas';
import { loadConfig } from '../config.js';
import { completedCandidateIntact } from '../integrity/approval.js';
import { splitScope } from '../scope.js';
import { diffSinceBaseline } from '../tasks/baseline.js';
import { TaskStore } from '../tasks/index.js';
import { type ProcessIdentity, processEnded, processIdentity, processStartTime, withLock } from '../tasks/storage.js';
import { submitTask, type TransactionOptions } from '../tasks/transaction.js';
import { fold, type Incident, type Observed, type Origin, originOf } from './fold.js';
import { adoptedPath, append, hasOpen, lookAt, observeDir, openPath, readJournal, sessionDir } from './journal.js';

/** The first words of the token of a task that the observer opened. Nobody has to submit it. */
export const OBSERVER_TOKEN = 'observer:';
export const isObserved = (task: Pick<TaskRecord, 'client_token'>) =>
  task.client_token?.startsWith(OBSERVER_TOKEN) === true;

export interface Closing {
  at: string;
  session: string;
  task: string | null;
  state: string;
  /** Only when the gates and the checks of the project passed on this content. */
  verified: boolean;
  evidence: string | null;
  files: Record<string, { origin: Origin; seen: Origin[]; in_evidence: boolean }>;
  incidents: Incident[];
  /** Other observed tasks that wait for a person. What they hold is not part of this answer. */
  waiting: string[];
}
/** What has to be said, and to whom. Nothing in the normal case. */
export interface Answer {
  model?: string;
  person?: string;
}
type Options = Pick<TransactionOptions, 'trustBaseDir' | 'mode'>;

const lock = <T>(root: string, key: string, body: () => Promise<T>) =>
  withLock(join(sessionDir(root, key), 'lock'), body, { waitMs: 60_000 });

/** The session that went on with the work of this one. It counts only when that session wrote it down. */
function adopter(root: string, key: string): string | null {
  try {
    const { by, id } = JSON.parse(readFileSync(adoptedPath(root, key), 'utf8')) as { by: string; id: string };
    return readJournal(root, by).some((l) => l?.do === 'adopt' && l.id === id) ? by : null;
  } catch {
    return null;
  }
}
/** The work of a session that another one went on with is not of this one any more. Under the lock of the session. */
function current(root: string, key: string): Observed {
  const to = adopter(root, key);
  if (to) {
    append(root, key, { do: 'handed', to });
    release(root, key);
    rmSync(adoptedPath(root, key), { force: true });
  }
  return fold(readJournal(root, key));
}
/** The process that runs the session. The observer is its child. It is written before anything else is done for it. */
const ownerPath = (root: string, key: string) => join(sessionDir(root, key), 'owner.json');
function claim(root: string, key: string): void {
  const pid = process.ppid;
  const identity: ProcessIdentity = {
    pid,
    boot_id: processIdentity().boot_id ?? null,
    start_time: processStartTime(pid),
  };
  writeFileSync(ownerPath(root, key), JSON.stringify(identity));
}
function release(root: string, key: string): void {
  rmSync(openPath(root, key), { force: true });
  rmSync(ownerPath(root, key), { force: true });
}
/** The task of this work. A process that was killed after `begin` left the task, and not the line. */
async function findTask(root: string, key: string, now: Observed, store: TaskStore): Promise<string | null> {
  if (now.task) return now.task;
  const token = tokenOf(key, now);
  const found = (await store.list()).find((t) => t.client_token === token)?.task_id ?? null;
  if (found) append(root, key, { do: 'begin', task: found });
  return found;
}
/** The task of the session, and the commit that it began from. */
async function mark(root: string, key: string, task: string | null, store: TaskStore): Promise<void> {
  const head = task ? (await store.get(task)).baseline.git_head : null;
  writeFileSync(openPath(root, key), JSON.stringify({ task, head }));
}
const tokenOf = (key: string, now: Observed) => `${OBSERVER_TOKEN}${key}:${now.ended}`;
const enabled = async (root: string) => {
  const { config } = await loadConfig(root);
  return config.experimental?.observer === true ? config : null;
};

/** Opens a task, if this session has none. What is on the disk now is what was there before the work. */
export async function openWork(root: string, key: string): Promise<void> {
  const config = await enabled(root);
  if (!config) return;
  await lock(root, key, async () => {
    const now = current(root, key);
    if (hasOpen(root, key)) return;
    const store = new TaskStore(
      root,
      config.policy.tasks?.max_active ? { maxActive: config.policy.tasks.max_active } : {},
    );
    claim(root, key);
    let task: string | null = null;
    try {
      task = await findTask(root, key, now, store);
      if (!task) {
        const paths = splitScope(['**'], config.policy.protected_paths ?? []).writable as [string, ...string[]];
        const description = 'Work of an observed session';
        task = (await store.begin({ description, scope: { paths }, client_token: tokenOf(key, now) })).task_id;
        append(root, key, { do: 'begin', task });
      }
    } catch (error) {
      append(root, key, { do: 'unregistered', error: (error as Error).message.slice(0, 300) });
    }
    // Also without a task: one failure is enough for a turn, and the end of the turn says it.
    await mark(root, key, task, store);
  });
}

const describe = (files: Observed['files']) =>
  [...files]
    .slice(0, 12)
    .map(([path, origins]) => `${JSON.stringify(path)} (${originOf(origins)})`)
    .join(', ') + (files.size > 12 ? ` and ${files.size - 12} more` : '');

/** A session starts or comes back: the work of one that was cut is told once, and goes on here. */
export async function recoverWork(root: string, key: string): Promise<Answer> {
  if (!(await enabled(root))) return {};
  const told = (files: Observed['files']): Answer =>
    files.size
      ? {
          model: `An earlier session was cut and its work was not checked: ${describe(files)}. Look at the difference before going on.`,
        }
      : {};
  const own = await lock(root, key, async () => {
    const now = current(root, key);
    if (now.task || now.files.size) claim(root, key);
    return now;
  });
  if (own.task || own.files.size) return told(own.files);
  for (const other of others(root, key)) {
    if (!existsSync(ownerPath(root, other))) continue;
    // One session only, also when two start at once: the lock is of the session that was cut.
    const left = await lock(root, other, async () => {
      let owner: ProcessIdentity;
      try {
        owner = JSON.parse(readFileSync(ownerPath(root, other), 'utf8')) as ProcessIdentity;
      } catch {
        return null;
      }
      // A live session, or one that may be: its work is not touched.
      if (!(await processEnded(owner))) return null;
      const now = current(root, other);
      const task = await findTask(root, other, now, new TaskStore(root));
      if (!task && !now.files.size) {
        release(root, other);
        return null;
      }
      claim(root, key);
      const files = Object.fromEntries([...now.files].map(([path, origins]) => [path, [...origins]]));
      // First who, then the work: killed between the two, the work is still of the other session.
      const id = randomUUID();
      writeFileSync(adoptedPath(root, other), JSON.stringify({ by: key, id }));
      append(root, key, { do: 'adopt', id, from: other, task, files, incidents: [...now.incidents] });
      if (task) await mark(root, key, task, new TaskStore(root));
      current(root, other);
      return now;
    });
    // A session has one task. The next one that was cut is for the next session that starts.
    if (left) return told(left.files);
  }
  return {};
}

const others = (root: string, key: string) =>
  readdirSync(observeDir(root))
    .filter((name) => name !== key && /^[0-9a-f]{32}$/.test(name))
    .sort();

/** Whether a tool of another session left the file as it is now. */
function ofOthers(root: string, key: string, files: Observed['files']): Set<string> {
  const out = new Set<string>();
  const asked = [...files].filter(([, origins]) => !origins.has('agent')).map(([path]) => path);
  if (!asked.length) return out;
  const looks = new Map(asked.map((path) => [path, lookAt(root, path)]));
  for (const other of others(root, key))
    for (const line of readJournal(root, other))
      if (line && line.do === undefined && line.moment === 'after' && line.tool === 'edit' && line.path && !line.failed)
        if (looks.has(line.path) && looks.get(line.path) === line.files?.[line.path]) out.add(line.path);
  return out;
}

const GOOD = new Set(['COMPLETED', 'VALIDATED', 'APPROVED']);
const LEDGER = 'ledger.jsonl';
export const ledgerPath = (root: string) => join(observeDir(root), LEDGER);

function evidenceOf(root: string, path: string | null): TaskEvidence | null {
  try {
    return JSON.parse(readFileSync(join(root, path ?? ''), 'utf8')) as TaskEvidence;
  } catch {
    return null;
  }
}
const WAITING = new Set(['AWAITING_APPROVAL', 'BLOCKED']);
async function close(
  root: string,
  key: string,
  now: Observed,
  task: string | null,
  state: string,
  evidence: string | null,
) {
  // Without evidence nothing is verified.
  const read = evidenceOf(root, evidence);
  const changes = read?.changes.map((c) => c.path) ?? [];
  const result = read?.result ?? null;
  for (const path of ofOthers(root, key, now.files)) now.files.set(path, new Set(['other_session']));
  const waiting = (await new TaskStore(root).list())
    .filter((t) => isObserved(t) && WAITING.has(t.state) && t.task_id !== task)
    .map((t) => t.task_id);
  const files = Object.fromEntries(
    [...new Set([...now.files.keys(), ...changes])].sort().map((path) => {
      const seen = [...(now.files.get(path) ?? [])];
      return [
        path,
        { origin: seen.length ? originOf(new Set(seen)) : 'uncertain', seen, in_evidence: changes.includes(path) },
      ];
    }),
  );
  const closing: Closing = {
    at: new Date().toISOString(),
    session: key,
    task,
    state,
    verified: GOOD.has(state) && result !== null && GOOD.has(result) && !now.incidents.has('changed_after_evidence'),
    evidence,
    files,
    incidents: [...now.incidents],
    waiting,
  };
  mkdirSync(observeDir(root), { recursive: true });
  appendFileSync(ledgerPath(root), `\n${JSON.stringify(closing)}\n`);
  return closing;
}

/** A pause is not forgotten because later work went well. */
const reminder = (closing: Closing | null) =>
  closing?.waiting.length ? ` Still waiting for a person: ${closing.waiting.join(', ')}.` : '';
const withReminder = (closing: Closing | null): Answer =>
  closing?.waiting.length ? { person: `Foker:${reminder(closing)}` } : {};

function endWork(root: string, key: string, task: string | null, state: string): void {
  append(root, key, { do: 'end', task, state });
  release(root, key);
}

const failures = (gates: TaskEvidence['gates']) =>
  gates
    .filter((g) => !['pass', 'skipped'].includes(g.status))
    .flatMap((g) => [
      ...g.findings
        .filter((f) => f.severity !== 'warning')
        .slice(0, 6)
        .map((f) => `- ${[f.file, f.message].filter(Boolean).join(': ')}`),
      ...(g.checks ?? [])
        .filter((c) => c.status !== 'pass')
        .map(
          (c) =>
            `- ${c.check}: ${c.status}\n${String(c.output_tail ?? '')
              .trim()
              .slice(-900)}`,
        ),
    ])
    .join('\n')
    .slice(0, 2400);

/** One validation at a time in a project. Two sessions that end together wait for each other, less than the host waits. */
async function submitInTurn(root: string, id: string, options: Options) {
  for (const limit = Date.now() + 240_000; ; ) {
    try {
      return await submitTask(root, id, options);
    } catch (error) {
      if (!(error instanceof FokerError && error.code === 'FKR-VAL-003') || Date.now() > limit) throw error;
      await new Promise((done) => setTimeout(done, 200));
    }
  }
}

/** The turn ended. The engine compares, runs the checks and seals the evidence, as with any other task. */
export async function closeWork(root: string, key: string, options: Options = {}): Promise<Answer> {
  if (!(await enabled(root))) return {};
  return lock(root, key, async () => {
    const now = current(root, key);
    const store = new TaskStore(root);
    const id = await findTask(root, key, now, store);
    if (!id) {
      const open = hasOpen(root, key);
      // What another observed session did is said by that session.
      for (const path of ofOthers(root, key, now.files)) now.files.delete(path);
      if (!open && !now.files.size) return {};
      // Something changed and no task was open: it is said as it is, and nothing is made up afterwards.
      if (now.files.size) await close(root, key, now, null, 'NOT_REGISTERED', null);
      endWork(root, key, null, 'NOT_REGISTERED');
      return now.files.size && now.unregistered
        ? { person: `Foker did not register this work: ${now.unregistered}` }
        : {};
    }
    let task = await store.get(id);
    const last = () => {
      const dir = `.foker/runs/${id}/${task.attempt}`;
      if (!existsSync(join(root, dir))) return null;
      const names = readdirSync(join(root, dir)).filter((n) => /^evidence.*\.json$/.test(n));
      return names.length ? `${dir}/${names.sort().at(-1)}` : null;
    };
    // Submitted, cancelled or approved elsewhere, or by a process that was killed before it wrote the end.
    if (!['RUNNING', 'VALIDATING'].includes(task.state)) {
      // Its evidence can be older than the last change. Any doubt is said as a change.
      if (GOOD.has(task.state)) {
        // The candidate leaves out the files with secrets and what is only in the index. The difference has them.
        const proven = new Set(evidenceOf(root, last())?.changes.map((c) => c.path));
        const more = (await diffSinceBaseline(root, task)).some((c) => !proven.has(c.path));
        if (more || !(await completedCandidateIntact(root, task, await store.ledger(id))))
          now.incidents.add('changed_after_evidence');
      }
      const closing =
        task.state !== 'CANCELLED' || now.files.size ? await close(root, key, now, id, task.state, last()) : null;
      endWork(root, key, id, task.state);
      return now.incidents.has('changed_after_evidence')
        ? { person: `Foker: something changed after task ${id} ended, and it was not checked.${reminder(closing)}` }
        : withReminder(closing);
    }
    // The same content gets the same answer. The model heard it; the task is still open, so the person hears that.
    const open = () => ({
      person: `Foker: task ${id} is still open, because the checks of the project did not pass. \`npx foker task submit ${id}\` checks again.`,
    });
    if (task.state === 'RUNNING' && now.stands) return open();
    if (task.state === 'RUNNING' && !(await diffSinceBaseline(root, task)).length) {
      // What was seen and is not in the difference was undone, or Git ignores it.
      const closing = now.files.size ? await close(root, key, now, id, 'CANCELLED', null) : null;
      await store.cancel(id, 'observer: nothing changed');
      endWork(root, key, id, 'CANCELLED');
      return withReminder(closing);
    }
    let out: Awaited<ReturnType<typeof submitTask>>;
    try {
      out = await submitInTurn(root, id, options);
      // Something wrote while the gates ran: what they saw is not what there is. Once more, and no attempt was spent.
      if (out.state === 'RUNNING' && !failures(out.gates)) out = await submitInTurn(root, id, options);
    } catch (error) {
      const message = error instanceof FokerError ? `${error.code}: ${error.message}` : (error as Error).message;
      append(root, key, { do: 'judged', task: id, state: 'ERROR', stands: false, version: now.version });
      return { person: `Foker could not check this work: ${message.slice(0, 500)}` };
    }
    task = await store.get(id);
    append(root, key, {
      do: 'judged',
      task: id,
      state: out.state,
      stands: failures(out.gates) !== '',
      version: now.version,
    });
    if (task.state === 'RUNNING' && !failures(out.gates)) return {};
    if (task.state === 'RUNNING' && now.told) return open();
    if (task.state === 'RUNNING')
      return {
        model: `The checks of the project did not pass. Correct this, or tell the person why not:\n${failures(out.gates)}`,
      };
    const closing = await close(root, key, now, id, out.state, out.evidence);
    endWork(root, key, id, out.state);
    if (closing.verified) return withReminder(closing);
    // A person decides from here. The observer does not submit, approve or cancel this task again.
    return {
      person: `Foker: task ${id} is ${out.state}. ${out.state === 'FAILED' ? 'It has no attempts left.' : 'It waits for a person.'}\n${failures(out.gates)}`,
    };
  });
}
