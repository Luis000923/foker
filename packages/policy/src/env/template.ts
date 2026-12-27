import { commentTellsSecret } from '../secrets/comments.js';
import { scanText } from '../secrets/index.js';

/**
 * A template of environment variables (`.env.example`) is versioned on purpose, but its name proves nothing: somebody
 * may have copied the real values. This says which lines are not evidently harmless. It fails closed: what it does not
 * recognize is reported, and then a person decides. A real password that is an ordinary word under a name that does not
 * sound secret cannot be told from a setting; that limit is the same as for any other file.
 */

/** `.env.example`, `.env.testing.sample`, `env.template`: nothing else is read as a template. */
export const ENV_TEMPLATE_NAME_RE = /^\.?env(?:\.[\w-]+)*\.(?:example|sample|template)$/i;

const SECRET_NAME =
  /SECRET|TOKEN|KEY|PASS|CLAVE|CONTRASE|PWD|PRIVATE|CREDENTIAL|SALT|SIGNATURE|DSN|COOKIE|CERT|AUTH|WEBHOOK|DATABASE_URL|(?:^|_)(?:PW|PIN|OTP|SEED|JWT)(?:_|$)/i;
const EMPTY = /^(?:|null|none|nil|undefined|true|false|yes|no|on|off)$/i;
/** `<your key>`, `xxxx`, `changeme`, `your_api_key`, `****`: the whole value, never a part of it. */
const PLACEHOLDER =
  /^(?:<[a-z][a-z _./-]{0,78}>|x{3,}|\*{3,}|\.{3}|example|dummy|todo|changeme|changeit|your(?:key|token|secret|password)|(?:change|your|replace|put|insert|example|dummy)(?:[-_ ][a-z]{1,12}){0,5}[-_ ](?:me|it|this|here|value|key|secret|token|password|pass|id|name|user|username|url|string|production))$/i;
/** A name that comes before a secret in the prose of a comment. */
const TOLD = /pass|pwd|secret|token|credential|clave|contrase/i;
const TOLD_LAST = /(?:api.?key|(?:^|[^a-z])(?:pin|pw|otp))$/i;
/** `${APP_NAME}`: another variable of the same file. */
const REFERENCE = /^\$(?:\{[A-Za-z_]\w*\}|[A-Z_][A-Z0-9_]*)$/;
const EXAMPLE_HOST =
  /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|(?:[\w-]+\.)*example(?:\.(?:com|org|net))?|(?:[\w-]+\.)+(?:test|invalid|localhost))$/i;

/** Words and numbers that a person writes in a setting: `database`, `us-east-1`, `storage/app.json`, `America/Lima`. */
function plain(value: string): boolean {
  if (value.length > 64) return false;
  return value.split(/[\s/._:,-]+/).every((part) => /^(?:[A-Z]?[a-z]{0,15}|[A-Z]{0,12}|\d{0,6})$/.test(part));
}

function harmless(name: string, value: string): boolean {
  if (EMPTY.test(value) || PLACEHOLDER.test(value) || REFERENCE.test(value)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const nobody = [url.username, url.password]
        .map(decodeURIComponent)
        .every((v) => EMPTY.test(v) || PLACEHOLDER.test(v));
      return nobody && !url.search && !url.hash && EXAMPLE_HOST.test(url.hostname) && plain(url.pathname);
    } catch {
      return false;
    }
  }
  if (SECRET_NAME.test(name)) return false;
  const mail = /^[\w.+-]{1,64}@([\w.-]+)$/.exec(value);
  return mail ? EXAMPLE_HOST.test(mail[1] as string) : plain(value);
}

/**
 * Whether the prose of a comment may give a secret away: `password: hunter2`, `Summer-2024!` (letters and digits, or a
 * symbol of a password, between two spaces), `sunshine is the prod pass`. A secret made of ordinary words in any other sentence is not seen.
 */
function tells(comment: string): boolean {
  const odd = (word: string) => {
    if ((/\p{L}/u.test(word) && /\p{N}/u.test(word)) || /[\p{L}\p{N}][@$%^&*!~]+[\p{L}\p{N}]/u.test(word))
      return !(/:\/\/|@/.test(word) && harmless('', word));
    return false;
  };
  if (comment.split(/[\s()[\],;"'`]+/).some(odd) || commentTellsSecret(comment)) return true;
  // `Summer(2024)`: the same with a bracket or a comma as the symbol. `crypt(3)` is a page of a manual.
  if (/\p{L}[()[\]{},;]{1,3}\d{3}/u.test(comment)) return true;
  const words = comment
    .replace(/[:=]/g, ' $& ')
    .split(' ')
    .filter((w) => w.trim());
  if (TOLD.test(comment) && /(?:^|\s)(?:is|was|es|era)\s/i.test(comment)) return true;
  return words.some((w, i) => {
    if (i === 0 || (w !== ':' && w !== '=')) return false;
    const told = words[i + 1];
    if (told === undefined || PLACEHOLDER.test(told)) return false;
    const name = words.slice(Math.max(0, i - 2), i).join(' ');
    return TOLD.test(name) || TOLD_LAST.test(name);
  });
}

/** The value of an assignment without its quotes, and the comment after it. */
function assigned(text: string): { value: string; comment: string } {
  const end = /^["']/.test(text) ? text.indexOf(text[0] as string, 1) : -1;
  if (end > 0) {
    const rest = text.slice(end + 1).trim();
    if (!rest || rest.startsWith('#')) return { value: text.slice(1, end), comment: rest };
  }
  const at = text.startsWith('#') ? 0 : text.search(/\s#/);
  return at < 0 ? { value: text, comment: '' } : { value: text.slice(0, at).trim(), comment: text.slice(at).trim() };
}

/** A template is short. What is longer is not read line by line. */
export const ENV_TEMPLATE_MAX_CHARS = 64 * 1024;

/** Lines of a template whose value may be real, as `NAME (line 3)`. Never the value. Empty: nothing in it is a secret. */
export function realValues(text: string): string[] {
  if (text.length > ENV_TEMPLATE_MAX_CHARS) return ['too long for a template'];
  const found = new Map<number, string>();
  for (const f of scanText(text)) found.set(f.line ?? 1, `line ${f.line ?? 1}`);
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    const comment = line.startsWith('#');
    // A setting that is off keeps its value in sight, so it is read like the others.
    const body = line.replace(/^#+/, '').trim();
    const equals = body.indexOf('=');
    const name = body
      .slice(0, Math.max(0, equals))
      .replace(/^export\s/, '')
      .trim();
    if (!/^[A-Za-z_]\w*$/.test(name)) {
      if (!comment || tells(body)) found.set(i + 1, `line ${i + 1}`);
      continue;
    }
    // Prose with an equals sign is not a setting: in a comment only names in capitals count.
    if (comment && !/^[A-Z][A-Z0-9_]*$/.test(name)) {
      if (tells(body)) found.set(i + 1, `line ${i + 1}`);
      continue;
    }
    const { value, comment: after } = assigned(body.slice(equals + 1).trim());
    // Beside a secret, no comment is known to be harmless.
    if (!harmless(name, value) || (after && (SECRET_NAME.test(name) || tells(after))))
      found.set(i + 1, `${name.slice(0, 60)} (line ${i + 1})`);
  }
  return [...found].sort((a, b) => a[0] - b[0]).map(([, where]) => where);
}
