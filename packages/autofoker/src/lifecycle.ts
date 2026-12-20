import { constants } from 'node:fs';
import { type FileHandle, open, readdir, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { checkDependenciesInRepo, checkSecurity, scanSecretText, validateProfile } from '@foker/engine';
import type { AutofokerFinding, AutofokerItem } from '@foker/schemas';
import { readHandleBounded } from './fs-bounded.js';
import { type AgentFloors, DEFAULT_FLOORS, finalize } from './planner.js';
import { PATHS, StateStore } from './store.js';
import { computePhase } from './workflow.js';

/**
 * Lifecycle Agent, parte determinista (ADR-043 §10): ejecuta los controles existentes de Foker,
 * clasifica hallazgos, crea tareas de corrección `Fxx` y verifica su resolución en la siguiente
 * auditoría. El juicio LLM del Security Agent es consultivo y no sustituye estos controles.
 */

const SKIP = new Set(['node_modules', '.git', '.next', '.foker', 'dist', 'build', 'coverage', 'target', '.turbo']);
const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 20_000;
/** Máximo de tareas de corrección nuevas por auditoría: evita inundar el backlog. */
export const MAX_NEW_FIXES = 20;

export type Finding = Omit<AutofokerFinding, 'resolved'> & { rule: string };

/**
 * Reads a regular file through a single descriptor so the size check and the read cannot diverge.
 * Returns `undefined` when the file is missing, is not a regular file or exceeds `max` bytes.
 */
async function readBounded(path: string, max: number): Promise<Buffer | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A link swapped in after listing (ELOOP) is skipped like any other non-regular file.
    if (code === 'ENOENT' || code === 'ELOOP') return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > max) return undefined;
    return (await readHandleBounded(handle, max)) ?? undefined;
  } finally {
    await handle.close();
  }
}

/** Archivos de texto del proyecto (sin seguir enlaces ni entrar en dependencias o artefactos). */
async function textFiles(root: string): Promise<{ path: string; content: string }[]> {
  const base = await realpath(root);
  const out: { path: string; content: string }[] = [];
  const walk = async (dir: string) => {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_FILES) return;
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name)) await walk(path);
      } else if (entry.isFile()) {
        const buffer = await readBounded(path, MAX_BYTES);
        if (!buffer || buffer.includes(0)) continue;
        out.push({ path: relative(base, path).split(sep).join('/'), content: buffer.toString('utf8') });
      }
    }
  };
  await walk(base);
  return out;
}

export interface AuditOptions {
  /** Ejecuta además el perfil `default` (typecheck, lint, test); exige workspace confiado. */
  checks?: boolean;
  trustBaseDir?: string;
  clock?: () => number;
  floors?: AgentFloors;
}

export interface AuditReport {
  at: string;
  findings: Finding[];
  blocking: number;
  skipped: string[];
  created: string[];
  resolved: string[];
  reopened: string[];
  report_path: string;
}

const AGENT_FOR: Record<Finding['source'], { agent: string; kind: AutofokerItem['kind']; skills: string[] }> = {
  secrets: { agent: 'foker-security', kind: 'security', skills: ['secrets-management', 'vulnerability-remediation'] },
  security: { agent: 'foker-security', kind: 'security', skills: ['secure-coding', 'vulnerability-remediation'] },
  dependencies: { agent: 'foker-lifecycle', kind: 'fix', skills: ['dependency-audit'] },
  checks: { agent: 'foker-qa', kind: 'fix', skills: ['debugging', 'regression-testing'] },
};

/** Ejecuta los controles y devuelve hallazgos normalizados, sin tocar el estado. */
export async function collectFindings(
  root: string,
  options: AuditOptions = {},
): Promise<{ findings: Finding[]; skipped: string[] }> {
  const findings: Finding[] = [];
  const skipped: string[] = [];
  for (const file of await textFiles(root)) {
    for (const f of scanSecretText(file.content, { file: file.path }))
      findings.push({
        key: `secrets:${f.rule ?? 'secret'}:${file.path}`,
        source: 'secrets',
        rule: f.rule ?? 'secret',
        severity: 'critical',
        message: f.message,
        file: file.path,
      });
  }
  for (const f of (await checkSecurity(root)).findings)
    findings.push({
      key: `security:${f.rule ?? 'rule'}:${f.file ?? ''}`,
      source: 'security',
      rule: f.rule ?? 'rule',
      severity: f.severity === 'error' ? 'high' : 'medium',
      message: f.message,
      file: f.file ?? null,
    });
  try {
    const { report } = await checkDependenciesInRepo(root, { mode: 'offline' });
    for (const f of report.findings) {
      if (f.waived || f.severity === 'info') continue;
      findings.push({
        key: `dependencies:${f.ruleId}:${f.packageName ?? f.file ?? ''}`,
        source: 'dependencies',
        rule: f.ruleId,
        severity: f.severity,
        message: f.message,
        file: f.file ?? null,
      });
    }
  } catch (error) {
    skipped.push(`dependencias: ${(error as Error).message}`);
  }
  if (options.checks) {
    try {
      const result = await validateProfile(root, {
        profile: 'default',
        ...(options.trustBaseDir ? { trustBaseDir: options.trustBaseDir } : {}),
      });
      for (const check of result.checks ?? [])
        if (check.status === 'fail' || check.status === 'timeout')
          findings.push({
            key: `checks:${check.check}:`,
            source: 'checks',
            rule: check.check,
            severity: 'high',
            message: `${check.check}: ${check.status}`,
            file: null,
          });
    } catch (error) {
      skipped.push(`checks: ${(error as Error).message}`);
    }
  }
  // Un hallazgo por clave: el mismo problema en el mismo archivo es una sola corrección.
  const unique = new Map<string, Finding>();
  for (const f of findings) if (!unique.has(f.key)) unique.set(f.key, { ...f, message: f.message.slice(0, 500) });
  return { findings: [...unique.values()].sort((a, b) => (a.key < b.key ? -1 : 1)), skipped };
}

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;

function nextFixId(items: AutofokerItem[]): string {
  const max = items.filter((i) => /^F\d+$/.test(i.id)).reduce((m, i) => Math.max(m, Number(i.id.slice(1))), 0);
  return `F${String(max + 1).padStart(2, '0')}`;
}

/** Auditoría completa: hallazgos → tareas Fxx; verifica resoluciones y reabre las que siguen presentes. */
export async function audit(root: string, options: AuditOptions = {}): Promise<AuditReport> {
  const { findings, skipped } = await collectFindings(root, options);
  const store = new StateStore(root, options.clock);
  const floors = options.floors ?? DEFAULT_FLOORS;
  const present = new Set(findings.map((f) => f.key));
  return store.update(async (state) => {
    const created: string[] = [];
    const resolved: string[] = [];
    const reopened: string[] = [];
    for (const item of state.items.filter((i) => i.origin === 'audit' && i.finding)) {
      const finding = item.finding as AutofokerFinding;
      if (!present.has(finding.key)) {
        if (!finding.resolved) resolved.push(item.id);
        finding.resolved = true;
      } else if (item.status === 'done') {
        // La tarea pasó sus gates pero el control sigue detectando el problema: no está resuelto.
        finding.resolved = false;
        item.status = 'pending';
        item.task_id = null;
        item.escalations += 1;
        item.blocked_reason = 'La auditoría sigue detectando el hallazgo tras COMPLETED';
        reopened.push(item.id);
        await store.event('item.reopened', { id: item.id, reason: 'audit' });
      }
    }
    const tracked = new Set(state.items.flatMap((i) => (i.finding ? [i.finding.key] : [])));
    const fresh = findings
      .filter((f) => !tracked.has(f.key) && f.severity !== 'low')
      .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (a.key < b.key ? -1 : 1))
      .slice(0, MAX_NEW_FIXES);
    for (const f of fresh) {
      const owner = AGENT_FOR[f.source];
      const id = nextFixId(state.items);
      const scope =
        f.source === 'dependencies'
          ? ['package.json', '**/package.json', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']
          : f.file
            ? [f.file, f.file.replace(/(\.[cm]?[jt]sx?)$/, '.test$1')]
            : ['**/*.ts', '**/*.tsx', '**/*.js'];
      const item = finalize(
        {
          id,
          title: `Corregir ${f.severity}: ${f.rule}${f.file ? ` en ${f.file}` : ''}`.slice(0, 200),
          agent: owner.agent,
          kind: owner.kind,
          scope: [...new Set(scope)],
          deps: [],
          spec: ['security'],
          skills: owner.skills,
          tests: [
            `La auditoría ya no detecta ${f.key}`,
            'Prueba de regresión que falla con el defecto y pasa con la corrección',
          ],
          priority: f.severity === 'critical' ? 0 : 1,
          origin: 'audit',
        },
        floors,
      );
      item.finding = {
        key: f.key,
        source: f.source,
        severity: f.severity,
        message: f.message,
        file: f.file ?? null,
        resolved: false,
      };
      state.items.push(item);
      created.push(id);
      await store.event('item.added', { id, finding: f.key, severity: f.severity });
    }
    state.phase = computePhase(state.items);
    const at = store.now();
    const reportPath = `${PATHS.audits}/${at.replace(/[:.]/g, '-')}.json`;
    const blocking = findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length;
    const report: AuditReport = {
      at,
      findings,
      blocking,
      skipped,
      created,
      resolved,
      reopened,
      report_path: reportPath,
    };
    await store.append(reportPath, report as unknown as Record<string, unknown>);
    await store.event('audit.recorded', {
      report: reportPath,
      findings: findings.length,
      blocking,
      created,
      resolved,
      reopened,
    });
    return report;
  });
}
