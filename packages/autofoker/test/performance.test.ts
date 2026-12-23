import { readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { approveLegacyTrust, type PerformanceReport } from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import {
  cancelItem,
  claimItem,
  computePhase,
  nextItems,
  performanceGate,
  performanceTasks,
  reconcile,
  StateStore,
} from '../src/index.js';
import { commitAll, planned, project, work } from './helpers.js';

const state = (root: string) => new StateStore(root).load();
const item = async (root: string, id: string) => {
  const found = (await state(root)).items.find((i) => i.id === id);
  if (!found) throw new Error(`missing ${id}`);
  return found;
};

/** A full run whose development, tests and security are already done: only the closing phase is left. */
async function atHardening(html: string, extraConfig = '') {
  const env = await project();
  if (extraConfig)
    env.write('foker.config.yaml', `${readFileSync(join(env.root, 'foker.config.yaml'), 'utf8')}${extraConfig}`);
  env.write('site/index.html', html);
  commitAll(env.root, 'site');
  await planned(env.root, 'full');
  await new StateStore(env.root).update((s) => {
    for (const i of s.items) if (!['O01', 'L01'].includes(i.id)) i.status = 'done';
  });
  return env;
}

async function submitGate(env: Awaited<ReturnType<typeof atHardening>>) {
  await claimItem(env.root, 'O01');
  const gate = await item(env.root, 'O01');
  if (!gate.task_id) throw new Error(gate.blocked_reason ?? 'no task');
  const out = await work(env.root, env.trustBaseDir, gate.task_id, gate.scope, env.write);
  expect(out.state).toBe('COMPLETED');
  commitAll(env.root, 'gate');
  return reconcile(env.root, { trustBaseDir: env.trustBaseDir });
}

const GOOD =
  '<html lang="en"><head><title>T</title></head><body><img src="a.png" alt="" width="1" height="1"></body></html>';
const BAD = '<html lang="en"><head></head><body><img src="a.png"></body></html>';

/** An error introduced after planning. */
function regress(env: Awaited<ReturnType<typeof atHardening>>) {
  env.write('site/index.html', BAD);
  commitAll(env.root, 'regression');
}
const cancel = (root: string, kind: 'agent' | 'terminal') =>
  cancelItem(root, 'O01', { origin: kind === 'agent' ? { kind, host: 'claude-code' } : { kind } });

describe('performance gate (ADR-059)', () => {
  it('plans the gate before delivery and a passing project finishes it', async () => {
    const env = await atHardening(GOOD);
    expect((await item(env.root, 'L01')).deps).toContain('O01');
    expect(computePhase((await state(env.root)).items)).toBe('hardening');
    await submitGate(env);
    expect((await item(env.root, 'O01')).status).toBe('done');
    expect((await state(env.root)).phase).toBe('delivery');
  }, 120_000);

  it('finishes a run whose errors existed before it was planned (review 7)', async () => {
    const env = await atHardening(BAD);
    await submitGate(env);
    expect((await item(env.root, 'O01')).status).toBe('done');
    expect((await state(env.root)).items.filter((i) => i.origin === 'user')).toEqual([]);
    await claimItem(env.root, 'L01');
    const last = await item(env.root, 'L01');
    await work(env.root, env.trustBaseDir, last.task_id as string, last.scope, env.write);
    await reconcile(env.root, { trustBaseDir: env.trustBaseDir });
    expect((await state(env.root)).phase).toBe('done');
    // A finished run is not re-evaluated nor reopened by a later regression or a replan.
    regress(env);
    // As a run planned before the gate existed: replanning must not add it to a finished run.
    await new StateStore(env.root).update((s) => {
      s.items = s.items.filter((i) => i.id !== 'O01');
    });
    await planned(env.root, 'full');
    await reconcile(env.root, { trustBaseDir: env.trustBaseDir });
    const after = await state(env.root);
    expect(after.phase).toBe('done');
    expect(after.items.map((i) => i.id)).not.toContain('O01');
  }, 120_000);

  it('cannot finish with new errors: fixes are queued and the gate waits for them', async () => {
    const env = await atHardening(GOOD);
    regress(env);
    await submitGate(env);
    const gate = await item(env.root, 'O01');
    expect(gate.status).toBe('pending');
    const fixes = (await state(env.root)).items.filter((i) => i.origin === 'user');
    expect(fixes.length).toBeGreaterThan(0);
    expect(gate.deps).toEqual(expect.arrayContaining(fixes.map((f) => f.id)));
    expect(fixes[0]?.skills).toContain('performance-optimization');
    expect(nextItems(await state(env.root)).ready.map((i) => i.id)).not.toContain('O01');
    expect((await state(env.root)).phase).not.toBe('done');
  }, 120_000);

  it('stays blocked, not done, while a configured threshold cannot be measured', async () => {
    const env = await atHardening(GOOD, 'performance:\n  thresholds: { max_bundle_gzip_kb: 100 }\n');
    await submitGate(env);
    const gate = await item(env.root, 'O01');
    expect(gate.status).toBe('blocked');
    expect(gate.blocked_reason).toContain('max_bundle_gzip_kb unmeasured');
    expect((await state(env.root)).phase).toBe('hardening');
    // The measurement appears: the same submitted task closes on the next reconcile.
    env.write('dist/app.js', 'ok()');
    await reconcile(env.root, { trustBaseDir: env.trustBaseDir });
    expect((await item(env.root, 'O01')).status).toBe('done');
  }, 120_000);

  it('only a person cancels the gate, and a cancelled gate settles hardening (review 7)', async () => {
    const env = await atHardening(GOOD);
    regress(env);
    await submitGate(env);
    await expect(cancel(env.root, 'agent')).rejects.toMatchObject({ code: 'FKR-TSK-002' });
    await expect(cancelItem(env.root, 'O01', {})).rejects.toMatchObject({ code: 'FKR-TSK-002' });
    await cancel(env.root, 'terminal');
    await reconcile(env.root, { trustBaseDir: env.trustBaseDir });
    const after = await state(env.root);
    expect(after.phase).toBe('delivery');
    expect(after.items.filter((i) => i.origin === 'user' && i.status !== 'cancelled')).toEqual([]);
    expect(nextItems(after).ready.map((i) => i.id)).toContain('L01');
  }, 120_000);

  it('stays closed when the record is missing or altered, and a person can leave (re-review 1)', async () => {
    const env = await atHardening(GOOD);
    regress(env);
    const path = join(env.root, '.foker/performance/gate.json');
    const record = readFileSync(path, 'utf8');
    await submitGate(env);
    const forged = record.replace(
      '"errors":[',
      '"errors":[{"id":"PERF-A11Y-001","path":"site/index.html","fingerprint":""},',
    );
    const gate = (await state(env.root)).performance_gate;
    for (const content of [undefined, 'garbage', forged]) {
      if (content === undefined) rmSync(path);
      else writeFileSync(path, content);
      const result = await performanceGate(env.root, gate, env.trustBaseDir);
      expect(result, String(content)).toMatchObject({ pass: false, problem: expect.stringContaining('gate.json') });
    }
    writeFileSync(path, record);
    expect((await performanceGate(env.root, gate, env.trustBaseDir)).new_errors).toBeGreaterThan(0);
    await cancel(env.root, 'terminal');
    expect((await state(env.root)).phase).not.toBe('hardening');
  }, 120_000);

  it('matches old errors by content: a rename is not new, a swap in one file is (re-review 3)', async () => {
    const old = '<html lang="en"><head></head><body><img src="a.png"></body></html>';
    const env = await atHardening(old);
    const { performance_gate: gate } = await state(env.root);
    const check = async () => (await performanceGate(env.root, gate, env.trustBaseDir)).new_errors;
    renameSync(join(env.root, 'site/index.html'), join(env.root, 'site/renamed.html'));
    expect(await check()).toBe(0);
    renameSync(join(env.root, 'site/renamed.html'), join(env.root, 'site/index.html'));
    // Edited in place: the old errors are still the old ones.
    env.write('site/index.html', old.replace('<head></head>', '<head><!-- edited --></head>'));
    expect(await check()).toBe(0);
    // The old image error is gone and another one appears: it does not cancel out.
    env.write('site/index.html', old.replace('a.png', 'b.png'));
    expect(await check()).toBe(1);
  }, 120_000);

  it('says which files were not analysed (re-review 7)', async () => {
    const env = await atHardening(GOOD);
    env.write('site/huge.html', `<img src="a.png">${' '.repeat(1024 * 1024)}`);
    commitAll(env.root, 'huge');
    const result = await submitGate(env);
    expect(result.not_analysed?.join()).toContain('site/huge.html');
  }, 120_000);

  it('does not run the measures again while nothing changed', async () => {
    const env = await atHardening(
      GOOD,
      'performance:\n  measures:\n    m: { run: [node, m.mjs], parser: json, metrics: { rps: rps } }\n' +
        '  thresholds: { metrics: { m.rps: { min: 10 } } }\n',
    );
    env.write(
      'm.mjs',
      "import { appendFileSync, mkdirSync } from 'node:fs';\nmkdirSync('.foker', { recursive: true });\n" +
        "appendFileSync('.foker/marker', 'x');\nconsole.log(JSON.stringify({ rps: 1 }));\n",
    );
    commitAll(env.root, 'measure');
    await approveLegacyTrust(env.root, { trustBaseDir: env.trustBaseDir, approvedBy: 'test' });
    await submitGate(env);
    expect((await item(env.root, 'O01')).status).not.toBe('done');
    const evaluate = async () => performanceGate(env.root, (await state(env.root)).performance_gate, env.trustBaseDir);
    expect((await evaluate()).pass).toBe(false);
    expect(readFileSync(join(env.root, '.foker/marker'), 'utf8')).toBe('x');
    // The contents decide, not size and time.
    const script = join(env.root, 'm.mjs');
    const { atime, mtime } = statSync(script);
    writeFileSync(script, readFileSync(script, 'utf8').replace('rps: 1 ', 'rps: 2 '));
    utimesSync(script, atime, mtime);
    await approveLegacyTrust(env.root, { trustBaseDir: env.trustBaseDir, approvedBy: 'test' });
    await evaluate();
    expect(readFileSync(join(env.root, '.foker/marker'), 'utf8')).toBe('xx');
  }, 120_000);

  it('a run planned before the performance phase still finishes', () => {
    const done = (id: string): AutofokerItem => ({ id, status: 'done', origin: 'plan' }) as AutofokerItem;
    const old = ['P01', 'A01', 'D01', 'D02', 'T01', 'Q01', 'S01', 'L01'].map(done);
    expect(computePhase(old)).toBe('done');
    expect(computePhase([...old, { ...done('O01'), status: 'pending' }])).toBe('hardening');
  });
});

describe('performance tasks', () => {
  const report = (reason: 'exceeded' | 'unmeasured'): PerformanceReport => ({
    schema: 'foker.performance/1',
    areas: ['frontend', 'seo'],
    findings: [
      {
        id: 'PERF-FE-001',
        area: 'frontend',
        severity: 'warning',
        path: 'public/a.png',
        message: 'Heavy image',
        evidence: '300 KB',
        fix: 'Resize',
        auto_fixable: false,
        confidence: 'high',
      },
      {
        id: 'PERF-SEO-006',
        area: 'seo',
        severity: 'info',
        path: 'index.html',
        message: 'x',
        evidence: 'x',
        fix: 'x',
        auto_fixable: false,
        confidence: 'low',
      },
    ],
    metrics: {
      findings: { error: 0, warning: 1, info: 1 },
      files_scanned: 2,
      images: { count: 1, total_bytes: 1, largest_bytes: 1 },
      bundle: null,
    },
    measures: [],
    thresholds: { pass: false, failures: [{ threshold: 'max_lcp_ms', reason, limit: 1, actual: null }] },
    truncated: [],
  });

  it('groups by area with scope, skills and criteria; notes and unmeasured thresholds queue nothing', () => {
    const tasks = performanceTasks(report('unmeasured'));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ scope: ['public/**'], files: ['public/a.png'] });
    expect(tasks[0]?.title).toContain('PERF-FE-001');
    expect(tasks[0]?.acceptance).toHaveLength(2);
    expect(performanceTasks(report('exceeded'))).toHaveLength(2);
  });
});
