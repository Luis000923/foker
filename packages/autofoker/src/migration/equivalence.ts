import { FokerError } from '@foker/engine';
import { parse } from 'yaml';
import { msg } from '../messages.js';
import { redact } from '../protect.js';
import type { Classification } from './concurrency.js';
import {
  type CheckFailure,
  type Expectation,
  firstDifference,
  parseExpectation,
  readJsonValue,
  type Seen,
  writeJsonValue,
} from './expect.js';
import { elements, type FormSeen, formsIn, type Piece, readHtml, squash, textOf } from './html.js';
import { BLOCKED_PORTS } from './ports.js';

/**
 * Functional equivalence: the same requests go to the original and to the new application, and what a visitor would
 * notice is compared. It talks only to this computer, so it cannot reach a production server, and it follows no
 * redirect: a redirect is a result to compare.
 */

export const FIELDS = ['status', 'location', 'type', 'title', 'text', 'json', 'seo', 'forms', 'body'] as const;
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
  /**
   * The original shows no form to this visitor, who sends the data anyway. The protection token that the new
   * application gave to this same session goes with it, so what answers is the permission and not the missing token.
   */
  without_form?: boolean;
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
  /**
   * Several visitors that send the same request at the same moment, after `steps`. `{id}` is a text of its own in each
   * request, `{n}` its number and `{round}` the round.
   */
  concurrent?: {
    times: number;
    rounds: number;
    send: Step;
    /** What shows the data afterwards. */
    read?: Step;
    /** Text that `read` shows for each accepted request, as many times as after one request alone. */
    each?: string;
    /** Exact answers of one round: `{ 201: 1, 409: 9 }` for a last unit in stock. */
    statuses?: Record<string, number>;
    /** What `read` has to show after each round: a text, a piece of JSON, or a place in it with its value. */
    shows?: Expectation[];
  };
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
  /** Why no scenario sends requests at once, when the application writes nothing that two visitors share. */
  no_concurrency?: string;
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
  /** The answer exactly as it came, only for a step that compares `body`. */
  body?: string;
}

export type Verdict = 'VERIFIED' | 'PARTIALLY_VERIFIED' | 'FAILED' | 'NOT_TESTED' | 'REQUIRES_HUMAN_REVIEW';

export interface Difference {
  step: number;
  request: string;
  field: Field | 'redirect' | 'connection' | 'concurrency';
  original: string;
  migrated: string;
  accepted: string | null;
  /** Where two JSON answers part and why, without the rest of the answer. */
  at?: Omit<CheckFailure, 'check'>;
  /** What a burst did not show, of each application. */
  checks?: { original: CheckFailure[]; migrated: CheckFailure[] };
}
export interface ScenarioResult {
  id: string;
  covers: string[];
  verdict: 'VERIFIED' | 'FAILED' | 'NOT_TESTED' | 'REQUIRES_HUMAN_REVIEW';
  steps: number;
  evidence: 'requests' | 'files';
  /** Only of a scenario that sends requests at once: how it compares with the original. */
  concurrency?: Classification;
  differences: Difference[];
}

const MAX_BODY = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const LIMITS = { scenarios: 500, steps: 30 };
const bad = (message: string) => new FokerError('FKR-INP-001', message);

/** `TypeError (ECONNREFUSED)`: the name alone does not tell why nothing answered. */
export function failureName(error: unknown): string {
  const { name, cause } = error as Error & { cause?: { code?: unknown } };
  return typeof cause?.code === 'string' ? `${name} (${cause.code})` : name;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown, where: string): Record<string, string> => {
  if (!isRecord(v)) throw bad(`${where}: se esperaba un objeto`);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
};

/** One request, as it is written in the file. `at` says where, for the errors. */
function parseStep(x: unknown, at: string): Step {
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
    ...(x['without_form'] === true ? { without_form: true } : {}),
    ...(x['redirects'] === true ? { redirects: true } : {}),
  };
}

const BURST = { times: 50, rounds: 20 };

function parseConcurrent(x: unknown, at: string): NonNullable<Scenario['concurrent']> {
  if (!isRecord(x)) throw bad(`${at}: se esperaba un objeto`);
  const whole = (key: 'times' | 'rounds', usual: number, least: number) => {
    const n = x[key] === undefined ? usual : Number(x[key]);
    if (!Number.isInteger(n) || n < least || n > BURST[key]) throw bad(`${at}: ${key} va de ${least} a ${BURST[key]}`);
    return n;
  };
  const read = x['read'] === undefined ? undefined : parseStep(x['read'], `${at}, read`);
  if (read && !/^(GET|HEAD)$/.test(read.method)) throw bad(`${at}: read solo consulta (GET)`);
  const each = typeof x['each'] === 'string' ? x['each'] : undefined;
  const shows = Array.isArray(x['shows'])
    ? x['shows'].map((value: unknown, i): Expectation => {
        const read = parseExpectation(value);
        if (Array.isArray(read)) throw bad(`${at}, shows ${i + 1}: ${read.join('; ')}`);
        return read;
      })
    : undefined;
  const statuses = isRecord(x['statuses'])
    ? Object.fromEntries(Object.entries(x['statuses']).map(([k, v]) => [k, Number(v)]))
    : undefined;
  if (statuses && (!Object.keys(statuses).length || Object.values(statuses).some((n) => !Number.isInteger(n) || n < 0)))
    throw bad(`${at}: statuses necesita al menos una respuesta con su número, como { 201: 1, 409: 9 }`);
  if (!each && !shows?.length && !statuses)
    throw bad(`${at}: di cómo se sabe que los datos están bien: each, shows o statuses`);
  if ((each || shows?.length) && !read) throw bad(`${at}: each y shows necesitan read`);
  if (each && !each.includes('{id}')) throw bad(`${at}: each tiene que contener {id}`);
  const send = parseStep(x['send'], `${at}, send`);
  if (each && !JSON.stringify(send).includes('{id}')) throw bad(`${at}: send tiene que contener {id}, que each busca`);
  return {
    times: whole('times', 10, 2),
    rounds: whole('rounds', 10, 1),
    send,
    ...(read ? { read } : {}),
    ...(each ? { each } : {}),
    ...(statuses ? { statuses } : {}),
    ...(shows?.length ? { shows } : {}),
  };
}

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
    const requests = raw.length > 0 || s['concurrent'] !== undefined;
    if (Boolean(snapshot) === requests)
      throw bad(`${s['id']}: necesita steps, concurrent o snapshot (original y migrated)`);
    if (ids.has(s['id'])) throw bad(`${where}: id repetido ${s['id']}`);
    ids.add(s['id']);
    if (raw.length > LIMITS.steps) throw bad(`${s['id']}: más de ${LIMITS.steps} pasos`);
    const steps = raw.map((x: unknown, i) => parseStep(x, `${s['id']}, paso ${i + 1}`));
    const concurrent =
      s['concurrent'] === undefined ? undefined : parseConcurrent(s['concurrent'], `${s['id']}, concurrent`);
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
      ...(concurrent ? { concurrent } : {}),
      ...(differences.length ? { differences } : {}),
    };
  });
  const list = (key: string) => (Array.isArray(raw[key]) ? (raw[key] as unknown[]) : []).filter(isRecord);
  return {
    schema_version: 1,
    migration: String(raw['migration'] ?? ''),
    ...(typeof raw['no_concurrency'] === 'string' && raw['no_concurrency'].trim()
      ? { no_concurrency: raw['no_concurrency'].trim() }
      : {}),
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
  // Before any request: otherwise every step would fail to connect, and the migration would take the blame.
  if (url.port && BLOCKED_PORTS.has(Number(url.port)))
    throw bad(msg('migration.blockedPort', { side, port: url.port, example: side === 'source-url' ? 8080 : 8000 }));
  return url;
}

type Rule = { match: RegExp; names: string[]; to: string };
const quote = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function rulesOf(paths: ScenarioFile['paths']): Rule[] {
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

/** Name of the public site, as the canonical address of the page writes it. */
function publicOrigin(pieces: readonly Piece[]): string | undefined {
  for (const piece of pieces)
    if ('tag' in piece && piece.tag.name === 'link' && piece.tag.attributes.get('rel')?.toLowerCase() === 'canonical')
      try {
        return new URL(piece.tag.attributes.get('href') ?? '').origin;
      } catch {
        return undefined;
      }
  return undefined;
}

/** Names that frameworks give to the field: Laravel, Symfony, Django, Rails, ASP.NET and Spring. */
const TOKEN_FIELD =
  /^(_token|_csrf_token|_csrf|csrf_token|csrfmiddlewaretoken|authenticity_token|__RequestVerificationToken)$/;

/** One visitor of one application: its own cookies and the last page it saw. */
export class Visitor {
  private readonly cookies = new Map<string, string>();
  private forms: FormSeen[] = [];
  /** Hidden field with the token of the session, from the last page that had one. */
  private token: [string, string] | undefined;
  /** The last answer, for what has to be looked for in it. */
  last: Seen = { source: '', data: undefined };
  constructor(
    private readonly base: URL,
    private readonly address: (path: string) => string,
    private readonly ignore: RegExp[],
  ) {}

  /** A path of this application as an address of the new one, to compare both. */
  private local(value: string, from: string, site?: string): string {
    let url: URL;
    try {
      url = new URL(value, new URL(from, this.base));
    } catch {
      return value;
    }
    // The public name of this same site: the declared rules move the path, and the name has to stay.
    if (site && url.origin === site) return `${site}${this.address(`${url.pathname}${url.search}`)}`;
    // Another host: compared as written. Applications write their own address with the name of the public site.
    if (url.origin !== this.base.origin && !/^(localhost|127\.|\[::1\])/.test(url.hostname)) return url.href;
    return this.address(`${url.pathname}${url.search}`);
  }

  /** Frameworks that give the token to scripts put it in a cookie and read it back from a header. */
  private tokenHeader(): Record<string, string> {
    for (const [name, value] of this.cookies) {
      const header = { 'xsrf-token': 'x-xsrf-token', csrftoken: 'x-csrftoken' }[name.toLowerCase()];
      if (header)
        try {
          return { [header]: decodeURIComponent(value) };
        } catch {
          return { [header]: value };
        }
    }
    return {};
  }

  async go(step: Step, path: string): Promise<Observed> {
    const headers: Record<string, string> = { accept: 'text/html,application/json;q=0.9,*/*;q=0.8', ...step.headers };
    let body: string | undefined;
    if (step.form) {
      const wanted = Object.keys(step.form);
      const form = this.forms.find((f) => wanted.every((name) => f.names.includes(name) || name in f.hidden));
      const header = step.without_form && !form ? this.tokenHeader() : {};
      // The cookie is renewed with the session; a field of an older page may not be, and it would win.
      const lent = step.without_form && !form && !Object.keys(header).length ? this.token : undefined;
      body = new URLSearchParams({ ...form?.hidden, ...(lent ? { [lent[0]]: lent[1] } : {}), ...step.form }).toString();
      Object.assign(headers, header);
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
    const pieces = html ? readHtml(source) : [];
    const forms = formsIn(pieces);
    if (html) this.forms = forms;
    for (const form of forms)
      for (const [name, value] of Object.entries(form.hidden))
        if (TOKEN_FIELD.test(name) && value) this.token = [name, value];
    const settle = (text: string) => this.ignore.reduce((t, pattern) => t.replace(pattern, '…'), text);
    this.last = { source, data: undefined };
    let json: string | null = null;
    if (type.includes('json'))
      try {
        this.last.data = readJsonValue(source);
        json = settle(writeJsonValue(canonical(this.last.data)));
      } catch {
        json = 'invalid JSON';
      }
    const location = response.headers.get('location');
    return {
      status: response.status,
      location: location === null ? null : this.local(location, path),
      type: moved ? '' : type,
      title: html ? settle(textOf(elements(pieces, 'title')[0]?.inside ?? [])) : null,
      text:
        json !== null || moved
          ? null
          : settle(html ? textOf(pieces) : readable ? squash(source) : `${bytes.byteLength} bytes`),
      json,
      seo: html ? settle(this.seo(pieces, path)) : null,
      forms: html ? JSON.stringify(forms.map((f) => [f.method, this.local(f.action || path, path), f.names])) : null,
      ...(step.compare?.includes('body') ? { body: settle(source) } : {}),
    };
  }

  private seo(pieces: readonly Piece[], path: string): string {
    const out: Record<string, string> = {};
    const site = publicOrigin(pieces);
    for (const piece of pieces) {
      if (!('tag' in piece) || piece.tag.closing) continue;
      const { name: element, attributes } = piece.tag;
      if (element === 'meta') {
        const name = (attributes.get('name') ?? attributes.get('property') ?? '').toLowerCase();
        if (/^(description|robots|og:(title|description|type|image))$/.test(name))
          out[name] = squash(attributes.get('content') ?? '');
      } else if (element === 'link') {
        const rel = (attributes.get('rel') ?? '').toLowerCase();
        const href = () => this.local(attributes.get('href') ?? '', path, site);
        if (rel === 'canonical') out['canonical'] = href();
        const language = attributes.get('hreflang');
        if (rel === 'alternate' && language) out[`alternate:${language}`] = href();
      }
    }
    const headings = elements(pieces, 'h1').map((h) => textOf(h.inside));
    const structured = elements(pieces, 'script')
      .filter((e) => e.tag.attributes.get('type')?.toLowerCase() === 'application/ld+json')
      .map((e) => {
        try {
          return this.localData(JSON.parse(e.inside.map((x) => ('text' in x ? x.text : '')).join('')), path, site);
        } catch {
          return 'invalid JSON';
        }
      });
    return JSON.stringify(canonical({ ...out, h1: headings, ...(structured.length ? { structured } : {}) }));
  }

  /** Addresses inside structured data, compared as those of any link. */
  private localData(value: unknown, path: string, site?: string): unknown {
    if (typeof value === 'string') return /^https?:\/\//.test(value) ? this.local(value, path, site) : value;
    if (Array.isArray(value)) return value.map((v) => this.localData(v, path, site));
    if (isRecord(value))
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.localData(v, path, site)]));
    return value;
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
    // Requests at once are sent after everything else, because they change the data. The steps before them are compared.
    if (scenario.snapshot || (scenario.concurrent && !scenario.steps.length)) continue;
    const visitor = new Visitor(source, (p) => mapPath(p, rules), ignore);
    const seen: Observed[] = [];
    for (const step of scenario.steps) seen.push(await visitor.go(step, step.path));
    baseline[scenario.id] = seen;
  }
  return baseline;
}

/** The application failed instead of answering: a page of errors that both share is not the same behaviour. */
export const crashed = (seen: Observed): boolean =>
  seen.status >= 500 || /\b(?:Fatal|Parse) error: .* on line \d+/.test(seen.text ?? '');

/** Steps of the original that failed on the server, as `scenario #step`. */
export function crashes(baseline: Baseline): { failed: string[]; total: number } {
  const steps = Object.entries(baseline).flatMap(([id, seen]) => seen.map((s, i) => ({ at: `${id} #${i + 1}`, s })));
  return { failed: steps.filter((x) => crashed(x.s)).map((x) => x.at), total: steps.length };
}

const canonicalText = (text: string | undefined): string => {
  if (text === undefined) return '(no file)';
  try {
    return writeJsonValue(canonical(readJsonValue(text)));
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

/** The place where two JSON answers part. Nothing when an `ignore` left one of them unreadable. */
function jsonPlace(a: string, b: string): Pick<Difference, 'at'> {
  try {
    const at = firstDifference(readJsonValue(a), readJsonValue(b));
    return at ? { at } : {};
  } catch {
    return {};
  }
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
    if (scenario.concurrent && !scenario.steps.length) continue;
    const original = baseline[scenario.id];
    const differences: Difference[] = [];
    let missing = !original;
    if (scenario.snapshot) {
      const [a, b] = [await read(scenario.snapshot.original), await read(scenario.snapshot.migrated)];
      missing = a === undefined || b === undefined;
      const before = canonicalText(a);
      const after = canonicalText(b);
      if (!missing && before !== after) {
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
          differences.push({
            step: i + 1,
            request,
            field,
            original: x,
            migrated: y,
            accepted,
            ...(field === 'json' ? jsonPlace(a, b) : {}),
          });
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
          report('connection', 'answers', failureName(error));
          break;
        }
        for (const field of step.compare ?? DEFAULT_FIELDS) {
          const a = String(before[field] ?? '');
          const b = String(after[field] ?? '');
          if (a !== b) report(field, a, b);
        }
        // Equal or not, nothing is known of what this step does when it works.
        if (crashed(before) && !differences.some((d) => d.step === i + 1))
          differences.push({
            step: i + 1,
            request,
            field: 'status',
            original: String(before.status),
            migrated: String(after.status),
            accepted: 'the original failed on the server: this step proves nothing',
          });
      }
    }
    results.push({
      id: scenario.id,
      covers: scenario.covers,
      steps: scenario.steps.length,
      evidence: scenario.snapshot ? 'files' : 'requests',
      differences,
      // What nobody recorded was not compared: that is neither a difference nor a proof.
      verdict: missing
        ? 'NOT_TESTED'
        : differences.some((x) => x.accepted === null)
          ? 'FAILED'
          : differences.length
            ? 'REQUIRES_HUMAN_REVIEW'
            : 'VERIFIED',
    });
  }
  return results;
}
