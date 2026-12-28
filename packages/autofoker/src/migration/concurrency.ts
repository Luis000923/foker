import { FokerError } from '@foker/engine';
import {
  type Baseline,
  crashed,
  type Difference,
  failureName,
  mapPath,
  type Observed,
  rulesOf,
  type Scenario,
  type ScenarioFile,
  type ScenarioResult,
  type Step,
  Visitor,
} from './equivalence.js';

/**
 * What a list of requests one after another cannot show: several visitors that write at the same moment. The same burst
 * goes to the original and to the new application, and two questions are answered apart: whether both behave the same,
 * and whether the data is right. An application that loses data as the original did is equivalent and is not correct.
 *
 * Races are a matter of luck: a burst that finds nothing has not proven that there is nothing. What the original lost or
 * repeated once is remembered while its scenarios are the same, so that luck does not make it a fault of the new one.
 */

/** What went wrong in a burst. The last four are about the data; the others, about the answer. */
export type Fault = 'server_error' | 'no_answer' | 'refused' | 'lost' | 'duplicated' | 'statuses' | 'shows';
const DATA: ReadonlySet<Fault> = new Set<Fault>(['lost', 'duplicated', 'statuses', 'shows']);

export interface Burst {
  requests: number;
  /** How many answers had each status. 0: no answer. */
  statuses: Record<string, number>;
  faults: Partial<Record<Fault, number>>;
  /** Why it proves nothing, or null. */
  inconclusive: string | null;
}
export type Bursts = Record<string, Burst>;

export type Classification =
  | 'EXISTING_DEFECT'
  | 'INTRODUCED_REGRESSION'
  | 'IMPROVED_BEHAVIOR'
  | 'EQUIVALENT'
  | 'INCONCLUSIVE'
  | 'NOT_APPLICABLE';
export type Integrity = 'MET' | 'VIOLATED' | 'UNKNOWN';

export interface ConcurrencyResult {
  classification: Classification;
  /** Whether the data is right, whatever the other application does. */
  integrity: { original: Integrity; migrated: Integrity };
  scenarios: { id: string; classification: Classification; original: string; migrated: string }[];
  /** Why there is nothing to compare, when there is not. */
  reason: string | null;
}

const RANK: Classification[] = [
  'INTRODUCED_REGRESSION',
  'INCONCLUSIVE',
  'EXISTING_DEFECT',
  'IMPROVED_BEHAVIOR',
  'EQUIVALENT',
];

/** Writes the marks of one request in every text of a step. `{n}` alone in a JSON value is a number. */
function fill<T>(value: T, marks: { id: string; n: number; round: number }): T {
  if (typeof value === 'string') {
    if (value === '{n}') return marks.n as T;
    return value
      .replaceAll('{id}', marks.id)
      .replaceAll('{n}', String(marks.n))
      .replaceAll('{round}', String(marks.round)) as T;
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, marks)) as T;
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, marks)])) as T;
  return value;
}
const texts = (record: Record<string, string> | undefined, marks: Parameters<typeof fill>[1]) =>
  record && Object.fromEntries(Object.entries(record).map(([k, v]) => [k, String(fill(v, marks))]));
function stepFor(step: Step, marks: Parameters<typeof fill>[1]): Step {
  const { form, headers, ...rest } = step;
  return {
    ...fill(rest, marks),
    path: String(fill(step.path, marks)),
    ...(form ? { form: texts(form, marks) as Record<string, string> } : {}),
    ...(headers ? { headers: texts(headers, marks) as Record<string, string> } : {}),
  };
}

const times = (text: string, part: string) => (part ? text.split(part).length - 1 : 0);
const accepted = (seen: Observed) => seen.status >= 200 && seen.status < 400 && !crashed(seen);

/** Sends one burst to one application. `address` gives the path there for a path of the original. */
async function burst(scenario: Scenario, base: URL, address: (step: Step) => string): Promise<Burst> {
  const plan = scenario.concurrent as NonNullable<Scenario['concurrent']>;
  // Unique in this server too, which may keep the data of an earlier burst.
  const nonce = Date.now().toString(36).slice(-6);
  const label = (round: number, n: number) => `${nonce}${round}-${String(n).padStart(2, '0')}`;
  const result: Burst = { requests: 0, statuses: {}, faults: {}, inconclusive: null };
  const fault = (kind: Fault, n = 1) => {
    if (n > 0) result.faults[kind] = (result.faults[kind] ?? 0) + n;
  };
  const go = (visitor: Visitor, step: Step) => visitor.go(step, address(step));
  const enter = async (marks: Parameters<typeof fill>[1]) => {
    const visitor = new Visitor(base, (p) => p, []);
    for (const step of scenario.steps) await go(visitor, stepFor(step, marks));
    return visitor;
  };
  const look = async () => {
    const marks = { id: label(0, 0), n: 0, round: 0 };
    const seen = await go(await enter(marks), stepFor(plan.read as Step, marks));
    return crashed(seen) || seen.status >= 400 ? null : (seen.json ?? seen.text ?? '');
  };

  // One request alone first: it shows that the request is accepted and that `read` has what `each` looks for.
  let once = 0;
  if (plan.each) {
    const marks = { id: label(0, 1), n: 1, round: 0 };
    const alone = await go(await enter(marks), stepFor(plan.send, marks));
    const page = accepted(alone) ? await look() : null;
    once = page === null ? 0 : times(page, String(fill(plan.each, marks)));
    if (!once)
      return {
        ...result,
        inconclusive: accepted(alone)
          ? 'the answer to `read` does not show the text of `each` after one request alone'
          : `one request alone is not accepted (${alone.status})`,
      };
  }
  for (let round = 1; round <= plan.rounds; round++) {
    const visitors = await Promise.all(
      Array.from({ length: plan.times }, async (_, i) => {
        const marks = { id: label(round, i + 1), n: i + 1, round };
        return { marks, visitor: await enter(marks) };
      }),
    );
    const answers = await Promise.all(
      visitors.map(async ({ marks, visitor }) => {
        try {
          return { marks, seen: await go(visitor, stepFor(plan.send, marks)) };
        } catch (error) {
          if (error instanceof FokerError) throw error;
          return { marks, seen: null };
        }
      }),
    );
    result.requests += answers.length;
    const count: Record<string, number> = {};
    for (const { seen } of answers) count[seen?.status ?? 0] = (count[seen?.status ?? 0] ?? 0) + 1;
    for (const [status, n] of Object.entries(count)) result.statuses[status] = (result.statuses[status] ?? 0) + n;
    fault('no_answer', answers.filter((a) => !a.seen).length);
    fault('server_error', answers.filter((a) => a.seen && crashed(a.seen)).length);
    if (plan.statuses) {
      const wanted = plan.statuses;
      const all = new Set([...Object.keys(wanted), ...Object.keys(count)]);
      if ([...all].some((s) => (wanted[s] ?? 0) !== (count[s] ?? 0))) fault('statuses');
    } else fault('refused', answers.filter((a) => a.seen && a.seen.status >= 400 && a.seen.status < 500).length);
    if (!plan.read) continue;
    const page = await look();
    if (page === null) return { ...result, inconclusive: 'the application does not answer to `read` after the burst' };
    if (plan.each)
      for (const { marks, seen } of answers) {
        if (!seen || !accepted(seen)) continue;
        const shown = times(page, String(fill(plan.each, marks)));
        if (shown < once) fault('lost');
        else if (shown > once) fault('duplicated');
      }
    fault('shows', (plan.shows ?? []).filter((text) => !page.includes(text)).length);
  }
  return result;
}

/** Sends the bursts of a file to one application, after everything else: they change its data. */
export async function sendBursts(file: ScenarioFile, base: URL, side: 'original' | 'migrated'): Promise<Bursts> {
  const rules = rulesOf(file.paths);
  const address = (step: Step) => (side === 'original' ? step.path : (step.target_path ?? mapPath(step.path, rules)));
  const all: Bursts = {};
  for (const scenario of file.scenarios)
    if (scenario.concurrent)
      all[scenario.id] = await burst(scenario, base, address).catch((error: unknown) => {
        if (error instanceof FokerError) throw error;
        const inconclusive = `the application stopped answering (${failureName(error)})`;
        return { requests: 0, statuses: {}, faults: {}, inconclusive };
      });
  return all;
}

/** Adds what an earlier burst of the same scenarios saw the original lose or repeat. Nothing else is kept: a refusal or an
 * error may come from a server that was not ready. */
export function rememberRaces(now: Bursts, before: Bursts): Bursts {
  return Object.fromEntries(
    Object.entries(now).map(([id, burst]) => {
      const { lost, duplicated } = before[id]?.inconclusive === null ? before[id].faults : {};
      return [
        id,
        burst.inconclusive
          ? burst
          : {
              ...burst,
              faults: { ...(lost ? { lost } : {}), ...(duplicated ? { duplicated } : {}), ...burst.faults },
            },
      ];
    }),
  );
}

const integrityOf = (b: Burst | undefined): Integrity =>
  !b || b.inconclusive ? 'UNKNOWN' : (Object.keys(b.faults) as Fault[]).some((f) => DATA.has(f)) ? 'VIOLATED' : 'MET';

export function classify(original: Burst | undefined, migrated: Burst | undefined): Classification {
  if (!original || original.inconclusive || !migrated) return 'INCONCLUSIVE';
  // The original did it and the new application cannot: that is known without more.
  if (migrated.inconclusive) return 'INTRODUCED_REGRESSION';
  const before = Object.keys(original.faults);
  const after = Object.keys(migrated.faults);
  if (after.some((f) => !before.includes(f))) return 'INTRODUCED_REGRESSION';
  if (after.length) return 'EXISTING_DEFECT';
  return before.length ? 'IMPROVED_BEHAVIOR' : 'EQUIVALENT';
}

/** `30 requests: 201×27, 500×3; server_error 3, lost 2`. Counts only: nothing that the application answered. */
export function describeBurst(b: Burst | undefined): string {
  if (!b) return 'not recorded';
  if (b.inconclusive) return b.inconclusive;
  const list = (record: Record<string, number>, join: string) =>
    Object.entries(record)
      .map(([k, n]) => `${k === '0' ? 'none' : k}${join}${n}`)
      .join(', ');
  const faults = list(b.faults as Record<string, number>, ' ');
  return `${b.requests} requests: ${list(b.statuses, '×')}${faults ? `; ${faults}` : ''}`;
}

const VERDICT: Record<Classification, ScenarioResult['verdict']> = {
  INTRODUCED_REGRESSION: 'FAILED',
  // Both do it: a person decides whether the new application may go on doing it.
  EXISTING_DEFECT: 'REQUIRES_HUMAN_REVIEW',
  IMPROVED_BEHAVIOR: 'VERIFIED',
  EQUIVALENT: 'VERIFIED',
  INCONCLUSIVE: 'NOT_TESTED',
  NOT_APPLICABLE: 'NOT_TESTED',
};

export function compareBursts(file: ScenarioFile, original: Bursts, migrated: Bursts): ScenarioResult[] {
  return file.scenarios.flatMap((s): ScenarioResult[] => {
    if (!s.concurrent) return [];
    const [a, b] = [original[s.id], migrated[s.id]];
    const kind = classify(a, b);
    const difference: Difference = {
      step: 1,
      request: `${s.concurrent.send.method} ${s.concurrent.send.path} ×${s.concurrent.times}`,
      field: 'concurrency',
      original: describeBurst(a),
      migrated: describeBurst(b),
      accepted: kind === 'EXISTING_DEFECT' ? 'the original does it too: it is equivalent and it is not correct' : null,
    };
    return [
      {
        // Its steps have a result of their own.
        id: s.steps.length ? `${s.id} (at once)` : s.id,
        covers: s.covers,
        steps: 1,
        evidence: 'requests',
        concurrency: kind,
        differences: kind === 'INTRODUCED_REGRESSION' || kind === 'EXISTING_DEFECT' ? [difference] : [],
        verdict: VERDICT[kind],
      },
    ];
  });
}

/** Whether some request that writes was accepted by the original: only then can two of them meet. */
export const writes = (file: ScenarioFile, baseline: Baseline): boolean =>
  file.scenarios.some((s) =>
    s.steps.some((step, i) => {
      const seen = baseline[s.id]?.[i];
      return seen !== undefined && !/^(GET|HEAD|OPTIONS)$/.test(step.method) && accepted(seen);
    }),
  );

export function concurrencyOf(
  file: ScenarioFile,
  baseline: Baseline,
  original: Bursts,
  migrated: Bursts,
): ConcurrencyResult {
  const scenarios = file.scenarios
    .filter((s) => s.concurrent)
    .map((s) => ({
      id: s.id,
      classification: classify(original[s.id], migrated[s.id]),
      original: describeBurst(original[s.id]),
      migrated: describeBurst(migrated[s.id]),
    }));
  if (!scenarios.length) {
    const none = file.no_concurrency ?? (writes(file, baseline) ? null : 'no scenario writes data');
    return {
      classification: none ? 'NOT_APPLICABLE' : 'INCONCLUSIVE',
      integrity: { original: 'UNKNOWN', migrated: 'UNKNOWN' },
      scenarios,
      reason: none ?? 'the application accepts requests that write and no scenario sends several at once',
    };
  }
  const worst = (side: Bursts): Integrity => {
    const all = scenarios.map((s) => integrityOf(side[s.id]));
    return all.includes('VIOLATED') ? 'VIOLATED' : all.includes('UNKNOWN') ? 'UNKNOWN' : 'MET';
  };
  return {
    classification: RANK.find((c) => scenarios.some((s) => s.classification === c)) ?? 'INCONCLUSIVE',
    integrity: { original: worst(original), migrated: worst(migrated) },
    scenarios,
    reason: null,
  };
}
