import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  addPerformanceTasks,
  addTasks,
  agentEnvPresent,
  agentFloors,
  analyzeTaskText,
  applyEffect,
  applyPlan,
  approveDesign,
  audit,
  autoCheckpoint,
  type Brief,
  benchContext,
  type Completion,
  cancelItem,
  claimItem,
  classifyTask,
  computePhase,
  confirmPersonStep,
  continuityStatus,
  cooldownModel,
  costReport,
  deriveNextAction,
  designGate,
  diagnoseCost,
  enrichTaskInputs,
  findMigration,
  findTranscript,
  finishItem,
  foldTestInputs,
  getMessageLanguage,
  type HostTarget,
  HUMAN_SESSION_KIND,
  isSentence,
  loadModels,
  loadProject,
  loadPromptProject,
  type Mode,
  migrationStatus,
  msg,
  nextItems,
  OVERHEAD_BUDGET_PERCENT,
  openBudget,
  PATHS,
  type ProjectRecognition,
  parseTaskFile,
  pauseItem,
  performanceTasks,
  planProject,
  proposeScopes,
  protectDeep,
  protectHistory,
  prototypeFiles,
  ResumeRefused,
  readBrief,
  readCheckpoints,
  readInside,
  readIntent,
  recognizeProject,
  reconcile,
  recordDecision,
  recordUsage,
  redact,
  resumeRun,
  route,
  runBudgetScope,
  runStatus,
  StateStore,
  scanUnprotected,
  spentSoFar,
  type TaskInput,
  unpauseItem,
  verifyStaleItem,
  vetTaskSkills,
  withSessionWriter,
  writeCheckpoint,
} from '@foker/autofoker';
import {
  ATTRIBUTION_PROJECT_FILE,
  FokerError,
  loadBaseline,
  redactSecrets,
  runPerformance,
  saveBaseline,
} from '@foker/engine';
import type { AutofokerItem } from '@foker/schemas';
import { Document, isNode } from 'yaml';
import { type Command, type Context, flag, type Message, type Result } from '../types.js';
import { userFile } from '../user-file.js';
import { lifecycleAttribution } from './attribution.js';
import { decisionOrigin, signedAuthorization } from './decision-origin.js';
import { renderPerformance } from './optimize.js';
import { interview, readAnswersFile, specTarget, writeSpec } from './spec.js';
import { toConfirm } from './to-confirm.js';
import { applyUiLanguage } from './ui-language.js';

const MODES = ['full', 'plan', 'design', 'resume', 'audit', 'fix', 'status', 'cost'] as const;
const ACTIONS = [
  'protect',
  'next',
  'claim',
  'brief',
  'finish',
  'reconcile',
  'approve-design',
  'model-error',
  'usage',
  'bench',
  'route',
  'pause',
  'unpause',
  'cancel',
  'confirm',
  'checkpoint',
  'checkpoints',
  'decide',
  'continuity',
  'verify',
] as const;
const HOSTS: HostTarget[] = ['claude-code', 'codex', 'opencode', 'antigravity', 'devin'];

const text = (ctx: Context, name: string) => String(ctx.flags[name] ?? '');
const int = (ctx: Context, name: string) => {
  const raw = text(ctx, name);
  if (!raw) return 0;
  if (!/^\d+$/.test(raw)) throw new FokerError('FKR-INP-001', msg('cli.intInvalid', { name }));
  return Number(raw);
};

/** Session kind: an integration target, or `human` (a label for a person's terminal, never an identity). */
type SessionHost = HostTarget | typeof HUMAN_SESSION_KIND;

function host(ctx: Context): SessionHost | undefined {
  const given = text(ctx, 'host');
  if (!given) return undefined;
  // The name of the program, which is what an agent knows of itself.
  const value = given === 'claude' ? 'claude-code' : given;
  if (value === HUMAN_SESSION_KIND) return value;
  if (!HOSTS.includes(value as HostTarget))
    throw new FokerError('FKR-INP-001', msg('cli.hostInvalid', { hosts: [...HOSTS, HUMAN_SESSION_KIND].join('|') }));
  return value as HostTarget;
}

/** Host where an integration target is required (model routing, usage provider): `human` is rejected. */
function integrationHost(ctx: Context, action: string): HostTarget | undefined {
  const value = host(ctx);
  if (value === HUMAN_SESSION_KIND)
    throw new FokerError('FKR-INP-001', msg('cli.host.needsIntegration', { action, hosts: HOSTS.join('|') }));
  return value;
}

/** Integration target when one was given; a human session routes like an unspecified host. */
function routingHost(ctx: Context): HostTarget | undefined {
  const value = host(ctx);
  return value === HUMAN_SESSION_KIND ? undefined : value;
}

/** Warning when `--host human` runs inside an agent environment: the label is declared, not verified. */
function humanLabelWarnings(ctx: Context): Message[] {
  if (host(ctx) !== HUMAN_SESSION_KIND) return [];
  const vars = agentEnvPresent();
  return vars.length ? [{ code: 'FKR-INP-001', message: msg('cli.host.agentEnv', { vars: vars.join(', ') }) }] : [];
}

/** Tasks that `next` hands out together: `execution.mode: single` means one at a time (ADR-054). */
async function executionLimit(ctx: Context, root: string): Promise<number> {
  const models = await loadModels(root).catch(() => null);
  const cap = models?.execution?.mode === 'single' ? 1 : (models?.execution?.max_parallel ?? 4);
  const asked = int(ctx, 'limit');
  return asked ? Math.min(asked, cap) : cap;
}

/** Item for JSON output: no audit finding, and free text redacted (it may reach another model). */
function publicItem({ finding: _f, ...item }: AutofokerItem) {
  return {
    ...item,
    ...(item.description ? { description: redactSecrets(item.description) } : {}),
    ...(item.acceptance ? { acceptance: item.acceptance.map(redactSecrets) } : {}),
    ...(item.errors ? { errors: item.errors.map(redactSecrets) } : {}),
  };
}

const csv = (value: string) =>
  value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** Scope for user tasks without one: --scope, else the source modules found by recognition, else src/**. */
export function defaultScope(ctx: Context, recognition: ProjectRecognition | null): string[] {
  const asked = csv(text(ctx, 'scope'));
  if (asked.length) return asked;
  const modules = (recognition?.modules ?? []).filter((m) => !m.startsWith('.') && !m.includes('*'));
  return modules.length ? modules.slice(0, 16).map((m) => `${m}/**`) : ['src/**'];
}

/** Best-effort automatic checkpoint; a failure becomes a warning and never hides the operation's result. */
async function checkpointAfter(
  ctx: Context,
  root: string,
  reason: Parameters<typeof autoCheckpoint>[1],
  note?: string,
  outcome?: { id: string | null; written: boolean },
): Promise<Message[]> {
  const result = await autoCheckpoint(root, reason, {
    host: host(ctx) ?? null,
    actor: `cli:${userInfo().username}`,
    ...(note ? { note } : {}),
  });
  if (outcome) {
    outcome.id = result.id;
    outcome.written = result.written;
  }
  return result.error ? [{ code: 'FKR-INP-001', message: msg('cli.checkpointFailed', { error: result.error }) }] : [];
}

/** Grouped questions for what the project does not already answer (issue #19: ask only what is missing). */
function questionsFor(recognition: ProjectRecognition | null) {
  const frameworks = recognition?.technologies.filter((t) => t.kind === 'framework').map((t) => t.id) ?? [];
  const known = {
    ...(frameworks.length ? { frameworks } : {}),
    ...(recognition?.requirements ? { requirements: recognition.requirements } : {}),
    ...(recognition?.package_managers.length ? { package_managers: recognition.package_managers } : {}),
  };
  const ask = [
    { group: 'goal', questions: ['What should change or be built?', 'Who uses it?'] },
    ...(frameworks.length ? [] : [{ group: 'technology', questions: ['Which stack (or keep the default)?'] }]),
    { group: 'scope', questions: ['Acceptance criteria?', 'Anything that must not change?'] },
  ];
  return { known, ask };
}

async function projectName(root: string): Promise<string> {
  const pkg = await readFile(join(root, 'package.json'), 'utf8')
    .then((t) => JSON.parse(t) as { name?: unknown })
    .catch(() => ({}) as { name?: unknown });
  const raw = typeof pkg.name === 'string' ? pkg.name : basename(root) || 'app';
  return (
    raw
      .replace(/^@[^/]+\//, '')
      .replace(/[^\p{L}\p{N} ._-]/gu, '-')
      .slice(0, 80) || 'app'
  );
}

/** Descubrimiento TTY: identidad y alcance de Autofoker + los 4 bloques del asistente de requisitos. */
async function discover(ctx: Context, root: string, reduced: boolean): Promise<unknown> {
  const ask = ctx.prompt as (m: string) => Promise<string>;
  const list = (v: string) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  ctx.display('Autofoker · descubrimiento. Enter acepta el valor entre corchetes.\n\n[Identidad]\n');
  const name =
    (await ask(`Nombre de la aplicación [${await projectName(root)}]: `)).trim() || (await projectName(root));
  const kind = (await ask('Tipo (web|mobile|desktop|saas|api|other) [web]: ')).trim() || 'web';
  const problem = (await ask('Problema que resuelve: ')).trim();
  const goals = reduced ? [] : list(await ask('Objetivos (separados por comas): '));
  const requirements = await interview(ask, ctx.display);
  const acceptance = reduced ? [] : list(await ask('\n[Alcance] Criterios de aceptación extra (comas): '));
  const future = reduced ? [] : list(await ask('Funcionalidades para después del MVP (comas): '));
  return {
    schema_version: 1,
    name,
    app_kind: kind,
    ...(problem ? { problem } : {}),
    ...(goals.length ? { goals } : {}),
    requirements,
    ...(acceptance.length ? { acceptance } : {}),
    ...(future.length ? { future } : {}),
  };
}

/** Respuestas: --answers, respuestas guardadas, `foker spec` previo o entrevista TTY. */
async function answersFor(
  ctx: Context,
  root: string,
  reduced: boolean,
): Promise<{ answers?: unknown; source: string }> {
  const file = text(ctx, 'answers');
  if (file) return { answers: await readAnswersFile(ctx, file), source: file };
  const saved = await readInside(root, PATHS.answers);
  if (saved !== undefined) return { answers: JSON.parse(saved), source: PATHS.answers };
  const spec = await readInside(root, 'foker/requirements.answers.json');
  if (spec !== undefined)
    return {
      answers: { schema_version: 1, name: await projectName(root), requirements: JSON.parse(spec) },
      source: 'foker/requirements.answers.json',
    };
  if (ctx.nonInteractive || !ctx.prompt) return { source: 'none' };
  return { answers: await discover(ctx, root, reduced), source: 'entrevista' };
}

async function plan(ctx: Context, root: string, mode: Mode) {
  const { answers, source } = await answersFor(ctx, root, mode === 'full');
  if (answers === undefined)
    return {
      data: {
        needs_answers: true,
        schema: 'autofoker-project/v1',
        path: PATHS.answers,
        alternatives: ['foker autofoker --tasks "task 1, task 2"', 'foker requirements init (optional)'],
        ...questionsFor(await recognizeProject(root).catch(() => null)),
      },
      warnings: [
        {
          code: 'FKR-INP-001',
          message: 'Autofoker necesita respuestas de descubrimiento y no hay TTY.',
          hint: 'El orquestador pregunta a la persona y ejecuta: foker autofoker --plan --answers respuestas.json',
        },
      ],
      exitCode: 6,
      human: 'Faltan respuestas de descubrimiento: usa --answers <archivo> o ejecuta en un TTY.\n',
    };
  const name = await projectName(root);
  const target = specTarget(root, name, false);
  const planned = await planProject(root, answers, { mode, target });
  const force = Boolean(ctx.flags['force']);
  const conflicts = planned.files.filter((f) => f.conflict);
  if (conflicts.length && !force) {
    const ok =
      !ctx.nonInteractive &&
      ctx.confirm &&
      (await ctx.confirm(`${conflicts.map((f) => f.path).join(', ')} cambiarían. ¿Sobrescribir? [s/N] `));
    if (!ok)
      throw new FokerError(
        'FKR-INP-001',
        `Existen con otro contenido: ${conflicts.map((f) => f.path).join(', ')}. Usa --force (copia en .foker/backups/).`,
      );
  }
  if (ctx.flags['dry-run'])
    return {
      data: { dryRun: true, files: planned.files.map((f) => f.path), items: planned.items },
      warnings: [],
      exitCode: 0,
      human: `Se escribirían ${planned.files.length} archivos y ${planned.items.length} tareas.\n`,
    };
  // A state that this version cannot read is refused before any document changes.
  const store = new StateStore(root);
  if (await store.exists()) await store.load();
  // Proyecto previo (README o package.json ajenos y sin .foker/project.json): la atribución no se asume.
  const existing =
    !existsSync(join(root, ATTRIBUTION_PROJECT_FILE)) &&
    ['README.md', 'readme.md', 'package.json'].some((f) => existsSync(join(root, f)));
  // Copia de seguridad de lo que cambia (mismo mecanismo que foker spec) y escritura atómica.
  await writeSpec(root, planned.files);
  const result = await applyPlan(root, planned, { mode });
  const back = result.replanned?.to_confirm ?? [];
  const toConfirm = back.length
    ? `Se cancelaron y el plan las cambia o las vuelve a pedir: ${back.join(', ')}. No se ejecutan hasta que una persona use foker autofoker unpause <id>.\n`
    : '';
  const again = (result.replanned?.reopened ?? []).filter((id) => /^[QSOL]\d+$/.test(id));
  const reviews = again.length ? `Revisiones que se vuelven a abrir: ${again.join(', ')}.\n` : '';
  const warnings: Message[] = [];
  // Foker Attribution (ADR-046): Autofoker crea el proyecto, así que aplica la atribución configurada.
  const attribution = ctx.flags['skip-attribution']
    ? undefined
    : await lifecycleAttribution(ctx, root, { dryRun: false, existing });
  warnings.push(...(attribution?.warnings ?? []));
  warnings.push(...(await checkpointAfter(ctx, root, 'plan.completed')));
  if (!existsSync(join(root, PATHS.models)) || !(await loadModels(root))?.models?.length)
    warnings.push({
      code: 'FKR-INP-001',
      message: `Catálogo de modelos vacío: cada subagente heredará el modelo de la sesión. Edita ${PATHS.models}.`,
    });
  return {
    data: {
      mode,
      source,
      files: planned.files.map((f) => f.path),
      items: result.items.length,
      replanned: result.replanned,
      ...(attribution ? { attribution: attribution.data } : {}),
    },
    warnings,
    exitCode: 0,
    human: `Plan ${result.replanned ? 'actualizado' : 'creado'} (${mode}) desde ${source}: ${result.items.length} tareas.\nRevisa ${PATHS.project}, ${PATHS.plan} y ${PATHS.backlog}.\n${attribution?.human ?? ''}${reviews}${toConfirm}Siguiente: foker autofoker next\n`,
  };
}

/** Header of `--resume --host human`: what the label means, pending tasks and the manual next steps. */
function humanResumeText(session: string | null, state: Awaited<ReturnType<StateStore['load']>>): string {
  const pending = state.items.filter((i) => i.status !== 'done' && i.status !== 'cancelled');
  const lines = pending.map((i) => `  ${i.id} [${i.status}] ${i.title}`);
  return `${msg('cli.resume.human', { session: session ?? '—' })}\n${msg('cli.resume.humanPending')}\n${lines.join('\n') || '  —'}\n${deriveNextAction(state, HUMAN_SESSION_KIND)}\n`;
}

function formatNext(next: ReturnType<typeof nextItems>): string {
  const lines = [`Fase: ${next.phase}`];
  if (next.ready.length)
    lines.push('Listas:', ...next.ready.map((i) => `  ${i.id} [${i.agent} · ${i.tier}] ${i.title}`));
  if (next.held.length)
    lines.push(`Retenidas por solape: ${next.held.map((h) => `${h.id}↔${h.conflicts_with}`).join(', ')}`);
  if (next.awaiting_approval.length)
    lines.push(`Aprobación pendiente: ${next.awaiting_approval.join(', ')} (approve-design)`);
  if (next.blocked.length) lines.push(`Bloqueadas: ${next.blocked.map((b) => `${b.id} (${b.reason})`).join('; ')}`);
  if (next.claimed.length) lines.push(`En curso: ${next.claimed.join(', ')}`);
  return `${lines.join('\n')}\n`;
}

/** What is left of the migration of this workspace, or nothing when there is none. */
async function openMigration(root: string): Promise<Completion | null> {
  if (!existsSync(join(root, '.foker', 'autofoker', 'migrations', 'index.json'))) return null;
  return migrationStatus(root)
    .then((s) => (s.migration.stage === 'started' ? s.completion : null))
    .catch(() => null);
}

/** The command that gives the brief to whoever does the work, so nobody repeats it. */
async function handoff(ctx: Context, id: string): Promise<string> {
  const host = routingHost(ctx);
  return (await import('@foker/integrations')).textFor(
    ctx.cwd,
    `npx --no-install foker autofoker brief ${id}${host ? ` --host ${host}` : ''} --json`,
  );
}

/** What an agent needs of a brief to start: the policy and the routing arithmetic stay in the whole answer. */
export function briefView(brief: Brief): Record<string, unknown> {
  const { execution: e, decision: d, delegation } = brief;
  return {
    id: brief.id,
    task_id: brief.task_id,
    title: brief.title,
    ...(d.blocked ? { blocked: d.blocked, reasons: d.reasons } : {}),
    mode: e.mode,
    run: e.run,
    ...(e.run === 'delegate'
      ? { agent: brief.agent, model: { expected: d.model, pass: delegation?.model ?? null, via: delegation?.via } }
      : {}),
    // With `how`, the brief already holds what the skill would say.
    ...(brief.how ? {} : { skills: brief.skills }),
    // The usual scope is the whole project without what is protected: said once, in words.
    scope: brief.scope_default ? 'the project, except the protected paths' : brief.scope,
    approval_required: brief.access?.approval_required,
    description: brief.description,
    ...(brief.how ? { how: brief.how, how_from: brief.how_from } : {}),
    ...(brief.read ? { read: brief.read } : {}),
    ...(brief.documents && Object.keys(brief.documents).length ? { documents: brief.documents } : {}),
    ...(brief.already ? { already: brief.already } : {}),
    acceptance: brief.acceptance,
    tests: brief.tests,
    ...(brief.context ? { context: brief.context } : {}),
    references: brief.references,
    ...(brief.trust_preflight?.notice ? { notice: brief.trust_preflight.notice } : {}),
    ...(brief.dependency_requirements ? { needs: brief.dependency_requirements } : {}),
  };
}

/** The same, for a person or an agent that reads text. */
function briefText(brief: Brief): string {
  const view = briefView(brief);
  const line = (label: string, value: unknown) =>
    value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)
      ? []
      : [
          `${label}: ${Array.isArray(value) ? value.join('; ') : typeof value === 'object' ? JSON.stringify(value) : value}`,
        ];
  const { id, title, context, notice, needs, documents, ...rest } = view;
  return `${[
    `${id} ${title}`,
    ...Object.entries(rest).flatMap(([key, value]) => line(`  ${key}`, value)),
    ...line('  !', notice),
    ...line('  ! needs', needs),
    ...(context ? ['', String(context)] : []),
    ...Object.entries(brief.documents ?? {}).flatMap(([path, content]) => ['', `=== ${path}`, content]),
    ...brief.steps.map((s) => `- ${s}`),
  ].join('\n')}\n`;
}

async function action(ctx: Context, root: string, name: string, id: string | undefined) {
  const need = () => {
    if (!id) throw new FokerError('FKR-INP-001', `foker autofoker ${name} <id>`);
    return id;
  };
  const target = specTarget(root, await projectName(root), false);
  const ok = (data: unknown, human: string, exitCode = 0, warnings: Message[] = []) => ({
    data,
    warnings,
    exitCode,
    human,
  });
  const reconcileReason = (changes: { to: string }[]) =>
    changes.some((c) => c.to === 'done')
      ? ('task.completed' as const)
      : changes.some((c) => c.to === 'blocked' || c.to === 'failed')
        ? ('blocked' as const)
        : ('state.changed' as const);
  switch (name) {
    case 'next': {
      const state = await new StateStore(root).load();
      const next = nextItems(state, await executionLimit(ctx, root));
      return {
        ...ok({ ...next, ready: next.ready.map(publicItem) }, formatNext(next)),
        compact: {
          phase: next.phase,
          ready: next.ready.map((i) => ({ id: i.id, agent: i.agent, title: i.title })),
          held: next.held,
          awaiting_approval: next.awaiting_approval,
          blocked: next.blocked,
          claimed: next.claimed,
        },
      };
    }
    case 'claim': {
      const brief = await claimItem(root, need(), {
        ...(routingHost(ctx) ? { host: routingHost(ctx) as HostTarget } : {}),
        actor: `cli:${userInfo().username}`,
      });
      const written = { id: null as string | null, written: false };
      const warnings = await checkpointAfter(
        ctx,
        root,
        brief.decision.blocked ? 'blocked' : 'task.started',
        undefined,
        written,
      );
      // The plan asked for a checkpoint; it is APPLIED only when this command really wrote one.
      const plan = brief.decision.adaptive;
      if (plan && written.written && written.id)
        await applyEffect(
          root,
          plan,
          'checkpoint',
          { before: 0, after: 1, unit: 'checkpoints', ref: written.id },
          { task_id: brief.task_id, agent: 'cli' },
        );
      // `--ref`: the caller hands over a command instead of repeating the product sections as its own output.
      const { context: _context, ...rest } = brief;
      const reference =
        ctx.flags['ref'] && !brief.decision.blocked
          ? {
              ...rest,
              context_bytes: Buffer.byteLength(brief.context),
              handoff: await handoff(ctx, brief.id),
            }
          : brief;
      const { context: _whole, ...view } = briefView(brief);
      return {
        ...ok(
          reference,
          `${brief.id} → ${brief.agent} (${brief.decision.tier}${brief.decision.model ? ` · ${brief.decision.model}` : ''}) task ${brief.task_id ?? '—'}${brief.decision.blocked ? ` BLOQUEADA: ${brief.decision.blocked}` : ''}\n  ${brief.execution.mode} · ${brief.execution.run}: ${brief.execution.why}\n`,
          brief.decision.blocked ? 6 : 0,
          warnings,
        ),
        // Whoever delegates hands over the command; whoever does the work gets the brief.
        compact:
          brief.execution.run === 'delegate' && 'handoff' in reference
            ? { ...view, handoff: reference.handoff }
            : briefView(brief),
      };
    }
    case 'brief': {
      const brief = await readBrief(root, need(), {
        ...(routingHost(ctx) ? { host: routingHost(ctx) as HostTarget } : {}),
        ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
      });
      return {
        ...ok(brief, briefText(brief), brief.decision.blocked ? 6 : 0),
        compact: { ...briefView(brief), steps: brief.steps },
      };
    }
    case 'finish': {
      // The comparison and the closing are one decision: with nothing to correct, nobody has to ask for the second.
      const target = text(ctx, 'target-url');
      if (text(ctx, 'source-url') && !target) throw new FokerError('FKR-INP-001', '--source-url necesita --target-url');
      if (target) {
        // Before the comparison, which writes its result: a wrong id must leave nothing behind.
        await readBrief(root, need());
        const { migrateCommand } = await import('./migrate.js');
        const { 'source-url': source } = ctx.flags;
        const verified = await migrateCommand.run({
          ...ctx,
          args: [],
          flags: {
            ...(ctx.flags['compact'] ? { compact: true } : {}),
            verify: true,
            'target-url': target,
            ...(source ? { 'source-url': source } : {}),
          },
        });
        if (verified.exitCode)
          return {
            ...verified,
            human: `${verified.human ?? ''}${need()}: sin enviar, la comparación no ha terminado bien\n`,
            ...(verified.compact ? { compact: { ...(verified.compact as object), submitted: false } } : {}),
          };
      }
      const result = await finishItem(root, need(), {
        ...(routingHost(ctx) ? { host: routingHost(ctx) as HostTarget } : {}),
        actor: `cli:${userInfo().username}`,
        ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
        ...(text(ctx, 'config') ? { configPath: text(ctx, 'config') } : {}),
        ...(text(ctx, 'message') ? { message: text(ctx, 'message') } : {}),
        ...(ctx.flags['no-commit'] ? { noCommit: true } : {}),
        ...(ctx.flags['next'] ? { next: true } : {}),
      });
      const done = result.state === 'COMPLETED';
      const migration = await openMigration(root);
      const { next, problems, ...rest } = result;
      // A person decides when the task waits for one; everything else is for whoever did the work.
      const exit = done
        ? result.not_committed || result.delivery?.state === 'FAILED'
          ? 1
          : 0
        : ['AWAITING_APPROVAL', 'BLOCKED'].includes(result.state)
          ? 6
          : 1;
      const lines = [
        `${result.id}: ${result.state}${result.commit ? ` · commit ${result.commit.slice(0, 12)}` : ''}`,
        ...(result.validation === 'passed_again' ? ['  validada otra vez: se editó después de la primera'] : []),
        ...(result.templates ? [`  plantillas comprobadas: ${result.templates.join(', ')}`] : []),
        ...(result.not_committed ? [`  ! sin commit: ${result.not_committed}`] : []),
        ...(result.delivery
          ? [
              `  entrega: ${result.delivery.state}${result.delivery.reason ? ` (${result.delivery.reason})` : ''}`,
              ...(result.delivery.steps ?? []).filter((s) => !s.ok).map((s) => `  ✗ ${s.step}: ${s.detail ?? ''}`),
              ...(result.delivery.broken ?? []).map((b) => `  ! ${b.command}: falta ${b.expected}`),
            ]
          : []),
        ...(result.not_claimed ? [`  ! siguiente sin reclamar: ${result.not_claimed}`] : []),
        ...problems.map((p) => `  ✗ ${p.gate} ${p.status}${p.file ? ` ${p.file}` : ''}: ${p.message}`),
        ...(result.open.length ? [`  pendientes: ${result.open.join(', ')}`] : ['  sin tareas pendientes']),
        ...(migration ? [`  migración: ${JSON.stringify(migration)}`] : []),
      ];
      return {
        ...ok(
          { ...result, ...(migration ? { migration } : {}) },
          `${lines.join('\n')}\n${next ? briefText(next) : ''}`,
          exit,
          await checkpointAfter(ctx, root, done ? 'task.completed' : 'blocked'),
        ),
        compact: {
          ...rest,
          problems,
          ...(migration ? { migration } : {}),
          ...(next
            ? {
                next: {
                  ...briefView(next),
                  steps: next.steps,
                  ...(next.execution.run === 'delegate' ? { handoff: await handoff(ctx, next.id) } : {}),
                },
              }
            : {}),
        },
      };
    }
    case 'route': {
      // Decisiones del router para todo el backlog sin reclamar nada (inspección y benchmark de costes).
      const state = await new StateStore(root).load();
      const models = await loadModels(root);
      const floors = await agentFloors();
      const spent = await spentSoFar(root);
      const rows = state.items.map((item) => ({
        id: item.id,
        agent: item.agent,
        kind: item.kind,
        ...route({
          config: models,
          features: classifyTask(item, floors[item.agent] ?? 'economy'),
          agent: item.agent,
          ...(integrationHost(ctx, 'route') ? { host: integrationHost(ctx, 'route') as HostTarget } : {}),
          cooldowns: state.cooldowns,
          spent,
        }),
      }));
      return ok(
        rows,
        `${rows.map((r) => `${r.id.padEnd(4)} ${r.agent.padEnd(22)} ${r.required_tier.padEnd(9)} ${r.model ?? `(${r.binding})`}${r.blocked ? ` BLOQUEADA:${r.blocked}` : ''}`).join('\n')}\n`,
      );
    }
    case 'reconcile': {
      const result = await reconcile(root, ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {});
      const requeue = (result.requeue ?? []).map(
        (q) =>
          `  ${q.requeued ? msg('reconcile.requeued', { id: q.id }) : msg('reconcile.requeueHeld', { id: q.id, reason: q.reason })}`,
      );
      const skipped = (result.not_analysed ?? []).map((what) => `  ${msg('optimize.truncated', { what })}\n`);
      return ok(
        result,
        `${skipped.join('')}Fase: ${result.phase}\n${result.changes.map((c) => `  ${c.id}: ${c.from} → ${c.to} (${c.task_state})`).join('\n') || '  sin cambios'}\n${requeue.length ? `${requeue.join('\n')}\n` : ''}`,
        0,
        await checkpointAfter(ctx, root, reconcileReason(result.changes)),
      );
    }
    case 'approve-design': {
      const state = await new StateStore(root).load();
      let human = false;
      if (state.mode !== 'full' || !ctx.flags['gate']) {
        if (ctx.nonInteractive || !ctx.confirm)
          return ok(
            null,
            'La aprobación del diseño requiere TTY y confirmación de una persona (o --gate en modo --full).\n',
            6,
          );
        const project = await loadProject(root, target);
        const gate = await designGate(root, project);
        ctx.display(`${gate.checks.map((c) => `  ${c.pass ? '✓' : '✗'} ${c.name}: ${c.detail}`).join('\n')}\n`);
        if (!gate.pass) return ok({ approved: false, gate }, 'El gate de diseño falla: corrige el prototipo.\n', 1);
        human = await ctx.confirm('¿Apruebas el prototipo de foker/project/design/prototype/? [s/N] ');
        if (!human) return ok({ approved: false, gate }, 'Diseño no aprobado.\n', 6);
      }
      const result = await approveDesign(root, { target, actor: `cli:${userInfo().username}`, human });
      return ok(
        result,
        result.approved ? 'Diseño aprobado (D02).\n' : 'El gate de diseño falla.\n',
        result.approved ? 0 : 1,
        result.approved ? await checkpointAfter(ctx, root, 'state.changed') : [],
      );
    }
    case 'model-error': {
      const result = await cooldownModel(root, need(), text(ctx, 'reason') || 'error');
      return ok(result, `${result.model} en enfriamiento hasta ${result.until}; el router usará el fallback.\n`);
    }
    case 'usage': {
      const record = await recordUsage(
        root,
        {
          agent: text(ctx, 'agent'),
          // An omitted count is unknown, never zero (ADR-055).
          ...(text(ctx, 'input-tokens') ? { input_tokens: int(ctx, 'input-tokens') } : {}),
          ...(text(ctx, 'output-tokens') ? { output_tokens: int(ctx, 'output-tokens') } : {}),
          ...(text(ctx, 'cache-read-tokens') ? { cache_read_tokens: int(ctx, 'cache-read-tokens') } : {}),
          ...(text(ctx, 'cache-write-tokens') ? { cache_write_tokens: int(ctx, 'cache-write-tokens') } : {}),
          ...(text(ctx, 'event-id') ? { event_id: text(ctx, 'event-id') } : {}),
          ...(text(ctx, 'item') ? { item: text(ctx, 'item') } : {}),
          ...(text(ctx, 'task') ? { task_id: text(ctx, 'task') } : {}),
          ...(text(ctx, 'model') ? { model: text(ctx, 'model') } : {}),
          ...(integrationHost(ctx, 'usage') ? { host: text(ctx, 'host') } : {}),
          ...(text(ctx, 'amount') ? { cost: Number(text(ctx, 'amount')) } : {}),
          ...(text(ctx, 'currency') ? { currency: text(ctx, 'currency') } : {}),
        },
        await loadModels(root),
      );
      return ok(
        record,
        `Consumo registrado: ${record.input_tokens ?? '?'}+${record.output_tokens ?? '?'} tokens (${record.cost_source}).\n`,
      );
    }
    case 'bench': {
      const report = await benchContext(root);
      return ok(
        report,
        `Contexto por tarea (estimador ${report.estimator}): Autofoker ${report.totals.autofoker_tokens_est} vs referencia ${report.totals.reference_tokens_est} tokens est. (reducción ${(report.totals.reduction * 100).toFixed(1)} %, ${report.items} tareas).\n${report.missing_skills.length ? `Skills inexistentes: ${report.missing_skills.join(', ')}\n` : ''}`,
      );
    }
    case 'pause': {
      // Without an id: explicit pause of the whole run, kept as a checkpoint that retention never deletes.
      if (!id) {
        const written = await writeCheckpoint(root, 'pause', {
          host: host(ctx) ?? null,
          actor: `cli:${userInfo().username}`,
          ...(text(ctx, 'note') ? { note: text(ctx, 'note') } : {}),
        });
        return ok(
          { paused: true, checkpoint: written.checkpoint.id, next_action: written.checkpoint.next_action },
          `${msg('cli.pause.run', { id: written.checkpoint.id })}\n`,
        );
      }
      const origin = await decisionOrigin(ctx, `¿Registrar la pausa de ${id} como decisión tuya? [s/N] `);
      const result = await pauseItem(root, id, { origin, actor: `cli:${userInfo().username}` });
      return ok(result, `${id}: ${result.status}\n`, 0, await checkpointAfter(ctx, root, 'state.changed'));
    }
    case 'unpause': {
      // Who may leave a pause is decided where the state changes (`unpauseItem`), not here.
      try {
        const signed = await signedAuthorization(ctx);
        const result = await unpauseItem(root, need(), {
          ...(signed ? { authorization: signed } : {}),
          ...(ctx.nonInteractive || !ctx.confirm
            ? {}
            : {
                confirm: (item) =>
                  ctx.confirm?.(
                    `¿Reanudar ${item.id} (${item.title})? En pausa por ${item.stop?.actor ?? 'unknown'} desde ${item.stop?.at ?? '—'}. [s/N] `,
                  ) ?? Promise.resolve(false),
              }),
          authz: {
            ...(ctx.trustBaseDir ? { baseDir: ctx.trustBaseDir } : {}),
            ...(text(ctx, 'config') ? { configPath: text(ctx, 'config') } : {}),
          },
        });
        return ok(result, `${id}: ${result.status}\n`, 0, await checkpointAfter(ctx, root, 'state.changed'));
      } catch (error) {
        if (!(error instanceof ResumeRefused)) throw error;
        return ok(
          {
            id: need(),
            unpaused: false,
            needs: 'person',
            reason: error.reason,
            ...(error.agentHost ? { agent_host: error.agentHost } : {}),
          },
          `${error.message}\n`,
          6,
        );
      }
    }
    case 'cancel': {
      // Checkpoint before the operation: a cancellation has an effect on the ledger.
      const before = await checkpointAfter(ctx, root, 'before.operation', `cancel ${need()}`);
      const origin = await decisionOrigin(ctx, `¿Registrar la cancelación de ${need()} como decisión tuya? [s/N] `);
      const result = await cancelItem(root, need(), { actor: `cli:${userInfo().username}`, origin });
      return ok(
        result,
        `${msg('cli.cancel.done', { id: id ?? '', task: result.task_cancelled ? msg('cli.cancel.task') : '' })}\n`,
        0,
        [...before, ...(await checkpointAfter(ctx, root, 'state.changed'))],
      );
    }
    case 'confirm': {
      const origin = await decisionOrigin(ctx, `¿Confirmas que cambiaste las rutas protegidas de ${need()}? [s/N] `);
      const result = await confirmPersonStep(root, need(), { actor: `cli:${userInfo().username}`, origin });
      return ok(
        result,
        `${result.id}: ${result.status}\n`,
        0,
        result.changed ? await checkpointAfter(ctx, root, 'state.changed') : [],
      );
    }
    case 'checkpoint': {
      const written = await writeCheckpoint(root, 'manual', {
        host: host(ctx) ?? null,
        actor: `cli:${userInfo().username}`,
        ...(text(ctx, 'note') ? { note: text(ctx, 'note') } : {}),
      });
      return ok(
        { written: written.written, checkpoint: written.checkpoint, pruned: written.pruned },
        `${msg('cli.checkpoint.written', { id: written.checkpoint.id, seq: written.checkpoint.seq, next: written.checkpoint.next_action ?? '—' })}\n`,
      );
    }
    case 'checkpoints': {
      const { valid, corrupt } = await readCheckpoints(root);
      const rows = valid.map((c) => ({
        id: c.id,
        seq: c.seq,
        reason: c.reason,
        created_at: c.created_at,
        host: c.session.host,
        head: c.repo.head,
      }));
      return ok(
        { checkpoints: rows, ignored: corrupt },
        `${rows.map((r) => `#${r.seq} ${r.id} ${r.reason} ${r.created_at} ${r.host ?? '—'}`).join('\n') || msg('cli.checkpoints.none')}\n${corrupt.length ? `${msg('cli.checkpoints.ignored', { list: corrupt.map((c) => `${c.file} (${c.reason})`).join('; ') })}\n` : ''}`,
      );
    }
    case 'decide': {
      const decision = await recordDecision(root, {
        text: need(),
        refs: csv(text(ctx, 'refs')),
        ...(text(ctx, 'supersedes') ? { supersedes: text(ctx, 'supersedes') } : {}),
      });
      return ok(
        decision,
        `${msg('cli.decide.recorded', { id: decision.id })}\n`,
        0,
        await checkpointAfter(ctx, root, 'state.changed'),
      );
    }
    case 'verify': {
      const result = await verifyStaleItem(root, need(), ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {});
      return ok(
        result,
        `${id}: ${
          result.currency === 'current'
            ? msg('cli.verify.ok')
            : result.currency === 'current_independent'
              ? msg('cli.verify.independent', { files: result.changes.independent.slice(0, 5).join(', ') })
              : result.currency === 'invalid'
                ? msg('cli.verify.mismatch')
                : msg('cli.verify.revalidate', { integrity: result.integrity, reasons: result.reasons.join(', ') })
        }\n`,
        result.matches ? 0 : 1,
        await checkpointAfter(ctx, root, 'validation'),
      );
    }
    case 'protect': {
      // Dry run by default; --apply keeps the originals in a backup and never rewrites checkpoints.
      const result = await protectHistory(root, { apply: Boolean(ctx.flags['apply']) });
      const changed = result.files.filter((f) => f.records_changed > 0);
      return ok(
        result,
        `${result.dry_run ? msg('cli.protect.dry') : msg('cli.protect.done')}: ${changed.map((f) => `${f.path} (${f.records_changed})`).join(', ') || msg('cli.protect.nothing')}${result.backup_dir ? `\n${msg('cli.protect.backup', { dir: result.backup_dir })}` : ''}${result.checkpoints_affected ? `\n${msg('cli.protect.checkpoints', { count: result.checkpoints_affected })}` : ''}${result.dry_run && changed.length ? `\n${msg('cli.protect.hint')}` : ''}${result.scan.skipped.length ? `\n${msg('protect.skipped', { paths: result.scan.skipped.join(', ') })}` : ''}\n`,
      );
    }
    case 'continuity': {
      const status = await continuityStatus(root, {
        host: host(ctx) ?? null,
        sessionId: sessionOf(ctx),
        ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
      });
      return ok(
        status,
        `${msg('cli.continuity', { status: status.report.status })}\n${status.report.checks.map((c) => `  ${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`).join('\n')}\n`,
        status.report.status === 'ok' ? 0 : 6,
      );
    }
    default:
      throw new FokerError('FKR-INP-001', `Acción desconocida: ${name} (válidas: ${ACTIONS.join(', ')})`);
  }
}

export const autofokerCommand: Command = {
  name: 'autofoker',
  description:
    'Autofoker: de la idea al MVP con agentes especializados. Con una frase ("Quiero migrar mi página a Laravel") elige el flujo. Sin acción: descubre y planifica o reanuda. Acciones: next, claim <id>, brief <id>, finish <id>, route, reconcile, approve-design, model-error <modelo>, usage, bench, pause [id], unpause <id>, cancel <id>, confirm <id>, checkpoint, checkpoints, decide <texto>, continuity, verify <id>',
  maxArgs: 60,
  flags: [
    flag('full', 'boolean', 'Modo autónomo: descubrimiento reducido; solo para ante acciones críticas'),
    flag('plan', 'boolean', 'Genera requisitos, arquitectura, plan y backlog sin desarrollar'),
    flag('design', 'boolean', 'Crea o regenera el prototipo navegable y muestra el gate de diseño'),
    flag('resume', 'boolean', 'Reconcilia con el ledger y muestra el siguiente trabajo'),
    flag('audit', 'boolean', 'Auditoría determinista (secretos, seguridad, dependencias) → tareas de corrección'),
    flag('fix', 'boolean', 'Reconcilia y prioriza las tareas de corrección pendientes'),
    flag('status', 'boolean', 'Estado de la ejecución'),
    flag('cost', 'boolean', 'Consumo y costes registrados por agente, tarea y modelo'),
    flag(
      'transcript',
      'string',
      '--cost: reparte el gasto de una sesión de Claude Code (last o un .jsonl); solo números, en este equipo',
    ),
    flag(
      'target-url',
      'string',
      'finish: compara antes la migración con esta aplicación y solo termina si es equivalente',
    ),
    flag('source-url', 'string', 'finish: con --target-url, registra antes las respuestas del original'),
    flag('optimize', 'boolean', 'Analiza el rendimiento de un proyecto existente: línea base y tareas'),
    flag('answers', 'string', 'Respuestas de descubrimiento (autofoker-project/v1, JSON o YAML)'),
    flag('force', 'boolean', 'Sobrescribe documentos existentes (copia en .foker/backups/)'),
    flag('skip-attribution', 'boolean', 'No aplica Foker Attribution al crear el proyecto'),
    flag(
      'host',
      'string',
      'Anfitrión: claude-code|codex|opencode|antigravity|devin; human: terminal de una persona (etiqueta, sin privilegios)',
    ),
    flag('ref', 'boolean', 'claim: entrega el brief por referencia (orden `brief`) en vez de repetir su contexto'),
    flag('limit', 'string', 'Máximo de tareas listas en next (default 4)'),
    flag('message', 'string', 'finish: mensaje del commit (por defecto, el título de la tarea)'),
    flag('no-commit', 'boolean', 'finish: envía y reconcilia sin hacer el commit'),
    flag('next', 'boolean', 'finish: reclama la siguiente tarea lista'),
    flag('gate', 'boolean', 'approve-design: aprueba solo con el gate determinista (modo --full)'),
    flag('checks', 'boolean', '--audit: ejecuta también el perfil default (requiere trust)'),
    flag('reason', 'string', 'model-error: motivo'),
    flag('agent', 'string', 'usage: rol que consumió'),
    flag('item', 'string', 'usage: elemento del backlog'),
    flag('task', 'string', 'usage: task_id de Foker'),
    flag('model', 'string', 'usage: modelo del catálogo'),
    flag('input-tokens', 'string', 'usage: tokens de entrada informados por el anfitrión'),
    flag('output-tokens', 'string', 'usage: tokens de salida informados por el anfitrión'),
    flag('amount', 'string', 'usage: coste informado por el proveedor'),
    flag('currency', 'string', 'usage: moneda ISO del coste'),
    flag('cache-read-tokens', 'string', 'usage: tokens de lectura de caché informados por el anfitrión'),
    flag('cache-write-tokens', 'string', 'usage: tokens de escritura de caché informados por el anfitrión'),
    flag('event-id', 'string', 'usage: id de la petición del proveedor; un id repetido se cuenta una vez'),
    flag(
      'budget',
      'string',
      'Presupuesto de tokens de esta ejecución de Autofoker (ámbito de sesión; ver foker budget)',
    ),
    flag('tasks', 'string', 'Añade tareas desde lenguaje natural: "auth, dashboard y pruebas" (ADR-054)'),
    flag('tasks-file', 'string', 'Añade tareas desde una lista YAML/JSON (title, deps, scope, acceptance, priority)'),
    flag(
      'preview',
      'boolean',
      '--tasks/--tasks-file: muestra la lista como YAML editable sin escribir nada; exclusivo',
    ),
    flag(
      'scope',
      'string',
      '--tasks: globs de alcance por defecto, separados por comas (por defecto: módulos fuente detectados)',
    ),
    flag('objective', 'string', '--tasks: objetivo de la ejecución'),
    flag(
      'analyze',
      'boolean',
      'Reconocimiento de solo lectura del proyecto existente (lenguajes, frameworks, pruebas, git)',
    ),
    flag(
      'accept-changes',
      'boolean',
      '--resume: continúa aunque la rama o el historial hayan cambiado desde el checkpoint',
    ),
    flag('takeover', 'boolean', '--resume: toma el relevo de una ejecución cuya sesión anterior parece activa'),
    flag(
      'session',
      'string',
      'Tu id de sesión, formato ses_<ULID> (26 caracteres), tal como lo imprime --resume (o FOKER_SESSION): solo la sesión propietaria y del mismo --host puede escribir; no inventes ni compartas ids',
    ),
    flag('authorization', 'string', 'unpause: desafío item.resume firmado (foker auth challenge item.resume)'),
    flag('signature', 'string', 'unpause: firma SSHSIG del desafío'),
    flag('note', 'string', 'pause/checkpoint: nota breve'),
    flag('refs', 'string', 'decide: referencias a archivos o tareas, separadas por comas'),
    flag('supersedes', 'string', 'decide: id de la decisión que reemplaza'),
    flag(
      'legacy',
      'string',
      'Mantiene código antiguo sin migrarlo: lo analiza, y añade registrar su comportamiento y el cambio pedido',
    ),
    flag('migrate', 'string', 'Plan de migración desde lenguaje natural: "PHP a Laravel" (igual que foker migrate)'),
    flag('apply', 'boolean', 'protect: reescribe los logs locales sin redactar (originales en .foker/backups/)'),
  ],
  async run(ctx) {
    const [verb] = ctx.args;
    // Before the fence: its refusals are user-facing too.
    await applyUiLanguage(resolve(ctx.cwd));
    // --preview is exclusive: an action or any other mode never rides along (checked before any fence or state).
    if (ctx.flags['preview']) {
      const allowed = new Set(['preview', 'tasks', 'tasks-file', 'scope', 'objective', 'host', 'session']);
      const extra = [
        ...ctx.args,
        ...autofokerCommand.flags.filter((f) => !allowed.has(f.name) && ctx.flags[f.name]).map((f) => `--${f.name}`),
      ];
      if (extra.length)
        throw new FokerError('FKR-INP-001', msg('cli.tasks.previewExclusive', { extra: extra.join(' ') }));
    }
    // Commands that only read run unfenced; every other one writes under the session lease (ADR-054).
    // Same precedence as the dispatch below: any writing mode in the call makes the whole call a writer.
    // --preview with a task list only parses: it takes no fence and writes no state.
    const preview = Boolean(ctx.flags['preview']) && Boolean(text(ctx, 'tasks') || text(ctx, 'tasks-file'));
    const writes = [
      ...(preview ? [] : ['tasks', 'tasks-file']),
      'plan',
      'full',
      'design',
      'audit',
      'fix',
      'answers',
      'force',
      'optimize',
    ].some((f) => Boolean(ctx.flags[f]));
    const stateExists = existsSync(join(resolve(ctx.cwd), PATHS.state));
    const sentence = naturalRequest(ctx);
    // Continuing or checking a migration has its own locks and must work while another session is open.
    const intent = sentence ? readIntent(sentence).kind : null;
    const readOnly = sentence
      ? intent === 'continue' || intent === 'verify' || intent === 'migrate_unnamed'
      : verb !== undefined
        ? // An unknown action (a stray positional such as a trailing '.') writes nothing: it reaches the
          // input error of the dispatch instead of being fenced as a writer.
          (READ_ACTIONS as readonly string[]).includes(verb) ||
          !(ACTIONS as readonly string[]).includes(verb) ||
          (verb === 'protect' && !ctx.flags['apply']) // a dry run only reads
        : preview ||
          (!writes &&
            Boolean(
              // --resume holds its own session lock; without a run it falls through to planning (a write).
              (ctx.flags['resume'] && stateExists) ||
                ctx.flags['status'] ||
                ctx.flags['cost'] === true ||
                ctx.flags['analyze'],
            ));
    // Export boundary: data, human text, warnings and error messages leave the command redacted (ADR-054 rev. 2).
    try {
      const labelWarnings = humanLabelWarnings(ctx);
      const raw = readOnly
        ? await runAutofoker(ctx)
        : await withSessionWriter(resolve(ctx.cwd), { sessionId: sessionOf(ctx), host: host(ctx) ?? null }, () =>
            runAutofoker(ctx),
          );
      const result = labelWarnings.length ? { ...raw, warnings: [...labelWarnings, ...raw.warnings] } : raw;
      if (text(ctx, 'budget')) result.warnings.push(...(await applyRunBudget(ctx, resolve(ctx.cwd))));
      return protectDeep(result);
    } catch (error) {
      if (error instanceof FokerError) throw new FokerError(error.code, redact(error.message));
      throw error;
    }
  },
};

/** The caller's session id: --session, else FOKER_SESSION (for a terminal that exported it). */
function sessionOf(ctx: Context): string | null {
  return text(ctx, 'session') || process.env['FOKER_SESSION'] || null;
}

const READ_ACTIONS = ['next', 'brief', 'route', 'bench', 'checkpoints', 'continuity'] as const;

/** `foker autofoker "I want…"`: a request in words, not an action. Other modes keep their own meaning. */
function naturalRequest(ctx: Context): string | null {
  const words = ctx.args.join(' ');
  if (!isSentence(words) || (ACTIONS as readonly string[]).includes(ctx.args[0] ?? '')) return null;
  return MODES.some((m) => m !== 'plan' && m !== 'cost' && ctx.flags[m] === true) ? null : words;
}

async function runAutofoker(ctx: Context): Promise<Result> {
  {
    const root = resolve(ctx.cwd);
    await applyUiLanguage(root);
    const sentence = naturalRequest(ctx);
    if (sentence) {
      const { naturalCommand } = await import('./natural.js');
      return naturalCommand(ctx, sentence, (flags) =>
        runAutofoker({ ...ctx, args: [], flags: { ...ctx.flags, plan: false, ...flags } }),
      );
    }
    const [verb, id] = ctx.args;
    const chosen = MODES.filter((m) => m !== 'cost' && ctx.flags[m] === true);
    if (verb !== undefined) {
      if (!(ACTIONS as readonly string[]).includes(verb))
        throw new FokerError('FKR-INP-001', msg('cli.unknownAction', { action: verb, valid: ACTIONS.join(', ') }));
      return action(ctx, root, verb, id);
    }
    const store = new StateStore(root);
    if (text(ctx, 'legacy') || text(ctx, 'migrate')) {
      if (
        (chosen.length && !(chosen.length === 1 && chosen[0] === 'plan')) ||
        (text(ctx, 'legacy') && text(ctx, 'migrate'))
      )
        throw new FokerError('FKR-INP-001', '--legacy y --migrate no se combinan entre sí ni con otro modo');
      const { legacyCommand, planCommand } = await import('./migrate.js');
      return text(ctx, 'migrate') ? planCommand(ctx, text(ctx, 'migrate')) : legacyCommand(ctx, text(ctx, 'legacy'));
    }
    if (ctx.flags['optimize']) {
      if (chosen.length) throw new FokerError('FKR-INP-001', '--optimize no se combina con otro modo');
      return optimizeProject(ctx, root);
    }
    if (ctx.flags['analyze']) {
      const recognition = await recognizeProject(root);
      const support = recognition.technologies.map((t) => `${t.id}:${t.support}`).join(', ') || '—';
      return {
        data: recognition,
        warnings: [
          ...recognition.limitations,
          ...(recognition.tests.length > 0 ? [msg('cli.analyze.testsNotVerified')] : []),
        ].map((message) => ({ code: 'FKR-INP-001', message })),
        exitCode: 0,
        human: msg('cli.analyze', {
          cached: recognition.cached ? msg('cli.cached') : '',
          languages: recognition.languages.map((l) => `${l.name} ${l.files}`).join(', ') || '—',
          technologies: support,
          tests:
            recognition.tests
              .map((x) =>
                x.script
                  ? `${x.framework} (${msg('cli.analyze.configured')}: ${x.script})`
                  : `${x.framework} (${msg(`cli.analyze.${x.status}`)})`,
              )
              .join(', ') || '—',
          notVerified: msg('cli.analyze.notVerified'),
          workspaces: recognition.workspaces.map((w) => `${w.tool}(${w.members.length})`).join(', ') || '—',
          branch: recognition.git.branch ?? '—',
          dirty: recognition.git.dirty,
        }),
      };
    }
    if (ctx.flags['preview'] && !text(ctx, 'tasks') && !text(ctx, 'tasks-file'))
      throw new FokerError('FKR-INP-001', msg('cli.tasks.previewNone'));
    if (text(ctx, 'tasks') || text(ctx, 'tasks-file')) {
      const file = text(ctx, 'tasks-file');
      const analyzed = file ? [] : analyzeTaskText(text(ctx, 'tasks'));
      const inputs = file
        ? parseTaskFile(await readFile(await userFile(ctx, file), 'utf8'))
        : analyzed.map((t): TaskInput => ({ title: t.title }));
      if (ctx.flags['preview']) {
        if (inputs.length === 0) throw new FokerError('FKR-INP-001', msg('tasks.none'));
        const doc = new Document({ tasks: inputs });
        analyzed.forEach((t, i) => {
          const node = doc.getIn(['tasks', i], true);
          if (t.ambiguous && isNode(node)) node.commentBefore = msg('cli.tasks.ambiguousComment');
        });
        const yaml = doc.toString();
        const count = analyzed.filter((t) => t.ambiguous).length;
        return {
          data: { tasks: file ? inputs.map((t) => ({ title: t.title })) : analyzed, yaml },
          warnings: [],
          exitCode: 0,
          human: `${msg('cli.tasks.previewHeader', { count })}${yaml}`,
        };
      }
      const ambiguous = analyzed.filter((t) => t.ambiguous).map((t) => `"${t.title}"`);
      const recognition = await recognizeProject(root).catch(() => null);
      const authorized = defaultScope(ctx, recognition);
      // Narrower scopes only where the Project Map proves independence; never wider than `authorized`.
      const open = (await store.exists())
        ? (await store.load()).items.filter((i) => i.status !== 'done' && i.status !== 'cancelled')
        : [];
      const scopes = await proposeScopes(root, inputs, {
        authorized,
        occupied: open.flatMap((i) => i.scope),
      }).catch(() => []);
      const scoped = inputs.map((input, i) => {
        const proposal = scopes[i];
        return !input.scope && proposal?.parallel_safe ? { ...input, scope: proposal.scope } : input;
      });
      // Skills and verifiable criteria from the prompt engine (#21); what the person wrote wins.
      const project = await loadPromptProject(root).catch(() => null);
      const vetted = vetTaskSkills(scoped, project ? project.skills.map((s) => s.name) : null);
      const enriched = project ? enrichTaskInputs(vetted.inputs, project, getMessageLanguage()) : vetted.inputs;
      // A list in a file is already cut by the person.
      const units = project?.balanced && !file ? foldTestInputs(enriched, project.balanced.existing) : enriched;
      // Folded tests are no unit, and the unit that took them has the authorized scope.
      const shown =
        units.length === enriched.length
          ? scopes
          : scopes.flatMap((s) => {
              const unit = units.find((u) => u.title === s.title);
              if (!unit) return [];
              return unit.scope || s.basis !== 'module-match'
                ? [s]
                : [{ ...s, scope: authorized, basis: 'default' as const, reason: msg('scope.notIndependent') }];
            });
      const result = await addTasks(root, units, {
        defaultScope: authorized,
        ...(text(ctx, 'objective') ? { objective: text(ctx, 'objective') } : {}),
        ...(routingHost(ctx) ? { provider: routingHost(ctx) as string } : {}),
      });
      const warnings = await checkpointAfter(ctx, root, 'tasks.added');
      const state = await store.load();
      const next = nextItems(state, await executionLimit(ctx, root));
      return {
        data: {
          ...result,
          scopes: shown.map((s) => ({ title: s.title, scope: s.scope, basis: s.basis, reason: s.reason })),
          next: { ...next, ready: next.ready.map(publicItem) },
        },
        warnings: [
          ...result.skipped.map((s) => ({
            code: 'FKR-INP-001',
            message:
              s.reason === 'duplicate'
                ? msg('cli.tasks.duplicate', { title: s.title, of: s.duplicate_of ?? '' })
                : msg('cli.tasks.empty'),
          })),
          ...toConfirm(result.to_confirm),
          ...(vetted.dropped.length
            ? [{ code: 'FKR-INP-001', message: msg('tasks.skillsDropped', { names: vetted.dropped.join(', ') }) }]
            : []),
          ...(ambiguous.length
            ? [{ code: 'FKR-INP-001', message: msg('cli.tasks.ambiguous', { titles: ambiguous.join(', ') }) }]
            : []),
          ...warnings,
        ],
        exitCode: 0,
        human: `${result.added.map((a) => `  ${a.id} [${a.agent}] ${a.title}${a.deps.length ? ` ← ${a.deps.join(', ')}` : ''}`).join('\n') || `  ${msg('cli.tasks.noneAdded')}`}\n${msg('cli.tasks.order', { order: result.order.join(' → ') || '—' })}\n${formatNext(next)}`,
      };
    }
    if (ctx.flags['resume'] && (await store.exists())) {
      const result = await resumeRun(root, {
        host: host(ctx) ?? null,
        actor: `cli:${userInfo().username}`,
        acceptChanges: Boolean(ctx.flags['accept-changes']),
        takeover: Boolean(ctx.flags['takeover']),
        sessionId: sessionOf(ctx),
        ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
      });
      const state = await store.load();
      const next = nextItems(state, await executionLimit(ctx, root));
      const failed = result.report.checks.filter((c) => !c.ok);
      return {
        data: {
          ...result,
          mode: state.mode,
          phase: computePhase(state.items),
          reconciled: result.reconciled,
          next: { ...next, ready: next.ready.map(publicItem) },
        },
        warnings: [
          ...result.report.ignored_checkpoints.map((c) => ({
            code: 'FKR-INP-001',
            message: msg('cli.resume.ignored', { file: c.file, reason: c.reason }),
          })),
          // Logs from before data protection: reported, never rewritten without the person's --apply.
          ...((await scanUnprotected(root).then(
            (s) => s.needs_protection || s.skipped.length > 0,
            () => false,
          ))
            ? [
                {
                  code: 'FKR-INP-001',
                  message: msg('cli.resume.unprotectedLogs'),
                },
              ]
            : []),
        ],
        exitCode: result.resumed ? 0 : 6,
        human: result.resumed
          ? `${host(ctx) === HUMAN_SESSION_KIND ? humanResumeText(result.session_id, state) : ''}${result.handoff?.text ?? ''}\n${msg('cli.resume.saved', { tokens: result.handoff?.tokens ?? 0, ms: result.elapsed_ms, path: PATHS.handoff })}\n`
          : `${msg('cli.resume.needsDecision', { status: result.report.status, checkpoint: result.checkpoint ?? '—' })}\n${failed.map((c) => `  ✗ ${c.name}: ${c.detail}`).join('\n')}\n${result.report.decisions_needed.map((d) => `  → ${d}`).join('\n')}\n`,
      };
    }
    if (ctx.flags['status']) {
      const status = await runStatus(root);
      return {
        data: status,
        warnings: [],
        exitCode: 0,
        human: `${msg('status.summary', { mode: status.mode, phase: status.phase, progress: status.progress })}\n${status.ready.map((r) => `  ${msg('status.ready', { id: r.id, agent: r.agent, tier: r.tier, title: r.title })}`).join('\n')}\n`,
      };
    }
    if (ctx.flags['cost'] === true && text(ctx, 'transcript')) {
      const report = await diagnoseCost(await findTranscript(root, text(ctx, 'transcript')));
      const usd = (n: number | null) => (n === null ? 'UNKNOWN' : `${n.toFixed(3)} USD`);
      const changed = report.sessions.filter((s) => s.substituted);
      const mode = await findMigration(root).then(
        (f) => f.migration.plan.execution?.mode ?? null,
        () => null,
      );
      // Experimental and only for information: a session over it is not a failure (ADR-074).
      const budget = mode
        ? { mode, administrative_percent_limit: OVERHEAD_BUDGET_PERCENT[mode], experimental: true }
        : null;
      return {
        data: { ...report, budget },
        compact: {
          usd: report.usd,
          administrative_percent: report.administrative_percent,
          budget,
          tokens: report.tokens,
          by_group: Object.fromEntries(Object.entries(report.by_group).map(([k, c]) => [k, c.percent])),
          sessions: report.sessions.map((s) => `${s.agent} ${s.models.join('+')} ${s.calls} calls ${usd(s.usd)}`),
          by_category: Object.fromEntries(Object.entries(report.by_category).map(([k, c]) => [k, c?.percent])),
          delegations: report.delegations,
          repeated_reads: report.repeated_reads,
          repeated_checks: report.repeated_checks,
          failed_calls: report.failed_calls,
          compactions: report.compactions,
        },
        warnings: changed.map((s) => ({
          code: 'FKR-INP-001',
          message: `${s.agent}: se pidió ${s.requested} y se ejecutó ${s.models.join(', ')}`,
        })),
        exitCode: 0,
        human: `${[
          `${usd(report.usd)} a precio de catálogo (los tokens son exactos; el reparto por categoría es una estimación)`,
          ...report.sessions.map(
            (s) =>
              `  ${s.agent}: ${s.models.join(', ')} · pedido ${s.requested ?? '—'} · ${s.calls} llamadas · contexto máximo ${s.peak_context} · ${usd(s.usd)}`,
          ),
          ...Object.entries(report.by_category).map(
            ([k, c]) => `  ${String(c?.percent).padStart(5)} % ${k} (${c?.tokens} tokens)`,
          ),
          `Tokens: ${report.tokens.total}, de los que el ${report.tokens.cache_read_percent} % son lecturas de caché, mucho más baratas: los tokens no son el coste`,
          `Por grupo: ${Object.entries(report.by_group)
            .map(([k, c]) => `${k} ${c.percent ?? 'UNKNOWN'} %`)
            .join(' · ')}`,
          ...(budget
            ? [
                `Límite experimental de trabajo administrativo en modo ${mode}: ${budget.administrative_percent_limit} %`,
              ]
            : []),
          `Trabajo administrativo: ${report.administrative_percent ?? 'UNKNOWN'} % · delegaciones ${report.delegations} · lecturas repetidas ${report.repeated_reads} · comprobaciones repetidas ${report.repeated_checks} · llamadas fallidas ${report.failed_calls} · compactaciones ${report.compactions}`,
        ].join('\n')}\n`,
      };
    }
    if (ctx.flags['cost'] === true) {
      const report = await costReport(root, await loadModels(root));
      return {
        data: report,
        warnings: [],
        exitCode: 0,
        human: `${report.total.calls} registros · ${report.total.input_tokens}+${report.total.output_tokens} tokens · coste proveedor ${report.provider_cost} · estimado ${report.estimated_cost}\n`,
      };
    }
    if (ctx.flags['audit']) {
      if (!(await store.exists())) throw new FokerError('FKR-INP-001', 'No hay ejecución: usa foker autofoker --plan');
      const report = await audit(root, {
        checks: Boolean(ctx.flags['checks']),
        ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
      });
      return {
        data: report,
        warnings: [
          ...report.skipped.map((s) => ({ code: 'FKR-INP-001', message: `Control omitido: ${s}` })),
          ...(await checkpointAfter(ctx, root, 'validation')),
        ],
        exitCode: report.blocking ? 1 : 0,
        human: `Auditoría: ${report.findings.length} hallazgos (${report.blocking} critical/high). Nuevas: ${report.created.join(', ') || '—'}. Resueltas: ${report.resolved.join(', ') || '—'}. Reabiertas: ${report.reopened.join(', ') || '—'}.\n`,
      };
    }
    if (ctx.flags['design']) {
      const target = specTarget(root, await projectName(root), false);
      const project = await loadProject(root, target);
      const files = prototypeFiles(project);
      const conflicts: string[] = [];
      for (const f of files) {
        const current = await readInside(root, f.path);
        if (current !== undefined && current !== f.content) conflicts.push(f.path);
      }
      const write = conflicts.length === 0 || Boolean(ctx.flags['force']);
      if (write && !ctx.flags['dry-run'])
        await writeSpec(
          root,
          files.map((f) => ({ ...f, conflict: conflicts.includes(f.path) })),
        );
      const gate = await designGate(root, project);
      return {
        data: { written: write, conflicts, gate },
        warnings: write
          ? []
          : [
              {
                code: 'FKR-INP-001',
                message: 'El prototipo tiene cambios del diseñador; usa --force para regenerarlo.',
              },
            ],
        exitCode: gate.pass ? 0 : 1,
        human: `${gate.checks.map((c) => `${c.pass ? '✓' : '✗'} ${c.name}: ${c.detail}`).join('\n')}\n`,
      };
    }
    const mode: Mode = ctx.flags['full'] ? 'full' : ctx.flags['plan'] ? 'plan' : 'guided';
    const exists = await store.exists();
    if (ctx.flags['plan'] || !exists || (ctx.flags['answers'] && !ctx.flags['resume'])) {
      const planned = await plan(ctx, root, mode);
      if (planned.exitCode !== 0 || mode === 'plan') return planned;
    } else if (chosen.includes('full')) {
      await store.update((state) => {
        state.mode = 'full';
      });
    }
    const reconciled = await reconcile(root, ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {});
    const state = await store.load();
    const fixOnly = Boolean(ctx.flags['fix']);
    const ckWarnings = reconciled.changes.length ? await checkpointAfter(ctx, root, 'state.changed') : [];
    const next = nextItems(
      fixOnly
        ? {
            ...state,
            items: state.items.map((i) =>
              i.origin === 'audit' || i.status !== 'pending' ? i : { ...i, status: 'cancelled' as const },
            ),
          }
        : state,
      await executionLimit(ctx, root),
    );
    return {
      data: { mode: state.mode, phase: computePhase(state.items), reconciled: reconciled.changes, next },
      warnings: ckWarnings,
      exitCode: 0,
      human: formatNext(next),
    };
  }
}

/**
 * `--optimize` (ADR-059): analysis of an existing project, baseline and one task per area. It runs no
 * project command: measures need `foker optimize --measure` and trust.
 */
async function optimizeProject(ctx: Context, root: string): Promise<Result> {
  const language = await applyUiLanguage(root);
  const report = await runPerformance(root, { language });
  const previous = await loadBaseline(root, language);
  if (ctx.flags['dry-run']) {
    const tasks = performanceTasks(report);
    return {
      data: { dryRun: true, report, tasks },
      warnings: [],
      exitCode: 0,
      human: `${renderPerformance(report)}\n`,
    };
  }
  if (!previous) await saveBaseline(root, report);
  const tasks = await addPerformanceTasks(root, report);
  const warnings = [
    ...toConfirm(tasks?.to_confirm),
    ...(tasks?.added.length ? await checkpointAfter(ctx, root, 'tasks.added') : []),
  ];
  return {
    data: { report, tasks, baseline: previous ? 'kept' : 'saved' },
    warnings,
    exitCode: 0,
    human: `${renderPerformance(report)}\n${msg('optimize.tasks', { ids: tasks?.added.map((t) => t.id).join(', ') || '—' })}\n`,
  };
}

/**
 * `/autofoker --budget N`: limit of the run scope (ADR-055). A first limit or a lower one is set
 * directly; raising an existing one needs a person (interactive confirmation). An `observe` ledger
 * becomes `strict` so the run really stops at the budget; `off` is the person's choice and stays.
 */
async function applyRunBudget(ctx: Context, root: string): Promise<{ code: string; message: string }[]> {
  const raw = text(ctx, 'budget');
  if (!/^\d{1,12}$/.test(raw) || Number(raw) < 1)
    throw new FokerError('FKR-INP-001', '--budget debe ser un entero positivo de tokens');
  const store = new StateStore(root);
  if (!(await store.exists())) return [{ code: 'BUDGET', message: '--budget: no Autofoker run yet; nothing to limit' }];
  const scope = `session:${runBudgetScope(await store.load())}`;
  const { ledger } = await openBudget(root);
  const actor = `cli:${userInfo().username}`;
  const limit = { tokens: Number(raw) };
  try {
    await ledger.setLimit(scope, limit, { human: false, actor });
  } catch (error) {
    if (!(error instanceof FokerError) || error.code !== 'FKR-BUD-003') throw error;
    const human =
      !ctx.nonInteractive &&
      !!ctx.confirm &&
      (await ctx.confirm(`Raise the run budget (${scope}) to ${raw} tokens? [y/N] `));
    if (!human) throw error;
    await ledger.setLimit(scope, limit, { human: true, actor });
  }
  const { state } = await ledger.snapshot();
  const warnings = [{ code: 'BUDGET', message: `Run budget ${raw} tokens on ${scope}` }];
  if (state.mode === 'observe') {
    await ledger.configure({ mode: 'strict' }, { human: false, actor });
    warnings.push({
      code: 'BUDGET',
      message: 'Budget mode observe → strict for this project (foker budget set --mode to change)',
    });
  } else if (state.mode === 'off')
    warnings.push({ code: 'BUDGET', message: 'Budget is off: the limit is recorded but not applied' });
  return warnings;
}
