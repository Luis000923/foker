import type { AutofokerItem, AutofokerModels } from '@foker/schemas';
import { objectWords } from './prompt/intent.js';
import { words } from './prompt/text.js';
import { classifyTask } from './router.js';
import { classifyTitle, type TaskInput } from './tasks.js';

/**
 * Optional simplicity policy (ADR-078), off unless a person sets `execution.simplicity: balanced`. It decides how
 * work is cut and what the brief says. It never touches scopes, gates, approvals, trust or evidence.
 */
export const isBalanced = (models: AutofokerModels | null | undefined): boolean =>
  models?.execution?.simplicity === 'balanced';

/**
 * Adapted from the skill `ponytail` of DietrichGebert/ponytail (MIT, commit c0184881); see NOTICE. One line, because
 * it is read again in every call of the unit.
 */
export const SMALLEST_CHANGE =
  'Use the first option that fully works: nothing (nobody asked for it), what this project already has, the standard library or platform, an installed dependency, new minimal code. Finish every caller and test that the change reaches. No abstraction, option or dependency without a present need; for authentication or cryptography use a maintained library, never your own. Never cut validation, authorization, error handling, accessibility, tests of risky logic or anything the person asked for.';

const WRITES_CODE = new Set<AutofokerItem['kind']>(['component', 'data', 'feature', 'fix', 'refactor']);

export const simplicitySteps = (
  models: AutofokerModels | null | undefined,
  item: Pick<AutofokerItem, 'kind'>,
): string[] => (isBalanced(models) && WRITES_CODE.has(item.kind) ? [SMALLEST_CHANGE] : []);

/** E2E, integration or load tests are a deliverable of their own, so they are not here. */
const PLAIN_TESTS = new Set(['test', 'tests', 'prueba', 'pruebas', 'unit', 'unitaria', 'unitarias']);

/** "and tests", "write tests for it": the tests of the work just named, not of something else. */
export function isBareTests(title: string): boolean {
  return words(title).some((w) => /^(tests?|pruebas?)$/.test(w)) && objectWords(title).every((w) => PLAIN_TESTS.has(w));
}

/** The units that can prove their own tests; a unit that only writes documents or tests cannot. */
const provesTests = (title: string): boolean => WRITES_CODE.has(classifyTitle(title).kind);

/**
 * Tests asked for with the work are proven by the units that do it: a criterion of each one, not one more unit.
 * `add` returns the unit with the criterion, or null when it has no room: then the tests stay as they were, because a
 * requirement is never dropped.
 */
export function foldTests<T extends { title: string }>(
  units: readonly T[],
  add: (unit: T, criterion: string) => T | null,
): T[] {
  let out: T[] = [];
  for (const unit of units) {
    const hosts = isBareTests(unit.title) ? out.filter((o) => provesTests(o.title)) : [];
    const folded = new Map(hosts.map((h) => [h, add(h, unit.title)]));
    if (!hosts.length || [...folded.values()].includes(null)) out.push(unit);
    else out = out.map((o) => folded.get(o) ?? o);
  }
  return out;
}

/** `foldTests` for the backlog, where a unit holds 20 criteria. */
export const foldTestInputs = (inputs: readonly TaskInput[]): TaskInput[] =>
  foldTests(inputs, (unit, criterion) =>
    (unit.acceptance?.length ?? 0) < 20 ? { ...unit, acceptance: [...(unit.acceptance ?? []), criterion] } : null,
  );

/** More than six globs would make the router choose a more expensive model (`requiredTier`). */
const MAX_SCOPE = 6;
const MAX_TITLE = 200;

/**
 * Joins planned units that differ only in what they name: same role, kind, dependencies, context and skills, and no
 * risk. Nothing is lost: scope and tests are the union. Work with risk keeps a unit of its own.
 */
export function mergeSiblings(items: readonly AutofokerItem[]): AutofokerItem[] {
  const alias = new Map<string, string>();
  const out: AutofokerItem[] = [];
  const open = new Map<string, AutofokerItem>();
  for (const original of items) {
    const item = { ...original, deps: [...new Set(original.deps.map((d) => alias.get(d) ?? d))] };
    const mergeable = /^T\d+$/.test(item.id) && classifyTask(item).risk.length === 0;
    const key = JSON.stringify([item.agent, item.kind, item.tier, item.deps, item.spec, item.skills, item.priority]);
    const host = mergeable ? open.get(key) : undefined;
    const title = host ? `${host.title}; ${item.title}` : '';
    const scope = host ? [...new Set([...host.scope, ...item.scope])] : [];
    if (host && title.length <= MAX_TITLE && scope.length <= MAX_SCOPE) {
      Object.assign(host, { title, scope, tests: [...new Set([...host.tests, ...item.tests])] });
      alias.set(item.id, host.id);
    } else {
      out.push(item);
      if (mergeable) open.set(key, item);
    }
  }
  return out;
}

/** A plan cut by `mergeSiblings`. A run keeps the cut it began with: another one would open finished units again. */
export const isMerged = (items: readonly AutofokerItem[]): boolean =>
  items.some((i) => /^T\d+$/.test(i.id) && /; (Modelo|Ruta|Integración)[ :]/.test(i.title));
