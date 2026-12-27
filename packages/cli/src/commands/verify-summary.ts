import type { ScenarioResult } from '@foker/autofoker';

/**
 * What an agent needs of a comparison that failed. One fault makes every step that passes through it differ, and each of
 * those steps again in several fields, so a line for each difference repeats the same fact dozens of times. Here there is
 * one line for each address where a scenario starts to differ; what comes after it in the same scenario is only counted.
 */

const GROUPS = 4;
const EXCERPT = 40;

type Difference = ScenarioResult['differences'][number];
const short = (text: string) => (text.length > EXCERPT ? `${text.slice(0, EXCERPT - 1)}…` : text);
/** The address without its query: the values of one form are not different faults. */
const address = (request: string) => request.split(/[?#]/)[0] as string;
const change = (d: Difference) => `${d.field} «${short(d.original)}» → «${short(d.migrated)}»`;

export interface FailureSummary {
  passed: number;
  failed: number;
  /** Components with a scenario that failed. */
  components: string[];
  problems: string[];
  /** Steps that differ after the first one of their scenario: a consequence, or a fault that shows once this is solved. */
  later_steps: number;
}

/** Every difference that nobody accepted, one for each line, to search in the whole answer. */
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
    const key = `${address(start.request)} ${change(main)}`;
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
    later_steps: later,
  };
}
