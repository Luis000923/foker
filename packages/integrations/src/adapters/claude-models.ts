/**
 * Anthropic and Claude Code specifics of the Model Router (ADR-057). This is the only place in the source with
 * Claude model ids: the router, the planner and the other adapters stay provider-neutral. Nothing here is active
 * until a person authorizes it into `foker/config/models.yaml` (`foker models use anthropic`).
 */

/** Effort levels accepted by the `effort` field of a Claude Code subagent. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

/** Date the ids, prices and limits below were read from the official documentation. */
export const ANTHROPIC_CATALOG_DATE = '2026-12-22';
/** Claude Code version that Opus 5.6 and Sonnet 5.6 require, from the official model documentation. */
export const ANTHROPIC_MIN_CLAUDE_CODE = '2.1.354';

/**
 * Full ids, not aliases: a family alias in a subagent runs on the parent's version when the parent belongs to the
 * same family, and it resolves to other versions on third-party platforms. Prices are USD per million tokens.
 * Haiku 5.5 costs 0.5/2.5 for prompts over 100K tokens; the catalogue holds the base price.
 */
export const ANTHROPIC_MODELS = [
  {
    id: 'claude-haiku-5-5',
    provider: 'anthropic',
    tier: 'economy',
    capabilities: ['code', 'tools', 'vision', 'long-context', 'reasoning'],
    context_tokens: 1_000_000,
    cost: { input_per_mtok: 0.1, output_per_mtok: 0.5, currency: 'USD' },
    effort: 'medium',
  },
  {
    id: 'claude-sonnet-5-6',
    provider: 'anthropic',
    tier: 'standard',
    capabilities: ['code', 'tools', 'vision', 'long-context', 'reasoning'],
    context_tokens: 1_000_000,
    cost: { input_per_mtok: 2, output_per_mtok: 10, currency: 'USD' },
    effort: 'medium',
  },
  {
    id: 'claude-opus-5-6',
    provider: 'anthropic',
    tier: 'frontier',
    capabilities: ['code', 'tools', 'vision', 'long-context', 'reasoning'],
    context_tokens: 1_000_000,
    cost: { input_per_mtok: 4, output_per_mtok: 20, currency: 'USD' },
    effort: 'medium',
  },
] as const;

/** Catalogue entries for `foker/config/models.yaml`. `authorized` is the person's decision, never a default. */
export function anthropicPreset(authorized: boolean) {
  return {
    models: ANTHROPIC_MODELS.map(({ effort, capabilities, cost, ...m }) => ({
      ...m,
      authorized,
      capabilities: [...capabilities],
      cost: { ...cost },
      effort,
      host_ids: { 'claude-code': m.id },
    })),
    orchestrator: 'claude-opus-5-6',
    // Upwards only: an unavailable model is never replaced by a weaker one. Opus has none, so the router blocks.
    fallback: { 'claude-haiku-5-5': ['claude-sonnet-5-6'], 'claude-sonnet-5-6': ['claude-opus-5-6'] },
  };
}

const ALIASES = ['haiku', 'sonnet', 'opus', 'fable'] as const;

/** Value that the `model` parameter of the Agent tool accepts (an alias, never a full id), or `null`. */
export function claudeModelAlias(hostModel: string): string | null {
  const id = hostModel.toLowerCase();
  if ((ALIASES as readonly string[]).includes(id)) return id;
  return ALIASES.find((a) => new RegExp(`(^|[./:@])claude-${a}-`).test(id)) ?? null;
}

export interface Delegation {
  agent: string;
  /** Value for the `model` parameter of the Agent tool; `null` means omit the parameter. */
  model: string | null;
  /**
   * `frontmatter`: the generated agent already pins the routed model. `parameter`: pass `model`. `inherit`: neither
   * the router nor the agent file chose a model. `declared`: only the agent file did (a person's edit or a stale
   * sync). `unbound`: the routed model cannot be selected; delegating would run another, so callers must block.
   */
  via: 'frontmatter' | 'parameter' | 'inherit' | 'declared' | 'unbound';
  /** With `parameter`: `false` when the alias may resolve to another version than the routed id. */
  exact?: boolean;
}

/** How to run `agent` on the routed model in Claude Code, given the `model` its generated file declares. */
export function claudeDelegation(agent: string, hostModel: string | null, declared: string | null): Delegation {
  if (!hostModel) return { agent, model: null, via: declared ? 'declared' : 'inherit' };
  if (declared === hostModel) return { agent, model: null, via: 'frontmatter' };
  const alias = claudeModelAlias(hostModel);
  if (!alias) return { agent, model: null, via: 'unbound' };
  const exact = alias === hostModel.toLowerCase() || ANTHROPIC_MODELS.some((m) => m.id === hostModel);
  return { agent, model: alias, via: 'parameter', exact };
}
