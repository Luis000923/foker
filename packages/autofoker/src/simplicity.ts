import type { AutofokerItem, AutofokerModels } from '@foker/schemas';
import { fold, wordSet, words } from './prompt/text.js';
import { classifyTask } from './router.js';
import { classifyTitle, type TaskInput, taskKey } from './tasks.js';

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

/** The only words that "and tests" or "write unit tests for it" may have. Any other word names work of its own. */
const TEST_WORDS = wordSet(
  'add create write include with and also please the some its their for it unit automated tests ' +
    'anade anadir agrega agregar crea crear escribe escribir incluye incluir con y tambien las unas sus para ello ' +
    'unitarias automaticas pruebas',
);

/** Tests of the work just named. End-to-end tests, tests of something named and "fix the tests" are not. */
export function isBareTests(title: string): boolean {
  const list = words(title);
  return list.some((w) => w === 'tests' || w === 'pruebas') && list.every((w) => TEST_WORDS.has(w));
}

/** `taskKey` of each unit of the backlog, and whether it already has the tests of its work as a criterion. */
export type Backlog = ReadonlyMap<string, boolean>;

export const backlogOf = (items: readonly AutofokerItem[]): Backlog =>
  new Map(
    items
      .filter((i) => i.status !== 'cancelled')
      .map((i) => [taskKey(i.title), (i.acceptance ?? []).some(isBareTests)]),
  );

/**
 * Tests asked for with the work are proven by the units that do it: a criterion of each one, not one more unit. It
 * happens only when nothing can be lost: every other unit writes code (documents need no tests) and either is new and
 * has room, or is in the backlog with its tests already. In any other case the list is returned as it was.
 */
export function foldTests<T extends { title: string }>(
  units: readonly T[],
  existing: Backlog,
  add: (unit: T, criterion: string) => T | null,
): T[] {
  const tests = units.filter((u) => isBareTests(u.title));
  const [bare] = tests;
  if (!bare || tests.length > 1) return [...units];
  const out: T[] = [];
  let hosts = 0;
  for (const unit of units) {
    if (unit === bare) continue;
    const { kind } = classifyTitle(unit.title);
    const covered = existing.get(taskKey(unit.title));
    if (kind !== 'docs' && (!WRITES_CODE.has(kind) || covered === false)) return [...units];
    const next = kind === 'docs' ? unit : (add(unit, bare.title) ?? (covered ? unit : null));
    if (!next) return [...units];
    if (kind !== 'docs') hosts++;
    out.push(next);
  }
  return hosts ? out : [...units];
}

/**
 * `foldTests` for the backlog, where a unit holds 20 criteria. A narrower scope was proposed for the work without its
 * tests, so the unit that takes them goes back to the scope that the person authorized.
 */
export const foldTestInputs = (inputs: readonly TaskInput[], existing: Backlog): TaskInput[] =>
  foldTests(inputs, existing, ({ scope: _proposed, ...unit }, criterion) =>
    (unit.acceptance?.length ?? 0) < 20 ? { ...unit, acceptance: [...(unit.acceptance ?? []), criterion] } : null,
  );

/** More than six globs would make the router choose a more expensive model (`requiredTier`). */
const MAX_SCOPE = 6;
const MAX_TITLE = 200;

/** Names of people, access and money, wider than the risks of the router: a false hit only leaves a unit apart. */
const DELICATE =
  /user|usuari|account|cuenta|role|\brol|permi|session|sesion|token|secret|key|clave|passw|contras|auth|login|admin|pay|pago|card|tarjeta|invoice|factur|refund|reembols|order.?pay|billing|cobro/;

/** The unit that holds each planned id: itself, or the one that took it in. */
export const joinedOwners = (items: readonly AutofokerItem[]): Map<string, string> =>
  new Map(items.flatMap((i) => [i.id, ...(i.joined ?? [])].map((id): [string, string] => [id, i.id])));

/**
 * Joins planned entities and public pages that differ only in what they name: same role, kind, dependencies, context
 * and skills. Nothing is lost: scope and tests are the union. `stored` holds the units of a run that already has some:
 * then only what that run had joined is joined.
 */
export function mergeSiblings(items: readonly AutofokerItem[], stored?: readonly AutofokerItem[]): AutofokerItem[] {
  const owner = joinedOwners(stored ?? []);
  const alias = new Map<string, string>();
  const out: AutofokerItem[] = [];
  const open = new Map<string, AutofokerItem>();
  for (const original of items) {
    const item = { ...original, deps: [...new Set(original.deps.map((d) => alias.get(d) ?? d))] };
    // `feature` holds private pages, sessions and integrations.
    const mergeable =
      /^T\d+$/.test(item.id) &&
      (item.kind === 'data' || item.kind === 'component') &&
      classifyTask(item).risk.length === 0 &&
      !DELICATE.test(fold(item.title));
    const group = stored ? (owner.get(item.id) ?? item.id) : '';
    const key = JSON.stringify([
      group,
      item.agent,
      item.kind,
      item.tier,
      item.deps,
      item.spec,
      item.skills,
      item.priority,
    ]);
    const host = mergeable ? open.get(key) : undefined;
    const title = host ? `${host.title}; ${item.title}` : '';
    const scope = host ? [...new Set([...host.scope, ...item.scope])] : [];
    if (host && title.length <= MAX_TITLE && scope.length <= MAX_SCOPE) {
      Object.assign(host, {
        title,
        scope,
        tests: [...new Set([...host.tests, ...item.tests])],
        joined: [...(host.joined ?? []), item.id],
      });
      alias.set(item.id, host.id);
    } else {
      out.push(item);
      if (mergeable) open.set(key, item);
    }
  }
  return out;
}
