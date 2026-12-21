import { FokerError } from '@foker/engine';
import { formatMoney, parseMoney } from './money.js';
import { BUDGET_PHASES, type BudgetPhase } from './types.js';

type Level = 'low' | 'medium' | 'high';

export interface AllocationSignals {
  complexity: Level;
  risk: Level;
  context: 'small' | 'medium' | 'large';
  observed_share?: Partial<Record<BudgetPhase, number>>;
  samples?: number;
}

const ONE = parseMoney('1');
/** Observed history blends only with at least this many samples. */
const MIN_OBSERVED_SAMPLES = 5;
/** Heuristic hypotheses (unmeasured): weight multipliers per signal. */
const RISK_BOOST: Record<Level, number> = { low: 1, medium: 1.1, high: 1.3 };
const COMPLEXITY_IMPL: Record<Level, number> = { low: 0.95, medium: 1, high: 1.1 };
const CONTEXT_EXPLORATION: Record<'small' | 'medium' | 'large', number> = { small: 0.85, medium: 1, large: 1.4 };
const PROTECTED_DEFAULT: BudgetPhase[] = ['testing', 'review'];
const WEIGHT_SCALE = 1_000_000n;

function parseRatios(ratios: Record<BudgetPhase, string>, name: string): bigint[] {
  let total = 0n;
  const out = BUDGET_PHASES.map((p) => {
    if (ratios[p] === undefined) throw new FokerError('FKR-INP-001', `${name}: missing ${p}`);
    const v = parseMoney(ratios[p], `${name}.${p}`);
    total += v;
    return v;
  });
  if (total !== ONE) throw new FokerError('FKR-INP-001', `${name}: ratios must sum to exactly 1`);
  return out;
}

function mult(n: number): bigint {
  return BigInt(Math.round(n * Number(WEIGHT_SCALE)));
}

/** Largest-remainder split of `total` by non-negative integer weights; the parts sum to `total` exactly. */
function apportion(total: bigint, weights: bigint[]): bigint[] {
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (sum === 0n || total === 0n) return weights.map(() => 0n);
  const parts = weights.map((w) => (w * total) / sum);
  let left = total - parts.reduce((a, b) => a + b, 0n);
  const order = weights
    .map((w, i) => ({ i, rem: (w * total) % sum }))
    .sort((a, b) => (a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1));
  for (const { i } of order) {
    if (left <= 0n) break;
    parts[i] = (parts[i] ?? 0n) + 1n;
    left -= 1n;
  }
  return parts;
}

/**
 * Adapts the base phase split to task signals. Ratios sum exactly to 1, each phase stays within
 * [0.5x, 1.5x] of its base, and protected testing/review never drop below base.
 */
export function adaptAllocation(base: Record<BudgetPhase, string>, s: AllocationSignals): Record<BudgetPhase, string> {
  const b = parseRatios(base, 'base');
  const w = b.map((v, i) => {
    const phase = BUDGET_PHASES[i] as BudgetPhase;
    let m = 1;
    if (phase === 'testing' || phase === 'review') m *= RISK_BOOST[s.risk];
    if (phase === 'implementation') m *= COMPLEXITY_IMPL[s.complexity];
    if (phase === 'planning' && s.complexity === 'high') m *= 1.1;
    if (phase === 'exploration') m *= CONTEXT_EXPLORATION[s.context];
    let weight = v * mult(m);
    const obs = s.observed_share?.[phase];
    if ((s.samples ?? 0) >= MIN_OBSERVED_SAMPLES && obs !== undefined && Number.isFinite(obs) && obs >= 0 && obs <= 1) {
      weight = (weight + BigInt(Math.round(obs * 1e15)) * WEIGHT_SCALE) / 2n;
    }
    return weight;
  });
  const lower = b.map((v, i) => (PROTECTED_DEFAULT.includes(BUDGET_PHASES[i] as BudgetPhase) ? v : v / 2n));
  const upper = b.map((v) => (v * 3n) / 2n);
  const value = solveBounded(w, lower, upper);
  const out = {} as Record<BudgetPhase, string>;
  BUDGET_PHASES.forEach((p, i) => {
    out[p] = formatMoney(value[i] ?? 0n);
  });
  return out;
}

/** Proportional split of ONE by weights, clamped to [lower, upper] with exact conservation. */
function solveBounded(w: bigint[], lower: bigint[], upper: bigint[]): bigint[] {
  const n = w.length;
  const fixed: (bigint | null)[] = new Array(n).fill(null);
  let value: bigint[] = new Array(n).fill(0n);
  for (let round = 0; round <= n; round++) {
    const free = fixed.map((f, i) => (f === null ? i : -1)).filter((i) => i >= 0);
    const remaining = ONE - fixed.reduce<bigint>((a, f) => a + (f ?? 0n), 0n);
    const split = apportion(
      remaining,
      free.map((i) => w[i] ?? 0n),
    );
    value = fixed.map((f) => f ?? 0n);
    free.forEach((i, k) => {
      value[i] = split[k] ?? 0n;
    });
    let low = 0n;
    let high = 0n;
    for (const i of free) {
      const v = value[i] ?? 0n;
      if (v < (lower[i] ?? 0n)) low += (lower[i] ?? 0n) - v;
      if (v > (upper[i] ?? 0n)) high += v - (upper[i] ?? 0n);
    }
    if (low === 0n && high === 0n) break;
    for (const i of free) {
      const v = value[i] ?? 0n;
      if (low >= high && v < (lower[i] ?? 0n)) fixed[i] = lower[i] ?? 0n;
      else if (high > low && v > (upper[i] ?? 0n)) fixed[i] = upper[i] ?? 0n;
    }
  }
  // Rounding can leave a one-unit bound violation or imbalance: repair deterministically.
  let diff = ONE - value.reduce((a, v) => a + v, 0n);
  for (let i = 0; i < n && diff !== 0n; i++) {
    const v = value[i] ?? 0n;
    const next = v + diff;
    const clamped = next < (lower[i] ?? 0n) ? (lower[i] ?? 0n) : next > (upper[i] ?? 0n) ? (upper[i] ?? 0n) : next;
    value[i] = clamped;
    diff -= clamped - v;
  }
  return value;
}

export interface PhasePlan {
  phase: BudgetPhase;
  ratio: string;
  allocated: number;
  used: number;
  remaining: number;
  protected: boolean;
  completed: boolean;
}

/**
 * Splits `total` tokens across phases (largest remainder, exact), releases unused tokens of completed
 * phases to unfinished ones, and covers overruns from contingency first, then other non-protected
 * unfinished phases. Protected phases never lend. The sum of `allocated` always equals `total`.
 */
export function planPhases(
  total: number,
  ratios: Record<BudgetPhase, string>,
  used: Partial<Record<BudgetPhase, number>>,
  options: { protected?: BudgetPhase[]; completed?: BudgetPhase[] } = {},
): { phases: PhasePlan[]; total: number; free: number; overrun: number } {
  if (!Number.isSafeInteger(total) || total < 0)
    throw new FokerError('FKR-INP-001', 'total: must be a non-negative integer');
  const r = parseRatios(ratios, 'ratios');
  const prot = new Set(options.protected ?? PROTECTED_DEFAULT);
  const done = new Set(options.completed ?? []);
  const u = BUDGET_PHASES.map((p) => {
    const v = used[p] ?? 0;
    if (!Number.isSafeInteger(v) || v < 0)
      throw new FokerError('FKR-INP-001', `used.${p}: must be a non-negative integer`);
    return v;
  });
  const alloc = apportion(BigInt(total), r).map(Number);
  const unfinished = BUDGET_PHASES.map((p, i) => (done.has(p) ? -1 : i)).filter((i) => i >= 0);

  // Release the unused share of completed phases to unfinished phases, proportionally to ratio.
  const releasable = unfinished.length > 0 && unfinished.some((i) => (r[i] ?? 0n) > 0n);
  if (releasable) {
    let surplus = 0;
    BUDGET_PHASES.forEach((p, i) => {
      if (done.has(p) && (alloc[i] ?? 0) > (u[i] ?? 0)) {
        surplus += (alloc[i] ?? 0) - (u[i] ?? 0);
        alloc[i] = u[i] ?? 0;
      }
    });
    const split = apportion(
      BigInt(surplus),
      unfinished.map((i) => r[i] ?? 0n),
    );
    unfinished.forEach((i, k) => {
      alloc[i] = (alloc[i] ?? 0) + Number(split[k] ?? 0n);
    });
  }

  // Cover overruns: contingency first, then other non-protected unfinished phases.
  const contingency = BUDGET_PHASES.indexOf('contingency');
  const lenders = (self: number) =>
    [contingency, ...BUDGET_PHASES.map((_, i) => i).filter((i) => i !== contingency)].filter(
      (i) => i !== self && unfinished.includes(i) && !prot.has(BUDGET_PHASES[i] as BudgetPhase),
    );
  BUDGET_PHASES.forEach((_, i) => {
    let need = (u[i] ?? 0) - (alloc[i] ?? 0);
    for (const l of lenders(i)) {
      if (need <= 0) break;
      const spare = (alloc[l] ?? 0) - (u[l] ?? 0);
      if (spare <= 0) continue;
      const take = Math.min(spare, need);
      alloc[l] = (alloc[l] ?? 0) - take;
      alloc[i] = (alloc[i] ?? 0) + take;
      need -= take;
    }
  });

  const phases = BUDGET_PHASES.map<PhasePlan>((phase, i) => ({
    phase,
    ratio: ratios[phase],
    allocated: alloc[i] ?? 0,
    used: u[i] ?? 0,
    remaining: Math.max(0, (alloc[i] ?? 0) - (u[i] ?? 0)),
    protected: prot.has(phase),
    completed: done.has(phase),
  }));
  return {
    phases,
    total,
    free: phases.reduce((a, p) => a + p.remaining, 0),
    overrun: phases.reduce((a, p) => a + Math.max(0, p.used - p.allocated), 0),
  };
}
