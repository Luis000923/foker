import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Choices of one person in one copy of the project. */
export const PERSONAL_PATH = '.foker/personal.json';

/** A file that cannot be read counts as no choice. */
export async function personal(root: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(join(root, PERSONAL_PATH), 'utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
