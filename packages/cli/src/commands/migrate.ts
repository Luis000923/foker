import {
  addTasks,
  adviseMain,
  baselineMigration,
  buildRequest,
  type Completion,
  checkpointVerification,
  createCheckpoint,
  createPlan,
  decide,
  EXECUTION_MODES,
  type ExecutionMode,
  findMigration,
  isRequestedMode,
  type LegacyBrief,
  legacyBrief,
  loadModels,
  type Migration,
  type MigrationStatus,
  migrationReadiness,
  migrationStatus,
  planPath,
  REQUEST_FLAGS,
  type Readiness,
  repairTasks,
  restoreCheckpoint,
  rollbackMigration,
  StateStore,
  scenariosPath,
  settleRepairs,
  startMigration,
  type Trace,
  traceMigration,
  tracePath,
  type Verdict,
  verifyMigration,
} from '@foker/autofoker';
import { FokerError } from '@foker/core';
import { textFor } from '@foker/integrations';
import { type Command, type Context, flag, type Message, type Result } from '../types.js';
import { decisionOrigin } from './decision-origin.js';
import { toConfirm } from './to-confirm.js';
import { applyUiLanguage } from './ui-language.js';
import { burstChecks, concurrencyLine, everyDifference, summarizeFailures } from './verify-summary.js';

type Lang = 'es' | 'en';
// biome-ignore lint/suspicious/noControlCharactersInRegex: names come from the project; control characters are removed.
const clean = (value: string): string => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');

const NEXT: Record<Lang, Record<MigrationStatus['next'], string>> = {
  es: {
    solve_blockers: 'resuelve los bloqueos y crea otro plan',
    start: 'foker migrate --start',
    restart: 'foker migrate --start (termina de crear la carpeta de trabajo)',
    restore: 'repite foker migrate --restore con el mismo punto: la restauración se interrumpió',
    repair: 'foker autofoker next, dentro de la carpeta de trabajo: hay correcciones pendientes',
    baseline: 'escribe los escenarios y ejecuta foker migrate --baseline --source-url http://127.0.0.1:<puerto>',
    develop: 'foker autofoker next, dentro de la carpeta de trabajo',
    verify: 'foker migrate --verify --target-url http://127.0.0.1:<puerto>',
    review: 'una persona revisa las diferencias y decide la entrega',
    none: 'nada: la migración se revirtió',
  },
  en: {
    solve_blockers: 'solve the blockers and create another plan',
    start: 'foker migrate --start',
    restart: 'foker migrate --start (finishes the workspace)',
    restore: 'repeat foker migrate --restore with the same checkpoint: the restore was interrupted',
    repair: 'foker autofoker next, inside the workspace: there are corrections to make',
    baseline: 'write the scenarios and run foker migrate --baseline --source-url http://127.0.0.1:<port>',
    develop: 'foker autofoker next, inside the workspace',
    verify: 'foker migrate --verify --target-url http://127.0.0.1:<port>',
    review: 'a person reviews the differences and decides the hand-over',
    none: 'nothing: the migration was rolled back',
  },
};
const VERDICT: Record<Lang, Record<Verdict, string>> = {
  es: {
    VERIFIED: 'verificado',
    PARTIALLY_VERIFIED: 'verificado en parte',
    FAILED: 'falla',
    NOT_TESTED: 'sin probar',
    REQUIRES_HUMAN_REVIEW: 'necesita a una persona',
  },
  en: {
    VERIFIED: 'verified',
    PARTIALLY_VERIFIED: 'partially verified',
    FAILED: 'fails',
    NOT_TESTED: 'not tested',
    REQUIRES_HUMAN_REVIEW: 'needs a person',
  },
};

const PHASE: Record<Lang, Record<MigrationStatus['phase'], string>> = {
  es: { plan: 'planificar', execute: 'ejecutar', verify: 'verificar', recover: 'recuperar', closed: 'cerrada' },
  en: { plan: 'plan', execute: 'execute', verify: 'verify', recover: 'recover', closed: 'closed' },
};

const changes = (m: Migration) =>
  m.plan.layers
    .map((l) => `${l}: ${m.request.to[l]?.name ?? ''}${m.request.to[l]?.version ? ` ${m.request.to[l]?.version}` : ''}`)
    .join(', ') || '—';
const count = <T extends string>(values: T[]) =>
  [...new Set(values)].map((v) => `${values.filter((x) => x === v).length} ${v}`).join(', ') || '—';

function renderPlan(m: Migration, es: boolean, dry: boolean): string {
  const from = m.request.from.map((f) => `${f.name}${f.version ? ` ${f.version}` : ''}`).join(', ') || '—';
  const lines = [
    `${dry ? (es ? 'Plan (sin guardar)' : 'Plan (not saved)') : m.id}: ${from} → ${changes(m)} · ${m.plan.scope}`,
    es
      ? `Ruta comprobada por una prueba de Foker: ${m.plan.verified_route ?? 'no; depende de la verificación de este proyecto'}`
      : `Route proven by a test of Foker: ${m.plan.verified_route ?? 'no; it depends on the verification of this project'}`,
    `${es ? 'Componentes' : 'Components'}: ${m.inventory.components.length} (${count(m.plan.mapping.map((r) => r.strategy))})`,
    `${es ? 'Incrementos' : 'Increments'}: ${m.plan.increments.length}`,
    ...(m.plan.execution
      ? [`${es ? 'Ejecución' : 'Execution'}: ${m.plan.execution.mode} (${m.plan.execution.reasons.join('; ')})`]
      : []),
    `${es ? 'Reglas encontradas en el código' : 'Rules found in the code'}: ${m.inventory.rules?.length ?? 0}`,
  ];
  for (const i of m.plan.issues)
    lines.push(
      `${i.severity === 'blocker' ? '✗' : '!'} ${i.message}${i.alternatives.length ? ` (${i.alternatives.join(' / ')})` : ''}`,
    );
  if (!dry)
    lines.push(
      `${es ? 'Plan' : 'Plan'}: ${planPath(m.id)}`,
      `${es ? 'Escenarios' : 'Scenarios'}: ${scenariosPath(m.id)}`,
      `${es ? 'Siguiente' : 'Next'}: ${m.plan.issues.some((i) => i.severity === 'blocker') ? NEXT[es ? 'es' : 'en'].solve_blockers : 'foker migrate --start'}`,
    );
  return `${lines.map(clean).join('\n')}\n`;
}

/** What a person does once, before an agent starts, so that its tasks can close. */
function renderReadiness(r: Readiness | null, es: boolean): string[] {
  if (!r || r.ready) return [];
  return [
    `! ${es ? 'Antes de empezar, una persona hace esto en la carpeta de trabajo' : 'Before the work, a person does this in the workspace'}:`,
    ...(r.install
      ? [
          `  ${r.install}   # ${es ? 'sin esto, Foker y sus controles no arrancan en esa carpeta' : 'without it, Foker and its checks do not start in that folder'}`,
        ]
      : []),
    ...r.absent.map(
      (c) =>
        `  ${c.check}: ${c.state}. ${es ? 'Decláralo en validation.checks, o acepta otro en validation.alternatives; si no, cada tarea esperará tu revisión' : 'Declare it in validation.checks, or accept another one in validation.alternatives; otherwise each task waits for your review'}`,
    ),
    ...(r.proposal
      ? r.proposal
          .trimEnd()
          .split('\n')
          .map((l) => `    ${l}`)
      : []),
    ...(r.uncommitted.length
      ? [
          `  git add ${r.uncommitted
            .slice(0, 10)
            .map((p) => JSON.stringify(p))
            .join(' ')} && git commit -m "Foker configuration"`,
        ]
      : []),
    ...(r.trust ? [`  ${r.trust}`] : []),
  ];
}

const STATE: Record<Lang, Record<MigrationStatus['state'], string>> = {
  es: {
    planned: 'planificada',
    in_progress: 'en curso',
    implemented: 'implementada',
    verified: 'verificada',
    blocked: 'bloqueada',
    finished: 'finalizada',
    cancelled: 'cancelada',
  },
  en: {
    planned: 'planned',
    in_progress: 'in progress',
    implemented: 'implemented',
    verified: 'verified',
    blocked: 'blocked',
    finished: 'finished',
    cancelled: 'cancelled',
  },
};

/** The next command. The answer of a claim holds the procedure, or names the skill: said here, nobody looks for it in the skill first. */
function nextStep(s: MigrationStatus, cwd: string, lang: Lang): string {
  const unit = ['baseline', 'develop'].includes(s.next)
    ? s.increments.find((i) => i.item && i.status === 'pending')?.item
    : undefined;
  if (!unit) return NEXT[lang][s.next];
  const command = textFor(cwd, `\`npx foker autofoker claim ${unit} --compact\``);
  return lang === 'es'
    ? `${command} en la carpeta de trabajo; su respuesta trae el procedimiento o dice qué skill leer: no abras antes la skill`
    : `${command} in the workspace; its answer holds the procedure or names the skill to read: do not open the skill before`;
}

function renderStatus(s: MigrationStatus, lang: Lang, next: string): string {
  const es = lang === 'es';
  const m = s.migration;
  const lines = [
    `${m.id} · ${STATE[lang][s.state]} · ${changes(m)}`,
    ...(m.workspace
      ? [
          `${es ? 'Carpeta de trabajo' : 'Workspace'}: ${m.workspace.path}${s.workspace_missing ? (es ? ' (NO EXISTE)' : ' (MISSING)') : ''}`,
        ]
      : []),
    ...s.increments.map(
      (i) =>
        `  ${i.id} ${STATE[lang][i.state].padEnd(12)} ${i.title}${i.item ? ` (${i.item}: ${i.evidence.task_state ?? i.status})` : ''}`,
    ),
  ];
  if (s.source_changed.length)
    lines.push(
      `! ${es ? 'El original cambió desde el plan' : 'The original changed since the plan'}: ${s.source_changed.slice(0, 5).join(', ')}`,
    );
  if (s.decisions_needed.length)
    lines.push(
      `! ${es ? 'Decide una persona' : 'A person decides'}: ${s.decisions_needed.join(', ')} (foker migrate --decide C00=adaptable --reason "…")`,
    );
  if (m.verification)
    lines.push(
      `${es ? 'Equivalencia' : 'Equivalence'}: ${m.verification.overall} (${VERDICT[lang][m.verification.overall]})${s.verification_stale ? (es ? '; el código cambió después' : '; the code changed later') : ''}`,
    );
  if (s.rules_untested && m.stage === 'started')
    lines.push(
      `! ${es ? 'Reglas del original sin ningún escenario que las nombre' : 'Rules of the original that no scenario names'}: ${s.rules_untested}/${m.inventory.rules?.length ?? 0}`,
    );
  if (m.stage === 'started' && s.pending.length) {
    lines.push(`${es ? 'Falta para finalizar' : 'Left before it is finished'}: ${s.pending.length}`);
    for (const p of s.pending.slice(0, 5)) lines.push(`  ${p.increment} ${p.reason}${p.next ? `: ${p.next}` : ''}`);
  }
  const broken = s.checkpoints.filter((c) => c.problem);
  const last = s.checkpoints.filter((c) => !c.problem).at(-1);
  if (last)
    lines.push(
      `${es ? 'Último punto recuperable' : 'Last recoverable state'}: ${last.id} ${last.label} (${s.checkpoints.length - broken.length})`,
    );
  for (const c of broken) lines.push(`! ${c.id}: ${c.problem}`);
  lines.push(`${es ? 'Fase' : 'Phase'}: ${PHASE[lang][s.phase]} · ${es ? 'agente' : 'agent'} ${s.agent}`);
  lines.push(`${es ? 'Siguiente' : 'Next'}: ${next}`);
  return `${lines.map(clean).join('\n')}\n`;
}

function renderVerification(m: Migration, lang: Lang): string {
  const v = m.verification;
  if (!v) return '';
  const names = new Map(m.inventory.components.map((c) => [c.id, c.name]));
  const lines = [`${m.id}: ${v.overall} (${VERDICT[lang][v.overall]})`];
  for (const c of v.components) lines.push(`  ${c.verdict.padEnd(21)} ${c.component} ${names.get(c.component) ?? ''}`);
  const differences = v.scenarios.flatMap((s) =>
    s.differences.map(
      (d) =>
        `  ✗ ${s.id} #${d.step} ${d.request} · ${d.field}: «${d.original}» → «${d.migrated}»${d.accepted ? ` · ${d.accepted}` : ''}`,
    ),
  );
  // One fault repeats itself in every step that passes through it.
  lines.push(...differences.slice(0, 20));
  if (differences.length > 20)
    lines.push(`  … +${differences.length - 20}: ${lang === 'es' ? 'todas con' : 'all of them with'} --json`);
  const untested = v.rules?.filter((r) => r.verdict === 'NOT_TESTED').length ?? 0;
  if (untested)
    lines.push(
      `  ! ${lang === 'es' ? `${untested} de ${v.rules?.length} reglas del código sin escenario: foker migrate --trace` : `${untested} of ${v.rules?.length} rules of the code without a scenario: foker migrate --trace`}`,
    );
  if (v.concurrency) {
    const { classification, integrity, scenarios, reason } = v.concurrency;
    lines.push(
      `  ${lang === 'es' ? 'Peticiones simultáneas' : 'Requests at once'}: ${classification}${reason ? ` (${reason})` : ''}`,
    );
    for (const s of scenarios) lines.push(`    ${s.id} ${s.classification}: «${s.original}» → «${s.migrated}»`);
    if (integrity.migrated === 'VIOLATED')
      lines.push(
        `  ! ${lang === 'es' ? 'Los datos quedan mal con peticiones simultáneas' : 'Requests at once leave wrong data'}${integrity.original === 'VIOLATED' ? (lang === 'es' ? ', como en el original' : ', as in the original') : ''}`,
      );
  }
  for (const i of v.ignored) lines.push(`  ~ ${i.pattern}: ${i.reason}`);
  return `${lines.map(clean).join('\n')}\n`;
}

function renderTrace(t: Trace, es: boolean): string {
  const words: Record<Trace['rows'][number]['state'], string> = es
    ? {
        done: 'con destino',
        unchanged: 'sin cambios',
        dropped: 'descartado',
        no_target: 'SIN DESTINO',
        target_missing: 'FALTA EL DESTINO',
      }
    : {
        done: 'has a target',
        unchanged: 'unchanged',
        dropped: 'dropped',
        no_target: 'NO TARGET',
        target_missing: 'TARGET MISSING',
      };
  const untested = t.rules.filter((r) => !r.scenarios.length);
  const lines = [
    `${t.id}: ${t.complete ? (es ? 'trazabilidad completa' : 'complete trace') : es ? 'trazabilidad incompleta' : 'incomplete trace'}`,
    ...t.rows.map(
      (r) =>
        `  ${r.component} ${r.kind} ${r.name} → ${r.target.join(', ') || '—'} · ${words[r.state]} · ${r.verdict}${r.missing.length ? ` · ${es ? 'no existe' : 'missing'}: ${r.missing.join(', ')}` : ''}`,
    ),
    ...(t.unclaimed.length
      ? [
          `! ${es ? 'Archivos nuevos que ningún componente reclama' : 'New files that no component claims'} (${t.unclaimed.length}): ${t.unclaimed.slice(0, 10).join(', ')}`,
        ]
      : []),
    ...(t.unassigned.length
      ? [
          `! ${es ? 'Archivos del original sin componente' : 'Files of the original without a component'}: ${t.unassigned.slice(0, 10).join(', ')}`,
        ]
      : []),
    ...(untested.length
      ? [
          `! ${es ? 'Reglas sin escenario' : 'Rules without a scenario'} (${untested.length}/${t.rules.length}):`,
          ...untested.slice(0, 12).map((r) => `    ${r.id} ${r.source} ${r.text.slice(0, 110)}`),
        ]
      : []),
    ...(t.complete ? [] : [`${es ? 'Completa' : 'Complete'}: ${tracePath(t.id)}`]),
  ];
  return `${lines.map(clean).join('\n')}\n`;
}

/** What is proven and what is still open, apart from each other. */
function renderCompletion(c: Completion, es: boolean): string {
  const lines = [
    c.complete
      ? es
        ? 'Completa: todo implementado, comprobado y cerrado'
        : 'Complete: everything is implemented, proven and closed'
      : es
        ? 'NO completa'
        : 'NOT complete',
    `  ${es ? 'implementado' : 'implemented'} ${c.implemented} · ${es ? 'equivalencia' : 'equivalence'} ${c.equivalence} · ${es ? 'tareas cerradas' : 'tasks closed'} ${c.tasks_closed}`,
    ...(c.open.length ? [`  ${es ? 'pendientes' : 'open'}: ${c.open.join(', ')}`] : []),
    ...(c.blocked.length ? [`  ${es ? 'bloqueadas' : 'blocked'}: ${c.blocked.join(', ')}`] : []),
    ...(c.needs_person.length
      ? [`  ${es ? 'decide una persona' : 'a person decides'}: ${c.needs_person.join(', ')}`]
      : []),
  ];
  return `${lines.map(clean).join('\n')}\n`;
}

const text = (ctx: Context, name: string): string | undefined => {
  const value = ctx.flags[name];
  return typeof value === 'string' && value ? value : undefined;
};
const ok = (data: unknown, human: string, exitCode = 0): Result => ({ data, warnings: [], human, exitCode });

/** `--plan` of `foker migrate` and `foker autofoker --migrate`. */
export async function planCommand(ctx: Context, request: string | undefined): Promise<Result> {
  const lang = await applyUiLanguage(ctx.cwd);
  const names = ['from', 'to', ...REQUEST_FLAGS];
  const wanted = buildRequest(request, Object.fromEntries(names.map((n) => [n, text(ctx, n)])));
  const dryRun = Boolean(ctx.flags['dry-run']);
  const models = await loadModels(ctx.cwd).catch(() => null);
  const wantedMode = text(ctx, 'mode') ?? models?.execution?.policy ?? 'auto';
  if (!isRequestedMode(wantedMode))
    throw new FokerError('FKR-INP-001', `--mode: usa auto, ${EXECUTION_MODES.join(', ')}`);
  const migration = await createPlan(ctx.cwd, wanted, { dryRun, env: ctx.env, mode: wantedMode });
  const blocked = migration.plan.issues.some((i) => i.severity === 'blocker');
  const { files: _files, ...source } = migration.source;
  const main_model = migration.plan.execution && mainAdvice(models, migration.plan.execution.mode);
  return {
    ...ok(
      { ...migration, source, ...(main_model ? { main_model } : {}) },
      `${renderPlan(migration, lang === 'es', dryRun)}${main_model ? `${main_model.text}\n` : ''}`,
      blocked ? 6 : 0,
    ),
    compact: { ...planView(migration, dryRun), ...(main_model ? { main_model: main_model.text } : {}) },
  };
}

/** A cheaper model of the same provider for the main session, unless the person asked for quality. */
function mainAdvice(models: Awaited<ReturnType<typeof loadModels>>, mode: ExecutionMode) {
  const priced = (models?.models ?? []).flatMap((m) =>
    m.authorized && m.cost?.input_per_mtok !== undefined && m.cost.output_per_mtok !== undefined
      ? [
          {
            id: m.id,
            tier: m.tier,
            provider: m.provider,
            price: { input_per_mtok: m.cost.input_per_mtok, output_per_mtok: m.cost.output_per_mtok },
          },
        ]
      : [],
  );
  const current = priced.find((m) => m.id === models?.orchestrator) ?? null;
  if (models?.preference === 'quality' || !current) return null;
  return adviseMain({ mode, current, candidates: priced.filter((m) => m.provider === current.provider) });
}

/** What a trace lacks, one line for each thing. */
const missingInTrace = (t: Trace): string[] => [
  ...t.rows
    .filter((r) => ['no_target', 'target_missing'].includes(r.state))
    .map((r) => `${r.component} ${r.name}: ${r.state}`),
  ...t.unclaimed.map((f) => `${f}: no component claims it`),
  ...t.unassigned.map((f) => `${f}: file of the original without a component`),
];

/** What is proven, what fails and what nobody compared, so that an interrupted migration goes on from there. */
function progressOf(s: MigrationStatus) {
  const v = s.migration.verification;
  if (!v) return null;
  const of = (...verdicts: Verdict[]) =>
    v.components.filter((c) => verdicts.includes(c.verdict)).map((c) => c.component);
  return {
    // With other files the proof is old: the end needs one more `--verify`, not the same work again.
    [s.verification_stale ? 'verified_before_later_changes' : 'verified']: of('VERIFIED'),
    failing: of('FAILED'),
    left: of('NOT_TESTED', 'PARTIALLY_VERIFIED', 'REQUIRES_HUMAN_REVIEW'),
    // Only a state whose components were compared: any other says nothing about them.
    recoverable: s.checkpoints.filter((c) => !c.problem && ['verified', 'progress'].includes(c.reason)).at(-1)?.id,
  };
}

function renderProgress(s: MigrationStatus, es: boolean): string {
  const v = s.migration.verification;
  if (!v || s.completion.complete) return '';
  const of = (...verdicts: Verdict[]) =>
    v.components
      .filter((c) => verdicts.includes(c.verdict))
      .map((c) => c.component)
      .join(', ') || '—';
  const proven = s.verification_stale
    ? es
      ? 'demostrados antes de los últimos cambios'
      : 'proven before the last changes'
    : es
      ? 'demostrados'
      : 'proven';
  return `${clean(`${es ? 'Componentes' : 'Components'}: ${proven} ${of('VERIFIED')} · ${es ? 'fallan' : 'failing'} ${of('FAILED')} · ${es ? 'por demostrar' : 'left'} ${of('NOT_TESTED', 'PARTIALLY_VERIFIED', 'REQUIRES_HUMAN_REVIEW')}`)}\n`;
}

const planView = (m: Migration, dry: boolean) => ({
  id: dry ? null : m.id,
  scope: m.plan.scope,
  mode: m.plan.execution?.mode,
  components: m.inventory.components.length,
  rules: m.inventory.rules?.length ?? 0,
  increments: m.plan.increments.map((i) => `${i.id} ${i.title}`),
  issues: m.plan.issues.map((i) => ({ severity: i.severity, message: i.message })),
  needs_person: m.plan.mapping.filter((r) => r.strategy === 'human_decision').map((r) => r.component),
  ...(dry ? {} : { plan: planPath(m.id) }),
});

/** `foker autofoker --legacy`: understand old code, then two tasks: record what it does, and the change asked for. */
export async function legacyCommand(ctx: Context, request: string, scope?: string[]): Promise<Result> {
  const es = (await applyUiLanguage(ctx.cwd)) === 'es';
  const brief: LegacyBrief = await legacyBrief(ctx.cwd, request, ctx.env);
  const added = brief.tasks.length
    ? await addTasks(
        ctx.cwd,
        // The tests of what it does today go where the project keeps them; only the change is held to the layer.
        scope ? brief.tasks.map((t, i) => (i ? { ...t, scope } : t)) : brief.tasks,
        { defaultScope: ['**'], objective: request },
      )
    : null;
  const lines = [
    `${es ? 'Componentes' : 'Components'}: ${count(brief.components.map((c) => c.kind))}`,
    ...brief.shared.slice(0, 5).map((s) => `  ${s.path} · ${es ? `lo usan ${s.used_by}` : `used by ${s.used_by}`}`),
    ...brief.findings.map((f) => `! ${f.message[es ? 'es' : 'en']} · ${f.evidence[0] ?? ''}`),
    brief.has_tests
      ? es
        ? 'Hay una orden de pruebas: ejecútala antes de cambiar nada'
        : 'There is a test command: run it before any change'
      : es
        ? 'No hay pruebas: registra primero el comportamiento actual'
        : 'There are no tests: record the current behaviour first',
    ...(added?.added ?? []).map((t) => `${t.id} ${t.title}`),
    es ? 'No se propone migrar ni actualizar nada' : 'No migration or update is proposed',
  ];
  const { profile: _profile, ...rest } = brief;
  return {
    ...ok({ ...rest, added: added?.added ?? [] }, `${lines.map(clean).join('\n')}\n`),
    warnings: toConfirm(added?.to_confirm),
  };
}

const MODES = [
  'plan',
  'start',
  'baseline',
  'verify',
  'status',
  'resume',
  'trace',
  'checkpoint',
  'restore',
  'rollback',
  'decide',
] as const;

export const migrateCommand: Command = {
  name: 'migrate',
  description:
    'Migra un proyecto a otra tecnología en una carpeta aislada: plan, trabajo, equivalencia y vuelta atrás. El original no se modifica',
  maxArgs: 1,
  flags: [
    flag('plan', 'boolean', 'Analiza el proyecto y crea el plan; sin petición ni destino, muestra el que hay'),
    flag('dry-run', 'boolean', '--plan: muestra el plan sin guardarlo'),
    flag('start', 'boolean', 'Crea la carpeta de trabajo aislada y sus tareas; si se interrumpió, la termina'),
    flag('baseline', 'boolean', 'Registra las respuestas del original (con --source-url)'),
    flag('verify', 'boolean', 'Compara la aplicación migrada con el original (con --target-url)'),
    flag('rehearsal', 'boolean', '--verify: compara e informa sin guardar nada, para probar que un fallo se detecta'),
    flag('mode', 'string', '--plan: auto, direct, light, standard o advanced (cuánto proceso usa la migración)'),
    flag('status', 'boolean', 'Estado de la migración (por defecto)'),
    flag('resume', 'boolean', 'Estado y siguiente paso tras una interrupción'),
    flag('trace', 'boolean', 'Qué archivos nuevos sustituyen a cada parte del original, y qué falta'),
    flag('checkpoint', 'string', 'Guarda un estado recuperable de la carpeta de trabajo, con una nota'),
    flag('restore', 'string', 'Vuelve a un estado guardado (CP-001); antes guarda el actual'),
    flag('rollback', 'boolean', 'Cierra la migración: el original no cambió y el trabajo se conserva'),
    flag('decide', 'string', 'Decisión sobre un componente: C05=adaptable (con --reason)'),
    flag('reason', 'string', '--decide: motivo'),
    flag('id', 'string', 'Migración (MIG-0001); por defecto, la última'),
    flag('from', 'string', 'Tecnología de origen; por defecto, la detectada'),
    flag('to', 'string', 'Destino: laravel, react, postgresql, "php 8.4"'),
    ...REQUEST_FLAGS.map((name) => flag(name, 'string', `Destino solo para esa capa (${name})`)),
    flag('target-dir', 'string', '--start: carpeta de trabajo, fuera del proyecto'),
    flag('source-url', 'string', 'Aplicación original en este equipo, con datos sintéticos'),
    flag('target-url', 'string', 'Aplicación migrada en este equipo'),
  ],
  async run(ctx) {
    const lang = await applyUiLanguage(ctx.cwd);
    const es = lang === 'es';
    const request = ctx.args[0];
    const chosen = MODES.filter((m) => Boolean(ctx.flags[m]));
    if (chosen.length > 1)
      throw new FokerError('FKR-INP-001', `Usa un solo modo: ${chosen.map((m) => `--${m}`).join(' ')}`);
    const wantsPlan = request !== undefined || ['from', 'to', ...REQUEST_FLAGS].some((f) => text(ctx, f));
    const mode = chosen[0] ?? (wantsPlan ? 'plan' : 'status');
    if (wantsPlan && mode !== 'plan')
      throw new FokerError('FKR-INP-001', `--${mode} no admite una petición ni un destino: se fijan con --plan`);
    const id = text(ctx, 'id');
    if (mode === 'plan') {
      // Without a request, the plan that exists. Without one, the error says how to ask for it.
      const existing = wantsPlan
        ? undefined
        : await findMigration(ctx.cwd, id).catch((error: unknown) => {
            if (id) throw error;
            return undefined;
          });
      if (!existing) return planCommand(ctx, request);
      const { files: _files, ...source } = existing.migration.source;
      const blocked = existing.migration.plan.issues.some((i) => i.severity === 'blocker');
      return ok({ ...existing.migration, source }, renderPlan(existing.migration, es, false), blocked ? 6 : 0);
    }
    if (mode === 'start') {
      const target = text(ctx, 'target-dir');
      const result = await startMigration(ctx.cwd, id, target ? { targetDir: target } : {});
      const place = result.migration.workspace;
      const ready = await migrationReadiness(result.migration);
      const lines = [
        `${result.migration.id}: ${place?.path} (${place?.kind}${place?.branch ? `, ${place.branch}` : ''})`,
        `${es ? 'Tareas' : 'Tasks'}: ${Object.keys(place?.items ?? {}).length}`,
        ...(result.set_aside
          ? [
              `! ${es ? 'La carpeta a medio crear de un inicio interrumpido se ha apartado, sin borrarla, en' : 'The half-made folder of an interrupted start was moved, not deleted, to'}: ${result.set_aside}`,
            ]
          : []),
        ...(result.uncommitted.length
          ? [
              `! ${es ? 'Cambios sin commit que NO se han copiado' : 'Uncommitted changes that were NOT copied'}: ${result.uncommitted.slice(0, 10).join(', ')}`,
            ]
          : []),
        ...(place?.not_copied.length
          ? [
              `! ${es ? 'Archivos sensibles sin copiar; usa valores de prueba' : 'Sensitive files not copied; use test values'}: ${place.not_copied.slice(0, 10).join(', ')}`,
            ]
          : []),
        ...renderReadiness(ready, es),
        `${es ? 'Siguiente' : 'Next'}: ${es ? 'abre el agente en esa carpeta y usa' : 'open the agent in that folder and run'} foker migrate --resume`,
      ];
      if (!result.resumed) await createCheckpoint(ctx.cwd, result.migration.id, 'as copied', 'start');
      const { files: _files, ...source } = result.migration.source;
      return ok(
        { ...result, readiness: ready, migration: { ...result.migration, source } },
        `${lines.map(clean).join('\n')}\n`,
      );
    }
    if (mode === 'trace') {
      const trace = await traceMigration(ctx.cwd, id);
      return {
        ...ok(trace, renderTrace(trace, es), trace.complete ? 0 : 6),
        compact: {
          id: trace.id,
          complete: trace.complete,
          missing: missingInTrace(trace),
          support: trace.support,
          rules_untested: trace.rules.filter((r) => !r.scenarios.length).map((r) => r.id),
          ...(trace.complete ? {} : { file: tracePath(trace.id) }),
        },
      };
    }
    if (mode === 'checkpoint') {
      const point = await createCheckpoint(ctx.cwd, id, text(ctx, 'checkpoint') ?? '');
      return ok(point, `${point.id}: ${es ? `${point.files} archivos guardados` : `${point.files} files saved`}\n`);
    }
    if (mode === 'restore') {
      const r = await restoreCheckpoint(ctx.cwd, id, text(ctx, 'restore') ?? '');
      const lines = [
        r.complete
          ? es
            ? `${r.checkpoint}: contenido restaurado y comprobado archivo por archivo`
            : `${r.checkpoint}: content restored and checked file by file`
          : es
            ? `${r.checkpoint}: restauración INCOMPLETA`
            : `${r.checkpoint}: INCOMPLETE restore`,
        `${es ? 'Escritos' : 'Written'}: ${r.written} · ${es ? 'retirados' : 'removed'}: ${r.removed} · ${es ? 'estado anterior' : 'state before'}: ${r.saved}`,
        ...(r.conflicts.length
          ? [
              `! ${es ? 'Cambiados por otro programa; no se han tocado' : 'Changed by another program; left alone'}: ${r.conflicts.slice(0, 10).join(', ')}`,
            ]
          : []),
        ...(r.tasks.length
          ? [`${es ? 'Trabajo que hay que repetir' : 'Work to do again'}: ${r.tasks.join(', ')}`]
          : []),
      ];
      return ok(r, `${lines.map(clean).join('\n')}\n`, r.complete ? 0 : 6);
    }
    if (mode === 'baseline') {
      const url = text(ctx, 'source-url');
      if (!url) throw new FokerError('FKR-INP-001', '--baseline necesita --source-url');
      const { migration, baseline, failed } = await baselineMigration(ctx.cwd, id, url);
      const n = Object.keys(baseline).length;
      return ok(
        { id: migration.id, baseline: migration.baseline, scenarios: n, server_errors: failed },
        `${migration.id}: ${es ? `${n} escenarios registrados` : `${n} scenarios recorded`}\n${
          failed.length
            ? `! ${es ? 'El original falló en el servidor; estos pasos no demuestran nada' : 'The original failed on the server; these steps prove nothing'}: ${clean(failed.slice(0, 10).join(', '))}\n`
            : ''
        }`,
      );
    }
    if (mode === 'verify') {
      const url = text(ctx, 'target-url');
      if (!url) throw new FokerError('FKR-INP-001', '--verify necesita --target-url');
      const source = text(ctx, 'source-url');
      const rehearsal = Boolean(ctx.flags['rehearsal']);
      const migration = await verifyMigration(ctx.cwd, id, {
        targetUrl: url,
        rehearsal,
        ...(source ? { sourceUrl: source } : {}),
      });
      const overall = migration.verification?.overall;
      const scenarios = migration.verification?.scenarios ?? [];
      const undecided = migration.verification?.components.filter((c) => !['VERIFIED', 'FAILED'].includes(c.verdict));
      const found = summarizeFailures(scenarios);
      const untested = migration.verification?.rules?.filter((r) => r.verdict === 'NOT_TESTED').length ?? 0;
      // Only what the next step depends on. Each difference is one line of the whole answer, to look for and not to read.
      const atOnce = concurrencyLine(migration.verification?.concurrency);
      // Only what stands between this answer and the end.
      const ask = migration.asks_concurrency && migration.verification?.concurrency?.classification === 'INCONCLUSIVE';
      const view = {
        id: migration.id,
        overall,
        passed: found.passed,
        // With a failure, `problems` has what matters now.
        ...(atOnce && !found.failed ? { concurrency: atOnce } : {}),
        ...burstChecks(migration.verification?.concurrency),
        ...(found.failed
          ? { failed: found.failed, components: found.components, problems: found.problems }
          : { undecided }),
        ...(found.later_steps ? { later_steps: found.later_steps } : {}),
        ...(found.not_tested ? { not_tested: found.not_tested } : {}),
        ...(untested ? { rules_untested: untested } : {}),
        ...(found.failed
          ? { next: es ? 'corrige el código y repite --verify' : 'correct the code and repeat --verify' }
          : ask
            ? {
                next: es
                  ? 'escribe un escenario con concurrent, o no_concurrency con el motivo, en scenarios.yaml y repite --verify con --source-url'
                  : 'write a scenario with concurrent, or no_concurrency with the reason, in scenarios.yaml and repeat --verify with --source-url',
              }
            : {}),
      };
      const problems = everyDifference(scenarios);
      if (rehearsal)
        // The point is to see it fail, so the result is not an error of the command.
        return {
          ...ok(
            { problems, ...migration.verification, id: migration.id, rehearsal: true, detected: overall === 'FAILED' },
            `${renderVerification(migration, lang)}${es ? 'Ensayo: no se ha guardado nada' : 'Rehearsal: nothing was saved'}\n`,
          ),
          keepAs: 'migrate-verify-rehearsal',
          compact: { ...view, rehearsal: true, detected: overall === 'FAILED' },
        };
      const settled = await settleRepairs(migration);
      const repairs = overall === 'FAILED' ? await repairTasks(migration) : [];
      // A state worth coming back to: nothing that was compared is wrong in it.
      // The comparison is saved already: what follows may fail and its answer is still given.
      const warnings: Message[] = [];
      if (repairs.length && migration.workspace) {
        const { items } = await new StateStore(migration.workspace.path).load();
        warnings.push(
          ...toConfirm(items.filter((i) => repairs.includes(i.id) && i.status === 'paused').map((i) => i.id)),
        );
      }
      const point = await checkpointVerification(ctx.cwd, migration.id).catch((error: unknown) => {
        warnings.push({
          code: 'FKR-INT-001',
          message: `checkpoint: ${error instanceof Error ? error.message : error}`,
        });
        return null;
      });
      // Said here once, so that nobody has to ask for the trace in another command.
      const missing =
        overall === 'FAILED'
          ? []
          : await traceMigration(ctx.cwd, migration.id).then(missingInTrace, (error: unknown) => [
              `${tracePath(migration.id)}: ${error instanceof Error ? error.message : error}`,
            ]);
      const { completion } = await migrationStatus(ctx.cwd, migration.id);
      const result = ok(
        {
          id: migration.id,
          problems,
          // The comparison, not the migration: `completion` says what is left.
          complete: overall === 'VERIFIED',
          completion,
          rules_untested: migration.verification?.rules?.filter((r) => r.verdict === 'NOT_TESTED').length ?? 0,
          ...migration.verification,
          repairs,
          settled,
          checkpoint: point?.id ?? null,
          trace_missing: missing,
        },
        `${renderVerification(migration, lang)}${renderCompletion(completion, es)}${repairs.length ? `${es ? 'Correcciones añadidas' : 'Corrections added'}: ${repairs.join(', ')}\n` : ''}${missing.length ? `! ${es ? 'Falta en' : 'Missing in'} ${tracePath(migration.id)}: ${clean(missing.slice(0, 12).join('; '))}\n` : ''}${point ? `${es ? 'Estado recuperable' : 'Recoverable state'}: ${point.id}\n` : ''}`,
        overall === 'VERIFIED' ? 0 : overall === 'FAILED' ? 1 : 6,
      );
      return {
        ...result,
        warnings,
        keepAs: 'migrate-verify',
        compact: {
          ...view,
          repairs,
          settled,
          checkpoint: point?.id ?? null,
          trace_missing: missing,
          // With a failure it is plain that something is left.
          ...(found.failed ? { complete: false } : { completion }),
        },
      };
    }
    if (mode === 'rollback') {
      const result = await rollbackMigration(ctx.cwd, id);
      const lines = [
        `${result.migration.id}: ${es ? 'migración revertida' : 'migration rolled back'}`,
        result.source_changed.length
          ? `! ${es ? 'El original tiene cambios que no hizo Foker; no se tocan' : 'The original has changes that Foker did not make; they are left alone'}: ${result.source_changed.slice(0, 10).join(', ')}`
          : es
            ? 'El original está como antes del plan'
            : 'The original is as it was before the plan',
        ...(result.kept ? [`${es ? 'El trabajo se conserva en' : 'The work is kept in'} ${result.kept}`] : []),
        ...result.remove_with.map((c) => `  ${es ? 'para borrarlo' : 'to remove it'}: ${c}`),
        es
          ? 'Foker no revierte bases de datos: recupera cualquier dato cambiado desde tu copia de seguridad'
          : 'Foker does not roll back databases: recover any changed data from your backup',
      ];
      const { files: _files, ...source } = result.migration.source;
      return ok({ ...result, migration: { ...result.migration, source } }, `${lines.map(clean).join('\n')}\n`);
    }
    if (mode === 'decide') {
      const [component = '', strategy = ''] = (text(ctx, 'decide') ?? '').split('=');
      const origin = await decisionOrigin(ctx, `¿Registrar ${component}=${strategy} como decisión tuya? [s/N] `);
      const migration = await decide(ctx.cwd, id, component, strategy, text(ctx, 'reason') ?? '', origin);
      const row = migration.plan.mapping.find((r) => r.component === component);
      return ok({ id: migration.id, ...row }, `${migration.id}: ${component} = ${strategy}\n`);
    }
    const status = await migrationStatus(ctx.cwd, id);
    const { files: _files, ...source } = status.migration.source;
    const next = nextStep(status, ctx.cwd, lang);
    return {
      ...ok(
        { ...status, progress: progressOf(status), migration: { ...status.migration, source } },
        `${renderStatus(status, lang, next)}${renderProgress(status, es)}${status.migration.stage === 'started' ? renderCompletion(status.completion, es) : ''}`,
      ),
      compact: {
        id: status.migration.id,
        state: status.state,
        mode: status.migration.plan.execution?.mode,
        workspace: status.migration.workspace?.path,
        workspace_missing: status.workspace_missing || null,
        source_changed: status.source_changed,
        completion: status.completion,
        progress: progressOf(status),
        pending: status.pending,
        rules_untested: status.rules_untested,
        next,
      },
    };
  },
};
