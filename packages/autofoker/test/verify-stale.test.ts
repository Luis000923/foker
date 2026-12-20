/**
 * ADF-036 · `verifyStaleItem` end to end: real git repo, real item driven to done (claim -> edit -> engine submit ->
 * reconcile), then later commits of each kind. Historical evidence must stay byte-identical.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { submitTask } from '@foker/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import { addTasks, claimItem, PATHS, reconcile, StateStore, verifyStaleItem } from '../src/index.js';
import { setMessageLanguage } from '../src/messages.js';
import { commitAll, project } from './helpers.js';

beforeEach(() => setMessageLanguage('en'));

const item = async (root: string, id: string) => (await new StateStore(root).load()).items.find((i) => i.id === id);
const events = (root: string) =>
  readFileSync(join(root, PATHS.events), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string; id?: string; currency?: string; integrity?: string });

/** sha256 of every file under .foker/{runs,evidence,sealed,tasks} (original evidence; autofoker/ state excluded). */
function evidenceHashes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    // Dirent types avoid a separate stat before reading (no check-then-use race).
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile())
        out[relative(root, full)] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  for (const sub of ['runs', 'evidence', 'sealed', 'tasks']) {
    try {
      walk(join(root, '.foker', sub));
    } catch {
      /* directory absent */
    }
  }
  return out;
}

/** Every original file keeps its bytes; verify may only add new records (verify-N.json). */
function expectOriginalsUnchanged(root: string, before: Record<string, string>) {
  const after = evidenceHashes(root);
  for (const [path, hash] of Object.entries(before)) expect(after[path], path).toBe(hash);
  for (const path of Object.keys(after)) if (!(path in before)) expect(path).toMatch(/verify-\d+\.json$/);
}

async function done() {
  const env = await project();
  await addTasks(env.root, [{ title: 'Build src', scope: ['src/**'] }], {
    defaultScope: ['src/**'],
    objective: 'Ship it',
  });
  await claimItem(env.root, 'U01', { host: 'claude-code' });
  const claimed = await item(env.root, 'U01');
  const taskId = claimed?.task_id as string;
  env.write('src/a.ts', 'export const a = 1;\n');
  const out = await submitTask(env.root, taskId, { trustBaseDir: env.trustBaseDir });
  expect(out.state).toBe('COMPLETED');
  commitAll(env.root, 'work');
  await reconcile(env.root, { authzBaseDir: env.trustBaseDir });
  const u1 = await item(env.root, 'U01');
  expect(u1).toMatchObject({ status: 'done', task_id: taskId });
  expect(u1?.evidence_hash).toBeTruthy();
  return { ...env, taskId, evidenceHash: u1?.evidence_hash as string };
}
const verify = (env: { root: string; trustBaseDir: string }) =>
  verifyStaleItem(env.root, 'U01', { trustBaseDir: env.trustBaseDir });

describe('verifyStaleItem (real repo)', () => {
  it('1 unrelated docs commit: current_independent, evidence files untouched, event recorded', async () => {
    const env = await done();
    const before = evidenceHashes(env.root);
    expect(Object.keys(before).length).toBeGreaterThan(0);
    env.write('docs/x.md', '# later\n');
    commitAll(env.root, 'docs');
    const r = await verify(env);
    expect(r).toMatchObject({ matches: true, currency: 'current_independent', integrity: 'ok', evidence_stale: false });
    const u1 = await item(env.root, 'U01');
    expect(u1).toMatchObject({ evidence_stale: false, next_action: null, evidence_hash: env.evidenceHash });
    expectOriginalsUnchanged(env.root, before);
    expect(events(env.root).filter((e) => e.type === 'item.verified')).toEqual([
      expect.objectContaining({ id: 'U01', currency: 'current_independent', integrity: 'ok' }),
    ]);
  }, 120_000);

  it('2 later commit inside the item scope: revalidation_required, hash kept', async () => {
    const env = await done();
    const before = evidenceHashes(env.root);
    env.write('src/a.ts', 'export const a = 2;\n');
    commitAll(env.root, 'edit');
    const r = await verify(env);
    expect(r).toMatchObject({
      matches: false,
      currency: 'revalidation_required',
      integrity: 'ok',
      evidence_stale: true,
    });
    const u1 = await item(env.root, 'U01');
    expect(u1?.evidence_stale).toBe(true);
    expect(u1?.next_action).toContain('validate again');
    expect(u1?.evidence_hash).toBe(env.evidenceHash);
    expectOriginalsUnchanged(env.root, before);
  }, 120_000);

  it('3 unrelated code outside scope: unknown_files_changed', async () => {
    const env = await done();
    env.write('lib/other.js', 'module.exports = 1;\n');
    commitAll(env.root, 'other');
    const r = await verify(env);
    expect(r.currency).toBe('revalidation_required');
    expect(r.reasons).toContain('unknown_files_changed');
    expect((await item(env.root, 'U01'))?.evidence_stale).toBe(true);
  }, 120_000);

  it('4 dependency file change: revalidation_required', async () => {
    const env = await done();
    env.write('package.json', JSON.stringify({ name: 'tarea-app', private: true, dependencies: { left: '1.0.0' } }));
    commitAll(env.root, 'dep');
    const r = await verify(env);
    expect(r.currency).toBe('revalidation_required');
    expect(r.reasons).toContain('dependency_files_changed');
  }, 120_000);

  it('5 tampered sealed evidence: invalid, investigate', async () => {
    const env = await done();
    const taskEvents = readFileSync(join(env.root, `.foker/tasks/${env.taskId}.events.jsonl`), 'utf8');
    const ref = taskEvents
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { evidence_ref?: string })
      .reverse()
      .find((e) => e.evidence_ref)?.evidence_ref as string;
    const file = join(env.root, ref);
    const text = readFileSync(file, 'utf8');
    const flipped = text.replace(/"(\w+)": ?(\d+)/, (m, _k, n) => m.replace(String(n), String(Number(n) + 7)));
    expect(flipped).not.toBe(text); // still valid JSON, different bytes
    writeFileSync(file, flipped);
    const r = await verify(env);
    expect(r).toMatchObject({ currency: 'invalid', matches: false, evidence_stale: true });
    const u1 = await item(env.root, 'U01');
    expect(u1?.next_action).toContain('investigate');
    expect(u1?.evidence_hash).toBe(env.evidenceHash);
  }, 120_000);

  it('5b corrupt (unparsable) evidence fails closed: invalid, investigate', async () => {
    const env = await done();
    const taskEvents = readFileSync(join(env.root, `.foker/tasks/${env.taskId}.events.jsonl`), 'utf8');
    const ref = taskEvents
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { evidence_ref?: string })
      .reverse()
      .find((e) => e.evidence_ref)?.evidence_ref as string;
    writeFileSync(join(env.root, ref), '{"broken":');
    const r = await verify(env);
    expect(r).toMatchObject({ currency: 'invalid', integrity: 'failed', matches: false, evidence_stale: true });
    expect(r.reasons).toContain('evidence_unreadable');
    const u1 = await item(env.root, 'U01');
    expect(u1?.next_action).toContain('investigate');
    expect(u1?.status).toBe('done');
  }, 120_000);

  it('6 stale flag set by a resume is cleared when nothing changed', async () => {
    const env = await done();
    await new StateStore(env.root).update((s) => {
      const u = s.items.find((i) => i.id === 'U01');
      if (u) {
        u.evidence_stale = true;
        u.next_action = 'Evidence of U01 is stale';
      }
    });
    const r = await verify(env);
    expect(r).toMatchObject({ currency: 'current', matches: true });
    expect(await item(env.root, 'U01')).toMatchObject({ evidence_stale: false, next_action: null });
  }, 120_000);
});
