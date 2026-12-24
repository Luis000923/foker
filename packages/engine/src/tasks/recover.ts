/**
 * FTIE-5 · Recuperación transaccional del repositorio (`foker recover`).
 *
 * Determinista e idempotente. Solo aplica efectos demostrables a partir de estado verificable:
 * - journal de cada tarea: roll-forward o rollback (journal.ts);
 * - commit publicado (attestation válida en la rama) con la tarea aún en VALIDATED/APPROVED: COMPLETED con
 *   `committed_recovered`;
 * - marcadores de autorización `consuming`: `applied` si el ledger de la tarea registra el desafío, `aborted`
 *   si no (bajo el lock de la tarea, así que no hay consumo en curso). El desafío sigue gastado en ambos casos.
 * Todo lo demás se informa en `human_required`: nunca se completa una tarea, se crea o borra un commit, se
 * reescribe una referencia o se concede un permiso para resolver una inconsistencia.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { FokerError } from '@foker/core';
import type { AuthzChallenge, TaskSubject } from '../authz/challenge.js';
import { listConsuming, settleMarker } from '../authz/replay.js';
import { NOTES_REF } from '../integrity/commit.js';
import { gitOptional } from '../integrity/git-io.js';
import { type TaskStore, taskIds } from './index.js';
import { lockVerdict, readLockOwner } from './storage.js';

export interface RecoveryReport {
  schema: 'foker.recovery/1';
  dry_run: boolean;
  tasks: { task_id: string; journal: string; commit: string; state: string }[];
  authorizations: { challenge_digest: string; operation: string; task_id: string | null; result: string }[];
  locks: { path: string; verdict: string; pid: number | null }[];
  orphan_attestations: { commit: string; task_id: string | null }[];
  human_required: string[];
}

export async function recoverRepository(
  root: string,
  store: TaskStore,
  options: { dryRun?: boolean } = {},
): Promise<RecoveryReport> {
  const dryRun = options.dryRun === true;
  const report: RecoveryReport = {
    schema: 'foker.recovery/1',
    dry_run: dryRun,
    tasks: [],
    authorizations: [],
    locks: [],
    orphan_attestations: [],
    human_required: [],
  };
  const tasksDir = join(root, '.foker/tasks');
  const names = await readdir(tasksDir).catch(() => [] as string[]);

  // Locks: solo diagnóstico. La recuperación de huérfanos ocurre al adquirirlos.
  for (const name of [
    ...names.filter((n) => n.endsWith('.lock')).map((n) => join(tasksDir, n)),
    join(root, '.foker/validate.lock'),
  ]) {
    const owner = await readLockOwner(name);
    const present = owner !== null || names.includes(name.split('/').pop() ?? '');
    if (!present) continue;
    const verdict = lockVerdict(owner);
    report.locks.push({ path: name.slice(root.length + 1), verdict, pid: owner?.pid ?? null });
    if (verdict === 'foreign_host' || verdict === 'unknown')
      report.human_required.push(`lock ${name.slice(root.length + 1)}: propietario ${verdict}`);
  }

  // Tareas: journal y commits interrumpidos.
  const ids = taskIds(names);
  for (const id of ids) {
    const entry = { task_id: id, journal: 'none', commit: 'none', state: '' };
    try {
      const pending = names.includes(`${id}.txn.json`);
      if (dryRun) entry.journal = pending ? 'pending' : 'none';
      else entry.journal = (await store.recover(id)).action;
      if (!names.includes(`${id}.json`) && entry.journal !== 'rolled_forward') {
        // Its creation was cut: there is no record to look at (dry run), or it never existed (undone).
        entry.state = 'none';
        report.tasks.push(entry);
        continue;
      }
      if (!dryRun) entry.commit = (await store.recoverCommit(id)).action;
      entry.state = (await store.inspect(id)).state;
    } catch (error) {
      entry.journal = entry.journal === 'none' ? 'error' : entry.journal;
      report.human_required.push(`${id}: ${(error as Error).message}`);
      if (!(error instanceof FokerError)) throw error;
    }
    report.tasks.push(entry);
  }

  // Autorizaciones: marcadores `consuming`.
  const commonDir = await gitOptional(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (commonDir) {
    for (const { marker, challenge } of await listConsuming(commonDir)) {
      const subject = (challenge as AuthzChallenge | null)?.subject;
      const taskId = subject?.kind === 'task' ? (subject as TaskSubject).task_id : null;
      const item = {
        challenge_digest: marker.challenge_digest,
        operation: marker.operation,
        task_id: taskId,
        result: 'indeterminate',
      };
      if (taskId && ids.includes(taskId)) {
        if (dryRun) item.result = 'pending';
        else
          item.result = await store.settleAuthorization(taskId, async (events) => {
            const applied = events.some((e) => e.authorization?.challenge_digest === marker.challenge_digest);
            await settleMarker(
              commonDir,
              marker,
              applied ? 'applied' : 'aborted',
              applied
                ? 'ftie5_recovered: ledger registra la transición'
                : 'ftie5_recovered: sin transición en el ledger',
            );
            return applied ? 'applied' : 'aborted';
          });
      } else
        report.human_required.push(
          `autorización ${marker.challenge_digest} (${marker.operation}): consumo interrumpido sin tarea verificable; sigue gastada`,
        );
      report.authorizations.push(item);
    }

    // Attestations de commits que la rama actual no contiene (commit nunca publicado): solo se informa.
    const head = await gitOptional(root, ['rev-parse', '--verify', '-q', 'HEAD']);
    const notes = (await gitOptional(root, ['notes', `--ref=${NOTES_REF}`, 'list'])) ?? '';
    for (const line of notes.split('\n').filter(Boolean)) {
      const commit = line.split(' ')[1];
      if (!commit || !head) continue;
      const reachable = await gitOptional(root, ['merge-base', '--is-ancestor', commit, head]).then(
        (out) => out !== null,
      );
      if (reachable) continue;
      const text = await gitOptional(root, ['notes', `--ref=${NOTES_REF}`, 'show', commit]);
      let taskId: string | null = null;
      try {
        taskId = (JSON.parse(text ?? '') as { task_id?: string }).task_id ?? null;
      } catch {
        taskId = null;
      }
      report.orphan_attestations.push({ commit, task_id: taskId });
    }
  }
  return report;
}
