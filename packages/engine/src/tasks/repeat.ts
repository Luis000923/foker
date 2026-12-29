/**
 * A submission that wrote outside its scope is refused until the files, the scope, the approvals or the configuration
 * change, whatever the other gates say. It is answered from here: no attempt is spent and no check runs again.
 * A failed check alone is not covered: it can depend on something outside the project.
 */
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { GateResult, TaskRecord } from '@foker/schemas';
import { gitRead } from '../git.js';
import { diffSinceBaseline, exactly } from './baseline.js';
import { skillFor } from './gates.js';
import { atomicJson } from './storage.js';

const recordOf = (root: string, id: string) => join(root, '.foker/state', `refused-${id}.json`);

export interface Refusal {
  fingerprint: string;
  findings: { rule: string; file: string | null; message: string }[];
}

/** Take it before the evaluation: what is corrected while the gates run must be able to be sent again. */
export async function refusalFingerprint(
  root: string,
  task: TaskRecord,
  configPath = 'foker.config.yaml',
): Promise<string> {
  const changes = await diffSinceBaseline(root, task, configPath);
  const paths = [...new Set([...changes.map((c) => c.path), ...task.baseline.dirty_files, configPath])].sort();
  // The permissions of the skill narrow what the task can write.
  const skill = await skillFor(root, task, { configPath }).catch(() => null);
  const head = await gitRead(root, ['rev-parse', 'HEAD']);
  const content = await Promise.all(paths.map(async (path) => [path, await exactly(root, path)]));
  return createHash('sha256')
    .update(JSON.stringify([task.scope, task.approvals, task.profile, skill?.permissions ?? null, head, content]))
    .digest('hex');
}

/** Remembers a refusal by the scope; any other answer forgets the earlier one. */
export async function rememberRefusal(
  root: string,
  task: TaskRecord,
  rejected: boolean,
  gates: GateResult[],
  fingerprint: string | null,
): Promise<void> {
  const scope = gates.find((g) => g.gate === 'scope' && g.status === 'fail');
  if (!rejected || !scope || !fingerprint) return rm(recordOf(root, task.task_id), { force: true });
  await atomicJson(recordOf(root, task.task_id), {
    fingerprint,
    findings: scope.findings
      .filter((f) => f.severity !== 'warning')
      .map((f) => ({ rule: f.rule ?? '', file: f.file ?? null, message: f.message ?? '' })),
  } satisfies Refusal);
}

/** The refusal that a new submission would get again, or null. An unreadable record never stops a submission. */
export async function standingRefusal(root: string, task: TaskRecord, configPath?: string): Promise<Refusal | null> {
  const refused = await readFile(recordOf(root, task.task_id), 'utf8')
    .then(
      (t) => JSON.parse(t) as Refusal,
      () => null,
    )
    .catch(() => null);
  if (!refused?.fingerprint || !Array.isArray(refused.findings)) return null;
  const now = await refusalFingerprint(root, task, configPath).catch(() => null);
  return now === refused.fingerprint ? refused : null;
}
