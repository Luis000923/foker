import type { AutofokerItem, AutofokerModels, AutofokerProject } from '@foker/schemas';
import type { ResolvedProject } from './project.js';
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
  'Use the first option that fully works: nothing (nobody asked for it), what this project already has, the standard library or platform, an installed dependency, new minimal code. Finish every caller and test that the change reaches. No abstraction, option or dependency without a present need. Never cut validation, authorization, error handling, accessibility, tests of risky logic or anything the person asked for.';

/** Planned entities and public pages without a risk that the router knows do not need it: they have no such code. */
export const NO_OWN_CRYPTO = 'For authentication or cryptography use a maintained library, never your own.';

const WRITES_CODE = new Set<AutofokerItem['kind']>(['component', 'data', 'feature', 'fix', 'refactor']);

export const simplicitySteps = (
  models: AutofokerModels | null | undefined,
  item: Parameters<typeof classifyTask>[0] & Pick<AutofokerItem, 'origin'> & Partial<Pick<AutofokerItem, 'tests'>>,
): string[] => {
  if (!isBalanced(models) || !WRITES_CODE.has(item.kind)) return [];
  const simple =
    item.origin === 'plan' &&
    (item.kind === 'data' || item.kind === 'component') &&
    classifyTask(item).risk.length === 0 &&
    // The checks of an entity name its fields.
    !DELICATE.test(fold([item.title, ...(item.tests ?? [])].join(' ')));
  return [simple ? SMALLEST_CHANGE : `${SMALLEST_CHANGE} ${NO_OWN_CRYPTO}`];
};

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

const isStoppedTests = (i: AutofokerItem): boolean =>
  isBareTests(i.title) && i.stop?.cause === 'person_request' && ['cancelled', 'paused'].includes(i.status);

/** `taskKey` of each unit of the backlog, and whether it already has the tests of its work as a criterion. */
export type Backlog = ReadonlyMap<string, boolean | 'stopped'>;

export const backlogOf = (items: readonly AutofokerItem[]): Backlog =>
  new Map(
    items
      .filter((i) => i.status !== 'cancelled' || isStoppedTests(i))
      .map((i) => [taskKey(i.title), isStoppedTests(i) ? 'stopped' : (i.acceptance ?? []).some(isBareTests)]),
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
  // A person stopped the tests that stood alone: asking again waits for them (ADR-079), it is not folded in.
  if ([...existing.values()].includes('stopped')) return [...units];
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

/** Names of people, access and money. It can only keep a unit apart: what lets it join is `plainUnits`. */
const DELICATE =
  /user|usuari|account|cuenta|role|\brol|permi|session|sesion|token|secret|key|clave|passw|contras|auth|login|admin|pay|pago|card|tarjeta|invoice|factur|refund|reembols|order.?pay|billing|cobro/;

/**
 * Fields that hold no person, owner, money or reference to other data. The list is closed: a field that is not here
 * keeps its entity apart, so a missing word costs a unit and never a check.
 */
const PLAIN_FIELDS = new Set(
  (
    'id slug name title subtitle summary description body content excerpt label tag tags category color icon image ' +
    'position created_at updated_at published_at nombre titulo subtitulo resumen descripcion cuerpo contenido ' +
    'etiqueta etiquetas categoria imagen posicion'
  ).split(' '),
);

/**
 * Words of an entity that is published content. A name cannot show that data is about a person, their health or their
 * money (`Patient`, `Employee`, `Beneficiary`), and nothing else in the requirements says it either. So this list is
 * closed too: an entity that is not here stays apart.
 */
const CONTENT = new Set(
  (
    'post article topic tag category series gallery page news faq product entrada articulo tema etiqueta categoria ' +
    'serie galeria pagina noticia producto'
  ).split(' '),
);

/** Words of a page that only shows content, for its path and its purpose. Closed for the same reason. */
const READING = new Set(
  (
    'a an the of and for our us to de del la el los las y un una en sobre home inicio landing index page pages pagina ' +
    'paginas about acerca nosotros blog post posts article articles articulo articulos news noticias faq help ayuda ' +
    'topic topics tema temas tag tags category categories categoria categorias series gallery galeria portfolio ' +
    'portafolio history historia reading lectura read leer list lista listing listado detail detalle view ver product ' +
    'products producto productos catalog catalogo service services servicio servicios principal'
  ).split(' '),
);
const wordsOf = (text: string): string[] =>
  fold(text)
    .replace(/\[[^\]]*\]/g, ' ')
    .match(/[\p{L}\p{N}]+/gu) ?? [];
const isContent = (name: string) => {
  const all = wordsOf(name.replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2'));
  return all.length > 0 && all.every((word) => CONTENT.has(word));
};
const onlyReads = (path: string, purpose: string) =>
  wordsOf(purpose).length > 0 && [...wordsOf(path), ...wordsOf(purpose)].every((word) => READING.has(word));

/**
 * Titles of the planned units that the requirements themselves show to be plain. What the person did not declare
 * counts as delicate, also when Foker has a default for it, so with doubt a unit stays apart:
 * - a rule of the product (integration, notification, role, permission, security, or any requirement in free text) may
 *   speak about any unit: none is plain;
 * - an entity is plain when its name only has words of published content, it declares its fields and all of them are
 *   plain;
 * - a page is plain when the product has only plain entities, it is declared public, and its path and purpose only have
 *   words of reading.
 */
export function plainUnits(project: AutofokerProject, resolved: ResolvedProject): ReadonlySet<string> {
  const { architecture, constraints } = resolved.req;
  const asked = project.requirements.architecture;
  const rules = [
    architecture.integrations,
    constraints.security,
    resolved.notifications,
    resolved.nonFunctional,
    resolved.constraints,
    resolved.acceptance,
    resolved.secondary,
    asked?.auth?.roles,
    project.permissions,
    project.requirements.product?.features,
  ];
  if (resolved.adminPanel || rules.some((list) => list?.length)) return new Set();
  const entities = new Map((asked?.entities ?? []).map((e) => [e.name, e.fields ?? []]));
  const isPlain = ({ name }: { name: string }) => {
    const fields = entities.get(name);
    return isContent(name) && !!fields?.length && fields.every((f) => PLAIN_FIELDS.has(f));
  };
  const plain = new Set(architecture.entities.filter(isPlain).map((e) => `Modelo ${e.name}`));
  if (!architecture.entities.every(isPlain)) return plain;
  const open = new Set(
    (asked?.routes ?? [])
      .filter((r) => r.auth === false || (r.auth === undefined && architecture.auth.method === 'none'))
      .filter((r) => onlyReads(r.path, r.purpose ?? ''))
      .map((r) => r.path),
  );
  for (const r of architecture.routes) if (!r.auth && open.has(r.path)) plain.add(`Ruta ${r.path}: ${r.purpose}`);
  return plain;
}

/**
 * The unit that holds each planned id: itself, or the one that took it in, which is always before it. A unit that lost
 * its place has a later id than its parts (`reconcilePlan`), and their ids are of other work now.
 */
export const joinedOwners = (items: readonly AutofokerItem[]): Map<string, string> =>
  new Map(
    items.flatMap((i) =>
      [i.id, ...(i.joined ?? []).filter((id) => Number(id.slice(1)) > Number(i.id.slice(1)))].map(
        (id): [string, string] => [id, i.id],
      ),
    ),
  );

/**
 * Joins planned entities and public pages that differ only in what they name: same role, kind, dependencies, context
 * and skills, and that `plain` holds. Nothing is lost: scope and tests are the union. `stored` holds the units of a run
 * that already has some: then only what that run had joined is joined.
 */
export function mergeSiblings(
  items: readonly AutofokerItem[],
  plain: ReadonlySet<string>,
  stored?: readonly AutofokerItem[],
): AutofokerItem[] {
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
      plain.has(item.title) &&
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
