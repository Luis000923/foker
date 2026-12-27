import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { COMPACT_MODES, type CompactMode } from './exec/compact.js';
import { PERSONAL_PATH, personal } from './personal-file.js';
import { writeFileAtomic } from './requirements/index.js';

/**
 * What a person chooses for themselves in this copy of the project. It lives in the local state of Foker, which Git
 * ignores: another person of the same project has other preferences, and changing one is not a change of the project.
 */
export { PERSONAL_PATH };
export type InteractionLanguage = 'es' | 'en';
const LANGUAGES: readonly unknown[] = ['es', 'en'];

/** Changes one choice and keeps the others, also those of a later version. `undefined` takes the choice away. */
async function savePersonal(root: string, change: Record<string, unknown>): Promise<void> {
  const next = { ...(await personal(root)), ...change };
  await mkdir(join(root, '.foker'), { recursive: true, mode: 0o700 });
  await writeFileAtomic(root, PERSONAL_PATH, `${JSON.stringify(next)}\n`);
}

/** The language that this person chose, or undefined. */
export async function personalLanguage(root: string): Promise<InteractionLanguage | undefined> {
  const { language } = await personal(root);
  return LANGUAGES.includes(language) ? (language as InteractionLanguage) : undefined;
}
export const savePersonalLanguage = (root: string, language: InteractionLanguage) => savePersonal(root, { language });

/** How much this person wants Foker to shorten tool output for their agents (ADR-077). `off` until they choose. */
export async function compactMode(root: string): Promise<CompactMode> {
  const { compact } = await personal(root);
  return (COMPACT_MODES as readonly unknown[]).includes(compact) ? (compact as CompactMode) : 'off';
}
export const saveCompactMode = (root: string, mode: CompactMode) =>
  savePersonal(root, { compact: mode === 'off' ? undefined : mode });

/** The language to speak to this person: their own choice first, then the one of the project. */
export async function interactionLanguage(
  root: string,
  config: { integrations: { language?: string } },
): Promise<InteractionLanguage | undefined> {
  const project = config.integrations.language;
  return (await personalLanguage(root)) ?? (LANGUAGES.includes(project) ? (project as InteractionLanguage) : undefined);
}

/** Days that a log is kept, or undefined for no limit of time. */
export const saveLogDays = (root: string, days: number | undefined) => savePersonal(root, { log_days: days });
