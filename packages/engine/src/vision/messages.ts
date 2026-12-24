/** Errors of the Vision Engine carry their Spanish text too: the CLI shows it in projects set to Spanish. */
import { FokerError, type FokerErrorCode } from '@foker/core';

export type VisionLanguage = 'es' | 'en';

export function visionError(code: FokerErrorCode, en: string, es: string): FokerError {
  return Object.assign(new FokerError(code, en), { es });
}

/** The message of `error` in `language`, when it has one. */
export function visionMessage(error: Error, language: VisionLanguage | undefined): string {
  const es = (error as { es?: unknown }).es;
  return language === 'es' && typeof es === 'string' ? es : error.message;
}
