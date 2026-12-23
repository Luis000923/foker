/**
 * Issue #24 (ADR-051) · CLI del motor de resolución, de las preautorizaciones y del entorno seguro.
 */

import { readFile, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { FokerError } from '@foker/core';
import {
  actionOrigin,
  type BundleEntryInput,
  type Diagnosis,
  describeEnv,
  diagnoseTask,
  GRANT_CATEGORIES,
  type GrantCategory,
  type GrantItem,
  GrantStore,
  loadConfig,
  proposeGrantBundle,
  renderSafeEnv,
  resolveAuthz,
  resolveTask,
} from '@foker/engine';
import { type Command, type Context, flag } from '../types.js';
import { userFile } from '../user-file.js';

const SETTLED = new Set(['COMPLETED', 'VALIDATED', 'APPROVED']);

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
  for (const r of d.recoveries)
    lines.push(`  · recuperación ${r.case} [${r.status}/${r.reason}]${r.command ? `: ${r.command}` : ''}`);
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
      // A task already past approval (e.g. reconcile applied the grant first) needs nobody: exit 0, not 6.
      exitCode: r.record.outcome === 'auto_approved' || SETTLED.has(r.task.state) ? 0 : 6,
      human,
    };
  },
};

interface RawBundleEntry {
  category?: string;
  categories?: string[] | string;
  paths?: string[] | string;
  exclusions?: string[] | string;
  ttl?: string;
  max_uses?: number | null;
  reason?: string;
  risks?: string;
  item?: { id?: unknown; work?: unknown; scope?: unknown };
}

/** Parses `--bundle` (inline JSON or `@file`). Expiry and risks are mandatory per entry: there are no defaults. */
async function parseBundle(ctx: Context): Promise<BundleEntryInput[]> {
  const raw = String(ctx.flags['bundle']);
  const text = raw.startsWith('@') ? await readFile(await userFile(ctx, raw.slice(1)), 'utf8') : raw;
  let parsed: { entries?: RawBundleEntry[] };
  try {
    parsed = JSON.parse(text) as { entries?: RawBundleEntry[] };
  } catch {
    throw new FokerError('FKR-INP-001', '--bundle no es JSON válido');
  }
  if (!Array.isArray(parsed.entries) || !parsed.entries.length)
    throw new FokerError('FKR-INP-001', '--bundle exige "entries" con al menos una entrada');
  return parsed.entries.map((e, i) => {
    if (!e.ttl) throw new FokerError('FKR-INP-001', `Entrada ${i + 1}: la caducidad (ttl) es obligatoria`);
    const maxUses = e.max_uses ?? null;
    return {
      categories: list(e.categories ?? e.category) as GrantCategory[],
      paths: list(e.paths),
      exclusions: list(e.exclusions),
      reason: String(e.reason ?? ''),
      risks: String(e.risks ?? ''),
      ttlMs: duration(e.ttl),
      maxUses,
      // Validated by the store (well formed, exactly one use).
      ...(e.item ? { item: e.item as GrantItem } : {}),
    };
  });
}

/** One confirmation for the whole bundle, after printing exactly what each entry authorizes. */
async function grantBundle(
  ctx: Context,
  policy: Awaited<ReturnType<typeof loadConfig>>['policy'],
  commandsHash: string,
) {
  const entries = await parseBundle(ctx);
  const summary = entries
    .map(
      (e, i) =>
        `  ${i + 1}. ${e.categories.join('+')} en ${e.paths.join(', ')}${e.exclusions?.length ? ` (excepto ${e.exclusions.join(', ')})` : ''}\n` +
        (e.item ? `     solo para la tarea del elemento ${e.item.id} (misma descripción y alcance)\n` : '') +
        `     caduca en ${Math.round(e.ttlMs / 60_000)} min, usos máx. ${e.maxUses ?? 'sin límite'}\n` +
        `     riesgos: ${e.risks}`,
    )
    .join('\n');
  const store = new GrantStore(ctx.trustBaseDir);
  const humanOnly = {
    data: null,
    warnings: [],
    exitCode: 6,
    human: `Acción humana: un bundle de preautorizaciones se confirma en un terminal (nunca por MCP ni --non-interactive)\n${summary}\n`,
  };
  if (ctx.nonInteractive || !ctx.confirm) return humanOnly;
  ctx.display(
    `Preautorizaciones solicitadas (se invalidan si cambian la política, los comandos o la revocación):\n${summary}\n`,
  );
  if (!(await ctx.confirm(`¿Conceder estas ${entries.length} preautorizaciones? [s/N] `))) return humanOnly;
  const grants = await store.createBundle({
    root: ctx.cwd,
    entries,
    createdBy: `cli:${userInfo().username}`,
    policy,
    origin: 'cli',
    commandsHash,
  });
  return {
    data: grants,
    warnings: [],
    exitCode: 0,
    human: `Bundle ${grants[0]?.bundle}: ${grants.map((g) => `${g.id} hasta ${g.expires_at}`).join('; ')}\n`,
  };
}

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
    flag(
      'bundle',
      'string',
      'Varias preautorizaciones en una sola confirmación: JSON {"entries":[{categories,paths,ttl,max_uses,reason,risks,exclusions?,item?}]} o @archivo.json (ttl y risks obligatorios)',
    ),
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
    // Defense in depth (not authentication): inside a known agent session nobody is asked to confirm a grant. A
    // same-user process without these markers is the local L0 limit of ADR-048; enforced mode (ADR-050) closes it.
    const origin = actionOrigin(ctx.env, true);
    if (origin.kind === 'agent')
      return {
        data: null,
        warnings: [],
        exitCode: 6,
        human: `Acción humana: se detectó una sesión de agente (${origin.host}); una preautorización solo la concede una persona desde su propio terminal\n`,
      };
    if (ctx.flags['bundle']) return grantBundle(ctx, loaded.policy, loaded.commandsHash);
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
      commandsHash: loaded.commandsHash,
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
              `${g.id}${g.bundle ? ` [${g.bundle}]` : ''} ${g.categories.join(',')} ${g.paths.join(',')}${g.exclusions?.length ? ` excepto ${g.exclusions.join(',')}` : ''} hasta ${g.expires_at} usos ${g.uses}${g.max_uses === null ? '' : `/${g.max_uses} (quedan ${Math.max(0, g.max_uses - g.uses)})`}${g.revoked_at ? ' (revocada)' : ''}${g.commands_hash ? '' : ' (sin vínculo de comandos: no se aplica; vuelve a concederla)'}${g.risks ? ` · riesgos: ${g.risks}` : ''}`,
          )
          .join('\n')
          .concat('\n')
      : 'Sin preautorizaciones\n';
    return { data: grants, warnings: [], exitCode: 0, human };
  },
};

const proposeCommand: Command = {
  name: 'approvals propose',
  description:
    'Propone UN comando de bundle que cubre las aprobaciones pendientes resolubles con preautorización (solo lectura)',
  flags: [],
  maxArgs: 0,
  async run(ctx) {
    const proposal = await proposeGrantBundle(ctx.cwd, resolveOptions(ctx));
    if (!proposal)
      return {
        data: null,
        warnings: [],
        exitCode: 0,
        human: 'Sin aprobaciones pendientes que un bundle pueda cubrir\n',
      };
    const lines = proposal.entries.map(
      (e) =>
        `  - ${e.categories.join('+')}: ${e.paths.join(', ')} (${e.item ? `elemento ${e.item.id}` : `${e.tasks.length} tarea(s)`}, máx. ${e.max_uses} usos, ${e.ttl})`,
    );
    for (const x of proposal.excluded) lines.push(`  · ${x.task_id} queda fuera: ${x.reason}`);
    return {
      data: proposal,
      warnings: [],
      exitCode: 0,
      human: `${lines.join('\n')}\nUna persona lo ejecuta en un terminal:\n${proposal.command}\n`,
    };
  },
};

const revokeGrantCommand: Command = {
  name: 'approvals revoke',
  description: 'Revoca una preautorización (grt_…) o todas las de un bundle (bndl_…), con efecto inmediato',
  flags: [],
  maxArgs: 1,
  async run(ctx) {
    const id = ctx.args[0];
    if (!id) throw new FokerError('FKR-INP-001', 'Falta el id de la preautorización');
    const grants = await new GrantStore(ctx.trustBaseDir).revokeAll(id);
    return {
      data: grants.length === 1 ? grants[0] : grants,
      warnings: [],
      exitCode: 0,
      human: `${grants.map((g) => g.id).join(', ')} revocada${grants.length > 1 ? 's' : ''}\n`,
    };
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
  proposeCommand,
  revokeGrantCommand,
  envCommand,
];
