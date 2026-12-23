import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FokerError } from '@foker/engine';
import { BUDGET_PATHS } from './ledger.js';

/**
 * Activity log and waste detection (issue #26).
 * Metadata only: keys are hashes, content is identified by hash, counts are token numbers.
 * Never store file contents, prompts or tool outputs here.
 */
export type ActivityKind =
  | 'read'
  | 'query'
  | 'context'
  | 'retry'
  | 'delegate'
  | 'validate'
  | 'plan'
  | 'tool_result'
  | 'model_call'
  | 'task_created'
  | 'task_planned'
  | 'context_retrieved'
  | 'delegated'
  | 'retried'
  | 'checkpoint'
  | 'handoff'
  | 'validation'
  | 'reconciled'
  | 'routed'
  | 'adaptive_applied';

export const ACTIVITY_KINDS: readonly ActivityKind[] = [
  'read',
  'query',
  'context',
  'retry',
  'delegate',
  'validate',
  'plan',
  'tool_result',
  'model_call',
  'task_created',
  'task_planned',
  'context_retrieved',
  'delegated',
  'retried',
  'checkpoint',
  'handoff',
  'validation',
  'reconciled',
  'routed',
  'adaptive_applied',
];

/**
 * Who observed the event.
 * - foker_managed: Foker performed or observed it itself (retrieval, planning, claims, checkpoints...).
 * - host_reported: a host told Foker through an official path (`foker autofoker usage`, `foker budget record`).
 * - external_unobservable: a declared gap; Foker cannot see it.
 * - unknown: an old line without a source whose kind is not Foker-internal.
 */
export type ActivitySource = 'foker_managed' | 'host_reported' | 'external_unobservable' | 'unknown';

export const ACTIVITY_SOURCES: readonly ActivitySource[] = [
  'foker_managed',
  'host_reported',
  'external_unobservable',
  'unknown',
];

/** Kinds that only Foker itself can produce. A legacy line of one of these kinds is `foker_managed`. */
const FOKER_INTERNAL_KINDS: ReadonlySet<ActivityKind> = new Set<ActivityKind>([
  'context',
  'context_retrieved',
  'retry',
  'retried',
  'delegate',
  'delegated',
  'validate',
  'validation',
  'plan',
  'task_created',
  'task_planned',
  'checkpoint',
  'handoff',
  'reconciled',
  'routed',
  'adaptive_applied',
]);

/** Source of an event; an old line without one is classified by its kind. */
export function activitySource(event: Pick<ActivityEvent, 'kind'> & { source?: unknown }): ActivitySource {
  if (ACTIVITY_SOURCES.includes(event.source as ActivitySource)) return event.source as ActivitySource;
  return FOKER_INTERNAL_KINDS.has(event.kind) ? 'foker_managed' : 'unknown';
}

export interface ActivityEvent {
  schema: 'foker.budget.activity/1';
  at: string;
  session_id: string | null;
  task_id: string | null;
  agent: string;
  kind: ActivityKind;
  /** sha256-16 of the path, query or command. Never raw text. */
  key: string;
  content_hash: string | null;
  tokens: number | null;
  tier: 'economy' | 'standard' | 'advanced' | 'frontier' | null;
  complexity: 'low' | 'medium' | 'high' | null;
  outcome: 'ok' | 'fail' | null;
  tree_hash: string | null;
  /** True for a deliberate cross-agent or cross-provider check. Never counted as waste. */
  independent: boolean;
  /** Provenance. Missing on lines written before it existed: use `activitySource`. */
  source?: ActivitySource;
  /** Tokens not re-sent thanks to a session reference (local Foker accounting, not provider billing). */
  tokens_saved?: number | null;
  /** Count of items (references, files...) the event covers. */
  refs?: number | null;
  duration_ms?: number | null;
  /** `adaptive_applied` only: effect id, Foker operation and the measured before/after (no content). */
  effect?: string | null;
  operation?: string | null;
  before?: number | null;
  after?: number | null;
  unit?: 'tokens' | 'claims' | 'checkpoints' | 'micro_price' | null;
  /** `limit` and `hold` are never savings; only `measured` tokens are. */
  evidence_kind?: 'limit' | 'hold' | 'measured' | null;
  /** Actual tokens the operation delivered, when known. */
  observed?: number | null;
  /** ISO 4217 code of a `micro_price` effect. */
  currency?: string | null;
}

type OptionalActivityFields =
  | 'source'
  | 'tokens_saved'
  | 'refs'
  | 'duration_ms'
  | 'effect'
  | 'operation'
  | 'before'
  | 'after'
  | 'unit'
  | 'evidence_kind'
  | 'observed'
  | 'currency';
export type ActivityInput = Omit<ActivityEvent, 'schema' | 'at' | 'key' | OptionalActivityFields> &
  Partial<Pick<ActivityEvent, OptionalActivityFields>> & { at?: string; raw_key: string };

const MAX_LINE_BYTES = 2048;
const SAFE_ID = /^[A-Za-z0-9._:@/-]{1,128}$/;
const HASH_FIELD = /^[A-Za-z0-9:._-]{1,100}$/;

export function activityKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function checkedId(value: string | null, name: string): string | null {
  if (value === null) return null;
  if (!SAFE_ID.test(value)) throw new FokerError('FKR-INP-001', `Invalid activity ${name}.`);
  return value;
}

function checkedHash(value: string | null, name: string): string | null {
  if (value === null) return null;
  if (!HASH_FIELD.test(value)) throw new FokerError('FKR-INP-001', `Invalid activity ${name}.`);
  return value;
}

const EFFECT_ID = /^[a-z][a-z0-9_.]{0,63}$/;
const EFFECT_UNITS = ['tokens', 'claims', 'checkpoints', 'micro_price'] as const;

function checkedEffectId(value: string | null | undefined, name: string): string | null {
  if (value === null || value === undefined) return null;
  if (!EFFECT_ID.test(value)) throw new FokerError('FKR-INP-001', `Invalid activity ${name}.`);
  return value;
}

function checkedTokens(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new FokerError('FKR-INP-001', 'Invalid activity tokens.');
  return value;
}

/** Appends one JSON line (O_APPEND + fsync). Returns the stored event. */
export async function recordActivity(
  root: string,
  input: ActivityInput,
  clock: () => number = Date.now,
): Promise<ActivityEvent> {
  if (!ACTIVITY_KINDS.includes(input.kind)) throw new FokerError('FKR-INP-001', 'Invalid activity kind.');
  const event: ActivityEvent = {
    schema: 'foker.budget.activity/1',
    at: input.at ?? new Date(clock()).toISOString(),
    session_id: checkedId(input.session_id, 'session_id'),
    task_id: checkedId(input.task_id, 'task_id'),
    agent: checkedId(input.agent, 'agent') ?? 'unknown',
    kind: input.kind,
    key: activityKey(input.raw_key),
    content_hash: checkedHash(input.content_hash, 'content_hash'),
    tokens: checkedTokens(input.tokens),
    tier: input.tier ?? null,
    complexity: input.complexity ?? null,
    outcome: input.outcome ?? null,
    tree_hash: checkedHash(input.tree_hash, 'tree_hash'),
    independent: input.independent === true,
    source: input.source ?? activitySource({ kind: input.kind }),
    tokens_saved: checkedTokens(input.tokens_saved ?? null),
    refs: checkedTokens(input.refs ?? null),
    duration_ms: checkedTokens(input.duration_ms ?? null),
  };
  // Adaptive evidence is only stored when present, so older events keep their exact shape.
  if (input.effect !== undefined && input.effect !== null) {
    event.effect = checkedEffectId(input.effect, 'effect');
    event.operation = checkedEffectId(input.operation, 'operation');
    event.before = checkedTokens(input.before ?? null);
    event.after = checkedTokens(input.after ?? null);
    if (input.unit && !EFFECT_UNITS.includes(input.unit)) throw new FokerError('FKR-INP-001', 'Invalid activity unit.');
    event.unit = input.unit ?? null;
    if (input.evidence_kind && !['limit', 'hold', 'measured'].includes(input.evidence_kind))
      throw new FokerError('FKR-INP-001', 'Invalid activity evidence kind.');
    event.evidence_kind = input.evidence_kind ?? null;
    event.observed = checkedTokens(input.observed ?? null);
    if (input.currency && !/^[A-Z]{3}$/.test(input.currency))
      throw new FokerError('FKR-INP-001', 'Invalid activity currency.');
    event.currency = input.currency ?? null;
  }
  if (!ACTIVITY_SOURCES.includes(event.source as ActivitySource))
    throw new FokerError('FKR-INP-001', 'Invalid activity source.');
  const line = `${JSON.stringify(event)}\n`;
  if (Buffer.byteLength(line) >= MAX_LINE_BYTES) throw new FokerError('FKR-INP-001', 'Activity event too large.');
  await mkdir(join(root, BUDGET_PATHS.dir), { recursive: true });
  const handle = await open(
    join(root, BUDGET_PATHS.activity),
    constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    // A crashed writer can leave a torn tail without newline; start on a fresh line so this record survives.
    const { size } = await handle.stat();
    let prefix = '';
    if (size > 0) {
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      if (last[0] !== 0x0a) prefix = '\n';
    }
    await handle.write(`${prefix}${line}`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return event;
}

function isEvent(value: unknown): value is ActivityEvent {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v['schema'] === 'foker.budget.activity/1' &&
    typeof v['at'] === 'string' &&
    typeof v['key'] === 'string' &&
    typeof v['agent'] === 'string' &&
    typeof v['kind'] === 'string' &&
    ACTIVITY_KINDS.includes(v['kind'] as ActivityKind)
  );
}

/** Reads all events in file order. Torn or invalid lines are skipped. */
export async function readActivity(root: string): Promise<ActivityEvent[]> {
  let text: string;
  try {
    text = await readFile(join(root, BUDGET_PATHS.activity), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const events: ActivityEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isEvent(parsed)) events.push({ ...parsed, source: activitySource(parsed) });
    } catch {
      // torn line from a crashed writer
    }
  }
  return events;
}

export type WasteRule =
  | 'repeated-read'
  | 'duplicate-query'
  | 'full-context-rebuild'
  | 'identical-retry'
  | 'redundant-delegation'
  | 'oversized-context'
  | 'repeated-validation'
  | 'repeated-planning'
  | 'expensive-model'
  | 'long-tool-result'
  | 'irrelevant-transfer'
  | 'redundant-handoff';

export interface WasteFinding {
  rule: WasteRule;
  evidence: 'confirmed' | 'suspected';
  /** True when the repetition is necessary redundancy (for example an independent review). */
  justified: boolean;
  justification: string | null;
  count: number;
  tokens_wasted: number | null;
  task_id: string | null;
  agent: string | null;
  detail: string;
  /** Sources of the events behind the finding (metric provenance). */
  provenance: ActivitySource[];
}

export interface WasteOptions {
  oversized_context_tokens: number;
  long_tool_result_tokens: number;
  rebuild_min_tokens: number;
}

export const DEFAULT_WASTE_OPTIONS: WasteOptions = {
  oversized_context_tokens: 20_000,
  long_tool_result_tokens: 8_000,
  rebuild_min_tokens: 2_000,
};

interface Group2 {
  /** The repeated events (the cost of the repetition). */
  repeats: ActivityEvent[];
  /** Repeated events and the earlier events they repeat: both sides of each repetition. */
  involved: ActivityEvent[];
}

interface Hit {
  key: string;
  previous: ActivityEvent;
  event: ActivityEvent;
}

/** Walks events in order; a hit is an event that repeats the previous event with the same key. */
function scanHits(
  events: ActivityEvent[],
  keyOf: (event: ActivityEvent) => string,
  isRepeat: (previous: ActivityEvent, event: ActivityEvent) => boolean,
): Hit[] {
  const last = new Map<string, ActivityEvent>();
  const hits: Hit[] = [];
  for (const event of events) {
    const key = keyOf(event);
    const previous = last.get(key);
    if (previous && isRepeat(previous, event)) hits.push({ key, previous, event });
    last.set(key, event);
  }
  return hits;
}

function group(hits: Hit[]): Map<string, Group2> {
  const groups = new Map<string, Group2>();
  for (const hit of hits) {
    const entry = groups.get(hit.key) ?? { repeats: [], involved: [] };
    entry.repeats.push(hit.event);
    entry.involved.push(hit.previous, hit.event);
    groups.set(hit.key, entry);
  }
  return groups;
}

const scan = (
  events: ActivityEvent[],
  keyOf: (event: ActivityEvent) => string,
  isRepeat: (previous: ActivityEvent, event: ActivityEvent) => boolean,
): Map<string, Group2> => group(scanHits(events, keyOf, isRepeat));

interface Group {
  task_id: string | null;
  events: ActivityEvent[];
}

const sum = (events: ActivityEvent[]): number => events.reduce((total, e) => total + (e.tokens ?? 0), 0);
const sourcesOf = (events: ActivityEvent[]): ActivitySource[] => [...new Set(events.map(activitySource))].sort();
/** Confirmed only when Foker itself observed every event behind the finding, both sides of a repetition. */
const evidenceOf = (events: ActivityEvent[]): 'confirmed' | 'suspected' =>
  events.length > 0 && events.every((e) => activitySource(e) === 'foker_managed') ? 'confirmed' : 'suspected';
const FINDING_KINDS = {
  context: ['context', 'context_retrieved'],
  retry: ['retry', 'retried', 'model_call'],
  delegate: ['delegate', 'delegated'],
  validate: ['validate', 'validation'],
} as const;
const isKind = (event: ActivityEvent, kinds: readonly ActivityKind[]): boolean => kinds.includes(event.kind);

/** Pure analysis. Same events and options always give the same findings, in a stable order. */
export function detectWaste(
  events: ActivityEvent[],
  options: Partial<WasteOptions> = {},
): { findings: WasteFinding[]; tokens_wasted_confirmed: number; tokens_wasted_suspected: number } {
  const opts: WasteOptions = { ...DEFAULT_WASTE_OPTIONS, ...options };
  const findings: WasteFinding[] = [];

  // Scope = session + task. Repetition across sessions or tasks is not waste.
  const scopes = new Map<string, Group>();
  for (const event of events) {
    const id = `${event.session_id ?? ''}\u0000${event.task_id ?? ''}`;
    const group = scopes.get(id) ?? { task_id: event.task_id, events: [] };
    group.events.push(event);
    scopes.set(id, group);
  }

  const push = (finding: Omit<WasteFinding, 'provenance'>, involved: ActivityEvent[]): void => {
    findings.push({ ...finding, provenance: sourcesOf(involved) });
  };

  for (const { task_id, events: list } of scopes.values()) {
    const kindOf = (kinds: readonly ActivityKind[]): ActivityEvent[] => list.filter((e) => isKind(e, kinds));
    const emit = (
      rule: WasteRule,
      groups: Map<string, Group2>,
      describe: (key: string, group: Group2) => string,
      detail: { justified?: { why: string }; hashEvidence?: boolean } = {},
    ): void => {
      for (const [key, group] of groups) {
        push(
          {
            rule,
            evidence: detail.hashEvidence
              ? group.involved.some((e) => activitySource(e) === 'external_unobservable')
                ? 'suspected'
                : 'confirmed'
              : evidenceOf(group.involved),
            justified: Boolean(detail.justified),
            justification: detail.justified?.why ?? null,
            count: group.repeats.length,
            tokens_wasted: detail.justified ? 0 : sum(group.repeats),
            task_id,
            agent: group.repeats[0]?.agent ?? null,
            detail: describe(key, group),
          },
          group.involved,
        );
      }
    };

    // repeated-read / duplicate-query: same key and same content as the immediately previous one.
    // Both sides are content-hashed observations, so the evidence stays confirmed.
    for (const [kind, rule] of [
      ['read', 'repeated-read'],
      ['query', 'duplicate-query'],
    ] as const) {
      const groups = scan(
        kindOf([kind]).filter((e) => e.content_hash !== null),
        (e) => e.key,
        // A changed content hash resets the baseline: reading it again is necessary, not waste.
        (previous, event) => previous.content_hash === event.content_hash,
      );
      // Equal content hashes on both sides are deterministic evidence whoever reported them; gaps are not.
      emit(rule, groups, (key) => `${kind} key ${key} repeated with unchanged content`, { hashEvidence: true });
    }

    // full-context-rebuild: the same context set delivered again above the size floor.
    emit(
      'full-context-rebuild',
      scan(
        kindOf(FINDING_KINDS.context).filter(
          (e) => e.content_hash !== null && (e.tokens ?? 0) >= opts.rebuild_min_tokens,
        ),
        (e) => e.content_hash as string,
        () => true,
      ),
      (hash) => `context set ${hash} rebuilt in full; use a session reference`,
    );

    // identical-retry: same key retried after a failure with no change to the tree (a retry without progress).
    emit(
      'identical-retry',
      scan(
        kindOf(FINDING_KINDS.retry),
        (e) => e.key,
        (previous, event) =>
          previous.outcome === 'fail' && previous.tree_hash !== null && previous.tree_hash === event.tree_hash,
      ),
      (key) => `key ${key} retried after failure with an unchanged tree`,
    );

    // redundant-delegation: same delegate key while the earlier one did not fail.
    {
      const hits = scanHits(
        kindOf(FINDING_KINDS.delegate),
        (e) => e.key,
        (previous) => previous.outcome !== 'fail',
      );
      emit(
        'redundant-delegation',
        group(hits.filter((h) => !h.event.independent)),
        (key) => `delegation ${key} repeated although the first did not fail`,
      );
      emit(
        'redundant-delegation',
        group(hits.filter((h) => h.event.independent)),
        (key) => `delegation ${key} repeated as an independent check`,
        { justified: { why: 'independent review by a different agent or provider' } },
      );
    }

    // repeated-validation: same check on the same tree after a pass.
    emit(
      'repeated-validation',
      scan(
        kindOf(FINDING_KINDS.validate),
        (e) => e.key,
        (previous, event) =>
          previous.outcome === 'ok' && previous.tree_hash !== null && previous.tree_hash === event.tree_hash,
      ),
      (key) => `validation ${key} reran on an unchanged tree that already passed`,
    );

    // repeated-planning: a legacy plan more than twice, or a task plan with identical content more than once.
    {
      const plans = new Map<string, ActivityEvent[]>();
      for (const event of kindOf(['plan', 'task_planned'])) {
        if (event.content_hash === null) continue;
        const bucket = plans.get(event.content_hash) ?? [];
        bucket.push(event);
        plans.set(event.content_hash, bucket);
      }
      for (const [hash, bucket] of plans) {
        const allowed = bucket.every((e) => e.kind === 'task_planned') ? 1 : 2;
        if (bucket.length <= allowed) continue;
        const extra = bucket.slice(allowed);
        push(
          {
            rule: 'repeated-planning',
            evidence: evidenceOf(bucket),
            justified: false,
            justification: null,
            count: extra.length,
            tokens_wasted: sum(extra),
            task_id,
            agent: extra[0]?.agent ?? null,
            detail: `plan ${hash} produced ${bucket.length} times`,
          },
          bucket,
        );
      }
    }

    // redundant-handoff: the same handoff content sent again in one scope.
    emit(
      'redundant-handoff',
      scan(
        kindOf(['handoff']).filter((e) => e.content_hash !== null),
        (e) => e.content_hash as string,
        () => true,
      ),
      (hash) => `handoff ${hash} re-sent with unchanged content`,
    );

    // expensive-model: advanced or frontier tier on low-complexity work. Suspected only.
    {
      const bucket = list.filter(
        (e) => e.kind === 'model_call' && (e.tier === 'advanced' || e.tier === 'frontier') && e.complexity === 'low',
      );
      if (bucket.length > 0) {
        push(
          {
            rule: 'expensive-model',
            evidence: 'suspected',
            justified: false,
            justification: null,
            count: bucket.length,
            tokens_wasted: null,
            task_id,
            agent: bucket[0]?.agent ?? null,
            detail: 'advanced or frontier model used for low-complexity work',
          },
          bucket,
        );
      }
    }

    // long-tool-result / oversized-context: size thresholds. Suspected only.
    for (const event of list) {
      if (event.kind === 'tool_result' && (event.tokens ?? 0) > opts.long_tool_result_tokens) {
        push(
          {
            rule: 'long-tool-result',
            evidence: 'suspected',
            justified: false,
            justification: null,
            count: 1,
            tokens_wasted: (event.tokens ?? 0) - opts.long_tool_result_tokens,
            task_id,
            agent: event.agent,
            detail: `tool result ${event.key} above ${opts.long_tool_result_tokens} tokens`,
          },
          [event],
        );
      }
      if (isKind(event, FINDING_KINDS.context) && (event.tokens ?? 0) > opts.oversized_context_tokens) {
        push(
          {
            rule: 'oversized-context',
            evidence: 'suspected',
            justified: false,
            justification: null,
            count: 1,
            tokens_wasted: (event.tokens ?? 0) - opts.oversized_context_tokens,
            task_id,
            agent: event.agent,
            detail: `context ${event.key} above ${opts.oversized_context_tokens} tokens`,
          },
          [event],
        );
      }
    }

    // irrelevant-transfer: delivered context never read or used later in the same scope.
    // Evaluated only when the scope has some usage events, otherwise there is no evidence either way.
    {
      const usage = list.filter((e) => e.kind === 'read' || e.kind === 'tool_result' || e.kind === 'query');
      if (usage.length > 0) {
        const unused = list.filter(
          (e, index) =>
            isKind(e, FINDING_KINDS.context) &&
            !list.slice(index + 1).some((later) => usage.includes(later) && later.key === e.key),
        );
        if (unused.length > 0) {
          push(
            {
              rule: 'irrelevant-transfer',
              evidence: 'suspected',
              justified: false,
              justification: null,
              count: unused.length,
              tokens_wasted: sum(unused),
              task_id,
              agent: unused[0]?.agent ?? null,
              detail: `${unused.length} delivered context item(s) never used afterwards`,
            },
            [...unused, ...usage],
          );
        }
      }
    }
  }

  let confirmed = 0;
  let suspected = 0;
  for (const finding of findings) {
    if (finding.justified) continue;
    if (finding.evidence === 'confirmed') confirmed += finding.tokens_wasted ?? 0;
    else suspected += finding.tokens_wasted ?? 0;
  }
  return { findings, tokens_wasted_confirmed: confirmed, tokens_wasted_suspected: suspected };
}
