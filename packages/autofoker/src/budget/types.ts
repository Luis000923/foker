/** Token Budget contracts (ADR-055). Metadata only: never prompts, responses, reasoning or secrets. */

export type Measurement = 'PROVIDER_REPORTED' | 'LOCALLY_MEASURED' | 'ESTIMATED' | 'UNKNOWN';
export type Confidence = 'high' | 'medium' | 'low';
export type BudgetMode = 'off' | 'observe' | 'advisory' | 'adaptive' | 'strict';
export const BUDGET_MODES: readonly BudgetMode[] = ['off', 'observe', 'advisory', 'adaptive', 'strict'];
export type BudgetPhase = 'exploration' | 'planning' | 'implementation' | 'testing' | 'review' | 'contingency';
export const BUDGET_PHASES: readonly BudgetPhase[] = [
  'exploration',
  'planning',
  'implementation',
  'testing',
  'review',
  'contingency',
];
export type Billing = 'api' | 'subscription' | 'unknown';
export type RawFormat = 'anthropic' | 'openai' | 'gemini' | 'codex' | 'normalized' | 'legacy';

/**
 * Non-overlapping token categories. `input` excludes cache reads and writes; `output` includes any
 * reasoning; `reasoning` is an informational subset of `output` and is never added again.
 * `null` means unknown: it is never replaced by zero.
 */
/** Token counts folded by compaction for one operation; `unknown` marks an incomplete folded event. */
export interface CompactedOp {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  unknown: boolean;
}

export interface TokenCounts {
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  reasoning: number | null;
}

/** Where a usage event is attributed. Every field is optional except the agent. */
export interface UsageScope {
  project_id?: string | null;
  session_id?: string | null;
  task_id?: string | null;
  item?: string | null;
  agent: string;
  provider?: string | null;
  model?: string | null;
  phase?: BudgetPhase | null;
}

export interface UsageEvent {
  schema: 'foker.budget.usage/1';
  event_id: string;
  /** When the usage happened (as reported); `recorded_at` is when Foker stored it. */
  at: string;
  recorded_at: string;
  project_id: string | null;
  session_id: string | null;
  task_id: string | null;
  item: string | null;
  agent: string;
  provider: string | null;
  model: string | null;
  phase: BudgetPhase | null;
  operation_id: string | null;
  tokens: TokenCounts;
  estimated: { input: number | null; output: number | null } | null;
  cost: { amount: string | null; currency: string | null; source: Measurement; pricing_version: string | null };
  billing: Billing;
  source: Measurement;
  confidence: Confidence;
  raw_format: RawFormat;
  /** sha256 (hex, 32 chars) of the canonical event without `sha`: detects torn or edited lines. */
  sha: string;
}

export interface TokenLimit {
  tokens?: number;
  /** Decimal string in `currency`. */
  cost?: string;
  currency?: string;
}

export type ReservationStatus = 'active' | 'pending_reconciliation' | 'reconciled' | 'released';

export interface Reservation {
  operation_id: string;
  scopes: string[];
  agent: string;
  phase: BudgetPhase | null;
  tokens: number;
  cost: string | null;
  currency: string | null;
  estimate: { optimistic: number; expected: number; conservative: number } | null;
  status: ReservationStatus;
  created_at: string;
  expires_at: string;
  settled_at: string | null;
  owner: { pid: number; host: string };
  /** Tokens of usage events linked to this operation (known categories only). */
  consumed_tokens: number;
  consumed_unknown: boolean;
  overrun_tokens: number;
  note: string | null;
}

export interface IncreaseRequest {
  id: string;
  scope: string;
  created_at: string;
  status: 'open' | 'approved' | 'rejected';
  original: TokenLimit;
  confirmed_tokens: number;
  estimated_pending_tokens: number;
  remaining_tokens: number | null;
  increase: TokenLimit;
  reason: string;
  pending_work: string[];
  alternatives: string[];
  decided_at: string | null;
  decided_by: string | null;
}

export interface LimitChange {
  at: string;
  scope: string;
  from: TokenLimit | null;
  to: TokenLimit | null;
  actor: string;
  human: boolean;
}

export interface BudgetSettings {
  /** `count`: cache reads count toward token budgets; `exclude`: reported only. */
  cache_reads: 'count' | 'exclude';
  reservation_ttl_s: number;
  /** Days of live events before `compact` folds them into totals; `null` keeps them. */
  retention_days: number | null;
  /** Phase allocation ratios as decimal strings summing to 1; `null` disables phase sub-limits. */
  allocation: Record<BudgetPhase, string> | null;
  /** Phases whose share other phases may never borrow. */
  protected_phases: BudgetPhase[];
  /**
   * Utilization levels of the `adaptive` mode (hypothesis defaults, to tune with evidence). Older state
   * files lack it and load with the defaults. Raising a value loosens the budget: needs a person.
   */
  adaptive_thresholds: { optimize: number; reduce: number; essential: number; pause: number };
}

export interface ScopeTotals {
  events: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  reasoning: number;
  /** Events with at least one unknown token category. */
  unknown_events: number;
  /** Per currency, decimal strings. */
  cost: Record<string, string>;
  cost_unknown_events: number;
  estimated_cost_events: number;
}

export interface BudgetState {
  schema: 'foker.budget.state/1';
  mode: BudgetMode;
  created_at: string;
  updated_at: string;
  limits: Record<string, TokenLimit>;
  defaults: { session?: TokenLimit; task?: TokenLimit; agent?: TokenLimit };
  settings: BudgetSettings;
  reservations: Record<string, Reservation>;
  requests: Record<string, IncreaseRequest>;
  compacted: {
    through: string | null;
    events: number;
    ids: string[];
    totals: Record<string, ScopeTotals>;
    /** Usage folded per operation id, so a reservation keeps compacted consumption (and unknowns). */
    ops?: Record<string, CompactedOp>;
    /** True when `ops` was rebuilt from reservations after an older compaction (see migrateCompactedOps). */
    ops_partial?: boolean;
  };
  history: LimitChange[];
}
