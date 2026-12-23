/**
 * Bounded SVG summary. A linear scanner, not an XML parser: no DTD processing, no custom entities, no external
 * references are resolved and nothing is executed.
 */
import { FokerError } from '@foker/core';
import type { VisionSvg } from '@foker/schemas';
import { cleanText, type Redactor } from './text.js';

const MAX_TAGS = 100_000;
const MAX_TAG_LENGTH = 8192;
const TEXT_ELEMENTS = new Set(['text', 'tspan', 'title', 'desc', 'textpath']);
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/gi, (all, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? all;
    const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** Index of the `>` that closes the tag opened before `from`, ignoring quoted ones; -1 when missing. */
function tagEnd(source: string, from: number): number {
  let quote = '';
  for (let i = from; i < source.length; i++) {
    const c = source[i] as string;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return i;
  }
  return -1;
}

const after = (source: string, marker: string, from: number): number => {
  const at = source.indexOf(marker, from);
  return at < 0 ? source.length : at + marker.length;
};

const top = (map: Map<string, number>, max: number): [string, number][] =>
  [...map].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, max);

const count = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

const redactions = (text: string) => text.split('[REDACTED').length;

/**
 * Redacts the text element by element and then all of it run together. A secret that only shows up joined was
 * split across elements: it cannot be cut out piece by piece, so the whole text is withheld.
 */
function redactElements(texts: string[], redact: Redactor | undefined) {
  const clean = cleanText(texts.join('\n'), 4000, redact);
  const joined = cleanText(texts.join(''), 64 * 1024, redact);
  const apart = cleanText(texts.join('\n'), 64 * 1024, redact);
  if (redactions(joined.text) <= redactions(apart.text)) return clean;
  return { text: '[REDACTED:split-secret]', truncated: clean.truncated, redacted: true };
}

/** @throws {FokerError} `FKR-INP-001` when the document has no `<svg>` root element. */
export function summarizeSvg(source: string, redact?: Redactor): VisionSvg {
  const elements = new Map<string, number>();
  const colors = new Map<string, number>();
  const texts: string[] = [];
  let root: Map<string, string> | undefined;
  let doctype = false;
  let externalReferences = 0;
  let scripts = 0;
  let textDepth = 0;
  // Text of the current outermost text element: its <tspan> pieces are one string.
  let current = '';
  let truncated = false;
  let tags = 0;
  let at = 0;

  const addColors = (value: string) => {
    for (const match of value.matchAll(/#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|rgba?\([0-9%., ]{5,40}\)/gi))
      count(colors, match[0].toLowerCase().slice(0, 32));
  };
  const addText = (value: string) => {
    current += decodeEntities(value);
  };
  const endText = () => {
    if (current.trim()) texts.push(current.trim());
    current = '';
  };

  while (at < source.length) {
    const open = source.indexOf('<', at);
    const between = source.slice(at, open < 0 ? source.length : open);
    if (textDepth > 0) addText(between);
    else if (between.includes('{')) addColors(between);
    if (open < 0) break;
    if (source.startsWith('<!--', open)) {
      at = after(source, '-->', open + 4);
      continue;
    }
    if (source.startsWith('<![CDATA[', open)) {
      at = after(source, ']]>', open + 9);
      const data = source.slice(open + 9, source.startsWith(']]>', at - 3) ? at - 3 : at);
      if (textDepth > 0) current += data;
      else addColors(data);
      continue;
    }
    if (source[open + 1] === '!' || source[open + 1] === '?') {
      if (/^<!(doctype|entity)/i.test(source.slice(open, open + 9))) doctype = true;
      at = after(source, '>', open + 1);
      continue;
    }
    const end = tagEnd(source, open + 1);
    if (end < 0 || ++tags > MAX_TAGS) {
      truncated = true;
      break;
    }
    at = end + 1;
    if (end - open > MAX_TAG_LENGTH) truncated = true;
    const tag = source.slice(open + 1, Math.min(end, open + 1 + MAX_TAG_LENGTH));
    const closing = tag.startsWith('/');
    const name = /^\/?([A-Za-z][\w:.-]{0,31})/.exec(tag)?.[1]?.replace(/^svg:/i, '');
    if (!name) continue;
    const lower = name.toLowerCase();
    if (closing) {
      if (TEXT_ELEMENTS.has(lower) && textDepth > 0 && --textDepth === 0) endText();
      continue;
    }
    count(elements, lower);
    if (lower === 'script') scripts++;
    if (TEXT_ELEMENTS.has(lower) && !tag.endsWith('/')) textDepth++;
    const attributes = new Map<string, string>();
    // The attribute name is anchored on a preceding space, so a long tag is scanned once.
    for (const match of tag.matchAll(/\s([A-Za-z_:][\w:.-]{0,63})\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
      attributes.set((match[1] as string).toLowerCase(), match[2] ?? match[3] ?? '');
    for (const [key, value] of attributes) {
      if (key === 'href' || key === 'xlink:href') {
        if (/^\s*(https?:|\/\/|file:|data:)/i.test(value)) externalReferences++;
      } else if (/^(fill|stroke|stop-color|color|style|flood-color|lighting-color)$/.test(key)) addColors(value);
    }
    if (lower === 'svg') root ??= attributes;
  }
  endText();
  if (!root) throw new FokerError('FKR-INP-001', 'Not an SVG document: no <svg> element');

  const clean = redactElements(texts, redact);
  const dimension = (value: string | undefined, max: number) =>
    value === undefined ? undefined : cleanText(value, max, redact).text || undefined;
  const viewBox = dimension(root.get('viewbox'), 64);
  const width = dimension(root.get('width'), 32);
  const height = dimension(root.get('height'), 32);
  return {
    ...(viewBox ? { viewBox } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    colors: top(colors, 16).map(([value, n]) => ({ value, count: n })),
    elements: top(elements, 48).map(([name, n]) => ({ name, count: n })),
    text: clean.text,
    truncated: truncated || clean.truncated,
    redacted: clean.redacted,
    doctype,
    externalReferences,
    scripts,
  };
}
