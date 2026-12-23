/**
 * Data protection for Autofoker state (ADR-054 rev. 2). One place decides what free text may be persisted or
 * exported: every write of state.json, decisions, checkpoints, logs and the handoff, and every CLI output of
 * `foker autofoker`, goes through it.
 *
 * It reuses the secret patterns of @foker/engine (#24) and adds rules for formats they do not cover. Pattern
 * matching is a safety net, not a guarantee: a secret in an unknown format, split across fields or encoded is
 * not recognised. Keep secrets out of task text; Foker never reads .env files into state.
 */
import { createHash } from 'node:crypto';
import { findJwtSpans, redactSecrets } from '@foker/engine';
import type { AutofokerState } from '@foker/schemas';

// biome-ignore lint/suspicious/noControlCharactersInRegex: control and bidi characters are removed on purpose.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

const KEY_NAMES = 'password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret';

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
  const key = new RegExp(KEY_NAMES, 'i');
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
export function redact(text: string): string {
  // Provider keys with an sk- prefix (OpenAI, Anthropic, …).
  let out = redactSecrets(text).replace(/\bsk-(?:[a-z]+-)?[A-Za-z0-9_-]{20,}/g, '[REDACTED:api-key]');
  out = redactAssignments(redactUrlPasswords(out));
  // Bearer tokens and JWTs.
  return redactJwts(out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g, '$1[REDACTED]'));
}

/** Removes control and bidi characters and redacts secrets, keeping the text and its line breaks as written. */
export function cleanText(value: string): string {
  return redact(value.replace(CONTROL, ' '));
}

/** Removes control and bidi characters, collapses spaces, redacts secrets and only then caps the length. */
export function sanitizeText(value: string, max: number): string {
  return redact(value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()).slice(0, max);
}

const SECRET_KEY = new RegExp(`^(?:[\\w-]*?)(?:${KEY_NAMES})$`, 'i');

/**
 * Redacts every string inside a JSON-like value (outputs, log records). A string under a key that names a
 * secret (`token`, `api_key`, `clientSecret`…) is redacted whatever it looks like. Non-strings are kept.
 */
export function protectDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map(protectDeep) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      out[k] = typeof v === 'string' && SECRET_KEY.test(k) ? '[REDACTED]' : protectDeep(v);
    return out as T;
  }
  return value;
}

/** Free-text fields of the state; ids, globs, statuses and hashes are not free text. */
export function protectState(state: AutofokerState): AutofokerState {
  if (state.objective) state.objective = redact(state.objective);
  for (const item of state.items) {
    item.title = redact(item.title);
    if (item.description) item.description = redact(item.description);
    if (item.acceptance) item.acceptance = item.acceptance.map(redact) as typeof item.acceptance;
    if (item.errors) item.errors = item.errors.map(redact) as typeof item.errors;
    if (item.next_action) item.next_action = redact(item.next_action);
  }
  return state;
}

/**
 * Minimisation: checkpoints and the session lease need to tell actors apart, not to know who they are. An
 * actor such as `cli:<os user>` becomes `cli:<12 hex>`; the same actor always maps to the same value.
 */
export function minimizeActor(actor: string | null | undefined): string | null {
  if (!actor) return null;
  if (/^[a-z][\w-]*:[0-9a-f]{12}$/.test(actor)) return actor;
  const prefix = /^([a-z][\w-]*):/i.exec(actor)?.[1]?.toLowerCase() ?? 'actor';
  return `${prefix}:${createHash('sha256').update(actor).digest('hex').slice(0, 12)}`;
}
