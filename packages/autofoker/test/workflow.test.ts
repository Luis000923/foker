import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TaskStore } from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import {
  applyPlan,
  approveDesign,
  claimItem,
  cooldownModel,
  nextItems,
  PATHS,
  PROJECT_SECTIONS,
  planProject,
  reconcile,
  runStatus,
  StateStore,
} from '../src/index.js';
import { ANSWERS, planned, project, SMALL_ANSWERS, TARGET, work } from './helpers.js';
import { personResumes } from './person.js';

const state = (root: string) => new StateStore(root).load();

/** Reclama, trabaja con los gates reales y reconcilia un elemento. */
async function complete(env: Awaited<ReturnType<typeof project>>, id: string) {
  const brief = await claimItem(env.root, id);
  const item = (await state(env.root)).items.find((i) => i.id === id);
  if (!item?.task_id) throw new Error(`${id} sin tarea Foker: ${brief.decision.blocked ?? item?.blocked_reason ?? ''}`);
  const submitted = await work(env.root, env.trustBaseDir, item.task_id, item.scope, env.write);
  expect(submitted.state).toBe('COMPLETED');
  await reconcile(env.root);
}

describe('Escenario 1: creación guiada', () => {
  it('genera PROJECT.md con 16 secciones, plan, backlog, arquitectura y prototipo, sin catálogo de modelos inventado', async () => {
    const { root } = await project();
    const plan = await planned(root);
    const projectMd = readFileSync(join(root, PATHS.project), 'utf8');
    expect(PROJECT_SECTIONS).toHaveLength(16);
    for (const s of PROJECT_SECTIONS) expect(projectMd).toContain(`## ${s.title}`);
    for (const p of [PATHS.plan, PATHS.backlog, PATHS.architecture, `${PATHS.design}/prototype/index.html`])
      expect(readFileSync(join(root, p), 'utf8').length).toBeGreaterThan(0);
    const models = readFileSync(join(root, PATHS.models), 'utf8');
    expect(models).not.toMatch(/^models:\s*\n\s*- /m);
    expect(plan.items.map((i) => i.id)).toEqual(
      expect.arrayContaining(['P01', 'A01', 'D01', 'D02', 'Q01', 'S01', 'L01']),
    );
    const s = await state(root);
    expect(s.mode).toBe('guided');
    expect(s.phase).toBe('planning');
    expect(nextItems(s).ready.map((i) => i.id)).toEqual(['P01']);
  });

  // Cada `complete` ejecuta un submit con validación real: en Windows tarda 5-15 s.
  it('en modo guiado el diseño necesita a una persona', async () => {
    const guided = await project();
    await planned(guided.root, 'guided');
    await complete(guided, 'P01');
    await complete(guided, 'D01');
    await expect(approveDesign(guided.root, { target: TARGET, actor: 'agente', human: false })).rejects.toThrow(
      /persona/,
    );
    const ok = await approveDesign(guided.root, { target: TARGET, actor: 'luis', human: true });
    expect(ok.approved).toBe(true);
    expect((await state(guided.root)).design.approved_by).toBe('luis');
  }, 120_000);

  it('en modo full basta el gate', async () => {
    const full = await project();
    await planned(full.root, 'full');
    await complete(full, 'P01');
    await complete(full, 'D01');
    const auto = await approveDesign(full.root, { target: TARGET, actor: 'agente', human: false });
    expect(auto.approved).toBe(true);
    expect((await state(full.root)).design.approved_by).toBe('gate:autofoker');
  }, 120_000);
});

describe('Escenario 2: desarrollo autónomo con evidencia', () => {
  it('done exige COMPLETED con evidencia; el brief carga solo rol, skills y secciones necesarias', async () => {
    const env = await project();
    await planned(env.root, 'full');
    const brief = await claimItem(env.root, 'P01');
    expect(brief.task_id).toMatch(/^tsk_[0-9A-Z]{26}$/);
    expect(brief.decision.binding).toBe('inherit');
    expect(brief.context.length).toBeLessThan(readFileSync(join(env.root, PATHS.project), 'utf8').length);
    const item = (await state(env.root)).items.find((i) => i.id === 'P01');
    await reconcile(env.root);
    expect((await state(env.root)).items.find((i) => i.id === 'P01')?.status).toBe('claimed');
    if (!item?.task_id) throw new Error('sin tarea');
    await work(env.root, env.trustBaseDir, item.task_id, item.scope, env.write);
    const result = await reconcile(env.root);
    expect(result.changes).toEqual([{ id: 'P01', from: 'claimed', to: 'done', task_state: 'COMPLETED' }]);
    expect((await state(env.root)).items.find((i) => i.id === 'P01')?.evidence_hash).toMatch(/^blake3:[0-9a-f]{64}$/);
  });

  it('no reparte a la vez tareas con alcance solapado', async () => {
    const env = await project();
    await planned(env.root, 'full');
    await complete(env, 'P01');
    await complete(env, 'A01');
    const s = await state(env.root);
    const ready = nextItems(s, Number.POSITIVE_INFINITY);
    const all = [...ready.ready.map((i) => i.id), ...ready.held.map((h) => h.id)];
    expect(all.length).toBeGreaterThan(1);
    for (const h of ready.held) await expect(claimItem(env.root, h.id)).rejects.toThrow();
  });

  // Each item is a real submit, about a hundred `git` processes: the second model or private route would add time
  // on Windows ARM64 and no new case. The first check keeps the small plan as varied as the complete one, which
  // `whole-plan.test.ts` walks on Linux and in the nightly run.
  it('recorre un plan reducido hasta la fase done', async () => {
    const env = await project();
    const wholePlan = await planProject(env.root, ANSWERS, { mode: 'full', target: TARGET });
    const plan = await planned(env.root, 'full', undefined, SMALL_ANSWERS);
    // Kind, agent and the kinds it waits for.
    const cases = (items: readonly AutofokerItem[]) => {
      const kinds = new Map(items.map((i) => [i.id, i.kind]));
      const waits = (i: AutofokerItem) => [...new Set(i.deps.map((d) => kinds.get(d)))].sort().join('+');
      return [...new Set(items.map((i) => `${i.kind} ${i.agent} ${waits(i)}`))].sort();
    };
    expect(cases(plan.items)).toEqual(cases(wholePlan.items));
    for (let guard = 0; guard < 60; guard++) {
      const s = await state(env.root);
      const next = nextItems(s, 1);
      if (next.awaiting_approval.includes('D02')) {
        await approveDesign(env.root, { target: TARGET, actor: 'agente', human: false });
        continue;
      }
      const first = next.ready[0];
      if (!first) break;
      await complete(env, first.id);
    }
    const status = await runStatus(env.root);
    expect(status.phase).toBe('done');
    expect(status.counts['done']).toBe((await state(env.root)).items.length);
  }, 120_000);
});

describe('Escenario 5: recuperación', () => {
  it('reconcile es idempotente tras recargar el estado', async () => {
    const env = await project();
    await planned(env.root, 'full');
    await complete(env, 'P01');
    const again = await reconcile(env.root);
    expect(again.changes).toEqual([]);
    const replan = await planned(env.root, 'full');
    expect(replan.replanned?.kept).toContain('P01');
    expect((await state(env.root)).items.find((i) => i.id === 'P01')?.status).toBe('done');
  });

  it('CANCELLED deja el elemento en pausa y tras unpause un nuevo claim crea otra tarea', async () => {
    const env = await project();
    await planned(env.root, 'full');
    await claimItem(env.root, 'P01');
    const first = (await state(env.root)).items.find((i) => i.id === 'P01')?.task_id as string;
    await new TaskStore(env.root).cancel(first);
    await reconcile(env.root);
    const item = (await state(env.root)).items.find((i) => i.id === 'P01');
    expect(item?.status).toBe('paused');
    await expect(claimItem(env.root, 'P01')).rejects.toThrow(/no está listo/);
    await personResumes(env.root, 'P01');
    await claimItem(env.root, 'P01');
    expect((await state(env.root)).items.find((i) => i.id === 'P01')?.task_id).not.toBe(first);
  });

  it('el enfriamiento de un modelo queda en el estado', async () => {
    const env = await project();
    await planned(env.root, 'full');
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    await expect(cooldownModel(env.root, 'inventado', 'rate limit')).rejects.toThrow(/fuera del catálogo/);
    const r = await cooldownModel(env.root, 'cualquiera', 'rate limit', { clock: () => t0, models: null });
    expect(r.until).toBe('2026-01-01T00:30:00.000Z');
    expect((await state(env.root)).cooldowns['cualquiera']).toBe(r.until);
  });
});

describe('Integración con el Baseline Integrity Gate (FTIE-4)', () => {
  it('no reclama una tarea con el plan sin commitear y explica la acción; no crea tarea Foker', async () => {
    const { root } = await project();
    const plan = await planProject(root, ANSWERS, { mode: 'guided', target: TARGET });
    await applyPlan(root, plan, { mode: 'guided' });
    await expect(claimItem(root, 'P01')).rejects.toThrow(/sin commitear fuera de su alcance.*commitea el plan/);
    expect((await state(root)).items.find((i) => i.id === 'P01')?.task_id ?? null).toBeNull();
  });

  it('uncommitted work of a blocked item is named, never to be committed: the claim stays refused', async () => {
    const env = await project();
    await planned(env.root, 'full');
    const s0 = await state(env.root);
    const other = nextItems(s0).ready[0]?.id as string;
    const owner = s0.items.find((i) => i.id !== other && i.kind !== 'approval')?.id as string;
    await new StateStore(env.root).update((s) => {
      const o = s.items.find((i) => i.id === owner) as AutofokerItem;
      o.status = 'blocked';
      o.task_id = 'tsk_01J00000000000000000000000';
      o.scope = ['blocked-work/**'];
    });
    env.write('blocked-work/draft.ts', 'export const draft = 1;\n');
    await expect(claimItem(env.root, other)).rejects.toThrow(
      new RegExp(`de ${owner}, bloqueado y sin validar.*No los commitees`),
    );
  });
});
