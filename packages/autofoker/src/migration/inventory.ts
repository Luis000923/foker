import { scanTree } from '../recognize.js';
import { readInside } from '../store.js';
import { languageOf, type TechnologyProfile } from '../technology/index.js';
import { type Discovery, discover, markup } from './discovery.js';
import { type Entry, findEntries, RUNS, sidesOf } from './entries.js';

/**
 * Discovery: the parts of an application that a migration has to account for. It reads the source and runs nothing.
 * A part that is not found here is not covered by the plan, so the limits of the reading travel with the result.
 */

export type ComponentKind =
  | 'page'
  | 'endpoint'
  | 'form'
  | 'auth'
  | 'table'
  | 'module'
  | 'client'
  | 'upload'
  | 'email'
  | 'payment'
  | 'scheduled'
  | 'seo'
  | 'assets'
  | 'configuration'
  | 'unknown';

export interface Component {
  id: string;
  kind: ComponentKind;
  name: string;
  /** `file:line` or file. */
  sources: string[];
  /** Tables, columns, fields: what a reviewer needs to recognise it. */
  detail: string[];
  /** Ids of the legacy signs found in its files. */
  legacy: string[];
}

export interface Inventory {
  components: Component[];
  /** Files with code that no component holds. */
  unassigned: string[];
  limits: string[];
  /** Files that start the application. Plans made before 0.1.6-beta.5 do not have them. */
  entries?: Entry[];
  /** Plans made before 0.1.6-beta.4 do not have what follows. */
  rules?: Discovery['rules'];
  links?: Discovery['links'];
  needs?: Discovery['needs'];
  forms?: Discovery['forms'];
  parameters?: Discovery['parameters'];
}

const MAX_SOURCES = 1500;
const MAX_TEXT = 256 * 1024;
const MAX_COMPONENTS = 400;
const CLIENT = /\.([mc]?[jt]s|[jt]sx|vue|svelte)$/i;
const STATIC = /\.(css|scss|less|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|pdf|mp4|webm|mp3|zip)$/i;
const DATA = /\.(json|csv|tsv|xml|ya?ml|sql)$/i;
/** Manifests, locks and test material: tools read them, not the application. */
const NOT_DATA =
  /(^|\/)(package(-lock)?|composer|tsconfig[^/]*|[^/]+\.lock|pnpm-(lock|workspace)|(docker-)?compose[^/]*|openapi[^/]*)\.(json|ya?ml)$|(^|\/)\.|(^|\/)(tests?|__tests__|specs?|fixtures)\//i;
/** Settings of a tool, written as code. */
const SETTINGS = /(^|\/)[\w.-]+\.config\.(m|c)?(j|t)s$|(^|\/)(gulpfile|gruntfile|\.eslintrc)\.(m|c)?js$/i;
const script = (path: string) => ['javascript', 'typescript'].includes(languageOf(path)?.id ?? '');
/** Code that runs in a server or as a program. JavaScript is told apart by who loads it. */
const server = (path: string) =>
  Boolean(languageOf(path)?.programming) && !script(path) && !/\.(vue|svelte|astro)$/i.test(path);

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;
const clean = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, 120);

interface Table {
  sources: string[];
  columns: string[];
}

/** Columns of `CREATE TABLE`, by name and type. The parser counts parentheses, so `DECIMAL(10,2)` stays whole. */
export function tablesIn(sql: string): { name: string; columns: string[]; line: number }[] {
  const found: { name: string; columns: string[]; line: number }[] = [];
  const pattern = /\bCREATE\s+(?:TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"[]?([\w.]+)[`"\]]?\s*\(/gi;
  for (const match of sql.matchAll(pattern)) {
    const columns: string[] = [];
    let depth = 1;
    let current = '';
    let quote = '';
    for (let i = match.index + match[0].length; i < sql.length && depth > 0; i++) {
      const c = sql[i] as string;
      if (quote) {
        if (c === quote) quote = '';
        current += c;
        continue;
      }
      if (c === "'") quote = c;
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (depth === 0 || (c === ',' && depth === 1)) {
        columns.push(clean(current));
        current = '';
      } else current += c;
    }
    found.push({ name: match[1] ?? '', columns: columns.filter(Boolean), line: lineOf(sql, match.index) });
  }
  return found;
}

export async function takeInventory(root: string, profile: TechnologyProfile): Promise<Inventory> {
  const scan = await scanTree(root);
  const limits = [...profile.limits];
  if (scan.truncated) limits.push('The tree is larger than what is read.');
  const own = scan.files.filter((f) => !/^(\.claude|\.codex|\.agents|\.opencode|foker)\//.test(f));
  // A file without an extension can be a program, as `bin/www`. Only its first line tells.
  const bare = own.filter((f) => /(^|\/)[A-Za-z][\w-]*$/.test(f) && !RUNS.test(f));
  if (bare.length > 200) limits.push(`Only 200 of ${bare.length} files without an extension were read.`);
  const programs: string[] = [];
  for (const path of bare.slice(0, 200))
    if ((await readInside(root, path, MAX_TEXT).catch(() => undefined))?.startsWith('#!')) programs.push(path);
  const runnable = new Set(programs);
  const readable = own.filter(
    (f) => languageOf(f) || runnable.has(f) || /(^|\/)(\.htaccess|web\.config|robots\.txt|sitemap\.xml)$/.test(f),
  );
  if (readable.length > MAX_SOURCES) limits.push(`Only ${MAX_SOURCES} of ${readable.length} source files were read.`);
  const texts = new Map<string, string>();
  for (const path of readable.slice(0, MAX_SOURCES)) {
    const text = await readInside(root, path, MAX_TEXT).catch(() => undefined);
    if (text === undefined) limits.push(`${path} was not read (too large or not a regular file).`);
    else texts.set(path, text);
  }
  const running = new Map(texts);
  const manifestFiles = own.filter((f) => RUNS.test(f) && !texts.has(f));
  if (manifestFiles.length > 200) limits.push(`Only 200 of ${manifestFiles.length} manifests were read.`);
  for (const path of manifestFiles.slice(0, 200)) {
    const text = await readInside(root, path, MAX_TEXT).catch(() => undefined);
    if (text !== undefined) running.set(path, text);
  }
  const { entries, absent } = findEntries(own, running);
  for (const { name, evidence } of absent)
    limits.push(`${evidence} runs ${name}, and the project does not have it: a build may write it.`);
  const frontend = profile.technologies.some((t) => /^(react|vue|angular|svelte|jquery|next|nuxt|astro)/.test(t.id));
  const sides = sidesOf(texts, new Set(own), entries, frontend);

  const parts: Omit<Component, 'id' | 'legacy'>[] = [];
  const add = (kind: ComponentKind, name: string, sources: string[], detail: string[] = []): void => {
    const same = parts.find((p) => p.kind === kind && p.name === name);
    if (same) {
      for (const s of sources) if (!same.sources.includes(s)) same.sources.push(s);
      for (const x of detail) if (!same.detail.includes(x)) same.detail.push(x);
    } else parts.push({ kind, name, sources, detail });
  };

  const covered = new Set<string>();
  const fileOf = (source: string) => source.replace(/:\d+$/, '');
  for (const route of profile.routes.items) {
    if (route.via === 'apache') continue;
    covered.add(fileOf(route.source));
    add(
      route.via === 'file' ? 'page' : 'endpoint',
      route.via === 'file' ? route.path : `${route.method} ${route.path}`,
      [route.source],
    );
  }
  if (profile.routes.total > profile.routes.items.length)
    limits.push(`${profile.routes.total - profile.routes.items.length} routes are not listed one by one.`);

  const tables = new Map<string, Table>();
  const table = (name: string, source: string, columns: string[] = []): void => {
    const key = name.toLowerCase();
    const entry = tables.get(key) ?? { sources: [], columns: [] };
    if (entry.sources.length < 20 && !entry.sources.includes(source)) entry.sources.push(source);
    if (columns.length) entry.columns = columns;
    tables.set(key, entry);
  };
  for (const [path, text] of texts) {
    const language = languageOf(path)?.id;
    const at = (index: number) => `${path}:${lineOf(text, index)}`;
    if (language === 'sql') {
      covered.add(path);
      for (const t of tablesIn(text)) table(t.name, `${path}:${t.line}`, t.columns);
      continue;
    }
    for (const t of tablesIn(text)) table(t.name, `${path}:${t.line}`, t.columns);
    for (const match of text.matchAll(/["'`][^"'`\n]*\b(?:FROM|INTO|UPDATE|JOIN)\s+[`"]?(\w{2,64})[`"]?/g))
      if (!/^(the|this|that|your|select|set|where|dual)$/i.test(match[1] ?? '')) table(match[1] ?? '', at(match.index));
    // Code inside a tag is not part of its address; its line breaks stay, so the lines still match.
    const page = markup(text);
    for (const match of page.matchAll(/<form\b([^>]*)>/gi)) {
      const attributes = match[1] ?? '';
      const attribute = (name: string) => new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)`, 'i').exec(attributes)?.[1];
      const end = page.indexOf('</form', match.index);
      const body = page.slice(match.index, end < 0 ? match.index + 5000 : end);
      const fields = [...body.matchAll(/<(?:input|select|textarea)\b[^>]*\bname\s*=\s*["']([^"']+)/gi)].map(
        (m) => m[1] ?? '',
      );
      add(
        'form',
        `${(attribute('method') ?? 'GET').toUpperCase()} ${clean(attribute('action') || path)}`,
        [`${path}:${lineOf(page, match.index)}`],
        [...new Set(fields)].slice(0, 40),
      );
    }
    const mark = (kind: ComponentKind, name: string, pattern: RegExp): void => {
      const match = pattern.exec(text);
      if (match) add(kind, name, [at(match.index)]);
    };
    mark(
      'auth',
      'session and access',
      /\bsession_start\s*\(|\$_SESSION\b|passport\.|login_required|express-session|req\.session\b|password_verify\s*\(/,
    );
    mark(
      'upload',
      'file uploads',
      /\$_FILES\b|\bmove_uploaded_file\s*\(|\bmulter\s*\(|\brequest\.FILES\b|\bUploadFile\b/,
    );
    mark('email', 'outgoing email', /(?<![\w>$])mail\s*\(|PHPMailer|nodemailer|\bsmtplib\b|\bsend_mail\s*\(/);
    mark('payment', 'payments', /\bstripe\b|\bpaypal\b|\bmercadopago\b|\bwompi\b|\bredsys\b/i);
    mark('seo', 'search and sharing metadata', /rel=["']canonical|property=["']og:|application\/ld\+json/i);
    if (/(^|\/)(cron|jobs?|scheduled)\//i.test(path)) {
      covered.add(path);
      add('scheduled', path, [path]);
    }
    if (/(^|\/)(robots\.txt|sitemap\.xml)$/.test(path)) add('seo', 'search and sharing metadata', [path]);
    if (/(^|\/)(\.htaccess|web\.config)$/.test(path)) add('configuration', path, [path]);
    if (SETTINGS.test(path)) {
      covered.add(path);
      add('configuration', path, [path]);
    } else if ((CLIENT.test(path) || runnable.has(path)) && !covered.has(path)) {
      covered.add(path);
      const starts = entries.find((e) => e.file === path);
      if (sides.client.has(path)) add('client', path, [path]);
      // A file that both sides load is moved twice: each side needs its own.
      if (sides.server.has(path) || runnable.has(path))
        add('module', path, [path], starts ? [`starts the application (${starts.evidence.join(', ')})`] : []);
    }
  }
  for (const [name, entry] of tables) {
    // A name seen once in a query and never created can be a mistake of the reading: the detail says so.
    const detail = entry.columns.length ? entry.columns : ['columns not found in the source'];
    add('table', name, entry.sources, detail);
  }
  for (const [path] of texts) {
    if (covered.has(path) || !server(path)) continue;
    covered.add(path);
    const starts = entries.find((e) => e.file === path);
    add('module', path, [path], starts ? [`starts the application (${starts.evidence.join(', ')})`] : []);
  }
  // What starts the application always has a component, also a shell script that nothing else would read.
  for (const { file, evidence } of entries) {
    if (covered.has(file) || !texts.has(file)) continue;
    covered.add(file);
    add('module', file, [file], [`starts the application (${evidence.join(', ')})`]);
  }
  // Data that the code names, or rows that a script inserts: without them the new application starts empty.
  const code = [...texts].filter(([path]) => languageOf(path)?.programming).map(([, text]) => text);
  for (const path of own) {
    if (!DATA.test(path) || NOT_DATA.test(path)) continue;
    const name = path.slice(path.lastIndexOf('/') + 1);
    const rows = /\.sql$/i.test(path) && /\binsert\s+into\b/i.test(texts.get(path) ?? '');
    if (rows) add('configuration', path, [path], ['rows that the script inserts']);
    else if (
      !/\.sql$/i.test(path) &&
      code.some((text) => [`/${name}`, `'${name}`, `"${name}`, `\`${name}`].some((n) => text.includes(n)))
    )
      add('configuration', path, [path], ['data that the code reads']);
  }
  const statics = own.filter((f) => STATIC.test(f));
  const folders = new Map<string, number>();
  for (const f of statics) {
    const folder = f.includes('/')
      ? f
          .split('/')
          .slice(0, 2)
          .join('/')
          .replace(/\/[^/]*\.[^/]*$/, '')
      : '.';
    folders.set(folder, (folders.get(folder) ?? 0) + 1);
  }
  for (const [folder, count] of folders) add('assets', folder, [folder], [`${count} files`]);
  for (const item of profile.unknown)
    if (item.id === 'language' && item.subject)
      add('unknown', `files ${item.subject}`, [], [`${item.files ?? 0} files in an unknown language`]);

  if (parts.length > MAX_COMPONENTS) limits.push(`${parts.length - MAX_COMPONENTS} components are not listed.`);
  const components = parts.slice(0, MAX_COMPONENTS).map((p, i) => {
    const files = new Set(p.sources.map(fileOf));
    return {
      id: `C${String(i + 1).padStart(2, '0')}`,
      ...p,
      legacy: profile.legacy.filter((l) => l.evidence.some((e) => files.has(fileOf(e)))).map((l) => l.id),
    };
  });
  const unassigned = readable.filter((f) => languageOf(f)?.programming && !covered.has(f));
  const found = discover(texts, components, new Set(own), await manifests(root, own));
  if (found.rules.length >= 400) limits.push('Only the first 400 rules are listed.');
  return { components, unassigned, limits, entries, ...found };
}

/** Packages that the manifests of the project declare, to tell a dependency that is used and not declared. */
async function manifests(root: string, files: readonly string[]): Promise<{ npm?: ReadonlySet<string> }> {
  const npm = new Set<string>();
  const paths = files.filter((f) => /(^|\/)package\.json$/.test(f)).slice(0, 50);
  for (const path of paths) {
    try {
      const data = JSON.parse((await readInside(root, path, MAX_TEXT)) ?? '{}') as Record<string, unknown>;
      if (typeof data['name'] === 'string') npm.add(data['name']);
      for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])
        for (const name of Object.keys((data[key] as Record<string, unknown> | undefined) ?? {})) npm.add(name);
    } catch {
      // A manifest that cannot be read proves nothing about what is missing.
      return {};
    }
  }
  return paths.length ? { npm } : {};
}
