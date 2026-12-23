/** Text taken from images, SVG files or notes is untrusted data: clean it, redact it and cap it. */
import { redactSecrets } from '@foker/policy';

export type Redactor = (text: string) => string;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control and bidi characters are removed on purpose.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

export interface CleanText {
  text: string;
  truncated: boolean;
  redacted: boolean;
}

/** Removes control characters and empty lines, redacts secrets (catalog plus `redact`) and only then caps. */
export function cleanText(value: string, max: number, redact?: Redactor): CleanText {
  const plain = value
    .replace(CONTROL, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  const safe = redactSecrets(redact ? redact(plain) : plain);
  return { text: safe.slice(0, max), truncated: safe.length > max, redacted: safe !== plain };
}
