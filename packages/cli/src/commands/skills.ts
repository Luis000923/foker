import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FokerError,
  installSkills,
  listSkills,
  loadSkill,
  newSkill,
  normalizePath,
  refreshSkills,
  resolveSkillNames,
  skillDescription,
  validateSkill,
  validSkillName,
} from '@foker/engine';
import { type Command, flag } from '../types.js';
import { readSpec } from './init.js';
export const skillCommands: Command[] = ['list', 'show', 'validate', 'new'].map((action) => ({
  name: `skill ${action}`,
  description: {
    list: 'Lista las skills disponibles y para qué sirve cada una: skill list [palabra]',
    show: 'Muestra una skill o uno de sus archivos: skill show <nombre> [archivo]',
    validate: 'Valida el formato de una skill',
    new: 'Crea una skill nueva desde la plantilla',
  }[action] as string,
  maxArgs: action === 'list' ? 1 : action === 'show' ? 2 : 1,
  flags: [
    flag('strict', 'boolean', 'Validación estricta'),
    ...(action === 'show'
      ? [flag('full', 'boolean', 'Muestra la skill aunque el brief de la unidad en curso ya sea su procedimiento')]
      : []),
  ],
  async run(ctx) {
    const name = ctx.args[0];
    if (action !== 'list' && name !== undefined && !validSkillName(name))
      throw new FokerError('FKR-INP-001', 'Nombre de skill inválido');
    const options = ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {};
    if (action === 'new' || action === 'show') {
      if (!name) throw new FokerError('FKR-INP-001', 'Indica el nombre de la skill');
      if (action === 'new') {
        const files = await newSkill(ctx.cwd, name, Boolean(ctx.flags['dry-run']));
        return { data: { files }, human: files.join('\n'), warnings: [], exitCode: 0 };
      }
      const loaded = await loadSkill(ctx.cwd, name, options);
      // Foker may be outside the project: there `npx foker` is not this program (ADR-066).
      const { textFor } = await import('@foker/integrations');
      const skill = {
        ...loaded,
        markdown: textFor(ctx.cwd, loaded.markdown),
        body: textFor(ctx.cwd, loaded.body),
      };
      const file = ctx.args[1];
      if (!ctx.flags['full'] && (file === undefined || /^references\/(?:small|units)\.md$/.test(file))) {
        const { procedureInHand } = await import('@foker/autofoker');
        const held = await procedureInHand(ctx.cwd, name).catch(() => null);
        if (held) {
          const content = textFor(
            ctx.cwd,
            `The brief of ${held.unit} already is this procedure (${held.from}): follow its \`how\`. If you no longer have it: \`npx foker autofoker brief ${held.unit} --compact\`. To read the skill anyway: add \`--full\`.`,
          );
          return { data: { name, unit: held.unit, content }, human: content, warnings: [], exitCode: 0 };
        }
      }
      if (file !== undefined) {
        const path = normalizePath(skill.dir, file);
        const info = await lstat(join(skill.dir, path)).catch(() => undefined);
        if (!info?.isFile() || !/\.(?:md|txt|ya?ml|json)$/.test(path))
          throw new FokerError('FKR-SKL-001', `Archivo inexistente en la skill ${name}: ${file}`);
        const content = textFor(ctx.cwd, await readFile(join(skill.dir, path), 'utf8'));
        return { data: { name, file: path, content }, human: content, warnings: [], exitCode: 0 };
      }
      return {
        data: skill,
        human: skill.markdown,
        warnings: skill.warnings.map((message) => ({ code: 'FKR-SKL-002', message })),
        exitCode: 0,
      };
    }
    const entries = await listSkills(ctx.cwd, options);
    if (action === 'list') {
      const word = name?.toLowerCase();
      const listed = (
        await Promise.all(
          entries.map(async (e) => ({
            ...e,
            description: skillDescription(await readFile(join(e.dir, 'SKILL.md'), 'utf8').catch(() => '')),
          })),
        )
      ).filter((e) => !word || `${e.name} ${e.description}`.toLowerCase().includes(word));
      return {
        data: listed,
        compact: { text: listed.map((e) => `${e.name}: ${e.description}`) },
        human: listed.map((e) => `${e.name} (${e.source}): ${e.description}`).join('\n'),
        warnings: [],
        exitCode: 0,
      };
    }
    if (name && !entries.some((e) => e.name === name))
      throw new FokerError('FKR-SKL-001', `Skill inexistente: ${name}`);
    const results = await Promise.all(
      entries
        .filter((e) => !name || e.name === name)
        .map((e) => validateSkill(e.dir, { strict: Boolean(ctx.flags['strict']) })),
    );
    return {
      data: results,
      errors: results
        .filter((r) => !r.valid)
        .map((r) => ({ code: 'FKR-SKL-002', message: `${r.name}: ${r.errors.join('; ')}` })),
      human: results.map((r) => `${r.name}: ${r.valid ? 'válida' : 'FKR-SKL-002'} ${r.errors.join('; ')}`).join('\n'),
      warnings: results.flatMap((r) => r.warnings.map((message) => ({ code: 'FKR-SKL-002', message }))),
      exitCode: results.every((r) => r.valid) ? 0 : 3,
    };
  },
}));

/** Resuelve las skills de `architecture` en foker.md y las copia a foker/skills/ (zero-config). */
export const skillInstallCommand: Command = {
  name: 'skill install',
  description: 'Instala las skills que exige architecture en foker.md (copia, sin enlaces simbólicos)',
  maxArgs: 0,
  flags: [
    flag('yes', 'boolean', 'No pregunta (modo no interactivo)'),
    flag('from-spec', 'string', 'Ruta del foker.md (por defecto foker.md)'),
  ],
  async run(ctx) {
    const spec = await readSpec(ctx.cwd, String(ctx.flags['from-spec'] || 'foker.md'));
    const names = resolveSkillNames(spec);
    const dryRun = Boolean(ctx.flags['dry-run']);
    if (!dryRun && !ctx.flags['yes']) {
      if (ctx.nonInteractive || !ctx.confirm)
        throw new FokerError('FKR-INP-001', 'Usa --yes para instalar sin preguntar');
      if (!(await ctx.confirm(`Instalar ${names.length} skills en foker/skills/?`)))
        throw new FokerError('FKR-INP-001', 'Instalación cancelada');
    }
    const result = await installSkills(ctx.cwd, names, { dryRun });
    return {
      data: { resolved: names, ...result },
      errors: result.missing.map((name) => ({ code: 'FKR-SKL-001', message: `Skill inexistente: ${name}` })),
      human: `${dryRun ? 'Se instalarían' : 'Instaladas'}: ${result.installed.join(', ') || '—'}\n${dryRun ? 'Se actualizarían' : 'Actualizadas'}: ${result.updated.join(', ') || '—'}\nYa presentes: ${result.existing.join(', ') || '—'}\n`,
      warnings: [],
      exitCode: result.missing.length ? 3 : 0,
    };
  },
};

/** Brings the unedited copies of `foker/skills/` to the installed version of Foker; edited ones are kept. */
export const skillUpdateCommand: Command = {
  name: 'skill update',
  description: 'Actualiza las copias sin editar de foker/skills/ a la versión instalada; conserva las editadas',
  maxArgs: 0,
  flags: [],
  async run(ctx) {
    const dryRun = Boolean(ctx.flags['dry-run']);
    const updated = await refreshSkills(ctx.cwd, {
      dryRun,
      ...(ctx.flags['config'] ? { configPath: String(ctx.flags['config']) } : {}),
    });
    return {
      data: { updated, dry_run: dryRun },
      human: updated.length
        ? `${dryRun ? 'Se actualizarían' : 'Actualizadas'}: ${updated.join(', ')}\n${dryRun ? '' : 'Copia previa en .foker/backups/skills/. Ejecuta foker sync.\n'}`
        : 'Sin copias pendientes de actualizar\n',
      warnings: [],
      exitCode: 0,
    };
  },
};
