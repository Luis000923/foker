import { createHash } from 'node:crypto';
import type { AutofokerModels } from '@foker/schemas';
import { loadModels } from '../store.js';
import { BudgetLedger, type RecordInput } from './ledger.js';

/** Opens the project's ledger with the models.yaml budget as the project ceiling. */
export async function openBudget(
  root: string,
  options: { clock?: () => number; models?: AutofokerModels | null } = {},
) {
  const models = options.models !== undefined ? options.models : await loadModels(root).catch(() => null);
  const legacy = models?.budget
    ? {
        ...models.budget,
        ...(models.models?.find((m) => m.cost?.currency)?.cost?.currency
          ? { currency: models.models.find((m) => m.cost?.currency)?.cost?.currency as string }
          : {}),
      }
    : null;
  return {
    ledger: new BudgetLedger(root, { ...(options.clock ? { clock: options.clock } : {}), legacyBudget: legacy }),
    models,
  };
}

/** Catalog prices of a model with a version derived from them: a price change is a new version. */
export function catalogPrices(
  models: AutofokerModels | null,
  modelId: string | null | undefined,
): RecordInput['prices'] {
  const model = modelId ? models?.models?.find((m) => m.id === modelId) : undefined;
  if (!model?.cost || (model.cost.input_per_mtok === undefined && model.cost.output_per_mtok === undefined))
    return null;
  const version = `models.yaml:${createHash('sha256')
    .update(JSON.stringify([model.id, model.cost]))
    .digest('hex')
    .slice(0, 12)}`;
  return {
    ...(model.cost.input_per_mtok !== undefined ? { input_per_mtok: model.cost.input_per_mtok } : {}),
    ...(model.cost.output_per_mtok !== undefined ? { output_per_mtok: model.cost.output_per_mtok } : {}),
    currency: model.cost.currency ?? 'USD',
    version,
  };
}
