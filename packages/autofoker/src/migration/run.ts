import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import {
  copyFile,
  type FileHandle,
  link,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  type ActionOrigin,
  atomicJson,
  compactMode,
  FokerError,
  gitDirtyFiles,
  gitIgnoredPaths,
  gitOptional,
  gitText,
  lastDelivery,
  loadConfig,
  personalLanguage,
  saveCompactMode,
  savePersonalLanguage,
  TaskStore,
  withLock,
} from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import type { RequestedMode } from '../execution-policy.js';
import { scanTree } from '../recognize.js';
import { readInside, StateStore } from '../store.js';
import { addTasks } from '../tasks.js';
import { technologyProfile } from '../technology/index.js';
import { isTemplate, templateProblem } from '../templates.js';
import { characterize } from './characterize.js';
import {
  type Bursts,
  type ConcurrencyResult,
  compareBursts,
  concurrencyOf,
  rememberRaces,
  sendBursts,
} from './concurrency.js';
import {
  type Baseline,
  compareWith,
  crashes,
  failureName,
  localBase,
  parseScenarios,
  recordBaseline,
  type ScenarioFile,
  type ScenarioResult,
  type Verdict,
} from './equivalence.js';
import { type Inventory, takeInventory } from './inventory.js';
import { type MigrationPlan, planMigration, STRATEGIES, type Strategy, verifies } from './plan.js';
import { type CheckpointInfo, listCheckpoints } from './recover.js';
import { type MigrationRequest, resolveRequest } from './request.js';
import { traceMigration, tracePath, traceTemplate } from './trace.js';

/**
 * A migration from the plan to the hand-over. The original project is read, never written, except for Foker's own
 * folders. The work happens in another folder, with its own ledger, so a rollback has nothing to undo in the original.
 */

export const MIGRATIONS = '.foker/autofoker/migrations';
/** Git would run the hooks of the project, which nobody has trusted for this. */
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
const DOCS = 'foker/migrations';
const MAX_FILES = 20_000;

export type Stage = 'planned' | 'starting' | 'started' | 'rolled_back';

export interface ComponentVerdict {
  component: string;
  verdict: Verdict;
  scenarios: string[];
}
export interface Verification {
  at: string;
  overall: Verdict;
  components: ComponentVerdict[];
  scenarios: ScenarioResult[];
  /** What a scenario says about each rule of the plan that some scenario names. The others are not tested. */
  rules?: { id: string; verdict: Verdict }[];
  ignored: ScenarioFile['ignore'];
  /** Several requests at once. Without one, versions before 0.1.6-beta.8 or a migration that they planned. */
  concurrency?: ConcurrencyResult;
  /** The files of the workspace when it was verified: a later change makes the result old. */
  workspace_hash: string;
}

export interface Migration {
  schema_version: 1;
  id: string;
  created_at: string;
  updated_at: string;
  stage: Stage;
  request: MigrationRequest;
  inventory: Inventory;
  plan: MigrationPlan;
  source: { root: string; commit: string | null; files: Record<string, string> };
  workspace: {
    path: string;
    kind: 'worktree' | 'copy';
    branch: string | null;
    /** Increment to backlog item. */
    items: Record<string, string>;
    /** Files of the original that were not copied because they can hold secrets. */
    not_copied: string[];
  } | null;
  baseline: { at: string; scenarios_hash: string } | null;
  verification: Verification | null;
  /** Planned by a version that asks for requests at once when the application writes. The older ones go on as they were. */
  asks_concurrency?: boolean;
}

const bad = (message: string) => new FokerError('FKR-INP-001', message);
const now = (clock?: () => number) => new Date((clock ?? Date.now)()).toISOString();
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const ID = /^MIG-\d{4}$/;
export const dirOf = (id: string) => `${MIGRATIONS}/${id}`;
export const scenariosPath = (id: string) => `${DOCS}/${id}/scenarios.yaml`;
export const planPath = (id: string) => `${DOCS}/${id}/PLAN.md`;

const own = (path: string) => /^(\.claude|\.codex|\.agents|\.opencode|foker)\//.test(path);

export async function hashTree(root: string): Promise<{ files: Record<string, string>; secrets: string[] }> {
  const scan = await scanTree(root);
  // In a worktree `.git` is a file that says where its history is: it belongs to Git and not to the project.
  const paths = scan.files.filter((f) => !own(f) && f !== '.git');
  if (paths.length > MAX_FILES || scan.truncated)
    throw bad(`El proyecto tiene más de ${MAX_FILES} archivos: migra una carpeta cada vez`);
  const files: Record<string, string> = {};
  for (const path of paths) files[path] = sha(await readFile(join(root, path)));
  return { files, secrets: scan.secrets };
}

export async function readJson<T>(root: string, path: string): Promise<T | undefined> {
  const text = await readInside(root, path, 64 * 1024 * 1024);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new FokerError('FKR-CFG-001', `${path}: JSON inválido`);
  }
}

export async function save(root: string, migration: Migration, clock?: () => number): Promise<void> {
  migration.updated_at = now(clock);
  await mkdir(join(root, dirOf(migration.id)), { recursive: true, mode: 0o700 });
  await atomicJson(join(root, dirOf(migration.id), 'state.json'), migration);
}

const locked = <T>(root: string, body: () => Promise<T>): Promise<T> =>
  mkdir(join(root, MIGRATIONS), { recursive: true, mode: 0o700 }).then(() =>
    withLock(join(root, MIGRATIONS, 'lock'), body),
  );

async function ids(root: string): Promise<string[]> {
  return (await readJson<string[]>(root, `${MIGRATIONS}/index.json`)) ?? [];
}

export interface Found {
  migration: Migration;
  /** Folder that holds the current state: the original until the work starts, then the workspace. */
  home: string;
  /** The workspace that the state names no longer exists. */
  lost: boolean;
}

/** A newer Foker may have written what this one would lose or misread: it stops before changing anything. */
function readable(m: Migration): void {
  if (m.schema_version !== 1 || !m.plan || !m.source)
    throw new FokerError(
      'FKR-CFG-001',
      `La migración usa el formato ${String(m.schema_version).slice(0, 20)} y esta versión de Foker lee el 1: actualiza Foker en las dos carpetas. No se ha cambiado nada`,
    );
}

/** Finds a migration from the original project or from its workspace. */
export async function findMigration(cwd: string, id?: string): Promise<Found> {
  const root = resolve(cwd);
  if (id !== undefined && !ID.test(id)) throw bad(`Identificador de migración no válido: ${id.slice(0, 40)}`);
  const list = await ids(root);
  const wanted = id ?? list.at(-1);
  const local = wanted ? await readJson<Migration>(root, `${dirOf(wanted)}/state.json`) : undefined;
  if (!wanted || !local) throw bad(id ? `No existe la migración ${id}` : 'No hay ninguna migración: usa --plan');
  readable(local);
  const place = local.workspace?.path;
  if (!place) return { migration: local, home: root, lost: false };
  if (resolve(place) === (await realpath(root))) {
    const origin = local.source.root;
    const original = existsSync(origin)
      ? await readJson<Migration>(origin, `${dirOf(wanted)}/state.json`).catch(() => undefined)
      : undefined;
    // The saved path, not the one that was typed: one folder has several names (a link, a short name in Windows).
    return { migration: closed(local, original), home: place, lost: false };
  }
  if (!existsSync(place)) return { migration: local, home: root, lost: true };
  const remote = await readJson<Migration>(place, `${dirOf(wanted)}/state.json`);
  if (remote) readable(remote);
  return remote
    ? { migration: closed(remote, local), home: place, lost: false }
    : { migration: local, home: root, lost: false };
}

/** A rollback closes both copies one after the other: one that says so is enough, also if it was cut in between. */
const closed = (current: Migration, other: Migration | undefined): Migration =>
  other?.stage === 'rolled_back' ? { ...current, stage: 'rolled_back' } : current;

/**
 * Runs `body` with the current copy, holding the lock of its folder. The copy moves to the workspace when the work
 * starts: a command that waited for that start looks again instead of writing the copy that is no longer current.
 */
export async function withCurrent<T>(
  cwd: string,
  id: string | undefined,
  body: (found: Found) => Promise<T>,
): Promise<T> {
  for (;;) {
    const before = await findMigration(cwd, id);
    const done = await locked(before.home, async () => {
      const found = await findMigration(cwd, before.migration.id);
      return found.home === before.home ? { value: await body(found) } : null;
    });
    if (done) return done.value;
  }
}

export interface PlanOptions {
  clock?: () => number;
  env?: NodeJS.ProcessEnv;
  /** Shows the plan without writing anything. */
  dryRun?: boolean;
  /** How much process to use; `auto` decides from the project. */
  mode?: RequestedMode;
}

/** Tokens of the files that hold a component, at four bytes each. An estimate that only sizes the work. */
async function sourceTokens(root: string, inventory: Inventory): Promise<Map<string, number>> {
  const files = new Set(inventory.components.flatMap((c) => c.sources.map((s) => s.replace(/:\d+$/, ''))));
  const sizes = new Map<string, number>();
  for (const file of files) {
    const info = await stat(join(root, file)).catch(() => null);
    if (info?.isFile()) sizes.set(file, Math.ceil(info.size / 4));
  }
  return sizes;
}

export async function createPlan(
  root: string,
  wanted: MigrationRequest,
  options: PlanOptions = {},
): Promise<Migration> {
  const { profile } = await technologyProfile(root, {
    save: !options.dryRun,
    ...(options.env ? { env: options.env } : {}),
  });
  const request = resolveRequest(wanted, profile);
  const inventory = await takeInventory(root, profile);
  const plan = planMigration(request, profile, inventory, {
    mode: options.mode ?? 'auto',
    tokens: await sourceTokens(root, inventory),
  });
  const { files } = await hashTree(root);
  const build = (id: string): Migration => ({
    schema_version: 1,
    id,
    created_at: now(options.clock),
    updated_at: now(options.clock),
    stage: 'planned',
    request,
    inventory,
    plan,
    source: { root: '', commit: null, files },
    workspace: null,
    baseline: null,
    verification: null,
    asks_concurrency: true,
  });
  const real = await realpath(root);
  const commit = await gitOptional(root, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => null);
  if (options.dryRun) return { ...build('MIG-0000'), source: { root: real, commit, files } };
  return locked(root, async () => {
    const list = await ids(root);
    const id = `MIG-${String(Number(list.at(-1)?.slice(4) ?? 0) + 1).padStart(4, '0')}`;
    const migration = { ...build(id), source: { root: real, commit, files } };
    await mkdir(join(root, DOCS, id), { recursive: true });
    await writeFile(join(root, scenariosPath(id)), scenarioTemplate(migration), { flag: 'wx' });
    await writeFile(join(root, planPath(id)), renderPlanDocument(migration), { flag: 'wx' });
    await writeFile(join(root, tracePath(id)), traceTemplate(id, migration.inventory.components), { flag: 'wx' });
    await save(root, migration, options.clock);
    await atomicJson(join(root, MIGRATIONS, 'index.json'), [...list, id]);
    return migration;
  });
}

const yamlText = (value: string) => JSON.stringify(value);

/** One scenario for each address that can be visited without data; the rest is listed for the agent to write. */
export function scenarioTemplate(m: Migration): string {
  const pages = m.inventory.components.filter((c) => c.kind === 'page');
  const endpoints = m.inventory.components.filter(
    (c) => c.kind === 'endpoint' && /^(GET|ANY) \/[^{:<*]*$/.test(c.name),
  );
  const visits = [
    ...pages.map((c) => [c, c.name] as const),
    ...endpoints.map((c) => [c, c.name.replace(/^\w+ /, '')] as const),
  ];
  const changes = (id: string) => m.plan.mapping.find((r) => r.component === id)?.target !== 'unchanged';
  const generated = characterize(m.inventory, changes);
  const visited = new Set([...visits.map(([c]) => c.id), ...generated.flatMap((s) => s.covers)]);
  const rest = m.inventory.components.filter((c) => !visited.has(c.id) && changes(c.id) && c.kind !== 'assets');
  return [
    `# Requests sent to the original and to the migrated application (${m.id}). Both run on this computer with synthetic`,
    '# data: never put real people, credentials or keys here. Steps of one scenario share the cookies, as one visitor.',
    '# Step: path, target_path, method, form, json, headers, redirects: true, compare: [status, location, type, title,',
    '# text, json, seo, forms]. A known difference needs `differences: [{step, field, reason}]` and a person accepts it.',
    'schema_version: 1',
    `migration: ${m.id}`,
    'paths: []   # - { from: "/product.php?id={id}", to: "/products/{id}" }',
    'ignore: []  # - { pattern: "\\\\d{2}:\\\\d{2}:\\\\d{2}", reason: "clock" }',
    visits.length || generated.length ? 'scenarios:' : 'scenarios: []',
    ...visits.flatMap(([c, path]) => [
      `  - id: visit-${c.id.toLowerCase()}`,
      `    title: ${yamlText(`Visit ${path}`)}`,
      `    covers: [${c.id}]`,
      `    steps: [{ path: ${yamlText(path)}, compare: [status, location, type, title, text, json, seo] }]`,
    ]),
    ...(generated.length
      ? [
          '  # Made from the forms and the queries of the code. The accepted values are guesses: check them, add the',
          '  # cases that only a person knows (a right password, a product that exists) and write in `covers` the rules (R01).',
        ]
      : []),
    ...generated.flatMap((s) => [
      `  - id: ${s.id}`,
      `    title: ${yamlText(s.title)}`,
      `    covers: [${s.covers.join(', ')}]`,
      '    steps:',
      ...s.steps.map(
        (step) => `      - { path: ${yamlText(step.path)}${step.form ? `, form: ${JSON.stringify(step.form)}` : ''} }`,
      ),
    ]),
    ...(m.inventory.components.some((c) => c.kind === 'endpoint' && /^(POST|PUT|PATCH|DELETE|ANY) /.test(c.name)) ||
    (m.inventory.forms ?? []).some((f) => f.method !== 'GET')
      ? [
          '# It may write data: send several requests at once in one scenario, or say why not in `no_concurrency: "…"`.',
          '#   - id: at-once',
          '#     covers: [C01]',
          '#     concurrent: { times: 10, send: { path: /orders, form: { name: "Ana {id}" } }, read: { path: /orders }, each: "Ana {id}" }',
          '#   `{id}` is different in each request. Limited stock: `statuses: { 201: 1, 409: 9 }`, `rounds: 1`, `shows: [text]`.',
          '#   Its `steps` go first for each visitor: a login, or the page of a form with a CSRF token.',
          '#   Start both with several workers (PHP: PHP_CLI_SERVER_WORKERS=8), or nothing happens at once.',
        ]
      : []),
    ...(rest.length ? ['# Still without a scenario:'] : []),
    ...rest.map((c) => `#   ${c.id} ${c.kind}: ${c.name.replace(/[\r\n]/g, ' ')}`),
    '',
  ].join('\n');
}

const cell = (text: string) => text.replace(/[\\|]/g, '\\$&').replace(/[\r\n]+/g, ' ');

export function renderPlanDocument(m: Migration): string {
  const names = new Map(m.inventory.components.map((c) => [c.id, c]));
  const list = (items: string[]) => (items.length ? items : ['- None']);
  return [
    `# ${m.id} · Migration plan`,
    '',
    'Generated by `foker migrate --plan`. The original project is not modified.',
    '',
    `- From: ${m.request.from.map((f) => `${f.name}${f.version ? ` ${f.version}` : ''}`).join(', ') || 'not determined'}`,
    `- Changes: ${m.plan.layers.map((l) => `${l}: ${m.request.to[l]?.name}${m.request.to[l]?.version ? ` ${m.request.to[l]?.version}` : ''}`).join('; ') || 'nothing'}`,
    `- Stays: ${
      Object.entries(m.request.to)
        .filter(([, c]) => c.source === 'kept')
        .map(([l, c]) => `${l}: ${c.name}`)
        .join('; ') || 'nothing detected'
    }`,
    `- Scope: ${m.plan.scope}`,
    ...(m.plan.execution ? [`- Execution: ${m.plan.execution.mode} (${m.plan.execution.reasons.join('; ')})`] : []),
    `- Route proven by a test of Foker: ${m.plan.verified_route ?? 'no. The result depends on the verification of this project'}`,
    '',
    '## Issues',
    '',
    ...list(
      m.plan.issues.map(
        (i) =>
          `- **${i.severity}** ${i.message}${i.alternatives.length ? ` Options: ${i.alternatives.join('; ')}.` : ''}`,
      ),
    ),
    '',
    '## Where it starts',
    '',
    ...list(
      (m.inventory.entries ?? []).map((e) => {
        const held = m.inventory.components.filter((c) => c.sources.some((s) => s.replace(/:\d+$/, '') === e.file));
        return `- \`${cell(e.file).replace(/`/g, "'")}\` (${e.kind}; ${e.evidence.map(cell).join(', ')}): ${held.map((c) => c.id).join(', ') || 'no component'}`;
      }),
    ),
    '',
    '## Mapping',
    '',
    '| Component | Target | Strategy | Risk | Validation |',
    '|---|---|---|---|---|',
    ...m.plan.mapping.map((r) => {
      const c = names.get(r.component);
      const why = r.decided ? ` Decided: ${r.decided.reason}` : r.note ? ` ${r.note}` : '';
      return `| ${r.component} ${c?.kind}: \`${cell(c?.name ?? '').replace(/`/g, "'")}\` | ${cell(r.target)} | ${r.strategy} | ${r.risk} | ${cell(r.validation)}.${cell(why)} |`;
    }),
    '',
    '## Rules found in the code',
    '',
    'Each one has to be true in the new application too. Name the scenario that proves it in its `covers`.',
    '',
    ...list(
      (m.inventory.rules ?? []).map(
        (r) => `- **${r.id}** ${r.component} ${r.kind} \`${cell(r.text).replace(/`/g, "'")}\` (${r.source})`,
      ),
    ),
    '',
    '## Needed from outside',
    '',
    ...list(
      (m.inventory.needs ?? []).map(
        (n) =>
          `- ${n.kind} \`${cell(n.name)}\` (${n.source})${n.present === false ? ': the project does not have it' : ''}`,
      ),
    ),
    '',
    '## Increments',
    '',
    ...list(
      m.plan.increments.map(
        (i) =>
          `- **${i.id}** ${i.title} (${i.agent}${i.deps.length ? `, after ${i.deps.join(', ')}` : ''})${i.components.length ? `: ${i.components.join(', ')}` : ''}${i.steps ? `. Holds: ${i.steps.join('; ')}` : ''}`,
      ),
    ),
    '',
    '## Limits of the reading',
    '',
    ...list(
      [...m.inventory.limits, ...m.inventory.unassigned.map((f) => `Not assigned to a component: ${f}`)].map(
        (l) => `- ${l}`,
      ),
    ),
    '',
  ].join('\n');
}

export async function decide(
  cwd: string,
  id: string | undefined,
  component: string,
  strategy: string,
  reason: string,
  origin: ActionOrigin,
  clock?: () => number,
): Promise<Migration> {
  if (!STRATEGIES.includes(strategy as Strategy) || strategy === 'human_decision')
    throw bad(
      `Estrategia no válida: ${strategy.slice(0, 40)} (${STRATEGIES.filter((s) => s !== 'human_decision').join(', ')})`,
    );
  if (!reason.trim()) throw bad('--decide necesita --reason');
  return withCurrent(cwd, id, async ({ migration, home }) => {
    const row = migration.plan.mapping.find((r) => r.component === component);
    if (!row) throw bad(`${migration.id} no tiene el componente ${component.slice(0, 20)}`);
    // What needs a person, and what is dropped, is never settled by an agent.
    if (
      (row.strategy === 'human_decision' || strategy === 'obsolete' || strategy === 'no_equivalent') &&
      origin.kind !== 'terminal'
    )
      throw new FokerError(
        'FKR-POL-010',
        `${component} necesita la decisión de una persona: ejecuta esta orden en tu terminal y confírmala`,
      );
    row.strategy = strategy as Strategy;
    if (origin.kind === 'terminal') row.decided = { by: 'user', reason: reason.trim().slice(0, 500), at: now(clock) };
    else row.note = reason.trim().slice(0, 500);
    migration.verification = null;
    await save(home, migration, clock);
    return migration;
  });
}

export interface StartOptions {
  targetDir?: string;
  clock?: () => number;
}
export interface StartResult {
  migration: Migration;
  uncommitted: string[];
  resumed: boolean;
  /** Where the half-made folder of an interrupted start was moved. */
  set_aside: string | null;
}

const inside = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && path.split(sep)[0] !== '..');
};

/** Creates the isolated workspace. Repeating it after an interruption finishes what is missing. */
export async function startMigration(
  cwd: string,
  id: string | undefined,
  options: StartOptions = {},
): Promise<StartResult> {
  const root = await realpath(resolve(cwd));
  const first = await findMigration(root, id);
  if (first.migration.source.root !== root) throw bad('Inicia la migración desde el proyecto original');
  return locked(root, async () => {
    const { migration, home, lost } = await findMigration(root, first.migration.id);
    if (migration.stage === 'rolled_back') throw bad(`${migration.id} se revirtió: crea otro plan`);
    const blockers = migration.plan.issues.filter((i) => i.severity === 'blocker');
    if (blockers.length) throw bad(`${migration.id} tiene bloqueos: ${blockers.map((b) => b.message).join(' ')}`);
    const linked = Object.keys(migration.workspace?.items ?? {}).length > 0;
    if (migration.stage === 'started' && linked && !lost)
      return { migration, uncommitted: [], resumed: true, set_aside: null };
    const drift = await sourceDrift(migration);
    if (drift.length)
      throw bad(`El proyecto cambió desde el plan (${drift.slice(0, 5).join(', ')}): crea otro plan con --plan`);
    const parent = dirname(root);
    const chosen =
      migration.workspace?.path ??
      resolve(cwd, options.targetDir ?? join(parent, `${basename(root)}-${migration.id.toLowerCase()}`));
    const target = existsSync(dirname(chosen)) ? join(await realpath(dirname(chosen)), basename(chosen)) : chosen;
    if (inside(root, target) || inside(target, root))
      throw bad('La carpeta de trabajo debe estar fuera del proyecto original (--target-dir)');
    const resumed = migration.stage !== 'planned';
    const cut = migration.stage === 'starting';
    if (!resumed && !lost && existsSync(target)) throw bad(`${target} ya existe: elige otra carpeta con --target-dir`);
    const versioned = await worktreeFits(migration);
    const branch = versioned ? `foker/${migration.id.toLowerCase()}` : null;
    const { secrets } = await scanTree(root);
    migration.workspace = {
      path: target,
      kind: versioned ? 'worktree' : 'copy',
      branch,
      // The tasks of a folder that is gone went with it: a new one gets its own.
      items: lost ? {} : (migration.workspace?.items ?? {}),
      not_copied: secrets,
    };
    migration.stage = 'starting';
    await save(root, migration, options.clock);

    let uncommitted: string[] = [];
    let setAside: string | null = null;
    if (versioned) {
      // A start that was cut can leave a folder with a `.git` and only some files. No task exists in it yet; it is
      // moved, never deleted, because Foker cannot know who wrote what is there.
      if (cut && existsSync(target) && !(await checkedOut(target))) {
        for (let n = 1; !setAside; n++)
          if (!existsSync(`${target}.interrupted-${n}`)) setAside = `${target}.interrupted-${n}`;
        await rename(target, setAside);
      }
      uncommitted = (await gitDirtyFiles(root)).filter((p) => !own(p) && !p.startsWith('.foker'));
      if (!existsSync(join(target, '.git'))) {
        const exists = await gitOptional(root, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]);
        const from = exists
          ? [target, branch as string]
          : ['-b', branch as string, target, migration.source.commit as string];
        // `--force` replaces the record of the folder that is gone; pruning would also drop other worktrees. Twice for
        // a start that was cut: git keeps the record locked while it creates the folder.
        const force = cut ? ['--force', '--force'] : lost ? ['--force'] : [];
        await gitText(root, [...NO_HOOKS, 'worktree', 'add', '--quiet', ...force, ...from]);
      }
      const left = await leaveOutSecrets(target);
      // A template without values is in the workspace, so it is not said to be missing.
      const { policy } = await loadConfig(target);
      const kept = (p: string) =>
        !left.includes(p) && isTemplate(p, policy.secret_globs) && existsSync(join(target, p));
      migration.workspace.not_copied = [...new Set([...secrets.filter((p) => !kept(p)), ...left])].sort();
      await save(root, migration, options.clock);
    } else {
      for (const path of Object.keys(migration.source.files)) await copyMissing(root, target, path);
    }
    for (const path of (await scanTree(root)).files)
      if (path === 'foker.config.yaml' || path.startsWith('foker/')) await copyMissing(root, target, path);
    await mkdir(join(target, '.foker'), { recursive: true, mode: 0o700 });
    // Foker's state never becomes part of the migrated project, whatever its .gitignore says.
    await writeFile(join(target, '.foker', '.gitignore'), '*\n');
    // The same person goes on there: their language is not asked again.
    const language = await personalLanguage(root);
    if (language) await savePersonalLanguage(target, language);
    const compact = await compactMode(root);
    if (compact !== 'off') await saveCompactMode(target, compact);
    if (!versioned && !(await hasOwnHistory(target))) await firstCommit(target);

    // From the backlog of the workspace and not from the record: an interruption may leave the tasks without their
    // links, and a folder that was lost comes back without its tasks.
    const link = async () => {
      const items = (await new StateStore(target).load().catch(() => undefined))?.items ?? [];
      return Object.fromEntries(
        migration.plan.increments.flatMap((increment) => {
          const item = items.find((x) => x.title.startsWith(`${migration.id} ${increment.id}: `));
          return item ? [[increment.id, item.id]] : [];
        }),
      );
    };
    migration.workspace.items = await link();
    if (Object.keys(migration.workspace.items).length < migration.plan.increments.length) {
      await addTasks(
        target,
        migration.plan.increments.map((i) => ({
          title: `${migration.id} ${i.id}: ${i.title}`,
          description: `Plan: ${planPath(migration.id)}. Components: ${i.components.join(', ') || 'all'}.${i.steps ? ` Holds: ${i.steps.join('; ')}.` : ''}`,
          agent: i.agent,
          skills: i.skills,
          acceptance: i.acceptance,
          ...(migration.plan.execution ? { execution: migration.plan.execution.mode } : {}),
          files: [
            ...new Set(
              i.components.flatMap(
                (c) =>
                  migration.inventory.components
                    .find((x) => x.id === c)
                    ?.sources.map((s) => s.replace(/:\d+$/, ''))
                    .filter((s) => migration.source.files[s] !== undefined) ?? [],
              ),
            ),
          ].slice(0, 50),
          deps: i.deps.map((dep) => {
            const other = migration.plan.increments.find((x) => x.id === dep);
            return `${migration.id} ${dep}: ${other?.title ?? ''}`;
          }),
        })),
        {
          defaultScope: ['**'],
          objective: `Migration ${migration.id}`,
          ...(options.clock ? { clock: options.clock } : {}),
        },
      );
      migration.workspace.items = await link();
    }
    migration.stage = 'started';
    const baseline = await readJson<Baseline>(home, `${dirOf(migration.id)}/baseline.json`);
    // The state goes last: with it the workspace holds the current copy, and everything it needs is there.
    await mkdir(join(target, dirOf(migration.id)), { recursive: true, mode: 0o700 });
    if (baseline) await atomicJson(join(target, dirOf(migration.id), 'baseline.json'), baseline);
    const bursts = await readJson<Bursts>(home, `${dirOf(migration.id)}/concurrency.json`);
    if (bursts) await atomicJson(join(target, dirOf(migration.id), 'concurrency.json'), bursts);
    await atomicJson(join(target, MIGRATIONS, 'index.json'), [migration.id]);
    await save(target, migration, options.clock);
    await save(root, migration, options.clock);
    return { migration, uncommitted, resumed, set_aside: setAside };
  });
}

/** True when a worktree has every file of its commit, or when Foker already created tasks in it (that comes later). */
async function checkedOut(target: string): Promise<boolean> {
  if (!existsSync(join(target, '.git'))) return false;
  if (await new StateStore(target).exists()) return true;
  const changed = await gitOptional(target, ['diff', '--name-only', 'HEAD']).catch(() => null);
  return changed !== null && changed.trim() === '';
}

/**
 * Git checks out a sensitive file that somebody committed. It leaves the workspace, and the mark of Git keeps that from
 * looking like a deletion, so no commit of the migration removes it. A file that differs from the commit is somebody's.
 * A template of environment variables that holds no value stays: there is nothing in it to protect.
 */
async function leaveOutSecrets(target: string): Promise<string[]> {
  const { secrets } = await scanTree(target);
  const { policy } = await loadConfig(target);
  const removed: string[] = [];
  for (const secret of secrets) {
    const listed = await gitText(target, ['--literal-pathspecs', 'ls-files', '-z', '--', secret]);
    for (const path of listed.split('\0').filter(Boolean)) {
      if ((await gitOptional(target, ['--literal-pathspecs', 'diff', '--quiet', 'HEAD', '--', path])) === null)
        continue;
      if (isTemplate(path, policy.secret_globs) && !(await templateProblem(target, path))) continue;
      await gitText(target, ['update-index', '--skip-worktree', '--', path]);
      await rm(join(target, path), { force: true });
      removed.push(path);
    }
  }
  return removed;
}

// `foker init` adds its lines to .gitignore and its configuration: that is not a change of the project.
const UNWATCHED = /^(\.gitignore|foker\.config\.yaml|AGENTS\.md|CLAUDE\.md|opencode\.json|\.mcp\.json)$/;

// Windows has neither flag. A link is not followed, and a pipe does not block.
const PLAIN = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

interface Plain {
  file: FileHandle;
  size: number;
  mode: number;
}

/** Works with one handle of a regular file, or with nothing when it is not there or is something else. */
async function withPlain<T>(path: string, work: (plain: Plain | undefined) => Promise<T>): Promise<T> {
  const file = await open(path, PLAIN).catch((error: NodeJS.ErrnoException) => {
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR'].includes(error.code ?? '')) return undefined;
    throw error; // Foker cannot tell what is there, so it does not go on.
  });
  try {
    const info = await file?.stat();
    return await work(file && info?.isFile() ? { file, size: info.size, mode: info.mode } : undefined);
  } finally {
    await file?.close();
  }
}

/** True when `half` is shorter than `whole` and equal to its start. In blocks: the files may be large. */
async function isStartOf(half: Plain, whole: Plain): Promise<boolean> {
  if (half.size >= whole.size) return false;
  const [a, b] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
  for (let at = 0; at < half.size; ) {
    const length = Math.min(a.length, half.size - at);
    const [x, y] = [await half.file.read(a, 0, length, at), await whole.file.read(b, 0, length, at)];
    const read = Math.min(x.bytesRead, y.bytesRead);
    if (read === 0 || !a.subarray(0, read).equals(b.subarray(0, read))) return false;
    at += read;
  }
  return true;
}

/** Copies a file that is not there yet. It never writes in a file that exists: one that was cut is reported. */
async function copyMissing(from: string, to: string, path: string): Promise<void> {
  const target = join(to, path);
  // Written aside first, in Foker's ignored folder: an interrupted copy never looks finished, and no name of the
  // project is used. The name is always the same for a path, so that a repeated start finds what a cut one left.
  const part = join(to, '.foker', `part-${sha(path)}`);
  // This saves work and space for what is there already; the copy below never replaces a file anyway.
  // Only a copy without links can be cut in its place. A person may have emptied the file too, so a person decides. It
  // is compared with the part, because the original may have changed since then.
  const state = await withPlain(target, async (there) => {
    if (!there) return 'missing';
    return (await withPlain(part, async (left) => left !== undefined && (await isStartOf(there, left))))
      ? 'cut'
      : 'there';
  });
  if (state === 'cut') {
    throw bad(
      `${target} parece a medio copiar: solo tiene el comienzo del original. Bórralo para copiarlo de nuevo o, si lo quieres así, borra ${part}. Después repite --start`,
    );
  }
  if (state === 'there') return await rm(part, { force: true });
  await mkdir(dirname(target), { recursive: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST' && error.code !== 'ENOTDIR') throw error;
    throw bad(`Hay un archivo donde va la carpeta ${dirname(target)}: muévelo y repite --start`);
  });
  await mkdir(dirname(part), { recursive: true, mode: 0o700 });
  // An old part is removed, never written again: it may be read-only, or a link to another file.
  await rm(part, { force: true });
  const failed = (code: string) => (error: NodeJS.ErrnoException) => {
    if (error.code !== code) throw error;
    return undefined;
  };
  // Only a file whose changes are not watched may be gone. Any other one stops the start.
  await copyFile(join(from, path), part, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE).catch(
    failed(UNWATCHED.test(path) ? 'ENOENT' : ''),
  );
  // Neither way replaces a file that is there, whatever was seen before.
  try {
    await link(part, target);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // Without links the file is written in its place. The part stays until the end, and tells that it was cut.
    if (code !== 'EEXIST' && code !== 'ENOENT') {
      await withPlain(part, async (whole) => {
        if (!whole) throw error;
        const file = await open(target, 'wx', whole.mode).catch(failed('EEXIST'));
        try {
          await file?.chmod(whole.mode);
          await file?.writeFile(whole.file.createReadStream({ autoClose: false }));
        } finally {
          await file?.close();
        }
      });
    }
  }
  await rm(part, { force: true });
}

/** Git answers from a parent folder too, so the repository must be the one of this folder. */
async function hasOwnHistory(target: string): Promise<boolean> {
  const top = await gitOptional(target, ['rev-parse', '--show-toplevel']).catch(() => null);
  if (top === null || (await realpath(top.trim())) !== (await realpath(target))) return false;
  return Boolean(await gitOptional(target, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => null));
}

/** The ledger compares each task with a commit, so a copy without history gets one. The original gets none. */
async function firstCommit(target: string): Promise<void> {
  const git = (...args: string[]) => gitText(target, [...NO_HOOKS, ...args]);
  // Left by a start that was killed, or held by a Git command that runs now: Foker cannot tell, so a person decides.
  const lock = join(target, '.git', 'index.lock');
  if (existsSync(lock)) throw bad(`${lock} existe: si ningún comando de Git está en marcha, bórralo y repite --start`);
  try {
    await git('init', '--quiet');
    await git('add', '--all');
    await git(
      '-c',
      'user.name=Foker',
      '-c',
      'user.email=foker@localhost',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '--no-verify',
      '-m',
      'Copy of the original project',
    );
  } catch {
    // Without Git the work goes on; the ledger will say what it needs.
  }
}

/** The project is a whole repository with commits. A folder inside another repository is copied. */
async function worktreeFits(m: Migration): Promise<boolean> {
  const { root, commit } = m.source;
  if (commit === null) return false;
  const top = await gitOptional(root, ['rev-parse', '--show-toplevel']).catch(() => null);
  return top !== null && (await realpath(top)) === (await realpath(root));
}

/** Tells whether Git ignores a file of a folder. Without Git nothing is ignored. */
export async function ignoredBy(root: string): Promise<(path: string) => boolean> {
  const ignored = await gitIgnoredPaths(root).catch(() => null);
  if (!ignored) return () => false;
  return (path) =>
    ignored.files.has(path) ||
    path.split('/').some((_, n, parts) => n > 0 && ignored.directories.has(parts.slice(0, n).join('/')));
}

/** Files of the original that are not as they were when the plan was made. */
export async function sourceDrift(m: Migration): Promise<string[]> {
  if (!existsSync(m.source.root)) return ['(the original folder is not there)'];
  const { files } = await hashTree(m.source.root);
  const paths = new Set([...Object.keys(files), ...Object.keys(m.source.files)]);
  // A worktree never gets what Git ignores, and caches and logs change on their own. A copy does get it.
  const skipped = (await worktreeFits(m)) ? await ignoredBy(m.source.root) : () => false;
  return [...paths].filter((p) => files[p] !== m.source.files[p] && !UNWATCHED.test(p) && !skipped(p)).sort();
}

const scenariosHash = (file: ScenarioFile) =>
  sha(
    JSON.stringify([
      file.paths,
      file.ignore,
      file.scenarios.map((s) => [
        s.id,
        s.steps.map(({ target_path: _t, compare: _c, redirects: _r, without_form: _w, ...step }) => step),
        // Another burst needs another one of the original. The address in the new application does not.
        ...(s.concurrent ? [JSON.stringify(s.concurrent, (k, v) => (k === 'target_path' ? undefined : v))] : []),
      ]),
    ]),
  );

async function loadScenarios(home: string, id: string): Promise<ScenarioFile> {
  const text = await readInside(home, scenariosPath(id), 4 * 1024 * 1024);
  if (text === undefined) throw bad(`Falta ${scenariosPath(id)}`);
  return parseScenarios(text);
}

export async function baselineMigration(cwd: string, id: string | undefined, sourceUrl: string, clock?: () => number) {
  const found = await findMigration(cwd, id);
  const url = localBase(sourceUrl, 'source-url');
  const file = await loadScenarios(found.home, found.migration.id);
  if (!file.scenarios.length) throw bad(`Escribe al menos un escenario en ${scenariosPath(found.migration.id)}`);
  const baseline = await recordBaseline(file, url).catch((error: unknown) => {
    if (error instanceof FokerError) throw error;
    throw bad(`La aplicación original no responde en ${url.origin} (${failureName(error)})`);
  });
  const sent = await sendBursts(file, url, 'original');
  const same = found.migration.baseline?.scenarios_hash === scenariosHash(file);
  const known = same ? await readJson<Bursts>(found.home, `${dirOf(found.migration.id)}/concurrency.json`) : undefined;
  const bursts = known ? rememberRaces(sent, known) : sent;
  const { failed, total } = crashes(baseline);
  if (total && failed.length === total)
    throw bad(
      `La aplicación original falla en todos los pasos (error del servidor): revisa su base de datos y sus extensiones antes de registrar nada`,
    );
  return withCurrent(cwd, found.migration.id, async ({ migration, home }) => {
    await atomicJson(join(home, dirOf(migration.id), 'baseline.json'), baseline);
    await atomicJson(join(home, dirOf(migration.id), 'concurrency.json'), bursts);
    migration.baseline = { at: now(clock), scenarios_hash: scenariosHash(file) };
    await save(home, migration, clock);
    return { migration, baseline, failed };
  });
}

/** How many files have each content. */
const copies = (hashes: Iterable<string>): Map<string, number> => {
  const count = new Map<string, number>();
  for (const hash of hashes) count.set(hash, (count.get(hash) ?? 0) + 1);
  return count;
};

const VOLATILE_FOLDER =
  /(^|\/)(\.(npm|yarn|pnpm-store|venv|foker)|\.[^/]*cache[^/]*|__pycache__|te?mp|logs?|coverage)\//i;
/**
 * Files that a tool writes for itself: logs, local databases, and the caches that test runners, linters and compilers
 * leave next to the code (`.phpunit.result.cache`, `.eslintcache`, `tsconfig.tsbuildinfo`, `.coverage`).
 */
const VOLATILE_FILE =
  /\.(log|pid|tmp|sqlite3?|db)(-(wal|shm|journal))?$|(^|\/)\.[^/]*cache$|\.(tsbuildinfo|py[co])$|(^|\/)(\.coverage|\.DS_Store)$/i;
const volatile = (path: string) => VOLATILE_FOLDER.test(path) || VOLATILE_FILE.test(path);

export async function workspaceHash(path: string): Promise<{ hash: string; files: Record<string, string> }> {
  const { files } = await hashTree(path);
  // Logs, caches and local databases change on their own: they do not make a result old. Any other ignored file does,
  // because it can change what the application does (settings, uploaded files), and so does a cache that Git keeps.
  // Sensitive files (`.env`, keys) are never opened, so a change in one of them is not seen either.
  // Folders that a build writes (`dist`, `build`, `target`) are never read, so a change there is not seen.
  const ignored = await ignoredBy(path);
  const kept = Object.entries(files).filter(([p]) => !(volatile(p) && ignored(p)));
  return { hash: sha(JSON.stringify(kept.sort())), files };
}

export function componentVerdicts(
  m: Migration,
  results: readonly ScenarioResult[],
  /** Path and hash of each file of the workspace. */
  place: Readonly<Record<string, string>>,
): ComponentVerdict[] {
  const rows = m.plan.mapping.filter((r) => r.strategy !== 'obsolete' && r.strategy !== 'no_equivalent');
  /** Files of a component that had to stay as they were, or nothing when it had to change. */
  const kept = (row: (typeof rows)[number]): [string, string][] => {
    const c = m.inventory.components.find((x) => x.id === row.component);
    if (!c || (row.target !== 'unchanged' && c.kind !== 'assets')) return [];
    const paths = c.sources.map((s) => s.replace(/:\d+$/, ''));
    return Object.entries(m.source.files).filter(([p]) =>
      paths.some((s) => s === '.' || p === s || p.startsWith(`${s}/`)),
    );
  };
  // The same bytes in the same place are the proof. A file may also move: then its content is in a place where the
  // original did not have it, and each of those places proves one file.
  const covered = new Set(results.flatMap((s) => s.covers));
  const lost = new Map(rows.filter((row) => !covered.has(row.component)).flatMap(kept));
  for (const [path, hash] of lost) if (place[path] === hash) lost.delete(path);
  const wanted = copies(lost.values());
  const moved = copies(Object.entries(place).flatMap(([path, hash]) => (m.source.files[path] === hash ? [] : [hash])));
  const proven = ([path, hash]: [string, string]) =>
    !lost.has(path) || (moved.get(hash) ?? 0) >= (wanted.get(hash) ?? 0);
  return rows.map((row) => {
    const covering = results.filter((s) => s.covers.includes(row.component));
    let verdict: Verdict = 'NOT_TESTED';
    if (row.strategy === 'human_decision') verdict = 'REQUIRES_HUMAN_REVIEW';
    else if (covering.some((s) => s.verdict === 'FAILED')) verdict = 'FAILED';
    else if (covering.some((s) => s.verdict === 'NOT_TESTED')) verdict = 'NOT_TESTED';
    else if (covering.some((s) => s.verdict === 'REQUIRES_HUMAN_REVIEW')) verdict = 'REQUIRES_HUMAN_REVIEW';
    else if (covering.length) verdict = 'VERIFIED';
    else {
      const files = kept(row);
      if (files.length && files.every(proven)) verdict = 'VERIFIED';
    }
    return { component: row.component, verdict, scenarios: covering.map((s) => s.id) };
  });
}

export function ruleVerdicts(m: Migration, results: readonly ScenarioResult[]): { id: string; verdict: Verdict }[] {
  return (m.inventory.rules ?? []).map(({ id }) => {
    const covering = results.filter((s) => s.covers.includes(id)).map((s) => s.verdict);
    const verdict: Verdict = !covering.length
      ? 'NOT_TESTED'
      : ((['FAILED', 'NOT_TESTED', 'REQUIRES_HUMAN_REVIEW'] as const).find((v) => covering.includes(v)) ?? 'VERIFIED');
    return { id, verdict };
  });
}

export function overallVerdict(components: readonly ComponentVerdict[], scenarios: readonly ScenarioResult[]): Verdict {
  const has = (v: Verdict) => components.some((c) => c.verdict === v);
  if (has('FAILED') || scenarios.some((s) => s.verdict === 'FAILED')) return 'FAILED';
  if (!components.length || !has('VERIFIED'))
    return has('REQUIRES_HUMAN_REVIEW') ? 'REQUIRES_HUMAN_REVIEW' : 'NOT_TESTED';
  if (has('NOT_TESTED') || scenarios.some((s) => s.verdict === 'NOT_TESTED')) return 'PARTIALLY_VERIFIED';
  return has('REQUIRES_HUMAN_REVIEW') || scenarios.some((s) => s.verdict === 'REQUIRES_HUMAN_REVIEW')
    ? 'REQUIRES_HUMAN_REVIEW'
    : 'VERIFIED';
}

export async function verifyMigration(
  cwd: string,
  id: string | undefined,
  options: {
    targetUrl: string;
    sourceUrl?: string;
    clock?: () => number;
    /** Compares and tells, and keeps nothing: neither the result nor anything that follows from it. */
    rehearsal?: boolean;
  },
): Promise<Migration> {
  const target = localBase(options.targetUrl, 'target-url');
  if (options.rehearsal && options.sourceUrl) throw bad('--rehearsal no guarda nada: registra antes el original');
  let found = await findMigration(cwd, id);
  const place = found.migration.workspace;
  if (!place || found.lost || found.migration.stage !== 'started')
    throw bad('La migración no se ha iniciado: usa --start');
  if (options.sourceUrl) {
    if (localBase(options.sourceUrl, 'source-url').origin === target.origin)
      throw bad('El original y la migración no pueden ser la misma dirección');
    await baselineMigration(found.home, found.migration.id, options.sourceUrl, options.clock);
    found = await findMigration(found.home, found.migration.id);
  }
  const file = await loadScenarios(found.home, found.migration.id);
  const baseline = await readJson<Baseline>(found.home, `${dirOf(found.migration.id)}/baseline.json`);
  if (!baseline || !found.migration.baseline)
    throw bad('Falta la línea base del original: usa --baseline --source-url');
  if (found.migration.baseline.scenarios_hash !== scenariosHash(file))
    throw bad('Los escenarios cambiaron desde la línea base: repite --baseline --source-url');
  const known = new Set(
    [...found.migration.inventory.components, ...(found.migration.inventory.rules ?? [])].map((c) => c.id),
  );
  const wrong = file.scenarios.flatMap((s) => s.covers).filter((c) => !known.has(c));
  if (wrong.length) throw bad(`Componentes desconocidos en covers: ${[...new Set(wrong)].slice(0, 5).join(', ')}`);
  const single = await compareWith(file, baseline, target, (path) => readInside(found.home, path, 16 * 1024 * 1024));
  const before = (await readJson<Bursts>(found.home, `${dirOf(found.migration.id)}/concurrency.json`)) ?? {};
  const after = await sendBursts(file, target, 'migrated');
  const scenarios = [...single, ...compareBursts(file, before, after)];
  const concurrency = concurrencyOf(file, baseline, before, after);
  const { hash, files } = await workspaceHash(place.path);
  const judge = (migration: Migration): Verification => {
    const components = componentVerdicts(migration, scenarios, files);
    const overall = overallVerdict(components, scenarios);
    // Behaviour that nobody looked at is not proven.
    const unseen = migration.asks_concurrency && concurrency.classification === 'INCONCLUSIVE';
    return {
      at: now(options.clock),
      overall: unseen && overall === 'VERIFIED' ? 'PARTIALLY_VERIFIED' : overall,
      components,
      scenarios,
      rules: ruleVerdicts(migration, scenarios),
      ignored: file.ignore,
      concurrency,
      workspace_hash: hash,
    };
  };
  if (options.rehearsal) return { ...found.migration, verification: judge(found.migration) };
  return withCurrent(cwd, found.migration.id, async ({ migration, home }) => {
    migration.verification = judge(migration);
    await save(home, migration, options.clock);
    return migration;
  });
}

/** Titles of the tasks that correct what a verification found or that a restore took away. */
const REPAIR = /^MIG-\d{4} (?:fix|redo) /;

/**
 * A task for each component that failed after its unit was closed, so that a regression is work for an agent and not a line in a report. The
 * number of the attempt is part of the title: a second failure of the same component is another task.
 */
export async function repairTasks(m: Migration): Promise<string[]> {
  const v = m.verification;
  const place = m.workspace?.path;
  if (!v || !place) return [];
  const items = (await new StateStore(place).load()).items;
  const corrects = new Map<string, string>();
  const inputs = v.components
    .filter((c) => c.verdict === 'FAILED')
    .flatMap((c) => {
      const name = m.inventory.components.find((x) => x.id === c.component)?.name ?? '';
      const before = items.filter((i) => i.title.startsWith(`${m.id} fix ${c.component} `));
      if (before.some((i) => !['done', 'cancelled'].includes(i.status))) return [];
      // While its unit is open, making it work is that unit: a second task would be the same work twice.
      const unit = m.plan.increments.find((i) => i.components.includes(c.component));
      const holder = items.find((i) => unit && i.title.startsWith(`${m.id} ${unit.id}: `));
      if (holder && !['done', 'cancelled'].includes(holder.status)) return [];
      const differences = v.scenarios
        .filter((s) => s.covers.includes(c.component))
        .flatMap((s) =>
          s.differences.filter((d) => !d.accepted).map((d) => `${s.id} #${d.step} ${d.request} ${d.field}`),
        );
      const title = `${m.id} fix ${c.component} (${before.length + 1}): ${name}`;
      if (holder) corrects.set(title, holder.id);
      return [
        {
          title,
          description: `Differences with the original: ${[...new Set(differences)].slice(0, 10).join('; ')}. Correct the new code, not the scenario.`,
          agent: unit?.agent ?? 'foker-backend',
          skills: ['technology-migration'],
          acceptance: [
            `${c.component} is not FAILED in \`foker migrate --verify\``,
            'No component that passed fails now',
          ],
        },
      ];
    })
    .slice(0, 50);
  if (!inputs.length) return [];
  return (await addTasks(place, inputs, { defaultScope: ['**'], corrects })).added.map((t) => t.id);
}

/**
 * Closes the corrections that nobody started and that the last verification no longer asks for: their component is
 * proven, so they are not work. One that an agent holds is left alone; its own submission closes it.
 */
export async function settleRepairs(m: Migration, clock?: () => number): Promise<string[]> {
  const place = m.workspace?.path;
  if (!place || !m.verification) return [];
  const proven = new Set(m.verification.components.filter((c) => c.verdict === 'VERIFIED').map((c) => c.component));
  const settles = (i: AutofokerItem) => {
    const component = i.title.startsWith(`${m.id} fix `) ? i.title.split(' ')[2] : undefined;
    return component !== undefined && proven.has(component) && i.status === 'pending' && !i.task_id;
  };
  const store = new StateStore(place, clock);
  if (!(await store.load()).items.some(settles)) return [];
  return store.update(async (state) => {
    const settled = state.items.filter(settles);
    for (const item of settled) {
      item.status = 'cancelled';
      item.stop = { cause: 'interrupted', actor: 'foker', action: 'cancel', at: store.now() };
      await store.event('item.cancelled', { id: item.id, reason: 'verified', verified_at: m.verification?.at });
    }
    return settled.map((i) => i.id);
  });
}

/**
 * What is done and what is not, told apart: code that exists, behaviour that was proven, tasks that were closed and
 * decisions that a person owes. `complete` needs all of them, so none can pass for another.
 */
export interface Completion {
  complete: boolean;
  /** Units whose code exists, of all the units. */
  implemented: string;
  equivalence: Verdict | 'STALE' | 'NOT_RUN';
  tasks_closed: string;
  /** Of the last commit, when somebody installed and started it. */
  delivery?: 'VERIFIED' | 'FAILED';
  open: string[];
  blocked: string[];
  needs_person: string[];
}

export function completionOf(s: Omit<MigrationStatus, 'completion'>): Completion {
  const of = (...states: MigrationState[]) => s.increments.filter((i) => states.includes(i.state));
  const total = s.increments.length;
  const v = s.migration.verification;
  const blocked = of('blocked');
  const stopped = s.pending.flatMap((p) => (p.stopped && p.item ? [p.item] : []));
  const person = [
    ...s.decisions_needed,
    ...blocked.filter((i) => i.evidence.task_state === 'AWAITING_APPROVAL').map((i) => i.item ?? i.id),
  ];
  return {
    complete: s.state === 'finished' && !s.pending.length && !s.decisions_needed.length,
    implemented: `${of('implemented', 'verified', 'finished').length}/${total}`,
    equivalence: !v ? 'NOT_RUN' : s.verification_stale ? 'STALE' : v.overall,
    tasks_closed: `${s.increments.filter((i) => i.status === 'done').length}/${total}`,
    open: [...new Set(s.pending.map((p) => p.item ?? p.increment))],
    blocked: [...blocked.map((i) => i.item ?? i.id), ...stopped],
    needs_person: [...new Set([...person, ...stopped])],
  };
}

/**
 * `implemented`: its new files are there. `verified`: the current code gave the answers of the original.
 * `finished`: its task is also closed in the ledger. One never stands for another.
 */
export type MigrationState =
  | 'planned'
  | 'in_progress'
  | 'implemented'
  | 'verified'
  | 'blocked'
  | 'finished'
  | 'cancelled';

export interface IncrementStatus {
  id: string;
  title: string;
  item: string | null;
  /** The item of the backlog, as the ledger left it. */
  status: string;
  state: MigrationState;
  evidence: {
    task: string | null;
    /** State of the task in its ledger, or null when it cannot be read. */
    task_state: string | null;
    /** What the last verification says of its components, only while it belongs to the current files. */
    verdicts: Record<string, Verdict>;
    verified_at: string | null;
    /** Components whose new files are in the workspace. */
    implemented: string[];
  };
}

export interface MigrationStatus {
  migration: Migration;
  home: string;
  workspace_missing: boolean;
  source_changed: string[];
  /** Where the whole migration is. It is worked out from the records every time and stored nowhere else. */
  state: MigrationState;
  increments: IncrementStatus[];
  /** What is left before the migration is finished, each with the way on. */
  pending: { increment: string; item: string | null; reason: string; next: string | null; stopped?: boolean }[];
  /** The result belongs to other files than those in the workspace now. */
  verification_stale: boolean;
  decisions_needed: string[];
  completion: Completion;
  checkpoints: CheckpointInfo[];
  /** Which of the four works comes now, and the public agent that does it. */
  phase: 'plan' | 'execute' | 'verify' | 'recover' | 'closed';
  agent: string;
  /** Rules of the original that no scenario names. */
  rules_untested: number;
  next:
    | 'solve_blockers'
    | 'start'
    | 'restart'
    | 'restore'
    | 'baseline'
    | 'develop'
    | 'repair'
    | 'verify'
    | 'review'
    | 'none';
}

const PHASE: Record<MigrationStatus['next'], [MigrationStatus['phase'], string]> = {
  solve_blockers: ['plan', 'foker-architect'],
  start: ['plan', 'foker-architect'],
  restart: ['recover', 'foker-orchestrator'],
  restore: ['recover', 'foker-orchestrator'],
  baseline: ['verify', 'foker-qa'],
  develop: ['execute', 'foker-backend'],
  repair: ['execute', 'foker-backend'],
  verify: ['verify', 'foker-qa'],
  review: ['verify', 'foker-architect'],
  none: ['closed', 'foker-orchestrator'],
};

const PASSED: ReadonlySet<Verdict> = new Set<Verdict>(['VERIFIED']);

/** The state of each increment, from the ledger, the trace and the last verification. It writes nothing. */
async function incrementStates(
  m: Migration,
  items: readonly AutofokerItem[],
  active: boolean,
  stale: boolean,
): Promise<{ increments: IncrementStatus[]; pending: MigrationStatus['pending'] }> {
  const place = m.workspace;
  const tasks = place && active ? new TaskStore(place.path) : undefined;
  const v = stale ? null : m.verification;
  const verdicts = new Map(v?.components.map((c) => [c.component, c.verdict]));
  const trace = active ? await traceMigration(place?.path ?? '', m.id).catch(() => undefined) : undefined;
  const moved = new Set(trace?.rows.filter((r) => r.state === 'done').map((r) => r.component));
  const settled = new Set(
    trace?.rows.filter((r) => /^(done|unchanged|dropped)$/.test(r.state)).map((r) => r.component),
  );
  const dropped = new Set(
    m.plan.mapping.filter((r) => /^(obsolete|no_equivalent)$/.test(r.strategy)).map((r) => r.component),
  );
  const pending: MigrationStatus['pending'] = [];
  const increments: IncrementStatus[] = [];
  for (const i of m.plan.increments) {
    // A start that was cut may not have written the link; the title says the same.
    const item =
      items.find((x) => x.id === place?.items[i.id]) ?? items.find((x) => x.title.startsWith(`${m.id} ${i.id}: `));
    const task = item?.task_id ? await tasks?.get(item.task_id).catch(() => undefined) : undefined;
    const own = Object.fromEntries(
      i.components.flatMap((c) => (verdicts.has(c) ? [[c, verdicts.get(c) as Verdict]] : [])),
    );
    const values = Object.values(own);
    const compares = verifies(i);
    // A unit that only compares; one that also moves components answers for both.
    const checks = compares && !i.components.length;
    // Nobody verifies what the plan leaves out.
    const needed = i.components.filter((c) => !dropped.has(c));
    const proven = checks
      ? v !== null && PASSED.has(v.overall)
      : needed.length > 0 &&
        needed.every((c) => PASSED.has(own[c] as Verdict)) &&
        (!compares || (v !== null && PASSED.has(v.overall)));
    const implemented = i.components.filter((c) => moved.has(c));
    const status = item?.status ?? 'pending';
    const review = needed.find((c) => own[c] === 'REQUIRES_HUMAN_REVIEW');
    const person = items.find((x) => x.split_from === item?.id && !['done', 'cancelled'].includes(x.status));
    const closed = status === 'done';
    const complete = needed.length > 0 && needed.every((c) => settled.has(c)) && (implemented.length > 0 || closed);
    const waits = task && ['AWAITING_APPROVAL', 'BLOCKED'].includes(task.state);
    const state: MigrationState =
      closed && !person && (proven || (!checks && !needed.length))
        ? 'finished'
        : status === 'cancelled'
          ? 'cancelled'
          : status === 'blocked' || waits || (closed && person)
            ? 'blocked'
            : proven
              ? 'verified'
              : complete
                ? 'implemented'
                : status === 'claimed' || closed || implemented.length
                  ? 'in_progress'
                  : 'planned';
    increments.push({
      id: i.id,
      title: i.title,
      item: item?.id ?? place?.items[i.id] ?? null,
      status,
      state,
      evidence: {
        task: item?.task_id ?? null,
        task_state: task?.state ?? null,
        verdicts: own,
        verified_at: proven || values.length ? (v?.at ?? null) : null,
        implemented,
      },
    });
    if (state === 'finished') continue;
    pending.push({
      increment: i.id,
      item: item?.id ?? null,
      reason:
        state === 'cancelled'
          ? proven || implemented.length
            ? 'its task was cancelled and the work is still there'
            : 'its task was cancelled'
          : waits
            ? `its task is ${task.state}`
            : closed && person
              ? (person.blocked_reason ?? 'a person has a step to do')
              : closed
                ? review
                  ? `a person has to review ${review}`
                  : `its task is closed and the last verification ${v ? 'does not prove it' : m.verification ? 'belongs to other files' : 'is missing'}`
                : (item?.blocked_reason ?? (state === 'verified' ? 'its task is not closed' : `it is ${state}`)),
      next:
        !item || !active
          ? null
          : waits
            ? `foker task status ${task.task_id}`
            : closed
              ? (person?.next_action ??
                (review ? `foker migrate --decide ${review}=STRATEGY --reason "…"` : null) ??
                'foker migrate --verify --target-url http://127.0.0.1:PORT')
              : (item.next_action ?? (status === 'pending' ? `foker autofoker claim ${item.id}` : null)),
    });
  }
  return { increments, pending };
}

/** One state for the whole migration. What was proven stays visible when tasks are open, blocked or cancelled. */
function overallState(m: Migration, increments: readonly IncrementStatus[], stale: boolean): MigrationState {
  if (m.stage === 'rolled_back') return 'cancelled';
  if (m.stage !== 'started') return 'planned';
  const every = (...states: MigrationState[]) =>
    increments.length > 0 && increments.every((i) => states.includes(i.state));
  const proven = Boolean(m.verification && !stale && PASSED.has(m.verification.overall));
  if (proven) return every('finished') ? 'finished' : 'verified';
  if (every('cancelled')) return 'cancelled';
  if (increments.some((i) => i.state === 'blocked')) return 'blocked';
  const work = increments.filter((i) => Object.keys(i.evidence.verdicts).length || i.evidence.implemented.length);
  const components = m.plan.increments.filter((i) => i.components.length).map((i) => i.id);
  if (
    components.length &&
    components.every((id) =>
      increments.some((i) => i.id === id && ['implemented', 'verified', 'finished'].includes(i.state)),
    )
  )
    return 'implemented';
  return work.length || increments.some((i) => i.state !== 'planned') ? 'in_progress' : 'planned';
}

export async function migrationStatus(cwd: string, id?: string): Promise<MigrationStatus> {
  const { migration, home, lost } = await findMigration(cwd, id);
  const place = migration.workspace;
  const active = Boolean(place && !lost && migration.stage === 'started');
  const state = place && active ? await new StateStore(place.path).load().catch(() => undefined) : undefined;
  const v = migration.verification;
  const stale = Boolean(v && place && active && (await workspaceHash(place.path)).hash !== v.workspace_hash);
  const { increments, pending: open } = await incrementStates(migration, state?.items ?? [], active, stale);
  // The first unit that only compares: what comes before it is the development. Without one, everything is.
  const verifyStep = migration.plan.increments.find((i) => verifies(i) && !i.components.length)?.id;
  const developed = increments
    .filter((i) => !verifyStep || i.id < verifyStep)
    .every((i) => ['done', 'cancelled'].includes(i.status));
  const { list: checkpoints, pending } = active
    ? await listCheckpoints(home, migration.id)
    : { list: [], pending: null };
  const repairs = state?.items.filter((i) => REPAIR.test(i.title) && !['done', 'cancelled'].includes(i.status)) ?? [];
  const next: MigrationStatus['next'] =
    migration.stage === 'rolled_back'
      ? 'none'
      : migration.plan.issues.some((i) => i.severity === 'blocker')
        ? 'solve_blockers'
        : lost || migration.stage === 'starting'
          ? 'restart'
          : migration.stage === 'planned'
            ? 'start'
            : pending
              ? 'restore'
              : repairs.length
                ? 'repair'
                : !migration.baseline
                  ? 'baseline'
                  : v && !stale && v.overall !== 'FAILED'
                    ? 'review'
                    : developed || (v && v.overall !== 'FAILED')
                      ? 'verify'
                      : 'develop';
  const tested = new Set(v?.rules?.filter((r) => r.verdict !== 'NOT_TESTED').map((r) => r.id));
  const [phase, usual] = PHASE[next];
  // A correction is work too: with one open, the migration is not finished, whatever its units say.
  const left = [
    ...open,
    ...repairs.map((i) => ({
      increment: 'fix',
      item: i.id,
      reason: i.blocked_reason ?? `a correction is ${i.status}`,
      next: i.next_action ?? (i.status === 'pending' ? `foker autofoker claim ${i.id}` : null),
      // Its agent cannot go on: a gate or a person decides first.
      ...(['blocked', 'failed', 'paused'].includes(i.status) ? { stopped: true } : {}),
    })),
  ];
  const overall = overallState(migration, increments, stale);
  // The agent of the work that is ready, when the backlog names one.
  const working =
    next === 'repair'
      ? repairs[0]?.agent
      : next === 'develop'
        ? migration.plan.increments.find(
            (i) => !['done', 'cancelled'].includes(increments.find((x) => x.id === i.id)?.status ?? 'pending'),
          )?.agent
        : undefined;
  const status = {
    migration,
    home,
    checkpoints,
    phase,
    agent: working ?? usual,
    rules_untested: (migration.inventory.rules ?? []).filter((r) => !tested.has(r.id)).length,
    workspace_missing: lost,
    state: overall === 'finished' && repairs.length ? ('verified' as const) : overall,
    pending: left,
    source_changed: await sourceDrift(migration),
    increments,
    verification_stale: stale,
    decisions_needed: migration.plan.mapping.filter((r) => r.strategy === 'human_decision').map((r) => r.component),
    next,
  };
  const completion = completionOf(status);
  // Only a commit that was tried and does not start: one that nobody tried is said by `finish`, and is not a failure.
  const delivery = await lastDelivery(home);
  return {
    ...status,
    completion:
      delivery && delivery.state !== 'NOT_RUN'
        ? { ...completion, complete: completion.complete && delivery.state === 'VERIFIED', delivery: delivery.state }
        : completion,
  };
}

export interface RollbackResult {
  migration: Migration;
  /** Files of the original that are not as they were. Foker did not write them and does not overwrite them. */
  source_changed: string[];
  /** The workspace is left where it is: removing it is a decision of the person. */
  kept: string | null;
  remove_with: string[];
  already: boolean;
}

/** Closes the migration. The original was never written, so there is nothing to restore in it; the work is kept. */
export async function rollbackMigration(cwd: string, id?: string, clock?: () => number): Promise<RollbackResult> {
  const before = await findMigration(cwd, id);
  const origin = before.migration.source.root;
  const file = `${dirOf(before.migration.id)}/state.json`;
  // Each copy is read again under its own lock, so what another command just saved in it is kept. The original goes
  // first: it survives if the workspace is deleted. Repeating a rollback that was cut closes the copy that was left.
  let already = true;
  const close = (place: string) =>
    locked(place, async () => {
      const copy = await readJson<Migration>(place, file);
      if (copy?.stage === 'rolled_back') return;
      already = false;
      await save(place, { ...(copy ?? before.migration), stage: 'rolled_back' }, clock);
    });
  if (existsSync(origin)) await close(origin);
  // A start holds the lock of the original: only after it is known whether there is a workspace.
  const { home } = await findMigration(cwd, before.migration.id);
  if (home !== origin) await close(home);
  const { migration, lost } = await findMigration(cwd, before.migration.id);
  const place = migration.workspace;
  const kept = place && !lost && existsSync(place.path) ? place.path : null;
  return {
    migration,
    source_changed: await sourceDrift(migration),
    kept,
    remove_with:
      !kept || !place
        ? []
        : place.kind === 'worktree'
          ? [`git worktree remove --force ${JSON.stringify(kept)}`, `git branch -D ${place.branch}`]
          : [`rm -r ${JSON.stringify(kept)}`],
    already,
  };
}
