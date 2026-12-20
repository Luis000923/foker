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
import { type ApprovalGrant, type GrantCategory, grantCovers, grantInvalidity } from './grants.js';

export type Risk = 'low' | 'medium' | 'high' | 'critical';
export type Authority = 'agent' | 'grant' | 'human';
export type Resolution = 'none' | 'agent' | 'auto' | 'human';

export interface Blocker {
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
  /** BLAKE3 de las entradas que deciden el diagnóstico: reproducible y comparable entre ejecuciones. */
  fingerprint: string;
}

export interface ClassifyContext {
  repo: string;
  policyHash: string;
  now: number;
  grants: ApprovalGrant[];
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
}

/** Límite de aprobaciones automáticas por tarea: más indica un ciclo invalidar → revalidar → aprobar. */
export const MAX_AUTO_APPROVALS = 3;
const DEPENDENCY_FILE = /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/;

const BLOCKED_REASONS: Record<string, Omit<Blocker, 'action'> & { action: (id: string) => string }> = {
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

function approvalBlockers(task: TaskRecord, valid: ApprovalGrant[], approvalPaths: string[]): Blocker[] {
  const blockers: Blocker[] = [];
  const human = (kind: string, action: string, file?: string, risk: Risk = 'high'): Blocker => ({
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

function blockedBlockers(task: TaskRecord): Blocker[] {
  const reason = task.blocked_reason ?? 'BLOCKED';
  const blockers: Blocker[] = [];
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
      else if (finding.rule?.startsWith('secret/'))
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

export function classifyBlockers(task: TaskRecord, ctx: ClassifyContext): Diagnosis {
  const ignored: { id: string; reason: string }[] = [];
  const valid: ApprovalGrant[] = [];
  for (const grant of [...ctx.grants].sort((a, b) => a.id.localeCompare(b.id))) {
    const why = grantInvalidity(grant, ctx);
    if (why) ignored.push({ id: grant.id, reason: why });
    else valid.push(grant);
  }
  let blockers: Blocker[] = [];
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
    }),
  );
  return {
    schema: 'foker.diagnosis/1',
    task_id: id,
    state: task.state,
    attempt: task.attempt,
    resolution,
    reason,
    blockers,
    grants,
    ignored_grants: ignored,
    command,
    fingerprint,
  };
}
