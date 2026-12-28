import {
  chooseMode,
  EXECUTION_POLICY,
  type ExecutionChoice,
  type ExecutionMode,
  LIGHT_SOURCE_TOKENS,
  type RequestedMode,
  type WorkSignals,
} from '../execution-policy.js';
import {
  routeName,
  type TechnologyProfile,
  technologyIds,
  VERIFIED_ROUTES,
  type VerifiedRoute,
} from '../technology/index.js';
import { dependencyOrder } from './discovery.js';
import type { Component, Inventory } from './inventory.js';
import { destination, type Layer, type MigrationRequest } from './request.js';

/** Mapping and planning. Everything here is a rule that can be read and tested; no model decides a strategy. */

export const STRATEGIES = [
  'reusable',
  'adaptable',
  'reimplementation',
  'human_decision',
  'no_equivalent',
  'obsolete',
] as const;
export type Strategy = (typeof STRATEGIES)[number];
export type Risk = 'low' | 'medium' | 'high';

export interface MappingRow {
  component: string;
  target: string;
  strategy: Strategy;
  risk: Risk;
  /** How to know that it works the same. */
  validation: string;
  /** Why a person has to decide, or what changes. */
  note: string | null;
  /** Set by `foker migrate --decide`. */
  decided?: { by: 'user'; reason: string; at: string };
}

export interface Issue {
  id: string;
  severity: 'blocker' | 'warning';
  message: string;
  alternatives: string[];
}

export interface Increment {
  id: string;
  title: string;
  agent: string;
  skills: string[];
  deps: string[];
  components: string[];
  acceptance: string[];
  /** Its work includes the comparison with the original. Plans made before 0.1.6-beta.6 only have the title. */
  verifies?: boolean;
  /** Steps that were joined in this one, because apart they cost more than they give. */
  steps?: string[];
}

export const verifies = (i: Pick<Increment, 'title' | 'verifies'>): boolean =>
  i.verifies ?? i.title === 'Verify equivalence';

export interface MigrationPlan {
  /** How much process this migration gets, and why (ADR-073). Absent in older plans, which are `advanced`. */
  execution?: ExecutionChoice & { signals: WorkSignals; units?: string };
  scope: 'full' | 'partial' | 'upgrade';
  /** Layers that change. The others stay as they are. */
  layers: Layer[];
  /** A test of Foker completes this route from end to end; otherwise the route is planned but not proven. */
  verified_route: string | null;
  issues: Issue[];
  mapping: MappingRow[];
  increments: Increment[];
}

const CLIENT_KINDS = new Set(['client', 'form', 'assets']);

function changedLayers(request: MigrationRequest, profile: TechnologyProfile): Layer[] {
  const present = technologyIds(profile);
  return (Object.keys(request.to) as Layer[]).filter((layer) => {
    const choice = request.to[layer];
    if (!choice || choice.source === 'kept') return false;
    if (!present.has(choice.id)) return true;
    // Same technology: it changes only if another version was asked for.
    return choice.source === 'requested' && choice.version !== null;
  });
}

function issuesOf(
  request: MigrationRequest,
  profile: TechnologyProfile,
  layers: readonly Layer[],
  inv: Inventory,
): Issue[] {
  const issues: Issue[] = [];
  const add = (id: string, severity: Issue['severity'], message: string, ...alternatives: string[]) =>
    issues.push({ id, severity, message, alternatives });
  const { backend, frontend, database } = request.to;
  const present = technologyIds(profile);
  for (const { id, name } of request.from)
    if (!present.has(id))
      add(
        'origin-not-found',
        'blocker',
        `${name} was named as the origin and nothing in the project shows it.`,
        'check the folder',
        'name another origin with --from',
      );
  for (const id of request.keep) {
    const layer = layers.find((l) => destination(id)?.layers.includes(l) && request.to[l]?.id !== id);
    if (layer)
      add(
        'keep-conflict',
        'blocker',
        `${destination(id)?.name} should be kept, and the request replaces it with ${request.to[layer]?.name}.`,
        'change only the other layers',
        'do not ask to keep it',
      );
  }
  if (layers.includes('backend') || layers.includes('language')) {
    const held = new Set(inv.components.flatMap((c) => c.sources.map((s) => s.replace(/:\d+$/, ''))));
    const outside = (inv.entries ?? []).filter((e) => !held.has(e.file));
    if (outside.length)
      add(
        'entry-not-covered',
        'blocker',
        `The application starts in ${outside.map((e) => e.file).join(', ')} and no component of the plan holds it.`,
        'migrate a smaller folder, so that all of it is read',
        'plan again after making the file readable',
      );
    else if (inv.entries && !inv.entries.length && !inv.components.some((c) => c.kind === 'page'))
      add(
        'entry-not-found',
        'warning',
        'Nothing in the project says which file starts the application.',
        'say in the base increment how the original starts',
        'declare it in the manifest of the project and plan again',
      );
  }
  if (!layers.length)
    add(
      'nothing-changes',
      'blocker',
      'The project already uses the destination.',
      'name a version, as in --to "php 8.4"',
    );
  const clientOnly =
    layers.includes('frontend') &&
    !layers.includes('backend') &&
    frontend &&
    !destination(frontend.id)?.layers.includes('backend');
  if (clientOnly && inv.components.some((c) => c.kind === 'page') && !inv.components.some((c) => c.kind === 'endpoint'))
    add(
      'pages-render-html',
      'warning',
      `The server renders whole pages. ${frontend?.name} can take over parts of a page, or the server needs endpoints that return data.`,
      `mount ${frontend?.name} inside the current pages, one part at a time`,
      'add JSON endpoints to the current back end first',
    );
  if (database && layers.includes('database')) {
    const from = request.from.find((f) => destination(f.id)?.layers.includes('database'));
    if (database.id === 'mongodb' && from)
      add(
        'relational-to-documents',
        'warning',
        'Tables, foreign keys and transactions have no direct equivalent in documents.',
        'keep a relational database',
        'design the documents with a person before moving data',
      );
    if (backend?.id === 'laravel' && database.id === 'mongodb')
      add(
        'orm-support',
        'warning',
        'Laravel needs the official MongoDB package for it.',
        'PostgreSQL or MySQL, supported by the framework',
      );
    add(
      'data-is-not-moved',
      'warning',
      'Foker prepares and checks the scripts with synthetic data. Moving real data is a separate, authorised step.',
      'rehearse with a copy that has no personal data',
    );
  }
  if (backend?.id === 'wordpress' || backend?.id === 'drupal')
    add('cms-target', 'warning', `Code becomes content and plugins in ${backend.name}: decide who edits what.`);
  if (present.has('wordpress') && backend && backend.id !== 'wordpress')
    add(
      'cms-content',
      'warning',
      'Posts, users, media and the editing panel live in WordPress, not in the code.',
      'keep WordPress as the source of content',
      'export the content and build an editing panel',
    );
  const php = profile.languages.find((l) => l.id === 'php');
  if (backend?.id === 'laravel')
    add(
      'php-version',
      'warning',
      `Laravel needs a current PHP version on the server${php?.version.value ? ` (the code suggests ${php.version.value})` : ''}. Check it before choosing the version of the framework.`,
    );
  const missing = (inv.needs ?? []).filter((n) => n.present === false);
  if (missing.length)
    add(
      'missing-dependencies',
      'warning',
      `The project names what it does not have: ${missing
        .slice(0, 8)
        .map((n) => `${n.kind} ${n.name} (${n.source})`)
        .join(
          ', ',
        )}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}. Find it, or confirm that nothing uses it.`,
    );
  if (profile.unknown.some((u) => u.id === 'tests'))
    add('no-tests', 'warning', 'The project has no tests: the current behaviour has to be recorded before any change.');
  return issues;
}

const KIND_VALIDATION: Record<Component['kind'], string> = {
  page: 'Same status, title and visible text for the same request',
  endpoint: 'Same status and body for the same request',
  form: 'Same result for valid, invalid and repeated submissions',
  auth: 'Login, refusal, logout and access without a session behave the same',
  table: 'Same columns, relations and row counts with synthetic data',
  module: 'Covered through the pages that use it',
  client: 'Same state of the page after the same interaction',
  upload: 'Accepted and refused files are the same, and so is where they are served',
  email: 'Same recipient, subject and body in a test outbox; nothing is sent',
  payment: 'Provider test mode only, reviewed by a person',
  scheduled: 'Same effect of one run on synthetic data',
  seo: 'Same title, description, canonical address, robots and sitemap; old addresses redirect',
  assets: 'Same files, reachable at the same or a redirected address',
  configuration: 'Each rule has an equivalent or a written reason not to',
  unknown: 'Decided by a person',
};

function mapComponent(
  c: Component,
  request: MigrationRequest,
  layers: readonly Layer[],
  profile: TechnologyProfile,
): MappingRow {
  const { backend, frontend, database, language } = request.to;
  const server = layers.includes('backend') || layers.includes('language');
  const client = layers.includes('frontend');
  const data = layers.includes('database');
  const sameLanguage = !language || technologyIds(profile).has(language.id);
  const serverName = layers.includes('backend')
    ? backend?.name
    : `${language?.name ?? ''} ${language?.version ?? ''}`.trim();
  const row = (target: string, strategy: Strategy, risk: Risk, note: string | null = null): MappingRow => ({
    component: c.id,
    target,
    strategy,
    risk,
    validation: KIND_VALIDATION[c.kind],
    note,
  });
  const unchanged = () => row('unchanged', 'reusable', 'low', 'It belongs to a layer that does not change.');
  const upgrade = !layers.includes('backend') && layers.includes('language') && sameLanguage;
  const code: Strategy = sameLanguage ? 'adaptable' : 'reimplementation';
  switch (c.kind) {
    case 'unknown':
      return row('undecided', 'human_decision', 'high', 'Foker cannot read this language.');
    case 'payment':
      return server
        ? row(
            `${serverName} integration`,
            'human_decision',
            'high',
            'Money: a person confirms the provider, the keys and the test mode.',
          )
        : unchanged();
    case 'table':
      if (data)
        return row(
          `${database?.name} table`,
          'adaptable',
          'high',
          'Types, defaults, collation and keys are reviewed column by column. Existing data is not touched.',
        );
      return server
        ? row(
            'same table',
            'reusable',
            'medium',
            'The new code reads the current schema; it does not create or alter tables.',
          )
        : unchanged();
    case 'auth': {
      if (!server) return unchanged();
      const weak = c.legacy.includes('password-md5') || profile.legacy.some((l) => l.id === 'password-md5');
      return weak
        ? row(
            `${serverName} authentication`,
            'human_decision',
            'high',
            'Passwords use md5 or sha1. Decide: rehash at the next login, or force a reset.',
          )
        : row(`${serverName} authentication`, code, 'high', 'Existing password hashes must keep working.');
    }
    case 'client':
      if (client) return row(`${frontend?.name} component`, 'reimplementation', 'medium');
      return unchanged();
    case 'page':
      if (!server && client)
        return destination(frontend?.id ?? '')?.layers.includes('backend')
          ? row(`${frontend?.name} page`, 'reimplementation', 'high')
          : row(`same page with ${frontend?.name}`, 'adaptable', 'medium');
      if (!server)
        return data ? row('same page', 'adaptable', 'medium', 'Its queries run on another engine.') : unchanged();
      return row(
        upgrade ? `same page on ${serverName}` : `${serverName} route, controller and view`,
        code,
        c.legacy.length ? 'high' : 'medium',
      );
    case 'endpoint':
    case 'form':
    case 'upload':
    case 'email':
    case 'scheduled':
    case 'module':
      if (!server && CLIENT_KINDS.has(c.kind) && client)
        return row(`${frontend?.name} component`, 'adaptable', 'medium');
      if (!server)
        return data ? row(`same ${c.kind}`, 'adaptable', 'medium', 'Its queries run on another engine.') : unchanged();
      return row(
        upgrade ? `same code on ${serverName}` : `${serverName} ${c.kind}`,
        code,
        c.legacy.length || c.kind === 'upload' ? 'high' : 'medium',
        c.kind === 'form' && !upgrade
          ? 'Adds the CSRF protection of the framework; the accepted data stays the same.'
          : null,
      );
    case 'seo':
      return server || client
        ? row('same metadata', 'adaptable', 'high', 'A changed address needs a permanent redirect.')
        : unchanged();
    case 'configuration':
      return server ? row(`${serverName} configuration`, 'adaptable', 'medium') : unchanged();
    case 'assets':
      return row(server || client ? 'copied to the public folder' : 'unchanged', 'reusable', 'low');
  }
}

/** A step of the whole pipeline, before a mode joins some of them. */
type StepRole = 'record' | 'base' | 'data' | 'access' | 'work' | 'close';

const chunk = <T>(list: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));

function incrementsOf(
  rows: readonly MappingRow[],
  inv: Inventory,
  layers: readonly Layer[],
  request: MigrationRequest,
  execution: ExecutionMode,
  tokensOf: (components: readonly string[]) => number,
): Increment[] {
  const kinds = new Map(inv.components.map((c) => [c.id, c]));
  const active = rows.filter((r) => r.target !== 'unchanged' && r.strategy !== 'obsolete');
  const of = (...wanted: Component['kind'][]) =>
    active.filter((r) => wanted.includes(kinds.get(r.component)?.kind ?? 'unknown')).map((r) => r.component);
  const list: (Increment & { role: StepRole })[] = [];
  const push = (
    role: StepRole,
    title: string,
    agent: string,
    skills: string[],
    deps: string[],
    components: string[],
    acceptance: string[],
  ): string => {
    const id = `M${String(list.length + 1).padStart(2, '0')}`;
    list.push({ role, id, title, agent, skills, deps, components, acceptance });
    return id;
  };
  const target = layers
    .map((l) => request.to[l]?.name)
    .filter(Boolean)
    .join(' + ');
  const server = layers.includes('backend') || layers.includes('language');
  const base = push(
    'record',
    'Record how the original behaves',
    'foker-qa',
    ['technology-migration', 'regression-testing'],
    [],
    [],
    [
      'Every component of the matrix has a scenario or a written reason not to',
      'The baseline is recorded with synthetic data',
    ],
  );
  const skeleton = push(
    'base',
    `Create the ${target} base in the isolated copy`,
    server ? 'foker-backend' : 'foker-frontend',
    ['technology-migration'],
    [base],
    of('configuration'),
    ['It starts and its own checks pass', 'The original project has no change'],
  );
  const tables = of('table');
  const data =
    tables.length && (server || layers.includes('database'))
      ? push(
          'data',
          layers.includes('database')
            ? 'Prepare the schema and its reviewable scripts'
            : 'Read the current schema from the new code',
          'foker-database',
          ['technology-migration', 'database-design'],
          [skeleton],
          tables,
          ['No table is dropped or altered in the original database', 'Row counts match with synthetic data'],
        )
      : skeleton;
  const auth = of('auth');
  const access = auth.length
    ? push(
        'access',
        'Move login, sessions and permissions',
        'foker-backend',
        ['technology-migration', 'secure-coding'],
        [data],
        auth,
        ['Login, refusal, logout and protected pages behave the same', 'Existing password hashes keep working'],
      )
    : data;
  const groups: string[] = [];
  const work: [string, string, string[], string[]][] = [
    [
      'server code',
      'foker-backend',
      ['technology-migration', 'backend-development'],
      of('module', 'endpoint', 'upload', 'email', 'scheduled', 'payment'),
    ],
    [
      'pages and forms',
      server ? 'foker-backend' : 'foker-frontend',
      ['technology-migration', server ? 'backend-development' : 'frontend-development'],
      of('page', 'form'),
    ],
    ['browser code', 'foker-frontend', ['technology-migration', 'frontend-development'], of('client')],
  ];
  // What others need goes first, and an increment waits only for those that hold what it needs: the rest can be done
  // at the same time by other agents.
  const links = inv.links ?? [];
  const placed = new Map<string, string>();
  for (const [what, agent, skills, components] of work)
    chunk(dependencyOrder(components, links), 8).forEach((part, i, all) => {
      const waits = new Set(
        links.filter((l) => part.includes(l.from) && l.kind !== 'form').flatMap((l) => placed.get(l.to) ?? []),
      );
      const id = push(
        'work',
        `Move ${what}${all.length > 1 ? ` (${i + 1} of ${all.length})` : ''}`,
        agent,
        skills,
        [access, ...[...waits].sort()],
        part,
        ['The scenarios of these components pass against the baseline'],
      );
      for (const component of part) placed.set(component, id);
      groups.push(id);
    });
  const seo = push(
    'close',
    'Keep addresses, metadata and static files',
    'foker-frontend',
    ['technology-migration'],
    groups.length ? groups : [access],
    of('seo', 'assets'),
    ['Every old address answers or redirects permanently', 'Title, description and canonical address match'],
  );
  const verify = push(
    'close',
    'Verify equivalence',
    'foker-qa',
    ['technology-migration', 'code-review'],
    [seo],
    [],
    ['`foker migrate --verify` reports no FAILED component', 'What is NOT_TESTED or needs a person is listed'],
  );
  push(
    'close',
    'Review and hand over',
    'foker-architect',
    ['technology-migration', 'technical-writing'],
    [verify],
    [],
    ['Differences, limits, irreversible steps and the way back are written', 'Nothing is deployed'],
  );
  return joinSteps(list, execution, target, tokensOf);
}

/**
 * Joins consecutive steps as the mode asks. Each unit has a claim, a submission, a commit and a check of its own: that
 * is worth it to separate what is risky or what does not fit in one context, and pure cost otherwise. The order of the
 * steps is an order of their dependencies, so joining neighbours never makes a cycle.
 */
function joinSteps(
  list: readonly (Increment & { role: StepRole })[],
  mode: ExecutionMode,
  target: string,
  tokensOf: (components: readonly string[]) => number,
): Increment[] {
  type Step = (typeof list)[number];
  const plain = ({ role: _role, ...step }: Step): Increment => step;
  const { split } = EXECUTION_POLICY[mode];
  if (split === 'layer') return list.map(plain);
  // What a cut by risk protects: data and access can be reviewed, repeated and restored alone. Without them a second
  // unit is only one more brief, submission and commit for the same agent.
  const whole = split === 'none' || (split === 'risk' && !list.some((s) => s.role === 'data' || s.role === 'access'));
  const first = (role: StepRole) => role === 'record' || role === 'base' || role === 'data';
  const together = (group: readonly Step[], next: Step): boolean => {
    if (whole) return true;
    const last = group.at(-1) as Step;
    // Login and permissions stay alone, so that they can be reviewed, repeated and restored alone.
    if (last.role === 'access' || next.role === 'access') return false;
    if (first(last.role) || first(next.role)) return first(last.role) && first(next.role);
    if (split === 'risk') return true;
    if (last.role !== next.role) return false;
    return (
      next.role === 'close' ||
      (last.agent === next.agent &&
        tokensOf([...group.flatMap((s) => s.components), ...next.components]) <= LIGHT_SOURCE_TOKENS)
    );
  };
  const groups: Step[][] = [];
  for (const step of list) {
    const group = groups.at(-1);
    if (group && together(group, step)) group.push(step);
    else groups.push([step]);
  }
  const place = new Map(
    groups.flatMap((g, n) => g.map((s) => [s.id, `M${String(n + 1).padStart(2, '0')}`] as [string, string])),
  );
  return groups.map((group) => {
    const id = place.get((group[0] as Step).id) as string;
    const roles = new Set(group.map((s) => s.role));
    const builder = group.find((s) => s.role === 'work') ?? group.find((s) => s.role === 'base') ?? (group[0] as Step);
    const checks = group.some(verifies);
    const title =
      group.length === 1
        ? (group[0] as Step).title
        : whole
          ? `Move the application to ${target} and prove it`
          : roles.has('record')
            ? `Record the original and create the ${target} base`
            : roles.has('work')
              ? checks
                ? 'Move the code and prove it'
                : `Move ${group.map((s) => s.title.replace(/^Move /, '')).join(', ')}`
              : 'Close: addresses, equivalence and hand-over';
    const unique = <T>(values: T[]) => [...new Set(values)];
    return {
      id,
      title: title.slice(0, 160),
      agent: roles.has('close') && !roles.has('work') ? 'foker-qa' : builder.agent,
      // One skill explains the work. Another one only where a mistake is expensive.
      skills: unique(
        group.length === 1
          ? (group[0] as Step).skills
          : ['technology-migration', ...group.flatMap((s) => s.skills.filter((k) => k === 'secure-coding'))],
      ),
      deps: unique(group.flatMap((s) => s.deps.map((d) => place.get(d) as string))).filter((d) => d !== id),
      components: group.flatMap((s) => s.components),
      acceptance: unique(group.flatMap((s) => s.acceptance)),
      ...(checks ? { verifies: true } : {}),
      ...(group.length > 1 ? { steps: group.map((s) => s.title) } : {}),
    };
  });
}

/** A proven route counts only when it covers everything that changes: jQuery to React says nothing of a new back end. */
function provenRoute(request: MigrationRequest, layers: readonly Layer[]): VerifiedRoute | undefined {
  const major = (version: string | null | undefined) => version?.split('.')[0];
  return VERIFIED_ROUTES.find(
    (r) =>
      layers.every((l) => (r.layers as readonly string[]).includes(l)) &&
      layers.some((l) => {
        const to = request.to[l];
        return to?.id === r.to && (!r.majors || major(to.version) === r.majors[1]);
      }) &&
      request.from.some((f) => f.id === r.from && (!r.majors || major(f.version) === r.majors[0])),
  );
}

/** Why the work is in one unit or in several, for whoever reads the plan later. */
function unitsReason(mode: ExecutionMode, increments: readonly Increment[]): string {
  const n = increments.length;
  if (n <= 1)
    return `one unit: ${mode === 'direct' ? 'it is small' : 'nothing in it needs a review or a restore of its own'}`;
  const why = {
    none: '',
    risk: 'data or access apart',
    size: 'by size, each with its commit',
    layer: 'one for each layer',
  };
  return `${n} units: ${why[EXECUTION_POLICY[mode].split]}`;
}

export function planMigration(
  request: MigrationRequest,
  profile: TechnologyProfile,
  inventory: Inventory,
  options: { mode?: RequestedMode /** Tokens of each source file. */; tokens?: ReadonlyMap<string, number> } = {},
): MigrationPlan {
  const layers = changedLayers(request, profile);
  const present = technologyIds(profile);
  const upgrade = layers.length > 0 && layers.every((l) => present.has(request.to[l]?.id ?? ''));
  const mapping = inventory.components.map((c) => mapComponent(c, request, layers, profile));
  const serverChanges = layers.includes('backend') || layers.includes('language');
  const verified = layers.length ? provenRoute(request, layers) : undefined;
  const kinds = new Map(inventory.components.map((c) => [c.id, c]));
  // A file may hold several components: it is read once.
  const tokensOf = (components: readonly string[]) =>
    [...new Set(components.flatMap((id) => kinds.get(id)?.sources.map((s) => s.replace(/:\d+$/, '')) ?? []))].reduce(
      (sum, file) => sum + (options.tokens?.get(file) ?? 0),
      0,
    );
  const changing = mapping.filter((r) => r.target !== 'unchanged' && kinds.get(r.component)?.kind !== 'assets');
  const kindsIn = (...wanted: Component['kind'][]) =>
    wanted.filter((k) => changing.some((r) => kinds.get(r.component)?.kind === k));
  const signals: WorkSignals = {
    source_tokens: options.tokens ? tokensOf(changing.map((r) => r.component)) : null,
    layers: layers.length,
    risk: [
      ...kindsIn('auth', 'payment', 'upload'),
      ...(layers.includes('database') && kindsIn('table').length ? ['data'] : []),
    ],
    uncertain: changing.filter((r) => r.strategy === 'human_decision').length,
  };
  const execution = { ...chooseMode(signals, options.mode ?? 'advanced'), signals };
  const increments = layers.length ? incrementsOf(mapping, inventory, layers, request, execution.mode, tokensOf) : [];
  return {
    execution: { ...execution, units: unitsReason(execution.mode, increments) },
    scope: upgrade ? 'upgrade' : serverChanges ? 'full' : 'partial',
    layers,
    verified_route: verified ? routeName(verified) : null,
    issues: issuesOf(request, profile, layers, inventory),
    mapping,
    increments,
  };
}
