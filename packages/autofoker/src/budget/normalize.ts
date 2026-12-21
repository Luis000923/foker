import { FokerError } from '@foker/engine';
import type { Confidence, RawFormat, TokenCounts } from './types.js';

/**
 * Provider usage objects → non-overlapping {@link TokenCounts}. Inclusion rules come from official
 * docs (docs/budget/provider-capabilities.md): each adapter subtracts overlapping categories once.
 * Fields absent from the payload stay `null` (unknown), never zero.
 */
export interface Normalized {
  tokens: TokenCounts;
  confidence: Confidence;
  notes: string[];
}

const MAX = 1e12;
type Raw = Record<string, unknown>;

function int(raw: Raw | undefined, key: string): number | null {
  const value = raw?.[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX)
    throw new FokerError('FKR-INP-001', `usage.${key}: expected a non-negative integer`);
  return value;
}
const obj = (raw: Raw | undefined, key: string): Raw | undefined => {
  const value = raw?.[key];
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : undefined;
};
const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
function minus(total: number | null, part: number | null, label: string): number | null {
  if (total === null) return null;
  if (part === null) return total;
  if (part > total) throw new FokerError('FKR-INP-001', `usage: ${label} exceeds its total`);
  return total - part;
}

/** Anthropic Messages: `input_tokens` already excludes cache reads/writes; thinking is billed as output. */
function anthropic(raw: Raw): Normalized {
  return {
    tokens: {
      input: int(raw, 'input_tokens'),
      output: int(raw, 'output_tokens'),
      cache_read: int(raw, 'cache_read_input_tokens'),
      cache_write: int(raw, 'cache_creation_input_tokens'),
      reasoning: int(obj(raw, 'output_tokens_details'), 'thinking_tokens'),
    },
    confidence: 'high',
    notes: [],
  };
}

/** OpenAI Responses or Chat Completions: cached tokens are part of the input total. */
function openai(raw: Raw): Normalized {
  const responses = raw['input_tokens'] !== undefined || raw['output_tokens'] !== undefined;
  const input = int(raw, responses ? 'input_tokens' : 'prompt_tokens');
  const output = int(raw, responses ? 'output_tokens' : 'completion_tokens');
  const cached = int(obj(raw, responses ? 'input_tokens_details' : 'prompt_tokens_details'), 'cached_tokens');
  const reasoning = int(
    obj(raw, responses ? 'output_tokens_details' : 'completion_tokens_details'),
    'reasoning_tokens',
  );
  return {
    tokens: { input: minus(input, cached, 'cached_tokens'), output, cache_read: cached, cache_write: null, reasoning },
    confidence: 'medium',
    notes: ['reasoning assumed inside output_tokens (NOT_VERIFIED in official reference)'],
  };
}

/** Codex `exec --json` turn.completed usage; follows the OpenAI convention (cached within input). */
function codex(raw: Raw): Normalized {
  const input = int(raw, 'input_tokens');
  const cached = int(raw, 'cached_input_tokens');
  return {
    tokens: {
      input: minus(input, cached, 'cached_input_tokens'),
      output: int(raw, 'output_tokens'),
      cache_read: cached,
      cache_write: null,
      reasoning: int(raw, 'reasoning_output_tokens'),
    },
    confidence: 'medium',
    notes: ['cached and reasoning inclusion follow the OpenAI convention (NOT_VERIFIED for Codex)'],
  };
}

/** Gemini usageMetadata: cached is inside promptTokenCount; thoughts are separate from candidates. */
function gemini(raw: Raw): Normalized {
  const prompt = int(raw, 'promptTokenCount');
  const cached = int(raw, 'cachedContentTokenCount');
  const tool = int(raw, 'toolUsePromptTokenCount');
  const candidates = int(raw, 'candidatesTokenCount');
  const thoughts = int(raw, 'thoughtsTokenCount');
  return {
    tokens: {
      input: add(minus(prompt, cached, 'cachedContentTokenCount'), tool ?? 0),
      output: candidates === null ? null : candidates + (thoughts ?? 0),
      cache_read: cached,
      cache_write: null,
      reasoning: thoughts,
    },
    confidence: 'high',
    notes: [],
  };
}

/** Already normalized counts (Foker's own fields). */
function normalized(raw: Raw): Normalized {
  const tokens: TokenCounts = {
    input: int(raw, 'input'),
    output: int(raw, 'output'),
    cache_read: int(raw, 'cache_read'),
    cache_write: int(raw, 'cache_write'),
    reasoning: int(raw, 'reasoning'),
  };
  if (tokens.reasoning !== null && tokens.output !== null && tokens.reasoning > tokens.output)
    throw new FokerError('FKR-INP-001', 'usage: reasoning is a subset of output and cannot exceed it');
  return { tokens, confidence: 'high', notes: [] };
}

export function normalizeUsage(format: RawFormat, raw: unknown): Normalized {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new FokerError('FKR-INP-001', 'usage: expected an object');
  const r = raw as Raw;
  switch (format) {
    case 'anthropic':
      return anthropic(r);
    case 'openai':
      return openai(r);
    case 'codex':
      return codex(r);
    case 'gemini':
      return gemini(r);
    case 'normalized':
    case 'legacy':
      return normalized(r);
  }
}

/** Tokens that count toward a token budget. Unknown categories contribute nothing but flag the event. */
export function countedTokens(t: TokenCounts, cacheReads: 'count' | 'exclude'): number {
  return (t.input ?? 0) + (t.output ?? 0) + (t.cache_write ?? 0) + (cacheReads === 'count' ? (t.cache_read ?? 0) : 0);
}

/** Input and output are required to call an event complete; cache and reasoning are optional detail. */
export function isComplete(t: TokenCounts): boolean {
  return t.input !== null && t.output !== null;
}
