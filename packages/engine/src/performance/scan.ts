/** Tolerant, linear scanners for markup and source. They never evaluate anything. */

export interface Tag {
  name: string;
  /** Lower-cased attribute names; `null` is a dynamic value (`{expr}`, `:prop`, `v-bind`). */
  attrs: Map<string, string | null>;
  /** The element spreads props (`{...rest}`, `v-bind="x"`): absent attributes may still exist. */
  spread: boolean;
  index: number;
  end: number;
  selfClosing: boolean;
}

let indexed = '';
let breaks: number[] = [];

/** 1-based line of an offset. The newline index of the last text is kept: many findings stay linear. */
export function lineAt(text: string, index: number): number {
  if (text !== indexed) {
    indexed = text;
    breaks = [];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) breaks.push(i);
  }
  let low = 0;
  let high = breaks.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((breaks[mid] as number) < index) low = mid + 1;
    else high = mid;
  }
  return low + 1;
}

/** Text of the line holding an offset. */
export function lineText(text: string, index: number): string {
  const line = lineAt(text, index);
  return text.slice(line > 1 ? (breaks[line - 2] as number) + 1 : 0, breaks[line - 1] ?? text.length).slice(0, 400);
}

export interface TagOptions {
  /** `{` starts an expression (JSX, Vue, Svelte, Astro); in HTML it is plain text. */
  braces?: boolean;
  /** Elements whose content is not markup. */
  raw?: ReadonlySet<string>;
}

export const HTML_RAW: ReadonlySet<string> = new Set(
  'script style textarea title xmp noscript iframe noembed noframes plaintext template'.split(' '),
);

const MAX_TAGS = 20000;
const MAX_TAG = 8000;
const NAME = /[A-Za-z0-9:_.-]/;

/** End of the content of a raw-text element: the offset of its closing tag (nesting only for `template`). */
function rawEnd(text: string, name: string, from: number): number {
  const pattern = new RegExp(`<(/?)${name}(?=[\\s/>])`, 'gi');
  pattern.lastIndex = from;
  let depth = 1;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    if (m[1]) depth--;
    else if (name === 'template') depth++;
    if (depth === 0) return m.index;
  }
  return text.length;
}

/**
 * Start tags, in one forward pass: nothing inside comments, attribute strings or raw-text elements is a tag.
 * `broken` reports markup that could not be followed (unterminated tag, quote or comment).
 */
export function scanTags(text: string, options: TagOptions = {}): { tags: Tag[]; broken: boolean } {
  const out: Tag[] = [];
  const n = text.length;
  let broken = false;
  let i = text.indexOf('<');
  while (i >= 0 && out.length < MAX_TAGS) {
    let next = i + 1;
    if (text.startsWith('<!--', i)) {
      const close = text.indexOf('-->', i + 4);
      if (close < 0) return { tags: out, broken: true };
      next = close + 3;
    } else if (!options.braces && (text[i + 1] === '!' || text[i + 1] === '?')) {
      const close = text.indexOf('>', i + 2);
      next = close < 0 ? n : close + 1;
    } else if (/[A-Za-z]/.test(text[i + 1] ?? '')) {
      let p = i + 1;
      while (p < n && NAME.test(text[p] as string)) p++;
      const name = text.slice(i + 1, p);
      const attrs = new Map<string, string | null>();
      let spread = false;
      let closed = -1;
      let selfClosing = false;
      const limit = Math.min(n, p + MAX_TAG);
      const window = text.slice(0, limit);
      while (p < limit) {
        const c = text[p] as string;
        if (c === '>') {
          closed = p;
          break;
        }
        if (c === '/' && text[p + 1] === '>') {
          closed = p + 1;
          selfClosing = true;
          break;
        }
        if (c === '<') break;
        if (c === '{' && options.braces) {
          const stop = braceEnd(text, p, limit);
          if (text.slice(p + 1, p + 4) === '...') spread = true;
          p = stop + 1;
          continue;
        }
        if (/\s|\//.test(c)) {
          p++;
          continue;
        }
        let q = p;
        while (q < limit && !/[\s=/><]/.test(text[q] as string) && !(options.braces && text[q] === '{')) q++;
        if (q === p) {
          p++;
          continue;
        }
        const rawName = text.slice(p, q).toLowerCase();
        let value: string | null = '';
        while (q < limit && /\s/.test(text[q] as string)) q++;
        if (text[q] === '=') {
          q++;
          while (q < limit && /\s/.test(text[q] as string)) q++;
          const quote = text[q];
          if (quote === '"' || quote === "'") {
            const stop = window.indexOf(quote, q + 1);
            // An unterminated quote swallows the rest of the window: resume after it, never inside it.
            if (stop < 0) {
              p = limit;
              break;
            }
            value = text.slice(q + 1, stop);
            q = stop + 1;
          } else if (quote === '{' && options.braces) {
            const stop = braceEnd(text, q, limit);
            value = null;
            q = stop + 1;
          } else {
            let stop = q;
            while (stop < limit && !/[\s>]/.test(text[stop] as string)) stop++;
            value = text.slice(q, stop);
            q = stop;
          }
        }
        // Bound values: Vue `:alt`/`v-bind:alt`, Svelte `bind:`, Angular `[alt]`/`[attr.alt]`.
        const bound = /^(:|v-bind:|bind:)(.*)$|^\[(?:attr\.)?([^\]]*)\]$/.exec(rawName);
        if (rawName === 'v-bind') spread = true;
        if (bound) attrs.set(bound[2] ?? (bound[3] as string), null);
        else attrs.set(rawName, value?.includes('{') ? null : value);
        p = q;
      }
      next = Math.max(i + 1, p);
      if (closed >= 0) {
        const lower = name.toLowerCase();
        // In HTML `<script />` is an open tag: what follows is its content.
        if (options.raw === HTML_RAW && HTML_RAW.has(lower)) selfClosing = false;
        out.push({ name, attrs, spread, index: i, end: closed + 1, selfClosing });
        next = closed + 1;
        if (!selfClosing && options.raw?.has(lower)) next = rawEnd(text, lower, next);
      } else broken = true;
    }
    i = text.indexOf('<', next);
  }
  return { tags: out, broken };
}

function braceEnd(text: string, open: number, limit: number): number {
  let depth = 0;
  for (let i = open; i < limit; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return limit;
}

const COMPONENT_RAW: ReadonlySet<string> = new Set(['script', 'style']);

/** The real tags of a markup file, according to its language. */
export function markupTags(path: string, text: string): Tag[] {
  if (/\.html?$/i.test(path)) return scanTags(text, { raw: HTML_RAW }).tags;
  if (/\.(vue|svelte|astro)$/i.test(path)) return scanTags(text, { braces: true, raw: COMPONENT_RAW }).tags;
  // JSX: a `<` inside a string or a comment is text.
  const masked = mask(text, true, true);
  return scanTags(text, { braces: true }).tags.filter((t) => masked[t.index] === '<');
}

const MAX_ELEMENT = 5000;

/** Text between a start tag and its closing tag (bounded). `null` when unclosed. */
export function inner(text: string, tag: Tag): string | null {
  if (tag.selfClosing) return '';
  const body = text.slice(tag.end, tag.end + MAX_ELEMENT);
  const close = body.indexOf(`</${tag.name}`);
  return close < 0 ? null : body.slice(0, close);
}

/** Source with comments (and optionally string contents) blanked; offsets and lines are preserved. */
export function mask(source: string, strings = true, jsx = false): string {
  const out = source.split('');
  const blank = (from: number, to: number) => {
    for (let i = from; i < to && i < out.length; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  /** Offset up to which a quote character is known to have no partner. */
  const unpaired: Record<string, number> = {};
  for (let i = 0; i < source.length; i++) {
    const c = source[i] as string;
    // In JSX text `http://` is not a comment and the apostrophe of `Don't` opens no string.
    if (c === '/' && source[i + 1] === '/' && !(jsx && source[i - 1] === ':')) {
      const end = source.indexOf('\n', i);
      blank(i, end < 0 ? source.length : end);
      i = end < 0 ? source.length : end;
    } else if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      blank(i, end < 0 ? source.length : end + 2);
      i = end < 0 ? source.length : end + 1;
    } else if ((c === '"' || c === "'" || c === '`') && i >= (unpaired[c] ?? 0) && (!jsx || opensString(source, i))) {
      let j = i + 1;
      for (; j < source.length && source[j] !== c; j++) {
        if (source[j] === '\\') j++;
        // An apostrophe in JSX text is not a string: single and double quotes end at the line.
        else if (c !== '`' && source[j] === '\n') break;
      }
      if (source[j] === c) {
        if (strings) blank(i + 1, j);
        i = j;
      } else unpaired[c] = j;
    }
  }
  return out.join('');
}

/** Whether a quote of a JSX file stands where an expression can start; anywhere else it is text. */
function opensString(source: string, quote: number): boolean {
  // A backtick right after a name is a tagged template (html`…`); a quote there is an apostrophe.
  if (/[\w$]/.test(source[quote - 1] ?? '')) return source[quote] === '`';
  let i = quote - 1;
  while (i >= 0 && /\s/.test(source[i] as string)) i--;
  if (i < 0 || '=([{,:;+-*?|&!<'.includes(source[i] as string)) return true;
  if (source[i] === '>') return source[i - 1] === '=';
  return /(^|[^\w$])(return|case|from|typeof|import|in|of|default|else|yield|await)$/.test(
    source.slice(Math.max(0, i - 8), i + 1),
  );
}

export interface Loop {
  start: number;
  end: number;
  kind: 'for' | 'while' | 'callback';
  /** Text of the loop header. */
  head: string;
}

const MAX_BODY = 20000;

function matching(text: string, open: number, pair: '()' | '{}', max: number): number {
  let depth = 0;
  const end = Math.min(text.length, open + max);
  for (let i = open; i < end; i++) {
    if (text[i] === pair[0]) depth++;
    else if (text[i] === pair[1] && --depth === 0) return i;
  }
  return -1;
}

/** Bodies of loops (braced or not) and of `forEach`/`map` callbacks of masked source. */
export function loopBodies(masked: string): Loop[] {
  const out: Loop[] = [];
  const pattern = /\b(for|while)\s*(?:await\s*)?\(|\bdo\s*\{|\.(?:forEach|map|flatMap)\s*\(/g;
  for (let m = pattern.exec(masked); m && out.length < 500; m = pattern.exec(masked)) {
    const open = m.index + m[0].length - 1;
    if (m[0].startsWith('.')) {
      const close = matching(masked, open, '()', 5000);
      if (close > 0) out.push({ start: open, end: close, kind: 'callback', head: '' });
      continue;
    }
    let body = open;
    if (!m[0].startsWith('do')) {
      const close = matching(masked, open, '()', 500);
      if (close < 0) continue;
      body = close + 1;
      while (body < masked.length && /\s/.test(masked[body] as string)) body++;
    }
    const head = masked.slice(m.index, body);
    let end: number;
    if (masked[body] === '{') end = matching(masked, body, '{}', MAX_BODY);
    else {
      const stop = masked.indexOf(';', body);
      end = stop < 0 || stop - body > 500 ? -1 : stop;
    }
    if (end > 0) out.push({ start: body, end, kind: m[1] === 'for' ? 'for' : 'while', head });
  }
  return out;
}

/** Bodies of HTTP request handlers of masked source. */
export function handlerBodies(masked: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const pattern =
    /\(\s*(?:req|request)\b[^)]{0,80},\s*(?:res|response|reply)\b|\bfunction\s+(?:GET|POST|PUT|PATCH|DELETE)\s*\(/g;
  for (let m = pattern.exec(masked); m && out.length < 200; m = pattern.exec(masked)) {
    const params = matching(masked, masked.indexOf('(', m.index), '()', 500);
    if (params < 0) continue;
    const open = masked.indexOf('{', params);
    if (open < 0 || open - params > 200) continue;
    const end = matching(masked, open, '{}', MAX_BODY);
    if (end > 0) out.push({ start: open, end });
  }
  return out;
}
