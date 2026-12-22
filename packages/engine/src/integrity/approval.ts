/**
 * FTIE-4 · Approval Integrity Gate (R1) e integridad del candidato antes del commit (R5).
 *
 * Antes de aceptar una aprobación o de crear un commit, en modo legacy o enforced, se comprueba que lo que
 * se aprueba o se integra es exactamente lo que se validó:
 * - evidencia v1 y sellada v2 íntegras, de esta tarea, de este intento y con el resultado esperado;
 * - manifiesto almacenado con el mismo digest y el mismo árbol que la evidencia;
 * - recaptura del working tree: mismo árbol candidato y mismo HEAD;
 * - configuración y política efectivas iguales a las selladas.
 * Una firma válida sobre contenido antiguo no autoriza contenido nuevo: el desafío firmado ya liga árbol y
 * evidencia, y este gate liga además el contenido presente en el momento de la transición.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hashCanonicalJson } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import type { SealedEvidence, TaskEvent, TaskEvidence, TaskRecord } from '@foker/schemas';
import { currentConfig, taskSubject } from '../authz/authority.js';
import { AuthorizationError, type Profile } from '../authz/model.js';
import { loadConfig } from '../config.js';
import { loadSealed } from './evidence.js';
import { compareManifests, loadManifest } from './manifest.js';
import { captureCandidate } from './snapshot.js';

export interface CandidateIntegrity {
  evidence_ref: string;
  evidence_digest: string;
  tree: string;
  manifest_digest: string;
  head: string | null;
  sealed: SealedEvidence;
}

/** Motivos que invalidan la validación o la aprobación vigente (la tarea vuelve a RUNNING). */
export const INVALIDATING = new Set([
  'content_changed',
  'head_changed',
  'config_changed',
  'manifest_invalid',
  'evidence_invalid',
  'evidence_unsealed',
  'attempt_mismatch',
]);

/** Resultado sellado que corresponde a cada estado que espera una transición protegida. */
const EXPECTED: Partial<Record<TaskRecord['state'], SealedEvidence['result']>> = {
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  APPROVED: 'AWAITING_APPROVAL',
  VALIDATED: 'COMPLETED',
};

export async function sealedFromLedger(root: string, events: TaskEvent[]) {
  const event = [...events].reverse().find((e) => e.evidence_ref);
  if (!event?.evidence_ref) throw new AuthorizationError('evidence_unsealed', 'No hay evidencia: ejecuta task submit');
  const v1 = JSON.parse(await readFile(join(root, event.evidence_ref), 'utf8').catch(() => 'null')) as
    | (TaskEvidence & { sealed?: { ref: string; evidence_digest: string } })
    | null;
  if (!v1) throw new AuthorizationError('evidence_invalid', `Evidencia ilegible: ${event.evidence_ref}`);
  // The record the person reads must be the one the ledger sealed at submit: an edited evidence.json (gates,
  // results) no longer matches its ledger hash, so the approval is invalidated and validation must run again.
  if (event.evidence_hash && hashCanonicalJson(JSON.stringify(v1)) !== event.evidence_hash)
    throw new AuthorizationError('evidence_invalid', `Evidencia modificada tras el submit: ${event.evidence_ref}`);
  if (!v1.sealed)
    throw new AuthorizationError('evidence_unsealed', 'La evidencia no está sellada: vuelve a ejecutar task submit');
  const stored = await loadSealed(join(root, dirname(v1.sealed.ref))).catch((error: Error) => {
    throw new AuthorizationError('evidence_invalid', error.message);
  });
  if (stored.problems.length || stored.evidence.evidence_digest !== v1.sealed.evidence_digest)
    throw new AuthorizationError('evidence_invalid', `Evidencia sellada inválida: ${stored.problems.join('; ')}`);
  return { ref: event.evidence_ref, sealed: stored.evidence };
}

export async function checkCandidateIntegrity(
  root: string,
  task: TaskRecord,
  events: TaskEvent[],
  options: { profile?: Profile; configPath?: string } = {},
): Promise<CandidateIntegrity> {
  const expected = EXPECTED[task.state];
  if (!expected)
    throw new AuthorizationError('state_mismatch', `La tarea está en ${task.state}: no hay candidato validado`);
  // La aprobación pasa además por las precondiciones del perfil (aislamiento, evidencia sellada en enforced).
  if (task.state === 'AWAITING_APPROVAL')
    await taskSubject(root, task, events, 'task.approve', options.profile ?? 'legacy', options.configPath);
  const { ref, sealed: s } = await sealedFromLedger(root, events);
  if (s.task_id !== task.task_id || s.attempt !== task.attempt)
    throw new AuthorizationError(
      'attempt_mismatch',
      `La evidencia es del intento ${s.attempt}, no del ${task.attempt}`,
    );
  if (s.result !== expected || s.integrity.status !== 'sealed' || !s.candidate)
    throw new AuthorizationError('evidence_invalid', `Evidencia ${s.result}/${s.integrity.status}: no corresponde`);
  if (s.policy && s.config) {
    const now = await currentConfig(root, options.configPath).catch(() => null);
    const changed = !now
      ? ['config']
      : [
          ...(now.policy_digest === s.policy.digest ? [] : ['policy_digest']),
          ...(now.config_digest === s.config.digest ? [] : ['config_digest']),
          ...(now.commands_hash === s.config.commands_hash ? [] : ['commands_hash']),
        ];
    if (changed.length)
      throw new AuthorizationError(
        'config_changed',
        `Configuración o política cambiada desde la evidencia: ${changed.join(', ')}`,
        changed,
      );
  }
  const manifest = await loadManifest(root, s.candidate.manifest_digest).catch(() => null);
  if (!manifest || manifest.header.candidate_tree !== s.candidate.tree)
    throw new AuthorizationError('manifest_invalid', 'Manifiesto ausente o distinto del árbol de la evidencia');
  let secretGlobs = DEFAULT_POLICY.secret_globs;
  try {
    secretGlobs = (await loadConfig(root, options.configPath ? { configPath: options.configPath } : {})).policy
      .secret_globs;
  } catch {
    // La comparación de configuración ya habría fallado.
  }
  const now = await captureCandidate(root, {
    ...(task.baseline.git_head ? { baseline: task.baseline.git_head } : {}),
    secretGlobs,
  });
  if (now.manifest.header.candidate_tree !== s.candidate.tree) {
    const diff = compareManifests(manifest, now.manifest);
    const paths = [...diff.added, ...diff.removed, ...diff.changed.map((c) => c.path)];
    throw new AuthorizationError(
      'content_changed',
      `El contenido cambió después de la validación: ${paths.slice(0, 20).join(', ') || 'árbol distinto'}`,
      paths,
    );
  }
  if ((now.manifest.header.head.commit ?? null) !== (s.head?.commit ?? null))
    throw new AuthorizationError('head_changed', 'HEAD cambió después de la validación');
  return {
    evidence_ref: ref,
    evidence_digest: s.evidence_digest,
    tree: s.candidate.tree,
    manifest_digest: s.candidate.manifest_digest,
    head: s.head?.commit ?? null,
    sealed: s,
  };
}

/**
 * Whether a COMPLETED task's working tree is still exactly the candidate its sealed evidence validated (same tree,
 * HEAD, policy and configuration). Secret files are outside every candidate: whoever commits them reviews them.
 * Any doubt reads as false.
 */
export async function completedCandidateIntact(
  root: string,
  task: TaskRecord,
  events: TaskEvent[],
  options: { configPath?: string } = {},
): Promise<boolean> {
  if (task.state !== 'COMPLETED') return false;
  try {
    const { sealed } = await sealedFromLedger(root, events);
    // Completed directly (COMPLETED evidence) or after an approval (AWAITING_APPROVAL evidence).
    const as = sealed.result === 'COMPLETED' ? 'VALIDATED' : sealed.result === 'AWAITING_APPROVAL' ? 'APPROVED' : null;
    if (!as) return false;
    await checkCandidateIntegrity(root, { ...task, state: as }, events, options);
    return true;
  } catch {
    return false;
  }
}
