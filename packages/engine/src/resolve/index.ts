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
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { FokerError, hashCanonicalJson } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import type { TaskRecord } from '@foker/schemas';
import { AuthorizationError, resolveAuthz } from '../authz/index.js';
import { loadConfig } from '../config.js';
import { INVALIDATING } from '../integrity/index.js';
import { TaskStore } from '../tasks/index.js';
import { appendDurable } from '../tasks/storage.js';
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
  outcome: 'auto_approved' | 'kept_blocked' | 'invalidated' | 'nothing_to_do';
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

/** Aprobaciones automáticas e invalidaciones previas: ambas cuentan para el límite de ciclos. */
const cycles = (records: ResolutionRecord[]) =>
  records.filter((r) => r.outcome === 'auto_approved' || r.outcome === 'invalidated').length;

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
  let outcome: ResolutionRecord['outcome'] = diagnosis.blockers.length ? 'kept_blocked' : 'nothing_to_do';
  if (diagnosis.resolution === 'auto') {
    try {
      const result = await tasks.autoApprove(id, async (fresh) => {
        // Bajo el lock de la tarea: la decisión se repite con el registro y las preautorizaciones actuales.
        diagnosis = await classify(fresh);
        if (diagnosis.resolution !== 'auto') return null;
        const kinds = [...new Set(diagnosis.blockers.map((b) => b.kind))].sort().join(',');
        const grants = diagnosis.grants;
        return {
          actor: `grant:${grants[0]}` as const,
          reason: `auto_approved: ${grants.join(',')} (${kinds})`,
          commit: async () => {
            const consumed = await ctx.store.consume(grants, {
              repo: ctx.repo,
              policyHash: ctx.policyHash,
              now: now(),
            });
            if (!consumed) diagnosis = { ...diagnosis, resolution: 'human', reason: 'grant_changed' };
            return consumed;
          },
        };
      });
      task = result.task;
      outcome = result.applied ? 'auto_approved' : 'kept_blocked';
    } catch (error) {
      if (!(error instanceof AuthorizationError) || !INVALIDATING.has(error.reason)) throw error;
      task = await tasks.inspect(id);
      outcome = 'invalidated';
      diagnosis = { ...diagnosis, resolution: 'agent', reason: `approval_invalidated: ${error.reason}` };
    }
  }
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
  await mkdir(join(root, '.foker/resolutions'), { recursive: true });
  await appendDurable(journalPath(root, id), `${JSON.stringify(record)}\n`);
  return { diagnosis, record, task };
}

/** Historial de decisiones de una tarea (trazabilidad). */
export function resolutionHistory(root: string, id: string): Promise<ResolutionRecord[]> {
  return journal(root, id);
}
