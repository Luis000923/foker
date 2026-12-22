import { FokerError } from '@foker/engine';
import { anthropicPreset } from '@foker/integrations';
import type { AutofokerModels } from '@foker/schemas';
import { validate } from '@foker/schemas';
import { parseDocument } from 'yaml';
import { PATHS } from './store.js';

/** Presets offered by `foker models use <name>`. */
export const MODEL_PRESETS = ['anthropic'] as const;

export interface PresetResult {
  content: string;
  config: AutofokerModels;
  changed: boolean;
  /** Anthropic models of the previous catalogue that the preset replaced (only with `force`). */
  replaced: string[];
  /** Choices of the person that change: references to a model that is gone, or a provider that was disabled. */
  dropped: string[];
}

/**
 * Merges the Anthropic preset into the text of `foker/config/models.yaml`. Pure. Comments, budget, execution, other
 * providers and the preferences of the person are kept. A catalogue that already has Anthropic models is the
 * person's: it changes only with `force`. `authorized: true` must come from a person's confirmation (the caller).
 */
export function applyAnthropicPreset(
  text: string,
  options: { authorized: boolean; force?: boolean } = { authorized: false },
): PresetResult {
  const document = parseDocument(text);
  if (document.errors.length)
    throw new FokerError('FKR-CFG-001', `${PATHS.models}: ${document.errors[0]?.message ?? 'YAML inválido'}`);
  const previous = (document.toJS() ?? {}) as AutofokerModels;
  const preset = anthropicPreset(options.authorized);
  const models = previous.models ?? [];
  const own = models.filter((m) => m.provider === 'anthropic');
  const others = models.filter((m) => m.provider !== 'anthropic');
  if (JSON.stringify(own) === JSON.stringify(preset.models))
    return { content: text, config: previous, changed: false, replaced: [], dropped: [] };
  if (own.length && !options.force)
    throw Object.assign(
      new FokerError(
        'FKR-INP-001',
        `${PATHS.models} ya declara modelos de Anthropic (${own.map((m) => m.id).join(', ')}); se conservan.`,
      ),
      { hint: 'foker models use anthropic --force (copia en .foker/backups/)' },
    );
  const next = [...others, ...preset.models];
  const ids = new Set<string>(next.map((m) => m.id));
  const replaced = own.map((m) => m.id).filter((id) => !ids.has(id));
  const dropped: string[] = [];

  document.setIn(['schema_version'], 1);
  document.setIn(['models'], document.createNode(next));
  if (previous.providers?.['anthropic']?.enabled === false) dropped.push('providers.anthropic: enabled false → true');
  // With an empty `providers` every provider is enabled: adding one entry would silently disable the others.
  if (Object.keys(previous.providers ?? {}).length || !others.length)
    document.setIn(['providers'], document.createNode({ ...previous.providers, anthropic: { enabled: true } }));
  // The person's choice of orchestrator wins while it exists.
  if (previous.orchestrator && !ids.has(previous.orchestrator)) dropped.push(`orchestrator: ${previous.orchestrator}`);
  if (!previous.orchestrator || !ids.has(previous.orchestrator)) document.setIn(['orchestrator'], preset.orchestrator);
  const fallback: Record<string, string[]> = { ...preset.fallback };
  for (const [id, list] of Object.entries(previous.fallback ?? {})) {
    const kept = (list ?? []).filter((x) => ids.has(x));
    if (ids.has(id) && kept.length) fallback[id] = kept;
    if (!ids.has(id) || kept.length < (list ?? []).length) dropped.push(`fallback.${id}`);
  }
  document.setIn(['fallback'], document.createNode(fallback));
  for (const [agent, id] of Object.entries(previous.agents ?? {}))
    if (id && !ids.has(id)) {
      document.deleteIn(['agents', agent]);
      dropped.push(`agents.${agent}: ${id}`);
    }
  const config = document.toJS() as AutofokerModels;
  const result = validate('autofoker-models', config);
  if (!result.ok)
    throw new FokerError(
      'FKR-CFG-001',
      `${PATHS.models}: ${result.issues.map((i) => `${i.path || '/'} ${i.message}`).join('; ')}`,
    );
  return { content: document.toString({ lineWidth: 0 }), config, changed: true, replaced, dropped };
}
