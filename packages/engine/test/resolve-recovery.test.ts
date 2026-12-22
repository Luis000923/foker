/**
 * Issue #24 phase 2 · Recovery catalog of the deterministic engine. Pure classification cases use hand-built
 * records; execution cases use a real repository, a real TaskStore and declared checks (all in temporaries).
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TaskRecord } from '@foker/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust } from '../src/authz/trust.js';
import {
  classifyBlockers,
  diagnoseTask,
  itemBinding,
  MAX_RECOVERY_ATTEMPTS,
  proposeBundle,
  type RecoveryFacts,
  resolutionHistory,
  resolveTask,
} from '../src/resolve/index.js';
import { TaskStore } from '../src/tasks/index.js';
import { submitTask } from '../src/tasks/transaction.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const ID = 'tsk_01HZZZZZZZZZZZZZZZZZZZZZZZ';
const task = (over: Partial<TaskRecord>): TaskRecord =>
  ({
    schema_version: 1,
    task_id: ID,
    state: 'REJECTED',
    description: 'x',
    scope: { paths: ['**'] },
    profile: 'default',
    attempt: 1,
    max_attempts: 3,
    approvals: [],
    last_gates: [],
    ...over,
  }) as unknown as TaskRecord;
const failedGate = (check: string, extra: Record<string, unknown> = {}) =>
  ({
    gate: 'checks',
    status: 'fail',
    findings: [],
    checks: [{ check, status: 'fail', exit_code: 1, duration_ms: 1, findings: [], output_tail: '', ...extra }],
  }) as unknown as TaskRecord['last_gates'][number];
const ctx = (recovery?: Partial<RecoveryFacts>, extra: Record<string, unknown> = {}) => ({
  repo: '/r',
  policyHash: 'p',
  now: 1,
  grants: [],
  enforced: false,
  autoApprovals: 0,
  recovery: {
    trust: 'trusted',
    declared_checks: ['generate', 'build', 'flaky'],
    open_intents: 0,
    history: [],
    ...recovery,
  },
  ...extra,
});

describe('recovery catalog: classification (pure)', () => {
  it('every blocker carries the phase-2 fields', () => {
    const d = classifyBlockers(task({ state: 'REJECTED', last_gates: [failedGate('content')] }), ctx());
    const [b] = d.blockers;
    expect(b).toMatchObject({
      root_cause: 'validation_failed',
      permissions_needed: 'agent',
      next_allowed_action: `foker task submit ${ID}`,
      estimated_cost: { deterministic: false },
    });
    expect(b?.evidence).toContain('gate:checks');
    expect(b?.safe_alternatives).toEqual(['fix_findings']);
    expect(d.recoveries).toEqual([]);
  });

  it('regenerate_artifacts needs a failing generate-check AND a declared generate check', () => {
    const t = task({ last_gates: [failedGate('generate-check')] });
    const ok = classifyBlockers(t, ctx());
    expect(ok.recovery).toMatchObject({
      case: 'regenerate_artifacts',
      executor: 'agent',
      status: 'proposed',
      permissions_needed: 'agent',
      estimated_cost: { tokens_estimate: 0, deterministic: true },
      command: 'foker exec generate',
    });
    expect(ok.next_allowed_action).toBe('foker exec generate');
    const undeclared = classifyBlockers(t, ctx({ declared_checks: ['build'] }));
    expect(undeclared.recovery).toBeNull();
    expect(undeclared.recoveries[0]).toMatchObject({
      status: 'not_applicable',
      reason: 'check_not_declared',
      command: null,
    });
  });

  it('pending_build only on TS6305 and a declared build check', () => {
    const t = task({
      last_gates: [failedGate('types', { findings: [{ rule: 'tsc/TS6305', code: 'TS6305', message: 'x' }] })],
    });
    expect(classifyBlockers(t, ctx()).recovery).toMatchObject({ case: 'pending_build', command: 'foker exec build' });
    const other = task({ last_gates: [failedGate('types', { findings: [{ rule: 'tsc/TS2322', code: 'TS2322' }] })] });
    expect(classifyBlockers(other, ctx()).recoveries).toEqual([]);
  });

  it('transient_retry only for a signal/timeout with no findings; an assertion is never retried', () => {
    const killed = task({ last_gates: [failedGate('flaky', { exit_code: null })] });
    expect(classifyBlockers(killed, ctx()).recovery).toMatchObject({ case: 'transient_retry', check: 'flaky' });
    const assertion = task({ last_gates: [failedGate('flaky', { exit_code: 1 })] });
    expect(classifyBlockers(assertion, ctx()).recoveries).toEqual([]);
    const withFinding = task({ last_gates: [failedGate('flaky', { exit_code: null, findings: [{ rule: 'x/y' }] })] });
    expect(classifyBlockers(withFinding, ctx()).recoveries).toEqual([]);
    // A declared check whose name is not shell-safe is never put into a command.
    const name = 'flaky; touch pwned';
    const hostile = classifyBlockers(
      task({ last_gates: [failedGate(name, { exit_code: null })] }),
      ctx({ declared_checks: [name] }),
    );
    expect(hostile.recovery).toBeNull();
    expect(hostile.recoveries[0]).toMatchObject({
      status: 'not_applicable',
      reason: 'check_name_unsafe',
      command: null,
    });
  });

  it('trust missing -> not applicable, no command', () => {
    const t = task({ last_gates: [failedGate('generate-check')] });
    for (const trust of ['missing', 'commands_changed', 'binding_changed'])
      expect(classifyBlockers(t, ctx({ trust })).recoveries[0]).toMatchObject({
        status: 'not_applicable',
        reason: `trust_${trust}`,
        command: null,
      });
    expect(classifyBlockers(t, ctx({ trust: 'missing' })).next_allowed_action).toBe(`foker task submit ${ID}`);
  });

  it('same evidence already tried -> cycle (stop); attempt limit -> limit', () => {
    const t = task({ last_gates: [failedGate('generate-check')] });
    const key = classifyBlockers(t, ctx()).recoveries[0]?.key as string;
    const cycle = classifyBlockers(t, ctx({ history: [{ case: 'regenerate_artifacts', key }] }));
    expect(cycle.recovery).toBeNull();
    expect(cycle.recoveries[0]).toMatchObject({ status: 'cycle', reason: 'no_new_evidence' });
    const history = Array.from({ length: MAX_RECOVERY_ATTEMPTS.regenerate_artifacts }, (_, i) => ({
      case: 'regenerate_artifacts' as const,
      key: `other-${i}`,
    }));
    const limit = classifyBlockers(t, ctx({ history }));
    expect(limit.recoveries[0]).toMatchObject({ status: 'limit', reason: 'attempt_limit' });
  });

  it('is idempotent: same inputs -> same decision and fingerprint; facts change the fingerprint', () => {
    const t = task({ last_gates: [failedGate('generate-check')] });
    const a = classifyBlockers(t, ctx());
    expect(JSON.stringify(classifyBlockers(t, ctx()))).toBe(JSON.stringify(a));
    expect(classifyBlockers(t, ctx({ trust: 'missing' })).fingerprint).not.toBe(a.fingerprint);
    // Without recovery facts the fingerprint carries no recovery section.
    const { recovery: _r, ...bare } = ctx();
    expect(classifyBlockers(t, bare).recoveries).toEqual([]);
  });

  it('BLOCKED is never recovered: human, wait_for_human, even with applicable facts', () => {
    const t = task({ state: 'BLOCKED', blocked_reason: 'FKR-POL-010', last_gates: [failedGate('generate-check')] });
    const d = classifyBlockers(t, ctx());
    expect(d.resolution).toBe('human');
    expect(d.recoveries).toEqual([]);
    expect(d.next_allowed_action).toBe('wait_for_human');
    expect(d.blockers[0]).toMatchObject({ kind: 'trust_missing', next_allowed_action: 'wait_for_human' });
  });

  it('UNKNOWN keeps the block', () => {
    const d = classifyBlockers(task({ state: 'BLOCKED', blocked_reason: 'something_new' }), ctx());
    expect(d.resolution).toBe('human');
    expect(d.blockers[0]).toMatchObject({
      kind: 'unknown_block',
      root_cause: 'unknown',
      permissions_needed: 'human',
      next_allowed_action: 'wait_for_human',
      safe_alternatives: [],
    });
  });

  it('enforced: grants never approve and revalidation is not proposed', () => {
    const t = task({
      state: 'AWAITING_APPROVAL',
      last_gates: [
        {
          gate: 'policy',
          status: 'approval_required',
          findings: [{ rule: 'policy/approval-required', file: 'docs/a.md', message: 'm' }],
        },
      ] as unknown as TaskRecord['last_gates'],
    });
    const d = classifyBlockers(t, ctx({}, { enforced: true, evidenceMatches: false, approvalPaths: ['docs/**'] }));
    expect(d.resolution).toBe('human');
    expect(d.recoveries).toEqual([]);
    expect(d.next_allowed_action).toBe('wait_for_human');
  });

  it('revalidate_evidence is proposed once: a repeated mismatch is a cycle, never an endless proposal', () => {
    const t = task({
      state: 'AWAITING_APPROVAL',
      last_gates: [
        {
          gate: 'policy',
          status: 'approval_required',
          findings: [{ rule: 'policy/approval-required', file: 'docs/a.md', message: 'm' }],
        },
      ] as unknown as TaskRecord['last_gates'],
    });
    const extra = { evidenceMatches: false, approvalPaths: ['docs/**'] };
    const first = classifyBlockers(t, ctx({}, extra));
    expect(first.recovery).toMatchObject({
      case: 'revalidate_evidence',
      status: 'proposed',
      command: `foker task verify ${ID}`,
      attempts: 0,
    });
    expect(first.resolution).toBe('human');
    const key = first.recovery?.key as string;
    const again = classifyBlockers(t, ctx({ history: [{ case: 'revalidate_evidence', key }] }, extra));
    expect(again.recovery).toBeNull();
    expect(again.recoveries[0]).toMatchObject({ status: 'cycle', command: null, attempts: 1 });
  });

  it('a bundle may also list planned work: one entry per item, bound to it, one use, never on its own', () => {
    const policy = {
      approval_required: { paths: ['docs/**'], dependency_changes: true, file_deletions_outside_scope: true },
      protected_paths: ['.env'],
      secret_globs: ['**/*.pem'],
    };
    const pending = classifyBlockers(
      task({
        state: 'AWAITING_APPROVAL',
        last_gates: [
          {
            gate: 'policy',
            status: 'approval_required',
            findings: [{ rule: 'policy/approval-required', file: 'docs/a.md', message: 'm' }],
          },
        ] as unknown as TaskRecord['last_gates'],
      }),
      ctx({}, { approvalPaths: ['docs/**'] }),
    );
    const work = (item_id: string, paths: string[]) => ({ item_id, paths, description: `${item_id}: work` });
    const planned = [
      work('P1', ['docs/c.md', 'src/c.ts']),
      work('P2', ['docs/**']),
      work('P3', ['docs/key.pem']),
      work('P4', ['src/a.ts']),
      work('P5', ['package.json', 'pnpm-lock.yaml']),
      work('P6', ['docs/z.md', '.env']),
    ];
    const p = proposeBundle([pending], policy as never, false, planned);
    // The pending task keeps its own entry; planned items never widen it.
    expect(p?.entries[0]).toMatchObject({
      categories: ['approval_path'],
      paths: ['docs/a.md'],
      max_uses: 1,
      tasks: [ID],
    });
    expect(p?.entries[0]?.item).toBeUndefined();
    // One entry per planned item: only its approval-requiring paths, one use, bound to item, description and scope.
    expect(p?.entries[1]).toMatchObject({
      categories: ['approval_path'],
      paths: ['docs/c.md'],
      max_uses: 1,
      tasks: [],
      // The whole declared scope is bound (order-independent), not only the listed paths.
      item: itemBinding({ item_id: 'P1', description: 'P1: work', scope: ['src/c.ts', 'docs/c.md'] }),
    });
    expect(p?.entries[2]).toMatchObject({
      categories: ['dependency_change'],
      paths: ['package.json', 'pnpm-lock.yaml'],
      max_uses: 1,
      item: { id: 'P5' },
    });
    expect(p?.entries).toHaveLength(3);
    expect(p?.excluded_planned).toEqual([
      { item_id: 'P2', reason: 'scope_not_exact' },
      { item_id: 'P3', reason: 'not_grantable:docs/key.pem' },
      // A protected path that needs no approval still excludes the whole item.
      { item_id: 'P6', reason: 'not_grantable:.env' },
    ]);
    // The command carries the exact paths, one use and the item binding of each planned entry.
    expect(p?.command).toContain('"item":{"id":"P1"');
    expect(p?.command).toContain('Trabajo planificado P1');
    expect(p?.command).not.toContain('"tasks"');
    // Planned work alone never produces a proposal; enforced never does.
    expect(proposeBundle([], policy as never, false, planned)).toBeNull();
    expect(proposeBundle([pending], policy as never, true, planned)).toBeNull();
  });

  it('a bundle only takes tasks whose every blocker is a grantable approval; a human-only blocker excludes it', () => {
    const gate = (findings: unknown[]) =>
      [{ gate: 'policy', status: 'approval_required', findings }] as unknown as TaskRecord['last_gates'];
    const policy = { protected_paths: ['.env'], secret_globs: ['**/*.pem'] };
    const grantable = classifyBlockers(
      task({
        task_id: 'tsk_01HAAAAAAAAAAAAAAAAAAAAAAA',
        state: 'AWAITING_APPROVAL',
        last_gates: gate([{ rule: 'policy/approval-required', file: 'docs/a.md', message: 'm' }]),
      }),
      ctx({}, { approvalPaths: ['docs/**'] }),
    );
    const mixed = classifyBlockers(
      task({
        task_id: 'tsk_01HBBBBBBBBBBBBBBBBBBBBBBB',
        state: 'AWAITING_APPROVAL',
        last_gates: gate([
          { rule: 'policy/approval-required', file: 'docs/b.md', message: 'm' },
          { rule: 'policy/approval-required', message: 'no file: only a person can judge it' },
        ]),
      }),
      ctx({}, { approvalPaths: ['docs/**'] }),
    );
    const bundle = proposeBundle([grantable, mixed], policy as never, false);
    expect(bundle?.entries.flatMap((e) => e.tasks)).toEqual([grantable.task_id]);
    expect(bundle?.entries.flatMap((e) => e.paths)).toEqual(['docs/a.md']);
    expect(bundle?.excluded.map((e) => e.task_id)).toEqual([mixed.task_id]);
    // Two files of the same category in one task still need one use.
    const twoFiles = classifyBlockers(
      task({
        task_id: 'tsk_01HCCCCCCCCCCCCCCCCCCCCCCC',
        state: 'AWAITING_APPROVAL',
        last_gates: gate([
          { rule: 'policy/approval-required', file: 'docs/c.md', message: 'm' },
          { rule: 'policy/approval-required', file: 'docs/d.md', message: 'm' },
        ]),
      }),
      ctx({}, { approvalPaths: ['docs/**'] }),
    );
    const one = proposeBundle([twoFiles], policy as never, false);
    expect(one?.entries).toHaveLength(1);
    expect(one?.entries[0]).toMatchObject({ max_uses: 1, paths: ['docs/c.md', 'docs/d.md'] });
  });
});

const CHECKS: Record<string, string> = {
  content:
    "import {readFileSync} from 'node:fs'; if (readFileSync('src/a.ts','utf8').includes('BAD')) process.exit(1);",
  'generate-check':
    "import {readFileSync,existsSync} from 'node:fs'; if (!existsSync('gen.txt') || readFileSync('gen.txt','utf8')!=='v2') process.exit(1);",
  generate:
    "import {writeFileSync,appendFileSync} from 'node:fs'; writeFileSync('gen.txt','v2'); appendFileSync(process.env.RUNS_LOG ?? '/dev/null','g\\n');",
  flaky: "process.kill(process.pid, 'SIGKILL');",
  flaky2:
    "import {existsSync,appendFileSync} from 'node:fs'; const c=COUNTER; const again=existsSync(c); appendFileSync(c,'x'); if (again) appendFileSync('.env',' '); process.kill(process.pid,'SIGKILL');",
};

async function fixture(profile: string[], trusted = true, dirtyProtected = false) {
  const root = temp('rcv-repo-');
  const base = temp('rcv-base-');
  const tools = temp('rcv-tools-');
  const runs = join(tools, 'runs.log');
  const entries = Object.entries(CHECKS).map(([name, code]) => {
    writeFileSync(
      join(tools, `${name.replace(':', '_')}.mjs`),
      code
        .replace("process.env.RUNS_LOG ?? '/dev/null'", JSON.stringify(runs))
        .replace('COUNTER', JSON.stringify(join(tools, 'count'))),
    );
    return `    ${JSON.stringify(name)}: { run: ["node", ${JSON.stringify(join(tools, `${name.replace(':', '_')}.mjs`))}], timeout_s: 60 }`;
  });
  writeFileSync(
    join(root, 'foker.config.yaml'),
    [
      'version: 1',
      'validation:',
      '  profiles:',
      `    default: { checks: [${profile.map((p) => JSON.stringify(p)).join(', ')}] }`,
      '  checks:',
      ...entries,
      '',
    ].join('\n'),
  );
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, '.gitignore'), '.env\n.foker/\n');
  writeFileSync(join(root, 'AGENTS.md'), '# Rules\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'rcv@example.invalid');
  git(root, 'config', 'user.name', 'rcv');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  if (dirtyProtected) writeFileSync(join(root, '.env'), 'SYNTHETIC=1\n');
  if (trusted) await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'test' });
  const store = new TaskStore(root, { authzBaseDir: base });
  const opts = { grantsBaseDir: base, authzBaseDir: base };
  const rejected = async () => {
    const t = await store.begin({ description: 'rcv', scope: { paths: ['**'] } });
    const result = await submitTask(root, t.task_id, { trustBaseDir: base });
    expect(result.state).toBe('REJECTED');
    return t.task_id;
  };
  const runCount = () => (existsSync(runs) ? readFileSync(runs, 'utf8').split('\n').filter(Boolean).length : 0);
  return { root, base, tools, store, opts, rejected, runCount };
}

describe('recovery catalog: execution (real repository)', () => {
  it('regenerate_artifacts: the engine NEVER runs generate; it journals one proposal, then stops (cycle)', async () => {
    const f = await fixture(['generate-check']);
    const id = await f.rejected();
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.recovery).toMatchObject({
      case: 'regenerate_artifacts',
      status: 'proposed',
      command: 'foker exec generate',
    });
    expect(d.next_allowed_action).toBe('foker exec generate');
    const stateBefore = (await f.store.inspect(id)).state;

    const r = await resolveTask(f.root, id, f.opts);
    expect(r.record).toMatchObject({ outcome: 'recovery_proposed', tokens: 0 });
    expect(r.record.recovery).toMatchObject({ case: 'regenerate_artifacts', check: 'generate', status: 'proposed' });
    // Nothing ran: the generate script (which logs and writes gen.txt) was never started by the engine.
    expect(f.runCount()).toBe(0);
    expect(existsSync(join(f.root, 'gen.txt'))).toBe(false);
    const after = await f.store.inspect(id);
    expect(after.state).toBe(stateBefore);
    expect(after.approvals).toHaveLength(0);

    // Same evidence again: cycle, keep blocked, no new recovery record.
    const again = await resolveTask(f.root, id, f.opts);
    expect(again.record.outcome).not.toBe('recovery_proposed');
    expect(again.diagnosis.recoveries[0]).toMatchObject({ status: 'cycle', reason: 'no_new_evidence' });
    expect(f.runCount()).toBe(0);
    expect((await resolutionHistory(f.root, id)).filter((h) => h.outcome.startsWith('recovery'))).toHaveLength(1);
  });

  // POSIX only: on Windows a process killing itself exits with 1, not by a signal, so it is not transient there.
  it.skipIf(process.platform === 'win32')(
    'transient_retry is only proposed: the engine never re-runs the check, even with a dirty protected file',
    async () => {
      // flaky2 counts its runs and, from the second run on, would append to `.env`: any engine run would show.
      const f = await fixture(['flaky2'], true, true);
      const id = await f.rejected();
      const count = () => readFileSync(join(f.tools, 'count'), 'utf8');
      expect(count()).toBe('x');
      const envBefore = readFileSync(join(f.root, '.env'), 'utf8');
      const d = await diagnoseTask(f.root, id, f.opts);
      expect(d.recovery).toMatchObject({
        case: 'transient_retry',
        executor: 'agent',
        status: 'proposed',
        check: 'flaky2',
        command: 'foker exec flaky2',
      });
      const r = await resolveTask(f.root, id, f.opts);
      expect(r.record).toMatchObject({ outcome: 'recovery_proposed', tokens: 0 });
      expect(r.record.recovery).toMatchObject({ case: 'transient_retry', status: 'proposed' });
      expect(count()).toBe('x');
      expect(readFileSync(join(f.root, '.env'), 'utf8')).toBe(envBefore);
      expect((await f.store.inspect(id)).approvals).toHaveLength(0);
      // The same evidence is proposed once: a second resolve stops (cycle) and still runs nothing.
      const again = await resolveTask(f.root, id, f.opts);
      expect(again.record.outcome).not.toBe('recovery_proposed');
      expect(again.diagnosis.recoveries.find((x) => x.case === 'transient_retry')?.status).toBe('cycle');
      expect(count()).toBe('x');
      expect((await resolutionHistory(f.root, id)).filter((h) => h.outcome === 'recovery_proposed')).toHaveLength(1);
    },
  );

  it('no evidence, no recovery: a plain failing check proposes nothing and runs nothing', async () => {
    const f = await fixture(['content']);
    writeFileSync(join(f.root, 'src/a.ts'), 'BAD\n');
    const id = await f.rejected();
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.recoveries).toEqual([]);
    expect((await resolveTask(f.root, id, f.opts)).record.outcome).toBe('kept_blocked');
    expect(f.runCount()).toBe(0);
  });

  it('untrusted workspace: recovery is not applicable and nothing runs', async () => {
    const f = await fixture(['generate-check']);
    const id = await f.rejected();
    // Changing a declared command invalidates the recorded trust.
    appendFileSync(join(f.root, 'foker.config.yaml'), '\n# changed\n    generate2: { run: ["node", "-e", "0"] }\n');
    const d = await diagnoseTask(f.root, id, f.opts);
    expect(d.recovery).toBeNull();
    expect(d.recoveries[0]).toMatchObject({
      status: 'not_applicable',
      reason: 'trust_missing',
      command: null,
    });
    const r = await resolveTask(f.root, id, f.opts);
    expect(r.record.outcome).not.toBe('recovery_proposed');
    expect(f.runCount()).toBe(0);
  });
});
