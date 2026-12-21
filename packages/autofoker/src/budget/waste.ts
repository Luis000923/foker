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
  | 'model_call';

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
];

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
  tier: 'economy' | 'standard' | 'premium' | null;
  complexity: 'low' | 'medium' | 'high' | null;
  outcome: 'ok' | 'fail' | null;
  tree_hash: string | null;
  /** True for a deliberate cross-agent or cross-provider check. Never counted as waste. */
  independent: boolean;
}

export type ActivityInput = Omit<ActivityEvent, 'schema' | 'at' | 'key'> & { at?: string; raw_key: string };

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
  };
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
      if (isEvent(parsed)) events.push(parsed);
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
  | 'irrelevant-transfer';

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

interface Group {
  task_id: string | null;
  events: ActivityEvent[];
}

const sum = (events: ActivityEvent[]): number => events.reduce((total, e) => total + (e.tokens ?? 0), 0);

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

  const push = (finding: WasteFinding): void => {
    findings.push(finding);
  };

  for (const { task_id, events: list } of scopes.values()) {
    // repeated-read / duplicate-query: same key and same content as the immediately previous one.
    for (const [kind, rule] of [
      ['read', 'repeated-read'],
      ['query', 'duplicate-query'],
    ] as const) {
      const lastHash = new Map<string, string>();
      const repeats = new Map<string, ActivityEvent[]>();
      for (const event of list.filter((e) => e.kind === kind)) {
        if (event.content_hash === null) continue;
        // A changed content hash resets the baseline: reading it again is necessary, not waste.
        if (lastHash.get(event.key) === event.content_hash) {
          const bucket = repeats.get(event.key) ?? [];
          bucket.push(event);
          repeats.set(event.key, bucket);
        }
        lastHash.set(event.key, event.content_hash);
      }
      for (const [key, bucket] of repeats) {
        push({
          rule,
          evidence: 'confirmed',
          justified: false,
          justification: null,
          count: bucket.length,
          tokens_wasted: sum(bucket),
          task_id,
          agent: bucket[0]?.agent ?? null,
          detail: `${kind} key ${key} repeated with unchanged content`,
        });
      }
    }

    // full-context-rebuild: the same context set delivered again above the size floor.
    {
      const seen = new Set<string>();
      const repeats = new Map<string, ActivityEvent[]>();
      for (const event of list.filter((e) => e.kind === 'context')) {
        if (event.content_hash === null || (event.tokens ?? 0) < opts.rebuild_min_tokens) continue;
        if (seen.has(event.content_hash)) {
          const bucket = repeats.get(event.content_hash) ?? [];
          bucket.push(event);
          repeats.set(event.content_hash, bucket);
        }
        seen.add(event.content_hash);
      }
      for (const [hash, bucket] of repeats) {
        push({
          rule: 'full-context-rebuild',
          evidence: 'confirmed',
          justified: false,
          justification: null,
          count: bucket.length,
          tokens_wasted: sum(bucket),
          task_id,
          agent: bucket[0]?.agent ?? null,
          detail: `context set ${hash} rebuilt in full; use a session reference`,
        });
      }
    }

    // identical-retry: same key retried after a failure with no change to the tree.
    {
      const last = new Map<string, ActivityEvent>();
      const repeats = new Map<string, ActivityEvent[]>();
      for (const event of list.filter((e) => e.kind === 'retry' || e.kind === 'model_call')) {
        const previous = last.get(event.key);
        if (
          previous &&
          previous.outcome === 'fail' &&
          previous.tree_hash !== null &&
          previous.tree_hash === event.tree_hash
        ) {
          const bucket = repeats.get(event.key) ?? [];
          bucket.push(event);
          repeats.set(event.key, bucket);
        }
        last.set(event.key, event);
      }
      for (const [key, bucket] of repeats) {
        push({
          rule: 'identical-retry',
          evidence: 'confirmed',
          justified: false,
          justification: null,
          count: bucket.length,
          tokens_wasted: sum(bucket),
          task_id,
          agent: bucket[0]?.agent ?? null,
          detail: `key ${key} retried after failure with an unchanged tree`,
        });
      }
    }

    // redundant-delegation: same delegate key while the earlier one did not fail.
    {
      const prior = new Map<string, ActivityEvent>();
      const waste = new Map<string, ActivityEvent[]>();
      const justified = new Map<string, ActivityEvent[]>();
      for (const event of list.filter((e) => e.kind === 'delegate')) {
        const previous = prior.get(event.key);
        if (previous && previous.outcome !== 'fail') {
          const target = event.independent ? justified : waste;
          const bucket = target.get(event.key) ?? [];
          bucket.push(event);
          target.set(event.key, bucket);
        }
        prior.set(event.key, event);
      }
      for (const [key, bucket] of waste) {
        push({
          rule: 'redundant-delegation',
          evidence: 'confirmed',
          justified: false,
          justification: null,
          count: bucket.length,
          tokens_wasted: sum(bucket),
          task_id,
          agent: bucket[0]?.agent ?? null,
          detail: `delegation ${key} repeated although the first did not fail`,
        });
      }
      for (const [key, bucket] of justified) {
        push({
          rule: 'redundant-delegation',
          evidence: 'confirmed',
          justified: true,
          justification: 'independent review by a different agent or provider',
          count: bucket.length,
          tokens_wasted: 0,
          task_id,
          agent: bucket[0]?.agent ?? null,
          detail: `delegation ${key} repeated as an independent check`,
        });
      }
    }

    // repeated-validation: same check on the same tree after a pass.
    {
      const last = new Map<string, ActivityEvent>();
      const repeats = new Map<string, ActivityEvent[]>();
      for (const event of list.filter((e) => e.kind === 'validate')) {
        const previous = last.get(event.key);
        if (
          previous &&
          previous.outcome === 'ok' &&
          previous.tree_hash !== null &&
          previous.tree_hash === event.tree_hash
        ) {
          const bucket = repeats.get(event.key) ?? [];
          bucket.push(event);
          repeats.set(event.key, bucket);
        }
        last.set(event.key, event);
      }
      for (const [key, bucket] of repeats) {
        push({
          rule: 'repeated-validation',
          evidence: 'confirmed',
          justified: false,
          justification: null,
          count: bucket.length,
          tokens_wasted: sum(bucket),
          task_id,
          agent: bucket[0]?.agent ?? null,
          detail: `validation ${key} reran on an unchanged tree that already passed`,
        });
      }
    }

    // repeated-planning: more than two plans with the same content in one task.
    {
      const plans = new Map<string, ActivityEvent[]>();
      for (const event of list.filter((e) => e.kind === 'plan')) {
        if (event.content_hash === null) continue;
        const bucket = plans.get(event.content_hash) ?? [];
        bucket.push(event);
        plans.set(event.content_hash, bucket);
      }
      for (const [hash, bucket] of plans) {
        if (bucket.length <= 2) continue;
        const extra = bucket.slice(2);
        push({
          rule: 'repeated-planning',
          evidence: 'confirmed',
          justified: false,
          justification: null,
          count: extra.length,
          tokens_wasted: sum(extra),
          task_id,
          agent: extra[0]?.agent ?? null,
          detail: `plan ${hash} produced ${bucket.length} times`,
        });
      }
    }

    // expensive-model: premium tier on low-complexity work. Suspected only.
    {
      const bucket = list.filter((e) => e.kind === 'model_call' && e.tier === 'premium' && e.complexity === 'low');
      if (bucket.length > 0) {
        push({
          rule: 'expensive-model',
          evidence: 'suspected',
          justified: false,
          justification: null,
          count: bucket.length,
          tokens_wasted: null,
          task_id,
          agent: bucket[0]?.agent ?? null,
          detail: 'premium model used for low-complexity work',
        });
      }
    }

    // long-tool-result / oversized-context: size thresholds. Suspected only.
    for (const event of list) {
      if (event.kind === 'tool_result' && (event.tokens ?? 0) > opts.long_tool_result_tokens) {
        push({
          rule: 'long-tool-result',
          evidence: 'suspected',
          justified: false,
          justification: null,
          count: 1,
          tokens_wasted: (event.tokens ?? 0) - opts.long_tool_result_tokens,
          task_id,
          agent: event.agent,
          detail: `tool result ${event.key} above ${opts.long_tool_result_tokens} tokens`,
        });
      }
      if (event.kind === 'context' && (event.tokens ?? 0) > opts.oversized_context_tokens) {
        push({
          rule: 'oversized-context',
          evidence: 'suspected',
          justified: false,
          justification: null,
          count: 1,
          tokens_wasted: (event.tokens ?? 0) - opts.oversized_context_tokens,
          task_id,
          agent: event.agent,
          detail: `context ${event.key} above ${opts.oversized_context_tokens} tokens`,
        });
      }
    }

    // irrelevant-transfer: delivered context never read or used later in the same scope.
    // Evaluated only when the scope has some usage events, otherwise there is no evidence either way.
    {
      const usage = list.filter((e) => e.kind === 'read' || e.kind === 'tool_result' || e.kind === 'query');
      if (usage.length > 0) {
        const unused = list.filter(
          (e, index) =>
            e.kind === 'context' &&
            !list.slice(index + 1).some((later) => usage.includes(later) && later.key === e.key),
        );
        if (unused.length > 0) {
          push({
            rule: 'irrelevant-transfer',
            evidence: 'suspected',
            justified: false,
            justification: null,
            count: unused.length,
            tokens_wasted: sum(unused),
            task_id,
            agent: unused[0]?.agent ?? null,
            detail: `${unused.length} delivered context item(s) never used afterwards`,
          });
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
