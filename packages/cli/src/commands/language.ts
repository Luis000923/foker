import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FokerError,
  loadConfig,
  normalizePath,
  PERSONAL_PATH,
  personalLanguage,
  savePersonalLanguage,
  writeFileAtomic,
} from '@foker/engine';
import { LANGUAGES, type Language } from '@foker/integrations';
import { type FokerConfig, formatIssues, validate } from '@foker/schemas';
import { parseDocument } from 'yaml';
import { assertOpenedPathIsRegular, classifyFailedOpen, readHandleBounded } from '../fs-bounded.js';
import { type Command, type Context, flag } from '../types.js';
import { preservedWarnings, runSync } from './sync.js';

/** Texto exacto del selector (bilingüe: todavía no se conoce el idioma). */
export const LANGUAGE_PROMPT =
  'Selecciona tu idioma preferido / Select your preferred language\n1. Español\n2. English\n> ';
const ATTEMPTS = 3;
/** Upper bound for `foker.config.yaml` read by this command. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

/**
 * Reads the config through one no-follow descriptor: regular files only, bounded size. Throws an Error whose
 * message names the reason (symlink, not a regular file, too large, unreadable).
 */
export async function readConfigText(configPath: string): Promise<string> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(configPath, flags).catch(async (error: NodeJS.ErrnoException) => {
    const kind = await classifyFailedOpen(error, configPath);
    if (kind === 'symlink' || error.code === 'ELOOP') throw new Error('es un enlace simbólico; no se lee');
    if (kind === 'directory' || error.code === 'EISDIR') throw new Error('no es un archivo regular');
    throw error;
  });
  try {
    const info = await handle.stat();
    if (!info.isFile() || !(await assertOpenedPathIsRegular(handle, configPath)))
      throw new Error('no es un archivo regular');
    const tooLarge = () => new Error(`supera ${MAX_CONFIG_BYTES} bytes`);
    if (info.size > MAX_CONFIG_BYTES) throw tooLarge();
    const bytes = await readHandleBounded(handle, MAX_CONFIG_BYTES);
    if (!bytes) throw tooLarge();
    return bytes.toString('utf8');
  } finally {
    await handle.close();
  }
}

/** Error de entrada con pista; se valida antes de escribir nada. */
function invalidLanguage(value: string): FokerError {
  return Object.assign(
    new FokerError('FKR-INP-001', `Idioma no válido / Invalid language: «${value}». Valores / Values: es, en.`),
    { hint: 'foker language es | foker language en' },
  );
}

/** Normaliza `es`/`en` (sin distinguir mayúsculas). Cualquier otro valor es un error. */
export function parseLanguage(value: string): Language {
  const normalized = value.trim().toLowerCase();
  if ((LANGUAGES as readonly string[]).includes(normalized)) return normalized as Language;
  throw invalidLanguage(value);
}

/** Respuesta del selector: número de opción o código. `undefined` si no es válida. */
export function parseChoice(answer: string): Language | undefined {
  const normalized = answer.trim().toLowerCase();
  if (normalized === '1' || normalized === 'es' || normalized === 'español' || normalized === 'espanol') return 'es';
  if (normalized === '2' || normalized === 'en' || normalized === 'english') return 'en';
  return undefined;
}

/** Selector interactivo. Ctrl+C/EOF propaga FKR-INP-001 de `ctx.prompt` sin haber escrito nada. */
export async function selectLanguage(ctx: Context): Promise<Language> {
  if (!ctx.prompt) throw new FokerError('FKR-INP-001', 'El selector de idioma requiere un terminal interactivo.');
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const choice = parseChoice(await ctx.prompt(LANGUAGE_PROMPT));
    if (choice) return choice;
    ctx.display('Opción no válida: escribe 1 o 2 / Invalid option: type 1 or 2\n');
  }
  throw invalidLanguage('(sin respuesta válida / no valid answer)');
}

/**
 * Preferencia guardada en un `foker.config.yaml` existente. `problem` describe un archivo ilegible o un valor
 * no válido, para avisar en lugar de descartarlo en silencio.
 */
export async function readSavedLanguage(configPath: string): Promise<{ language?: Language; problem?: string }> {
  let value: unknown;
  try {
    const document = parseDocument(await readConfigText(configPath));
    if (document.errors.length) return { problem: `${configPath}: YAML inválido; no se pudo leer el idioma guardado` };
    value = document.getIn(['integrations', 'language']);
  } catch (error) {
    return { problem: `${configPath}: ${(error as Error).message}` };
  }
  if (value === undefined || value === null) return {};
  if (typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value))
    return { language: value as Language };
  return { problem: `Idioma guardado no válido (${JSON.stringify(value)}); se ignora. Valores: es, en.` };
}

/** Atajo sin diagnóstico. */
export async function savedLanguage(configPath: string): Promise<Language | undefined> {
  return (await readSavedLanguage(configPath)).language;
}

/**
 * Precedencia: opción explícita, preferencia válida guardada, selector (solo TTY interactivo),
 * y si nada aplica `undefined`: sync no fija idioma (comportamiento anterior).
 */
export async function resolveLanguage(
  ctx: Context,
  options: { explicit?: string; saved?: Language | undefined },
): Promise<{ language?: Language; source: 'flag' | 'saved' | 'prompt' | 'default' }> {
  if (options.explicit) return { language: parseLanguage(options.explicit), source: 'flag' };
  if (options.saved) return { language: options.saved, source: 'saved' };
  if (!ctx.nonInteractive && ctx.prompt) return { language: await selectLanguage(ctx), source: 'prompt' };
  return { source: 'default' };
}

/** Texto de `foker.config.yaml` con `integrations.language` fijado; conserva comentarios y claves ajenas. */
export function withLanguage(text: string, language: Language): string {
  const document = parseDocument(text);
  if (document.errors.length) throw new FokerError('FKR-CFG-001', document.errors[0]?.message ?? 'YAML inválido');
  document.setIn(['integrations', 'language'], language);
  const result = validate<FokerConfig>('foker-config', document.toJS());
  if (!result.ok) throw new FokerError('FKR-CFG-001', formatIssues(result.issues));
  return document.toString();
}

type SyncResult = Awaited<ReturnType<typeof runSync>>;

/**
 * Runs the real sync. If it throws, or (outside dry-run) reports conflicts because a generated file changed
 * after the preview, `restore` puts the previous config back. Returns the result and whether it must fail.
 */
export async function syncOrRestore(
  run: () => Promise<SyncResult>,
  restore: () => Promise<void>,
): Promise<{ result: SyncResult; conflicted: boolean }> {
  let result: SyncResult;
  try {
    result = await run();
  } catch (error) {
    await restore();
    throw error;
  }
  // A conflict is a failure in dry-run too; `restore` is a no-op when nothing was written.
  const conflicted = result.plan.conflicts.length > 0;
  if (conflicted) await restore();
  return { result, conflicted };
}

/** FKR-SYN-001 failure result shared by the preview and the real sync. */
export function conflictFailure(
  conflicts: SyncResult['plan']['conflicts'],
  current: Language | undefined,
  requested: Language,
) {
  return {
    data: { language: current ?? null, requested, conflicts },
    warnings: [],
    errors: conflicts.map((c) => ({
      code: 'FKR-SYN-001',
      message: `${c.path}: ${c.reason}`,
      hint: 'Revisa el cambio o ejecuta foker sync --force',
    })),
    exitCode: 1,
  };
}

const MESSAGES: Record<Language, { set: string; same: string; mine: string; other: string }> = {
  es: {
    set: 'Idioma del proyecto: español (es)',
    same: 'El idioma ya era español (es)',
    mine: 'Tu idioma: español (es). Es una preferencia tuya: no cambia ningún archivo del proyecto',
    other:
      'Los archivos del proyecto piden inglés a los agentes. Para cambiarlo para todos: foker language es --project',
  },
  en: {
    set: 'Project language: English (en)',
    same: 'Language was already English (en)',
    mine: 'Your language: English (en). It is your own preference: no file of the project changes',
    other:
      'The files of the project ask the agents for Spanish. To change it for everybody: foker language en --project',
  },
};

export const languageCommand: Command = {
  name: 'language',
  description:
    'Muestra o cambia el idioma (es/en) en que los agentes te hablan: una preferencia tuya, que Git no ve. Con --project, el de todo el proyecto, y ejecuta sync',
  maxArgs: 1,
  flags: [
    flag('select', 'boolean', 'Abre el selector interactivo (requiere TTY)'),
    flag('project', 'boolean', 'Cambia el idioma de todo el proyecto en sus archivos versionados y ejecuta sync'),
  ],
  async run(ctx) {
    const root = ctx.cwd;
    const configFile = String(ctx.flags['config'] || 'foker.config.yaml');
    const configPath = join(root, normalizePath(root, configFile));
    const loaded = await loadConfig(root, ctx.flags['config'] ? { configPath: configFile } : {});
    if (!loaded.source)
      throw Object.assign(new FokerError('FKR-CFG-002', 'Foker no está inicializado (falta foker.config.yaml).'), {
        hint: 'foker init --language es|en',
      });
    const current = loaded.config.integrations.language as Language | undefined;
    if (ctx.args[0] && ctx.flags['select'])
      throw new FokerError('FKR-INP-001', 'Usa un idioma o --select, no ambos / Use a language or --select, not both.');
    const requested = ctx.args[0]
      ? parseLanguage(ctx.args[0])
      : ctx.flags['select']
        ? ctx.nonInteractive
          ? (() => {
              throw new FokerError('FKR-INP-001', 'El selector de idioma requiere un terminal interactivo.');
            })()
          : await selectLanguage(ctx)
        : undefined;
    const own = await personalLanguage(root);
    if (!requested) {
      const shown = own ?? current;
      return {
        data: {
          language: shown ?? null,
          source: own ? 'personal' : current ? 'saved' : 'default',
          ...(own && current ? { project: current } : {}),
        },
        warnings: [],
        human: shown
          ? `${shown}\n`
          : 'Sin idioma configurado: los anfitriones usan su idioma por defecto. Fíjalo con «foker language es|en».\n',
        exitCode: 0,
      };
    }
    if (!ctx.flags['project']) {
      const dry = Boolean(ctx.flags['dry-run']);
      if (own !== requested && !dry) await savePersonalLanguage(root, requested);
      const text = MESSAGES[requested];
      return {
        data: {
          language: requested,
          previous: own ?? current ?? null,
          changed: (own ?? current) !== requested,
          scope: 'personal',
          path: PERSONAL_PATH,
        },
        warnings: current && current !== requested ? [{ code: 'FKR-CFG-001', message: text.other }] : [],
        human: `${text.mine}\n`,
        exitCode: 0,
      };
    }
    const nextConfig = { ...loaded.config, integrations: { ...loaded.config.integrations, language: requested } };
    const syncOptions = {
      dryRun: Boolean(ctx.flags['dry-run']),
      config: nextConfig,
      ...(ctx.flags['config'] ? { configPath: configFile } : {}),
    };
    // Comprueba conflictos de sync ANTES de escribir la configuración: un fallo deja el estado previo intacto.
    const preview = await runSync(root, { ...syncOptions, check: true });
    if (preview.plan.conflicts.length) return conflictFailure(preview.plan.conflicts, current, requested);
    const changed = current !== requested;
    const previousText = await readConfigText(configPath);
    const write = changed && !syncOptions.dryRun;
    if (write) await writeFileAtomic(root, configFile, withLanguage(previousText, requested));
    // Unexpected failure or a conflict born after the preview: the config is not left half-applied.
    const { result, conflicted } = await syncOrRestore(
      () => runSync(root, syncOptions),
      async () => {
        if (write) await writeFileAtomic(root, configFile, previousText);
      },
    );
    if (conflicted) return conflictFailure(result.plan.conflicts, current, requested);
    const { plan, applied } = result;
    const synced = plan.writes.map((w) => w.path);
    const text = MESSAGES[requested];
    return {
      data: { language: requested, previous: current ?? null, changed, synced, applied },
      warnings: [
        ...preservedWarnings(result.preserved),
        ...(own && own !== requested
          ? [
              {
                code: 'FKR-CFG-001',
                message: `Tu idioma sigue siendo ${own} / Your language is still ${own}: foker language ${requested}`,
              },
            ]
          : []),
      ],
      human: `${changed ? text.set : text.same}${synced.length ? `\n${synced.map((p) => `~ ${p}`).join('\n')}` : ''}\n`,
      exitCode: 0,
    };
  },
};
