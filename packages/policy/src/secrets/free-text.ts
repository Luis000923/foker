import { findJwtSpans, redactSecrets } from './index.js';

/** Words that make a key name a secret. */
export const SECRET_KEY_NAMES =
  'password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret';

/*
 * Formats the shared catalog does not redact (checked with synthetic values in protect.test.ts). Each rule runs
 * in linear time: it sees hostile text (tasks, OCR, SVG), and a backtracking pattern over a long run of the same
 * word is a denial of service (redact-linear.test.ts compares them with the expressions they replace).
 */

/** Credentials in URLs: scheme://user:password@host. Anchored on `://`; the scheme is checked backwards. */
function redactUrlPasswords(text: string): string {
  return text.replace(/:\/\/([^\s:/@]+):[^\s@/]+@/g, (match, user: string, at: number) => {
    for (let i = at - 1; i >= 0 && /[a-z0-9+.-]/i.test(text[i] as string); i--)
      if (/[a-z]/i.test(text[i] as string) && !/\w/.test(text[i - 1] ?? '')) return `://${user}:[REDACTED]@`;
    return match;
  });
}

/** Assignments whose key names a secret: password=..., "apiKey": "...", token: ... Each word is tried once. */
function redactAssignments(text: string): string {
  const words = /[\w-]+/g;
  const key = new RegExp(SECRET_KEY_NAMES, 'i');
  const separator = /["']?\s*[:=]\s*["']?(?=[^\s"',;]{4})/y;
  const value = /[^\s"',;]+/y;
  let out = '';
  let copied = 0;
  for (let word = words.exec(text); word; word = words.exec(text)) {
    if (!key.test(word[0])) continue;
    separator.lastIndex = words.lastIndex;
    if (!separator.test(text)) continue;
    const start = separator.lastIndex;
    value.lastIndex = start;
    value.test(text);
    out += `${text.slice(copied, start)}[REDACTED]`;
    copied = value.lastIndex;
    words.lastIndex = copied;
  }
  return out + text.slice(copied);
}

function redactJwts(text: string): string {
  let out = '';
  let copied = 0;
  for (const span of findJwtSpans(text, 8, 8, false)) {
    out += `${text.slice(copied, span.index)}[REDACTED:jwt]`;
    copied = span.index + span.value.length;
  }
  return out + text.slice(copied);
}

/** Redacts every recognised secret in `text`. Values already redacted stay as they are. */
export function redactFreeText(text: string): string {
  // Provider keys with an sk- prefix (OpenAI, Anthropic, …).
  let out = redactSecrets(text).replace(/\bsk-(?:[a-z]+-)?[A-Za-z0-9_-]{20,}/g, '[REDACTED:api-key]');
  out = redactAssignments(redactUrlPasswords(out));
  // Bearer tokens and JWTs.
  return redactJwts(out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g, '$1[REDACTED]'));
}
