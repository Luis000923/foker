import { redactSecrets, scanText } from '../secrets/index.js';

export type EnvKind = 'secret' | 'public';
export type EnvType = 'url' | 'integer' | 'boolean' | 'enum' | 'string' | 'empty';
export interface EnvEntry {
  name: string;
  kind: EnvKind;
  type: EnvType;
  /** Nunca longitud, prefijo ni fragmentos de un secreto. En URL secreta solo el esquema. */
  format: string | null;
  purpose: string | null;
  /** Literal si es público; `__FOKER_SECRET_<NAME>__` si es secreto. */
  value: string;
  sources: ('env' | 'example')[];
  required: boolean;
}
export interface ParsedEnvLine {
  name: string;
  value: string;
  comment: string | null;
  line: number;
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_NAME_RE =
  /SECRET|TOKEN|KEY|PASSWORD|PASSWD|PWD|PASS|PRIVATE|CREDENTIAL|AUTH|SALT|COOKIE|SESSION|SIGNATURE|CERT|DSN|DATABASE_URL|CONNECTION|WEBHOOK/i;
const PLACEHOLDER_VALUE_RE = /changeme|your_|xxx|<[^>]*>|example/i;
const BOOLEAN_RE = /^(?:true|false|yes|no|on|off|0|1)$/i;
const ENUM_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,23}$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);

export function placeholder(name: string): string {
  return `__FOKER_SECRET_${name}__`;
}

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let result = 0;
  for (const count of counts.values()) {
    const p = count / [...value].length;
    result -= p * Math.log2(p);
  }
  return result;
}

function parseValue(raw: string): { value: string; inline: string | null } {
  const text = raw.trim();
  const quote = text[0];
  if (quote === '"' || quote === "'") {
    let end = -1;
    for (let i = 1; i < text.length; i++) {
      if (quote === '"' && text[i] === '\\') {
        i++;
        continue;
      }
      if (text[i] === quote) {
        end = i;
        break;
      }
    }
    if (end > 0) {
      const rest = text.slice(end + 1).trim();
      return { value: text.slice(1, end), inline: rest.startsWith('#') ? rest.slice(1).trim() || null : null };
    }
  }
  const hash = text.search(/(?:^|\s)#/);
  if (hash >= 0)
    return { value: text.slice(0, hash).trim(), inline: text.slice(text.indexOf('#', hash) + 1).trim() || null };
  return { value: text, inline: null };
}

export function parseEnv(text: string): ParsedEnvLine[] {
  const out = new Map<string, ParsedEnvLine>();
  let block: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (line === '') {
      block = [];
      continue;
    }
    if (line.startsWith('#')) {
      const c = line.replace(/^#+/, '').trim();
      if (c) block.push(c);
      continue;
    }
    const m = /^(?:export\s+)?([^=\s]+)\s*=(.*)$/.exec(line);
    const above = block.length ? block.join(' ') : null;
    block = [];
    if (!m || !NAME_RE.test(m[1] ?? '')) continue;
    const { value, inline } = parseValue(m[2] ?? '');
    const name = m[1] as string;
    out.delete(name);
    out.set(name, { name, value, comment: above ?? inline, line: i + 1 });
  }
  return [...out.values()];
}

const PUBLIC_INTEGER_NAME_RE =
  /(^|_)(PORT|TIMEOUT|TTL|RETRIES|RETRY|WORKERS|THREADS|CONCURRENCY|LIMIT|MAX|MIN|SIZE|COUNT|INTERVAL|DELAY|MS|SECONDS|DAYS|VERSION)(_|$)/i;
const PUBLIC_ENUM_NAME_RE =
  /(^|_)(ENV|ENVIRONMENT|MODE|LEVEL|STAGE|REGION|LOCALE|LANG|LANGUAGE|TZ|TIMEZONE|PROFILE|FORMAT|DRIVER|PROVIDER|HOST|HOSTNAME)$/i;

function parseUrl(value: string): URL | null {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLocalPlainUrl(url: URL): boolean {
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    LOCAL_HOSTS.has(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.search
  );
}

function inferType(value: string): { type: EnvType; url: URL | null } {
  if (value === '') return { type: 'empty', url: null };
  const url = parseUrl(value);
  if (url) return { type: 'url', url };
  if (BOOLEAN_RE.test(value)) return { type: 'boolean', url: null };
  if (/^\d{1,10}$/.test(value)) return { type: 'integer', url: null };
  if (ENUM_RE.test(value)) return { type: 'enum', url: null };
  return { type: 'string', url: null };
}

function classify(
  name: string,
  value: string,
  placeholderLike: boolean,
): { kind: EnvKind; type: EnvType; url: URL | null } {
  const inferred = inferType(value);
  const secretByName = SECRET_NAME_RE.test(name);
  const hasFindings = value !== '' && scanText(value).length > 0;
  if (secretByName || hasFindings) return { kind: 'secret', ...inferred };
  if (placeholderLike) {
    const type: EnvType = inferred.type === 'url' || inferred.type === 'empty' ? inferred.type : 'string';
    return { kind: 'public', type, url: inferred.url };
  }
  if (inferred.url) {
    if (isLocalPlainUrl(inferred.url)) return { kind: 'public', ...inferred };
    return { kind: 'secret', ...inferred };
  }
  if (value.length >= 16 && entropy(value) >= 3.5) return { kind: 'secret', ...inferred };
  // Fail-closed: un valor corto con nombre inocuo (`ADMIN=hunter2`, `DB_PW=1234`) puede ser una credencial.
  // Solo se muestran literales vacíos, booleanos y enteros o enums cuyo nombre indica configuración.
  if (inferred.type === 'empty' || inferred.type === 'boolean') return { kind: 'public', ...inferred };
  if (inferred.type === 'integer' && PUBLIC_INTEGER_NAME_RE.test(name)) return { kind: 'public', ...inferred };
  if (inferred.type === 'enum' && PUBLIC_ENUM_NAME_RE.test(name)) return { kind: 'public', ...inferred };
  return { kind: 'secret', ...inferred };
}

function formatOf(type: EnvType, url: URL | null): string | null {
  if (type === 'url') return `url(${(url?.protocol ?? '').replace(/:$/, '')})`;
  if (type === 'integer' || type === 'boolean') return type;
  return null;
}

export function describeEnv(input: { env?: string | null; example?: string | null }): EnvEntry[] {
  const env = new Map(parseEnv(input.env ?? '').map((e) => [e.name, e]));
  const example = new Map(parseEnv(input.example ?? '').map((e) => [e.name, e]));
  const names = [...new Set([...env.keys(), ...example.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return names.map((name) => {
    const fromEnv = env.get(name);
    const fromExample = example.get(name);
    const source = fromEnv ?? fromExample;
    const value = source?.value ?? '';
    const placeholderLike = !fromEnv && value !== '' && PLACEHOLDER_VALUE_RE.test(value);
    const { kind, type, url } = classify(name, value, placeholderLike);
    // Solo los comentarios del ejemplo: los del .env real pueden contener credenciales sin formato conocido.
    let purpose = fromExample?.comment ?? null;
    if (purpose !== null) {
      purpose = redactSecrets(purpose).replace(/\s+/g, ' ').trim() || null;
      if (purpose !== null && kind === 'secret' && value !== '' && purpose.includes(value)) purpose = null;
    }
    return {
      name,
      kind,
      type,
      format: formatOf(type, url),
      purpose,
      value: kind === 'secret' ? placeholder(name) : value,
      sources: [...(fromEnv ? (['env'] as const) : []), ...(fromExample ? (['example'] as const) : [])],
      required: Boolean(fromExample),
    };
  });
}

export function renderSafeEnv(entries: EnvEntry[]): string {
  let out = '';
  for (const e of entries) {
    if (e.purpose) out += `# ${e.purpose.replace(/\s+/g, ' ')}\n`;
    out += `${e.name}=${e.kind === 'secret' ? placeholder(e.name) : e.value}\n`;
  }
  return out;
}
