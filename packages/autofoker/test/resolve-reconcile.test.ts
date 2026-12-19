/**
 * Issue #24 (ADR-051) · reconcile aplica el motor determinista antes de pedir nada a la persona.
 * Repositorios y preautorizaciones en temporales; secretos solo sintéticos.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GrantStore, loadConfig, resolutionHistory, submitTask, TaskStore } from '@foker/engine';
import { describe, expect, it } from 'vitest';
import { PATHS, reconcile, StateStore } from '../src/index.js';
import { planned, project } from './helpers.js';

type Env = Awaited<ReturnType<typeof project>>;
type Ev = { type: string; id?: string; task_id?: string; grants?: string[]; resolver_error?: string };

const events = async (root: string) => (await new StateStore(root).readLog<Ev>(PATHS.events)).filter((e) => e.type);
const opts = (env: Env) => ({ grantsBaseDir: env.trustBaseDir, authzBaseDir: env.trustBaseDir });

/** Deja `n` elementos del backlog en `claimed`, cada uno con una tarea real en AWAITING_APPROVAL (AGENTS.md). */
async function awaiting(env: Env, n: number) {
  await planned(env.root, 'full');
  const tasks = new TaskStore(env.root, { authzBaseDir: env.trustBaseDir });
  const begun: Awaited<ReturnType<TaskStore['begin']>>[] = [];
  for (let i = 0; i < n; i++) begun.push(await tasks.begin({ description: `t${i}`, scope: { paths: ['**'] } }));
  env.write('AGENTS.md', '# Reglas\n');
  for (const t of begun) {
    const r = await submitTask(env.root, t.task_id, { trustBaseDir: env.trustBaseDir });
    expect(r.state).toBe('AWAITING_APPROVAL');
  }
  const ids = await new StateStore(env.root).update((state) => {
    const picked = state.items.slice(0, n);
    picked.forEach((item, i) => {
      item.status = 'claimed';
      item.task_id = begun[i]?.task_id ?? null;
    });
    return picked.map((i) => ({ id: i.id, task_id: i.task_id as string }));
  });
  return ids;
}
const grant = async (env: Env) =>
  new GrantStore(env.trustBaseDir).create({
    root: env.root,
    categories: ['approval_path'],
    paths: ['AGENTS.md'],
    reason: 'test',
    ttlMs: 3_600_000,
    createdBy: 'cli:tester',
    policy: (await loadConfig(env.root)).policy,
    origin: 'cli',
  });

describe('reconcile con resolución determinista (issue #24)', () => {
  it('tarea AWAITING_APPROVAL cubierta por una preautorización: evento item.auto_approved y el elemento avanza', async () => {
    const env = await project();
    const [item] = await awaiting(env, 1);
    const g = await grant(env);
    const result = await reconcile(env.root, opts(env));
    const ev = (await events(env.root)).filter((e) => e.type === 'item.auto_approved');
    expect(ev).toEqual([expect.objectContaining({ id: item?.id, task_id: item?.task_id, grants: [g.id] })]);
    const task = await new TaskStore(env.root, { authzBaseDir: env.trustBaseDir }).inspect(item?.task_id as string);
    expect(['APPROVED', 'COMPLETED']).toContain(task.state);
    expect(task.approvals.at(-1)?.actor).toBe(`grant:${g.id}`);
    expect(result.changes.find((c) => c.id === item?.id)?.to).not.toBe('blocked');
    expect((await resolutionHistory(env.root, item?.task_id as string)).map((r) => r.outcome)).toEqual([
      'intent',
      'auto_approved',
    ]);
  }, 60_000);

  it('tarea no cubierta: sin evento auto_approved, el elemento queda blocked con el diagnóstico', async () => {
    const env = await project();
    const [item] = await awaiting(env, 1);
    const result = await reconcile(env.root, opts(env));
    expect((await events(env.root)).filter((e) => e.type === 'item.auto_approved')).toEqual([]);
    expect(result.changes).toEqual([{ id: item?.id, from: 'claimed', to: 'blocked', task_state: 'AWAITING_APPROVAL' }]);
    const stored = (await new StateStore(env.root).load()).items.find((i) => i.id === item?.id);
    expect(stored?.status).toBe('blocked');
    expect(stored?.blocked_reason).toContain('AWAITING_APPROVAL');
    expect(stored?.blocked_reason).toContain('human_approval_required');
    expect(stored?.blocked_reason).toContain('AGENTS.md');
    const task = await new TaskStore(env.root, { authzBaseDir: env.trustBaseDir }).inspect(item?.task_id as string);
    expect(task.state).toBe('AWAITING_APPROVAL');
  }, 60_000);

  it('un resolver que lanza deja item.blocked con resolver_error y reconcile sigue con el resto', async () => {
    const env = await project();
    const [bad, good] = await awaiting(env, 2);
    await grant(env);
    // Diario ilegible: resolveTask lanza FKR-VAL-003 al recuperar.
    mkdirSync(join(env.root, '.foker/resolutions'), { recursive: true });
    writeFileSync(join(env.root, '.foker/resolutions', `${bad?.task_id}.jsonl`), '{no es json\n');
    const result = await reconcile(env.root, opts(env));
    const ev = await events(env.root);
    const blocked = ev.filter((e) => e.type === 'item.blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ id: bad?.id, task_id: bad?.task_id });
    expect(blocked[0]?.resolver_error).toContain('Diario de resoluciones ilegible');
    expect(ev.filter((e) => e.type === 'item.auto_approved').map((e) => e.id)).toEqual([good?.id]);
    expect(result.changes.find((c) => c.id === bad?.id)?.to).toBe('blocked');
    const tasks = new TaskStore(env.root, { authzBaseDir: env.trustBaseDir });
    expect((await tasks.inspect(bad?.task_id as string)).state).toBe('AWAITING_APPROVAL');
    expect(['APPROVED', 'COMPLETED']).toContain((await tasks.inspect(good?.task_id as string)).state);
  }, 60_000);
});
