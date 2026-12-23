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

export const lineAt = (text: string, index: number): number => {
  let line = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < index; i = text.indexOf('\n', i + 1)) line++;
  return line;
};

/** Replaces comments with spaces (newlines kept) so tags inside them are ignored. */
export function stripMarkupComments(text: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const start = text.indexOf('<!--', at);
    if (start < 0) return out + text.slice(at);
    const close = text.indexOf('-->', start + 4);
    const end = close < 0 ? text.length : close + 3;
    out += text.slice(at, start) + text.slice(start, end).replace(/[^\n]/g, ' ');
    at = end;
  }
}

const MAX_TAGS = 20000;
const NAME = /[A-Za-z0-9:_.-]/;

/** Start tags of HTML, JSX, TSX, Vue, Svelte or Astro. Unterminated tags are dropped. */
export function tags(text: string): Tag[] {
  const out: Tag[] = [];
  const n = text.length;
  for (let i = text.indexOf('<'); i >= 0 && out.length < MAX_TAGS; i = text.indexOf('<', i + 1)) {
    if (!/[A-Za-z]/.test(text[i + 1] ?? '')) continue;
    let p = i + 1;
    while (p < n && NAME.test(text[p] as string)) p++;
    const name = text.slice(i + 1, p);
    const attrs = new Map<string, string | null>();
    let spread = false;
    let closed = -1;
    let selfClosing = false;
    const limit = Math.min(n, p + 8000);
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
      if (c === '{') {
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
      while (q < limit && !/[\s=/>{<]/.test(text[q] as string)) q++;
      if (q === p) {
        p++;
        continue;
      }
      const raw = text.slice(p, q).toLowerCase();
      let value: string | null = '';
      while (/\s/.test(text[q] ?? '')) q++;
      if (text[q] === '=') {
        q++;
        while (/\s/.test(text[q] ?? '')) q++;
        const quote = text[q];
        if (quote === '"' || quote === "'") {
          const stop = text.indexOf(quote, q + 1);
          if (stop < 0 || stop > limit) break;
          value = text.slice(q + 1, stop);
          q = stop + 1;
        } else if (quote === '{') {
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
      const bound = /^(:|v-bind:|bind:)/.exec(raw);
      if (raw === 'v-bind') spread = true;
      if (bound) attrs.set(raw.slice(bound[0].length), null);
      else attrs.set(raw, value?.includes('{') ? null : value);
      p = q;
    }
    if (closed >= 0) {
      out.push({ name, attrs, spread, index: i, end: closed + 1, selfClosing });
      i = closed;
    }
  }
  return out;
}

function braceEnd(text: string, open: number, limit: number): number {
  let depth = 0;
  for (let i = open; i < limit; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return limit;
}

/** Text between a start tag and its closing tag (no nesting of the same name). `null` when unclosed. */
export function inner(text: string, tag: Tag): string | null {
  if (tag.selfClosing) return '';
  const close = text.indexOf(`</${tag.name}`, tag.end);
  return close < 0 ? null : text.slice(tag.end, close);
}

/** Source with comments (and optionally string contents) blanked; offsets and lines are preserved. */
export function mask(source: string, strings = true): string {
  const out = source.split('');
  const blank = (from: number, to: number) => {
    for (let i = from; i < to && i < out.length; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      blank(i, end < 0 ? source.length : end);
      i = end < 0 ? source.length : end;
    } else if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      blank(i, end < 0 ? source.length : end + 2);
      i = end < 0 ? source.length : end + 1;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      for (; j < source.length && source[j] !== c; j++) {
        if (source[j] === '\\') j++;
        // An apostrophe in JSX text is not a string: single and double quotes end at the line.
        else if (c !== '`' && source[j] === '\n') break;
      }
      if (source[j] === c) {
        if (strings) blank(i + 1, j);
        i = j;
      }
    }
  }
  return out.join('');
}

/** Bodies of `for`, `while`, `do` and `forEach`/`map` callbacks of masked source. */
export function loopBodies(masked: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const head = /\b(for|while)\s*(await\s*)?\(|\bdo\s*\{|\.(forEach|map|flatMap)\s*\(\s*async\b/g;
  for (let m = head.exec(masked); m && out.length < 500; m = head.exec(masked)) {
    let at = m.index + m[0].length;
    if (m[0].startsWith('for') || m[0].startsWith('while')) {
      let depth = 1;
      for (; at < masked.length && depth; at++) depth += masked[at] === '(' ? 1 : masked[at] === ')' ? -1 : 0;
    }
    const open = m[0].startsWith('do') ? at - 1 : masked.indexOf('{', at);
    if (open < 0 || open - at > 300) continue;
    let depth = 0;
    let end = open;
    for (; end < masked.length; end++) {
      if (masked[end] === '{') depth++;
      else if (masked[end] === '}' && --depth === 0) break;
    }
    out.push({ start: open, end });
  }
  return out;
}
