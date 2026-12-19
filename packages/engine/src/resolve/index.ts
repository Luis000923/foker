/**
 * Issue #24 · Motor determinista de resolución de bloqueos (ADR-051).
 *
 * - `diagnoseTask` lee la tarea, la política y las preautorizaciones y devuelve un diagnóstico compacto
 *   (sin modificar nada y sin renovar el lease).
 * - `resolveTask` aplica el diagnóstico solo cuando es `auto`: repite la decisión bajo el lock de la tarea,
 *   consume las preautorizaciones bajo su propio lock (orden task → grants) y aprueba con actor
 *   `grant:<id>`. Cualquier otra resolución conserva el bloqueo.
 * - Cada decisión, aplicada o no, queda en `.foker/resolutions/<task_id>.jsonl` con su huella.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { FokerError, hashCanonicalJson } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import type { TaskRecord } from '@foker/schemas';
import { AuthorizationError, resolveAuthz } from '../authz/index.js';
import { loadConfig } from '../config.js';
import { INVALIDATING } from '../integrity/index.js';
import { TaskStore } from '../tasks/index.js';
import { appendDurable, faultPoint } from '../tasks/storage.js';
import { classifyBlockers, type Diagnosis } from './diagnose.js';
import { GrantStore, policyHash } from './grants.js';

export * from './diagnose.js';
export * from './grants.js';

export interface ResolveOptions {
  /** Directorio base del almacén de preautorizaciones (por defecto, el de configuración del usuario). */
  grantsBaseDir?: string;
  /** Directorio base del registro de autorización (tests). */
  authzBaseDir?: string;
  configPath?: string;
  now?: () => number;
  maxAutoApprovals?: number;
}

export interface ResolutionRecord {
  schema: 'foker.resolution/1';
  ts: string;
  task_id: string;
  attempt: number;
  state_before: TaskRecord['state'];
  state_after: TaskRecord['state'];
  /**
   * `intent` se escribe antes de consumir y aprobar (write-ahead); `auto_approved` lo cierra bajo el mismo
   * lock. `aborted` lo escribe la recuperación cuando no hay aprobación en el ledger.
   */
  outcome: 'intent' | 'auto_approved' | 'kept_blocked' | 'invalidated' | 'nothing_to_do' | 'aborted';
  /** Identificador que enlaza intent, cierre y evento del ledger (`intent=<id>` en su reason). */
  intent?: string;
  /** Registro escrito por la recuperación, no por la ejecución original. */
  recovered?: boolean;
  /** Evento del ledger reconstruido (`<ts>|<actor>`): deduplica aprobaciones sin `intent`. */
  source_event?: string;
  resolution: Diagnosis['resolution'];
  reason: string;
  grants: string[];
  fingerprint: string;
  tokens: 0;
  duration_ms: number;
}

const journalPath = (root: string, id: string) => join(root, '.foker/resolutions', `${id}.jsonl`);

async function journal(root: string, id: string): Promise<ResolutionRecord[]> {
  try {
    return (await readFile(journalPath(root, id), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ResolutionRecord);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new FokerError('FKR-VAL-003', `Diario de resoluciones ilegible: ${journalPath(root, id)}`);
  }
}

async function context(root: string, options: ResolveOptions) {
  const loaded = await loadConfig(root, options.configPath ? { configPath: options.configPath } : {});
  const repo = await realpath(root);
  const mode = await resolveAuthz(root, {
    ...(options.authzBaseDir ? { baseDir: options.authzBaseDir } : {}),
    ...(options.configPath ? { configPath: options.configPath } : {}),
  });
  return {
    repo,
    // Unión con la política por defecto (suelo de gates): más rutas → más cobertura exigida, nunca menos.
    approvalPaths: [...new Set([...loaded.policy.approval_required.paths, ...DEFAULT_POLICY.approval_required.paths])],
    policyHash: policyHash(loaded.policy),
    enforced: mode.mode === 'enforced',
    store: new GrantStore(options.grantsBaseDir),
  };
}

function store(root: string, options: ResolveOptions) {
  return new TaskStore(root, {
    ...(options.authzBaseDir ? { authzBaseDir: options.authzBaseDir } : {}),
    ...(options.configPath ? { configPath: options.configPath } : {}),
    ...(options.now ? { clock: options.now } : {}),
  });
}

async function append(root: string, id: string, record: ResolutionRecord) {
  await mkdir(join(root, '.foker/resolutions'), { recursive: true });
  await appendDurable(journalPath(root, id), `${JSON.stringify(record)}\n`);
}

/** Aprobaciones automáticas e invalidaciones previas: ambas cuentan para el límite de ciclos. */
const cycles = (records: ResolutionRecord[]) =>
  records.filter(
    (r) =>
      r.outcome === 'auto_approved' ||
      r.outcome === 'invalidated' ||
      // Un aborto por preautorización cambiada no consumió nada: no penaliza.
      (r.outcome === 'aborted' && r.reason !== 'grant_changed'),
  ).length;

/**
 * Comprueba que los gates del registro coinciden con los de la última evidencia referenciada en el ledger.
 * Ante cualquier duda (sin evidencia, ilegible, distinta) devuelve false: no hay aprobación automática.
 */
async function evidenceMatches(root: string, task: TaskRecord): Promise<boolean> {
  try {
    const events = (await readFile(join(root, '.foker/tasks', `${task.task_id}.events.jsonl`), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { evidence_ref?: string | null });
    const ref = events.reverse().find((e) => e.evidence_ref)?.evidence_ref;
    if (!ref?.startsWith(`.foker/runs/${task.task_id}/`) || ref.includes('..')) return false;
    const evidence = JSON.parse(await readFile(join(root, ref), 'utf8')) as { gates?: unknown };
    if (!Array.isArray(evidence.gates)) return false;
    const digest = (gates: unknown) => hashCanonicalJson(JSON.stringify(gates));
    return digest(evidence.gates) === digest(task.last_gates ?? []);
  } catch {
    return false;
  }
}

interface LedgerEvent {
  ts: string;
  to: TaskRecord['state'];
  actor: string;
  reason: string | null;
}

/**
 * Recuperación del diario write-ahead (bajo el lock de la tarea). Para cada `intent` sin cierre:
 * - si el ledger tiene la aprobación con `intent=<id>`, escribe el `auto_approved` que faltaba;
 * - si no, escribe `aborted` (los usos de la preautorización pueden haberse consumido: falla hacia el lado
 *   seguro, nunca se devuelven).
 * Además, toda aprobación `grant:` del ledger sin registro en el diario (diario borrado o anterior) se
 * reconstruye desde el ledger. Idempotente. Devuelve los registros añadidos.
 */
export async function recoverResolutions(
  root: string,
  id: string,
  options: ResolveOptions = {},
): Promise<ResolutionRecord[]> {
  const now = options.now ?? Date.now;
  return store(root, options).settleAuthorization(id, async (events) => {
    const ledger = events as unknown as LedgerEvent[];
    const records = await journal(root, id);
    const closed = new Set(records.filter((r) => r.intent && r.outcome !== 'intent').map((r) => r.intent));
    const added: ResolutionRecord[] = [];
    const base = (r: Partial<ResolutionRecord>): ResolutionRecord => ({
      schema: 'foker.resolution/1',
      ts: new Date(now()).toISOString(),
      task_id: id,
      attempt: r.attempt ?? 0,
      state_before: 'AWAITING_APPROVAL',
      state_after: r.state_after ?? 'AWAITING_APPROVAL',
      outcome: r.outcome ?? 'aborted',
      resolution: r.resolution ?? 'auto',
      reason: r.reason ?? 'recovered',
      grants: r.grants ?? [],
      fingerprint: r.fingerprint ?? '',
      tokens: 0,
      duration_ms: 0,
      recovered: true,
      ...(r.intent ? { intent: r.intent } : {}),
    });
    const approvalFor = (intent: string) =>
      ledger.find((e) => e.actor.startsWith('grant:') && e.reason?.includes(`intent=${intent}`));
    for (const r of records.filter((r) => r.outcome === 'intent' && r.intent && !closed.has(r.intent))) {
      const event = approvalFor(r.intent as string);
      const record = base({
        ...r,
        outcome: event ? 'auto_approved' : 'aborted',
        state_after: event ? event.to : 'AWAITING_APPROVAL',
        reason: event ? 'recovered_from_ledger' : 'interrupted_before_approval',
        grants: event ? r.grants : [],
      });
      await append(root, id, record);
      closed.add(r.intent as string);
      added.push(record);
    }
    const known = new Set(records.map((r) => r.intent).filter(Boolean));
    const sources = new Set(records.map((r) => r.source_event).filter(Boolean));
    for (const event of ledger.filter((e) => e.actor.startsWith('grant:'))) {
      const intent = /intent=(rsl_[a-z0-9]+)/.exec(event.reason ?? '')?.[1];
      const key = `${event.ts}|${event.actor}`;
      if (intent && (known.has(intent) || closed.has(intent))) continue;
      if (!intent && sources.has(key)) continue;
      const grants = /auto_approved: ([^ ]+)/.exec(event.reason ?? '')?.[1]?.split(',') ?? [event.actor.slice(6)];
      const record = base({
        outcome: 'auto_approved',
        state_after: event.to,
        reason: 'reconstructed_from_ledger',
        grants,
        ...(intent ? { intent } : {}),
      });
      if (!intent) record.source_event = key;
      await append(root, id, record);
      if (intent) known.add(intent);
      else sources.add(key);
      added.push(record);
    }
    return added;
  });
}

/** Diagnóstico sin efectos: no escribe, no renueva el lease, no consume preautorizaciones. */
export async function diagnoseTask(root: string, id: string, options: ResolveOptions = {}): Promise<Diagnosis> {
  const now = options.now ?? Date.now;
  const ctx = await context(root, options);
  const task = await store(root, options).inspect(id);
  const autoApprovals = cycles(await journal(root, id));
  return classifyBlockers(task, {
    repo: ctx.repo,
    approvalPaths: ctx.approvalPaths,
    ...(task.state === 'AWAITING_APPROVAL' ? { evidenceMatches: await evidenceMatches(root, task) } : {}),
    policyHash: ctx.policyHash,
    now: now(),
    grants: await ctx.store.forRepo(root),
    enforced: ctx.enforced,
    autoApprovals,
    ...(options.maxAutoApprovals !== undefined ? { maxAutoApprovals: options.maxAutoApprovals } : {}),
  });
}

export interface ResolveResult {
  diagnosis: Diagnosis;
  record: ResolutionRecord;
  task: TaskRecord;
}

/** Aplica el diagnóstico si es `auto`; si no, registra que el bloqueo se conserva. */
export async function resolveTask(root: string, id: string, options: ResolveOptions = {}): Promise<ResolveResult> {
  const now = options.now ?? Date.now;
  const started = performance.now();
  const ctx = await context(root, options);
  const tasks = store(root, options);
  await recoverResolutions(root, id, options);
  const before = await tasks.inspect(id);
  const classify = async (task: TaskRecord) =>
    classifyBlockers(task, {
      repo: ctx.repo,
      approvalPaths: ctx.approvalPaths,
      policyHash: ctx.policyHash,
      now: now(),
      grants: await ctx.store.forRepo(root),
      enforced: ctx.enforced,
      // Releído en cada evaluación: bajo el lock de la tarea cuenta también lo que otro proceso acaba de hacer.
      autoApprovals: cycles(await journal(root, id)),
      ...(task.state === 'AWAITING_APPROVAL' ? { evidenceMatches: await evidenceMatches(root, task) } : {}),
      ...(options.maxAutoApprovals !== undefined ? { maxAutoApprovals: options.maxAutoApprovals } : {}),
    });
  let diagnosis = await classify(before);
  let task = before;
  let closing: ResolutionRecord | null = null;
  let outcome: ResolutionRecord['outcome'] = diagnosis.blockers.length ? 'kept_blocked' : 'nothing_to_do';
  if (diagnosis.resolution === 'auto') {
    try {
      const result = await tasks.autoApprove(id, async (fresh) => {
        // Bajo el lock de la tarea: la decisión se repite con el registro y las preautorizaciones actuales.
        diagnosis = await classify(fresh);
        if (diagnosis.resolution !== 'auto') return null;
        const kinds = [...new Set(diagnosis.blockers.map((b) => b.kind))].sort().join(',');
        const grants = diagnosis.grants;
        const intent = `rsl_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
        const snapshot = (outcome: ResolutionRecord['outcome'], state: TaskRecord['state']): ResolutionRecord => ({
          schema: 'foker.resolution/1',
          ts: new Date(now()).toISOString(),
          task_id: id,
          attempt: fresh.attempt,
          state_before: 'AWAITING_APPROVAL',
          state_after: state,
          outcome,
          resolution: 'auto',
          reason: diagnosis.reason,
          grants,
          fingerprint: diagnosis.fingerprint,
          tokens: 0,
          duration_ms: Math.round(performance.now() - started),
          intent,
        });
        return {
          actor: `grant:${grants[0]}` as const,
          reason: `auto_approved: ${grants.join(',')} (${kinds}) intent=${intent}`,
          finalize: async (approved) => {
            closing = snapshot('auto_approved', approved.state);
            await append(root, id, closing);
          },
          commit: async () => {
            // Write-ahead: el intent queda durable antes de consumir usos y de tocar el ledger.
            await append(root, id, snapshot('intent', 'AWAITING_APPROVAL'));
            faultPoint('resolve.after-intent');
            const consumed = await ctx.store.consume(grants, {
              repo: ctx.repo,
              policyHash: ctx.policyHash,
              now: now(),
            });
            faultPoint('resolve.after-consume');
            if (!consumed) {
              diagnosis = { ...diagnosis, resolution: 'human', reason: 'grant_changed' };
              await append(root, id, { ...snapshot('aborted', 'AWAITING_APPROVAL'), reason: 'grant_changed' });
            }
            return consumed;
          },
        };
      });
      task = result.task;
      outcome = result.applied ? 'auto_approved' : 'kept_blocked';
    } catch (error) {
      // Otro proceso resolvió (o movió) la tarea entre la inspección y el lock: no hay nada que aprobar.
      if (error instanceof FokerError && error.code === 'FKR-TSK-002') {
        task = await tasks.inspect(id);
        diagnosis = await classify(task);
        outcome = diagnosis.blockers.length ? 'kept_blocked' : 'nothing_to_do';
        if (diagnosis.resolution === 'auto') diagnosis = { ...diagnosis, resolution: 'human', reason: 'state_changed' };
      } else {
        if (!(error instanceof AuthorizationError) || !INVALIDATING.has(error.reason)) throw error;
        task = await tasks.inspect(id);
        outcome = 'invalidated';
        diagnosis = { ...diagnosis, resolution: 'agent', reason: `approval_invalidated: ${error.reason}` };
      }
    }
  }
  if (closing) return { diagnosis, record: closing, task };
  const record: ResolutionRecord = {
    schema: 'foker.resolution/1',
    ts: new Date(now()).toISOString(),
    task_id: id,
    attempt: before.attempt,
    state_before: before.state,
    state_after: task.state,
    outcome,
    resolution: diagnosis.resolution,
    reason: diagnosis.reason,
    grants: outcome === 'auto_approved' ? diagnosis.grants : [],
    fingerprint: diagnosis.fingerprint,
    tokens: 0,
    duration_ms: Math.round(performance.now() - started),
  };
  await append(root, id, record);
  return { diagnosis, record, task };
}

/** Historial de decisiones de una tarea (trazabilidad). */
export function resolutionHistory(root: string, id: string): Promise<ResolutionRecord[]> {
  return journal(root, id);
}
