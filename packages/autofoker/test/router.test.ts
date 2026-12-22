import type { AutofokerItem, AutofokerModels } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import { classifyTask, requiredTier, roleModels, route } from '../src/index.js';

/** Escenario 3: asignación inteligente de modelos. Catálogo ficticio: ids genéricos, sin nombres reales. */
const CATALOG: AutofokerModels = {
  schema_version: 1,
  preference: 'balanced',
  providers: { alpha: { enabled: true }, beta: { enabled: false } },
  models: [
    {
      id: 'eco',
      provider: 'alpha',
      tier: 'economy',
      authorized: true,
      cost: { input_per_mtok: 1, output_per_mtok: 4 },
      host_ids: { 'claude-code': 'alias-eco' },
    },
    {
      id: 'mid',
      provider: 'alpha',
      tier: 'standard',
      authorized: true,
      cost: { input_per_mtok: 3, output_per_mtok: 12 },
      host_ids: { 'claude-code': 'alias-mid', codex: 'codex-mid' },
    },
    {
      id: 'mid-cheap',
      provider: 'alpha',
      tier: 'standard',
      authorized: false,
      cost: { input_per_mtok: 0.5, output_per_mtok: 1 },
    },
    {
      id: 'adv',
      provider: 'alpha',
      tier: 'advanced',
      authorized: true,
      cost: { input_per_mtok: 10, output_per_mtok: 40 },
      host_ids: { 'claude-code': 'alias-adv' },
    },
    { id: 'top', provider: 'alpha', tier: 'frontier', authorized: true, host_ids: { 'claude-code': 'alias-top' } },
    { id: 'beta-top', provider: 'beta', tier: 'frontier', authorized: true, cost: { input_per_mtok: 0.1 } },
  ],
  fallback: { mid: ['adv'] },
  budget: { per_task_tokens: 100_000, max_tokens: 1_000_000 },
};

const item = (
  over: Partial<AutofokerItem>,
): Pick<AutofokerItem, 'title' | 'kind' | 'scope' | 'deps' | 'escalations'> => ({
  title: 'Tarea',
  kind: 'feature',
  scope: ['src/a.ts'],
  deps: [],
  escalations: 0,
  ...over,
});
const decide = (
  over: Partial<AutofokerItem>,
  agent = 'foker-frontend',
  floor: 'economy' | 'standard' | 'advanced' | 'frontier' = 'economy',
  extra = {},
) => route({ config: CATALOG, features: classifyTask(item(over), floor), agent, now: 0, ...extra });

describe('Model Router', () => {
  it('tareas sencillas → económico; funcionalidades → intermedio; seguridad/arquitectura → avanzado; orquestación → máximo', () => {
    expect(decide({ kind: 'docs', title: 'README' }).model).toBe('eco');
    // ADR-057: tests, fixes, components and bounded refactors are engineering work, never economy.
    for (const kind of ['test', 'fix', 'component', 'refactor'] as const)
      expect(decide({ kind, title: 'Lista' }).model, kind).toBe('mid');
    const wide = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((d) => `${d}/**`);
    expect(decide({ kind: 'refactor', title: 'Lista', scope: wide }).model).toBe('adv');
    expect(decide({ kind: 'feature', title: 'Lista de tareas' }).model).toBe('mid');
    expect(decide({ kind: 'security', title: 'Revisión ASVS' }).model).toBe('adv');
    expect(decide({ kind: 'architecture', title: 'Módulos' }).model).toBe('adv');
    expect(decide({ kind: 'orchestration', title: 'Plan' }, 'foker-orchestrator').model).toBe('top');
  });

  it('el riesgo (auth, pagos) sube un nivel y queda razonado', () => {
    const d = decide({ kind: 'feature', title: 'Login con sesión' });
    expect(d.required_tier).toBe('advanced');
    expect(d.reasons.join(' ')).toMatch(/riesgo auth/);
  });

  it('el suelo del rol se respeta y cada fallo escala un nivel', () => {
    expect(decide({ kind: 'docs' }, 'foker-architect', 'advanced').model).toBe('adv');
    expect(decide({ kind: 'docs', escalations: 1 }).required_tier).toBe('standard');
    expect(decide({ kind: 'test', escalations: 1 }).required_tier).toBe('advanced');
    expect(decide({ kind: 'docs', escalations: 3 }).required_tier).toBe('frontier');
  });

  it('nunca elige modelos no autorizados ni de proveedores desactivados aunque sean más baratos', () => {
    const d = decide({ kind: 'feature' });
    expect(d.model).toBe('mid');
    expect(d.reasons.join(' ')).toMatch(/mid-cheap descartado: no autorizado/);
    const top = decide({ kind: 'orchestration' }, 'foker-orchestrator');
    expect(top.model).toBe('top');
    expect(top.reasons.join(' ')).toMatch(/beta-top descartado: proveedor beta desactivado/);
  });

  it('fallback ante enfriamiento por error o límite de uso', () => {
    const d = decide({ kind: 'feature' }, 'foker-frontend', 'economy', {
      cooldowns: { mid: '2999-01-01T00:00:00.000Z' },
    });
    expect(d.model).toBe('adv');
    expect(d.fallback_used).toBe(true);
    const expired = decide({ kind: 'feature' }, 'foker-frontend', 'economy', {
      cooldowns: { mid: '1970-01-01T00:00:00.000Z' },
    });
    expect(expired.model).toBe('mid');
  });

  it('control de presupuesto: bloquea en lugar de degradar el nivel', () => {
    const d = decide({ kind: 'feature' }, 'foker-frontend', 'economy', { spent: { tokens: 950_000, cost: 0 } });
    expect(d.blocked).toBe('budget');
    expect(d.model).toBe('mid');
    const capped = route({
      config: { ...CATALOG, budget: { per_task_tokens: 100_000, max_cost: 0.2 } },
      features: classifyTask(item({ kind: 'feature' })),
      agent: 'foker-frontend',
      spent: { tokens: 0, cost: 0 },
    });
    expect(capped.estimated_cost).toBeCloseTo(0.3);
    expect(capped.blocked).toBe('budget');
  });

  it('preferencia de la persona por rol y bindings por anfitrión', () => {
    const config = { ...CATALOG, agents: { 'foker-qa': 'adv' } };
    const d = route({ config, features: classifyTask(item({ kind: 'test' })), agent: 'foker-qa', host: 'claude-code' });
    expect(d.model).toBe('adv');
    expect(d.host_model).toBe('alias-adv');
    expect(d.binding).toBe('model');
    const codex = route({
      config: CATALOG,
      features: classifyTask(item({ kind: 'docs' })),
      agent: 'foker-qa',
      host: 'codex',
    });
    expect(codex.model).toBe('eco');
    expect(codex.binding).toBe('inherit');
  });

  it('no simula capacidades: sin catálogo hereda y en anfitriones sin modelo por subagente es manual', () => {
    const none = route({ config: null, features: classifyTask(item({ kind: 'feature' })), agent: 'foker-frontend' });
    expect(none).toMatchObject({ model: null, binding: 'inherit', required_tier: 'standard' });
    const devin = route({
      config: CATALOG,
      features: classifyTask(item({ kind: 'feature' })),
      agent: 'foker-frontend',
      host: 'devin',
    });
    expect(devin.binding).toBe('manual');
    expect(devin.host_model).toBeNull();
  });

  it('sin modelo elegible pide intervención humana', () => {
    const d = route({
      config: { schema_version: 1, models: [{ id: 'x', provider: 'alpha', tier: 'economy', authorized: false }] },
      features: classifyTask(item({ kind: 'feature' })),
      agent: 'foker-frontend',
    });
    expect(d.blocked).toBe('no-eligible');
  });

  it('determinista: misma entrada, misma decisión', () => {
    expect(decide({ kind: 'feature', title: 'Pagos con Stripe' })).toEqual(
      decide({ kind: 'feature', title: 'Pagos con Stripe' }),
    );
    expect(requiredTier(classifyTask(item({ kind: 'approval' }), 'frontier')).tier).toBe('economy');
  });

  it('roleModels da a foker sync el id nativo por rol', () => {
    const models = roleModels(
      CATALOG,
      [
        { name: 'foker-qa', tier: 'economy' },
        { name: 'foker-security', tier: 'advanced' },
        { name: 'foker-implementer' },
      ],
      'claude-code',
    );
    expect(models).toEqual({ 'foker-qa': 'alias-eco', 'foker-security': 'alias-adv' });
    expect(roleModels(null, [{ name: 'foker-qa', tier: 'economy' }], 'claude-code')).toEqual({});
  });
});
