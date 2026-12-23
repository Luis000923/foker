import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PerformanceReport } from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import { claimItem, computePhase, nextItems, performanceTasks, reconcile, StateStore } from '../src/index.js';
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

describe('performance gate (ADR-059)', () => {
  it('plans the gate before delivery and a passing project finishes it', async () => {
    const env = await atHardening(GOOD);
    expect((await item(env.root, 'L01')).deps).toContain('O01');
    expect(computePhase((await state(env.root)).items)).toBe('hardening');
    await submitGate(env);
    expect((await item(env.root, 'O01')).status).toBe('done');
    expect((await state(env.root)).phase).toBe('delivery');
  }, 120_000);

  it('cannot finish while thresholds fail: fixes are queued and the gate waits for them', async () => {
    const env = await atHardening(BAD);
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
