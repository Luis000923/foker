import { FokerError } from '@foker/engine';
import type { AutofokerModels } from '@foker/schemas';
import { BUDGET_PATHS, countedOf } from './budget/ledger.js';
import { formatMoney, parseMoney } from './budget/money.js';
import { catalogPrices, openBudget } from './budget/project.js';
import type { Billing, RawFormat, UsageEvent } from './budget/types.js';

/**
 * Consumo informado por el anfitrión (ADR-043 §11, ADR-055). Foker no observa las llamadas al
 * proveedor: registra lo que el anfitrión reporta. Desde ADR-055 la única fuente es el ledger de
 * presupuesto (`.foker/budget/usage.jsonl`); los registros antiguos de `.foker/autofoker/usage.jsonl`
 * se leen como eventos heredados. El coste solo es «real» si viene del proveedor; con el precio del
 * catálogo se marca como estimado.
 */
export interface UsageRecord {
  at: string;
  item: string | null;
  task_id: string | null;
  agent: string;
  model: string | null;
  host: string | null;
  /** `null`: the host did not report it (unknown, not zero). */
  input_tokens: number | null;
  output_tokens: number | null;
  cost: number | null;
  currency: string | null;
  cost_source: 'provider' | 'catalog-estimate' | 'unknown';
  event_id: string;
}

export interface UsageInput {
  item?: string;
  task_id?: string;
  agent: string;
  model?: string;
  host?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost?: number;
  currency?: string;
  event_id?: string;
  session_id?: string;
  operation_id?: string;
  billing?: Billing;
  /** Raw provider usage object instead of the counts above. */
  raw?: { format: RawFormat; usage: unknown };
}

const count = (value: number | undefined, name: string) => {
  if (value === undefined) return null;
  if (!Number.isInteger(value) || value < 0 || value > 1e12) throw new FokerError('FKR-INP-001', `${name} inválido`);
  return value;
};

function toRecord(e: UsageEvent): UsageRecord {
  return {
    at: e.at,
    item: e.item,
    task_id: e.task_id,
    agent: e.agent,
    model: e.model,
    host: e.provider,
    input_tokens:
      e.tokens.input === null ? null : e.tokens.input + (e.tokens.cache_read ?? 0) + (e.tokens.cache_write ?? 0),
    output_tokens: e.tokens.output,
    cost: e.cost.amount === null ? null : Number(e.cost.amount),
    currency: e.cost.currency,
    cost_source:
      e.cost.source === 'PROVIDER_REPORTED'
        ? 'provider'
        : e.cost.source === 'ESTIMATED'
          ? 'catalog-estimate'
          : 'unknown',
    event_id: e.event_id,
  };
}

export async function recordUsage(
  root: string,
  input: UsageInput,
  models: AutofokerModels | null,
  clock?: () => number,
): Promise<UsageRecord> {
  if (!/^foker-[a-z0-9-]+$/.test(input.agent)) throw new FokerError('FKR-INP-001', 'agent inválido');
  if (input.cost !== undefined && !(input.cost >= 0)) throw new FokerError('FKR-INP-001', 'cost inválido');
  const { ledger } = await openBudget(root, { models, ...(clock ? { clock } : {}) });
  const model = input.model ? models?.models?.find((m) => m.id === input.model) : undefined;
  // A claim reserves `claim-<task_id>`: usage reported for that task settles against it.
  let operation = input.operation_id;
  let session = input.session_id;
  if (!operation && input.task_id) {
    const { state } = await ledger.snapshot();
    const claim = state.reservations[`claim-${input.task_id}`];
    if (claim) {
      operation = claim.operation_id;
      // Usage counts toward the same run scope the claim reserved against.
      session ??= claim.scopes.find((k) => k.startsWith('session:'))?.slice('session:'.length);
    }
  }
  const result = await ledger.record({
    agent: input.agent,
    ...(input.event_id ? { event_id: input.event_id } : {}),
    ...(input.item ? { item: input.item } : {}),
    ...(input.task_id ? { task_id: input.task_id } : {}),
    ...(session ? { session_id: session } : {}),
    ...(operation ? { operation_id: operation } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(model?.provider ? { provider: model.provider } : input.host ? { provider: input.host } : {}),
    format: input.raw?.format ?? 'normalized',
    usage: input.raw?.usage ?? {
      input: count(input.input_tokens, 'input_tokens'),
      output: count(input.output_tokens, 'output_tokens'),
      cache_read: count(input.cache_read_tokens, 'cache_read_tokens'),
      cache_write: count(input.cache_write_tokens, 'cache_write_tokens'),
    },
    ...(input.cost !== undefined
      ? { cost: { amount: input.cost, currency: input.currency ?? model?.cost?.currency ?? 'USD' } }
      : {}),
    billing: input.billing ?? 'unknown',
    prices: catalogPrices(models, input.model),
  });
  return toRecord(result.event);
}

export async function readUsage(root: string): Promise<UsageRecord[]> {
  const { ledger } = await openBudget(root, { models: null });
  return (await ledger.readLog()).events.map(toRecord);
}

/** Gasto acumulado para el control de presupuesto del router (una sola fuente: el ledger). */
export async function spentSoFar(
  root: string,
  models?: AutofokerModels | null,
): Promise<{ tokens: number; cost: number }> {
  const { ledger } = await openBudget(root, models === undefined ? {} : { models });
  const { state, totals } = await ledger.snapshot();
  const project = totals.get('project');
  if (!project) return { tokens: 0, cost: 0 };
  const currency = models?.models?.find((m) => m.cost?.currency)?.cost?.currency;
  const costs = currency ? [project.cost[currency] ?? '0'] : Object.values(project.cost);
  return {
    tokens: countedOf(project, state.settings.cache_reads),
    cost: Number(formatMoney(costs.reduce((s, v) => s + parseMoney(v), 0n))),
  };
}

type Bucket = { calls: number; input_tokens: number; output_tokens: number; cost: number; cost_unknown: number };
const empty = (): Bucket => ({ calls: 0, input_tokens: 0, output_tokens: 0, cost: 0, cost_unknown: 0 });

/** `--cost`: consumo por agente, tarea y modelo, separando coste del proveedor y estimado. */
export async function costReport(root: string, models: AutofokerModels | null) {
  const records = await readUsage(root);
  const group = (key: (r: UsageRecord) => string) => {
    const out: Record<string, Bucket> = {};
    for (const r of records) {
      const k = key(r);
      const bucket = out[k] ?? empty();
      out[k] = bucket;
      bucket.calls += 1;
      bucket.input_tokens += r.input_tokens ?? 0;
      bucket.output_tokens += r.output_tokens ?? 0;
      if (r.cost === null) bucket.cost_unknown += 1;
      else bucket.cost += r.cost;
    }
    return out;
  };
  const total = group(() => 'total')['total'] ?? empty();
  const sum = (source: UsageRecord['cost_source']) =>
    Number(
      formatMoney(
        records
          .filter((r) => r.cost_source === source && r.cost !== null)
          .reduce((s, r) => s + parseMoney(r.cost as number), 0n),
      ),
    );
  return {
    total,
    by_agent: group((r) => r.agent),
    by_item: group((r) => r.item ?? '(sin tarea)'),
    by_model: group((r) => r.model ?? '(modelo del anfitrión)'),
    provider_cost: sum('provider'),
    estimated_cost: sum('catalog-estimate'),
    budget: models?.budget ?? null,
    source: BUDGET_PATHS.usage,
    note: 'Tokens y costes informados por el anfitrión; "catalog-estimate" usa los precios de models.yaml. Detalle: foker budget report.',
  };
}
