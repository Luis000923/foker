import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, truncate, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicJson, FokerError, withLock } from '@foker/engine';
import { formatIssues, validate } from '@foker/schemas';
import { sanitizeText } from '../protect.js';
import { readInside } from '../store.js';
import { recordFokerActivity } from './activity-hook.js';
import { DEFAULT_ADAPTIVE_THRESHOLDS, loosensAdaptiveThresholds, validateAdaptiveThresholds } from './adaptive.js';
import { costOfTokens, formatMoney, parseMoney } from './money.js';
import { countedTokens, isComplete, normalizeUsage } from './normalize.js';
import {
  type Billing,
  BUDGET_MODES,
  BUDGET_PHASES,
  type BudgetMode,
  type BudgetPhase,
  type BudgetSettings,
  type BudgetState,
  type Confidence,
  type IncreaseRequest,
  type LimitChange,
  type Measurement,
  type RawFormat,
  type Reservation,
  type ScopeTotals,
  type TokenCounts,
  type TokenLimit,
  type UsageEvent,
} from './types.js';

/** Local budget state (ADR-055). Everything under `.foker/` is machine-local and git-ignored. */
export const BUDGET_PATHS = {
  dir: '.foker/budget',
  state: '.foker/budget/state.json',
  usage: '.foker/budget/usage.jsonl',
  activity: '.foker/budget/activity.jsonl',
  lock: '.foker/budget/budget.lock',
  recovered: '.foker/budget/recovered',
  reports: '.foker/budget/reports',
  /** Pre-ADR-055 usage log written by `autofoker usage`; read as legacy events, never rewritten. */
  legacyUsage: '.foker/autofoker/usage.jsonl',
} as const;

/** Default phase split (issue #26 hypothesis, configurable). Ratios sum to exactly 1. */
export const DEFAULT_ALLOCATION: Record<BudgetPhase, string> = {
  exploration: '0.06',
  planning: '0.10',
  implementation: '0.48',
  testing: '0.16',
  review: '0.10',
  contingency: '0.10',
};

const MAX_TERMINAL_RESERVATIONS = 1000;
const MAX_HISTORY = 200;
const ID = /^[A-Za-z0-9._:@/-]{1,128}$/;

export function defaultBudgetState(now: string): BudgetState {
  return {
    schema: 'foker.budget.state/1',
    mode: 'observe',
    created_at: now,
    updated_at: now,
    limits: {},
    defaults: {},
    settings: {
      cache_reads: 'count',
      reservation_ttl_s: 3600,
      retention_days: null,
      allocation: null,
      protected_phases: ['testing', 'review'],
      adaptive_thresholds: { ...DEFAULT_ADAPTIVE_THRESHOLDS },
    },
    reservations: {},
    requests: {},
    compacted: { through: null, events: 0, ids: [], totals: {} },
    history: [],
  };
}

/** Fills fields that older state files may lack; never overrides a stored value. */
export function withStateDefaults(data: BudgetState, now: string): BudgetState {
  const base = defaultBudgetState(typeof data.created_at === 'string' ? data.created_at : now);
  return {
    ...base,
    ...data,
    settings: {
      ...base.settings,
      ...data.settings,
      adaptive_thresholds: { ...base.settings.adaptive_thresholds, ...data.settings?.adaptive_thresholds },
    },
    compacted: { ...base.compacted, ...data.compacted },
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value as Record<string, unknown>)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
const sha = (text: string, length = 32) => createHash('sha256').update(text).digest('hex').slice(0, length);
export function eventSha(event: Omit<UsageEvent, 'sha'> | UsageEvent): string {
  const { sha: _ignored, ...rest } = event as UsageEvent;
  return sha(canonical(rest));
}
/** Identity of an event's content, excluding when Foker stored it (duplicates compare equal). */
const contentKey = (e: UsageEvent) => {
  const { sha: _s, recorded_at: _r, ...rest } = e;
  return canonical(rest);
};
const idHash = (eventId: string) => sha(eventId, 16);

function id(value: string | null | undefined, name: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (!ID.test(value)) throw new FokerError('FKR-INP-001', `${name}: invalid identifier`);
  return value;
}

/** Scope keys an event or reservation counts toward. Each event adds once to each distinct key. */
export function scopeKeys(s: {
  session_id?: string | null;
  task_id?: string | null;
  agent?: string | null;
  provider?: string | null;
  model?: string | null;
  phase?: BudgetPhase | null;
}): string[] {
  const keys = ['project'];
  if (s.session_id) keys.push(`session:${s.session_id}`);
  if (s.task_id) keys.push(`task:${s.task_id}`);
  if (s.agent) keys.push(`agent:${s.agent}`);
  if (s.provider) keys.push(`provider:${s.provider}`);
  if (s.model) keys.push(`model:${s.model}`);
  if (s.phase) keys.push(s.task_id ? `task:${s.task_id}/phase:${s.phase}` : `phase:${s.phase}`);
  return keys;
}

export function parseScope(scope: string): string {
  if (scope === 'project') return scope;
  const m = /^(session|task|agent|provider|model|phase):([A-Za-z0-9._:@/-]{1,128})$/.exec(scope);
  if (!m) throw new FokerError('FKR-INP-001', `Invalid budget scope: ${scope}`);
  return scope;
}

const emptyTotals = (): ScopeTotals => ({
  events: 0,
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
  unknown_events: 0,
  cost: {},
  cost_unknown_events: 0,
  estimated_cost_events: 0,
});

function addEvent(t: ScopeTotals, e: UsageEvent) {
  t.events += 1;
  t.input += e.tokens.input ?? 0;
  t.output += e.tokens.output ?? 0;
  t.cache_read += e.tokens.cache_read ?? 0;
  t.cache_write += e.tokens.cache_write ?? 0;
  t.reasoning += e.tokens.reasoning ?? 0;
  if (!isComplete(e.tokens)) t.unknown_events += 1;
  if (e.cost.amount === null || !e.cost.currency) t.cost_unknown_events += 1;
  else {
    t.cost[e.cost.currency] = formatMoney(parseMoney(t.cost[e.cost.currency] ?? '0') + parseMoney(e.cost.amount));
    if (e.cost.source === 'ESTIMATED') t.estimated_cost_events += 1;
  }
}
function mergeTotals(into: ScopeTotals, from: ScopeTotals) {
  for (const k of ['events', 'input', 'output', 'cache_read', 'cache_write', 'reasoning'] as const) into[k] += from[k];
  into.unknown_events += from.unknown_events;
  into.cost_unknown_events += from.cost_unknown_events;
  into.estimated_cost_events += from.estimated_cost_events;
  for (const [c, v] of Object.entries(from.cost))
    into.cost[c] = formatMoney(parseMoney(into.cost[c] ?? '0') + parseMoney(v));
}

export function countedOf(t: ScopeTotals, cacheReads: 'count' | 'exclude'): number {
  return t.input + t.output + t.cache_write + (cacheReads === 'count' ? t.cache_read : 0);
}

export interface LogRead {
  events: UsageEvent[];
  /** Lines that failed to parse or whose checksum did not match (not counted). */
  bad_lines: number;
  /** The last line had no newline: an interrupted append. */
  torn_tail: boolean;
  legacy_events: number;
}

/** Converts a pre-ADR-055 `autofoker usage` record into an event with a content-derived id. */
function legacyEvent(line: string, raw: Record<string, unknown>): UsageEvent | null {
  const n = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  if (!str(raw['agent']) || !str(raw['at'])) return null;
  let amount: string | null = null;
  if (typeof raw['cost'] === 'number' && raw['cost'] >= 0) amount = formatMoney(parseMoney(raw['cost']));
  const source: Measurement =
    raw['cost_source'] === 'provider'
      ? 'PROVIDER_REPORTED'
      : raw['cost_source'] === 'catalog-estimate'
        ? 'ESTIMATED'
        : 'UNKNOWN';
  const event: Omit<UsageEvent, 'sha'> = {
    schema: 'foker.budget.usage/1',
    event_id: `legacy-${sha(line, 24)}`,
    at: str(raw['at']) as string,
    recorded_at: str(raw['at']) as string,
    project_id: null,
    session_id: null,
    task_id: str(raw['task_id']),
    item: str(raw['item']),
    agent: str(raw['agent']) as string,
    provider: null,
    model: str(raw['model']),
    phase: null,
    operation_id: null,
    tokens: {
      input: n(raw['input_tokens']),
      output: n(raw['output_tokens']),
      cache_read: null,
      cache_write: null,
      reasoning: null,
    },
    estimated: null,
    cost: {
      amount,
      currency: str(raw['currency']),
      source: amount === null ? 'UNKNOWN' : source,
      pricing_version: null,
    },
    billing: 'unknown',
    source: 'PROVIDER_REPORTED',
    confidence: 'medium',
    raw_format: 'legacy',
  };
  return { ...event, sha: eventSha(event) };
}

export interface RecordInput {
  event_id?: string;
  at?: string;
  session_id?: string;
  task_id?: string;
  item?: string;
  agent: string;
  provider?: string;
  model?: string;
  phase?: BudgetPhase;
  operation_id?: string;
  project_id?: string;
  format?: RawFormat;
  /** Provider usage object in `format`, or normalized counts. */
  usage: unknown;
  estimated?: { input: number | null; output: number | null };
  cost?: { amount: string | number; currency: string };
  billing?: Billing;
  source?: Measurement;
  /** Catalog prices per million tokens, used only when no provider cost is given. */
  prices?: { input_per_mtok?: number; output_per_mtok?: number; currency?: string; version: string } | null | undefined;
}

export interface RecordResult {
  event: UsageEvent;
  duplicate: boolean;
  reservation: Reservation | null;
}

export interface ReserveInput {
  operation_id: string;
  agent: string;
  tokens: number;
  session_id?: string;
  task_id?: string;
  provider?: string;
  model?: string;
  phase?: BudgetPhase;
  cost?: { amount: string; currency: string };
  estimate?: { optimistic: number; expected: number; conservative: number };
  note?: string;
}

export interface Shortfall {
  scope: string;
  limit_tokens: number | null;
  limit_cost: string | null;
  used_tokens: number;
  held_tokens: number;
  requested_tokens: number;
  reason: 'limit' | 'protected-phase' | 'cost' | 'cost-unpriced' | 'integrity';
}

export interface ReserveResult {
  granted: boolean;
  enforced: boolean;
  mode: BudgetMode;
  reservation: Reservation | null;
  shortfalls: Shortfall[];
  warnings: string[];
  existing: boolean;
}

export interface LedgerOptions {
  clock?: () => number;
  /** `models.yaml` budget (pre-ADR-055 project ceiling); combined with explicit limits by minimum. */
  legacyBudget?: { max_tokens?: number; max_cost?: number; per_task_tokens?: number; currency?: string } | null;
  pid?: number;
}

export interface ScopeView {
  scope: string;
  limit: TokenLimit | null;
  /** Where the limit came from: explicit scope, a default for its kind, or models.yaml. */
  limit_source: 'explicit' | 'default' | 'models.yaml' | 'min(explicit,models.yaml)' | null;
  used_tokens: number;
  held_tokens: number;
  remaining_tokens: number | null;
  overrun_tokens: number;
  totals: ScopeTotals;
}

/**
 * The budget ledger: one append-only usage log plus a small state file with limits and
 * reservations, both written under one lock so two processes never spend the same budget.
 */
export class BudgetLedger {
  readonly root: string;
  private readonly clock: () => number;
  private readonly legacy: LedgerOptions['legacyBudget'];
  private readonly pid: number;
  constructor(root: string, options: LedgerOptions = {}) {
    this.root = resolve(root);
    this.clock = options.clock ?? Date.now;
    this.legacy = options.legacyBudget ?? null;
    this.pid = options.pid ?? process.pid;
  }
  now(): string {
    return new Date(this.clock()).toISOString();
  }
  private abs(path: string) {
    return join(this.root, path);
  }

  /** State as stored, or the default (without writing) when absent. Corrupt state is FKR-BUD-002. */
  async loadState(): Promise<BudgetState> {
    const text = await readInside(this.root, BUDGET_PATHS.state, 16 * 1024 * 1024);
    if (text === undefined) return defaultBudgetState(this.now());
    let data: BudgetState;
    try {
      data = JSON.parse(text) as BudgetState;
    } catch {
      throw new FokerError('FKR-BUD-002', `${BUDGET_PATHS.state}: invalid JSON`);
    }
    if (data?.schema !== 'foker.budget.state/1' || !BUDGET_MODES.includes(data.mode) || typeof data.limits !== 'object')
      throw new FokerError('FKR-BUD-002', `${BUDGET_PATHS.state}: unsupported or damaged schema`);
    // Older files miss optional fields: default them BEFORE validating so they keep loading.
    const migrated = withStateDefaults(data, this.now());
    const result = validate('budget-state', migrated);
    if (!result.ok)
      throw new FokerError(
        'FKR-BUD-002',
        `${BUDGET_PATHS.state}: damaged state (${formatIssues(result.issues.slice(0, 5))})`,
      );
    return migrated;
  }
  private async saveState(state: BudgetState) {
    state.updated_at = this.now();
    const terminal = Object.values(state.reservations)
      .filter((r) => r.status === 'reconciled' || r.status === 'released')
      .sort((a, b) => (a.settled_at ?? a.created_at).localeCompare(b.settled_at ?? b.created_at));
    for (const r of terminal.slice(0, Math.max(0, terminal.length - MAX_TERMINAL_RESERVATIONS)))
      delete state.reservations[r.operation_id];
    state.history = state.history.slice(-MAX_HISTORY);
    await mkdir(this.abs(BUDGET_PATHS.dir), { recursive: true });
    await atomicJson(this.abs(BUDGET_PATHS.state), state);
  }

  /** Reads the live log and the legacy log. Pure read: a torn tail is reported, not repaired. */
  async readLog(state?: BudgetState): Promise<LogRead> {
    const s = state ?? (await this.loadState());
    const compactedIds = new Set(s.compacted.ids);
    const out: LogRead = { events: [], bad_lines: 0, torn_tail: false, legacy_events: 0 };
    const seen = new Map<string, string>();
    const text = (await readInside(this.root, BUDGET_PATHS.usage, 256 * 1024 * 1024)) ?? '';
    const lines = text.split('\n');
    if (text && !text.endsWith('\n')) {
      out.torn_tail = true;
      lines.pop();
    }
    for (const line of lines) {
      if (!line) continue;
      let event: UsageEvent;
      try {
        event = JSON.parse(line) as UsageEvent;
      } catch {
        out.bad_lines += 1;
        continue;
      }
      // Schema first (a malformed line must not reach the checksum), then the checksum.
      if (!validate('budget-usage-event', event).ok || eventSha(event) !== event.sha) {
        out.bad_lines += 1;
        continue;
      }
      if (compactedIds.has(idHash(event.event_id)) || seen.has(event.event_id)) continue;
      seen.set(event.event_id, event.sha);
      out.events.push(event);
    }
    const legacy = (await readInside(this.root, BUDGET_PATHS.legacyUsage, 64 * 1024 * 1024)) ?? '';
    for (const line of legacy.split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = legacyEvent(line, JSON.parse(line) as Record<string, unknown>);
        if (!event || compactedIds.has(idHash(event.event_id)) || seen.has(event.event_id)) continue;
        seen.set(event.event_id, event.sha);
        out.events.push(event);
        out.legacy_events += 1;
      } catch {
        out.bad_lines += 1;
      }
    }
    // Only the persisted log, before any new event: see migrateCompactedOps.
    if (state) this.migrateCompactedOps(state, out.events);
    return out;
  }

  /** Totals per scope key: compacted base plus live events. */
  totals(state: BudgetState, events: UsageEvent[]): Map<string, ScopeTotals> {
    const map = new Map<string, ScopeTotals>();
    for (const [k, v] of Object.entries(state.compacted.totals)) {
      const t = emptyTotals();
      mergeTotals(t, v);
      map.set(k, t);
    }
    for (const e of events)
      for (const k of scopeKeys(e)) {
        const t = map.get(k) ?? emptyTotals();
        map.set(k, t);
        addEvent(t, e);
      }
    return map;
  }

  /** Effective limit for a scope: explicit, else the default of its kind; the project also honours models.yaml. */
  limitFor(state: BudgetState, scope: string): { limit: TokenLimit | null; source: ScopeView['limit_source'] } {
    const explicit = state.limits[scope];
    const kind = scope.split(':')[0] as 'session' | 'task' | 'agent';
    let limit: TokenLimit | null = explicit ?? null;
    let source: ScopeView['limit_source'] = explicit ? 'explicit' : null;
    if (
      !limit &&
      !scope.includes('/') &&
      (kind === 'session' || kind === 'task' || kind === 'agent') &&
      state.defaults[kind]
    ) {
      limit = state.defaults[kind] ?? null;
      source = 'default';
    }
    if (!limit && kind === 'task' && !scope.includes('/') && this.legacy?.per_task_tokens) {
      limit = { tokens: this.legacy.per_task_tokens };
      source = 'models.yaml';
    }
    if (scope === 'project' && this.legacy && (this.legacy.max_tokens || this.legacy.max_cost !== undefined)) {
      const legacy: TokenLimit = {
        ...(this.legacy.max_tokens ? { tokens: this.legacy.max_tokens } : {}),
        ...(this.legacy.max_cost !== undefined
          ? { cost: formatMoney(parseMoney(this.legacy.max_cost)), currency: this.legacy.currency ?? 'USD' }
          : {}),
      };
      if (!limit) {
        limit = legacy;
        source = 'models.yaml';
      } else {
        // A local limit can only narrow what the project configuration authorizes.
        limit = {
          ...limit,
          ...(legacy.tokens !== undefined ? { tokens: Math.min(limit.tokens ?? legacy.tokens, legacy.tokens) } : {}),
        };
        source = 'min(explicit,models.yaml)';
      }
    }
    return { limit, source };
  }

  /** Tokens still held by open reservations that include `scope`. */
  held(state: BudgetState, scope: string, exclude?: string): number {
    let total = 0;
    for (const r of Object.values(state.reservations)) {
      if (r.operation_id === exclude || !r.scopes.includes(scope)) continue;
      if (r.status === 'active' || r.status === 'pending_reconciliation')
        total += Math.max(0, r.tokens - r.consumed_tokens);
    }
    return total;
  }

  view(state: BudgetState, totals: Map<string, ScopeTotals>, scope: string): ScopeView {
    const t = totals.get(scope) ?? emptyTotals();
    const used = countedOf(t, state.settings.cache_reads);
    const held = this.held(state, scope);
    const { limit, source } = this.limitFor(state, scope);
    const remaining = limit?.tokens !== undefined ? limit.tokens - used - held : null;
    return {
      scope,
      limit,
      limit_source: source,
      used_tokens: used,
      held_tokens: held,
      remaining_tokens: remaining,
      overrun_tokens: limit?.tokens !== undefined ? Math.max(0, used - limit.tokens) : 0,
      totals: t,
    };
  }

  /** Read-only snapshot. Never creates files. */
  async snapshot() {
    const state = await this.loadState();
    const log = await this.readLog(state);
    const totals = this.totals(state, log.events);
    return { state, log, totals };
  }

  /**
   * Read-only snapshot whose state and log belong together. Compaction rewrites both while this reads them
   * without the lock, so the state is read again afterwards and the read is retried when compaction ran in
   * between. Returns null when it never settled. Still never creates files; a claim reserves under the lock.
   */
  async coherentSnapshot(attempts = 3) {
    for (let i = 0; i < attempts; i++) {
      const state = await this.loadState();
      const log = await this.readLog(state);
      const after = await this.loadState();
      if (
        state.compacted.events === after.compacted.events &&
        state.compacted.ids.length === after.compacted.ids.length &&
        state.compacted.through === after.compacted.through
      )
        return { state, log, totals: this.totals(state, log.events) };
    }
    return null;
  }

  private async locked<T>(body: () => Promise<T>): Promise<T> {
    await mkdir(this.abs(BUDGET_PATHS.dir), { recursive: true });
    return withLock(this.abs(BUDGET_PATHS.lock), body, { busy: 'Budget ledger busy' });
  }

  /** Moves an interrupted final line aside (kept for inspection) so the next append starts clean. */
  private async repairTail(): Promise<boolean> {
    const path = this.abs(BUDGET_PATHS.usage);
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    if (bytes.length === 0 || bytes[bytes.length - 1] === 0x0a) return false;
    const cut = bytes.lastIndexOf(0x0a) + 1;
    const dir = this.abs(BUDGET_PATHS.recovered);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${this.now().replace(/[:.]/g, '-')}.partial`), bytes.subarray(cut), { mode: 0o600 });
    await truncate(path, cut);
    return true;
  }

  private async append(event: UsageEvent) {
    const path = this.abs(BUDGET_PATHS.usage);
    await mkdir(dirname(path), { recursive: true });
    const handle = await open(
      path,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      await handle.writeFile(`${JSON.stringify(event)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** Builds a normalized event without storing it (validation, dry runs and tests). */
  buildEvent(input: RecordInput): UsageEvent {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.agent))
      throw new FokerError('FKR-INP-001', 'agent: invalid identifier');
    const format = input.format ?? 'normalized';
    const normalized = normalizeUsage(format, input.usage);
    if (input.phase && !BUDGET_PHASES.includes(input.phase)) throw new FokerError('FKR-INP-001', 'phase: invalid');
    const at = input.at ?? this.now();
    if (Number.isNaN(Date.parse(at))) throw new FokerError('FKR-INP-001', 'at: invalid timestamp');
    let cost: UsageEvent['cost'] = { amount: null, currency: null, source: 'UNKNOWN', pricing_version: null };
    const billing = input.billing ?? 'unknown';
    if (input.cost) {
      if (!/^[A-Z]{3}$/.test(input.cost.currency))
        throw new FokerError('FKR-INP-001', 'currency: ISO 4217 code expected');
      cost = {
        amount: formatMoney(parseMoney(input.cost.amount, 'cost')),
        currency: input.cost.currency,
        source: 'PROVIDER_REPORTED',
        pricing_version: null,
      };
    } else if (input.prices && billing !== 'subscription' && isComplete(normalized.tokens)) {
      // Catalog estimate from models.yaml prices. Cache categories are priced as input: a documented
      // approximation, labelled ESTIMATED. Subscriptions never get a fictitious billed amount.
      const t = normalized.tokens;
      const units =
        priceUnits(t.input ?? 0, input.prices.input_per_mtok) +
        priceUnits((t.cache_read ?? 0) + (t.cache_write ?? 0), input.prices.input_per_mtok) +
        priceUnits(t.output ?? 0, input.prices.output_per_mtok);
      cost = {
        amount: formatMoney(units),
        currency: input.prices.currency ?? 'USD',
        source: 'ESTIMATED',
        pricing_version: input.prices.version,
      };
    }
    const body = {
      schema: 'foker.budget.usage/1' as const,
      at: new Date(at).toISOString(),
      project_id: id(input.project_id, 'project_id'),
      session_id: id(input.session_id, 'session_id'),
      task_id: id(input.task_id, 'task_id'),
      item: id(input.item, 'item'),
      agent: input.agent,
      provider: id(input.provider, 'provider'),
      model: id(input.model, 'model'),
      phase: input.phase ?? null,
      operation_id: id(input.operation_id, 'operation_id'),
      tokens: normalized.tokens,
      estimated: input.estimated ?? null,
      cost,
      billing,
      source: input.source ?? 'PROVIDER_REPORTED',
      confidence: (input.source === 'ESTIMATED' ? 'low' : normalized.confidence) as Confidence,
      raw_format: format,
    };
    // Idempotency needs a stable identity: the caller's event id (e.g. a provider request id), or the
    // content when the caller pins `at`. Without either, two equal reports are distinct usage.
    const eventId =
      id(input.event_id, 'event_id') ??
      (input.at ? `ev-${sha(canonical(body), 24)}` : `ev-${randomBytes(12).toString('hex')}`);
    const event: Omit<UsageEvent, 'sha'> = { ...body, event_id: eventId, recorded_at: this.now() };
    return { ...event, sha: eventSha(event) };
  }

  /**
   * Records one usage event. Idempotent by `event_id`: a replay with the same content is a no-op;
   * the same id with different content is rejected. Links the event to its reservation.
   */
  async record(input: RecordInput): Promise<RecordResult> {
    const fresh = this.buildEvent(input);
    return this.locked(async () => {
      await this.repairTail();
      const state = await this.loadState();
      const log = await this.readLog(state);
      const prior = log.events.find((e) => e.event_id === fresh.event_id);
      if (prior) {
        // Without an explicit `at`, the time is the arrival time: a retried delivery differs only there.
        const comparable = { ...fresh, recorded_at: prior.recorded_at, ...(input.at ? {} : { at: prior.at }) };
        if (contentKey(prior) !== contentKey(comparable))
          throw new FokerError('FKR-INP-001', `event_id ${fresh.event_id} was already recorded with different content`);
        const linked = prior.operation_id ? (state.reservations[prior.operation_id] ?? null) : null;
        if (linked && this.relink(state, log.events, [linked])) await this.saveState(state);
        return { event: prior, duplicate: true, reservation: linked };
      }
      if (state.compacted.ids.includes(idHash(fresh.event_id)))
        return { event: fresh, duplicate: true, reservation: null };
      await this.append(fresh);
      let reservation: Reservation | null = null;
      if (fresh.operation_id && state.reservations[fresh.operation_id]) {
        reservation = state.reservations[fresh.operation_id] as Reservation;
        this.relink(state, [...log.events, fresh], [reservation]);
        await this.saveState(state);
      }
      return { event: fresh, duplicate: false, reservation };
    });
  }

  /**
   * Recomputes reservation consumption from the durable log (never from counters alone), so a crash
   * between the append and the state write cannot leave a hold too large. Returns whether anything changed.
   */
  private relink(state: BudgetState, events: UsageEvent[], reservations?: Reservation[]): boolean {
    const targets = reservations ?? Object.values(state.reservations);
    let changed = false;
    for (const r of targets) {
      const linked = events.filter((e) => e.operation_id === r.operation_id);
      // Usage already folded by compaction still belongs to the reservation (found by TLC, issue #26).
      const folded = state.compacted.ops?.[r.operation_id];
      const consumed =
        linked.reduce((n, e) => n + countedTokens(e.tokens, state.settings.cache_reads), 0) +
        (folded ? countedTokens({ ...folded, reasoning: null }, state.settings.cache_reads) : 0);
      const unknown = linked.some((e) => !isComplete(e.tokens)) || Boolean(folded?.unknown);
      if (linked.length === 0 && !folded && r.consumed_tokens === 0) continue;
      const before = `${r.consumed_tokens}|${r.consumed_unknown}|${r.status}`;
      r.consumed_tokens = consumed;
      r.consumed_unknown = unknown;
      r.overrun_tokens = Math.max(0, consumed - r.tokens);
      // Usage that arrives after `settle` closes a pending reconciliation once it is complete.
      if (r.status === 'pending_reconciliation' && !unknown && consumed > 0 && r.settled_at) {
        r.status = 'reconciled';
        r.settled_at = this.now();
      }
      if (before !== `${r.consumed_tokens}|${r.consumed_unknown}|${r.status}`) changed = true;
    }
    return changed;
  }

  /**
   * A state compacted before per-operation tallies existed has folded usage but no `compacted.ops`.
   * Reconstruct the tallies once from the reservations themselves (what they had consumed minus what
   * is still in the log), so relink never lowers a reservation's consumption or clears its unknown
   * flag. Usage folded for an operation that had no reservation yet cannot be recovered: it stays in
   * the totals and `ops_partial` records the gap.
   */
  private migrateCompactedOps(state: BudgetState, events: UsageEvent[]): boolean {
    if (state.compacted.ops !== undefined || state.compacted.events === 0) return false;
    const ops: NonNullable<BudgetState['compacted']['ops']> = {};
    for (const r of Object.values(state.reservations)) {
      const linked = events.filter((e) => e.operation_id === r.operation_id);
      const live = linked.reduce((n, e) => n + countedTokens(e.tokens, state.settings.cache_reads), 0);
      const liveUnknown = linked.some((e) => !isComplete(e.tokens));
      const missing = Math.max(0, r.consumed_tokens - live);
      const unknown = r.consumed_unknown && !liveUnknown;
      if (missing > 0 || unknown)
        ops[r.operation_id] = { input: missing, output: 0, cache_read: 0, cache_write: 0, unknown };
    }
    state.compacted.ops = ops;
    state.compacted.ops_partial = true;
    return true;
  }

  /** Steps 2-3 of the flow: check every limit in the scope chain and hold the tokens. */
  async reserve(input: ReserveInput): Promise<ReserveResult> {
    const opId = id(input.operation_id, 'operation_id') as string;
    if (!opId) throw new FokerError('FKR-INP-001', 'operation_id is required');
    if (!Number.isSafeInteger(input.tokens) || input.tokens < 0 || input.tokens > 1e12)
      throw new FokerError('FKR-INP-001', 'tokens: invalid count');
    if (input.phase && !BUDGET_PHASES.includes(input.phase)) throw new FokerError('FKR-INP-001', 'phase: invalid');
    return this.locked(async () => {
      await this.repairTail();
      const state = await this.loadState();
      const mode = state.mode;
      const existing = state.reservations[opId];
      if (
        existing &&
        (existing.status === 'reconciled' ||
          existing.status === 'released' ||
          existing.tokens !== input.tokens ||
          existing.agent !== input.agent ||
          (input.task_id && !existing.scopes.includes(`task:${input.task_id}`)) ||
          (input.session_id && !existing.scopes.includes(`session:${input.session_id}`)))
      )
        throw new FokerError(
          'FKR-INP-001',
          `operation_id ${opId} already names a ${existing.status} reservation with other terms: use a new operation id`,
        );
      if (existing)
        return {
          granted: true,
          enforced: mode === 'strict',
          mode,
          reservation: existing,
          shortfalls: [],
          warnings: [],
          existing: true,
        };
      if (mode === 'off')
        return {
          granted: true,
          enforced: false,
          mode,
          reservation: null,
          shortfalls: [],
          warnings: ['budget disabled'],
          existing: false,
        };
      const log = await this.readLog(state);
      const totals = this.totals(state, log.events);
      const scopes = scopeKeys({
        session_id: id(input.session_id, 'session_id'),
        task_id: id(input.task_id, 'task_id'),
        agent: input.agent,
        provider: id(input.provider, 'provider'),
        model: id(input.model, 'model'),
        phase: input.phase ?? null,
      });
      const shortfalls = this.check(state, totals, scopes, input, opId);
      if (log.bad_lines > 0)
        shortfalls.push({
          scope: 'project',
          limit_tokens: null,
          limit_cost: null,
          used_tokens: 0,
          held_tokens: 0,
          requested_tokens: input.tokens,
          reason: 'integrity',
        });
      const warnings = shortfalls.map(describeShortfall);
      if (mode === 'strict' && shortfalls.length)
        throw new FokerError('FKR-BUD-001', `Budget reservation ${opId} rejected: ${warnings.join('; ')}`);
      const now = this.clock();
      const reservation: Reservation = {
        operation_id: opId,
        scopes,
        agent: input.agent,
        phase: input.phase ?? null,
        tokens: input.tokens,
        cost: input.cost ? formatMoney(parseMoney(input.cost.amount)) : null,
        currency: input.cost?.currency ?? null,
        estimate: input.estimate ?? null,
        status: 'active',
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + state.settings.reservation_ttl_s * 1000).toISOString(),
        settled_at: null,
        owner: { pid: this.pid, host: hostname() },
        consumed_tokens: 0,
        consumed_unknown: false,
        overrun_tokens: 0,
        note: input.note ? sanitizeText(input.note, 200) : null,
      };
      state.reservations[opId] = reservation;
      // Usage reported before the reservation (out of order) already belongs to this operation.
      this.relink(state, log.events, [reservation]);
      await this.saveState(state);
      return {
        granted: true,
        enforced: mode === 'strict',
        mode,
        reservation,
        shortfalls,
        warnings: mode === 'observe' ? [] : warnings,
        existing: false,
      };
    });
  }

  private check(
    state: BudgetState,
    totals: Map<string, ScopeTotals>,
    scopes: string[],
    input: ReserveInput,
    opId: string,
  ): Shortfall[] {
    const out: Shortfall[] = [];
    for (const scope of scopes) {
      const { limit } = this.limitFor(state, scope);
      if (!limit) continue;
      const used = countedOf(totals.get(scope) ?? emptyTotals(), state.settings.cache_reads);
      const held = this.held(state, scope, opId);
      if (limit.tokens !== undefined && used + held + input.tokens > limit.tokens)
        out.push({
          scope,
          limit_tokens: limit.tokens,
          limit_cost: null,
          used_tokens: used,
          held_tokens: held,
          requested_tokens: input.tokens,
          reason: 'limit',
        });
      if (limit.cost !== undefined && (!input.cost || (limit.currency ?? 'USD') !== input.cost.currency)) {
        // Fail closed: a cost-limited scope cannot authorize work it cannot price in its currency.
        out.push({
          scope,
          limit_tokens: null,
          limit_cost: limit.cost,
          used_tokens: used,
          held_tokens: held,
          requested_tokens: input.tokens,
          reason: 'cost-unpriced',
        });
      } else if (limit.cost !== undefined && input.cost) {
        const spent = parseMoney((totals.get(scope) ?? emptyTotals()).cost[input.cost.currency] ?? '0');
        const heldCost = Object.values(state.reservations)
          .filter(
            (r) =>
              r.operation_id !== opId &&
              r.scopes.includes(scope) &&
              (r.status === 'active' || r.status === 'pending_reconciliation') &&
              r.currency === input.cost?.currency &&
              r.cost,
          )
          .reduce((s, r) => s + parseMoney(r.cost as string), 0n);
        if (spent + heldCost + parseMoney(input.cost.amount) > parseMoney(limit.cost))
          out.push({
            scope,
            limit_tokens: null,
            limit_cost: limit.cost,
            used_tokens: used,
            held_tokens: held,
            requested_tokens: input.tokens,
            reason: 'cost',
          });
      }
    }
    // Protected phases (testing, review): other phases of the task may not borrow their share.
    const alloc = state.settings.allocation;
    if (alloc && input.task_id && input.phase && !state.settings.protected_phases.includes(input.phase)) {
      const taskScope = `task:${input.task_id}`;
      const { limit } = this.limitFor(state, taskScope);
      if (limit?.tokens !== undefined) {
        let floor = 0;
        for (const p of state.settings.protected_phases) {
          const share = Math.floor(limit.tokens * Number(alloc[p] ?? '0'));
          const key = `${taskScope}/phase:${p}`;
          const usedP =
            countedOf(totals.get(key) ?? emptyTotals(), state.settings.cache_reads) + this.held(state, key, opId);
          floor += Math.max(0, share - usedP);
        }
        const used = countedOf(totals.get(taskScope) ?? emptyTotals(), state.settings.cache_reads);
        const held = this.held(state, taskScope, opId);
        if (floor > 0 && used + held + input.tokens > limit.tokens - floor)
          out.push({
            scope: `${taskScope}/phase:${input.phase}`,
            limit_tokens: limit.tokens - floor,
            limit_cost: null,
            used_tokens: used,
            held_tokens: held,
            requested_tokens: input.tokens,
            reason: 'protected-phase',
          });
      }
    }
    return out;
  }

  /**
   * Steps 6-7: closes a reservation. Known, complete usage → reconciled (the unused part is released).
   * Unknown usage → pending_reconciliation: the hold stays until usage arrives or a person releases it.
   */
  async settle(operationId: string, options: { usage: 'reported' | 'unknown' }): Promise<Reservation> {
    let changed = false;
    const r = await this.locked(async () => {
      const state = await this.loadState();
      const r = state.reservations[operationId];
      if (!r) throw new FokerError('FKR-INP-001', `No reservation ${operationId}`);
      if (r.status === 'reconciled' || r.status === 'released') return r;
      const certain = options.usage === 'reported' && !r.consumed_unknown && r.consumed_tokens > 0;
      r.status = certain ? 'reconciled' : 'pending_reconciliation';
      r.settled_at = this.now();
      await this.saveState(state);
      changed = true;
      return r;
    });
    // Metadata-only activity event; the hook never throws into the settle path.
    if (changed)
      await recordFokerActivity(this.root, {
        kind: 'reconciled',
        ref: operationId,
        agent: r.agent,
        tokens: r.consumed_tokens,
        outcome: r.status === 'reconciled' ? 'ok' : null,
      });
    return r;
  }

  /** Releases a hold whose consumption is uncertain. Only a person may do it (`human`). */
  async release(operationId: string, options: { human: boolean; actor: string }): Promise<Reservation> {
    if (!options.human)
      throw new FokerError(
        'FKR-BUD-003',
        'Releasing a reservation with uncertain usage needs a person (interactive confirmation)',
      );
    return this.locked(async () => {
      const state = await this.loadState();
      const r = state.reservations[operationId];
      if (!r) throw new FokerError('FKR-INP-001', `No reservation ${operationId}`);
      if (r.status === 'reconciled' || r.status === 'released') return r;
      r.status = 'released';
      r.settled_at = this.now();
      r.note = `released by ${sanitizeText(options.actor, 60)}`;
      await this.saveState(state);
      return r;
    });
  }

  /**
   * Closes active holds that the caller proved dead (their task ledger entry is terminal or gone). Re-checked
   * under the lock against the durable log: only complete, non-zero linked usage reconciles. Zero or unknown
   * usage and `pending_reconciliation` are never touched (only a person releases them). Idempotent; with
   * unreadable log lines nothing is closed, because they could hold the missing usage.
   */
  async settleDead(operationIds: readonly string[]): Promise<{ released: string[]; before: number; after: number }> {
    const done: Reservation[] = [];
    const result = await this.locked(async () => {
      await this.repairTail();
      const state = await this.loadState();
      const log = await this.readLog(state);
      const before = this.held(state, 'project');
      if (log.bad_lines > 0) return { released: [], before, after: before };
      const targets = operationIds.flatMap((op) => {
        const r = state.reservations[op];
        return r?.status === 'active' ? [r] : [];
      });
      this.relink(state, log.events, targets);
      for (const r of targets) {
        if (r.status !== 'active' || r.consumed_unknown || r.consumed_tokens <= 0) continue;
        r.status = 'reconciled';
        r.settled_at = this.now();
        r.note = 'reclaimed: task ended';
        done.push(r);
      }
      if (done.length) await this.saveState(state);
      return { released: done.map((r) => r.operation_id), before, after: this.held(state, 'project') };
    });
    for (const r of done)
      await recordFokerActivity(this.root, {
        kind: 'reconciled',
        ref: r.operation_id,
        agent: r.agent,
        tokens: r.consumed_tokens,
        outcome: 'ok',
      });
    return result;
  }

  /**
   * Crash recovery, idempotent: repairs a torn tail and closes expired reservations. Expired holds
   * with complete linked usage are reconciled; the rest wait as pending_reconciliation (never freed).
   */
  async recover(): Promise<{ torn_tail_repaired: boolean; expired: string[]; reconciled: string[] }> {
    return this.locked(async () => {
      const repaired = await this.repairTail();
      const state = await this.loadState();
      const relinked = this.relink(state, (await this.readLog(state)).events);
      const now = this.clock();
      const expired: string[] = [];
      const reconciled: string[] = [];
      for (const r of Object.values(state.reservations)) {
        if (r.status !== 'active' || Date.parse(r.expires_at) > now) continue;
        r.settled_at = this.now();
        if (r.consumed_tokens > 0 && !r.consumed_unknown) {
          r.status = 'reconciled';
          reconciled.push(r.operation_id);
        } else {
          r.status = 'pending_reconciliation';
          expired.push(r.operation_id);
        }
      }
      if (relinked || expired.length || reconciled.length) await this.saveState(state);
      return { torn_tail_repaired: repaired, expired, reconciled };
    });
  }

  /**
   * Sets or clears a limit. Lowering or clearing-to-lower is always allowed; raising (or removing)
   * a limit needs a person: an agent can never extend its own budget.
   */
  async setLimit(
    scope: string,
    limit: TokenLimit | null,
    options: { human: boolean; actor: string },
  ): Promise<LimitChange> {
    parseScope(scope);
    if (limit?.tokens !== undefined && (!Number.isSafeInteger(limit.tokens) || limit.tokens < 1))
      throw new FokerError('FKR-INP-001', 'tokens: positive integer expected');
    if (limit?.cost !== undefined) limit.cost = formatMoney(parseMoney(limit.cost, 'cost'));
    return this.locked(async () => {
      const state = await this.loadState();
      const from = state.limits[scope] ?? null;
      // Compare with what binds today (explicit, default of its kind or models.yaml): an explicit
      // limit above an inherited one would widen it.
      const effective = from ?? this.limitFor(state, scope).limit;
      if (isIncrease(effective, limit) && !options.human)
        throw new FokerError(
          'FKR-BUD-003',
          `Raising or removing the ${scope} limit needs a person (interactive confirmation)`,
        );
      if (limit) state.limits[scope] = limit;
      else delete state.limits[scope];
      const change: LimitChange = {
        at: this.now(),
        scope,
        from,
        to: limit,
        actor: options.actor.slice(0, 60),
        human: options.human,
      };
      state.history.push(change);
      await this.saveState(state);
      return change;
    });
  }

  async setDefault(
    kind: 'session' | 'task' | 'agent',
    limit: TokenLimit | null,
    options: { human: boolean; actor: string },
  ) {
    return this.locked(async () => {
      const state = await this.loadState();
      const from = state.defaults[kind] ?? null;
      if (isIncrease(from, limit) && !options.human)
        throw new FokerError(
          'FKR-BUD-003',
          `Raising the default ${kind} limit needs a person (interactive confirmation)`,
        );
      if (limit) state.defaults[kind] = limit;
      else delete state.defaults[kind];
      state.history.push({
        at: this.now(),
        scope: `default:${kind}`,
        from,
        to: limit,
        actor: options.actor.slice(0, 60),
        human: options.human,
      });
      await this.saveState(state);
    });
  }

  /** Mode and settings. Leaving `strict` or loosening settings is a person's decision. */
  async configure(
    patch: { mode?: BudgetMode; settings?: Partial<BudgetSettings> },
    options: { human: boolean; actor: string },
  ): Promise<BudgetState> {
    return this.locked(async () => {
      const state = await this.loadState();
      if (patch.mode) {
        if (!BUDGET_MODES.includes(patch.mode)) throw new FokerError('FKR-INP-001', 'mode: invalid');
        const rank = (m: BudgetMode) => BUDGET_MODES.indexOf(m);
        if (rank(patch.mode) < rank(state.mode) && !options.human)
          throw new FokerError(
            'FKR-BUD-003',
            `Relaxing the budget mode (${state.mode} → ${patch.mode}) needs a person`,
          );
        state.mode = patch.mode;
      }
      if (patch.settings) {
        const next = { ...state.settings, ...patch.settings };
        if (next.allocation) validateAllocation(next.allocation);
        if (!Number.isSafeInteger(next.reservation_ttl_s) || next.reservation_ttl_s < 1)
          throw new FokerError('FKR-INP-001', 'reservation_ttl_s: positive integer expected');
        if (next.retention_days !== null && (!Number.isSafeInteger(next.retention_days) || next.retention_days < 1))
          throw new FokerError('FKR-INP-001', 'retention_days: positive integer or null expected');
        if (reducesProtection(state.settings, next) && !options.human)
          throw new FokerError(
            'FKR-BUD-003',
            'Removing the allocation or shrinking protected (testing/review) shares needs a person',
          );
        validateAdaptiveThresholds(next.adaptive_thresholds);
        if (loosensAdaptiveThresholds(state.settings.adaptive_thresholds, next.adaptive_thresholds) && !options.human)
          throw new FokerError(
            'FKR-BUD-003',
            'Raising the adaptive thresholds lets the budget run hotter before any intervention: needs a person',
          );
        if (next.cache_reads === 'exclude' && state.settings.cache_reads === 'count' && !options.human)
          throw new FokerError('FKR-BUD-003', 'Excluding cache reads loosens every token limit: needs a person');
        state.settings = next;
      }
      state.history.push({
        at: this.now(),
        scope: 'settings',
        from: null,
        to: null,
        actor: options.actor.slice(0, 60),
        human: options.human,
      });
      await this.saveState(state);
      return state;
    });
  }

  /** Folds events older than the retention window into per-scope totals. Crash-safe and idempotent. */
  async compact(options: { olderThanDays?: number } = {}): Promise<{ folded: number; kept: number }> {
    return this.locked(async () => {
      await this.repairTail();
      const state = await this.loadState();
      const days = options.olderThanDays ?? state.settings.retention_days;
      if (!days) return { folded: 0, kept: -1 };
      const cutoff = this.clock() - days * 86_400_000;
      const text = (await readInside(this.root, BUDGET_PATHS.usage, 256 * 1024 * 1024)) ?? '';
      const log = await this.readLog(state);
      const old = log.events.filter((e) => e.raw_format !== 'legacy' && Date.parse(e.at) < cutoff);
      if (!old.length) return { folded: 0, kept: log.events.length };
      const folded = new Set(old.map((e) => e.event_id));
      for (const e of old) {
        for (const k of scopeKeys(e)) {
          const t = state.compacted.totals[k] ?? emptyTotals();
          state.compacted.totals[k] = t;
          addEvent(t, e);
        }
        state.compacted.ids.push(idHash(e.event_id));
        if (e.operation_id) {
          const ops = state.compacted.ops ?? {};
          state.compacted.ops = ops;
          const o = ops[e.operation_id] ?? { input: 0, output: 0, cache_read: 0, cache_write: 0, unknown: false };
          ops[e.operation_id] = o;
          o.input += e.tokens.input ?? 0;
          o.output += e.tokens.output ?? 0;
          o.cache_read += e.tokens.cache_read ?? 0;
          o.cache_write += e.tokens.cache_write ?? 0;
          o.unknown ||= !isComplete(e.tokens);
        }
      }
      state.compacted.events += old.length;
      state.compacted.through = new Date(cutoff).toISOString();
      // State first: if the rewrite below is interrupted, folded events are skipped by id, not counted twice.
      await this.saveState(state);
      const keep = text
        .split('\n')
        .filter((line) => {
          if (!line) return false;
          try {
            return !folded.has((JSON.parse(line) as UsageEvent).event_id);
          } catch {
            return true;
          }
        })
        .join('\n');
      await atomicText(this.abs(BUDGET_PATHS.usage), keep ? `${keep}\n` : '');
      return { folded: old.length, kept: log.events.length - old.length };
    });
  }

  /** Increase request (issue #24 flow). Creating it never changes a limit. */
  async request(
    req: Omit<IncreaseRequest, 'id' | 'created_at' | 'status' | 'decided_at' | 'decided_by'>,
  ): Promise<IncreaseRequest> {
    parseScope(req.scope);
    return this.locked(async () => {
      const state = await this.loadState();
      const open = Object.values(state.requests).find((r) => r.status === 'open' && r.scope === req.scope);
      if (open) return open;
      const created: IncreaseRequest = {
        ...req,
        // Free text is redacted and bounded: requests are exported and must stay metadata-like.
        reason: sanitizeText(req.reason, 500),
        pending_work: req.pending_work.slice(0, 20).map((w) => sanitizeText(w, 200)),
        alternatives: req.alternatives.slice(0, 20).map((w) => sanitizeText(w, 200)),
        id: `bud-${sha(`${req.scope}|${this.now()}|${req.reason}`, 10)}`,
        created_at: this.now(),
        status: 'open',
        decided_at: null,
        decided_by: null,
      };
      state.requests[created.id] = created;
      await this.saveState(state);
      return created;
    });
  }

  /** A person approves or rejects a request. Approval raises only the requested limit. */
  async decide(
    requestId: string,
    approve: boolean,
    options: { human: boolean; actor: string },
  ): Promise<IncreaseRequest> {
    if (!options.human)
      throw new FokerError('FKR-BUD-003', 'Budget increase decisions need a person (interactive confirmation)');
    return this.locked(async () => {
      const state = await this.loadState();
      const r = state.requests[requestId];
      if (!r) throw new FokerError('FKR-INP-001', `No request ${requestId}`);
      if (r.status !== 'open') return r;
      r.status = approve ? 'approved' : 'rejected';
      r.decided_at = this.now();
      r.decided_by = options.actor.slice(0, 60);
      if (approve) {
        const from = state.limits[r.scope] ?? null;
        const to: TokenLimit = { ...(from ?? {}) };
        if (r.increase.tokens) to.tokens = (from?.tokens ?? r.original.tokens ?? 0) + r.increase.tokens;
        if (r.increase.cost)
          to.cost = formatMoney(parseMoney(from?.cost ?? r.original.cost ?? '0') + parseMoney(r.increase.cost));
        if (r.increase.currency) to.currency = r.increase.currency;
        state.limits[r.scope] = to;
        state.history.push({ at: this.now(), scope: r.scope, from, to, actor: r.decided_by, human: true });
      }
      await this.saveState(state);
      return r;
    });
  }

  /** Portable bundle: state and events, no prompts or secrets (events carry metadata only). */
  async exportBundle() {
    const { state, log } = await this.snapshot();
    return {
      schema: 'foker.budget.export/1' as const,
      exported_at: this.now(),
      state,
      events: log.events,
    };
  }

  /**
   * Imports a bundle (another machine, a checkpoint). It can only add consumption and narrow
   * limits: an import never raises a limit, deletes usage or reopens a closed reservation.
   */
  async importBundle(bundle: {
    schema: string;
    state: BudgetState;
    events: UsageEvent[];
  }): Promise<{ added: number; skipped: number; narrowed: string[] }> {
    if (bundle?.schema !== 'foker.budget.export/1')
      throw new FokerError('FKR-INP-001', 'Not a foker.budget.export/1 bundle');
    const parsed = validate('budget-bundle', {
      ...bundle,
      state:
        bundle.state && typeof bundle.state === 'object' ? withStateDefaults(bundle.state, this.now()) : bundle.state,
    });
    if (!parsed.ok)
      throw new FokerError('FKR-INP-001', `Invalid budget bundle: ${formatIssues(parsed.issues.slice(0, 5))}`);
    return this.locked(async () => {
      await this.repairTail();
      const state = await this.loadState();
      // Compacted usage has totals but no events: it cannot be merged without double counting or loss.
      const foreign = (bundle.state?.compacted?.ids ?? []).filter((h) => !state.compacted.ids.includes(h));
      if (foreign.length)
        throw new FokerError(
          'FKR-INP-001',
          `Bundle holds ${foreign.length} compacted event(s) this ledger has not compacted: export before compaction`,
        );
      const log = await this.readLog(state);
      const known = new Set(log.events.map((e) => e.event_id));
      let added = 0;
      let skipped = 0;
      for (const e of bundle.events ?? []) {
        if (
          e?.schema !== 'foker.budget.usage/1' ||
          eventSha(e) !== e.sha ||
          known.has(e.event_id) ||
          state.compacted.ids.includes(idHash(e.event_id))
        ) {
          skipped += 1;
          continue;
        }
        await this.append(e);
        known.add(e.event_id);
        added += 1;
      }
      const narrowed: string[] = [];
      for (const [scope, imported] of Object.entries(bundle.state?.limits ?? {})) {
        try {
          parseScope(scope);
        } catch {
          continue;
        }
        const current = state.limits[scope];
        if (!current) continue; // A new limit from elsewhere is not adopted silently either.
        if (imported.tokens !== undefined && current.tokens !== undefined && imported.tokens < current.tokens) {
          current.tokens = imported.tokens;
          narrowed.push(scope);
        }
      }
      if (narrowed.length) {
        state.history.push({ at: this.now(), scope: 'import', from: null, to: null, actor: 'import', human: false });
        await this.saveState(state);
      }
      return { added, skipped, narrowed };
    });
  }
}

function priceUnits(tokens: number, perMillion: number | undefined): bigint {
  return perMillion === undefined || tokens === 0 ? 0n : costOfTokens(tokens, perMillion);
}

/** True when a settings change frees budget reserved for protected phases. */
function reducesProtection(prev: BudgetSettings, next: BudgetSettings): boolean {
  if (!prev.allocation) return false;
  if (!next.allocation) return true;
  if (prev.protected_phases.some((p) => !next.protected_phases.includes(p))) return true;
  return prev.protected_phases.some(
    (p) => parseMoney(next.allocation?.[p] ?? '0') < parseMoney(prev.allocation?.[p] ?? '0'),
  );
}

/** Whether replacing limit `from` by `to` widens it (raising or removing it). */
export function isIncrease(from: TokenLimit | null, to: TokenLimit | null): boolean {
  if (!from) return false; // No previous limit: setting one only restricts.
  if (!to) return true; // Removing a limit widens it.
  if (from.tokens !== undefined && (to.tokens === undefined || to.tokens > from.tokens)) return true;
  if (from.cost !== undefined) {
    if (to.cost === undefined || (to.currency ?? 'USD') !== (from.currency ?? 'USD')) return true;
    if (parseMoney(to.cost) > parseMoney(from.cost)) return true;
  }
  return false;
}

export function validateAllocation(a: Record<string, string>): void {
  let total = 0n;
  for (const phase of BUDGET_PHASES) {
    const v = a[phase];
    if (v === undefined) throw new FokerError('FKR-INP-001', `allocation: missing ${phase}`);
    total += parseMoney(v, `allocation.${phase}`);
  }
  if (Object.keys(a).some((k) => !BUDGET_PHASES.includes(k as BudgetPhase)))
    throw new FokerError('FKR-INP-001', 'allocation: unknown phase');
  if (total !== parseMoney('1')) throw new FokerError('FKR-INP-001', 'allocation: ratios must sum to exactly 1');
}

function describeShortfall(s: Shortfall): string {
  if (s.reason === 'integrity') return 'usage log has unreadable lines (run `foker budget status` and inspect)';
  if (s.reason === 'cost') return `${s.scope}: cost limit ${s.limit_cost} would be exceeded`;
  if (s.reason === 'cost-unpriced')
    return `${s.scope}: has a cost limit (${s.limit_cost}) but the reservation carries no cost in its currency`;
  return `${s.scope}: ${s.used_tokens} used + ${s.held_tokens} held + ${s.requested_tokens} requested > ${s.limit_tokens}${s.reason === 'protected-phase' ? ' (testing/review share is protected)' : ''}`;
}

async function atomicText(path: string, text: string) {
  const tmp = `${path}.${process.pid}.tmp`;
  const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const { rename } = await import('node:fs/promises');
  await rename(tmp, path);
}

export type { TokenCounts };
