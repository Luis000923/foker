import { builtinModules } from 'node:module';
import { posix } from 'node:path';
import { redact } from '../protect.js';
import { languageOf } from '../technology/index.js';
import type { Component, ComponentKind } from './inventory.js';

/**
 * What a migration can lose without anybody noticing: the rules written inside the code, the order in which its parts
 * need each other, and what it needs from outside. Everything is read from the text line by line and carries its
 * place. A rule written in another way is not found, so this is a list to complete, not a proof that nothing is left.
 */

export type RuleKind = 'field' | 'condition' | 'calculation' | 'permission' | 'constraint';
export interface Rule {
  id: string;
  component: string;
  kind: RuleKind;
  /** The line of the original, or the limit that it declares. */
  text: string;
  source: string;
}

export interface Link {
  /** The component that needs the other one. */
  from: string;
  to: string;
  kind: 'include' | 'script' | 'form' | 'table';
}

export interface Need {
  kind: 'file' | 'package' | 'extension' | 'environment';
  name: string;
  source: string;
  /** False when the project names it and does not have it. Null when only the server can tell. */
  present: boolean | null;
}

export interface FieldSeen {
  name: string;
  type: string;
  required: boolean;
  min: string | null;
  max: string | null;
  maxlength: string | null;
  pattern: string | null;
  options: string[];
}
export interface FormSample {
  component: string;
  /** File that shows the form. */
  page: string;
  method: string;
  fields: FieldSeen[];
}

export interface Discovery {
  rules: Rule[];
  links: Link[];
  needs: Need[];
  forms: FormSample[];
  /** Names of the query that each file reads. */
  parameters: Record<string, string[]>;
}

const MAX_RULES = 400;
const MAX_LINE = 400;
const fileOf = (source: string) => source.replace(/:\d+$/, '');
const squeeze = (text: string, max = 200) => redact(text.replace(/\s+/g, ' ').trim()).slice(0, max);

const PERMISSION =
  /\b(rol|role|roles|admin|is_?admin|permiso|permission|authorize|can|gate|usuario|user_?id|logged_?in)\b|\$_SESSION\b|\bsession\b/i;
/** What a program does when a rule is not met, or decides by it. */
const OUTCOME =
  /\b(exit|die|throw|raise|abort|return|redirect|http_response_code|header|status|sendStatus|error\w*|errores?|mensaje|message|continue|flash)\b/i;
const COMPARISON =
  /(?:[<>]=?|[!=]==?)\s*-?(?:\d|['"])|\b(?:empty|isset|preg_match|filter_var|in_array|strlen|is_numeric|len|match|test|includes|checkdate|ctype_\w+)\s*\(|\b(?:in|not in)\s*[[(]/i;
const ARITHMETIC =
  /[*/%]\s{0,20}(?:\(\s{0,20})?-?\d|\d\s{0,20}(?:\)\s{0,20})?[*/%]|\b(?:round|floor|ceil|number_format|toFixed|ROUND)\s*\(/;
const MONEY =
  /total|preci|price|amount|import|descuent|discount|iva|tax|impuest|saldo|balance|cuot|fee|cost|rate|tasa|punt|score|qty|cantidad/i;

const attribute = (tag: string, name: string): string | null => {
  const found = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return found ? (found[1] ?? found[2] ?? found[3] ?? '') : null;
};
const flag = (tag: string, name: string) => new RegExp(`\\s${name}(?=[\\s=>/]|$)`, 'i').test(tag);

/** Fields of the controls inside a form. Code between marks is already out of the text. */
export function fieldsOf(html: string): FieldSeen[] {
  const fields: FieldSeen[] = [];
  for (const match of html.matchAll(/<(input|select|textarea)\b([^>]{0,1000})>/gi)) {
    const kind = (match[1] ?? '').toLowerCase();
    const tag = ` ${match[2] ?? ''}`;
    const name = attribute(tag, 'name');
    const type = kind === 'input' ? (attribute(tag, 'type') ?? 'text').toLowerCase() : kind;
    if (!name || name.includes('…') || /^(submit|button|image|reset)$/.test(type)) continue;
    let options: string[] = [];
    if (kind === 'select') {
      const end = html.indexOf('</select', match.index);
      options = [...html.slice(match.index, end < 0 ? match.index + 4000 : end).matchAll(/<option\b([^>]{0,500})>/gi)]
        .map((o) => attribute(` ${o[1] ?? ''}`, 'value') ?? '')
        .filter((v) => v && !v.includes('…'));
    }
    const known = fields.find((f) => f.name === name);
    if (known) {
      if (type === 'radio') known.options.push(attribute(tag, 'value') ?? 'on');
      continue;
    }
    fields.push({
      name,
      type,
      required: flag(tag, 'required'),
      min: attribute(tag, 'min'),
      max: attribute(tag, 'max'),
      maxlength: attribute(tag, 'maxlength'),
      pattern: attribute(tag, 'pattern'),
      options: type === 'radio' || type === 'checkbox' ? [attribute(tag, 'value') ?? 'on'] : options.slice(0, 20),
    });
  }
  return fields.slice(0, 60);
}

/** The same text without the code of the server, with its line breaks. */
export const markup = (text: string) =>
  text.replace(/<\?[\s\S]*?(?:\?>|$)/g, (code) => `…${code.replace(/[^\n]/g, '')}`);

const COMMENT = /^\s*(?:\/\/|#(?!\[)|\*|\/\*|--|<!--)/;

function rulesIn(path: string, text: string): Omit<Rule, 'id' | 'component'>[] {
  const found: Omit<Rule, 'id' | 'component'>[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.length > MAX_LINE || line.trim().length < 6 || COMMENT.test(line)) continue;
    const source = `${path}:${i + 1}`;
    const next = `${lines[i + 1] ?? ''} ${lines[i + 2] ?? ''}`.slice(0, MAX_LINE);
    const chosen = /\b(?:if|elif|elsif|unless|when|case|switch|match)\b/i.test(line);
    // Whether the request sends data is how the page works, not a rule of the business.
    if (/REQUEST_METHOD|request\.method\b|req\.method\b/i.test(line) && !PERMISSION.test(line)) continue;
    if (chosen || (/\?[^>?:]/.test(line) && OUTCOME.test(line))) {
      // The condition alone says when; what follows says what happens. Both are needed to write it again.
      const acts = OUTCOME.test(line) || OUTCOME.test(next);
      const whole = OUTCOME.test(line) ? line : `${line.trim()} ${(lines[i + 1] ?? '').trim()}`;
      if (acts && PERMISSION.test(line)) {
        found.push({ kind: 'permission', text: squeeze(whole), source });
        continue;
      }
      if (acts && COMPARISON.test(line)) {
        found.push({ kind: 'condition', text: squeeze(whole), source });
        continue;
      }
    }
    if (ARITHMETIC.test(line) && MONEY.test(line) && /[=(]|\breturn\b/.test(line))
      found.push({ kind: 'calculation', text: squeeze(line), source });
  }
  return found;
}

/** Functions of PHP that live in an extension: the server of the destination needs it too. */
const EXTENSIONS: readonly [string, RegExp][] = [
  ['mbstring', /\bmb_\w+\s*\(/],
  ['curl', /\bcurl_\w+\s*\(/],
  ['gd', /\bimage(?:create|jpeg|png|copy|scale|filled|string)\w*\s*\(/],
  ['mysqli', /\bmysqli(?:_\w+)?\s*\(/],
  ['pdo_mysql', /['"]mysql:/],
  ['pdo_sqlite', /['"]sqlite:/],
  ['pdo_pgsql', /['"]pgsql:/],
  ['intl', /\b(?:NumberFormatter|IntlDateFormatter|Collator|Normalizer)\b/],
  ['zip', /\bZipArchive\b/],
  ['bcmath', /\bbc(?:add|sub|mul|div|mod|pow|comp)\s*\(/],
  ['simplexml', /\bsimplexml_\w+\s*\(|\bSimpleXMLElement\b/],
  ['soap', /\bSoap(?:Client|Server)\b/],
];
const ENVIRONMENT: readonly RegExp[] = [
  /\bgetenv\s*\(\s*['"](\w{2,80})['"]/g,
  /\$_(?:ENV|SERVER)\s*\[\s*['"]([A-Z][A-Z0-9_]{2,79})['"]/g,
  /\bprocess\.env\.([A-Za-z_]\w{1,79})/g,
  /\bprocess\.env\[\s*['"](\w{2,80})['"]/g,
  /\bos\.(?:environ\.get|getenv)\s*\(\s*['"](\w{2,80})['"]/g,
  /\bos\.environ\[\s*['"](\w{2,80})['"]/g,
  /\bEnvironment\.GetEnvironmentVariable\s*\(\s*"(\w{2,80})"/g,
  /\bSystem\.getenv\s*\(\s*"(\w{2,80})"/g,
  /\benv\s*\(\s*['"]([A-Z][A-Z0-9_]{2,79})['"]/g,
];
/** Written by the web server and not by the person who installs the application. */
const SERVER_NAMES =
  /^(REQUEST|HTTP|SERVER|REMOTE|SCRIPT|QUERY|DOCUMENT|PHP|PATH|CONTENT|GATEWAY|REDIRECT|AUTH)(_|$)|^HTTPS$/;
const PARAMETERS: readonly RegExp[] = [
  /\$_(?:GET|REQUEST)\s*\[\s*['"](\w{1,60})['"]/g,
  /\breq(?:uest)?\.query\.(\w{1,60})/g,
  /\brequest\.args\.get\s*\(\s*['"](\w{1,60})['"]/g,
  /\brequest\.GET(?:\.get\s*\(|\[)\s*['"](\w{1,60})['"]/g,
];
const RELATIONS: readonly [Link['kind'], RegExp][] = [
  [
    'include',
    /\b(?:include|require)(?:_once)?\s{0,20}(?:\(\s{0,20})?(?:__DIR__\s*\.\s*|dirname\s*\(\s*__FILE__\s*\)\s*\.\s*)?['"]([^'"\n]{1,300})['"]/g,
  ],
  ['include', /\b(?:from|import|require\s*\(|import\s*\()\s*['"](\.{1,2}\/[^'"\n]{1,300})['"]/g],
  ['include', /^[ \t]{0,200}from[ \t]{1,20}(\.{0,2}[A-Za-z_][\w.]{0,200})\s+import\b/gm],
  ['script', /<script\b[^>]{0,500}?\bsrc\s*=\s*["']([^"'?#]{1,300})/gi],
  ['form', /<form\b[^>]{0,500}?\baction\s*=\s*["']([^"'?#]{1,300})/gi],
];
const ENDINGS = [
  '',
  '.js',
  '.ts',
  '.jsx',
  '.tsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.vue',
  '.php',
  '.py',
  '/index.js',
  '/index.ts',
  '/__init__.py',
];
const NODE = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

/** Files that a name written in `from` can mean, best first. */
function candidates(from: string, name: string): string[] {
  const clean = name.trim();
  // `from app.models import x` and `from .models import x` of Python name folders with dots.
  const dotted = from.endsWith('.py') && !clean.includes('/');
  const path = dotted
    ? `${clean.startsWith('..') ? '../' : ''}${clean.replace(/^\.+/, '').replaceAll('.', '/')}`
    : clean.replace(/^\/+/, '');
  const near = posix.normalize(posix.join(posix.dirname(from), path));
  const top = posix.normalize(path);
  // TypeScript names the file that its compiler will write.
  const written = /\.(m|c)?jsx?$/.test(path) ? [near, top].map((p) => p.replace(/\.((?:m|c)?)js(x?)$/, '.$1ts$2')) : [];
  return [...[near, top].flatMap((p) => ENDINGS.map((e) => `${p}${e}`)), ...written];
}

/** Files of the project that a file loads, and those that it puts in a page as a script. */
export function importsOf(
  path: string,
  text: string,
  files: ReadonlySet<string>,
): { includes: string[]; tags: string[] } {
  const found: { includes: string[]; tags: string[] } = { includes: [], tags: [] };
  for (const [kind, pattern] of RELATIONS) {
    if (kind === 'form') continue;
    for (const match of text.matchAll(pattern)) {
      const name = (match[1] ?? '').trim();
      if (!name || /^(https?:)?\/\//.test(name) || /[$<{…]/.test(name)) continue;
      const base = candidates(path, name);
      // What a page asks for is often under the folder that the web server publishes.
      const shown = ['public', 'static', 'www', 'web', 'src', 'assets'].map(
        (f) => `${f}/${name.replace(/^\.?\/+/, '')}`,
      );
      const target = (kind === 'script' ? [...base, ...shown] : base).find((p) => files.has(p));
      if (target) (kind === 'script' ? found.tags : found.includes).push(target);
    }
  }
  return found;
}

const KINDS_WITH_RULES = new Set<ComponentKind>(['page', 'endpoint', 'module', 'client', 'scheduled', 'form']);

export interface Manifests {
  /** Names of the npm packages of every manifest of the project, or undefined without any. */
  npm?: ReadonlySet<string>;
}

export function discover(
  texts: ReadonlyMap<string, string>,
  components: readonly Component[],
  files: ReadonlySet<string>,
  manifests: Manifests = {},
): Discovery {
  const rules: Rule[] = [];
  const links = new Map<string, Link>();
  const needs = new Map<string, Need>();
  const forms: FormSample[] = [];
  const parameters: Record<string, string[]> = {};
  /** The component that stands for a file: a page before the form that it shows. */
  const holder = new Map<string, Component>();
  for (const kind of ['page', 'endpoint', 'module', 'client', 'scheduled', 'form'] as const)
    for (const c of components)
      if (c.kind === kind) for (const s of c.sources) if (!holder.has(fileOf(s))) holder.set(fileOf(s), c);
  const link = (from: Component | undefined, to: Component | undefined, kind: Link['kind']) => {
    if (from && to && from.id !== to.id) links.set(`${from.id} ${to.id}`, { from: from.id, to: to.id, kind });
  };
  const need = (kind: Need['kind'], name: string, source: string, present: Need['present']) => {
    if (!needs.has(`${kind} ${name}`)) needs.set(`${kind} ${name}`, { kind, name, source, present });
  };
  const rule = (component: string, kind: RuleKind, text: string, source: string) => {
    if (rules.length < MAX_RULES && !rules.some((r) => r.source === source && r.text === text))
      rules.push({ id: `R${String(rules.length + 1).padStart(2, '0')}`, component, kind, text, source });
  };
  const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;

  for (const c of components.filter((x) => x.kind === 'table')) {
    const source = c.sources.find((s) => /\.sql:/i.test(s)) ?? c.sources[0] ?? '';
    for (const column of c.detail)
      if (/\b(NOT\s+NULL|UNIQUE|CHECK|DEFAULT|REFERENCES|FOREIGN|ENUM|PRIMARY)\b/i.test(column))
        rule(c.id, 'constraint', squeeze(`${c.name}: ${column}`), source);
    for (const s of c.sources) link(holder.get(fileOf(s)), c, 'table');
  }
  for (const [path, text] of texts) {
    const language = languageOf(path);
    const owner = holder.get(path);
    const at = (index: number) => `${path}:${lineAt(text, index)}`;
    if (owner && KINDS_WITH_RULES.has(owner.kind) && language?.id !== 'sql')
      for (const r of rulesIn(path, text)) rule(owner.id, r.kind, r.text, r.source);

    const page = markup(text);
    for (const match of page.matchAll(/<form\b([^>]{0,1000})>/gi)) {
      const line = `${path}:${lineAt(page, match.index)}`;
      const component = components.find((c) => c.kind === 'form' && c.sources.includes(line));
      if (!component) continue;
      const end = page.indexOf('</form', match.index);
      const fields = fieldsOf(page.slice(match.index, end < 0 ? match.index + 5000 : end));
      forms.push({
        component: component.id,
        page: path,
        method: (attribute(` ${match[1] ?? ''}`, 'method') ?? 'GET').toUpperCase(),
        fields,
      });
      for (const f of fields) {
        const limits = [
          f.required ? 'required' : '',
          ...(['min', 'max', 'maxlength', 'pattern'] as const).map((k) => (f[k] === null ? '' : `${k} ${f[k]}`)),
          f.type === 'select' && f.options.length ? `one of ${f.options.join(', ')}` : '',
          /^(email|number|date|url|tel|time)$/.test(f.type) ? f.type : '',
        ].filter(Boolean);
        if (limits.length) rule(component.id, 'field', squeeze(`${f.name}: ${limits.join(', ')}`), line);
      }
      link(component, holder.get(path), 'include');
    }

    for (const [kind, pattern] of RELATIONS)
      for (const match of text.matchAll(pattern)) {
        const name = (match[1] ?? '').trim();
        if (!name || /^(https?:)?\/\//.test(name) || /[$<{…]/.test(name)) continue;
        const target = candidates(path, name).find((p) => files.has(p));
        if (target) link(owner, holder.get(target), kind);
        // Only a name that is a file for sure can be missing: a module of Python may be installed.
        else if (kind === 'include' && (/\.(php|inc|phtml)$/i.test(name) || /^\.{1,2}\//.test(name)))
          need('file', name, at(match.index), false);
      }
    for (const pattern of ENVIRONMENT)
      for (const match of text.matchAll(pattern))
        if (!SERVER_NAMES.test(match[1] ?? '')) need('environment', match[1] ?? '', at(match.index), null);
    if (language?.id === 'php')
      for (const [name, pattern] of EXTENSIONS) {
        const match = pattern.exec(text);
        if (match) need('extension', name, at(match.index), null);
      }
    if (manifests.npm && (language?.id === 'javascript' || language?.id === 'typescript'))
      for (const match of text.matchAll(
        /(?:\bfrom\s{0,20}|\brequire\s{0,20}\(\s{0,20}|\bimport\s{0,20}(?:\(\s{0,20})?)['"]((?:@[\w.-]{1,100}\/)?[\w.-]{1,100})(?:\/[^'"\n]{0,200})?['"]/g,
      )) {
        const name = match[1] ?? '';
        if (!name.startsWith('.') && !NODE.has(name) && !manifests.npm.has(name))
          need('package', name, at(match.index), false);
      }
    const names = new Set(PARAMETERS.flatMap((p) => [...text.matchAll(p)].map((m) => m[1] ?? '')));
    if (names.size) parameters[path] = [...names].slice(0, 12);
  }
  return { rules, links: [...links.values()], needs: [...needs.values()].slice(0, 200), forms, parameters };
}

/**
 * Components in an order where each one comes after what it needs, as far as the cycles of the code allow it. The
 * order of the input decides between equals, so the same project always gives the same plan.
 */
export function dependencyOrder(ids: readonly string[], links: readonly Link[]): string[] {
  const wanted = new Set(ids);
  const needs = new Map<string, string[]>();
  for (const l of links) if (wanted.has(l.from)) needs.set(l.from, [...(needs.get(l.from) ?? []), l.to]);
  const done = new Set<string>();
  const order: string[] = [];
  for (const start of ids) {
    // Without recursion: a long chain of files must not exhaust the stack.
    const stack: { id: string; next: number }[] = [{ id: start, next: 0 }];
    if (done.has(start)) continue;
    done.add(start);
    for (let top = stack.at(-1); top; top = stack.at(-1)) {
      const child = needs.get(top.id)?.[top.next++];
      if (child === undefined) {
        order.push(top.id);
        stack.pop();
      } else if (wanted.has(child) && !done.has(child)) {
        done.add(child);
        stack.push({ id: child, next: 0 });
      }
    }
  }
  return order;
}
