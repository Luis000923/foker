/** Text taken from images, SVG files or notes is untrusted data: clean it, redact it and cap it. */
import { redactSecrets } from '@foker/policy';

export type Redactor = (text: string) => string;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are removed on purpose.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
/** Characters that draw nothing (zero width, bidi, tags): removed, so that they cannot split a secret. */
const INVISIBLE = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
const SEPARATORS = /[\u2028\u2029]/g;
const PEM_BEGIN = '-----BEGIN ';

export interface CleanText {
  text: string;
  truncated: boolean;
  redacted: boolean;
}

/** One line that is safe to print: nothing that moves the cursor, breaks the line or hides text. */
export function printable(value: string): string {
  return value
    .replace(INVISIBLE, '?')
    .replace(SEPARATORS, '?')
    .replace(/\p{Cc}/gu, '?');
}

/**
 * The part of a long text that is examined. It ends at a space and never inside a PEM block, so that the cut
 * cannot leave half a secret that no rule recognises.
 */
export function bounded(value: string, max: number): string {
  const window = Math.max(64 * 1024, max * 16);
  if (value.length <= window) return value;
  let end = window;
  while (end > 0 && !/\s/.test(value[end] as string)) end--;
  const head = value.slice(0, end);
  const begin = head.lastIndexOf(PEM_BEGIN);
  return begin >= 0 && head.indexOf('-----END ', begin) < 0 ? head.slice(0, begin) : head;
}

/** Drops invisible characters and blanks runs and control characters; separators become new lines. */
export function normalize(value: string): string {
  return value
    .replace(INVISIBLE, '')
    .replace(SEPARATORS, '\n')
    .replace(CONTROL, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** Catalog secrets plus whatever `redact` adds. */
export const redactText = (text: string, redact?: Redactor) => redactSecrets(redact ? redact(text) : text);

/** Removes control characters and empty lines, redacts secrets (catalog plus `redact`) and only then caps. */
export function cleanText(value: string, max: number, redact?: Redactor): CleanText {
  const examined = bounded(value, max);
  const plain = normalize(examined);
  const safe = redactText(plain, redact);
  return {
    text: safe.slice(0, max),
    truncated: examined.length < value.length || safe.length > max,
    redacted: safe !== plain,
  };
}
