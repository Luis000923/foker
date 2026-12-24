/**
 * Reads a page as a list of tags and texts, in one pass. It is not a browser: it compares two pages that it reads in
 * the same way, and nothing here is shown or run.
 */
const RAW = new Set(['script', 'style', 'template', 'noscript', 'textarea', 'title']);
const HIDDEN = new Set(['script', 'style', 'template', 'noscript', 'head', 'title']);
const INLINE = new Set(
  'a abbr b bdi cite code data em i kbd label mark q s small span strong sub sup time u var'.split(' '),
);

interface Tag {
  name: string;
  closing: boolean;
  attributes: Map<string, string>;
}
export type Piece = { text: string } | { tag: Tag };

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
export const squash = (text: string): string => text.replace(/[\s\u00a0]+/g, ' ').trim();

const SPACE = /\s/;
const LETTER = /[a-z]/i;

/** Reads one tag from its `<`. Returns where it ends, or -1 when the page ends first. */
function readTag(html: string, start: number): { tag: Tag; end: number } | undefined {
  let at = start + 1;
  const closing = html[at] === '/';
  if (closing) at++;
  const nameAt = at;
  while (at < html.length && !SPACE.test(html[at] as string) && html[at] !== '>' && html[at] !== '/') at++;
  const tag: Tag = { name: html.slice(nameAt, at).toLowerCase(), closing, attributes: new Map() };
  while (at < html.length) {
    while (at < html.length && (SPACE.test(html[at] as string) || html[at] === '/')) at++;
    if (html[at] === '>') return { tag, end: at + 1 };
    const keyAt = at;
    while (at < html.length && !SPACE.test(html[at] as string) && !'=>/'.includes(html[at] as string)) at++;
    const key = html.slice(keyAt, at).toLowerCase();
    while (at < html.length && SPACE.test(html[at] as string)) at++;
    let value = '';
    if (html[at] === '=') {
      at++;
      while (at < html.length && SPACE.test(html[at] as string)) at++;
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, at + 1);
        if (close < 0) return undefined;
        value = html.slice(at + 1, close);
        at = close + 1;
      } else {
        const valueAt = at;
        while (at < html.length && !SPACE.test(html[at] as string) && html[at] !== '>') at++;
        value = html.slice(valueAt, at);
      }
    }
    if (key && !tag.attributes.has(key)) tag.attributes.set(key, decode(value));
  }
  return undefined;
}

export function readHtml(html: string): Piece[] {
  const pieces: Piece[] = [];
  const lower = html.toLowerCase();
  let at = 0;
  let textAt = 0;
  const text = (end: number) => {
    if (end > textAt) pieces.push({ text: decode(html.slice(textAt, end)) });
  };
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open < 0) break;
    const next = html[open + 1] ?? '';
    if (next === '!' || next === '?') {
      text(open);
      const comment = html.startsWith('<!--', open);
      const end = html.indexOf(comment ? '-->' : '>', open + 2);
      textAt = at = end < 0 ? html.length : end + (comment ? 3 : 1);
      continue;
    }
    if (!LETTER.test(next) && !(next === '/' && LETTER.test(html[open + 2] ?? ''))) {
      at = open + 1;
      continue;
    }
    const read = readTag(html, open);
    text(open);
    if (!read) {
      textAt = html.length;
      break;
    }
    pieces.push({ tag: read.tag });
    textAt = at = read.end;
    if (!read.tag.closing && RAW.has(read.tag.name)) {
      const end = lower.indexOf(`</${read.tag.name}`, at);
      if (end < 0) {
        text(html.length);
        textAt = html.length;
        break;
      }
      const code = html.slice(at, end);
      // Only the text elements use entities; a script is kept as it is written.
      if (code) pieces.push({ text: ['title', 'textarea'].includes(read.tag.name) ? decode(code) : code });
      textAt = at = end;
    }
  }
  text(html.length);
  return pieces;
}

/** Text that a visitor reads. Block tags separate words; inline ones do not. */
export function textOf(pieces: readonly Piece[]): string {
  let out = '';
  let hidden: string | null = null;
  for (const piece of pieces) {
    if ('text' in piece) {
      if (!hidden) out += piece.text;
      continue;
    }
    const { name, closing } = piece.tag;
    if (hidden) {
      if (closing && name === hidden) hidden = null;
      // A page without </head>: its body is visible.
      else if (hidden === 'head' && name === 'body') hidden = null;
    } else if (!closing && HIDDEN.has(name)) hidden = name;
    if (!INLINE.has(name)) out += ' ';
  }
  return squash(out);
}
export const visibleText = (html: string): string => textOf(readHtml(html));

/** The pieces inside each element with that name; one inside another belongs to the outer one. */
export function elements(pieces: readonly Piece[], name: string): { tag: Tag; inside: Piece[] }[] {
  const found: { tag: Tag; inside: Piece[] }[] = [];
  let current: { tag: Tag; inside: Piece[] } | undefined;
  for (const piece of pieces) {
    if ('tag' in piece && piece.tag.name === name) {
      if (piece.tag.closing) current = undefined;
      else if (!current) {
        current = { tag: piece.tag, inside: [] };
        found.push(current);
      }
    } else current?.inside.push(piece);
  }
  return found;
}

export interface FormSeen {
  action: string;
  method: string;
  names: string[];
  hidden: Record<string, string>;
}
const FIELDS = new Set(['input', 'select', 'textarea', 'button']);

export function formsIn(pieces: readonly Piece[]): FormSeen[] {
  return elements(pieces, 'form').map(({ tag, inside }) => {
    const names: string[] = [];
    const hidden: Record<string, string> = {};
    for (const piece of inside) {
      if (!('tag' in piece) || piece.tag.closing || !FIELDS.has(piece.tag.name)) continue;
      const name = piece.tag.attributes.get('name');
      if (!name) continue;
      if (piece.tag.attributes.get('type')?.toLowerCase() === 'hidden')
        hidden[name] = piece.tag.attributes.get('value') ?? '';
      else names.push(name);
    }
    return {
      action: tag.attributes.get('action') ?? '',
      method: (tag.attributes.get('method') || 'get').toUpperCase(),
      names: [...new Set(names)].sort(),
      hidden,
    };
  });
}
