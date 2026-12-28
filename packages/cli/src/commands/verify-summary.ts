import type { ConcurrencyResult, ScenarioResult } from '@foker/autofoker';

/**
 * What an agent needs of a comparison that failed. One fault makes every step that passes through it differ, and each of
 * those steps again in several fields, so a line for each difference repeats the same fact dozens of times. Here there is
 * one line for each address where a scenario starts to differ; what comes after it in the same scenario is only counted.
 */

const GROUPS = 4;
const EXCERPT = 40;

type Difference = ScenarioResult['differences'][number];
const short = (text: string) => (text.length > EXCERPT ? `${text.slice(0, EXCERPT - 1)}…` : text);
/** Both values from a little before the place where they part: two texts with the same beginning are told apart. */
function change(d: Difference): string {
  // Counts, already short.
  if (d.field === 'concurrency') return `at once «${d.original}» → «${d.migrated}»`;
  // JSON: the place and the two values, and not two pieces of text where to look for them.
  if (d.at)
    return `${d.field} ${d.at.path || '(all)'}: original ${short(d.at.expected)}, migrated ${short(d.at.actual)} (${d.at.reason})`;
  let same = 0;
  while (same < d.original.length && d.original[same] === d.migrated[same]) same++;
  const from = same > 12 ? same - 12 : 0;
  const cut = (text: string) => `${from ? '…' : ''}${short(text.slice(from))}`;
  return `${d.field} «${cut(d.original)}» → «${cut(d.migrated)}»`;
}

/** One line about requests at once, or nothing when the application writes nothing that two visitors share. */
export function concurrencyLine(c: ConcurrencyResult | undefined): string | undefined {
  if (!c || c.classification === 'NOT_APPLICABLE') return undefined;
  if (!c.scenarios.length) return `${c.classification}: ${c.reason}`;
  if (c.classification === 'EQUIVALENT' && c.integrity.migrated === 'MET') return 'EQUIVALENT, data right';
  const why = c.classification === 'INCONCLUSIVE' && c.scenarios.find((s) => s.classification === 'INCONCLUSIVE');
  return `${c.classification}; data: original ${c.integrity.original}, migrated ${c.integrity.migrated}${why ? `; ${why.id}: ${why.original}` : ''}`;
}

export interface FailureSummary {
  passed: number;
  failed: number;
  /** Components with a scenario that failed. */
  components: string[];
  problems: string[];
  /** Scenarios without a verdict: with a fault elsewhere they are still not proven. */
  not_tested: number;
  /** Steps that differ after the first one of their scenario: a consequence, or a fault that shows once this is solved. */
  later_steps: number;
}

/** Every difference that nobody accepted, one for each line, to search in the whole answer. */
/** What a burst did not show: the place, the expected value and the one that came, ready to correct. */
export function burstChecks(c: ConcurrencyResult | undefined): Record<string, unknown> {
  const failed = (c?.scenarios ?? []).filter((s) => s.checks?.length);
  if (!failed.length) return {};
  const hint = failed.find((s) => s.hint)?.hint;
  return {
    checks: failed
      .flatMap((s) => (s.checks ?? []).map((f) => ({ scenario: s.id, status: 'failed', ...f })))
      .slice(0, 8),
    ...(hint ? { hint } : {}),
  };
}

export const everyDifference = (scenarios: ScenarioResult[]): string[] =>
  scenarios.flatMap((s) =>
    s.differences
      .filter((d) => !d.accepted)
      .map((d) => `${s.id} #${d.step} ${d.request} ${d.field}: «${d.original}» → «${d.migrated}»`.slice(0, 400)),
  );

export function summarizeFailures(scenarios: ScenarioResult[]): FailureSummary {
  const groups = new Map<string, { where: string; ids: string[]; first: Difference[] }>();
  let later = 0;
  const failed = scenarios.filter((s) => s.verdict === 'FAILED');
  for (const s of failed) {
    const open = s.differences.filter((d) => !d.accepted);
    const step = Math.min(...open.map((d) => d.step));
    const first = open.filter((d) => d.step === step);
    const start = first[0];
    if (!start) continue;
    later += new Set(open.filter((d) => d.step !== step).map((d) => d.step)).size;
    // The status says more than the text of the page that came with it.
    const main = first.find((d) => d.field === 'status') ?? start;
    // The whole values: only what is exactly the same is told once.
    const key = JSON.stringify([start.request, main.field, main.original, main.migrated]);
    const group = groups.get(key);
    if (group) group.ids.push(s.id);
    else groups.set(key, { where: `${s.id} #${step} ${short(start.request)}`, ids: [s.id], first });
  }
  const sorted = [...groups.values()].sort((a, b) => b.ids.length - a.ids.length);
  const problems = sorted.slice(0, GROUPS).map((g) => {
    const main = g.first.find((d) => d.field === 'status');
    // With the same status, what differs is the content: one field is enough to find it.
    const shown = main ? [main, ...g.first.filter((d) => d.field === 'location')] : g.first.slice(0, 1);
    const same = g.ids.length > 1 ? ` (+${g.ids.length - 1}: ${short(g.ids.slice(1).join(', '))})` : '';
    return `${g.where}: ${shown.map(change).join('; ')}${same}`;
  });
  if (sorted.length > GROUPS) problems.push(`+${sorted.length - GROUPS} more`);
  return {
    passed: scenarios.filter((s) => s.verdict === 'VERIFIED').length,
    failed: failed.length,
    components: [...new Set(failed.flatMap((s) => s.covers))].filter((c) => /^C\d/.test(c)).sort(),
    problems,
    not_tested: scenarios.filter((s) => s.verdict !== 'VERIFIED' && s.verdict !== 'FAILED').length,
    later_steps: later,
  };
}
