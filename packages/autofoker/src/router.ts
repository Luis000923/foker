import { MODEL_TIERS, type ModelTier } from '@foker/integrations';
import type { AutofokerItem, AutofokerModel, AutofokerModels } from '@foker/schemas';
import type { AdaptiveDecision } from './budget/adaptive.js';

/**
 * Model Router (ADR-043 §4). Funciones puras: clasifican la tarea, calculan el nivel requerido y
 * eligen el modelo más barato del catálogo que sea elegible. Nunca inventan modelos ni precios: sin
 * catálogo devuelven solo el nivel y `binding: "inherit"`.
 */

export type Capability = NonNullable<AutofokerModel['capabilities']>[number];
export type Kind = AutofokerItem['kind'];

export const tierIndex = (tier: ModelTier) => MODEL_TIERS.indexOf(tier);
const tierAt = (index: number): ModelTier =>
  MODEL_TIERS[Math.max(0, Math.min(MODEL_TIERS.length - 1, index))] as ModelTier;

/** Nivel base por tipo de tarea (tabla orientativa del encargo, §6). */
export const KIND_BASE: Readonly<Record<Kind, number>> = {
  docs: 0,
  approval: 0,
  // Writing code or tests is never economy work (ADR-057); a wide refactor still reaches `advanced` by its scope.
  test: 1,
  fix: 1,
  component: 1,
  design: 1,
  data: 1,
  feature: 1,
  refactor: 1,
  architecture: 2,
  security: 2,
  orchestration: 3,
};

/** Términos que elevan el riesgo: errores aquí cuestan caro (auth, datos, dinero, secretos). */
const RISK = [
  ['auth', /\b(auth\w*|login|sesi[oó]n|session|password|contrase[nñ]a|oauth|sso|jwt|token)\b/i],
  ['payments', /\b(pago\w*|payment\w*|stripe|checkout|billing|factura\w*)\b/i],
  ['data', /\b(migraci[oó]n\w*|migration\w*|schema|esquema|delete|borrad\w*)\b/i],
  ['security', /\b(secret\w*|secreto\w*|permis\w*|permission\w*|crypt\w*|segur\w*|security|webhook\w*|vulnerab\w*)\b/i],
] as const;

export interface TaskFeatures {
  kind: Kind;
  agentFloor: ModelTier;
  scopeSize: number;
  risk: string[];
  deps: number;
  escalations: number;
  contextTokens: number | null;
  needs: Capability[];
}

/** Características deterministas de un elemento del backlog. */
export function classifyTask(
  item: Pick<AutofokerItem, 'title' | 'kind' | 'scope' | 'deps' | 'escalations' | 'scope_default'>,
  agentFloor: ModelTier = 'economy',
  contextTokens: number | null = null,
): TaskFeatures {
  // A default scope lists what an agent may touch in the whole project: neither its length nor its names say anything
  // about this task. Counting them sent every step of a small migration to the most expensive model.
  const scope = item.scope_default ? [] : item.scope;
  const text = `${item.title} ${scope.join(' ')}`;
  const risk = RISK.filter(([, re]) => re.test(text)).map(([name]) => name);
  const needs: Capability[] = item.kind === 'approval' ? [] : ['code', 'tools'];
  if (contextTokens !== null && contextTokens > 100_000) needs.push('long-context');
  return {
    kind: item.kind,
    agentFloor,
    scopeSize: scope.length,
    risk,
    deps: item.deps.length,
    escalations: item.escalations,
    contextTokens,
    needs,
  };
}

export interface TierDecision {
  tier: ModelTier;
  reasons: string[];
}

/** Nivel requerido: base del tipo, +1 por alcance grande, +1 por riesgo, suelo del rol, +1 por escalado. */
export function requiredTier(
  features: TaskFeatures,
  preference: AutofokerModels['preference'] = 'balanced',
): TierDecision {
  const reasons: string[] = [];
  let level = KIND_BASE[features.kind];
  reasons.push(`tipo ${features.kind} → ${tierAt(level)}`);
  if (features.scopeSize > 6) {
    level += 1;
    reasons.push(`alcance amplio (${features.scopeSize} globs) +1`);
  }
  // El riesgo eleva hasta `advanced` como máximo: `frontier` se reserva a la orquestación y a escalados.
  const RISK_CAP = tierIndex('advanced');
  if (features.risk.length && level < RISK_CAP) {
    level += 1;
    reasons.push(`riesgo ${features.risk.join(',')} +1`);
    if (preference === 'quality' && level < RISK_CAP) {
      level += 1;
      reasons.push('preferencia quality con riesgo +1');
    }
  }
  if (features.kind === 'approval')
    return { tier: 'economy', reasons: ['aprobación: la decide el gate o la persona, no un modelo'] };
  const floor = tierIndex(features.agentFloor);
  if (level < floor) {
    level = floor;
    reasons.push(`suelo del rol ${features.agentFloor}`);
  }
  if (features.escalations > 0) {
    level += features.escalations;
    reasons.push(`escalado tras ${features.escalations} fallo(s) +${features.escalations}`);
  }
  return { tier: tierAt(level), reasons };
}

export type HostTarget = 'claude-code' | 'codex' | 'opencode' | 'antigravity' | 'devin';

export interface RouteInput {
  config: AutofokerModels | null;
  features: TaskFeatures;
  agent: string;
  host?: HostTarget;
  /** Modelos con enfriamiento activo (error o límite de uso) → ISO de fin. */
  cooldowns?: Record<string, string | undefined>;
  now?: number;
  /** Consumo ya registrado (ledger de presupuesto, ADR-055). */
  spent?: { tokens: number; cost: number };
  /**
   * Observed retry probability per tier (ADR-055). With it, models of a sufficient tier are ranked by
   * expected effective cost (price × expected attempts), so a cheap model that is retried often does
   * not win. Never lowers the required tier and never overrides a person's preference.
   */
  retryRates?: Partial<Record<ModelTier, number>>;
}

export interface RouteDecision {
  required_tier: ModelTier;
  tier: ModelTier;
  model: string | null;
  provider: string | null;
  /** Id que entiende el anfitrión pedido, si el catálogo lo declara. */
  host_model: string | null;
  /** `model`: hay modelo concreto; `inherit`: el anfitrión usa el suyo; `manual`: el anfitrión no admite elegirlo. */
  binding: 'model' | 'inherit' | 'manual';
  blocked: 'budget' | 'cancelled' | 'no-eligible' | null;
  fallback_used: boolean;
  estimated_tokens: number | null;
  estimated_cost: number | null;
  reasons: string[];
  /** Token Budget adaptive plan (advisory: preview only; adaptive: applied). Absent when no budget applies. */
  adaptive?: AdaptiveDecision;
}

/** Anfitriones cuyo modelo por subagente está documentado (no verificado en ejecución: FKR-070). */
export const HOSTS_WITH_AGENT_MODEL: readonly HostTarget[] = ['claude-code', 'codex', 'opencode'];

function providerEnabled(config: AutofokerModels, provider: string): boolean {
  const providers = config.providers ?? {};
  if (Object.keys(providers).length === 0) return true;
  return providers[provider]?.enabled === true;
}

/** Motivo por el que un modelo no es elegible, o `null` si lo es (sin mirar el nivel). */
export function ineligible(
  config: AutofokerModels,
  model: AutofokerModel,
  features: TaskFeatures,
  cooldowns: Record<string, string | undefined>,
  now: number,
): string | null {
  if (!providerEnabled(config, model.provider)) return `proveedor ${model.provider} desactivado`;
  if (model.authorized !== true) return 'no autorizado por la persona';
  const until = cooldowns[model.id];
  if (until && Date.parse(until) > now) return `en enfriamiento hasta ${until}`;
  const missing = features.needs.filter((c) => model.capabilities && !model.capabilities.includes(c));
  if (missing.length) return `sin capacidad ${missing.join(',')}`;
  if (
    features.contextTokens !== null &&
    model.context_tokens !== undefined &&
    model.context_tokens < features.contextTokens
  )
    return `contexto ${model.context_tokens} < ${features.contextTokens}`;
  return null;
}

const price = (m: AutofokerModel) =>
  m.cost?.input_per_mtok !== undefined || m.cost?.output_per_mtok !== undefined
    ? (m.cost?.input_per_mtok ?? 0) + (m.cost?.output_per_mtok ?? 0)
    : Number.POSITIVE_INFINITY;

/** Orden de preferencia: menor nivel suficiente, luego menor precio conocido, luego id. */
export function rank(models: AutofokerModel[]): AutofokerModel[] {
  return [...models].sort(
    (a, b) => tierIndex(a.tier) - tierIndex(b.tier) || price(a) - price(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Expected attempts for a retry probability p (geometric): 1 / (1 - p), p capped at 0.9. */
const attempts = (p: number | undefined) => 1 / (1 - Math.min(0.9, Math.max(0, p ?? 0)));

/**
 * Like {@link rank}, but when retry rates are known and every candidate has a price, orders by
 * price × expected attempts (then tier, then id). Without data it is exactly {@link rank}.
 */
export function rankEffective(
  models: AutofokerModel[],
  retryRates: Partial<Record<ModelTier, number>> | undefined,
  reasons: string[] = [],
): AutofokerModel[] {
  const base = rank(models);
  if (!retryRates || !Object.keys(retryRates).length || base.some((m) => !Number.isFinite(price(m)))) return base;
  const effective = (m: AutofokerModel) => price(m) * attempts(retryRates[m.tier]);
  const ordered = [...base].sort(
    (a, b) =>
      effective(a) - effective(b) || tierIndex(a.tier) - tierIndex(b.tier) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  if (ordered[0] && base[0] && ordered[0].id !== base[0].id)
    reasons.push(
      `coste efectivo esperado: ${ordered[0].id} (${effective(ordered[0]).toFixed(2)}) < ${base[0].id} (${effective(base[0]).toFixed(2)}) por reintentos`,
    );
  return ordered;
}

/** Retry probability per tier from the backlog: items escalated or failed at that tier. Needs ≥ 5 samples. */
export function retryRatesFromItems(
  items: { tier?: ModelTier | null; escalations: number; status: string }[],
  minSamples = 5,
): Partial<Record<ModelTier, number>> {
  const counts = new Map<ModelTier, { n: number; retried: number }>();
  for (const item of items) {
    if (!item.tier) continue;
    const c = counts.get(item.tier) ?? { n: 0, retried: 0 };
    c.n += 1;
    if (item.escalations > 0 || item.status === 'failed') c.retried += 1;
    counts.set(item.tier, c);
  }
  const out: Partial<Record<ModelTier, number>> = {};
  for (const [tier, c] of counts) if (c.n >= minSamples) out[tier] = c.retried / c.n;
  return out;
}

function estimate(config: AutofokerModels, features: TaskFeatures): number | null {
  return config.budget?.per_task_tokens ?? features.contextTokens ?? null;
}

function costOf(model: AutofokerModel, tokens: number | null): number | null {
  if (tokens === null || model.cost?.input_per_mtok === undefined) return null;
  // Estimación conservadora: todo el presupuesto de la tarea al precio de entrada; la salida real se registra aparte.
  return (tokens / 1_000_000) * model.cost.input_per_mtok;
}

/** Decide el modelo de una tarea. Pura y determinista para la misma entrada. */
export function route(input: RouteInput): RouteDecision {
  const { config, features, agent } = input;
  const required = requiredTier(features, config?.preference);
  const reasons = [...required.reasons];
  const base: RouteDecision = {
    required_tier: required.tier,
    tier: required.tier,
    model: null,
    provider: null,
    host_model: null,
    binding: 'inherit',
    blocked: null,
    fallback_used: false,
    estimated_tokens: null,
    estimated_cost: null,
    reasons,
  };
  if (input.host && !HOSTS_WITH_AGENT_MODEL.includes(input.host)) {
    reasons.push(`${input.host} no admite modelo por subagente: el brief indica el nivel y decide la persona`);
    base.binding = 'manual';
  }
  if (!config?.models?.length) {
    reasons.push('catálogo vacío: el anfitrión usa su modelo actual');
    return base;
  }
  const now = input.now ?? Date.now();
  const cooldowns = input.cooldowns ?? {};
  const byId = new Map(config.models.map((m) => [m.id, m]));
  const enough = (m: AutofokerModel) => tierIndex(m.tier) >= tierIndex(required.tier);
  const why = (m: AutofokerModel) => ineligible(config, m, features, cooldowns, now);

  let chosen: AutofokerModel | undefined;
  const preferred =
    agent === 'foker-orchestrator' ? (config.orchestrator ?? config.agents?.[agent]) : config.agents?.[agent];
  if (preferred) {
    const model = byId.get(preferred);
    const problem = model ? why(model) : 'no está en el catálogo';
    if (model && !problem) {
      if (enough(model) || features.escalations === 0) {
        chosen = model;
        reasons.push(
          enough(model)
            ? `preferencia de la persona para ${agent}: ${model.id}`
            : `preferencia de la persona para ${agent}: ${model.id} (por debajo de ${required.tier}; se respeta)`,
        );
      } else reasons.push(`preferencia ${preferred} ignorada: insuficiente tras escalado`);
    } else {
      reasons.push(`preferencia ${preferred} no elegible: ${problem}`);
      for (const id of config.fallback?.[preferred] ?? []) {
        const candidate = byId.get(id);
        if (candidate && !why(candidate) && enough(candidate)) {
          chosen = candidate;
          base.fallback_used = true;
          reasons.push(`fallback de ${preferred}: ${id}`);
          break;
        }
      }
    }
  }
  if (!chosen) {
    const candidates = rankEffective(
      config.models.filter((m) => enough(m)),
      input.retryRates,
      reasons,
    );
    for (const model of candidates) {
      const problem = why(model);
      if (!problem) {
        chosen = model;
        break;
      }
      reasons.push(`${model.id} descartado: ${problem}`);
      const fallback = (config.fallback?.[model.id] ?? [])
        .map((id) => byId.get(id))
        .find((m): m is AutofokerModel => !!m && !why(m) && enough(m));
      if (fallback) {
        chosen = fallback;
        base.fallback_used = true;
        reasons.push(`fallback de ${model.id}: ${fallback.id}`);
        break;
      }
    }
  }
  if (!chosen) {
    reasons.push(`ningún modelo autorizado de nivel ≥ ${required.tier}: requiere intervención humana`);
    return { ...base, blocked: 'no-eligible' };
  }
  const tokens = estimate(config, features);
  const cost = costOf(chosen, tokens);
  const spent = input.spent ?? { tokens: 0, cost: 0 };
  const decision: RouteDecision = {
    ...base,
    tier: chosen.tier,
    model: chosen.id,
    provider: chosen.provider,
    host_model:
      input.host && input.host !== 'antigravity' && input.host !== 'devin'
        ? (chosen.host_ids?.[input.host] ?? null)
        : null,
    binding: base.binding === 'manual' ? 'manual' : 'model',
    estimated_tokens: tokens,
    estimated_cost: cost,
  };
  if (decision.binding === 'model' && input.host && !decision.host_model) {
    decision.binding = 'inherit';
    reasons.push(`${chosen.id} no declara host_ids.${input.host}: el anfitrión hereda`);
  }
  const budget = config.budget ?? {};
  if (budget.max_tokens !== undefined && tokens !== null && spent.tokens + tokens > budget.max_tokens) {
    reasons.push(`presupuesto de tokens agotado (${spent.tokens} + ${tokens} > ${budget.max_tokens})`);
    return { ...decision, blocked: 'budget' };
  }
  if (budget.max_cost !== undefined && spent.cost + (cost ?? 0) > budget.max_cost) {
    reasons.push(`presupuesto de coste agotado (${spent.cost} + ${cost ?? 0} > ${budget.max_cost})`);
    return { ...decision, blocked: 'budget' };
  }
  return decision;
}

/**
 * A strictly cheaper model that may replace `decision` under budget pressure (ADR-055 amendment), or null.
 * Never below the required tier, never over a person's preference or fallback list, never for escalated work,
 * never a model the host cannot select.
 */
export function cheaperModel(input: RouteInput, decision: RouteDecision): AutofokerModel | null {
  const { config, features, agent, host } = input;
  if (!config?.models?.length || !decision.model || decision.blocked) return null;
  if (config.preference === 'quality' || decision.fallback_used || features.escalations > 0) return null;
  if (decision.binding === 'manual' || (host && !decision.host_model)) return null;
  const preferred =
    agent === 'foker-orchestrator' ? (config.orchestrator ?? config.agents?.[agent]) : config.agents?.[agent];
  if (preferred) return null;
  const current = config.models.find((m) => m.id === decision.model);
  if (!current || !Number.isFinite(price(current))) return null;
  const effective = (m: AutofokerModel) => price(m) * attempts(input.retryRates?.[m.tier]);
  // Prices in different currencies cannot be compared.
  const currency = (m: AutofokerModel) => m.cost?.currency ?? 'USD';
  const now = input.now ?? Date.now();
  const candidates = config.models.filter(
    (m) =>
      m.provider === current.provider &&
      currency(m) === currency(current) &&
      tierIndex(m.tier) >= tierIndex(decision.required_tier) &&
      !ineligible(config, m, features, input.cooldowns ?? {}, now) &&
      (m.cost?.input_per_mtok ?? 0) <= (current.cost?.input_per_mtok ?? 0) &&
      (m.cost?.output_per_mtok ?? 0) <= (current.cost?.output_per_mtok ?? 0) &&
      m.cost?.input_per_mtok !== undefined &&
      m.cost?.output_per_mtok !== undefined &&
      price(m) < price(current) &&
      effective(m) < effective(current) &&
      (!host || !decision.host_model || Boolean(m.host_ids?.[host as 'claude-code'])),
  );
  return rank(candidates).sort((a, b) => effective(a) - effective(b))[0] ?? null;
}

/**
 * Modelo por rol para `foker sync`: el que el router elegiría para una tarea típica del rol (nivel
 * mínimo del rol, sin riesgo). Solo devuelve roles con id para ese anfitrión.
 */
export function roleModels(
  config: AutofokerModels | null,
  roles: { name: string; tier?: ModelTier }[],
  host: 'claude-code' | 'codex' | 'opencode',
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, decision] of roleDecisions(config, roles, host))
    if (decision.host_model) out[name] = decision.host_model;
  return out;
}

/** Effort per role for the Claude Code adapter: the one declared by the model that {@link roleModels} binds. */
export function roleEfforts(
  config: AutofokerModels | null,
  roles: { name: string; tier?: ModelTier }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, decision] of roleDecisions(config, roles, 'claude-code')) {
    const effort = config?.models?.find((m) => m.id === decision.model)?.effort;
    if (decision.host_model && effort) out[name] = effort;
  }
  return out;
}

function roleDecisions(
  config: AutofokerModels | null,
  roles: { name: string; tier?: ModelTier }[],
  host: 'claude-code' | 'codex' | 'opencode',
): [string, RouteDecision][] {
  if (!config?.models?.length) return [];
  return roles.flatMap((role) => {
    if (!role.tier) return [];
    const features = classifyTask({ title: '', kind: 'docs', scope: [], deps: [], escalations: 0 }, role.tier);
    return [[role.name, route({ config, features, agent: role.name, host, spent: { tokens: 0, cost: 0 } })]];
  });
}
