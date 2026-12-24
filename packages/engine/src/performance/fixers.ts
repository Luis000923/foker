/**
 * Registry of the automatic corrections. `safe`: the change cannot alter behaviour, which is provable from the
 * file itself. `review`: the change is deterministic, but a person has to look at the result; it only runs when
 * selected by id. Every transform refuses (returns a reason) instead of guessing.
 */
import { posix } from 'node:path';
import type { Text } from './finding.js';
import { opensUnprotected } from './markup.js';
import { HTML_RAW, scanTags, type Tag } from './scan.js';
import type { Finding } from './types.js';

export type FixClass = 'safe' | 'review';

export interface Transform {
  content: string;
  /** What was written, as it appears in the file. */
  change: string;
}
export type Outcome = Transform | { refused: Text };

export interface MarkupFixer {
  id: string;
  class: FixClass;
  apply(text: string, context: { lang?: string | undefined }): Outcome;
}

export const refused = (en: string, es: string): { refused: Text } => ({ refused: [en, es] });

const DYNAMIC = refused(
  'template syntax or markup that cannot be followed: not a static page',
  'sintaxis de plantilla o marcado que no se puede seguir: no es una página estática',
);
const NOTHING = refused('nothing to change', 'no hay nada que cambiar');
const NO_HEAD = refused('the page has no single <head> tag', 'la página no tiene una única etiqueta <head>');

/** Tags of a static HTML page, or `null` when it cannot be edited as one. */
function page(text: string): Tag[] | null {
  if (/\{\{|\{%|<%|<\?/.test(text)) return null;
  const { tags, broken } = scanTags(text, { raw: HTML_RAW });
  return broken || tags.filter((t) => t.name.toLowerCase() === 'html').length !== 1 ? null : tags;
}

const insert = (text: string, at: number, value: string) => `${text.slice(0, at)}${value}${text.slice(at)}`;

/** Inserts an element on its own line after `tag`, with the line ending and indentation of what follows. */
function insertAfter(text: string, tag: Tag, element: string): string {
  const next = /^(\r?\n)(?:[ \t]*\r?\n)*([ \t]*)(<\/)?/.exec(text.slice(tag.end));
  if (!next) return insert(text, tag.end, element);
  // Before a closing tag the indentation of the next line is the parent's: one level deeper.
  return insert(text, tag.end, `${next[1]}${next[2]}${next[3] ? '  ' : ''}${element}`);
}

function headElement(
  text: string,
  element: string,
  present: (tag: Tag) => boolean,
  after?: (tag: Tag) => boolean,
): Outcome {
  const tags = page(text);
  if (!tags) return DYNAMIC;
  if (tags.some((t) => t.name.toLowerCase() === 'meta' && present(t))) return NOTHING;
  const heads = tags.filter((t) => t.name.toLowerCase() === 'head');
  const head = heads[0];
  if (!head || heads.length !== 1 || head.selfClosing) return NO_HEAD;
  const anchor = (after && tags.find((t) => t.name.toLowerCase() === 'meta' && after(t))) || head;
  return { content: insertAfter(text, anchor, element), change: element };
}

const charsetMeta = (t: Tag) => t.attrs.has('charset') || t.attrs.get('http-equiv')?.toLowerCase() === 'content-type';

export const MARKUP_FIXERS: readonly MarkupFixer[] = [
  {
    id: 'PERF-SEO-003',
    class: 'safe',
    apply(text, { lang }) {
      if (!lang)
        return refused(
          'set performance.lang in foker.config.yaml: the language is never guessed',
          'define performance.lang en foker.config.yaml: el idioma nunca se adivina',
        );
      const tags = page(text);
      const root = tags?.find((t) => t.name.toLowerCase() === 'html');
      if (!root) return DYNAMIC;
      if (root.attrs.has('lang') || root.attrs.has('xml:lang')) return NOTHING;
      return { content: insert(text, root.index + 5, ` lang="${lang}"`), change: `lang="${lang}"` };
    },
  },
  {
    id: 'PERF-FE-010',
    class: 'safe',
    apply(text) {
      const tags = page(text);
      if (!tags) return DYNAMIC;
      // Only links without any `rel`: rewriting an existing value would touch what a person wrote.
      const links = tags.filter((t) => opensUnprotected(t) && !t.attrs.has('rel'));
      if (!links.length) return NOTHING;
      let content = text;
      for (const link of [...links].reverse())
        content = insert(content, link.index + 1 + link.name.length, ' rel="noopener"');
      return { content, change: `rel="noopener" ×${links.length}` };
    },
  },
  // Charset before viewport: the declaration has to stay first in <head>.
  {
    id: 'PERF-SEO-007',
    class: 'review',
    apply: (text) => headElement(text, '<meta charset="utf-8">', charsetMeta),
  },
  {
    id: 'PERF-SEO-005',
    class: 'review',
    apply: (text) =>
      headElement(
        text,
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        (t) => t.attrs.get('name')?.toLowerCase() === 'viewport',
        charsetMeta,
      ),
  },
];

export const DOCKERIGNORE_ID = 'PERF-INF-003';
export const DEPENDENCY_ID = 'PERF-DEP-001';

/** Whether a `RUN` installs the dependencies of the project: not one package, not a global tool. */
function installsProject(dockerfile: string): boolean {
  const joined = dockerfile.replace(/\\\r?\n/g, ' ');
  for (const [, run] of joined.matchAll(/^\s*RUN\s+(.*)$/gim)) {
    for (const command of (run as string).split(/&&|\|\||;|\|/)) {
      const words = command
        .replace(/[[\]"',]/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
      const at = words.findIndex((w) => /^(npm|pnpm|yarn|bun)$/.test(w));
      if (at < 0) continue;
      const [manager, verb, ...rest] = words.slice(at);
      const bare = manager === 'yarn' && (verb === undefined || verb.startsWith('-'));
      const verbs = manager === 'npm' ? /^(ci|install|i)$/ : /^(install|i|fetch)$/;
      const args = bare ? words.slice(at + 1) : rest;
      // A query about the tool installs nothing.
      if (args.some((a) => /^(-v|-h|--version|--help)$/.test(a))) continue;
      if (!bare && !verbs.test(verb ?? '')) continue;
      // An argument that is not a flag names a package (or a flag's value: not sure, so it does not count).
      if (args.every((a) => a.startsWith('-') && !/^(-g|--global|--location=global)$/.test(a))) return true;
    }
  }
  return false;
}

/**
 * A new `.dockerignore` for a root Dockerfile. It changes the build context, so it is `review`, and each line
 * is only written when the Dockerfile cannot be shown to need what it excludes.
 */
export function dockerignore(dockerfile: string): Outcome {
  const code = dockerfile.replace(/^\s*#.*$/gm, '');
  if (/^\s*(COPY|ADD)\s+(?!--from)[^\n]*(node_modules|\.git\b|\.env)/im.test(code))
    return refused(
      'the Dockerfile copies .git, node_modules or an env file by name',
      'el Dockerfile copia .git, node_modules o un archivo env por su nombre',
    );
  const lines = ['.env', '.env.*'];
  // Without `git` in a build step nothing in the image can need the repository.
  if (!/\bgit\b/.test(code)) lines.unshift('.git');
  // The host's node_modules is only redundant when the image installs its own.
  if (installsProject(code)) lines.push('node_modules', 'npm-debug.log');
  return { content: `${lines.join('\n')}\n`, change: lines.join(', ') };
}

interface Member {
  key: string;
  start: number;
  valueStart: number;
  end: number;
}

/** Members of the JSON object that opens at `at`, with their offsets. The text is already valid JSON. */
function members(text: string, at: number): Member[] {
  // The text is valid JSON; the optional closing quote keeps the scan linear on any other text.
  const token = /"(?:[^"\\]|\\.)*"?|[{}[\],:]|[^\s{}[\],:"]+/g;
  token.lastIndex = at;
  const out: Member[] = [];
  let depth = 0;
  let current: Member | null = null;
  let expectKey = true;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const value = m[0];
    if (depth === 1 && expectKey && value.startsWith('"')) {
      current = { key: JSON.parse(value) as string, start: m.index, valueStart: -1, end: -1 };
      expectKey = false;
      continue;
    }
    if (depth === 1 && value === ':' && current && current.valueStart < 0) {
      current.valueStart = m.index + 1 + (/^\s*/.exec(text.slice(m.index + 1))?.[0].length ?? 0);
      continue;
    }
    if (depth === 1 && (value === ',' || value === '}')) {
      if (current) out.push(current);
      current = null;
      expectKey = true;
      if (value === '}') break;
      continue;
    }
    if (value === '{' || value === '[') depth++;
    else if (value === '}' || value === ']') depth--;
    if (current) current.end = m.index + value.length;
  }
  return out;
}

const FIELDS = ['dependencies', 'devDependencies'];

/** Removes a dependency from `package.json` leaving every other byte as it was. */
export function removeDependency(text: string, name: string): Outcome {
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  let content = text;
  let removed = false;
  for (const field of FIELDS) {
    const object = members(content, content.indexOf('{', bom)).find((m) => m.key === field);
    if (!object || content[object.valueStart] !== '{') continue;
    const all = members(content, object.valueStart);
    const i = all.findIndex((m) => m.key === name);
    const found = all[i];
    if (!found) continue;
    removed = true;
    const next = all[i + 1];
    const previous = all[i - 1];
    const [from, to] = next
      ? [found.start, next.start]
      : previous
        ? [previous.end, found.end]
        : [object.valueStart + 1, object.end - 1];
    content = content.slice(0, from) + content.slice(to);
  }
  if (!removed) return NOTHING;
  // Proof of the edit: the same document, in the same order, minus that one key.
  const expected = JSON.parse(text.slice(bom)) as Record<string, Record<string, unknown> | undefined>;
  for (const field of FIELDS) delete expected[field]?.[name];
  if (JSON.stringify(JSON.parse(content.slice(bom))) !== JSON.stringify(expected))
    return refused('the edit could not be verified', 'no se pudo verificar la edición');
  return { content, change: `- ${name}` };
}

/** Class of the fixer of a finding, if one exists for that kind of file. */
export function fixClass(found: Pick<Finding, 'id' | 'path'>): FixClass | null {
  const markup = MARKUP_FIXERS.find((f) => f.id === found.id);
  if (markup) return /\.html?$/i.test(found.path) ? markup.class : null;
  if (found.id === DEPENDENCY_ID) return 'review';
  return found.id === DOCKERIGNORE_ID && posix.basename(found.path) === found.path ? 'review' : null;
}

/** Every rule id that has a fixer, in the order in which they are applied. */
export const FIXABLE: readonly string[] = [...MARKUP_FIXERS.map((f) => f.id), DOCKERIGNORE_ID, DEPENDENCY_ID];
