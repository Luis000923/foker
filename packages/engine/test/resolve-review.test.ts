/**
 * Issue #24 · Regresiones de la revisión independiente (ADR-051): cobertura doble de dependencias en rutas
 * de aprobación, diagnóstico fail-closed, evidencia distinta del registro y globs sin prefijo literal.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_POLICY } from '@foker/policy';
import type { TaskRecord } from '@foker/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { type ApprovalGrant, classifyBlockers, GrantStore, grantDigest, policyHash } from '../src/resolve/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'resolve-review-'));
  dirs.push(d);
  return realpathSync(d);
};

const NOW = Date.parse('2026-12-19T12:00:00Z');
const repo = '/repo';
const hash = policyHash(DEFAULT_POLICY);

function grant(categories: ApprovalGrant['categories'], paths: string[]): ApprovalGrant {
  const body = {
    schema: 'foker.grant/1' as const,
    id: `grt_${'a'.repeat(20)}`,
    repo,
    categories,
    paths,
    policy_hash: hash,
    reason: 'test',
    created_by: 'cli:t',
    created_at: new Date(NOW - 1000).toISOString(),
    expires_at: new Date(NOW + 3_600_000).toISOString(),
    max_uses: null,
    uses: 0,
    revoked_at: null,
    commands_hash: 'cmd-hash',
  };
  return { ...body, digest: grantDigest(body) };
}

function task(gates: TaskRecord['last_gates']): TaskRecord {
  return {
    task_id: 'tsk_01MA7SRFRB63PGX151GQ6WESCR',
    state: 'AWAITING_APPROVAL',
    attempt: 1,
    last_gates: gates,
  } as unknown as TaskRecord;
}

const approval = (file: string) =>
  task([
    { gate: 'scope', status: 'pass', findings: [] },
    {
      gate: 'policy',
      status: 'approval_required',
      findings: [{ file, rule: 'policy/approval-required', message: 'Cambio requiere aprobación' }],
    },
  ]);

const ctx = (grants: ApprovalGrant[], extra: Partial<Parameters<typeof classifyBlockers>[1]> = {}) => ({
  repo,
  policyHash: hash,
  commandsHash: 'cmd-hash',
  now: NOW,
  grants,
  enforced: false,
  autoApprovals: 0,
  approvalPaths: ['config/**'],
  evidenceMatches: true,
  ...extra,
});

describe('revisión ADR-051', () => {
  it('un package.json en approval_required.paths exige dependency_change y approval_path', () => {
    const t = approval('config/package.json');
    const onlyDeps = classifyBlockers(t, ctx([grant(['dependency_change'], ['config/**'])]));
    expect(onlyDeps.resolution).toBe('human');
    expect(onlyDeps.blockers[0]?.categories).toEqual(['dependency_change', 'approval_path']);
    const both = classifyBlockers(t, ctx([grant(['dependency_change', 'approval_path'], ['config/**'])]));
    expect(both.resolution).toBe('auto');
  });

  it('gates inesperados o hallazgos desconocidos sin severidad → persona (fail-closed)', () => {
    const g = [grant(['approval_path'], ['docs/**'])];
    const failedGate = task([
      { gate: 'checks', status: 'fail', findings: [] },
      {
        gate: 'policy',
        status: 'approval_required',
        findings: [{ file: 'docs/a.md', rule: 'policy/approval-required', message: 'x' }],
      },
    ]);
    expect(classifyBlockers(failedGate, ctx(g)).resolution).toBe('human');
    const unknown = task([
      {
        gate: 'policy',
        status: 'approval_required',
        findings: [
          { file: 'docs/a.md', rule: 'policy/approval-required', message: 'x' },
          { rule: 'policy/algo-nuevo', message: 'sin severidad' },
        ],
      },
    ]);
    const d = classifyBlockers(unknown, ctx(g));
    expect(d.resolution).toBe('human');
    expect(d.blockers.map((b) => b.kind)).toContain('unexpected_finding');
    const empty = task([{ gate: 'policy', status: 'approval_required', findings: [] }]);
    expect(classifyBlockers(empty, ctx(g)).resolution).toBe('human');
  });

  it('avisos de dependencias (warning) son informativos; error → persona', () => {
    const g = [grant(['dependency_change'], ['package.json'])];
    const withSeverity = (severity: 'warning' | 'error') =>
      task([
        {
          gate: 'policy',
          status: 'approval_required',
          findings: [
            { file: 'package.json', rule: 'policy/approval-required', message: 'x' },
            { rule: 'dependency/report', severity, message: 'informe' },
          ],
        },
      ]);
    expect(classifyBlockers(withSeverity('warning'), ctx(g)).resolution).toBe('auto');
    expect(classifyBlockers(withSeverity('error'), ctx(g)).resolution).toBe('human');
  });

  it('registro distinto de la evidencia del ledger → evidence_mismatch', () => {
    const d = classifyBlockers(
      approval('docs/a.md'),
      ctx([grant(['approval_path'], ['docs/**'])], { evidenceMatches: false }),
    );
    expect([d.resolution, d.reason]).toEqual(['human', 'evidence_mismatch']);
  });

  it('globs sin primer segmento literal se rechazan', async () => {
    const root = temp();
    const store = new GrantStore(temp());
    const base = {
      root,
      categories: ['approval_path' as const],
      reason: 'x',
      ttlMs: 3_600_000,
      createdBy: 'cli:t',
      policy: DEFAULT_POLICY,
      origin: 'cli' as const,
    };
    for (const path of ['**/*.json', '*/**', 'src*/**', '{a,b}/**', '**'])
      await expect(store.create({ ...base, paths: [path] }), path).rejects.toThrow(/amplia|protegida/);
    await expect(store.create({ ...base, paths: ['docs/**'] })).resolves.toMatchObject({ paths: ['docs/**'] });
  });
});
