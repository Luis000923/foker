/**
 * Issue #24 (ADR-051) · CLI del motor de resolución, de las preautorizaciones y del entorno seguro.
 */
import { readFile, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { FokerError } from '@foker/core';
import {
  type Diagnosis,
  describeEnv,
  diagnoseTask,
  GRANT_CATEGORIES,
  type GrantCategory,
  GrantStore,
  loadConfig,
  renderSafeEnv,
  resolveAuthz,
  resolveTask,
} from '@foker/engine';

import { type Command, type Context, flag } from '../types.js';

const configPath = (ctx: Context) => (ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {});
const resolveOptions = (ctx: Context) => ({
  ...(ctx.trustBaseDir ? { grantsBaseDir: ctx.trustBaseDir, authzBaseDir: ctx.trustBaseDir } : {}),
  ...configPath(ctx),
});
const list = (value: boolean | string | string[] | undefined) =>
  (Array.isArray(value) ? value : String(value ?? '').split(',')).map((v) => v.trim()).filter(Boolean);

export function formatDiagnosis(d: Diagnosis): string {
  const lines = [`${d.task_id} · ${d.state} · resolución: ${d.resolution} (${d.reason})`];
  for (const b of d.blockers)
    lines.push(`  - [${b.risk}/${b.authority}] ${b.kind}${b.file ? ` ${b.file}` : ''}: ${b.action}`);
  for (const g of d.ignored_grants) lines.push(`  · preautorización ${g.id} no aplicable: ${g.reason}`);
  if (d.command) lines.push(`Siguiente: ${d.command}`);
  return `${lines.join('\n')}\n`;
}

/** Duración `30m`, `12h`, `7d`. */
function duration(value: string): number {
  const m = /^(\d+)([mhd])$/.exec(value.trim());
  if (!m) throw new FokerError('FKR-INP-001', '--ttl admite <n>m, <n>h o <n>d (máximo 30d)');
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd'];
}

const diagnoseCommand: Command = {
  name: 'task diagnose',
  description: 'Diagnostica por qué una tarea está bloqueada y quién puede resolverlo (local, sin IA)',
  flags: [],
  maxArgs: 1,
  async run(ctx) {
    const id = ctx.args[0];
    if (!id) throw new FokerError('FKR-INP-001', 'Falta task_id');
    const d = await diagnoseTask(ctx.cwd, id, resolveOptions(ctx));
    return { data: d, warnings: [], exitCode: d.resolution === 'human' ? 6 : 0, human: formatDiagnosis(d) };
  },
};

const resolveCommand: Command = {
  name: 'task resolve',
  description:
    'Aplica las preautorizaciones vigentes a una tarea que espera aprobación; si no bastan, conserva el bloqueo',
  flags: [],
  maxArgs: 1,
  async run(ctx) {
    const id = ctx.args[0];
    if (!id) throw new FokerError('FKR-INP-001', 'Falta task_id');
    const r = await resolveTask(ctx.cwd, id, resolveOptions(ctx));
    const human =
      r.record.outcome === 'auto_approved'
        ? `${id}: aprobada por ${r.record.grants.join(', ')} → ${r.task.state}\n`
        : formatDiagnosis(r.diagnosis);
    return {
      data: { record: r.record, diagnosis: r.diagnosis, state: r.task.state },
      warnings: [],
      exitCode: r.record.outcome === 'auto_approved' ? 0 : 6,
      human,
    };
  },
};

const grantCommand: Command = {
  name: 'approvals grant',
  description:
    'Preautoriza (persona, TTY) cambios repetitivos de bajo riesgo: --category dependency_change|approval_path --paths … --ttl 7d --reason …',
  flags: [
    flag('category', 'string', `Categorías separadas por comas: ${GRANT_CATEGORIES.join(', ')}`),
    flag('paths', 'string', 'Globs autorizados, separados por comas (no se admiten rutas protegidas ni de secretos)'),
    flag('ttl', 'string', 'Caducidad: <n>m, <n>h o <n>d (máximo 30d)'),
    flag('max-uses', 'string', 'Número máximo de aprobaciones automáticas (opcional)'),
    flag('reason', 'string', 'Motivo (queda en el ledger de cada aprobación automática)'),
  ],
  maxArgs: 0,
  async run(ctx) {
    const loaded = await loadConfig(ctx.cwd, configPath(ctx));
    const mode = await resolveAuthz(ctx.cwd, {
      ...(ctx.trustBaseDir ? { baseDir: ctx.trustBaseDir } : {}),
      ...configPath(ctx),
    });
    if (mode.mode === 'enforced')
      throw new FokerError(
        'FKR-POL-010',
        'Con registro de autorización activo, cada aprobación exige un desafío firmado: las preautorizaciones no se aplican (ADR-051)',
      );
    const categories = list(ctx.flags['category']) as GrantCategory[];
    const paths = list(ctx.flags['paths']);
    const ttlMs = duration(String(ctx.flags['ttl'] || '7d'));
    const maxUses = ctx.flags['max-uses'] ? Number(ctx.flags['max-uses']) : null;
    const reason = String(ctx.flags['reason'] ?? '');
    const question = `¿Preautorizar ${categories.join(',')} en ${paths.join(', ')} durante ${String(ctx.flags['ttl'] || '7d')}? [s/N] `;
    if (ctx.nonInteractive || !ctx.confirm || !(await ctx.confirm(question)))
      return {
        data: null,
        warnings: [],
        exitCode: 6,
        human: 'Acción humana: una preautorización se confirma en un terminal (nunca por MCP ni --non-interactive)\n',
      };
    const grant = await new GrantStore(ctx.trustBaseDir).create({
      root: ctx.cwd,
      categories,
      paths,
      reason,
      ttlMs,
      maxUses,
      createdBy: `cli:${userInfo().username}`,
      policy: loaded.policy,
      origin: 'cli',
    });
    return { data: grant, warnings: [], exitCode: 0, human: `${grant.id} vigente hasta ${grant.expires_at}\n` };
  },
};

const listGrantsCommand: Command = {
  name: 'approvals list',
  description: 'Lista las preautorizaciones del repositorio',
  flags: [],
  maxArgs: 0,
  async run(ctx) {
    const grants = await new GrantStore(ctx.trustBaseDir).forRepo(ctx.cwd);
    const human = grants.length
      ? grants
          .map(
            (g) =>
              `${g.id} ${g.categories.join(',')} ${g.paths.join(',')} hasta ${g.expires_at} usos ${g.uses}${g.max_uses === null ? '' : `/${g.max_uses}`}${g.revoked_at ? ' (revocada)' : ''}`,
          )
          .join('\n')
          .concat('\n')
      : 'Sin preautorizaciones\n';
    return { data: grants, warnings: [], exitCode: 0, human };
  },
};

const revokeGrantCommand: Command = {
  name: 'approvals revoke',
  description: 'Revoca una preautorización (efecto inmediato)',
  flags: [],
  maxArgs: 1,
  async run(ctx) {
    const id = ctx.args[0];
    if (!id) throw new FokerError('FKR-INP-001', 'Falta el id de la preautorización');
    const grant = await new GrantStore(ctx.trustBaseDir).revoke(id);
    return { data: grant, warnings: [], exitCode: 0, human: `${grant.id} revocada\n` };
  },
};

/**
 * Lee un archivo de entorno solo si su ruta real (enlaces simbólicos resueltos) queda dentro de la raíz real
 * del proyecto. Ausente → null. Un enlace que apunta fuera se rechaza sin leerlo.
 */
async function readInside(root: string, file: string): Promise<string | null> {
  const outside = () => new FokerError('FKR-INP-001', `--file/--example deben estar dentro del proyecto: ${file}`);
  const lexical = resolve(root, file);
  const lexRel = relative(resolve(root), lexical);
  if (!lexRel || lexRel === '..' || lexRel.startsWith(`..${sep}`) || isAbsolute(lexRel)) throw outside();
  let real: string;
  try {
    real = await realpath(lexical);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new FokerError('FKR-INP-001', `No se puede leer ${file}`);
  }
  const realRel = relative(await realpath(root), real);
  if (!realRel || realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) throw outside();
  try {
    return await readFile(real, 'utf8');
  } catch {
    throw new FokerError('FKR-INP-001', `No se puede leer ${file}`);
  }
}

const envCommand: Command = {
  name: 'env describe',
  description:
    'Vista segura del entorno: nombres, tipo, formato y propósito; los secretos salen como __FOKER_SECRET_<NOMBRE>__',
  flags: [
    flag('file', 'string', 'Archivo de entorno (por defecto .env); solo se lee'),
    flag('example', 'string', 'Archivo de ejemplo/esquema (por defecto .env.example)'),
  ],
  maxArgs: 0,
  async run(ctx) {
    const env = await readInside(ctx.cwd, String(ctx.flags['file'] || '.env'));
    const example = await readInside(ctx.cwd, String(ctx.flags['example'] || '.env.example'));
    if (env === null && example === null)
      throw new FokerError('FKR-INP-001', 'No hay archivo de entorno ni de ejemplo que describir');
    const entries = describeEnv({ env, example });
    return { data: { entries }, warnings: [], exitCode: 0, human: renderSafeEnv(entries) };
  },
};

export const resolveCommands: Command[] = [
  diagnoseCommand,
  resolveCommand,
  grantCommand,
  listGrantsCommand,
  revokeGrantCommand,
  envCommand,
];
