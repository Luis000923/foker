import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { FokerError } from '@foker/core';
import {
  type AttributionBadge,
  type AttributionConfig,
  type AttributionFokerFile,
  type AttributionReadme,
  type FokerProject,
  formatIssues,
  validate,
} from '@foker/schemas';
import { assertOpenedPathIsRegular, classifyFailedOpen, readHandleBounded } from '../fs-bounded.js';

/** Identidad oficial de atribución (ADR-046). Sin dominios ni servicios no confirmados. */
export const FOKER_IDENTITY = {
  name: 'Foker Framework',
  id: 'foker',
  framework: 'Foker',
  repository: 'https://github.com/Luis000923/Foker',
  message: 'Built with Foker',
  alternative: 'Powered by Foker',
} as const;

/** Archivo de proyecto: identifica proyectos administrados por Foker y guarda su configuración de atribución. */
export const ATTRIBUTION_PROJECT_FILE = '.foker/project.json';
/** Reglas de .gitignore que dejan versionar `.foker/project.json` y siguen ignorando el estado local. */
export const FOKER_GITIGNORE_RULES = ['.foker/*', '!.foker/project.json'] as const;
/** Destino de FOKER.md cuando `FOKER.md` chocaría con `foker.md` en sistemas sin distinción de mayúsculas. */
export const FOKER_FILE_FALLBACK = 'docs/FOKER.md';

const MAX_CONFIG_BYTES = 256 * 1024;

export type BadgeStyle = NonNullable<AttributionBadge['style']>;
export type ReadmePosition = NonNullable<AttributionReadme['position']>;

/** Configuración efectiva tras aplicar valores por defecto, global y local (en ese orden). */
export interface AttributionSettings {
  enabled: boolean;
  repository: string;
  badge: { enabled: boolean; label: string; color: string; style: BadgeStyle };
  readme: { enabled: boolean; position: ReadmePosition; create: boolean };
  fokerFile: { enabled: boolean; path: string; explicitPath: boolean; template?: string };
  metadata: { enabled: boolean };
  telemetry: { enabled: false };
  /** Origen de cada capa (rutas relativas o `global`), para status. */
  sources: { global?: string; local?: string };
}

export const DEFAULT_ATTRIBUTION: Omit<AttributionSettings, 'sources'> = {
  enabled: true,
  repository: FOKER_IDENTITY.repository,
  badge: { enabled: true, label: FOKER_IDENTITY.message, color: '8A2BE2', style: 'for-the-badge' },
  readme: { enabled: true, position: 'after-title', create: false },
  fokerFile: { enabled: true, path: 'FOKER.md', explicitPath: false },
  metadata: { enabled: true },
  telemetry: { enabled: false },
};

type Layer = {
  enabled?: boolean;
  repository?: string;
  badge?: Partial<AttributionSettings['badge']>;
  readme?: Partial<AttributionSettings['readme']>;
  fokerFile?: AttributionFokerFile;
  metadata?: { enabled?: boolean };
};

/** `true`/`false` es atajo de `{ enabled }`; `markdownFile` y `fokerFile` son sinónimos. */
function layer(config: AttributionConfig | undefined): Layer {
  if (!config) return {};
  const toggle = <T extends object>(value: boolean | T | undefined): (T & { enabled?: boolean }) | undefined =>
    value === undefined ? undefined : typeof value === 'boolean' ? ({ enabled: value } as T) : value;
  const out: Layer = {};
  if (config.enabled !== undefined) out.enabled = config.enabled;
  if (config.repository !== undefined) out.repository = config.repository;
  const badge = toggle(config.badge);
  if (badge) out.badge = badge as Layer['badge'] & object;
  const readme = toggle(config.readme);
  if (readme) out.readme = readme as Layer['readme'] & object;
  const file = toggle(config.fokerFile ?? config.markdownFile);
  if (file) out.fokerFile = file;
  const metadata = toggle(config.metadata);
  if (metadata) out.metadata = metadata;
  return out;
}

/** Combina capas sobre los valores por defecto. La última capa gana. */
export function mergeAttribution(...configs: (AttributionConfig | undefined)[]): Omit<AttributionSettings, 'sources'> {
  const result = structuredClone(DEFAULT_ATTRIBUTION) as Omit<AttributionSettings, 'sources'>;
  for (const config of configs) {
    const l = layer(config);
    if (l.enabled !== undefined) result.enabled = l.enabled;
    if (l.repository !== undefined) result.repository = l.repository;
    Object.assign(result.badge, l.badge);
    Object.assign(result.readme, l.readme);
    Object.assign(result.metadata, l.metadata);
    if (l.fokerFile) {
      const { path, ...rest } = l.fokerFile;
      Object.assign(result.fokerFile, rest);
      if (path !== undefined) result.fokerFile = { ...result.fokerFile, path, explicitPath: true };
    }
  }
  return result;
}

/** Ruta de la configuración global: `$XDG_CONFIG_HOME/foker/attribution.json` o `%APPDATA%\foker\attribution.json`. */
export function globalAttributionPath(env: NodeJS.ProcessEnv = process.env, baseDir?: string): string {
  const base =
    baseDir ??
    (process.platform === 'win32'
      ? (env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'))
      : (env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config')));
  return join(base, 'foker', 'attribution.json');
}

async function readJsonFile(path: string, label: string): Promise<unknown> {
  const notRegular = () => new FokerError('FKR-INP-001', `${label}: debe ser un archivo regular (no un enlace)`);
  let handle: FileHandle;
  try {
    // One descriptor for check and read: nothing can swap the path between them.
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const failed = await classifyFailedOpen(error, path);
    if (failed === 'missing') return undefined;
    if (failed === 'symlink' || failed === 'directory') throw notRegular();
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    if (code === 'ELOOP' || code === 'EISDIR') throw notRegular();
    throw error;
  }
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw notRegular();
    // Platforms without O_NOFOLLOW (Windows) follow links on open: detect them after the fact.
    if (!(await assertOpenedPathIsRegular(handle, path))) throw notRegular();
    const tooLarge = () => new FokerError('FKR-CFG-001', `${label}: supera ${MAX_CONFIG_BYTES} bytes`);
    if (info.size > MAX_CONFIG_BYTES) throw tooLarge();
    const bytes = await readHandleBounded(handle, MAX_CONFIG_BYTES);
    if (!bytes) throw tooLarge();
    text = bytes.toString('utf8');
  } finally {
    await handle.close();
  }
  try {
    return JSON.parse(text.replace(/^﻿/, ''));
  } catch (error) {
    throw new FokerError('FKR-CFG-001', `${label}: JSON inválido: ${(error as Error).message}`);
  }
}

/** Configuración global validada, o `undefined` si no existe. */
export async function readGlobalAttribution(path: string): Promise<AttributionConfig | undefined> {
  const data = await readJsonFile(path, path);
  if (data === undefined) return undefined;
  const result = validate<AttributionConfig>('foker-project#/$defs/attribution', data);
  if (!result.ok) throw new FokerError('FKR-CFG-001', `${path}: ${formatIssues(result.issues)}`);
  return result.value;
}

/** Valida un documento `.foker/project.json` ya parseado. */
export function validateProjectFile(data: unknown, label = ATTRIBUTION_PROJECT_FILE): FokerProject {
  const version = (data as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (typeof version === 'number' && version > 1)
    throw new FokerError(
      'FKR-CFG-001',
      `${label}: schemaVersion ${version} es de una versión más reciente de Foker; actualiza Foker`,
    );
  const result = validate<FokerProject>('foker-project', data);
  if (!result.ok) throw new FokerError('FKR-CFG-001', `${label}: ${formatIssues(result.issues)}`);
  return result.value;
}

/** Lee `.foker/project.json` (sin seguir enlaces). `undefined` si no existe. */
export async function readProjectFile(root: string): Promise<FokerProject | undefined> {
  const data = await readJsonFile(join(root, ATTRIBUTION_PROJECT_FILE), ATTRIBUTION_PROJECT_FILE);
  return data === undefined ? undefined : validateProjectFile(data);
}

export interface ResolvedAttribution {
  settings: AttributionSettings;
  project: FokerProject | undefined;
  global: AttributionConfig | undefined;
  globalPath: string;
}

/** Configuración efectiva de un proyecto: valores por defecto < global < `.foker/project.json`. */
export async function resolveAttribution(
  root: string,
  options: { env?: NodeJS.ProcessEnv; configDir?: string } = {},
): Promise<ResolvedAttribution> {
  const globalPath = globalAttributionPath(options.env, options.configDir);
  const global = await readGlobalAttribution(globalPath);
  const project = await readProjectFile(root);
  const settings: AttributionSettings = {
    ...mergeAttribution(global, project?.attribution),
    sources: {
      ...(global ? { global: globalPath } : {}),
      ...(project?.attribution ? { local: ATTRIBUTION_PROJECT_FILE } : {}),
    },
  };
  return { settings, project, global, globalPath };
}

/**
 * Forma compacta de la configuración efectiva para `.foker/project.json`: booleanos donde todo es
 * por defecto, objetos donde algo difiere. Congelarla en el proyecto evita que colaboradores con
 * configuraciones globales distintas generen contenidos distintos.
 */
export function compactAttribution(settings: Omit<AttributionSettings, 'sources'>): AttributionConfig {
  const d = DEFAULT_ATTRIBUTION;
  const out: AttributionConfig = { enabled: settings.enabled };
  if (settings.repository !== d.repository) out.repository = settings.repository;
  const { enabled: badgeOn, ...badge } = settings.badge;
  out.badge =
    badge.label === d.badge.label && badge.color === d.badge.color && badge.style === d.badge.style
      ? badgeOn
      : { enabled: badgeOn, ...badge };
  const { enabled: readmeOn, ...readme } = settings.readme;
  if (readme.position !== d.readme.position || readme.create !== d.readme.create || !readmeOn)
    out.readme =
      readme.position === d.readme.position && readme.create === d.readme.create ? readmeOn : settings.readme;
  const file = settings.fokerFile;
  out.markdownFile =
    file.explicitPath || file.template
      ? {
          enabled: file.enabled,
          ...(file.explicitPath ? { path: file.path } : {}),
          ...(file.template ? { template: file.template } : {}),
        }
      : file.enabled;
  out.metadata = settings.metadata.enabled;
  return out;
}
