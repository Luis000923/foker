import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { detectTechnology, loadModels, roleEfforts, roleModels, technologyIds } from '@foker/autofoker';
import { versionInfo } from '@foker/core';
import {
  FokerError,
  includedSkillsDir,
  listSkills,
  loadConfig,
  normalizePath,
  outdatedSkills,
  skillApplies,
  skillTechnologies,
} from '@foker/engine';
import { HOST_IDS, type HostId, loadRoles, planSync, type SkillInput } from '@foker/integrations';
import type { AutofokerModels } from '@foker/schemas';
import {
  applySyncTransaction,
  assertRecoveredCleanly,
  recordBaseline,
  recoverSyncTransaction,
  type TxHooks,
} from '../sync-transaction.js';
import { type Command, flag } from '../types.js';

/**
 * Included skills that a person asks for in their own words, before any brief names one: the model needs to know what
 * they are for. The others are named by a brief, a command or `foker skill list` (ADR-074).
 */
const DESCRIBED = new Set(['foker-workflow', 'autofoker', 'technology-migration']);

/** Archivos de una skill (sin ocultos), con rutas POSIX relativas a su directorio. */
async function skillFiles(dir: string, prefix = ''): Promise<SkillInput['files']> {
  const out: SkillInput['files'] = [];
  for (const entry of (await readdir(join(dir, prefix), { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    if (entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await skillFiles(dir, rel)));
    else if (entry.isFile()) {
      const bytes = await readFile(join(dir, rel));
      out.push({ path: rel, content: /\.(md|yaml|txt)$/i.test(rel) ? bytes.toString('utf8') : bytes });
    }
  }
  return out;
}

function parseTargets(value: string | undefined, configured: string[]): HostId[] {
  const raw = value
    ? value
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    : configured;
  const unknown = raw.filter((t) => !(HOST_IDS as readonly string[]).includes(t));
  if (unknown.length) throw new FokerError('FKR-INP-001', `Anfitrión desconocido: ${unknown.join(', ')}`);
  return [...new Set(raw as HostId[])].sort();
}

/** Ejecuta `foker sync` y devuelve el plan aplicado (lo reutiliza `foker init`). */
export async function runSync(
  root: string,
  options: {
    targets?: string;
    check?: boolean;
    dryRun?: boolean;
    force?: boolean;
    configPath?: string;
    config?: Awaited<ReturnType<typeof loadConfig>>['config'];
    /** Model catalogue to use instead of the file on disk (preview before writing it). */
    catalog?: AutofokerModels;
    /** Test seam: fault injection for the transactional apply. */
    txHooks?: TxHooks;
  },
) {
  // Revert an interrupted previous sync before planning, so the plan is computed from a consistent tree.
  const preserved: string[] = [];
  if (!options.check && !options.dryRun) {
    const report = await recoverSyncTransaction(root, options.txHooks);
    assertRecoveredCleanly(report);
    preserved.push(...report.preserved);
  }
  const config =
    options.config ?? (await loadConfig(root, options.configPath ? { configPath: options.configPath } : {})).config;
  const targets = parseTargets(options.targets, config.integrations.targets ?? []);
  const skills: SkillInput[] = [];
  // Agents only receive the skills that serve the technologies of the project (ADR-065).
  const technologies = await detectTechnology(root).then(technologyIds, () => undefined);
  const notApplicable: string[] = [];
  const included = new Set(await readdir(await includedSkillsDir()));
  for (const entry of await listSkills(root, { config })) {
    const files = await skillFiles(entry.dir);
    const main = files.find((f) => f.path === 'SKILL.md')?.content;
    if (
      entry.source !== 'project' &&
      typeof main === 'string' &&
      !skillApplies(skillTechnologies(main), technologies)
    ) {
      notApplicable.push(entry.name);
      continue;
    }
    skills.push({
      name: entry.name,
      files,
      // A skill of the project keeps its description: only its author knows when it applies.
      ...(included.has(entry.name) && !DESCRIBED.has(entry.name) ? { listing: 'name' as const } : {}),
    });
  }
  const roles = await loadRoles();
  // Modelo por rol desde foker/config/models.yaml (Autofoker, ADR-043); sin catálogo no se escribe `model`.
  const catalog = options.catalog ?? (await loadModels(root));
  const models = Object.fromEntries(
    (['claude-code', 'codex', 'opencode'] as const).map((host) => [host, roleModels(catalog, roles, host)]),
  );
  const recorded = recordBaseline(root, (path) => {
    try {
      return readFileSync(join(root, normalizePath(root, path)));
    } catch {
      return undefined;
    }
  });
  const plan = planSync(
    {
      targets,
      skills,
      roles,
      models,
      claudeEffort: roleEfforts(catalog, roles),
      protectedPaths: config.policy.protected_paths ?? [],
      secretGlobs: config.policy.secret_globs ?? [],
      ...(config.experimental?.observer === true ? { observer: true } : {}),
      ...(config.integrations.language ? { language: config.integrations.language } : {}),
      ...(config.integrations.launcher === 'external'
        ? { launcher: { kind: 'external' as const, version: versionInfo().coreVersion } }
        : {}),
    },
    { read: recorded.read },
    { force: options.force ?? false },
  );
  const apply = !options.check && !options.dryRun && plan.conflicts.length === 0;
  if (apply)
    preserved.push(...(await applySyncTransaction(root, plan.writes, recorded.baseline, options.txHooks)).preserved);
  const outdated = await outdatedSkills(root, { config });
  return { targets, plan, applied: apply, outdated, notApplicable, preserved };
}

/** Edits that arrived while a sync was finishing: the new files are in place and the edits in a copy. */
export const preservedWarnings = (preserved: string[]) =>
  preserved.length
    ? [
        {
          code: 'FKR-SYN-001',
          message: `Otro programa editó archivos mientras se sincronizaban; sus cambios se conservan en ${preserved.join(', ')}`,
          hint: 'Compara cada copia con el archivo actual y recupera lo que necesites',
        },
      ]
    : [];

export const syncCommand: Command = {
  name: 'sync',
  description: 'Genera o actualiza la configuración de los agentes anfitriones',
  maxArgs: 0,
  flags: [
    flag('target', 'string', 'Anfitriones separados por comas (claude-code, opencode, antigravity, codex)'),
    flag('check', 'boolean', 'Sale con 1 si los archivos difieren de lo que generaría; no escribe'),
    flag('force', 'boolean', 'Sobrescribe contenido gestionado editado a mano'),
  ],
  async run(ctx) {
    const { targets, plan, applied, outdated, notApplicable, preserved } = await runSync(ctx.cwd, {
      targets: String(ctx.flags['target'] ?? ''),
      check: Boolean(ctx.flags['check']),
      dryRun: Boolean(ctx.flags['dry-run']),
      force: Boolean(ctx.flags['force']),
      ...(ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {}),
    });
    const changes = plan.writes.map((w) => ({ path: w.path, action: w.content === null ? 'delete' : 'write' }));
    const data = {
      targets,
      changes,
      conflicts: plan.conflicts,
      applied,
      outdated_skills: outdated,
      skills_not_applicable: notApplicable,
      preserved,
    };
    const warnings = preservedWarnings(preserved);
    if (outdated.length)
      warnings.push({
        code: 'FKR-SKL-002',
        message: `foker/skills/ conserva copias sin editar de una versión anterior: ${outdated.join(', ')}`,
        hint: 'foker skill update',
      });
    if (plan.conflicts.length > 0) {
      return {
        data,
        warnings,
        errors: plan.conflicts.map((c) => ({
          code: 'FKR-SYN-001',
          message: `${c.path}: ${c.reason}`,
          hint: 'Revisa el cambio o ejecuta foker sync --force',
        })),
        exitCode: 1,
      };
    }
    const human = changes.length
      ? `${changes.map((c) => `${c.action === 'delete' ? '-' : '~'} ${c.path}`).join('\n')}\n`
      : 'sync: sin cambios\n';
    return { data, warnings, human, exitCode: ctx.flags['check'] && changes.length > 0 ? 1 : 0 };
  },
};
