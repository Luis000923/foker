import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './requirements/index.js';

/**
 * What a person chooses for themselves in this copy of the project. It lives in the local state of Foker, which Git
 * ignores: another person of the same project has other preferences, and changing one is not a change of the project.
 */
export const PERSONAL_PATH = '.foker/personal.json';
export type InteractionLanguage = 'es' | 'en';
const LANGUAGES: readonly unknown[] = ['es', 'en'];

/** The language that this person chose, or undefined. A file that cannot be read counts as no choice. */
export async function personalLanguage(root: string): Promise<InteractionLanguage | undefined> {
  try {
    const value = (JSON.parse(await readFile(join(root, PERSONAL_PATH), 'utf8')) as { language?: unknown }).language;
    return LANGUAGES.includes(value) ? (value as InteractionLanguage) : undefined;
  } catch {
    return undefined;
  }
}

export async function savePersonalLanguage(root: string, language: InteractionLanguage): Promise<void> {
  await mkdir(join(root, '.foker'), { recursive: true, mode: 0o700 });
  await writeFileAtomic(root, PERSONAL_PATH, `${JSON.stringify({ language })}\n`);
}

/** The language to speak to this person: their own choice first, then the one of the project. */
export async function interactionLanguage(
  root: string,
  config: { integrations: { language?: string } },
): Promise<InteractionLanguage | undefined> {
  const project = config.integrations.language;
  return (await personalLanguage(root)) ?? (LANGUAGES.includes(project) ? (project as InteractionLanguage) : undefined);
}
