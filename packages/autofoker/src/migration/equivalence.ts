import { FokerError } from '@foker/engine';
import { parse } from 'yaml';
import { redact } from '../protect.js';

/**
 * Functional equivalence: the same requests go to the original and to the new application, and what a visitor would
 * notice is compared. It talks only to this computer, so it cannot reach a production server, and it follows no
 * redirect: a redirect is a result to compare.
 */

export const FIELDS = ['status', 'location', 'type', 'title', 'text', 'json', 'seo', 'forms'] as const;
export type Field = (typeof FIELDS)[number];
const DEFAULT_FIELDS: readonly Field[] = ['status', 'location', 'type', 'title', 'text', 'json'];

export interface Step {
  method: string;
  path: string;
  /** Address in the new application, when no rule of `paths` gives it. */
  target_path?: string;
  /** Fields of a form. The hidden fields of the form that holds them in the previous page are added, as a browser does. */
  form?: Record<string, string>;
  json?: unknown;
  headers?: Record<string, string>;
  compare?: Field[];
  /** The old address must redirect permanently to the new one in the new application. */
  redirects?: boolean;
}
export interface Scenario {
  id: string;
  title: string;
  covers: string[];
  steps: Step[];
  /**
   * For what a request cannot show, as the state of a page after a click: two JSON files that the same script of the
   * project wrote against each application. The report says that the evidence is a file.
   */
  snapshot?: { original: string; migrated: string };
  /** Known differences that a person has to accept. They never count as verified. */
  differences?: { step: number; field: Field; reason: string }[];
}
export interface ScenarioFile {
  schema_version: 1;
  migration: string;
  /** Address rules, as in `/product.php?id={id}` to `/products/{id}`. */
  paths: { from: string; to: string }[];
  /** Values that change on every run (dates, tokens). They are listed in the report. */
  ignore: { pattern: string; reason: string }[];
  scenarios: Scenario[];
}

export interface Observed {
  status: number;
  location: string | null;
  type: string;
  title: string | null;
  text: string | null;
  json: string | null;
  seo: string | null;
  forms: string | null;
}

export type Verdict = 'VERIFIED' | 'PARTIALLY_VERIFIED' | 'FAILED' | 'NOT_TESTED' | 'REQUIRES_HUMAN_REVIEW';

export interface Difference {
  step: number;
  request: string;
  field: Field | 'redirect' | 'connection';
  original: string;
  migrated: string;
  accepted: string | null;
}
export interface ScenarioResult {
  id: string;
  covers: string[];
  verdict: 'VERIFIED' | 'FAILED' | 'REQUIRES_HUMAN_REVIEW';
  steps: number;
  evidence: 'requests' | 'files';
  differences: Difference[];
}

const MAX_BODY = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const LIMITS = { scenarios: 500, steps: 30 };
const bad = (message: string) => new FokerError('FKR-INP-001', message);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown, where: string): Record<string, string> => {
  if (!isRecord(v)) throw bad(`${where}: se esperaba un objeto`);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
};

export function parseScenarios(text: string): ScenarioFile {
  let raw: unknown;
  try {
    raw = parse(text, { maxAliasCount: 0, customTags: [] });
  } catch (error) {
    throw bad(`Escenarios: YAML no válido: ${(error as Error).message.split('\n')[0]}`);
  }
  if (!isRecord(raw) || raw['schema_version'] !== 1 || !Array.isArray(raw['scenarios']))
    throw bad('Escenarios: falta schema_version: 1 o la lista scenarios');
  if (raw['scenarios'].length > LIMITS.scenarios) throw bad(`Escenarios: más de ${LIMITS.scenarios}`);
  const ids = new Set<string>();
  const scenarios = raw['scenarios'].map((s: unknown, n): Scenario => {
    const where = `Escenario ${n + 1}`;
    if (!isRecord(s) || typeof s['id'] !== 'string') throw bad(`${where}: necesita id`);
    const files = s['snapshot'];
    const snapshot =
      isRecord(files) && typeof files['original'] === 'string' && typeof files['migrated'] === 'string'
        ? { original: files['original'], migrated: files['migrated'] }
        : undefined;
    const raw = Array.isArray(s['steps']) ? (s['steps'] as unknown[]) : [];
    if (Boolean(snapshot) === raw.length > 0) throw bad(`${s['id']}: necesita steps o snapshot (original y migrated)`);
    if (ids.has(s['id'])) throw bad(`${where}: id repetido ${s['id']}`);
    ids.add(s['id']);
    if (raw.length > LIMITS.steps) throw bad(`${s['id']}: más de ${LIMITS.steps} pasos`);
    const steps = raw.map((x: unknown, i): Step => {
      const at = `${s['id']}, paso ${i + 1}`;
      if (!isRecord(x) || typeof x['path'] !== 'string' || !x['path'].startsWith('/') || x['path'].startsWith('//'))
        throw bad(`${at}: path debe empezar por una sola /`);
      const target = x['target_path'];
      if (target !== undefined && (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//')))
        throw bad(`${at}: target_path debe empezar por una sola /`);
      const compare = x['compare'];
      if (compare !== undefined && (!Array.isArray(compare) || compare.some((f) => !FIELDS.includes(f as Field))))
        throw bad(`${at}: compare admite ${FIELDS.join(', ')}`);
      const method = String(x['method'] ?? (x['form'] || x['json'] !== undefined ? 'POST' : 'GET')).toUpperCase();
      if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method)) throw bad(`${at}: método ${method.slice(0, 20)}`);
      return {
        method,
        path: x['path'],
        ...(target !== undefined ? { target_path: target as string } : {}),
        ...(x['form'] !== undefined ? { form: strings(x['form'], `${at}: form`) } : {}),
        ...(x['json'] !== undefined ? { json: x['json'] } : {}),
        ...(x['headers'] !== undefined ? { headers: strings(x['headers'], `${at}: headers`) } : {}),
        ...(compare ? { compare: compare as Field[] } : {}),
        ...(x['redirects'] === true ? { redirects: true } : {}),
      };
    });
    const differences = (Array.isArray(s['differences']) ? s['differences'] : []).map((x: unknown) => {
      if (
        !isRecord(x) ||
        typeof x['reason'] !== 'string' ||
        !x['reason'].trim() ||
        !FIELDS.includes(x['field'] as Field)
      )
        throw bad(`${s['id']}: cada diferencia necesita step, field y reason`);
      return { step: Number(x['step']), field: x['field'] as Field, reason: x['reason'] };
    });
    return {
      id: s['id'],
      title: String(s['title'] ?? s['id']),
      covers: (Array.isArray(s['covers']) ? s['covers'] : []).map(String),
      steps,
      ...(snapshot ? { snapshot } : {}),
      ...(differences.length ? { differences } : {}),
    };
  });
  const list = (key: string) => (Array.isArray(raw[key]) ? (raw[key] as unknown[]) : []).filter(isRecord);
  return {
    schema_version: 1,
    migration: String(raw['migration'] ?? ''),
    paths: list('paths').map((p) => ({ from: String(p['from']), to: String(p['to']) })),
    ignore: list('ignore').map((p) => {
      const pattern = String(p['pattern'] ?? '');
      if (!pattern || pattern.length > 300 || !String(p['reason'] ?? '').trim())
        throw bad('ignore: cada entrada necesita pattern (300 caracteres como máximo) y reason');
      try {
        new RegExp(pattern);
      } catch {
        throw bad(`ignore: expresión no válida ${pattern.slice(0, 60)}`);
      }
      return { pattern, reason: String(p['reason']) };
    }),
    scenarios,
  };
}

/** Only this computer: the comparison sends forms and would change data anywhere else. */
export function localBase(value: string, side: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw bad(`--${side}: dirección no válida`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!/^https?:$/.test(url.protocol) || !(host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)))
    throw new FokerError(
      'FKR-POL-010',
      `--${side}: solo se admite este equipo (127.0.0.1, ::1 o localhost). La comparación envía formularios: nunca se ejecuta contra un servidor real`,
    );
  if (url.username || url.password) throw bad(`--${side}: sin credenciales en la dirección`);
  return url;
}

type Rule = { match: RegExp; names: string[]; to: string };
const quote = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function rulesOf(paths: ScenarioFile['paths']): Rule[] {
  return paths.map(({ from, to }) => {
    const names: string[] = [];
    const source = from
      .split(/(\{\w+\})/)
      .map((part) => {
        const name = /^\{(\w+)\}$/.exec(part)?.[1];
        if (!name) return quote(part);
        names.push(name);
        return '([^/?&#]+)';
      })
      .join('');
    return { match: new RegExp(`^${source}$`), names, to };
  });
}
/** Address of the new application for one of the original. */
export function mapPath(path: string, rules: readonly Rule[]): string {
  for (const rule of rules) {
    const found = rule.match.exec(path);
    if (found) return rule.names.reduce((to, name, i) => to.replaceAll(`{${name}}`, found[i + 1] ?? ''), rule.to);
  }
  return path;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ntilde: 'ñ',
  aacute: 'á',
  eacute: 'é',
  iacute: 'í',
  oacute: 'ó',
  uacute: 'ú',
  copy: '©',
  euro: '€',
  iexcl: '¡',
  iquest: '¿',
};
const decode = (text: string): string =>
  text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w{2,8}));/gi, (whole, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = dec ? Number(dec) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
const squash = (text: string) => text.replace(/[\s\u00a0]+/g, ' ').trim();
/** Text that a visitor reads, without tags. Block tags separate words; inline ones do not. */
export const visibleText = (html: string): string =>
  squash(
    decode(
      html
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<(script|style|template|head|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
        .replace(/<\/?(a|abbr|b|code|em|i|mark|small|span|strong|sub|sup|u)\b[^>]*>/gi, '')
        .replace(/<[^>]*>/g, ' '),
    ),
  );
const attribute = (tag: string, name: string): string | undefined => {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return match ? decode(match[1] ?? match[2] ?? match[3] ?? '') : undefined;
};
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : isRecord(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, canonical(value[k])]),
        )
      : value;

interface FormSeen {
  action: string;
  method: string;
  names: string[];
  hidden: Record<string, string>;
}
function formsIn(html: string): FormSeen[] {
  return [...html.matchAll(/(<form\b[^>]*>)([\s\S]*?)<\/form\s*>/gi)].map((m) => {
    const tags = (m[2] ?? '').match(/<(?:input|select|textarea|button)\b[^>]*>/gi) ?? [];
    const names: string[] = [];
    const hidden: Record<string, string> = {};
    for (const tag of tags) {
      const name = attribute(tag, 'name');
      if (!name) continue;
      if (attribute(tag, 'type')?.toLowerCase() === 'hidden') hidden[name] = attribute(tag, 'value') ?? '';
      else names.push(name);
    }
    return {
      action: attribute(m[1] ?? '', 'action') ?? '',
      method: (attribute(m[1] ?? '', 'method') ?? 'get').toUpperCase(),
      names: [...new Set(names)].sort(),
      hidden,
    };
  });
}

/** One visitor of one application: its own cookies and the last page it saw. */
class Visitor {
  private readonly cookies = new Map<string, string>();
  private forms: FormSeen[] = [];
  constructor(
    private readonly base: URL,
    private readonly address: (path: string) => string,
    private readonly ignore: RegExp[],
  ) {}

  /** A path of this application as an address of the new one, to compare both. */
  private local(value: string, from: string): string {
    let url: URL;
    try {
      url = new URL(value, new URL(from, this.base));
    } catch {
      return value;
    }
    // Another host: compared as written. Applications write their own address with the name of the public site.
    if (url.origin !== this.base.origin && !/^(localhost|127\.|\[::1\])/.test(url.hostname)) return url.href;
    return this.address(`${url.pathname}${url.search}`);
  }

  async go(step: Step, path: string): Promise<Observed> {
    const headers: Record<string, string> = { accept: 'text/html,application/json;q=0.9,*/*;q=0.8', ...step.headers };
    let body: string | undefined;
    if (step.form) {
      const wanted = Object.keys(step.form);
      const form = this.forms.find((f) => wanted.every((name) => f.names.includes(name) || name in f.hidden));
      body = new URLSearchParams({ ...form?.hidden, ...step.form }).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    } else if (step.json !== undefined) {
      body = JSON.stringify(step.json);
      headers['content-type'] = 'application/json';
    }
    if (this.cookies.size) headers['cookie'] = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    headers['origin'] = this.base.origin;
    const url = new URL(path, this.base);
    if (url.origin !== this.base.origin) throw bad(`Dirección fuera de la aplicación: ${path.slice(0, 80)}`);
    const response = await fetch(url, {
      method: step.method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body !== undefined && step.method !== 'GET' && step.method !== 'HEAD' ? { body } : {}),
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = line.split(';');
      const at = pair.indexOf('=');
      const name = pair.slice(0, at).trim();
      const expired = attributes.some((a) => {
        const [k = '', v = ''] = a.split('=');
        return (/^\s*max-age$/i.test(k) && Number(v) <= 0) || (/^\s*expires$/i.test(k) && Date.parse(v) < Date.now());
      });
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, pair.slice(at + 1).trim());
    }
    const bytes = await readBody(response);
    const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const readable =
      /^(text\/|application\/(json|xml|xhtml|javascript|ld\+json|problem\+json))/.test(type) || type === '';
    const source = readable ? new TextDecoder().decode(bytes) : '';
    // A redirect may carry a page that nobody reads: only its address counts.
    const moved = response.status >= 300 && response.status < 400;
    const html = type.includes('html') && !moved;
    if (html) this.forms = formsIn(source);
    const settle = (text: string) => this.ignore.reduce((t, pattern) => t.replace(pattern, '…'), text);
    let json: string | null = null;
    if (type.includes('json'))
      try {
        json = settle(JSON.stringify(canonical(JSON.parse(source))));
      } catch {
        json = 'invalid JSON';
      }
    const location = response.headers.get('location');
    return {
      status: response.status,
      location: location === null ? null : this.local(location, path),
      type: moved ? '' : type,
      title: html ? settle(squash(decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)?.[1] ?? ''))) : null,
      text:
        json !== null || moved
          ? null
          : settle(html ? visibleText(source) : readable ? squash(source) : `${bytes.byteLength} bytes`),
      json,
      seo: html ? settle(this.seo(source, path)) : null,
      forms: html
        ? JSON.stringify(formsIn(source).map((f) => [f.method, this.local(f.action || path, path), f.names]))
        : null,
    };
  }

  private seo(html: string, path: string): string {
    const head = /<head\b[\s\S]*?<\/head>/i.exec(html)?.[0] ?? html;
    const out: Record<string, string> = {};
    for (const tag of head.match(/<(?:meta|link)\b[^>]*>/gi) ?? []) {
      const name = (attribute(tag, 'name') ?? attribute(tag, 'property') ?? '').toLowerCase();
      if (/^(description|robots|og:(title|description|type|image))$/.test(name))
        out[name] = squash(attribute(tag, 'content') ?? '');
      const rel = (attribute(tag, 'rel') ?? '').toLowerCase();
      if (rel === 'canonical') out['canonical'] = this.local(attribute(tag, 'href') ?? '', path);
      if (rel === 'alternate' && attribute(tag, 'hreflang'))
        out[`alternate:${attribute(tag, 'hreflang')}`] = this.local(attribute(tag, 'href') ?? '', path);
    }
    const headings = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => visibleText(m[1] ?? ''));
    return JSON.stringify(canonical({ ...out, h1: headings }));
  }
}

async function readBody(response: Response): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body)
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_BODY) throw bad('Respuesta de más de 2 MB: compárala con otra herramienta');
      chunks.push(chunk);
    }
  return Buffer.concat(chunks);
}

export type Baseline = Record<string, Observed[]>;

/** Sends every scenario to the original and keeps what it answered. */
export async function recordBaseline(file: ScenarioFile, source: URL): Promise<Baseline> {
  const rules = rulesOf(file.paths);
  const ignore = file.ignore.map((i) => new RegExp(i.pattern, 'g'));
  const baseline: Baseline = {};
  for (const scenario of file.scenarios) {
    if (scenario.snapshot) continue;
    const visitor = new Visitor(source, (p) => mapPath(p, rules), ignore);
    const seen: Observed[] = [];
    for (const step of scenario.steps) seen.push(await visitor.go(step, step.path));
    baseline[scenario.id] = seen;
  }
  return baseline;
}

const canonicalText = (text: string | undefined): string => {
  if (text === undefined) return '(no file)';
  try {
    return JSON.stringify(canonical(JSON.parse(text)));
  } catch {
    return 'invalid JSON';
  }
};

/** First point where two texts differ, with a little around it and no secrets. */
function excerpt(a: string, b: string): [string, string] {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const cut = (t: string) => redact(`${i > 30 ? '…' : ''}${t.slice(Math.max(0, i - 30), i + 90)}` || '(nothing)');
  return [cut(a), cut(b)];
}

export async function compareWith(
  file: ScenarioFile,
  baseline: Baseline,
  target: URL,
  read: (path: string) => Promise<string | undefined>,
): Promise<ScenarioResult[]> {
  const rules = rulesOf(file.paths);
  const ignore = file.ignore.map((i) => new RegExp(i.pattern, 'g'));
  const results: ScenarioResult[] = [];
  for (const scenario of file.scenarios) {
    const original = baseline[scenario.id];
    const differences: Difference[] = [];
    let missing = !original;
    if (scenario.snapshot) {
      const [a, b] = [await read(scenario.snapshot.original), await read(scenario.snapshot.migrated)];
      missing = a === undefined || b === undefined;
      const before = canonicalText(a);
      const after = canonicalText(b);
      if (before !== after) {
        const [x, y] = excerpt(before, after);
        const accepted = scenario.differences?.[0]?.reason ?? null;
        differences.push({
          step: 1,
          request: scenario.snapshot.migrated,
          field: 'json',
          original: x,
          migrated: y,
          accepted,
        });
      }
    } else if (original) {
      const visitor = new Visitor(target, (p) => p, ignore);
      for (const [i, step] of scenario.steps.entries()) {
        const path = step.target_path ?? mapPath(step.path, rules);
        const request = `${step.method} ${path}`;
        const before = original[i];
        if (!before) break;
        const report = (field: Difference['field'], a: string, b: string) => {
          const accepted = scenario.differences?.find((x) => x.step === i + 1 && x.field === field)?.reason ?? null;
          const [x, y] = excerpt(a, b);
          differences.push({ step: i + 1, request, field, original: x, migrated: y, accepted });
        };
        let after: Observed;
        try {
          if (step.redirects) {
            const old = await new Visitor(target, (p) => p, ignore).go({ method: 'GET', path: step.path }, step.path);
            if (![301, 308].includes(old.status) || old.location !== path)
              report('redirect', `301 ${path}`, `${old.status} ${old.location ?? ''}`);
          }
          after = await visitor.go(step, path);
        } catch (error) {
          if (error instanceof FokerError) throw error;
          report('connection', 'answers', (error as Error).name);
          break;
        }
        for (const field of step.compare ?? DEFAULT_FIELDS) {
          const a = String(before[field] ?? '');
          const b = String(after[field] ?? '');
          if (a !== b) report(field, a, b);
        }
      }
    }
    results.push({
      id: scenario.id,
      covers: scenario.covers,
      steps: scenario.steps.length,
      evidence: scenario.snapshot ? 'files' : 'requests',
      differences,
      verdict:
        missing || differences.some((x) => x.accepted === null)
          ? 'FAILED'
          : differences.length
            ? 'REQUIRES_HUMAN_REVIEW'
            : 'VERIFIED',
    });
  }
  return results;
}
