/** SEO and accessibility of static HTML and component markup. Dynamic values are never reported as errors. */
import { posix } from 'node:path';
import type { Collection } from './files.js';
import { finding, RULES, type Rule } from './finding.js';
import { MARKUP } from './frontend.js';
import { inner, lineAt, markupTags, type Tag } from './scan.js';
import type { Finding } from './types.js';

const has = (tag: Tag, ...names: string[]) => tag.spread || names.some((n) => tag.attrs.has(n));
const meta = (all: Tag[], attr: string, value: string) =>
  all.some((t) => t.name === 'meta' && t.attrs.get(attr)?.toLowerCase() === value);

/** Visible text, expressions and child components count as a name; bare markup does not. */
function named(body: string): boolean {
  if (/<[A-Z][\w.]{0,60}|\{|<slot\b|<img\b[^<>]{0,500}?\balt\s*=\s*(["'])(?!\1)|aria-label|<title\b/.test(body))
    return true;
  return body.replace(/<[^<>]*>/g, ' ').trim().length > 0;
}

/** A link that opens a new window without saying what the opened page may reach. */
export const opensUnprotected = (tag: Tag): boolean =>
  /^(a|area)$/i.test(tag.name) &&
  !tag.spread &&
  tag.attrs.has('href') &&
  tag.attrs.get('target')?.toLowerCase() === '_blank' &&
  (!tag.attrs.has('rel') || /^(?!.*\b(noopener|noreferrer|opener)\b)/i.test(tag.attrs.get('rel') ?? 'noopener'));

export async function analyzeMarkup(c: Collection): Promise<Finding[]> {
  const findings: Finding[] = [];
  let pages = 0;
  let firstPage = '';
  for (const file of c.files) {
    if (!MARKUP.test(file.path)) continue;
    const raw = await c.read(file.path);
    if (raw === null) continue;
    const text = raw;
    const all = markupTags(file.path, text);
    /** `error` is reserved for real HTML files and JSX; other component languages are read less precisely. */
    const real = /\.(html?|jsx|tsx)$/i.test(file.path);
    const add = (rule: Rule, tag?: Tag, evidence?: string) =>
      findings.push(
        finding(rule, {
          path: file.path,
          ...(tag ? { line: lineAt(text, tag.index), element: text.slice(tag.index, tag.end) } : {}),
          ...(!real && rule.severity === 'error' ? { severity: 'warning' as const } : {}),
          evidence: evidence ?? (tag ? text.slice(tag.index, tag.end) : posix.basename(file.path)),
        }),
      );
    const root = all.find((t) => t.name === 'html');
    if (root && /\.(html?|astro)$/i.test(file.path)) {
      pages++;
      firstPage ||= file.path;
      if (!all.some((t) => t.name === 'title' && named(inner(text, t) ?? ''))) add(RULES.noTitle);
      if (!meta(all, 'name', 'description')) add(RULES.noDescription);
      if (!has(root, 'lang')) add(RULES.noLang, root);
      if (!all.some((t) => t.name === 'link' && t.attrs.get('rel')?.toLowerCase() === 'canonical'))
        add(RULES.noCanonical);
      if (!meta(all, 'name', 'viewport')) add(RULES.noViewport);
      if (
        /\.html?$/i.test(file.path) &&
        !all.some(
          (t) =>
            t.name === 'meta' &&
            (t.attrs.has('charset') || t.attrs.get('http-equiv')?.toLowerCase() === 'content-type'),
        )
      )
        add(RULES.noCharset);
    }
    const labelled = new Set(
      all.filter((t) => t.name === 'label').map((t) => t.attrs.get('for') ?? t.attrs.get('htmlfor') ?? ''),
    );
    const wrappers = all
      .filter((t) => t.name === 'label' && !t.selfClosing)
      .map((t) => {
        const body = inner(text, t);
        return [t.index, body === null ? t.end : t.end + body.length] as const;
      });
    let wrapper = 0;
    const wrapped = (index: number) => {
      while (wrapper < wrappers.length && (wrappers[wrapper] as readonly [number, number])[1] < index) wrapper++;
      const [from, to] = wrappers[wrapper] ?? [index, index];
      return index > from && index < to;
    };
    let level = 0;
    for (const tag of all) {
      if (opensUnprotected(tag)) add(RULES.noopener, tag);
      if (tag.name === 'img' && !has(tag, 'alt', 'aria-label', 'aria-hidden', 'role')) add(RULES.noAlt, tag);
      if (
        ['input', 'select', 'textarea'].includes(tag.name) &&
        !has(tag, 'aria-label', 'aria-labelledby', 'title') &&
        !['hidden', 'submit', 'button', 'reset', 'image'].includes(tag.attrs.get('type') ?? '') &&
        !(tag.attrs.has('id') && (tag.attrs.get('id') === null || labelled.has(tag.attrs.get('id') as string))) &&
        !wrapped(tag.index)
      )
        add(RULES.noLabel, tag);
      const heading = /^h([1-6])$/.exec(tag.name);
      if (heading) {
        const next = Number(heading[1]);
        if (level && next > level + 1) add(RULES.headingOrder, tag, `h${level} followed by h${next}`);
        level = next;
      }
      if (
        (tag.name === 'button' || (tag.name === 'a' && tag.attrs.has('href'))) &&
        !has(tag, 'aria-label', 'aria-labelledby', 'title', 'dangerouslysetinnerhtml', 'v-text', 'v-html', 'innerhtml')
      ) {
        const body = inner(text, tag);
        if (body !== null && !named(body)) add(RULES.noName, tag);
      }
    }
  }
  if (pages) {
    const names = c.files.map((f) => f.path);
    const robots = names.some((p) => /(^|\/)robots(\.txt|\.[jt]s)$/.test(p));
    const sitemap = names.some((p) => /(^|\/)sitemap[\w.-]*\.(xml|[jt]s)$/.test(p));
    if (!robots || !sitemap)
      findings.push(
        finding(RULES.noRobots, {
          path: firstPage,
          evidence: [robots ? '' : 'robots.txt', sitemap ? '' : 'sitemap'].filter(Boolean).join(', '),
        }),
      );
  }
  return findings;
}
