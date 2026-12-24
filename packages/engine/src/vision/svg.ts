/**
 * Bounded SVG summary. A linear scanner, not an XML parser: no DTD processing, no custom entities, no external
 * references are resolved and nothing is executed.
 */
import type { VisionSvg } from '@foker/schemas';
import { visionError } from './messages.js';
import { bounded, cleanText, normalize, type Redactor, redactText } from './text.js';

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

const SPLIT = '[REDACTED:split-secret]';

/**
 * The parts of `input` that `output` replaced by a redaction mark, or `undefined` when they cannot be located.
 * The text kept between marks is searched from both ends, so an ambiguous span is taken at its widest.
 */
function redactedSpans(input: string, output: string): [number, number][] | undefined {
  const kept = output.split(/\[REDACTED[^\]]*\]/);
  const last = kept.length - 1;
  if (last === 0) return input === output ? [] : undefined;
  const head = kept[0] as string;
  const tail = kept[last] as string;
  if (!input.startsWith(head) || !input.endsWith(tail)) return undefined;
  const ends = [head.length];
  for (let i = 1; i < last; i++) {
    const part = kept[i] as string;
    const at = input.indexOf(part, ends[i - 1]);
    if (at < 0) return undefined;
    ends.push(at + part.length);
  }
  const starts = new Array<number>(kept.length);
  starts[last] = input.length - tail.length;
  for (let i = last - 1; i > 0; i--) {
    const part = kept[i] as string;
    const at = input.lastIndexOf(part, (starts[i + 1] as number) - part.length);
    if (at < 0) return undefined;
    starts[i] = at;
  }
  return ends.map((end, i) => [end, starts[i + 1] as number]);
}

/** Longest stretch of consecutive elements examined together, and the redaction work spent on them. */
const WINDOW = 160;
const WINDOW_BUDGET = 4 * 1024 * 1024;

/**
 * Elements that hold a piece of a secret split across several of them. Each run of consecutive elements is
 * redacted on its own as well as the whole text, because what surrounds a secret can hide it (a word glued
 * before it). A redaction counts when it crosses elements, or when its element is not redacted alone.
 * Elements from `checked` on were not examined: the work budget ran out.
 */
function splitElements(parts: string[], redact: Redactor | undefined) {
  const withheld = new Set<number>();
  const changes = new Map<number, boolean>();
  const redactedAlone = (i: number) => {
    let known = changes.get(i);
    if (known === undefined) {
      known = redactText(parts[i] as string, redact) !== parts[i];
      changes.set(i, known);
    }
    return known;
  };
  /** `false` when the positions of the redactions cannot be told. */
  const examine = (first: number, pieces: string[]) => {
    const text = pieces.join('');
    const output = redactText(text, redact);
    if (output === text) return true;
    const spans = redactedSpans(text, output);
    if (!spans) return false;
    let start = 0;
    let span = 0;
    for (const [offset, piece] of pieces.entries()) {
      const end = start + piece.length;
      while (span < spans.length && (spans[span] as [number, number])[1] <= start) span++;
      for (let at = span; at < spans.length && (spans[at] as [number, number])[0] < end; at++) {
        const [from, to] = spans[at] as [number, number];
        if (from < start || to > end || !redactedAlone(first + offset)) withheld.add(first + offset);
      }
      start = end;
    }
    return true;
  };
  const located = examine(0, parts);
  let budget = WINDOW_BUDGET;
  let checked = 0;
  for (; located && checked < parts.length && budget > 0; checked++) {
    const pieces = [(parts[checked] as string).slice(-WINDOW)];
    let inner = 0;
    for (let last = checked + 1; last < parts.length && inner <= WINDOW; last++) {
      const part = parts[last] as string;
      const window = [...pieces, part.slice(0, WINDOW)];
      budget -= window.reduce((sum, piece) => sum + piece.length, 0);
      // A piece cut to the window keeps its place: offsets are only compared within the window.
      if (!examine(checked, window)) for (const i of window.keys()) withheld.add(checked + i);
      pieces.push(part);
      inner += part.length;
    }
  }
  return { withheld, located, checked };
}

/** Text of the SVG elements, one per line; elements that hold part of a split secret are withheld. */
function redactElements(texts: string[], redact: Redactor | undefined) {
  const parts: string[] = [];
  let length = 0;
  let dropped = false;
  for (const text of texts) {
    if (length > 64 * 1024) {
      dropped = true;
      break;
    }
    const examined = bounded(text, 4000);
    dropped ||= examined.length < text.length;
    // A mark written in the file must not be taken for one of ours.
    const part = normalize(examined).replaceAll('[REDACTED', '[redacted');
    if (part) parts.push(part);
    length += part.length;
  }
  const { withheld, located, checked } = splitElements(parts, redact);
  if (!located) return { text: SPLIT, truncated: dropped, redacted: true };
  // What was not examined is not shown.
  const examinedParts = parts.slice(0, checked);
  dropped ||= examinedParts.length < parts.length;
  const shown = examinedParts.map((part, i) => (!withheld.has(i) ? part : withheld.has(i - 1) ? '' : SPLIT));
  const clean = cleanText(shown.join('\n'), 4000, redact);
  return { text: clean.text, truncated: dropped || clean.truncated, redacted: clean.redacted || withheld.size > 0 };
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
  if (!root)
    throw visionError(
      'FKR-INP-001',
      'Not an SVG document: no <svg> element',
      'No es un documento SVG: falta el elemento <svg>',
    );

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
