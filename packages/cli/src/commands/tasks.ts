import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { FokerError } from '@foker/core';
import {
  assertProfileExists,
  assertUnprotectedScope,
  type Capability,
  deliveryProblems,
  discoverCapabilities,
  type HumanOptions,
  interactionLanguage,
  loadConfig,
  openEngine,
  originReason,
  projectBaseline,
  recoverRepository,
  submitTask,
  TaskStore,
  trustPreflightNotice,
  validateProfile,
  verifyCommit,
  verifyDelivery,
  verifyTask,
} from '@foker/engine';
import type { ProjectMap, TaskRecord } from '@foker/schemas';
import { type Command, type Context, flag, type Result } from '../types.js';
import { decisionOrigin, signedAuthorization } from './decision-origin.js';
import { formatValidation } from './report.js';

const list = (value: boolean | string | string[] | undefined) =>
  String(value ?? '')
    .split(',')
    .filter(Boolean);
const exit = (state: string) =>
  ['REJECTED', 'FAILED', 'fail'].includes(state)
    ? 1
    : ['AWAITING_APPROVAL', 'VALIDATED', 'APPROVED', 'BLOCKED', 'blocked'].includes(state)
      ? 6
      : 0;
const TASK_DESCRIPTIONS: Record<string, string> = {
  begin: 'Abre una tarea con su alcance: foker task begin "objetivo" --scope \'src/**\'',
  submit: 'Envía la tarea a validación (gates y checks del perfil)',
  status: 'Estado de una tarea (o de todas, sin id)',
  list: 'Lista las tareas del proyecto',
  approve: 'Aprueba una tarea que espera intervención humana',
  reject: 'Rechaza una tarea que espera intervención humana',
  unblock: 'Desbloquea una tarea (admite --scope para fijar el nuevo alcance)',
  cancel: 'Cancela una tarea abierta',
  verify: 'Reejecuta la validación y la compara con la última evidencia sin modificar la tarea',
  commit: 'Commit verificado del árbol validado (exige --message; sin push ni merge)',
};
interface TaskView {
  task_id?: string;
  state?: string;
  description?: string;
  attempt?: number;
  max_attempts?: number;
  scope?: { paths?: string[] };
  next_action?: unknown;
}
/** Siguiente paso típico por estado (la salida --json conserva el registro completo). */
const NEXT: Record<string, (id: string) => string> = {
  RUNNING: (id) => `foker task submit ${id}`,
  REJECTED: (id) => `corrige y foker task submit ${id}`,
  AWAITING_APPROVAL: (id) => `una persona: foker task approve ${id}`,
  BLOCKED: (id) => `una persona: foker task unblock ${id}`,
  VALIDATED: (id) => `foker task commit ${id} --message "MENSAJE"`,
  APPROVED: (id) => `foker task commit ${id} --message "MENSAJE"`,
};
/** Resumen humano de una tarea o lista de tareas: una línea por tarea en vez del JSON completo. */
export function formatTask(data: unknown): string {
  const one = (t: TaskView) =>
    `${t.task_id}  ${String(t.state).padEnd(17)} ${t.attempt ?? '-'}/${t.max_attempts ?? '-'}  ${t.description ?? ''}`;
  if (Array.isArray(data)) {
    const tasks = data as TaskView[];
    if (!tasks.length) return 'Sin tareas. Abre una con: foker task begin "objetivo" --scope \'src/**\'\n';
    return `${['ID'.padEnd(30), 'ESTADO'.padEnd(17), 'INT  DESCRIPCIÓN'].join('  ')}\n${tasks.map(one).join('\n')}\n`;
  }
  const t = data as TaskView | null;
  if (!t || typeof t !== 'object' || !t.task_id || !t.state) return `${JSON.stringify(data, null, 2)}\n`;
  const lines = [one(t)];
  if (t.scope?.paths?.length) lines.push(`  alcance: ${t.scope.paths.join(', ')}`);
  if (NEXT[t.state]) lines.push(`  siguiente: ${NEXT[t.state]?.(t.task_id)}`);
  else if (typeof t.next_action === 'string' && t.next_action) lines.push(`  siguiente: ${t.next_action}`);
  lines.push('  detalle: añade --json');
  return `${lines.join('\n')}\n`;
}
const HUMAN_REQUIRED =
  'Acción humana: confirma en un terminal (L1, solo sin registro de autorización) o aporta --authorization y --signature (L2)\n';
/**
 * Prueba aportada por el punto de entrada. Con firma: L2, se verifica en TaskStore (no hace falta TTY). Sin
 * firma: confirmación por TTY, registrada como L1 declarativo; en modo enforced TaskStore la rechaza.
 */
async function humanOptions(ctx: Context, question: string): Promise<HumanOptions | null> {
  const authorization = await signedAuthorization(ctx);
  if (authorization) return { authorization };
  if (ctx.nonInteractive || !ctx.confirm) return null;
  if (!(await ctx.confirm(question))) return null;
  return { assurance: 'L1' };
}
const options = (ctx: Context) => ({
  ...(ctx.trustBaseDir ? { trustBaseDir: ctx.trustBaseDir } : {}),
  ...(ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {}),
});
/** `foker validate --delivery`: can a person install and start the last commit with what the project says? (ADR-080) */
async function checkDelivery(ctx: Context): Promise<Result> {
  const broken = await deliveryProblems(ctx.cwd);
  const tried = await verifyDelivery(ctx.cwd, options(ctx));
  // A documented command that cannot work is a failure even when the product started another way.
  const state = broken.length ? 'FAILED' : tried.state;
  return {
    data: { ...tried, state, broken },
    warnings: [],
    human: `${[
      `delivery: ${state}${tried.reused ? ' (mismo commit: no se repite)' : ''}`,
      ...(tried.reason ? [`  ${tried.reason}`] : []),
      ...tried.steps.map((s) => `  ${s.ok ? '✓' : '✗'} ${s.step}${s.detail ? `: ${s.detail}` : ''}`),
      ...broken.map((b) => `  ✗ ${b.command} (${b.file}): falta ${b.expected}`),
    ].join('\n')}\n`,
    exitCode: state === 'VERIFIED' ? 0 : state === 'FAILED' ? 1 : 6,
  };
}
export const validateCommand: Command = {
  name: 'validate',
  description: 'Ejecuta checks',
  maxArgs: 0,
  flags: [
    flag('profile', 'string', 'Perfil (default)'),
    flag('checks', 'string', 'Lista de checks'),
    flag('packages', 'string', 'Lista de paquetes'),
    flag('changed', 'boolean', 'Solo cambios'),
    flag('discover', 'boolean', 'Qué puede validar este proyecto y qué falta, sin ejecutar nada'),
    flag(
      'delivery',
      'boolean',
      'Instala y arranca el último commit en una carpeta vacía (`delivery` en la configuración)',
    ),
  ],
  async run(ctx) {
    if (ctx.flags['delivery']) return checkDelivery(ctx);
    if (ctx.flags['discover']) {
      const loaded = await loadConfig(ctx.cwd, ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {});
      const capabilities = await discoverCapabilities(ctx.cwd, loaded.config.validation.checks);
      const row = (c: Capability) =>
        `  ${c.state.padEnd(17)} ${c.check.padEnd(12)} ${c.by.join(', ') || c.reason}${c.proposal ? `\n${' '.repeat(33)}${c.check}: { run: ${JSON.stringify(c.proposal.run)}${c.proposal.cwd ? `, cwd: ${JSON.stringify(c.proposal.cwd)}` : ''} }` : ''}`;
      return { data: { capabilities }, warnings: [], exitCode: 0, human: `${capabilities.map(row).join('\n')}\n` };
    }
    const data = await validateProfile(ctx.cwd, {
      ...options(ctx),
      profile: String(ctx.flags['profile'] || 'default'),
      ...(ctx.flags['checks'] ? { checks: list(ctx.flags['checks']) } : {}),
      ...(ctx.flags['packages'] ? { packages: list(ctx.flags['packages']) } : {}),
      changed: Boolean(ctx.flags['changed']),
    });
    return {
      data,
      warnings: [],
      exitCode: exit(data.status),
      human: formatValidation(String(ctx.flags['label'] || 'validate'), data),
    };
  },
};
const flags = [
  flag('scope', 'string[]', 'Ámbito (repetible)'),
  flag('profile', 'string', 'Perfil'),
  flag('skill', 'string', 'Skill'),
  flag('reason', 'string', 'Razón'),
  flag('summary', 'string', 'Resumen del intento'),
  flag('isolation', 'string', 'submit: in_place o snapshot (por defecto validation.isolation.mode o in_place)'),
  flag('authorization', 'string', 'approve/reject/unblock: desafío foker.authz/1 firmado (foker auth challenge)'),
  flag('signature', 'string', 'approve/reject/unblock: firma SSHSIG del desafío (.sig)'),
  flag('commit', 'boolean', 'begin: la tarea termina con un commit verificado (VALIDATED/APPROVED → task commit)'),
  flag('message', 'string', 'commit: mensaje del commit (se añaden los trailers Foker-Task/Attempt/Evidence)'),
  flag(
    'ack-hooks',
    'boolean',
    'commit: reconoce que los hooks de commit presentes no se ejecutan (queda en la attestation)',
  ),
];
export const taskCommands: Command[] = [
  'begin',
  'submit',
  'status',
  'list',
  'approve',
  'reject',
  'unblock',
  'cancel',
  'verify',
  'commit',
].map((action) => ({
  name: `task ${action}`,
  description: TASK_DESCRIPTIONS[action] ?? `Tareas: ${action}`,
  flags,
  maxArgs: action === 'list' ? 0 : 1,
  async run(ctx) {
    const store = new TaskStore(ctx.cwd, { actor: `cli:${userInfo().username}` });
    const id = ctx.args[0];
    if (!id && !['list', 'status'].includes(action)) throw new FokerError('FKR-INP-001', 'Falta descripción o task_id');
    let data: unknown;
    let code = 0;
    const warnings: { code: string; message: string }[] = [];
    const scope = ctx.flags['scope'] as [string, ...string[]];
    if (['approve', 'reject', 'unblock'].includes(action)) {
      // FTIE-3: --ci y CI=true ya no sustituyen una autorización humana (ADR-048, decisión 6).
      const actor = `cli:${userInfo().username}`;
      const reason = ctx.flags['reason'] ? String(ctx.flags['reason']) : undefined;
      const human = await humanOptions(ctx, `¿Confirmar ${action} ${id}? [s/N] `);
      if (!human) return { data: null, warnings: [], exitCode: 6, human: HUMAN_REQUIRED };
      const authorized = new TaskStore(ctx.cwd, {
        actor,
        ...(ctx.trustBaseDir ? { authzBaseDir: ctx.trustBaseDir } : {}),
        ...(ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {}),
      });
      data =
        action === 'approve'
          ? await authorized.approve(id as string, actor, reason, human)
          : action === 'reject'
            ? await authorized.reject(id as string, actor, reason, human)
            : await authorized.unblock(id as string, actor, reason, scope.length ? { paths: scope } : undefined, human);
      code = action === 'reject' ? 1 : exit((data as { state: string }).state);
    } else if (action === 'begin') {
      const loaded = await loadConfig(ctx.cwd, ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {});
      const engine = await openEngine(ctx.cwd, { ...loaded.mapConfig, readOnly: true });
      await engine.refresh();
      const project = JSON.parse(await engine.exportMapJson()) as ProjectMap;
      assertUnprotectedScope(
        scope,
        loaded.policy.protected_paths,
        project.files.map((f) => f.id),
      );
      assertProfileExists(loaded.config, String(ctx.flags['profile'] || 'default'));
      data = await new TaskStore(ctx.cwd, {
        actor: `cli:${userInfo().username}`,
        maxActive: loaded.policy.tasks.max_active ?? 5,
        ...options(ctx),
      }).begin(
        {
          description: id as string,
          scope: { paths: scope },
          profile: String(ctx.flags['profile'] || 'default'),
          ...(ctx.flags['skill'] ? { skill: String(ctx.flags['skill']) } : {}),
          max_attempts: loaded.policy.tasks.max_attempts_default ?? 3,
        },
        undefined,
        { commit_required: Boolean(ctx.flags['commit']) },
      );
      // ADR-049: misma proyección que MCP; la lista completa sigue en `task status ID`.
      // FKR-POL-010 preflight: read-only, never blocks and never grants. The text is shown while a person must act.
      const preflight = await trustPreflightNotice(ctx.cwd, {
        ...options(ctx),
        language: (await interactionLanguage(ctx.cwd, loaded.config)) ?? 'es',
      });
      if (preflight.notice) warnings.push({ code: 'FKR-POL-010', message: preflight.notice });
      data = {
        ...(data as TaskRecord),
        baseline: projectBaseline((data as TaskRecord).baseline),
        trust_preflight: preflight,
      };
    } else if (action === 'submit') {
      const isolation = ctx.flags['isolation'] ? String(ctx.flags['isolation']) : undefined;
      if (isolation !== undefined && isolation !== 'in_place' && isolation !== 'snapshot')
        throw new FokerError('FKR-INP-001', '--isolation admite in_place o snapshot');
      data = await submitTask(ctx.cwd, id as string, {
        ...options(ctx),
        ...(isolation ? { mode: isolation } : {}),
        ...(ctx.flags['summary'] ? { summary: String(ctx.flags['summary']) } : {}),
      });
      code = exit((data as { state: string }).state);
    } else if (action === 'verify') {
      const verified = await verifyTask(ctx.cwd, id as string, options(ctx));
      data = verified;
      code = verified.matches && verified.submitted ? exit(verified.submitted.result) : 1;
    } else if (action === 'commit') {
      // FTIE-4: commit verificado del árbol validado (o aprobado). Sin push, sin merge, sin reescribir historial.
      if (!ctx.flags['message']) throw new FokerError('FKR-INP-001', 'task commit exige --message');
      const out = await new TaskStore(ctx.cwd, {
        actor: `cli:${userInfo().username}`,
        ...(ctx.trustBaseDir ? { authzBaseDir: ctx.trustBaseDir } : {}),
        ...(ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {}),
      }).commit(id as string, {
        message: String(ctx.flags['message']),
        hooks: ctx.flags['ack-hooks'] ? 'acknowledge' : 'reject',
      });
      data = {
        task_id: out.task.task_id,
        state: out.task.state,
        commit: out.commit.commit,
        ref: out.commit.ref,
        parent: out.commit.parent,
        tree: out.commit.tree,
        recovered: out.commit.recovered,
        attestation_ref: out.commit.attestation_ref,
        attestation_digest: out.commit.attestation.attestation_digest,
        level: out.commit.attestation.level,
      };
    } else if (action === 'cancel') {
      const origin = await decisionOrigin(ctx, `¿Registrar la cancelación de ${id} como decisión tuya? [s/N] `);
      data = await store.cancel(id as string, originReason('cancel', origin));
    } else {
      data = id ? await store.get(id) : await store.list();
      if (id) code = exit((data as { state: string }).state);
    }
    return { data, warnings, exitCode: code, human: formatTask(data) };
  },
}));

/** FTIE-4 · verificador independiente: no consulta TaskStore; con --require, un commit sin attestation falla. */
export const recoverCommand: Command = {
  name: 'recover',
  description:
    'Recupera transacciones interrumpidas (journal de tareas, commits publicados, consumos de autorización) sin conceder permisos',
  flags: [],
  maxArgs: 0,
  async run(ctx) {
    const root = resolve(ctx.cwd);
    const data = await recoverRepository(root, new TaskStore(root, { actor: 'foker' }), {
      dryRun: Boolean(ctx.flags['dry-run']),
    });
    const changed = [
      ...data.tasks
        .filter((t) => t.journal !== 'none' || t.commit !== 'none')
        .map((t) => `  ${t.task_id}: journal=${t.journal} commit=${t.commit} → ${t.state}`),
      ...data.authorizations.map(
        (a) => `  autorización ${a.challenge_digest.slice(0, 19)}… ${a.operation}: ${a.result}`,
      ),
      ...data.orphan_attestations.map((o) => `  attestation sin commit publicado: ${o.commit} (${o.task_id ?? '?'})`),
      ...data.human_required.map((h) => `  intervención humana: ${h}`),
    ];
    return {
      data,
      warnings: [],
      exitCode: data.human_required.length ? 6 : 0,
      human: `recover${data.dry_run ? ' (dry-run)' : ''}: ${data.tasks.length} tareas${changed.length ? `\n${changed.join('\n')}` : ', nada pendiente'}\n`,
    };
  },
};

export const commitVerifyCommand: Command = {
  name: 'commit verify',
  description: 'Verifica la attestation Foker de un commit (refs/notes/foker-attest)',
  flags: [
    flag(
      'require',
      'boolean',
      'Exige garantías demostrables: sin attestation, failed o indeterminate → salida 1 (CI, ramas protegidas)',
    ),
    flag('signed', 'boolean', 'Exige además una autorización L2 verificada (assurance signed)'),
  ],
  maxArgs: 1,
  async run(ctx) {
    const require = Boolean(ctx.flags['require']);
    const data = await verifyCommit(ctx.cwd, ctx.args[0] ?? 'HEAD', {
      require,
      ...(ctx.flags['signed'] ? { minAssurance: 'signed' as const } : {}),
    });
    const auth = data.authorization;
    const lines = [
      `${data.status} ${data.commit}${data.task_id ? ` (${data.task_id}#${data.attempt}, nivel ${data.level}, ${data.assurance})` : ''}`,
      ...(auth
        ? [
            `  autorización: ${auth.required}; firma ${auth.signature}; identidad ${auth.identity}; histórico ${auth.historical}`,
          ]
        : []),
      ...data.checks.map((c) => `  ${c.status.padEnd(12)} ${c.name}${c.detail ? `: ${c.detail}` : ''}`),
    ];
    // FTIE-6: indeterminate (garantía obligatoria no demostrable) solo falla con --require; failed siempre.
    const exitCode = data.status === 'failed' || (require && data.status !== 'verified') ? 1 : 0;
    return { data, warnings: [], exitCode, human: `${lines.join('\n')}\n` };
  },
};
