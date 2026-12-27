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
  /SECRET|TOKEN|KEY|PASS|PWD|PRIVATE|CREDENTIAL|SALT|SIGNATURE|DSN|COOKIE|CERT|AUTH|WEBHOOK|DATABASE_URL|(?:^|_)(?:PW|PIN|OTP|SEED|JWT)(?:_|$)/i;
const EMPTY = /^(?:|null|none|nil|undefined|true|false|yes|no|on|off)$/i;
/** `<your key>`, `xxxx`, `changeme`, `your_api_key`, `****`: the whole value, never a part of it. */
const PLACEHOLDER =
  /^(?:<[^<>]{0,80}>|x{3,}|\*{3,}|\.{3}|(?:change|your|replace|put|insert|example|dummy|todo)(?:[-_ ]?[a-z]{1,12}){0,6})$/i;
/** `${APP_NAME}`: another variable of the same file. */
/** `password: hunter2` written in a comment. */
const TOLD = /(?:pass\w*|pwd|secret|token|api.?key|credential)s?\s*[:=]\s*(\S+)/i;
const REFERENCE = /^\$\{?[A-Za-z_]\w*\}?$/;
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

/** Lines of a template whose value may be real, as `NAME (line 3)`. Never the value. Empty: nothing in it is a secret. */
export function realValues(text: string): string[] {
  const found = new Map<number, string>();
  for (const f of scanText(text)) found.set(f.line ?? 1, `line ${f.line ?? 1}`);
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    // A setting that is off keeps its value in sight, so it is read like the others.
    const body = line.replace(/^#+\s*/, '');
    const m = /^(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(body);
    if (!m) {
      const told = TOLD.exec(line)?.[1];
      if ((line && !line.startsWith('#')) || (told && !PLACEHOLDER.test(told))) found.set(i + 1, `line ${i + 1}`);
      continue;
    }
    // Prose with an equals sign is not a setting: in a comment only names in capitals count.
    if (line.startsWith('#') && !/^[A-Z][A-Z0-9_]*$/.test(m[1] as string)) continue;
    const name = m[1] as string;
    const text = m[2] as string;
    const quoted = /^(["'])(.*?)\1\s*(?:#.*)?$/.exec(text);
    const value = quoted ? (quoted[2] as string) : text.replace(/(?:^|\s)#.*$/, '').trim();
    if (!harmless(name, value)) found.set(i + 1, `${name.slice(0, 60)} (line ${i + 1})`);
  }
  return [...found].sort((a, b) => a[0] - b[0]).map(([, where]) => where);
}
