/**
 * Issue #24 · Diagnóstico determinista de bloqueos (ADR-051).
 *
 * `classifyBlockers` es una función pura: la misma tarea, política, preautorizaciones y reloj dan siempre el
 * mismo diagnóstico y la misma huella (`fingerprint`). No llama a ningún proveedor de IA ni consume tokens;
 * su salida compacta sustituye a que un agente lea el ledger, la evidencia y la política para adivinar el
 * siguiente paso.
 */
import { hashCanonicalJson, matchGlobs } from '@foker/core';
import type { TaskRecord } from '@foker/schemas';
import {
  type ApprovalGrant,
  assertGrantablePath,
  type GrantCategory,
  type GrantItem,
  type GrantPolicy,
  grantAppliesTo,
  grantCovers,
  grantInvalidity,
  itemBinding,
  MAX_BUNDLE_ENTRIES,
} from './grants.js';

export type Risk = 'low' | 'medium' | 'high' | 'critical';
export type Authority = 'agent' | 'grant' | 'human';
export type Resolution = 'none' | 'agent' | 'auto' | 'human';

export interface BlockerBase {
  kind: string;
  file?: string;
  risk: Risk;
  reversible: boolean;
  /** Quién puede levantarlo: el propio agente, una preautorización vigente o solo una persona. */
  authority: Authority;
  categories?: GrantCategory[];
  grants?: string[];
  action: string;
}

/** Phase-2 description of a blocker (issue #24): every field is derived locally, with no model and no network. */
export interface Blocker extends BlockerBase {
  /** Stable machine code of the cause (localizable by the client). */
  root_cause: string;
  /** References that prove the cause: `gate:<name>`, `file:<path>`, `blocked_reason:<code>`, `ledger:<task>`. */
  evidence: string[];
  /** Who has to act: same value as `authority`, kept explicit for consumers that only read this block. */
  permissions_needed: Authority;
  /** Stable codes of safe alternatives that do not widen any permission. */
  safe_alternatives: string[];
  estimated_cost: { tokens_estimate: number; deterministic: boolean };
  /** Exact command the actor may run next, or `wait_for_human`. */
  next_allowed_action: string;
}

export const RECOVERY_CASES = [
  'orphan_intent',
  'regenerate_artifacts',
  'pending_build',
  'transient_retry',
  'revalidate_evidence',
] as const;
export type RecoveryCase = (typeof RECOVERY_CASES)[number];
/**
 * `applicable`: the engine may apply it now (it closes an orphan intent in its own journal).
 * `proposed`: only the agent may run it, inside its own claimed task. The engine never runs a recovery command.
 */
export type RecoveryStatus = 'applicable' | 'proposed' | 'not_applicable' | 'cycle' | 'limit';

/** Attempts per task and cause. A transient failure is retried once: a second one is not transient. */
export const MAX_RECOVERY_ATTEMPTS: Record<RecoveryCase, number> = {
  orphan_intent: 3,
  regenerate_artifacts: 2,
  pending_build: 2,
  transient_retry: 1,
  revalidate_evidence: 1,
};

export interface RecoveryOption {
  case: RecoveryCase;
  /** `engine` runs it inside `foker task resolve`; `agent` only gets the exact command. */
  executor: 'engine' | 'agent';
  status: RecoveryStatus;
  /** Stable reason (`evidence_proved`, `trust_missing`, `check_not_declared`, `no_new_evidence`, `attempt_limit`…). */
  reason: string;
  /** Declared validation check the engine would run (never invented). */
  check?: string;
  command: string | null;
  /** BLAKE3 of the evidence that proves the case: the same key twice means no new evidence. */
  key: string;
  attempts: number;
  evidence: string[];
  /** Who must act: the engine never needs a permission, a proposal needs the agent inside its task. */
  permissions_needed?: 'agent';
  estimated_cost?: { tokens_estimate: number; deterministic: boolean };
}

/** Facts gathered by the I/O layer so that the classification stays pure. */
export interface RecoveryFacts {
  /** `trustStatus` of the workspace commands (`trusted`, `missing`, `commands_changed`…). */
  trust: string;
  /** Names of validation checks that declare a command (`run`). */
  declared_checks: string[];
  /** Intents of the resolutions journal without a closing record. */
  open_intents: number;
  /** Recovery runs already recorded for this task (an interrupted one counts as an attempt). */
  history: { case: RecoveryCase; key: string }[];
}

export interface Diagnosis {
  schema: 'foker.diagnosis/1';
  task_id: string;
  state: TaskRecord['state'];
  attempt: number;
  resolution: Resolution;
  /** Motivo estable de la resolución (p. ej. `all_covered_by_grants`, `signature_required`, `loop_limit`). */
  reason: string;
  blockers: Blocker[];
  /** Preautorizaciones que se aplicarían (solo con resolution = auto). */
  grants: string[];
  /** Preautorizaciones del repositorio descartadas y por qué (caducada, revocada, política cambiada…). */
  ignored_grants: { id: string; reason: string }[];
  command: string | null;
  /** Recovery cases proven by local evidence (applicable or not, with the reason). */
  recoveries: RecoveryOption[];
  /** First applicable recovery, if any. */
  recovery: RecoveryOption | null;
  /** Exact command the next actor may run, or `wait_for_human`. */
  next_allowed_action: string;
  /** BLAKE3 de las entradas que deciden el diagnóstico: reproducible y comparable entre ejecuciones. */
  fingerprint: string;
  /**
   * Digest of the cause alone: blocked reason, gate results without per-run metadata (durations, log refs) and
   * blocker kinds. Unlike `fingerprint` it ignores the attempt number, so the same failure after a new attempt
   * has the same key: the "no new information" test for retries.
   */
  failure_key: string;
}

export interface ClassifyContext {
  repo: string;
  policyHash: string;
  now: number;
  grants: ApprovalGrant[];
  /** Validation commands hash: grants bound to it stop applying when the commands change. */
  commandsHash?: string;
  /** Registro de autorización activo: task.approve exige firma y no se resuelve automáticamente. */
  enforced: boolean;
  /** Aprobaciones automáticas ya aplicadas a esta tarea (prevención de ciclos). */
  autoApprovals: number;
  maxAutoApprovals?: number;
  /** `policy.approval_required.paths` vigentes: un archivo de dependencias en ellas exige ambas categorías. */
  approvalPaths?: string[];
  /**
   * Los hallazgos de `last_gates` coinciden con la última evidencia del ledger. false → no se aprueba
   * automáticamente (el registro no es la evidencia sellada). undefined → no comprobado (solo diagnóstico).
   */
  evidenceMatches?: boolean;
  /** Local facts for the recovery catalog. Absent → no recovery is evaluated. */
  recovery?: RecoveryFacts;
}

/** Límite de aprobaciones automáticas por tarea: más indica un ciclo invalidar → revalidar → aprobar. */
export const MAX_AUTO_APPROVALS = 3;
const DEPENDENCY_FILE = /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/;

const BLOCKED_REASONS: Record<string, Omit<BlockerBase, 'action'> & { action: (id: string) => string }> = {
  stale: {
    kind: 'stale_lease',
    risk: 'low',
    reversible: true,
    authority: 'human',
    action: (id) => `Sin actividad durante 4 h: una persona revisa y ejecuta foker task unblock ${id}`,
  },
  'FKR-VAL-004': {
    kind: 'check_unavailable',
    risk: 'medium',
    reversible: true,
    authority: 'human',
    action: (id) => `Un check no pudo ejecutarse (binario o entorno): corrige el entorno y foker task unblock ${id}`,
  },
  'FKR-POL-010': {
    kind: 'trust_missing',
    risk: 'medium',
    reversible: true,
    authority: 'human',
    action: (id) =>
      `Los checks del proyecto no tienen confianza: una persona ejecuta foker trust y foker task unblock ${id}`,
  },
  baseline_tampered: {
    kind: 'baseline_tampered',
    risk: 'critical',
    reversible: false,
    authority: 'human',
    action: () =>
      'La baseline de la tarea fue alterada: no se puede continuar sin revisión humana (cancela y abre otra)',
  },
};

function approvalBlockers(task: TaskRecord, valid: ApprovalGrant[], approvalPaths: string[]): BlockerBase[] {
  const blockers: BlockerBase[] = [];
  const human = (kind: string, action: string, file?: string, risk: Risk = 'high'): BlockerBase => ({
    kind,
    ...(file ? { file } : {}),
    risk,
    reversible: false,
    authority: 'human',
    action,
  });
  for (const gate of task.last_gates ?? []) {
    if (gate.status === 'pass' || gate.status === 'skipped') continue;
    // Fail-closed: en AWAITING_APPROVAL solo se esperan gates scope/policy en approval_required.
    if (gate.status !== 'approval_required' || !['scope', 'policy'].includes(gate.gate)) {
      blockers.push(human('unexpected_gate', `Gate ${gate.gate} en ${gate.status}: revisión humana`));
      continue;
    }
    if (!gate.findings.length)
      blockers.push(human('unexpected_gate', `Gate ${gate.gate} sin hallazgos: revisión humana`));
    for (const finding of gate.findings) {
      const file = finding.file ?? undefined;
      if (finding.rule === 'scope/out-of-scope') {
        blockers.push(
          human('deletion_outside_scope', 'Borrado fuera del alcance: solo una persona puede aprobarlo', file),
        );
      } else if (finding.rule === 'policy/approval-required') {
        if (!file || /(antes de|previo a) begin/i.test(finding.message)) {
          blockers.push(
            human(
              'pre_begin_change',
              'Cambio anterior a la tarea en una ruta que requiere aprobación: revisión humana',
              file,
            ),
          );
          continue;
        }
        // Un archivo puede exigir aprobación por dos motivos: cada uno necesita su propia cobertura.
        const categories: GrantCategory[] = [];
        if (DEPENDENCY_FILE.test(file)) categories.push('dependency_change');
        if (!categories.length || matchGlobs(file, approvalPaths)) categories.push('approval_path');
        const covering = categories.map((c) => valid.find((g) => grantCovers(g, c, file))?.id);
        const covered = covering.every(Boolean);
        blockers.push({
          kind: categories.join('+'),
          file,
          risk: 'medium',
          reversible: true,
          authority: covered ? 'grant' : 'human',
          categories,
          ...(covered ? { grants: [...new Set(covering as string[])] } : {}),
          action: covered
            ? `Cubierto por ${[...new Set(covering)].join(', ')}`
            : `Sin preautorización vigente para ${categories.join(' y ')}: foker task approve ${task.task_id} o foker approvals grant`,
        });
      } else if (
        gate.gate === 'policy' &&
        /^(dependency\/|FKR-DEP)/.test(finding.rule ?? '') &&
        finding.severity === 'warning'
      ) {
        // Aviso de seguridad de dependencias no bloqueante: informativo, igual que para una persona.
      } else {
        blockers.push(
          human(
            /^(dependency\/|FKR-DEP)/.test(finding.rule ?? '') ? 'dependency_security' : 'unexpected_finding',
            `${finding.rule ?? gate.gate}: revisión humana`,
            file,
          ),
        );
      }
    }
  }
  return blockers;
}

const SAFE_PATH = /^[\w.@/-]{1,120}$/;
/** Trusted, fixed instructions for blocking dependency findings that live in a secret file. */
const SECRET_FILE_FIXES: Record<string, string> = {
  'FKR-DEP-004': 'añade la línea ignore-scripts=true (o, con pnpm ≥10, allowBuilds/onlyBuiltDependencies)',
};
/** Files whose content is part of the trusted command binding: changing them needs a fresh `foker trust`. */
const BINDING_FILES = /(^|\/)(\.npmrc|\.yarnrc(\.yml)?|pnpm-workspace\.yaml|package\.json)$/;

function blockedBlockers(task: TaskRecord): BlockerBase[] {
  const reason = task.blocked_reason ?? 'BLOCKED';
  const blockers: BlockerBase[] = [];
  for (const gate of task.last_gates ?? [])
    for (const finding of gate.findings) {
      if (finding.rule === 'policy/protected-path')
        blockers.push({
          kind: 'protected_path',
          ...(finding.file ? { file: finding.file } : {}),
          risk: 'critical',
          reversible: true,
          authority: 'human',
          action: 'Ruta protegida modificada: revierte el cambio y pide a una persona foker task unblock',
        });
      else if (finding.rule === 'policy/secret-file-fix') {
        // Built only from trusted parts: a known finding code and a plain relative path. Finding messages are
        // never forwarded, so nothing in the repository can inject text into what the person is told to do.
        const code = (task.last_gates ?? [])
          .flatMap((g) => g.findings)
          .find((f) => f.file === finding.file && f.code?.startsWith('FKR-DEP-') && f.severity === 'error')?.code;
        const file = finding.file && SAFE_PATH.test(finding.file) ? finding.file : 'el archivo secreto';
        const fix =
          code && SECRET_FILE_FIXES[code]
            ? SECRET_FILE_FIXES[code]
            : `corrige ${code && /^FKR-DEP-\d{3}$/.test(code) ? code : 'el hallazgo'} (detalle: foker task diagnose ${task.task_id} --json)`;
        blockers.push({
          kind: 'secret_file_fix',
          ...(finding.file ? { file: finding.file } : {}),
          risk: 'high',
          reversible: true,
          authority: 'human',
          // The file feeds the command binding: without a fresh trust the next submit blocks again (FKR-POL-010).
          action: `Solo una persona puede cambiar ${file} (los agentes no leen ni escriben archivos secretos): ${fix}. Después: ${BINDING_FILES.test(file) ? 'foker trust (el archivo forma parte de los comandos autorizados) y ' : ''}foker task unblock ${task.task_id}`,
        });
      } else if (finding.rule?.startsWith('secret/'))
        blockers.push({
          kind: 'secret_added',
          ...(finding.file ? { file: finding.file } : {}),
          risk: 'critical',
          reversible: false,
          authority: 'human',
          action: 'Secreto en líneas añadidas: retíralo, rota la credencial si es real y pide foker task unblock',
        });
    }
  const known = BLOCKED_REASONS[reason];
  if (known && !(reason === 'baseline_tampered' && blockers.length)) {
    const { action, ...rest } = known;
    blockers.push({ ...rest, action: action(task.task_id) });
  }
  if (!blockers.length)
    blockers.push({
      kind: 'unknown_block',
      risk: 'high',
      reversible: false,
      authority: 'human',
      action: `Bloqueo «${reason}» sin regla conocida: revisión humana`,
    });
  return blockers;
}

const ROOT_CAUSES: Record<string, [string, string[]]> = {
  approval_path: ['approval_policy_path', ['revert_change', 'request_grant', 'human_approval']],
  dependency_change: ['dependency_manifest_changed', ['revert_change', 'request_grant', 'human_approval']],
  deletion_outside_scope: ['deletion_outside_scope', ['restore_file', 'reduce_scope']],
  pre_begin_change: ['change_before_begin', ['revert_change', 'begin_new_task']],
  dependency_security: ['dependency_advisory', ['pin_safe_version', 'remove_dependency']],
  unexpected_gate: ['unclassified_gate', []],
  unexpected_finding: ['unclassified_finding', []],
  protected_path: ['protected_path_modified', ['revert_change']],
  secret_added: ['secret_in_diff', ['remove_secret', 'rotate_credential']],
  secret_file_fix: ['secret_file_needs_person', ['person_edits_file_then_unblock']],
  baseline_tampered: ['baseline_tampered', ['cancel_and_reopen']],
  stale_lease: ['lease_inactive', ['review_then_unblock']],
  check_unavailable: ['check_binary_or_environment_missing', ['fix_environment']],
  trust_missing: ['trust_missing', ['renew_trust']],
  attempts_exhausted: ['attempts_exhausted', ['replan_task']],
  unknown_block: ['unknown', []],
};
/** Rough per-finding token cost of an agent fix. A heuristic: it never gates any decision. */
const AGENT_TOKENS = { base: 600, perFinding: 250, cap: 4000 };

/** Adds the phase-2 fields to a blocker from the task alone (pure). */
function describeBlocker(b: BlockerBase, task: TaskRecord): Blocker {
  const parts = b.kind.split('+');
  const known = parts.map((k) => ROOT_CAUSES[k]).filter((v): v is [string, string[]] => !!v);
  const gateFailed = /^(scope|policy|map|checks|skill)_failed$/.test(b.kind);
  const root_cause = gateFailed ? 'validation_failed' : known.length ? known.map((k) => k[0]).join('+') : 'unknown';
  const alternatives = gateFailed ? ['fix_findings'] : [...new Set(known.flatMap((k) => k[1]))];
  const gates = (task.last_gates ?? []).filter((g) =>
    b.file ? g.findings.some((f) => f.file === b.file) : g.status !== 'pass' && g.status !== 'skipped',
  );
  const findings = gates.reduce((n, g) => n + g.findings.length, 0);
  const evidence = [
    `task:${task.task_id}#${task.state}`,
    ...gates.map((g) => `gate:${g.gate}`),
    ...(b.file ? [`file:${b.file}`] : []),
    ...(task.state === 'BLOCKED' && task.blocked_reason ? [`blocked_reason:${task.blocked_reason}`] : []),
    `ledger:.foker/tasks/${task.task_id}.events.jsonl`,
  ];
  const next =
    b.authority === 'grant'
      ? `foker task resolve ${task.task_id}`
      : b.authority === 'agent'
        ? `foker task submit ${task.task_id}`
        : 'wait_for_human';
  return {
    ...b,
    root_cause,
    evidence,
    permissions_needed: b.authority,
    safe_alternatives: alternatives,
    estimated_cost:
      b.authority === 'agent'
        ? {
            tokens_estimate: Math.min(AGENT_TOKENS.cap, AGENT_TOKENS.base + AGENT_TOKENS.perFinding * findings),
            deterministic: false,
          }
        : { tokens_estimate: 0, deterministic: b.authority === 'grant' },
    next_allowed_action: next,
  };
}

/** The finding every failing check gets: it says nothing about the cause. */
const GENERIC_CHECK_FINDING = 'check/failed';
const failedChecks = (task: TaskRecord) =>
  (task.last_gates ?? [])
    .filter((g) => g.gate === 'checks')
    .flatMap((g) => g.checks ?? [])
    .filter((c) => c.status === 'fail' || c.status === 'timeout');

const evidenceKey = (kind: string, checks: ReturnType<typeof failedChecks>) =>
  hashCanonicalJson(
    JSON.stringify({
      kind,
      checks: checks.map((c) => ({
        check: c.check,
        status: c.status,
        exit: c.exit_code,
        findings: c.findings.map((f) => [f.rule ?? null, f.file ?? null, f.line ?? null, f.code ?? null]),
      })),
    }),
  );

/**
 * Evaluates the recovery catalog from local evidence only. A case is listed only when the evidence proves it.
 * It is `applicable` only when the command already exists in the project's validation config, the workspace
 * commands are trusted, the same evidence was not already tried (cycle) and the attempt limit is not reached.
 * Nothing here approves, unblocks, widens scope or touches a protected path.
 */
function recoveryOptions(task: TaskRecord, facts: RecoveryFacts, ctx: ClassifyContext): RecoveryOption[] {
  const id = task.task_id;
  const options: RecoveryOption[] = [];
  const engineRun = (
    kind: RecoveryCase,
    target: string,
    checks: ReturnType<typeof failedChecks>,
    evidence: string[],
    executor: 'engine' | 'agent' = 'engine',
  ) => {
    const key = evidenceKey(kind, checks);
    const tried = facts.history.filter((h) => h.case === kind);
    const base = { case: kind, executor, check: target, key, attempts: tried.length, evidence };
    const declared = facts.declared_checks.includes(target);
    const status = (s: RecoveryStatus, reason: string, command: string | null = null): RecoveryOption => ({
      ...base,
      status: s,
      reason,
      command,
    });
    if (!declared) return status('not_applicable', 'check_not_declared');
    // The name comes from the repository's config and ends up in a command a person or agent may copy.
    if (!/^[A-Za-z0-9][\w.:-]{0,63}$/.test(target)) return status('not_applicable', 'check_name_unsafe');
    if (facts.trust !== 'trusted') return status('not_applicable', `trust_${facts.trust}`);
    if (tried.some((h) => h.key === key)) return status('cycle', 'no_new_evidence');
    if (tried.length >= MAX_RECOVERY_ATTEMPTS[kind]) return status('limit', 'attempt_limit');
    // Commands that may write files are never run by the engine: the agent runs them inside its claimed task,
    // so the scope, protected-path and secret gates of `submit` judge whatever they change.
    if (executor === 'agent')
      return {
        ...status('proposed', 'evidence_proved', `foker exec ${target}`),
        permissions_needed: 'agent' as const,
        estimated_cost: { tokens_estimate: 0, deterministic: true },
      };
    return status('applicable', 'evidence_proved', `foker exec ${target}`);
  };
  if (task.state === 'REJECTED' || task.state === 'RUNNING') {
    const failed = failedChecks(task);
    const stale = failed.filter((c) => /^generate-check$/.test(c.check));
    if (stale.length)
      options.push(
        engineRun(
          'regenerate_artifacts',
          'generate',
          stale,
          stale.map((c) => `check:${c.check}`),
          'agent',
        ),
      );
    const unbuilt = failed.filter((c) =>
      c.findings.some(
        (f) =>
          f.code === 'TS6305' || f.rule?.endsWith('TS6305') || /has not been built from source/.test(f.message ?? ''),
      ),
    );
    if (unbuilt.length)
      options.push(
        engineRun(
          'pending_build',
          'build',
          unbuilt,
          unbuilt.map((c) => `check:${c.check}`),
          'agent',
        ),
      );
    // Only a result without findings can be transient: a timeout or a kill by signal, never an assertion.
    const transient = failed.filter(
      (c) =>
        c.findings.every((f) => f.rule === GENERIC_CHECK_FINDING) &&
        (c.status === 'timeout' || c.exit_code === null || [137, 143].includes(c.exit_code)),
    );
    // Proposed, never run by the engine: a retried check may write files, and only the agent's submit judges them.
    for (const c of transient)
      options.push(
        engineRun('transient_retry', c.check, [c], [`check:${c.check}`, `exit:${c.exit_code ?? c.status}`], 'agent'),
      );
  }
  // The sealed evidence differs from the record: re-verification is read-only and needs no approval. It is
  // proposed once per task (journaled like any proposal): verifying again brings no new evidence.
  if (task.state === 'AWAITING_APPROVAL' && !ctx.enforced && ctx.evidenceMatches === false) {
    const key = evidenceKey('revalidate_evidence', []);
    const tried = facts.history.filter((h) => h.case === 'revalidate_evidence');
    const [status, reason]: [RecoveryStatus, string] =
      facts.trust !== 'trusted'
        ? ['not_applicable', `trust_${facts.trust}`]
        : tried.some((h) => h.key === key)
          ? ['cycle', 'no_new_evidence']
          : tried.length >= MAX_RECOVERY_ATTEMPTS.revalidate_evidence
            ? ['limit', 'attempt_limit']
            : ['proposed', 'evidence_mismatch'];
    options.push({
      case: 'revalidate_evidence',
      executor: 'agent',
      status,
      reason,
      command: status === 'proposed' ? `foker task verify ${id}` : null,
      key,
      attempts: tried.length,
      evidence: [`task:${id}#${task.state}`],
    });
  }
  if (facts.open_intents > 0)
    options.push({
      case: 'orphan_intent',
      executor: 'engine',
      status: 'applicable',
      reason: 'open_intent_in_journal',
      command: `foker task resolve ${id}`,
      key: hashCanonicalJson(JSON.stringify({ open: facts.open_intents })),
      attempts: facts.history.filter((h) => h.case === 'orphan_intent').length,
      evidence: [`journal:.foker/resolutions/${id}.jsonl`],
    });
  return options;
}

export function classifyBlockers(task: TaskRecord, ctx: ClassifyContext): Diagnosis {
  const ignored: { id: string; reason: string }[] = [];
  const valid: ApprovalGrant[] = [];
  for (const grant of [...ctx.grants].sort((a, b) => a.id.localeCompare(b.id))) {
    // A grant reserved for another planned item does not exist for this task.
    const why = grantInvalidity(grant, ctx) ?? (grantAppliesTo(grant, task) ? null : 'other_item');
    if (why) ignored.push({ id: grant.id, reason: why });
    else valid.push(grant);
  }
  let blockers: BlockerBase[] = [];
  let resolution: Resolution = 'none';
  let reason = 'no_blockers';
  let command: string | null = null;
  const id = task.task_id;
  switch (task.state) {
    case 'AWAITING_APPROVAL': {
      blockers = approvalBlockers(task, valid, ctx.approvalPaths ?? []);
      const limit = ctx.maxAutoApprovals ?? MAX_AUTO_APPROVALS;
      if (!blockers.length) {
        resolution = 'human';
        reason = 'no_findings';
      } else if (blockers.some((b) => b.authority !== 'grant')) {
        resolution = 'human';
        reason = 'human_approval_required';
      } else if (ctx.enforced) {
        resolution = 'human';
        reason = 'signature_required';
      } else if (ctx.evidenceMatches !== true) {
        resolution = 'human';
        reason = 'evidence_mismatch';
      } else if (ctx.autoApprovals >= limit) {
        resolution = 'human';
        reason = 'loop_limit';
      } else {
        resolution = 'auto';
        reason = 'all_covered_by_grants';
      }
      command = resolution === 'auto' ? `foker task resolve ${id}` : `foker task approve ${id}`;
      break;
    }
    case 'BLOCKED':
      blockers = blockedBlockers(task);
      resolution = 'human';
      reason = task.blocked_reason ?? 'blocked';
      command = `foker task unblock ${id}`;
      break;
    case 'REJECTED':
    case 'RUNNING': {
      const failed = (task.last_gates ?? []).filter((g) => g.status === 'fail');
      if (failed.length) {
        blockers = failed.map((g) => ({
          kind: `${g.gate}_failed`,
          risk: 'low' as const,
          reversible: true,
          authority: 'agent' as const,
          action: `Corrige los hallazgos de ${g.gate} (${g.findings.length}) y vuelve a enviar`,
        }));
        resolution = 'agent';
        reason = 'validation_failed';
      }
      command = `foker task submit ${id}`;
      break;
    }
    case 'VALIDATED':
    case 'APPROVED':
      resolution = 'agent';
      reason = 'commit_pending';
      command = `foker task commit ${id} --message "…"`;
      break;
    case 'FAILED':
      blockers = [
        {
          kind: 'attempts_exhausted',
          risk: 'medium',
          reversible: true,
          authority: 'human',
          action: 'Intentos agotados: replantea la tarea (cancela y abre otra)',
        },
      ];
      resolution = 'human';
      reason = 'attempts_exhausted';
      break;
    default:
      break;
  }
  const grants = resolution === 'auto' ? [...new Set(blockers.flatMap((b) => b.grants ?? []))].sort() : [];
  const recoveries = ctx.recovery ? recoveryOptions(task, ctx.recovery, ctx) : [];
  const recovery = recoveries.find((r) => r.status === 'applicable' || r.status === 'proposed') ?? null;
  const fingerprint = hashCanonicalJson(
    JSON.stringify({
      task: {
        id,
        state: task.state,
        attempt: task.attempt,
        blocked_reason: task.blocked_reason ?? null,
        gates: task.last_gates ?? [],
      },
      policy: ctx.policyHash,
      grants: valid.map((g) => g.digest),
      enforced: ctx.enforced,
      auto: ctx.autoApprovals,
      approval_paths: [...(ctx.approvalPaths ?? [])].sort(),
      evidence: ctx.evidenceMatches ?? null,
      // Added only when facts are supplied, so fingerprints of callers without recovery stay unchanged.
      ...(ctx.recovery
        ? {
            recovery: {
              trust: ctx.recovery.trust,
              declared: [...ctx.recovery.declared_checks].sort(),
              open: ctx.recovery.open_intents,
              history: ctx.recovery.history.map((h) => `${h.case}:${h.key}`).sort(),
            },
          }
        : {}),
    }),
  );
  const described = blockers.map((b) => describeBlocker(b, task));
  const failure_key = hashCanonicalJson(
    JSON.stringify({
      id,
      blocked_reason: task.blocked_reason ?? null,
      gates: withoutRunMetadata(task.last_gates ?? []),
      blockers: described.map((b) => [b.kind, b.root_cause, b.file ?? null]),
    }),
  );
  return {
    schema: 'foker.diagnosis/1',
    task_id: id,
    state: task.state,
    attempt: task.attempt,
    resolution,
    reason,
    blockers: described,
    grants,
    ignored_grants: ignored,
    command,
    recoveries,
    recovery,
    next_allowed_action: recovery?.command ?? (resolution === 'human' ? 'wait_for_human' : (command ?? 'none')),
    fingerprint,
    failure_key,
  };
}

/** Per-run metadata that changes on every execution without changing the cause. */
const RUN_METADATA = new Set(['duration_ms', 'log_ref', 'ref', 'started_at', 'finished_at', 'at', 'ts']);
function withoutRunMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutRunMetadata);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => !RUN_METADATA.has(k))
        .map(([k, v]) => [k, withoutRunMetadata(v)]),
    );
  return value;
}

export interface BundleProposalEntry {
  categories: GrantCategory[];
  paths: string[];
  ttl: string;
  max_uses: number;
  reason: string;
  risks: string;
  /** Pending tasks this entry approves (entries for pending approvals). */
  tasks: string[];
  /** The planned item this entry is reserved for (one entry per item, one use, bound by {@link GrantItem}). */
  item?: GrantItem;
}
/** Work planned but not started: its task will be begun with this description and limited to these paths. */
export interface PlannedWork {
  item_id: string;
  /** Declared scope (exact files only, or the item is left out). */
  paths: string[];
  /** Description its task will be begun with. */
  description: string;
}
export interface BundleProposal {
  entries: BundleProposalEntry[];
  /** Tasks that a bundle cannot unblock (a human-only blocker remains) and why. */
  excluded: { task_id: string; reason: string }[];
  /** Planned items left out (a glob scope, a path a grant may never cover, a full bundle) and why. */
  excluded_planned: { item_id: string; reason: string }[];
  /** ONE command that covers every compatible task, with exact paths (never `**`). */
  command: string;
}

const BUNDLE_RISKS: Record<GrantCategory, string> = {
  approval_path: 'Cambios en rutas que exigen aprobación sin revisión por tarea; reversibles con git.',
  dependency_change: 'Cambios en manifiestos y lockfiles sin revisión por tarea; reversibles con git.',
};
const PROPOSAL_TTL_DAYS = 7;
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Approval categories a change to `path` will need under `policy` (empty: none needed). Same rule as findings. */
function plannedCategories(path: string, policy: GrantPolicy): GrantCategory[] {
  const categories: GrantCategory[] = [];
  if (policy.approval_required.dependency_changes && DEPENDENCY_FILE.test(path)) categories.push('dependency_change');
  if (matchGlobs(path, policy.approval_required.paths)) categories.push('approval_path');
  return categories;
}
const GLOB_CHARS = /[*?[\]{}!]/;

/**
 * Groups the pending approvals that only need a grant into one bundle proposal (pure). A task joins only when
 * every one of its blockers is a grantable category on an exact, grantable file: otherwise a bundle would not
 * unblock it. Paths are the exact files found in the findings, so the proposal is never broader than the need.
 *
 * `planned` lets the person decide, in the same review, on work already planned but not started: an item joins
 * only with an exact-file scope (its task can write nothing else) whose every declared path is grantable. Each
 * item gets its own entry: its approval-requiring paths one by one, one use, reserved for the task begun for that
 * item with the same description and scope (another task changing the same paths cannot use it). Nothing is
 * proposed for planned work alone: only when a person is already asked about a pending approval.
 */
export function proposeBundle(
  diagnoses: Diagnosis[],
  policy: GrantPolicy,
  enforced: boolean,
  planned: PlannedWork[] = [],
): BundleProposal | null {
  if (enforced) return null;
  const excluded: BundleProposal['excluded'] = [];
  const excludedPlanned: BundleProposal['excluded_planned'] = [];
  const need = new Map<GrantCategory, { paths: Set<string>; tasks: Set<string> }>();
  for (const d of diagnoses) {
    if (d.state !== 'AWAITING_APPROVAL' || d.resolution === 'auto') continue;
    const blocked = d.blockers.filter((b) => b.authority !== 'grant');
    const unfit = d.blockers.find((b) => {
      if (!b.categories?.length || !b.file) return true;
      try {
        assertGrantablePath(b.file, policy);
        return false;
      } catch {
        return true;
      }
    });
    if (!blocked.length) continue;
    if (unfit) {
      excluded.push({ task_id: d.task_id, reason: `not_grantable:${unfit.kind}` });
      continue;
    }
    for (const b of d.blockers)
      for (const category of b.categories ?? []) {
        const entry = need.get(category) ?? { paths: new Set<string>(), tasks: new Set<string>() };
        entry.paths.add(b.file as string);
        entry.tasks.add(d.task_id);
        need.set(category, entry);
      }
  }
  if (!need.size) return null;
  const entries: BundleProposalEntry[] = [...need.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, e]) => ({
      categories: [category],
      paths: [...e.paths].sort(),
      ttl: `${PROPOSAL_TTL_DAYS}d`,
      // One approval per task, however many of its files share the category: no spare use.
      max_uses: e.tasks.size,
      reason: `Resolver aprobaciones pendientes: ${[...e.tasks].sort().join(', ')}`,
      risks: BUNDLE_RISKS[category],
      tasks: [...e.tasks].sort(),
    }));
  for (const item of planned) {
    if (!item.paths.length || item.paths.some((p) => GLOB_CHARS.test(p))) {
      excludedPlanned.push({ item_id: item.item_id, reason: 'scope_not_exact' });
      continue;
    }
    // Every declared path is checked, not only those needing approval: an item that may touch a protected or
    // secret path is never preauthorized, whatever else it touches.
    const unfit = item.paths.find((path) => {
      try {
        assertGrantablePath(path, policy);
        return false;
      } catch {
        return true;
      }
    });
    if (unfit) {
      excludedPlanned.push({ item_id: item.item_id, reason: `not_grantable:${unfit}` });
      continue;
    }
    const relevant = item.paths
      .map((path) => ({ path, categories: plannedCategories(path, policy) }))
      .filter((w) => w.categories.length);
    if (!relevant.length) continue;
    // A person reviews at most MAX_BUNDLE_ENTRIES lines: the rest waits for its own approval.
    if (entries.length >= MAX_BUNDLE_ENTRIES) {
      excludedPlanned.push({ item_id: item.item_id, reason: 'bundle_full' });
      continue;
    }
    const categories = [...new Set(relevant.flatMap((w) => w.categories))].sort() as GrantCategory[];
    entries.push({
      categories,
      paths: relevant.map((w) => w.path).sort(),
      ttl: `${PROPOSAL_TTL_DAYS}d`,
      // Reserved for the task begun for this item (same description and scope): one approval, no other task.
      max_uses: 1,
      reason: `Trabajo planificado ${item.item_id}: ${item.description}`.slice(0, 300),
      risks: categories.map((c) => BUNDLE_RISKS[c]).join(' '),
      tasks: [],
      item: itemBinding({ item_id: item.item_id, description: item.description, scope: item.paths }),
    });
  }
  // The command carries only what `approvals grant --bundle` reads (no task ids).
  const payload = JSON.stringify({ entries: entries.map(({ tasks: _t, ...entry }) => entry) });
  return {
    entries,
    excluded,
    excluded_planned: excludedPlanned,
    command: `foker approvals grant --bundle ${shellQuote(payload)}`,
  };
}
