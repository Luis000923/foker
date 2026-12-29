import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { FokerError, hashCanonicalJson, matchGlobs, normalizePath } from '@foker/core';
import { DEFAULT_POLICY } from '@foker/policy';
import {
  type FokerTaskBeginInput,
  type TaskEvent,
  type TaskEvidence,
  type TaskRecord,
  type TaskState,
  validate,
} from '@foker/schemas';
import {
  type AuthzMode,
  type AuthzOptions,
  issueChallenge,
  refreshAuthz,
  resolveAuthz,
  taskSubject,
  verifyAuthorization,
} from '../authz/authority.js';
import type { SignedAuthorization } from '../authz/challenge.js';
import { AuthorizationError, type Operation, requirement } from '../authz/model.js';
import { withRegistryLock } from '../authz/registry.js';
import { consume } from '../authz/replay.js';
import {
  type CandidateIntegrity,
  checkCandidateIntegrity,
  INVALIDATING,
  sealedFromLedger,
} from '../integrity/approval.js';
import { canonicalJson } from '../integrity/canonical.js';
import {
  type CommitOptions,
  type CommitResult,
  createVerifiedCommit,
  locatePublished,
  type PublishedCommit,
  republishAttestation,
} from '../integrity/commit.js';
import { writeDurable } from '../integrity/evidence.js';
import { verifyCommit } from '../integrity/verify-commit.js';
import { BaselineTamperedError, captureBaseline, diffSinceBaseline } from './baseline.js';
import { assertTransition, nextAction } from './fsm.js';
import { type JournalRecovery, recoverTaskJournal, TXN_SUFFIX, writeTaskTransaction } from './journal.js';
import { atomicJson, faultPoint, withLock } from './storage.js';
import { taskId } from './ulid.js';

export { BASELINE_DIRTY_SAMPLE, BaselineTamperedError, diffSinceBaseline, projectBaseline } from './baseline.js';
export { assertTransition, nextAction, TRANSITIONS } from './fsm.js';
export {
  type ActionOrigin,
  actionOrigin,
  agentAncestor,
  eventOrigin,
  observeCaller,
  originReason,
} from './origin.js';
export {
  acquireLock as acquireFileLock,
  atomicJson,
  type HeldLock,
  isSharingError,
  type ProcessIdentity,
  processEnded,
  processIdentity,
  processStartTime,
  removeAbandonedLockFiles,
  retrySharing,
  withLock,
} from './storage.js';
export { taskId } from './ulid.js';

const hash = (value: unknown) => hashCanonicalJson(JSON.stringify(value));
const terminal = (state: TaskState) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(state);
function checked(ref: 'task' | 'task#/$defs/event' | 'task#/$defs/evidence', value: unknown) {
  const result = validate(ref, value);
  if (!result.ok) throw new FokerError('FKR-INP-001', JSON.stringify(result.issues));
}
export interface HumanOptions {
  /** Desafío firmado (modo enforced, FTIE-3). */
  authorization?: SignedAuthorization;
  /** Nivel declarado por el punto de entrada en modo legacy (CLI con TTY = L1). No prueba nada. */
  assurance?: 'L0' | 'L1';
}
export interface TaskStoreOptions {
  configPath?: string;
  /** Base de la configuración del usuario para las anclas de autorización. */
  authzBaseDir?: string;
  sshKeygen?: string;
  clock?: () => number;
  random?: (size: number) => Uint8Array;
  actor?: string;
  maxActive?: number;
  /** Max wait (ms) for registry.lock before FKR-VAL-003. Default 10s; lowered by tests to bound the timeout path. */
  registryLockWaitMs?: number;
}
const TASK_FILE = /^(tsk_[0-9A-HJKMNP-TV-Z]{26})(?:\.txn)?\.json$/;
/** Ids of the tasks of a directory listing: also those with only an intent, whose creation was cut. */
export function taskIds(names: readonly string[]): string[] {
  return [...new Set(names.flatMap((name) => TASK_FILE.exec(name)?.[1] ?? []))].sort();
}

/** Persistencia y FSM; el ejecutor de gates entrega evidencia a finishValidation. */
export class TaskStore {
  readonly root: string;
  private readonly clock: () => number;
  private readonly actor: string;
  constructor(
    root: string,
    private readonly options: TaskStoreOptions = {},
  ) {
    this.root = resolve(root);
    this.clock = options.clock ?? Date.now;
    this.actor = options.actor ?? 'foker';
  }
  private path(id: string, suffix = '.json') {
    if (!/^tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) throw new FokerError('FKR-TSK-001', 'Tarea inexistente');
    return join(this.root, '.foker/tasks', `${id}${suffix}`);
  }
  private now() {
    return new Date(this.clock()).toISOString();
  }
  private async read(id: string): Promise<TaskRecord> {
    let text: string;
    try {
      text = await readFile(this.path(id), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new FokerError('FKR-TSK-001', 'Tarea inexistente');
      throw error;
    }
    // Un registro truncado o editado a mano no debe tumbar list/status/recover con un error interno anónimo:
    // se nombra el archivo y se clasifica como intervención humana (FKR-TSK-006). No se repara ni se borra.
    try {
      const task = JSON.parse(text) as TaskRecord;
      checked('task', task);
      return task;
    } catch (error) {
      // Ruta con / en todos los sistemas, como los identificadores de archivo de Foker.
      const file = relative(this.root, this.path(id)).split(sep).join('/');
      throw new FokerError(
        'FKR-TSK-006',
        `Registro de tarea corrupto: ${file} (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }
  }
  private async save(task: TaskRecord) {
    checked('task', task);
    await atomicJson(this.path(task.task_id), task);
  }
  private async events(id: string): Promise<TaskEvent[]> {
    return (await readFile(this.path(id, '.events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TaskEvent);
  }
  private async record(
    task: TaskRecord,
    from: TaskState | null,
    actor: string,
    reason: string | null,
    evidence?: { ref: string; hash: string },
    audit?: Pick<TaskEvent, 'assurance' | 'authorization' | 'commit'>,
  ) {
    const previous = from === null ? [] : await this.events(task.task_id);
    const event: TaskEvent = {
      ts: task.updated_at,
      task_id: task.task_id,
      from,
      to: task.state,
      actor,
      reason,
      evidence_ref: evidence?.ref ?? null,
      prev_hash: previous.length ? hash(previous[previous.length - 1]) : null,
      ...(evidence ? { evidence_hash: evidence.hash } : {}),
      ...(audit?.assurance ? { assurance: audit.assurance } : {}),
      ...(audit?.authorization ? { authorization: audit.authorization } : {}),
      // FTIE-5: FTIE-4 descartaba el bloque commit al registrar el evento.
      ...(audit?.commit ? { commit: audit.commit } : {}),
    };
    checked('task#/$defs/event', event);
    // FTIE-5: transacción con journal de intención (journal.ts). El evento del ledger es el punto de commit.
    await writeTaskTransaction(
      {
        journal: this.path(task.task_id, TXN_SUFFIX),
        events: this.path(task.task_id, '.events.jsonl'),
        record: this.path(task.task_id),
        anchor: this.path(task.task_id, '.integrity.json'),
      },
      { event, task, anchor: { count: previous.length + 1, hash: hash(event) } },
    );
  }
  private async move(
    task: TaskRecord,
    to: TaskState,
    actor = 'foker',
    reason: string | null = null,
    evidence?: { ref: string; hash: string },
    stale = false,
    audit?: Pick<TaskEvent, 'assurance' | 'authorization' | 'commit'>,
  ) {
    const from = task.state;
    if (!(stale && from === 'RUNNING' && to === 'BLOCKED')) assertTransition(from, to);
    task.state = to;
    task.updated_at = this.now();
    task.last_activity_at = task.updated_at;
    task.next_action = nextAction(to, task.attempt);
    task.blocked_reason = to === 'BLOCKED' ? reason : null;
    await this.record(task, from, actor, reason, evidence, audit);
  }
  private async expire(task: TaskRecord) {
    if (task.state === 'RUNNING' && this.clock() - Date.parse(task.last_activity_at ?? task.updated_at) >= 4 * 3600000)
      await this.move(task, 'BLOCKED', 'foker', 'stale', undefined, true);
    return task;
  }
  inspect(id: string) {
    return this.read(id);
  }
  async get(id: string): Promise<TaskRecord> {
    return this.locked(id, async () => this.expire(await this.read(id)));
  }
  async list(): Promise<TaskRecord[]> {
    let names: string[];
    try {
      names = await readdir(join(this.root, '.foker/tasks'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const tasks: TaskRecord[] = [];
    for (const id of taskIds(names)) {
      try {
        tasks.push(await this.get(id));
      } catch (error) {
        // Only an intent and its recovery undid it: that task was never created.
        if (!names.includes(`${id}.json`) && error instanceof FokerError && error.code === 'FKR-TSK-001') continue;
        throw error;
      }
    }
    return tasks;
  }
  async begin(
    input: FokerTaskBeginInput,
    resolveScope?: () => Promise<TaskRecord['scope']>,
    /** `item_id`: in-process callers only (Autofoker claim); neither MCP nor the CLI can set it. */
    extra: { commit_required?: boolean; item_id?: string } = {},
  ): Promise<TaskRecord> {
    const normalized = {
      description: input.description,
      scope: input.scope,
      profile: input.profile ?? 'default',
      skill: input.skill ?? null,
      max_attempts: input.max_attempts ?? 3,
      client_token: input.client_token ?? null,
    };
    return withLock(join(this.root, '.foker/tasks/begin.lock'), async () => {
      const tasks = await this.list();
      if (normalized.client_token !== null) {
        const existing = tasks.find((task) => task.client_token === normalized.client_token);
        if (existing) {
          const original = {
            description: existing.description,
            scope: existing.scope,
            profile: existing.profile,
            skill: existing.skill ?? null,
            max_attempts: existing.max_attempts,
            client_token: existing.client_token,
          };
          if (
            hash(original) !== hash({ ...normalized, scope: input.scope ?? existing.scope }) ||
            (existing.item_id ?? null) !== (extra.item_id ?? null)
          )
            throw new FokerError('FKR-INP-001', 'client_token usado con otra entrada');
          return existing;
        }
      }
      // Resuelve y valida antes del baseline/ledger, bajo el lock de idempotencia.
      normalized.scope = resolveScope ? await resolveScope() : input.scope;
      if (!normalized.scope) throw new FokerError('FKR-INP-001', 'Falta el alcance de la tarea.');
      const id = taskId(this.clock(), this.options.random);
      const now = this.now();
      const task: TaskRecord = {
        schema_version: 1,
        task_id: id,
        state: 'RUNNING',
        ...normalized,
        scope: normalized.scope,
        attempt: 1,
        created_at: now,
        updated_at: now,
        last_activity_at: now,
        created_by: this.actor,
        baseline: { git_head: null, dirty_files: [], snapshot_hash: hash({}) },
        approvals: [],
        ...(extra.commit_required ? { commit_required: true } : {}),
        ...(extra.item_id ? { item_id: extra.item_id } : {}),
        last_gates: [],
        next_action: 'work_and_submit',
      };
      checked('task', task);
      for (const path of task.scope.paths) {
        normalizePath(this.root, path);
        matchGlobs('validation', [path]);
      }
      if (
        tasks.filter((task) => !terminal(task.state)).length >=
        (this.options.maxActive ?? DEFAULT_POLICY.tasks.max_active)
      )
        throw new FokerError('FKR-TSK-005', 'Demasiadas tareas activas');
      try {
        await readFile(this.path(id));
        throw new FokerError('FKR-INT-001', 'Colisión de ULID');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      task.baseline = await captureBaseline(this.root, id, task.scope.paths, this.options.configPath);
      // Under the lock of the task, like every other transition: a concurrent `list` recovers the journals it sees.
      await this.locked(id, () => this.record(task, null, this.actor, 'begin'));
      return task;
    });
  }
  /** Lock de la tarea + recuperación del journal antes de leer (FTIE-5). */
  private async locked<T>(id: string, body: () => Promise<T>): Promise<T> {
    return withLock(
      this.path(id, '.lock'),
      async () => {
        await this.recoverJournal(id);
        return body();
      },
      { order: 'task' },
    );
  }
  private recoverJournal(id: string): Promise<JournalRecovery> {
    return recoverTaskJournal(
      {
        journal: this.path(id, TXN_SUFFIX),
        events: this.path(id, '.events.jsonl'),
        record: this.path(id),
        anchor: this.path(id, '.integrity.json'),
      },
      hash,
    );
  }
  /**
   * Whether the ledger has the transition of an authorization, once its journal is recovered. The caller holds the
   * lock of the task. Throws if the files cannot be read or repaired: then nobody knows yet.
   */
  private async appliedAuthorization(id: string, digest: string): Promise<boolean> {
    await this.recoverJournal(id);
    return (await this.events(id)).some((e) => e.authorization?.challenge_digest === digest);
  }
  /** FTIE-5: decide el estado de un consumo de autorización bajo el lock de la tarea (sin consumo en curso). */
  async settleAuthorization<T>(id: string, body: (events: TaskEvent[]) => Promise<T>): Promise<T> {
    return this.locked(id, async () => body(await this.events(id)));
  }
  /** Recupera una transacción interrumpida de la tarea (idempotente). */
  async recover(id: string): Promise<JournalRecovery> {
    return withLock(this.path(id, '.lock'), () => this.recoverJournal(id), { order: 'task' });
  }
  private async mutate(id: string, body: (task: TaskRecord) => Promise<void>) {
    return this.locked(id, async () => {
      const task = await this.expire(await this.read(id));
      await body(task);
      return task;
    });
  }
  async touch(id: string) {
    return this.mutate(id, async (task) => {
      task.last_activity_at = this.now();
      await this.save(task);
    });
  }
  /** Cancels a task. `reason` records who asked (see origin.ts); the bare `cancel` when unknown. */
  async cancel(id: string, reason = 'cancel') {
    return this.mutate(id, async (task) => this.move(task, 'CANCELLED', this.actor, reason));
  }
  /** Actor and reason of the event that cancelled a task, or null if it was not cancelled (read-only). */
  async cancellation(id: string): Promise<{ actor: string; reason: string | null; ts: string } | null> {
    const events = await this.events(id);
    const last = [...events].reverse().find((e) => e.to === 'CANCELLED');
    return last ? { actor: last.actor, reason: last.reason, ts: last.ts } : null;
  }
  async submit(id: string, deferBaselineCheck = false) {
    return this.mutate(id, async (task) => {
      await this.move(task, 'VALIDATING', this.actor, 'submit');
      if (!deferBaselineCheck) {
        try {
          await diffSinceBaseline(this.root, task, this.options.configPath, { held: false });
        } catch (error) {
          if (!(error instanceof BaselineTamperedError)) throw error;
          task.last_gates = [{ gate: 'policy', status: 'blocked', findings: [] }];
          await this.move(task, 'BLOCKED', 'foker', 'baseline_tampered');
        }
      }
    });
  }
  async finishValidation(id: string, evidence: TaskEvidence, blockedReason = 'validation'): Promise<TaskRecord> {
    return this.mutate(id, async (task) => {
      assertTransition(task.state, evidence.result);
      checked('task#/$defs/evidence', evidence);
      if (task.state !== 'VALIDATING' || evidence.task_id !== id || evidence.attempt !== task.attempt)
        throw new FokerError('FKR-TSK-002', 'Resultado no pertenece al intento en validación');
      const gates = ['scope', 'policy', 'map', 'checks', 'skill'];
      const ok =
        evidence.gates.length === 5 &&
        gates.every((gate) => evidence.gates.filter((g) => g.gate === gate).length === 1) &&
        evidence.gates.every(
          (g) => g.status === 'pass' || (g.gate === 'skill' && !task.skill && g.status === 'skipped'),
        );
      const approvalOk =
        evidence.gates.length === 5 &&
        gates.every((gate) => evidence.gates.filter((g) => g.gate === gate).length === 1) &&
        evidence.gates.some((g) => g.status === 'approval_required') &&
        evidence.gates.every(
          (g) =>
            ['pass', 'approval_required'].includes(g.status) ||
            (g.gate === 'skill' && !task.skill && g.status === 'skipped'),
        );
      if ((evidence.result === 'COMPLETED' && !ok) || (evidence.result === 'AWAITING_APPROVAL' && !approvalOk))
        throw new FokerError('FKR-TSK-002', 'Gates no permiten el resultado');
      // FTIE-2: el resultado sellado manda. RUNNING solo como evidencia invalidada.
      const sealedResult = evidence.result === 'RUNNING' ? 'INVALIDATED' : evidence.result;
      if (evidence.sealed ? evidence.sealed.result !== sealedResult : evidence.result === 'RUNNING')
        throw new FokerError('FKR-TSK-002', 'La evidencia sellada no corresponde al resultado');
      const directory = `.foker/runs/${id}/${task.attempt}`;
      await mkdir(join(this.root, directory), { recursive: true });
      let ref: string;
      for (let sequence = 1; ; sequence++) {
        ref = `${directory}/evidence${sequence === 1 ? '' : `.${sequence}`}.json`;
        try {
          await writeFile(join(this.root, ref), `${JSON.stringify(evidence)}\n`, { flag: 'wx' });
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      task.last_gates = evidence.gates;
      const reason =
        evidence.result === 'BLOCKED' ? blockedReason : evidence.result === 'RUNNING' ? 'evidence_invalidated' : null;
      // FTIE-4: con commit obligatorio, pasar los gates deja la tarea en VALIDATED (falta el commit).
      const to = evidence.result === 'COMPLETED' && task.commit_required ? 'VALIDATED' : evidence.result;
      await this.move(task, to, 'foker', reason, {
        ref,
        hash: hash(evidence),
      });
      await this.retry(task);
    });
  }
  /**
   * Validación interrumpida (FTIE-2): la tarea quedó en VALIDATING sin proceso vivo que la termine.
   * Vuelve a RUNNING sin evidencia; nunca a COMPLETED.
   */
  async recoverInterrupted(id: string): Promise<TaskRecord> {
    return this.mutate(id, async (task) => {
      if (task.state !== 'VALIDATING') throw new FokerError('FKR-TSK-002', 'La tarea no está en VALIDATING');
      await this.move(task, 'RUNNING', 'foker', 'validation_interrupted');
    });
  }
  private async retry(task: TaskRecord) {
    if (task.state !== 'REJECTED') return;
    if (task.attempt < task.max_attempts) {
      task.attempt++;
      await this.move(task, 'RUNNING', 'foker', 'retry');
    } else await this.move(task, 'FAILED', 'foker', 'attempts_exhausted');
  }
  /**
   * Acciones humanas (FTIE-3). La comprobación vive aquí, en la capa de dominio: CLI, API directa o cualquier
   * otro punto de entrada pasan por ella.
   * - Modo legacy (sin registro de autorización): actor declarativo `cli:<usuario>`, registrado como L0 o
   *   L1 (`assurance`). No distingue persona de agente.
   * - Modo enforced: exige un desafío `foker.authz/1` firmado por una identidad registrada (L2), salvo las
   *   operaciones que el perfil admite en L1 (rechazar en `standard`). La firma se verifica y el desafío se
   *   consume bajo el lock de la tarea, en la misma sección que la transición.
   */
  private async human(
    id: string,
    action: 'approve' | 'reject' | 'unblock',
    actor: string,
    reason?: string,
    scope?: TaskRecord['scope'],
    options: HumanOptions = {},
  ) {
    const operation: Operation =
      action === 'approve'
        ? 'task.approve'
        : action === 'reject'
          ? 'task.reject'
          : scope
            ? 'task.scope_expand'
            : 'task.unblock';
    const authzOptions = this.authzOptions();
    const mode = await resolveAuthz(this.root, authzOptions);
    const signed = options.authorization;
    if (mode.mode === 'legacy' && signed)
      throw new AuthorizationError('registry_missing', 'Autorización firmada sin registro que la respalde');
    if (!signed) {
      if (mode.mode === 'enforced' && requirement(mode.profile, operation).level !== 'L1')
        throw new AuthorizationError(
          'signature_required',
          `${operation} exige un desafío firmado (perfil ${mode.profile}): «foker auth challenge ${operation} --task ${id}»`,
        );
      if (!/^cli:.+/.test(actor)) throw new FokerError('FKR-INP-001', 'Se requiere actor humano cli:<usuario>');
    }
    // FTIE-7.1 (A1, opción B): con firma en enforced, la lectura de confianza que decide el consumo se repite
    // bajo registry.lock, y verificación, nonce y evento del ledger ocurren dentro de esa sección, con el lock
    // de la tarea anidado (orden registry → task). Una revocación confirmada antes de tomar registry.lock
    // impide el consumo; una posterior no lo afecta. Legacy y L1 no toman registry.lock.
    if (signed && mode.mode === 'enforced')
      return withRegistryLock(
        mode.commonDir,
        async () => {
          const fresh = await refreshAuthz(this.root, mode, authzOptions);
          if (fresh.mode !== 'enforced')
            throw new AuthorizationError('registry_missing', 'El registro desapareció antes de consumir');
          return this.applyHuman(id, action, actor, operation, fresh, authzOptions, reason, scope, options, signed);
        },
        this.options.registryLockWaitMs === undefined ? {} : { waitMs: this.options.registryLockWaitMs },
      );
    return this.applyHuman(id, action, actor, operation, mode, authzOptions, reason, scope, options, signed);
  }
  private async applyHuman(
    id: string,
    action: 'approve' | 'reject' | 'unblock',
    actor: string,
    operation: Operation,
    mode: AuthzMode,
    authzOptions: AuthzOptions,
    reason: string | undefined,
    scope: TaskRecord['scope'] | undefined,
    options: HumanOptions,
    // La decisión firmada/no firmada se toma una vez en `human`: releerla tras esperar registry.lock permitiría
    // que un llamador que muta `options` durante la espera saltara la verificación en enforced.
    signed: HumanOptions['authorization'],
  ) {
    let invalidated: AuthorizationError | null = null;
    const result = await this.mutate(id, async (task) => {
      const to =
        action === 'approve'
          ? task.commit_required
            ? 'APPROVED'
            : 'COMPLETED'
          : action === 'reject'
            ? 'REJECTED'
            : 'RUNNING';
      if (task.state !== (action === 'unblock' ? 'BLOCKED' : 'AWAITING_APPROVAL'))
        throw new FokerError('FKR-TSK-002', 'Acción humana no permitida');
      // Approval Integrity Gate (FTIE-4, R1): lo aprobado debe ser exactamente lo validado. Si no lo es, la
      // tarea vuelve a RUNNING (toda autorización emitida para el estado anterior deja de valer) y hay que
      // revalidar.
      if (action === 'approve') {
        try {
          await checkCandidateIntegrity(this.root, task, await this.events(id), {
            profile: mode.profile,
            ...(this.options.configPath ? { configPath: this.options.configPath } : {}),
          });
        } catch (error) {
          if (!(error instanceof AuthorizationError) || !INVALIDATING.has(error.reason)) throw error;
          invalidated = error;
          await this.move(task, 'RUNNING', 'foker', `approval_invalidated: ${error.reason}`);
          return;
        }
      }
      if (scope) {
        checked('task', { ...task, scope });
        for (const path of scope.paths) {
          normalizePath(this.root, path);
          matchGlobs('validation', [path]);
        }
      }
      if (!signed || mode.mode !== 'enforced') {
        if (scope) task.scope = scope;
        task.approvals.push({
          action,
          actor,
          at: this.now(),
          ...(scope ? { scope } : {}),
          ...(reason === undefined ? {} : { reason }),
        });
        await this.move(task, to, actor, reason ?? action, undefined, false, { assurance: options.assurance ?? 'L0' });
        await this.retry(task);
        return;
      }
      const subject = await taskSubject(
        this.root,
        task,
        await this.events(id),
        operation,
        mode.profile,
        this.options.configPath,
      );
      const params = signed.challenge.params;
      const expected = {
        reason: reason ?? (params['reason'] as string | null | undefined) ?? null,
        ...(operation === 'task.scope_expand' ? { scope: [...(scope?.paths ?? [])].sort() } : {}),
      };
      const verified = await verifyAuthorization(mode, signed, { operation, subject, params: expected }, authzOptions);
      const by = `id:${verified.identity.id}`;
      await consume(
        mode.commonDir,
        verified.challenge,
        verified.signature,
        verified.identity.id,
        async () => {
          const dir = join(this.root, '.foker/runs', task.task_id, String(task.attempt), 'authz');
          await mkdir(dir, { recursive: true });
          const file = join(dir, `${verified.challenge_digest.slice(7)}.json`);
          await writeDurable(
            file,
            `${canonicalJson({ challenge: verified.challenge, signature: verified.signature })}\n`,
          );
          if (scope) task.scope = scope;
          task.approvals.push({
            action,
            actor: by,
            at: this.now(),
            ...(scope ? { scope } : {}),
            ...(expected.reason === null ? {} : { reason: expected.reason }),
          });
          await this.move(task, to, by, expected.reason ?? action, undefined, false, {
            assurance: 'L2',
            authorization: {
              challenge_digest: verified.challenge_digest,
              signature_digest: verified.signature_digest,
              identity: verified.identity.id,
              identity_type: verified.identity.type,
              fingerprint: verified.identity.fingerprint,
              variant: verified.variant,
              ref: relative(this.root, file),
            },
          });
          await this.retry(task);
        },
        { applied: () => this.appliedAuthorization(id, verified.challenge_digest) },
      );
    });
    if (invalidated) throw invalidated;
    return result;
  }
  /**
   * FTIE-4 · commit verificado de una tarea en VALIDATED o APPROVED. Bajo el lock de la tarea: comprueba la
   * integridad del candidato (si falla por cambios, la tarea vuelve a RUNNING), crea el commit del árbol
   * validado con compare-and-swap sobre la rama y registra commit y attestation en el ledger.
   */
  async commit(id: string, options: CommitOptions): Promise<{ task: TaskRecord; commit: CommitResult }> {
    const mode = await resolveAuthz(this.root, this.authzOptions());
    let invalidated: AuthorizationError | null = null;
    let result: CommitResult | null = null;
    const task = await this.mutate(id, async (task) => {
      if (task.state !== 'VALIDATED' && task.state !== 'APPROVED')
        throw new FokerError('FKR-TSK-002', `Commit no permitido en ${task.state}: exige VALIDATED o APPROVED`);
      const events = await this.events(id);
      let integrity: CandidateIntegrity | null = null;
      try {
        integrity = await checkCandidateIntegrity(this.root, task, events, {
          profile: mode.profile,
          ...(this.options.configPath ? { configPath: this.options.configPath } : {}),
        });
      } catch (error) {
        if (!(error instanceof AuthorizationError) || !INVALIDATING.has(error.reason)) throw error;
        // Commit interrumpido tras publicar la rama: HEAD ya es el commit atestado de esta tarea e intento.
        if (error.reason === 'head_changed') {
          const found = await this.published(task, events);
          if (found.kind === 'unattested')
            throw new FokerError(
              'FKR-TSK-002',
              `La rama contiene ${found.commit} con los trailers de la tarea pero sin attestation válida. Recuperación indeterminada: requiere intervención humana.`,
            );
          result = found.kind === 'attested' ? found.result : null;
        }
        if (!result) {
          invalidated = error;
          await this.move(task, 'RUNNING', 'foker', `commit_invalidated: ${error.reason}`);
          return;
        }
      }
      if (!result && integrity) result = await createVerifiedCommit(this.root, task, events, integrity, options);
      if (!result) throw new FokerError('FKR-TSK-002', 'Commit no realizado');
      if (result.recovered) await this.assertRecoverable(result.commit);
      await this.move(
        task,
        'COMPLETED',
        'foker',
        result.recovered ? 'committed_recovered' : 'committed',
        undefined,
        false,
        {
          commit: {
            sha: result.commit,
            ref: result.ref,
            parent: result.parent,
            tree: result.tree,
            attestation_digest: result.attestation.attestation_digest,
            attestation_ref: result.attestation_ref,
          },
        },
      );
    });
    if (invalidated) throw invalidated;
    if (!result) throw new FokerError('FKR-TSK-002', 'Commit no realizado');
    return { task, commit: result };
  }
  /**
   * Compuerta de toda recuperación: nunca completa un commit que el verificador independiente rechaza
   * (trailers contradictorios, evidencia de otro intento, attestation que no corresponde).
   */
  private async assertRecoverable(commit: string): Promise<void> {
    const verdict = await verifyCommit(this.root, commit, { require: true });
    if (verdict.status !== 'failed') return;
    const failed = verdict.checks.filter((c) => c.status === 'fail').map((c) => c.name);
    throw new FokerError(
      'FKR-TSK-002',
      `verifyCommit rechaza ${commit} (${failed.join(', ')}). Recuperación indeterminada: requiere intervención humana.`,
    );
  }
  private async published(task: TaskRecord, events: TaskEvent[]): Promise<PublishedCommit> {
    const { sealed } = await sealedFromLedger(this.root, events);
    return sealed.candidate
      ? locatePublished(this.root, task, {
          tree: sealed.candidate.tree,
          parent: sealed.head?.commit ?? null,
          evidence_digest: sealed.evidence_digest,
        })
      : { kind: 'none' };
  }
  /**
   * FTIE-5 · Completa en el ledger un commit ya publicado (corte entre `update-ref` y el ledger). No crea
   * commits ni invalida: sin commit atestado en la rama no cambia nada; con un commit de la tarea sin
   * attestation falla cerrado.
   */
  async recoverCommit(
    id: string,
    options: { republishAttestation?: boolean } = {},
  ): Promise<{ action: 'none' | 'completed'; commit?: string }> {
    let outcome: { action: 'none' | 'completed'; commit?: string } = { action: 'none' };
    await this.mutate(id, async (task) => {
      if (task.state !== 'VALIDATED' && task.state !== 'APPROVED') return;
      const events = await this.events(id);
      let found = await this.published(task, events);
      // FTIE-6.1: republicación explícita y validada de la nota (nunca automática).
      if (found.kind === 'unattested' && options.republishAttestation) {
        const { ref, sealed } = await sealedFromLedger(this.root, events);
        found = await republishAttestation(this.root, task, events, { ref, evidence: sealed });
      }
      if (found.kind === 'unattested')
        throw new FokerError(
          'FKR-TSK-002',
          `La rama contiene ${found.commit} con los trailers de la tarea pero sin attestation válida. Recuperación indeterminada: requiere intervención humana.`,
        );
      if (found.kind !== 'attested') return;
      const r = found.result;
      await this.assertRecoverable(r.commit);
      await this.move(task, 'COMPLETED', 'foker', 'committed_recovered', undefined, false, {
        commit: {
          sha: r.commit,
          ref: r.ref,
          parent: r.parent,
          tree: r.tree,
          attestation_digest: r.attestation.attestation_digest,
          attestation_ref: r.attestation_ref,
        },
      });
      outcome = { action: 'completed', commit: r.commit };
    });
    return outcome;
  }
  /**
   * Issue #24 (ADR-051) · Aprobación aplicada por el motor de resolución en nombre de una preautorización
   * humana previa. Solo fuera de `enforced` (allí task.approve exige un desafío firmado de este candidato).
   * `decide` se evalúa bajo el lock de la tarea, con el registro fresco: si devuelve null no cambia nada.
   * La Approval Integrity Gate se aplica igual que a una aprobación humana.
   */
  /**
   * Re-runs the Approval Integrity Gate (FTIE-4) on a task awaiting approval and approves nothing. When the
   * validated candidate no longer holds (edited evidence, another tree or HEAD), the task goes back to RUNNING
   * exactly as a refused approval would, so nobody is asked to approve what cannot be approved; otherwise
   * nothing changes. Returns the invalidation reason, or null.
   */
  async recheckApproval(id: string): Promise<string | null> {
    const mode = await resolveAuthz(this.root, this.authzOptions());
    let reason: string | null = null;
    await this.mutate(id, async (task) => {
      if (task.state !== 'AWAITING_APPROVAL') return;
      try {
        await checkCandidateIntegrity(this.root, task, await this.events(id), {
          profile: mode.profile,
          ...(this.options.configPath ? { configPath: this.options.configPath } : {}),
        });
      } catch (error) {
        if (!(error instanceof AuthorizationError) || !INVALIDATING.has(error.reason)) throw error;
        reason = error.reason;
        await this.move(task, 'RUNNING', 'foker', `approval_invalidated: ${error.reason}`);
      }
    });
    return reason;
  }
  async autoApprove(
    id: string,
    decide: (task: TaskRecord) => Promise<{
      actor: `grant:${string}`;
      reason: string;
      commit: () => Promise<boolean>;
      finalize?: (task: TaskRecord) => Promise<void>;
    } | null>,
  ): Promise<{ task: TaskRecord; applied: boolean }> {
    const mode = await resolveAuthz(this.root, this.authzOptions());
    if (mode.mode === 'enforced')
      throw new AuthorizationError(
        'signature_required',
        'Con registro de autorización activo, task.approve exige un desafío firmado: no hay resolución automática',
      );
    let invalidated: AuthorizationError | null = null;
    let applied = false;
    const task = await this.mutate(id, async (task) => {
      if (task.state !== 'AWAITING_APPROVAL')
        throw new FokerError('FKR-TSK-002', `Resolución automática no permitida en ${task.state}`);
      const decision = await decide(task);
      if (!decision) return;
      if (!/^grant:grt_[a-z0-9]{20}$/.test(decision.actor))
        throw new FokerError('FKR-INP-001', 'La resolución automática exige actor grant:<id>');
      try {
        await checkCandidateIntegrity(this.root, task, await this.events(id), {
          profile: mode.profile,
          ...(this.options.configPath ? { configPath: this.options.configPath } : {}),
        });
      } catch (error) {
        if (!(error instanceof AuthorizationError) || !INVALIDATING.has(error.reason)) throw error;
        invalidated = error;
        await this.move(task, 'RUNNING', 'foker', `approval_invalidated: ${error.reason}`);
        return;
      }
      // Los usos de la preautorización se consumen solo cuando la integridad ya está comprobada.
      if (!(await decision.commit())) return;
      task.approvals.push({ action: 'approve', actor: decision.actor, at: this.now(), reason: decision.reason });
      await this.move(
        task,
        task.commit_required ? 'APPROVED' : 'COMPLETED',
        decision.actor,
        decision.reason,
        undefined,
        false,
        { assurance: 'L0' },
      );
      faultPoint('resolve.after-approve');
      // Cierre del diario write-ahead dentro del mismo lock: ningún recuperador concurrente lo duplica.
      if (decision.finalize) await decision.finalize(task);
      applied = true;
    });
    if (invalidated) throw invalidated;
    return { task, applied };
  }
  approve(id: string, actor: string, reason?: string, options?: HumanOptions) {
    return this.human(id, 'approve', actor, reason, undefined, options);
  }
  reject(id: string, actor: string, reason?: string, options?: HumanOptions) {
    return this.human(id, 'reject', actor, reason, undefined, options);
  }
  unblock(id: string, actor: string, reason?: string, scope?: TaskRecord['scope'], options?: HumanOptions) {
    return this.human(id, 'unblock', actor, reason, scope, options);
  }
  private authzOptions(): AuthzOptions {
    return {
      ...(this.options.authzBaseDir ? { baseDir: this.options.authzBaseDir } : {}),
      ...(this.options.configPath ? { configPath: this.options.configPath } : {}),
      ...(this.options.sshKeygen ? { sshKeygen: this.options.sshKeygen } : {}),
      now: this.clock,
    };
  }
  /** Emite el desafío de una operación de tarea a partir del estado actual (sin modificar la tarea). */
  async challenge(
    id: string,
    operation: Extract<Operation, `task.${string}`>,
    input: { authorizer: string; requester: string; reason?: string; scope?: string[]; ttlSeconds?: number },
  ) {
    const options = this.authzOptions();
    const mode = await resolveAuthz(this.root, options);
    return this.locked(id, async () => {
      const task = await this.read(id);
      if (operation === 'task.scope_expand' && !input.scope?.length)
        throw new FokerError('FKR-INP-001', 'task.scope_expand exige --scope');
      const subject = await taskSubject(
        this.root,
        task,
        await this.events(id),
        operation,
        mode.profile,
        this.options.configPath,
      );
      return issueChallenge(
        mode,
        {
          operation,
          subject,
          params: {
            reason: input.reason ?? null,
            ...(operation === 'task.scope_expand' ? { scope: [...(input.scope ?? [])].sort() } : {}),
          },
          authorizer: input.authorizer,
          requester: input.requester,
          ...(input.ttlSeconds ? { ttlSeconds: input.ttlSeconds } : {}),
        },
        options,
      );
    });
  }
  /** Verifica una autorización contra el estado actual sin consumirla ni transicionar. */
  async checkAuthorization(id: string, auth: SignedAuthorization) {
    const options = this.authzOptions();
    const mode = await resolveAuthz(this.root, options);
    if (mode.mode !== 'enforced') throw new AuthorizationError('registry_missing', 'Sin registro de autorización');
    const task = await this.read(id);
    const operation = auth.challenge.operation;
    const subject = await taskSubject(
      this.root,
      task,
      await this.events(id),
      operation,
      mode.profile,
      this.options.configPath,
    );
    return verifyAuthorization(mode, auth, { operation, subject }, options);
  }
  /** Eventos del ledger (lectura). */
  async ledger(id: string): Promise<TaskEvent[]> {
    return this.events(id);
  }
  diffSinceBaseline(task: TaskRecord) {
    return diffSinceBaseline(this.root, task, this.options.configPath);
  }
  async verifyLedger(id: string): Promise<boolean> {
    return this.locked(id, async () => {
      const task = await this.read(id);
      try {
        const events = await this.events(id);
        const anchor = JSON.parse(await readFile(this.path(id, '.integrity.json'), 'utf8')) as {
          count: number;
          hash: string;
        };
        if (!events.length || anchor.count !== events.length || anchor.hash !== hash(events[events.length - 1]))
          return false;
        for (let i = 0; i < events.length; i++) {
          const event = events[i];
          if (
            !event ||
            !validate('task#/$defs/event', event).ok ||
            event.task_id !== id ||
            event.prev_hash !== (i ? hash(events[i - 1]) : null) ||
            event.from !== (i ? events[i - 1]?.to : null)
          )
            return false;
          if (event.from !== null && !(event.from === 'RUNNING' && event.to === 'BLOCKED' && event.reason === 'stale'))
            assertTransition(event.from, event.to);
          if (i === 0 && event.to !== 'RUNNING') return false;
          if (event.evidence_ref) {
            if (
              !/^[1-5]$/.test(event.evidence_ref.split('/')[3] ?? '') ||
              event.evidence_ref.split('/').slice(0, 3).join('/') !== `.foker/runs/${id}` ||
              event.evidence_ref.split('/').length !== 5 ||
              !/^evidence(\.[0-9]+)?\.json$/.test(event.evidence_ref.split('/')[4] ?? '')
            )
              return false;
            const evidence = JSON.parse(await readFile(join(this.root, event.evidence_ref), 'utf8')) as unknown;
            if (!validate('task#/$defs/evidence', evidence).ok || hash(evidence) !== event.evidence_hash) return false;
          }
        }
        return events[events.length - 1]?.to === task.state;
      } catch {
        return false;
      }
    });
  }
}

export { assertChecksExist, assertProfileExists, validateProfile } from './gates.js';
export { type RecoveryReport, recoverRepository } from './recover.js';
export { currentEvidenceInputs, submitTask, verifyTask } from './transaction.js';
