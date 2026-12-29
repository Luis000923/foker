/**
 * A submission that wrote outside its scope is refused until a file, the index, the scope, the approvals, the skill, the
 * configuration or Foker change, whatever the other gates say. It is answered from here: no attempt is spent and no
 * check runs again. A failed check alone is not covered: it can depend on something outside the project.
 *
 * A task with a mandatory commit and a unit of Autofoker are not covered either. Their attempts run out on purpose:
 * that is what stops the unit and calls a person.
 */
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PACKAGE_VERSION } from '@foker/core';
import type { GateResult, TaskRecord } from '@foker/schemas';
import { gitRead } from '../git.js';
import { diffSinceBaseline, exactly, untouchedSinceBegin } from './baseline.js';
import { skillFor } from './gates.js';
import { atomicJson } from './storage.js';

const recordOf = (root: string, id: string) => join(root, '.foker/state', `refused-${id}.json`);
const covered = (task: TaskRecord) => !task.commit_required && !task.item_id;

/** The state of the project that decides a refusal by the scope. */
export interface Submitted {
  fingerprint: string;
  /** Paths that changed since `begin`, or that cannot be proven to be the same. */
  changed: Set<string>;
}

/** Take it before the evaluation: what is corrected while the gates run must be able to be sent again. */
export async function submittedState(
  root: string,
  task: TaskRecord,
  configPath = 'foker.config.yaml',
): Promise<Submitted | null> {
  if (!covered(task)) return null;
  const untouched = await untouchedSinceBegin(root, task);
  const changed = new Set((await diffSinceBaseline(root, task, configPath)).map((c) => c.path));
  for (const path of task.baseline.dirty_files) if (!untouched.has(path)) changed.add(path);
  const paths = [...new Set([...changed, ...task.baseline.dirty_files, configPath])].sort();
  // The permissions of the skill narrow what the task can write.
  const skill = await skillFor(root, task, { configPath }).catch(() => null);
  const head = await gitRead(root, ['rev-parse', 'HEAD']);
  const content = Object.entries(await exactly(root, paths)).sort(([a], [b]) => (a < b ? -1 : 1));
  const decides = [
    PACKAGE_VERSION,
    task.scope,
    task.approvals,
    task.profile,
    skill?.permissions ?? null,
    head,
    content,
  ];
  return { fingerprint: createHash('sha256').update(JSON.stringify(decides)).digest('hex'), changed };
}

/** Remembers a refusal by the scope; any other answer forgets the earlier one. */
export async function rememberRefusal(
  root: string,
  task: TaskRecord,
  rejected: boolean,
  gates: GateResult[],
  submitted: Submitted | null,
): Promise<void> {
  const scope = gates.find((g) => g.gate === 'scope' && g.status === 'fail');
  const refused = scope?.findings.filter((f) => f.severity !== 'warning') ?? [];
  // Somebody can write a file for the time of the gates only: that refusal is not about the state that was submitted.
  const same = refused.length > 0 && refused.every((f) => f.file && submitted?.changed.has(f.file));
  if (!rejected || !submitted || !same) return rm(recordOf(root, task.task_id), { force: true });
  await atomicJson(recordOf(root, task.task_id), { fingerprint: submitted.fingerprint });
}

/**
 * Whether a new submission would get the same refusal. Without a readable record it never stops one. The record holds no
 * text, so nothing written in it reaches a model; a false one is undone by any change, and `task cancel` always works.
 */
export async function standsRefused(root: string, task: TaskRecord, configPath?: string): Promise<boolean> {
  if (!covered(task)) return false;
  try {
    const { fingerprint } = JSON.parse(await readFile(recordOf(root, task.task_id), 'utf8')) as Partial<Submitted>;
    return Boolean(fingerprint) && fingerprint === (await submittedState(root, task, configPath))?.fingerprint;
  } catch {
    return false;
  }
}
