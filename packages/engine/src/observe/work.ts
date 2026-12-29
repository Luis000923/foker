/**
 * Experimental observer (ADR-081): the few moments that need the engine. It opens a task before the first tool that can
 * write, and submits it when the turn ends. It uses the same task, gates, trust and evidence as a person or a model would:
 * it approves nothing, it permits nothing, and what it cannot prove it says that it cannot.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FokerError } from '@foker/core';
import type { TaskEvidence, TaskRecord } from '@foker/schemas';
import { loadConfig } from '../config.js';
import { splitScope } from '../scope.js';
import { diffSinceBaseline } from '../tasks/baseline.js';
import { TaskStore } from '../tasks/index.js';
import { type ProcessIdentity, processEnded, processIdentity, processStartTime, withLock } from '../tasks/storage.js';
import { submitTask, type TransactionOptions } from '../tasks/transaction.js';
import { fold, type Incident, type Observed, type Origin, originOf } from './fold.js';
import { adoptedPath, append, hasOpen, type Line, observeDir, openPath, readJournal, sessionDir } from './journal.js';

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
}
/** What has to be said, and to whom. Nothing in the normal case. */
export interface Answer {
  model?: string;
  person?: string;
}
type Options = Pick<TransactionOptions, 'trustBaseDir' | 'mode'>;

const lock = <T>(root: string, key: string, body: () => Promise<T>) =>
  withLock(join(sessionDir(root, key), 'lock'), body, { waitMs: 60_000 });

/** The journal of a session, after the one of the session whose work it went on with. */
export function history(root: string, key: string, seen: readonly string[] = []): (Line | null)[] {
  const own = readJournal(root, key);
  const from = own.flatMap((l) => (l?.do === 'adopt' ? [l.from] : [])).find((f) => !seen.includes(f) && f !== key);
  if (!from) return own;
  const earlier = history(root, from, [...seen, key]);
  const handed = earlier.findIndex((l) => l?.do === 'handed');
  return [...(handed < 0 ? earlier : earlier.slice(0, handed)), ...own];
}
const adopter = (root: string, key: string): string | null => {
  try {
    return readFileSync(adoptedPath(root, key), 'utf8');
  } catch {
    return null;
  }
};
/** The work of a session that another one went on with is not of this one any more. */
function current(root: string, key: string): Observed {
  const to = adopter(root, key);
  if (to && !readJournal(root, key).some((l) => l?.do === 'handed')) {
    append(root, key, { do: 'handed', to });
    release(root, key);
  }
  return fold(history(root, key));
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
    if (hasOpen(root, key) && !adopter(root, key)) return;
    const now = current(root, key);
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
    writeFileSync(openPath(root, key), JSON.stringify({ task }));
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
  const own = current(root, key);
  if (own.task || own.files.size) return told(own.files);
  for (const other of readdirSync(observeDir(root)).sort()) {
    if (other === key || !/^[0-9a-f]{32}$/.test(other) || !existsSync(ownerPath(root, other))) continue;
    const by = adopter(root, other);
    if (by && by !== key) continue;
    let process: ProcessIdentity;
    try {
      process = JSON.parse(readFileSync(ownerPath(root, other), 'utf8')) as ProcessIdentity;
    } catch {
      continue;
    }
    // A live session, or one that may be: its work is not touched.
    if (!(await processEnded(process))) continue;
    const left = current(root, other);
    await findTask(root, other, left, new TaskStore(root));
    if (!left.task && !left.files.size) continue;
    // One session only, also when two start at once.
    if (!by)
      try {
        writeFileSync(adoptedPath(root, other), key, { flag: 'wx' });
      } catch {
        continue;
      }
    return lock(root, key, async () => {
      if (!readJournal(root, key).some((l) => l?.do === 'adopt')) append(root, key, { do: 'adopt', from: other });
      release(root, other);
      claim(root, key);
      const now = current(root, key);
      if (now.task) writeFileSync(openPath(root, key), JSON.stringify({ task: now.task }));
      return told(now.files);
    });
  }
  return {};
}

/** Files that another session wrote with a tool that names them, since this moment. */
function ofOthers(root: string, key: string, since: string): Set<string> {
  const out = new Set<string>();
  for (const other of readdirSync(observeDir(root))) {
    if (other === key || !/^[0-9a-f]{32}$/.test(other)) continue;
    for (const line of readJournal(root, other))
      if (line && line.do === undefined && line.at >= since && line.moment === 'after' && line.path && !line.failed)
        out.add(line.path);
  }
  return out;
}

const GOOD = new Set(['COMPLETED', 'VALIDATED', 'APPROVED']);
const LEDGER = 'ledger.jsonl';
export const ledgerPath = (root: string) => join(observeDir(root), LEDGER);

function close(root: string, key: string, now: Observed, task: string | null, state: string, evidence: string | null) {
  let changes: string[] = [];
  let result: string | null = null;
  try {
    const read = JSON.parse(readFileSync(join(root, evidence ?? ''), 'utf8')) as TaskEvidence;
    changes = read.changes.map((c) => c.path);
    result = read.result;
  } catch {
    // Without evidence nothing is verified.
  }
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
    verified: GOOD.has(state) && result !== null && GOOD.has(result),
    evidence,
    files,
    incidents: [...now.incidents],
  };
  mkdirSync(observeDir(root), { recursive: true });
  appendFileSync(ledgerPath(root), `\n${JSON.stringify(closing)}\n`);
  return closing;
}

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
      if (!open && !now.files.size) return {};
      // Something changed and no task was open: it is said as it is, and nothing is made up afterwards.
      if (now.files.size) close(root, key, now, null, 'NOT_REGISTERED', null);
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
      if (task.state !== 'CANCELLED' || now.files.size) close(root, key, now, id, task.state, last());
      endWork(root, key, id, task.state);
      return {};
    }
    // The same content gets the same answer, and it was already said. The task stays open.
    if (task.state === 'RUNNING' && now.stands) return {};
    if (task.state === 'RUNNING' && !(await diffSinceBaseline(root, task)).length) {
      await store.cancel(id, 'observer: nothing changed');
      endWork(root, key, id, 'CANCELLED');
      return {};
    }
    let out: Awaited<ReturnType<typeof submitTask>>;
    try {
      out = await submitInTurn(root, id, options);
      // Something wrote while the gates ran: what they saw is not what there is. Once more, and no attempt was spent.
      if (out.state === 'RUNNING' && !failures(out.gates)) out = await submitInTurn(root, id, options);
    } catch (error) {
      const message = error instanceof FokerError ? `${error.code}: ${error.message}` : (error as Error).message;
      append(root, key, { do: 'judged', task: id, state: 'ERROR', stands: false });
      return { person: `Foker could not check this work: ${message.slice(0, 500)}` };
    }
    task = await store.get(id);
    append(root, key, { do: 'judged', task: id, state: out.state, stands: failures(out.gates) !== '' });
    if (task.state === 'RUNNING' && !failures(out.gates)) return {};
    if (task.state === 'RUNNING')
      return {
        model: `The checks of the project did not pass. Correct this, or tell the person why not:\n${failures(out.gates)}`,
      };
    const others = ofOthers(root, key, task.created_at);
    for (const path of others)
      if (now.files.has(path) && !now.files.get(path)?.has('agent')) now.files.set(path, new Set(['other_session']));
    const closing = close(root, key, now, id, out.state, out.evidence);
    endWork(root, key, id, out.state);
    if (closing.verified) return {};
    // A person decides from here. The observer does not submit, approve or cancel this task again.
    return {
      person: `Foker: task ${id} is ${out.state}. ${out.state === 'FAILED' ? 'It has no attempts left.' : 'It waits for a person.'}\n${failures(out.gates)}`,
    };
  });
}
