import { existsSync, readFileSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PATHS as AUTOFOKER_PATHS, applyAnthropicPreset, modelsTemplate } from '@foker/autofoker';
import {
  actionOrigin,
  FOKER_GITIGNORE_RULES,
  FokerError,
  installHooks,
  installSkills,
  normalizePath,
  renderTokensCss,
  resolveConfig,
  resolveSkillNames,
  writeFileAtomic,
} from '@foker/engine';
import { detectHosts, HOST_IDS } from '@foker/integrations';
import {
  designPreset,
  designPresetNames,
  type FokerConfig,
  type FokerMdFrontmatter,
  formatIssues,
  validate,
} from '@foker/schemas';
import { parse, stringify } from 'yaml';
import { type Command, flag } from '../types.js';
import { lifecycleAttribution } from './attribution.js';
import { readSavedLanguage, resolveLanguage } from './language.js';
import { PRESET_QUESTION, presetNotice } from './models.js';
import { collectSpec, specFlags, specTarget, writeSpec } from './spec.js';
import { runSync } from './sync.js';

/** Plantillas disponibles (FOKER-SPEC §5.3). */
export const TEMPLATES = ['nextjs-turbo'] as const;

/** Lee y valida el frontmatter de `foker.md` (FOKER-SPEC §15.1). El cuerpo no se interpreta (T1). */
export async function readSpec(root: string, path: string): Promise<FokerMdFrontmatter> {
  const text = await readFile(join(root, normalizePath(root, path)), 'utf8').catch(() => {
    throw new FokerError('FKR-CFG-001', `No se puede leer ${path}`);
  });
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new FokerError('FKR-CFG-001', `${path} no tiene frontmatter YAML`);
  let data: unknown;
  try {
    data = parse(match[1] ?? '');
  } catch (error) {
    throw new FokerError('FKR-CFG-001', `${path}: YAML inválido: ${(error as Error).message}`);
  }
  const result = validate<FokerMdFrontmatter>('foker-md', data);
  if (!result.ok) throw new FokerError('FKR-CFG-001', `${path}: ${formatIssues(result.issues)}`);
  return result.value;
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Gestor de paquetes según el lockfile. */
/** Versión de esta CLI: la plantilla la fija para que `npx --no-install foker` (MCP y hooks) funcione. */
const CLI_VERSION = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;

function packageManager(root: string): 'pnpm' | 'yarn' | 'npm' {
  if (existsSync(join(root, 'pnpm-lock.yaml')) || existsSync(join(root, 'pnpm-workspace.yaml'))) return 'pnpm';
  if (existsSync(join(root, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

/** `foker.config.yaml` inicial: checks a partir de los scripts del package.json raíz (sin inventar comandos). */
export function initialConfig(root: string, name: string, description: string | undefined) {
  const pkg = readJson(join(root, 'package.json'));
  const scripts = (pkg?.['scripts'] ?? {}) as Record<string, string>;
  const pm = packageManager(root);
  const monorepo = existsSync(join(root, 'pnpm-workspace.yaml')) || Array.isArray(pkg?.['workspaces']);
  const checks: Record<string, unknown> = {
    secrets: { builtin: 'secret-scan' },
    security: { builtin: 'static-security' },
  };
  for (const script of ['typecheck', 'lint', 'test']) {
    if (scripts[script]) checks[script] = { run: [pm, 'run', script], timeout_s: script === 'test' ? 600 : 300 };
  }
  const available = ['typecheck', 'lint', 'test'].filter((c) => c in checks);
  const config: Record<string, unknown> = {
    version: 1,
    project: description ? { name, description } : { name },
    map: {
      ...(monorepo ? { include: ['apps/**', 'packages/**', 'src/**'] } : {}),
      exclude: ['**/dist/**', '**/.next/**', '**/coverage/**', '**/*.min.js'],
    },
    context: { default_budget_tokens: 8000 },
    validation: {
      profiles: {
        quick: { checks: available.includes('typecheck') ? ['typecheck'] : ['secrets'] },
        default: { checks: [...available, 'secrets'] },
        security: { checks: ['security', 'secrets'] },
      },
      checks,
    },
  };
  return config;
}

export const RULES_TEMPLATE = `# Project rules

<!-- The agent sees these in every Context Pack. Keep them under 1,500 tokens. -->

- Strict TypeScript: no explicit \`any\`.
- Every behavior change ships with its test.
- Do not add dependencies without justifying them in the task description.
- Write code, identifiers, comments and tests in English; user-facing text follows the product's language.
`;

/** Restaura el nombre reservado por copy-data en cualquier nivel de la plantilla. */
export function templateDestination(path: string): string {
  return path.replace(/(^|\/)_gitignore$/, '$1.gitignore');
}

/** Resuelve datos publicados o del checkout como roles/skills. Preflight antes de escribir. */
async function prepareTemplate(root: string, name: string, force: boolean, spec?: FokerMdFrontmatter) {
  const packaged = fileURLToPath(new URL('../../templates/nextjs-turbo/', import.meta.url));
  const development = fileURLToPath(new URL('../../../../templates/nextjs-turbo/', import.meta.url));
  const source = existsSync(packaged) ? packaged : development;
  if (existsSync(root) && !force && (await readdir(root)).some((entry) => entry !== '.git')) {
    throw new FokerError(
      'FKR-INP-001',
      'La plantilla requiere un directorio vacío; usa --force para sobrescribir solo sus archivos.',
    );
  }
  const files: { path: string; content: string; overwrite: boolean }[] = [];
  async function walk(prefix = '') {
    for (const entry of (await readdir(join(source, prefix), { withFileTypes: true })).sort((a, b) =>
      templateDestination(a.name).localeCompare(templateDestination(b.name)),
    )) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        let content = await readFile(join(source, path), 'utf8');
        if (path === 'package.json') {
          const pkg = JSON.parse(content);
          pkg.name = name;
          pkg.devDependencies = { ...pkg.devDependencies, '@foker/cli': CLI_VERSION };
          content = `${JSON.stringify(pkg, null, 2)}\n`;
        }
        if (path === 'foker.md') {
          const frontmatter = {
            foker_spec: 1,
            name,
            description: spec?.description ?? 'Initial web application',
            template: { name: 'nextjs-turbo', ...(spec?.template?.options ? { options: spec.template.options } : {}) },
            ...(spec?.architecture ? { architecture: spec.architecture } : {}),
            ...(spec?.design ? { design: spec.design } : {}),
            ...(spec?.design_system ? { design_system: spec.design_system } : {}),
          };
          const result = validate('foker-md', frontmatter);
          if (!result.ok) throw new FokerError('FKR-CFG-001', formatIssues(result.issues));
          content = content
            .replace(/^---\n[\s\S]*?\n---/, `---\n${stringify(frontmatter)}---`)
            .replaceAll('foker-project', name);
        }
        const destination = templateDestination(path);
        files.push({ path: destination, content, overwrite: existsSync(join(root, destination)) });
      }
    }
  }
  await walk();
  // Design Tokens estáticos: el preset elegido en foker.md hidrata el CSS de la app.
  const presetName = spec?.design_system?.preset ?? spec?.design?.preset ?? 'neutral';
  const tokens = designPreset(presetName);
  if (!tokens)
    throw new FokerError(
      'FKR-INP-001',
      `Preset de diseño desconocido: ${presetName} (disponibles: ${designPresetNames().join(', ')})`,
    );
  for (const [path, content] of [
    ['foker/design-tokens.json', `${JSON.stringify(tokens, null, 2)}\n`],
    ['apps/web/app/tokens.css', renderTokensCss(tokens)],
  ] as const)
    files.push({ path, content, overwrite: existsSync(join(root, path)) });
  // Rechaza enlaces y colisiones de directorio en toda la ruta de destino.
  for (const file of files) {
    let path = join(root, file.path);
    const destination = path;
    while (true) {
      const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw error;
      });
      if (stat && (stat.isSymbolicLink() || (path === destination ? !stat.isFile() : !stat.isDirectory()))) {
        throw new FokerError('FKR-INP-001', `Destino inseguro o incompatible: ${path}`);
      }
      if (path === root) break;
      const parent = dirname(path);
      if (parent === path) break;
      path = parent;
    }
  }
  return files;
}

export const initCommand: Command = {
  name: 'init',
  description: 'Inicializa Foker en un repositorio (o crea uno desde plantilla) y ejecuta sync',
  maxArgs: 1,
  flags: [
    flag('template', 'string', `Plantilla (${TEMPLATES.join(', ')})`),
    flag('from-spec', 'string', 'Lee nombre, descripción y plantilla del frontmatter de foker.md'),
    flag(
      'targets',
      'string',
      `Anfitriones separados por comas (${HOST_IDS.join(', ')}); por defecto los detectados o todos`,
    ),
    flag('force', 'boolean', 'Sobrescribe archivos de la plantilla o config/reglas; conserva archivos ajenos'),
    flag(
      'language',
      'string',
      'Idioma de comunicación de los agentes (es, en). Sin él: el guardado, el selector en TTY o ninguno',
    ),
    ...specFlags,
    flag('skip-spec', 'boolean', 'No ejecuta el asistente de requisitos (REQUIREMENTS.md)'),
    flag('skip-git-hooks', 'boolean', 'No instala los hooks del Git Commit Sanitizer'),
    flag('skip-attribution', 'boolean', 'No aplica Foker Attribution (badge, FOKER.md, metadatos)'),
  ],
  async run(ctx) {
    const root = resolve(ctx.cwd, ctx.args[0] ?? '.');
    const dryRun = Boolean(ctx.flags['dry-run']);
    const force = Boolean(ctx.flags['force']);
    const spec = ctx.flags['from-spec'] ? await readSpec(root, String(ctx.flags['from-spec'])) : undefined;
    const template = String(ctx.flags['template'] || spec?.template?.name || '');
    if (template && !(TEMPLATES as readonly string[]).includes(template)) {
      throw new FokerError('FKR-INP-001', `Plantilla desconocida: ${template}`);
    }

    if (!template && !existsSync(root)) throw new FokerError('FKR-CFG-002', `No existe el directorio ${root}`);

    const configPath = join(root, 'foker.config.yaml');
    if (existsSync(configPath) && !force) {
      throw new FokerError(
        'FKR-INP-001',
        'Foker ya está inicializado (foker.config.yaml existe); usa --force para regenerarlo.',
      );
    }
    const pkg = readJson(join(root, 'package.json'));
    const name =
      spec?.name ??
      (template
        ? basename(root)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 214)
            .replace(/-$/, '') || 'foker-project'
        : undefined) ??
      (typeof pkg?.['name'] === 'string' ? (pkg['name'] as string) : basename(root));
    const targetsFlag = String(ctx.flags['targets'] ?? '');
    const detected = detectHosts((path) => existsSync(join(root, path)));
    const targets = targetsFlag
      ? targetsFlag
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : detected.length
        ? detected
        : [...HOST_IDS];
    const unknown = targets.filter((t) => !(HOST_IDS as readonly string[]).includes(t));
    if (unknown.length) throw new FokerError('FKR-INP-001', `Anfitrión desconocido: ${unknown.join(', ')}`);
    // Idioma antes de cualquier otra pregunta o escritura: un valor inválido o Ctrl+C no deja nada a medias.
    // Con --force se conserva el guardado en el foker.config.yaml anterior.
    const saved: Awaited<ReturnType<typeof readSavedLanguage>> = existsSync(configPath)
      ? await readSavedLanguage(configPath)
      : {};
    const { language, source: languageSource } = await resolveLanguage(ctx, {
      explicit: String(ctx.flags['language'] ?? ''),
      saved: saved.language,
    });

    const templateFiles = template ? await prepareTemplate(root, name, force, spec) : [];
    const templateConfig = templateFiles.find((file) => file.path === 'foker.config.yaml');
    const config = {
      ...(templateConfig ? parse(templateConfig.content) : initialConfig(root, name, spec?.description)),
      ...(template
        ? {
            project: { name, ...(spec?.description ? { description: spec.description } : {}) },
            template: {
              name: template,
              version: parse(templateConfig?.content ?? '').template.version,
              ...(spec?.template?.options ? { options: spec.template.options } : {}),
            },
          }
        : {}),
      integrations: { targets: [...new Set(targets)].sort(), ...(language ? { language } : {}) },
    };
    const result = validate<FokerConfig>('foker-config', config);
    if (!result.ok) throw new FokerError('FKR-CFG-001', formatIssues(result.issues));
    const configText = `# Generated by foker init. Reference: FOKER-SPEC §15.2.\n${stringify(config)}`;
    const gitignorePath = join(root, '.gitignore');
    const gitignore =
      templateFiles.find((file) => file.path === '.gitignore')?.content ??
      (existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '');
    const ignoreLines = gitignore.split(/\r?\n/).map((l) => l.trim());
    const ignoresFoker = ignoreLines.some((l) =>
      ['.foker', '.foker/', '/.foker', '/.foker/', '.foker/*', '/.foker/*'].includes(l),
    );
    // Proyecto npm sin node_modules ignorado: cada dependencia acabaría en la línea base de las tareas.
    // Cualquier regla del usuario (no comentario) que mencione node_modules, incluidas excepciones `!`, se respeta tal cual.
    const hasPackageJson =
      existsSync(join(root, 'package.json')) || templateFiles.some((file) => file.path === 'package.json');
    const ignoreAdditions = [
      ...(ignoresFoker ? [] : FOKER_GITIGNORE_RULES),
      ...(hasPackageJson && !ignoreLines.some((l) => !l.startsWith('#') && l.includes('node_modules'))
        ? ['node_modules/']
        : []),
    ];
    const needsIgnore = ignoreAdditions.length > 0;
    const eol = gitignore.includes('\r\n') ? '\r\n' : '\n';
    // Skills zero-config: foker.md declara `architecture`; init copia las incluidas necesarias.
    let archSpec = spec;
    if (!archSpec && !template && existsSync(join(root, 'foker.md')))
      archSpec = await readSpec(root, 'foker.md').catch(() => undefined);
    const skillNames = archSpec?.architecture ? resolveSkillNames(archSpec) : [];
    const rulesPath = join(root, 'foker/rules.md');
    const writeRules = force || !existsSync(rulesPath);

    // Asistente de requisitos ANTES de escribir nada: Ctrl+C durante la entrevista no deja un init a medias.
    const requirements = ctx.flags['skip-spec']
      ? undefined
      : await collectSpec(ctx, root, specTarget(root, name, Boolean(template)));
    const specFiles = new Map((requirements?.files ?? []).map((file) => [file.path, file]));
    for (const file of templateFiles) {
      const replacement = specFiles.get(file.path);
      if (replacement) {
        file.content = replacement.content;
        specFiles.delete(file.path);
      }
      // README nuevo de la plantilla: enlaza el documento maestro de requisitos.
      if (file.path === 'README.md' && requirements?.files.length && !file.overwrite)
        file.content = `${file.content.trimEnd()}\n\nRequisitos del producto: [REQUIREMENTS.md](REQUIREMENTS.md).\n`;
    }
    const files = template
      ? [...new Set([...templateFiles.map((file) => file.path), ...(needsIgnore ? ['.gitignore'] : [])])]
      : ['foker.config.yaml', ...(writeRules ? ['foker/rules.md'] : []), ...(needsIgnore ? ['.gitignore'] : [])];
    files.push(...specFiles.keys());
    // Model catalogue (ADR-057): one question to a person at a terminal. An agent, CI or an existing catalogue skip it.
    const askModels =
      !dryRun &&
      targets.includes('claude-code') &&
      !ctx.nonInteractive &&
      ctx.confirm &&
      actionOrigin(ctx.env, true).kind === 'terminal' &&
      !existsSync(join(root, AUTOFOKER_PATHS.models));
    if (askModels) ctx.display(presetNotice());
    const chosen =
      askModels && (await ctx.confirm?.(PRESET_QUESTION))
        ? applyAnthropicPreset(modelsTemplate(), { authorized: true })
        : undefined;
    // A catalogue that sync could not apply is not written: it would authorize models that no agent declares.
    const preflight =
      chosen && existsSync(root)
        ? await runSync(root, {
            check: true,
            config: resolveConfig(result.value).config,
            catalog: chosen.config,
          })
        : undefined;
    const modelsWarnings: { code: string; message: string; hint?: string }[] = [];
    const modelsText = preflight?.plan.conflicts.length ? undefined : chosen?.content;
    if (preflight?.plan.conflicts.length)
      modelsWarnings.push({
        code: 'FKR-SYN-001',
        message: 'Modelos sin activar: hay agentes editados a mano',
        hint: 'foker models use anthropic',
      });
    if (modelsText) files.push(AUTOFOKER_PATHS.models);
    if (!dryRun) {
      if (modelsText) await writeFileAtomic(root, AUTOFOKER_PATHS.models, modelsText);
      for (const file of templateFiles) await writeFileAtomic(root, file.path, file.content);
      await writeFileAtomic(root, 'foker.config.yaml', configText);
      if (writeRules && !template) await writeFileAtomic(root, 'foker/rules.md', RULES_TEMPLATE);
      if (needsIgnore)
        await writeFileAtomic(
          root,
          '.gitignore',
          `${gitignore}${gitignore && !gitignore.endsWith('\n') ? eol : ''}${ignoreAdditions.join(eol)}${eol}`,
        );
      await writeSpec(root, [...specFiles.values()]);
    }
    const warnings: { code: string; message: string; hint?: string }[] = templateFiles
      .filter((file) => file.overwrite)
      .map((file) => ({ code: 'FKR-INP-001', message: `Se sobrescribe ${file.path}` }));
    warnings.push(...modelsWarnings, ...(requirements?.warnings ?? []));
    if (saved.problem)
      warnings.push({ code: 'FKR-CFG-001', message: saved.problem, hint: 'foker language es | foker language en' });
    const skills = skillNames.length ? await installSkills(root, skillNames, { dryRun }) : undefined;
    for (const name of skills?.missing ?? [])
      warnings.push({ code: 'FKR-SKL-001', message: `Skill resuelta pero inexistente: ${name}` });
    if (skills) files.push(...[...skills.installed, ...skills.updated].map((n) => `foker/skills/${n}/`));
    const { plan, applied } = await runSync(root, { dryRun, config: resolveConfig(result.value).config });
    if (plan.conflicts.length) {
      return {
        data: { root, files, conflicts: plan.conflicts },
        warnings,
        errors: plan.conflicts.map((c) => ({
          code: 'FKR-SYN-001',
          message: `${c.path}: ${c.reason}`,
          hint: 'foker sync --force',
        })),
        exitCode: 1,
      };
    }
    const synced = plan.writes.map((w) => w.path);
    // Git Commit Sanitizer (ADR-045): hooks prepare-commit-msg y commit-msg, compuestos con los existentes.
    let gitHooks: { dir: string; changes: { hook: string; action: string }[] } | undefined;
    if (!ctx.flags['skip-git-hooks'] && existsSync(join(root, '.git'))) {
      try {
        gitHooks = await installHooks(root, { dryRun });
        for (const change of gitHooks.changes.filter((c) => c.action === 'skipped'))
          warnings.push({
            code: 'FKR-INP-001',
            message: `Git Commit Sanitizer: ${change.hook} sin instalar`,
            hint: 'foker git-sanitizer status',
          });
      } catch (error) {
        warnings.push({
          code: 'FKR-INP-001',
          message: `Git Commit Sanitizer sin instalar: ${error instanceof Error ? error.message : String(error)}`,
          hint: 'foker git-sanitizer install',
        });
      }
    }
    // Foker Attribution (ADR-046): automática en proyectos creados desde plantilla; en uno existente pregunta.
    const attribution = ctx.flags['skip-attribution']
      ? undefined
      : await lifecycleAttribution(ctx, root, { dryRun, existing: !template });
    warnings.push(...(attribution?.warnings ?? []));
    const all = [...files, ...synced];
    const human = `${dryRun ? `Se crearían o modificarían ${all.length} archivos` : `Foker inicializado (${all.length} archivos)`}:\n${summarizeFiles(
      all,
      Boolean(ctx.flags['verbose']),
    )}\n${gitHooks ? `Git Commit Sanitizer: ${gitHooks.changes.map((c) => `${c.hook} ${c.action}`).join(', ')}\n` : ''}${attribution?.human ?? ''}${dryRun ? '' : language === 'en' ? '\nNext:\n  1. review foker.config.yaml\n  2. foker trust   (in a terminal: trust this workspace)\n  3. foker map     (index the project for agents)\n' : '\nSiguiente:\n  1. revisa foker.config.yaml\n  2. foker trust   (en un terminal: confía en este workspace)\n  3. foker map     (indexa el proyecto para los agentes)\n'}`;
    return {
      data: {
        root,
        targets: [...new Set(targets)].sort(),
        language: language ?? null,
        language_source: languageSource,
        files,
        synced,
        applied,
        ...(skills ? { skills } : {}),
        ...(gitHooks ? { git_hooks: gitHooks } : {}),
        ...(attribution ? { attribution: attribution.data } : {}),
      },
      warnings,
      human:
        human +
        (template ? '\nNo se ejecuta pnpm install. Ejecútalo, revisa y versiona pnpm-lock.yaml antes de CI.\n' : ''),
      exitCode: 0,
    };
  },
};

/**
 * Lista de archivos para humanos: los de la raíz uno a uno y cada directorio de primer nivel como una línea
 * con su recuento. Con --verbose, la lista completa (la salida --json siempre la incluye).
 */
export function summarizeFiles(paths: string[], verbose: boolean): string {
  if (verbose) return paths.map((f) => `  ${f}`).join('\n');
  const groups = new Map<string, number>();
  const loose: string[] = [];
  for (const path of paths) {
    const slash = path.indexOf('/');
    if (slash < 0) loose.push(path);
    else groups.set(`${path.slice(0, slash)}/`, (groups.get(`${path.slice(0, slash)}/`) ?? 0) + 1);
  }
  const lines = [
    ...loose.map((f) => `  ${f}`),
    ...[...groups].map(([dir, n]) => `  ${dir.padEnd(14)} ${n} ${n === 1 ? 'archivo' : 'archivos'}`),
  ];
  return `${lines.join('\n')}${groups.size ? '\n  (lista completa: --verbose o --json)' : ''}`;
}
