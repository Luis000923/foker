/** Accent-free lowercase form used by every matcher of the prompt engine. */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Folded words of a text. */
export function words(text: string): string[] {
  return fold(text)
    .replace(/['’]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

export const wordSet = (list: string): ReadonlySet<string> => new Set(list.split(' '));
