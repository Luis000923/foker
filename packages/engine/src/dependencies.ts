/**
 * Integración del subsistema `dependency-security` (FKR-DEP-*) en el motor: check integrado, gate de
 * aprobación de dependencias y auditoría para CLI/MCP. Separado de `static-security` (FKR-SEC-*).
 */
import { FokerError } from '@foker/core';
import { auditDependencies, type CheckDependenciesOptions, type DependencyAudit, isBlocking } from '@foker/policy';
import {
  type CheckResult,
  type DependencyAuditReport,
  type DependencyFinding,
  type DependencySecurityPolicy,
  type Finding,
  resolveDependencyPolicy,
} from '@foker/schemas';
import { gitRead } from './git.js';
import { pathInScope } from './scope.js';

const MAX_DIFF_FINDINGS = 50;

/** Hallazgo FKR-DEP → hallazgo de gate (error si bloquea con el umbral de la política). */
export function toGateFinding(finding: DependencyFinding, failOn: DependencyAuditReport['fail_on']): Finding {
  const blocking = isBlocking(finding, failOn ?? 'high');
  return {
    rule: `dependency/${finding.ruleId}`,
    code: finding.ruleId,
    severity: blocking ? 'error' : 'warning',
    ...(finding.file ? { file: finding.file } : {}),
    message:
      `[${finding.severity}${finding.waived ? `, waiver ${finding.waiverId}` : ''}] ${finding.message} ${finding.remediation}`.trim(),
  };
}

export function summarize(report: DependencyAuditReport): string {
  const s = report.summary;
  return `Dependency Security (FKR-DEP, modo ${report.mode}): ${report.status}; ${s.packages} paquetes, +${s.added} ~${s.updated} -${s.removed}; ${s.findings} hallazgos (${s.blocking} bloqueantes, ${s.waived} con waiver).`;
}

/** Check integrado `builtin: dependency-security`: auditoría completa del lockfile actual. */
export async function runDependencyCheck(
  root: string,
  name: string,
  policy: DependencySecurityPolicy | undefined,
): Promise<CheckResult> {
  const started = Date.now();
  const { report } = await auditDependencies(root, policy ? { policy } : {});
  const failed = report.status === 'FAIL';
  return {
    check: name,
    status: failed ? 'fail' : 'pass',
    exit_code: failed ? 1 : 0,
    duration_ms: Date.now() - started,
    findings: report.findings.filter((f) => f.severity !== 'info').map((f) => toGateFinding(f, report.fail_on)),
    output_tail: summarize(report),
  };
}

/** Línea de evidencia para la persona que aprueba: qué cambió y con qué propiedades. */
function describe(entry: DependencyAuditReport['diff'][number]): string {
  const version =
    entry.changeType === 'updated'
      ? `${entry.fromVersion} → ${entry.toVersion}`
      : (entry.toVersion ?? entry.fromVersion ?? '?');
  const parts = [
    `${entry.changeType === 'added' ? 'añadido' : entry.changeType === 'updated' ? 'actualizado' : 'eliminado'} ${entry.name}@${version}${entry.direct ? ' (directa)' : ''}`,
  ];
  if (entry.changeType !== 'removed') {
    parts.push(`licencia ${entry.license ?? 'desconocida'}`);
    parts.push(entry.integrity ? `integridad ${entry.integrity.split('-')[0]}` : 'sin integridad');
    parts.push(
      entry.hasLifecycleScripts
        ? `scripts de instalación: ${(entry.lifecycleScripts ?? []).join(', ')}`
        : 'sin scripts de instalación',
    );
    if (entry.resolvedUrl) parts.push(`origen ${entry.resolvedUrl.replace(/[?#].*$/, '')}`);
  }
  return parts.join(' · ');
}

/**
 * Gate de `approval_required.dependency_changes`: analiza el delta frente a la línea base de la tarea.
 * Hallazgos ≥ fail_on sin waiver vigente bloquean de forma determinista; el resto se adjunta como evidencia.
 */
export async function dependencyGateFindings(
  root: string,
  policy: DependencySecurityPolicy | undefined,
  baseline: (path: string) => Promise<string | null>,
): Promise<{ blocking: boolean; findings: Finding[]; report: DependencyAuditReport | null }> {
  if (!resolveDependencyPolicy(policy).enabled) return { blocking: false, findings: [], report: null };
  const { report } = await auditDependencies(root, { ...(policy ? { policy } : {}), baseline });
  const findings: Finding[] = [
    { rule: 'dependency/report', severity: report.status === 'FAIL' ? 'error' : 'warning', message: summarize(report) },
    ...report.diff.slice(0, MAX_DIFF_FINDINGS).map((entry) => ({
      rule: 'dependency/diff',
      severity: 'warning' as const,
      ...(report.lockfiles?.[0] ? { file: report.lockfiles[0] } : {}),
      message: describe(entry),
    })),
    ...(report.diff.length > MAX_DIFF_FINDINGS
      ? [
          {
            rule: 'dependency/diff',
            severity: 'warning' as const,
            message: `y ${report.diff.length - MAX_DIFF_FINDINGS} cambios más`,
          },
        ]
      : []),
    ...report.findings.filter((f) => f.severity !== 'info').map((f) => toGateFinding(f, report.fail_on)),
  ];
  return { blocking: report.status === 'FAIL', findings, report };
}

const SAFE_REF = /^(?!-)[A-Za-z0-9._/@^~{}-]{1,200}$/;

/** Auditoría para `foker check-deps` y `foker_check_deps`; `diffBase` audita solo el delta frente a un ref de git. */
export async function checkDependenciesInRepo(
  root: string,
  options: Omit<CheckDependenciesOptions, 'baseline'> & { diffBase?: string },
): Promise<DependencyAudit> {
  const { diffBase, ...rest } = options;
  if (diffBase === undefined) return auditDependencies(root, rest);
  if (!SAFE_REF.test(diffBase) || diffBase.includes('..'))
    throw new FokerError('FKR-INP-001', `Ref de git inválido: ${diffBase}`);
  const resolved = (await gitRead(root, ['rev-parse', '--verify', '--quiet', `${diffBase}^{commit}`]))?.trim();
  if (!resolved) throw new FokerError('FKR-INP-001', `Ref de git inexistente: ${diffBase}`);
  return auditDependencies(root, {
    ...rest,
    baseline: async (path) => gitRead(root, ['show', `${resolved}:./${path}`]),
  });
}

const DEPENDENCY_MANIFEST = /(^|\/)package\.json$/;
const LOCKFILE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/;

export interface DependencyRequirements {
  /** Dependency files of the repository the task scope may change. */
  files: string[];
  /** A person (or a grant) must approve a dependency change (`approval_required.dependency_changes`). */
  approval_required: boolean;
  /** Lockfiles of the repository outside the scope: a manifest change could not update them (FKR-DEP-001). */
  lockfiles_outside_scope: string[];
  /** Blocking dependency findings already present today (rule and file), with whether the file is in scope. */
  existing_blocking: { rule: string; file: string | null; in_scope: boolean; count?: number }[];
}

/**
 * What a dependency change in `scope` will need, before any file is edited (read-only: lists tracked files and
 * runs the offline dependency audit on the current tree; never writes, never runs package managers). Null when
 * the scope cannot touch a dependency file. The submit gates still decide: this only tells the agent early.
 */
export async function dependencyRequirements(
  root: string,
  scope: string[],
  policy: { approval_required: { dependency_changes: boolean }; dependency_security?: DependencySecurityPolicy },
): Promise<DependencyRequirements | null> {
  const tracked = ((await gitRead(root, ['ls-files', '-z'])) ?? '').split('\0').filter(Boolean);
  const inScope = (path: string) => pathInScope(path, scope);
  const deps = tracked.filter((p) => (DEPENDENCY_MANIFEST.test(p) || LOCKFILE.test(p)) && inScope(p));
  // A scope naming a manifest that does not exist yet can still create it.
  for (const path of scope)
    if (!path.startsWith('!') && DEPENDENCY_MANIFEST.test(path) && !deps.includes(path)) deps.push(path);
  if (!deps.length) return null;
  // Outside lockfiles matter only when the manifest can change; a lockfile-only scope still changes dependencies.
  const lockfilesOutside = deps.some((p) => DEPENDENCY_MANIFEST.test(p))
    ? tracked.filter((p) => LOCKFILE.test(p) && !inScope(p))
    : [];
  let existing: DependencyRequirements['existing_blocking'] = [];
  if (resolveDependencyPolicy(policy.dependency_security).enabled) {
    try {
      const { report } = await auditDependencies(
        root,
        policy.dependency_security ? { policy: policy.dependency_security } : {},
      );
      // One line for each rule and file: the same rule in forty packages of a lockfile is one thing to solve.
      const seen = new Map<string, DependencyRequirements['existing_blocking'][number]>();
      const all = report.findings
        .filter((f) => isBlocking(f, report.fail_on ?? 'high'))
        .map((f) => ({ rule: f.ruleId, file: f.file ?? null, in_scope: f.file ? inScope(f.file) : false }));
      for (const f of all) {
        const key = `${f.rule}\0${f.file}`;
        const known = seen.get(key);
        if (known) known.count = (known.count ?? 1) + 1;
        else seen.set(key, f);
      }
      existing = [...seen.values()];
    } catch {
      // The audit is advisory here: the submit gate runs it again and decides.
    }
  }
  return {
    files: deps.sort(),
    approval_required: policy.approval_required.dependency_changes,
    lockfiles_outside_scope: lockfilesOutside.sort(),
    existing_blocking: existing,
  };
}
