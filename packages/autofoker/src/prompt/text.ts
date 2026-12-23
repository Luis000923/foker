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

/** Longest run without white space that reaches redaction and the matchers. */
export const MAX_RUN = 200;

/**
 * Bounds any input before it is redacted or matched: redaction cost grows steeply with the length of one
 * unbroken run, and nothing a person writes needs one longer than MAX_RUN.
 */
export function bounded(value: string, max = 16 * 1024): string {
  return value.slice(0, max).replace(new RegExp(`\\S{${MAX_RUN + 1},}`, 'g'), '[omitted]');
}

/** A project-controlled name inside the brief: one line, no control characters, no backticks. */
export function inert(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/`/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}
