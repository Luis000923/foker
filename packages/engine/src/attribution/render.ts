import { createHash } from 'node:crypto';
import { type AttributionSettings, FOKER_IDENTITY } from './settings.js';

/** Marcadores de la sección administrada del README (ADR-046). Fuera de ellos no se toca nada. */
export const ATTRIBUTION_START = '<!-- FOKER_ATTRIBUTION_START -->';
export const ATTRIBUTION_END = '<!-- FOKER_ATTRIBUTION_END -->';

/** Huella de contenido para `managed` en `.foker/project.json`. */
export function contentHash(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

/** JSON con claves ordenadas: huella estable de un valor. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

/**
 * URL del badge estático de shields.io. Lo resuelve el navegador de quien lee el README; Foker no
 * hace ninguna petición. `-` y `_` se duplican según la sintaxis de shields.io.
 */
export function badgeUrl(badge: AttributionSettings['badge']): string {
  const text = encodeURIComponent(badge.label.replace(/-/g, '--').replace(/_/g, '__'));
  return `https://img.shields.io/badge/${text}-${badge.color}?style=${badge.style}`;
}

/** Línea Markdown de atribución: badge enlazado o, con el badge desactivado, un enlace de texto. */
export function attributionLine(settings: Pick<AttributionSettings, 'badge' | 'repository'>): string {
  const { badge, repository } = settings;
  return badge.enabled ? `[![${badge.label}](${badgeUrl(badge)})](${repository})` : `[${badge.label}](${repository})`;
}

/** Líneas de la sección administrada, marcadores incluidos. */
export function readmeSection(settings: Pick<AttributionSettings, 'badge' | 'repository'>): string[] {
  return [ATTRIBUTION_START, attributionLine(settings), ATTRIBUTION_END];
}

/** Contenido de FOKER.md: plantilla del proyecto (si hay) o el texto oficial. */
export function fokerMarkdown(settings: AttributionSettings, template?: string): string {
  const badge = settings.badge.enabled ? attributionLine(settings) : '';
  if (template !== undefined)
    return template
      .replaceAll('{{label}}', settings.badge.label)
      .replaceAll('{{repository}}', settings.repository)
      .replaceAll('{{badge}}', badge);
  return [
    `# ${settings.badge.label}`,
    '',
    ...(badge ? [badge, ''] : []),
    `This project was developed using [${FOKER_IDENTITY.name}](${settings.repository}).`,
    '',
    'Foker is an AI-first development framework designed to orchestrate specialized agents, automate development workflows and build maintainable software.',
    '',
    `- Framework: ${FOKER_IDENTITY.framework}`,
    `- Repository: ${settings.repository}`,
    '',
  ].join('\n');
}

/** Valor de `foker` en package.json. */
export function nodeMetadata(settings: AttributionSettings): Record<string, unknown> {
  return {
    framework: true,
    name: FOKER_IDENTITY.framework,
    repository: settings.repository,
    attribution: settings.badge.label,
  };
}

/** Referencia a Foker fuera de la sección administrada (otro badge, enlace o mención). */
export function hasUnmanagedReference(text: string): boolean {
  return /github\.com\/Luis000923\/Foker\b|\b(?:Built with|Powered by) Foker\b/i.test(text) || hasFokerBadgeUrl(text);
}

const BADGE_PREFIX = 'img.shields.io/badge/';

/** Linear scan for a shields.io badge URL whose path segment (up to `)` or whitespace) mentions Foker. */
function hasFokerBadgeUrl(text: string): boolean {
  const lower = text.toLowerCase();
  let at = lower.indexOf(BADGE_PREFIX);
  while (at !== -1) {
    const from = at + BADGE_PREFIX.length;
    let end = from;
    while (end < lower.length && lower[end] !== ')' && !/\s/.test(lower[end] as string)) end++;
    if (lower.slice(from, end).includes('foker')) return true;
    // A prefix nested inside this segment can only yield a sub-segment, so resume after it.
    at = lower.indexOf(BADGE_PREFIX, end);
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Texto línea a línea conservando BOM y el fin de línea de cada línea (los ajenos quedan byte a byte).

interface Lines {
  bom: string;
  eol: string;
  parts: string[];
}

function splitLines(text: string): Lines {
  const bom = text.startsWith('﻿') ? '﻿' : '';
  const body = text.slice(bom.length);
  const parts: string[] = [];
  let i = 0;
  while (i < body.length) {
    const j = body.indexOf('\n', i);
    if (j < 0) {
      parts.push(body.slice(i));
      break;
    }
    parts.push(body.slice(i, j + 1));
    i = j + 1;
  }
  return { bom, eol: body.includes('\r\n') ? '\r\n' : '\n', parts };
}

const lineOf = (part: string) => part.replace(/\r?\n$/, '');

/** Índices de línea fuera de bloques de código cercados (``` o ~~~). */
function outsideFences(parts: string[]): boolean[] {
  const result: boolean[] = [];
  let fence: { char: string; size: number } | undefined;
  for (const part of parts) {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(lineOf(part));
    if (fence) {
      result.push(false);
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lineOf(part));
      if (close?.[1] && close[1][0] === fence.char && close[1].length >= fence.size) fence = undefined;
    } else if (match?.[1]) {
      result.push(false);
      fence = { char: match[1][0] ?? '`', size: match[1].length };
    } else result.push(true);
  }
  return result;
}

export type SectionMatch = { kind: 'none' } | { kind: 'broken' } | { kind: 'found'; start: number; end: number };

/** Localiza la sección administrada: marcadores en su propia línea y fuera de bloques de código. */
export function findSection(text: string): SectionMatch {
  const { parts } = splitLines(text);
  const outside = outsideFences(parts);
  const starts: number[] = [];
  const ends: number[] = [];
  parts.forEach((part, i) => {
    if (!outside[i]) return;
    const line = lineOf(part).trim();
    if (line === ATTRIBUTION_START) starts.push(i);
    else if (line === ATTRIBUTION_END) ends.push(i);
  });
  if (!starts.length && !ends.length) return { kind: 'none' };
  const [start] = starts;
  const [end] = ends;
  if (starts.length !== 1 || ends.length !== 1 || start === undefined || end === undefined || end < start)
    return { kind: 'broken' };
  return { kind: 'found', start, end };
}

/** Texto actual de la sección (marcadores incluidos, sin fines de línea). */
export function sectionText(text: string, match: { start: number; end: number }): string {
  return splitLines(text)
    .parts.slice(match.start, match.end + 1)
    .map(lineOf)
    .join('\n');
}

/** Primera línea donde insertar: tras el bloque del título H1 (ATX, setext o `<h1>`), o al principio. */
function insertionIndex(parts: string[], position: 'after-title' | 'top' | 'bottom'): number {
  if (position === 'bottom') return parts.length;
  let begin = 0;
  // Front matter YAML: nunca se inserta dentro.
  if (lineOf(parts[0] ?? '') === '---') {
    const close = parts.findIndex((p, i) => i > 0 && ['---', '...'].includes(lineOf(p)));
    if (close > 0) begin = close + 1;
  }
  if (position === 'top') return begin;
  const outside = outsideFences(parts);
  for (let i = begin; i < Math.min(parts.length, begin + 40); i++) {
    if (!outside[i]) continue;
    const line = lineOf(parts[i] ?? '');
    if (/^ {0,3}#(?:[ \t]|$)/.test(line)) return i + 1;
    if (/^ {0,3}<h1[\s>]/i.test(line)) {
      // Un bloque HTML sigue hasta la primera línea en blanco: se inserta después de ella.
      const blank = parts.findIndex((p, j) => j > i && lineOf(p).trim() === '');
      return blank < 0 ? parts.length : blank + 1;
    }
    if (line.trim() && /^ {0,3}=+[ \t]*$/.test(lineOf(parts[i + 1] ?? '')) && outside[i + 1]) return i + 2;
  }
  return begin;
}

/**
 * Inserta la sección sin añadir líneas fuera de los marcadores, de modo que quitarla devuelve el
 * archivo byte a byte. Un comentario HTML puede interrumpir un párrafo (CommonMark), así que no hace
 * falta una línea en blanco alrededor.
 */
export function insertSection(text: string, section: string[], position: 'after-title' | 'top' | 'bottom'): string {
  const { bom, eol, parts } = splitLines(text);
  const at = insertionIndex(parts, position);
  const block = section.map((line) => line + eol);
  if (at === parts.length && parts.length) {
    const last = parts.length - 1;
    const lastPart = parts[last] ?? '';
    if (!lastPart.endsWith('\n')) {
      // El archivo no terminaba en salto de línea: el bloque hereda esa forma.
      parts[last] = lastPart + eol;
      block[block.length - 1] = section[section.length - 1] ?? '';
    }
  }
  parts.splice(at, 0, ...block);
  return bom + parts.join('');
}

/** Sustituye la sección existente conservando el fin de línea de cada línea de marcador. */
export function replaceSection(text: string, section: string[]): string {
  const match = findSection(text);
  if (match.kind !== 'found') throw new Error('sección de atribución no encontrada');
  const { bom, eol, parts } = splitLines(text);
  const endPart = parts[match.end] ?? '';
  const terminator = endPart.endsWith('\n') ? (endPart.endsWith('\r\n') ? '\r\n' : '\n') : '';
  const block = section.map((line, i) => line + (i === section.length - 1 ? terminator : eol));
  parts.splice(match.start, match.end - match.start + 1, ...block);
  return bom + parts.join('');
}

/** Quita la sección administrada (marcadores incluidos). Inversa exacta de {@link insertSection}. */
export function removeSection(text: string): string {
  const match = findSection(text);
  if (match.kind !== 'found') return text;
  const { bom, parts } = splitLines(text);
  const endedWithoutNewline = !(parts[match.end] ?? '').endsWith('\n');
  parts.splice(match.start, match.end - match.start + 1);
  if (endedWithoutNewline && match.start === parts.length && parts.length) {
    const last = parts.length - 1;
    parts[last] = lineOf(parts[last] ?? '');
  }
  return bom + parts.join('');
}

// ---------------------------------------------------------------------------------------------
// package.json: edición textual de un miembro de primer nivel. El resto del archivo queda intacto.

interface JsonMember {
  key: string;
  start: number;
  valueStart: number;
  end: number;
}

/** Miembros de primer nivel de un objeto JSON ya validado con JSON.parse. */
function topLevelMembers(text: string): { open: number; close: number; members: JsonMember[] } | undefined {
  let i = 0;
  const ws = () => {
    while (i < text.length && ' \t\r\n﻿'.includes(text[i] ?? '')) i++;
  };
  const str = () => {
    const s = i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    return text.slice(s, i);
  };
  const value = () => {
    const c = text[i];
    if (c === '"') return void str();
    if (c === '{' || c === '[') {
      let depth = 0;
      while (i < text.length) {
        const ch = text[i];
        if (ch === '"') {
          str();
          continue;
        }
        if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') {
          depth--;
          if (depth === 0) {
            i++;
            return;
          }
        }
        i++;
      }
      return;
    }
    while (i < text.length && !',}] \t\r\n'.includes(text[i] ?? '')) i++;
  };
  ws();
  if (text[i] !== '{') return undefined;
  const open = i++;
  const members: JsonMember[] = [];
  ws();
  if (text[i] === '}') return { open, close: i, members };
  while (i < text.length) {
    ws();
    if (text[i] !== '"') return undefined;
    const start = i;
    const key = JSON.parse(str()) as string;
    ws();
    if (text[i++] !== ':') return undefined;
    ws();
    const valueStart = i;
    value();
    members.push({ key, start, valueStart, end: i });
    ws();
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === '}') return { open, close: i, members };
    return undefined;
  }
  return undefined;
}

export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const value: unknown = JSON.parse(text.replace(/^﻿/, ''));
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function layout(text: string, scan: NonNullable<ReturnType<typeof topLevelMembers>>) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const first = scan.members[0];
  if (!first) return { eol, indent: '  ', compact: false };
  const lineStart = text.lastIndexOf('\n', first.start);
  const indent = text.slice(lineStart + 1, first.start);
  if (lineStart < scan.open || !/^[ \t]*$/.test(indent)) return { eol, indent: '', compact: true };
  return { eol, indent, compact: false };
}

function renderValue(value: unknown, indent: string, eol: string, compact: boolean): string {
  if (compact) return JSON.stringify(value);
  return JSON.stringify(value, null, indent)
    .split('\n')
    .join(eol + indent);
}

function checked(result: string, expected: Record<string, unknown>): string {
  // Red de seguridad: el resultado debe ser exactamente el objeto esperado (mismas claves y orden).
  if (JSON.stringify(parseJsonObject(result)) !== JSON.stringify(expected))
    throw new Error('la edición de JSON no produjo el resultado esperado');
  return result;
}

/** Añade o sustituye un miembro de primer nivel respetando sangría, fin de línea y el resto del texto. */
export function setJsonMember(text: string, key: string, value: unknown): string {
  const original = parseJsonObject(text);
  const scan = topLevelMembers(text);
  if (!original || !scan) throw new Error('el JSON no es un objeto');
  const { eol, indent, compact } = layout(text, scan);
  const existing = scan.members.find((m) => m.key === key);
  const expected = { ...original, [key]: value };
  if (existing)
    return checked(
      text.slice(0, existing.valueStart) + renderValue(value, indent, eol, compact) + text.slice(existing.end),
      expected,
    );
  const last = scan.members.at(-1);
  if (!last)
    return checked(
      `${text.slice(0, scan.open)}{${eol}${indent}${JSON.stringify(key)}: ${renderValue(value, indent, eol, false)}${eol}}${text.slice(scan.close + 1)}`,
      expected,
    );
  const member = compact
    ? `, ${JSON.stringify(key)}: ${renderValue(value, '', eol, true)}`
    : `,${eol}${indent}${JSON.stringify(key)}: ${renderValue(value, indent, eol, false)}`;
  return checked(text.slice(0, last.end) + member + text.slice(last.end), expected);
}

/** Quita un miembro de primer nivel. Inversa exacta de {@link setJsonMember} cuando lo añadió al final. */
export function removeJsonMember(text: string, key: string): string {
  const original = parseJsonObject(text);
  const scan = topLevelMembers(text);
  if (!original || !scan) throw new Error('el JSON no es un objeto');
  const index = scan.members.findIndex((m) => m.key === key);
  if (index < 0) return text;
  const { [key]: _removed, ...expected } = original;
  const member = scan.members[index] as JsonMember;
  const previous = scan.members[index - 1];
  const next = scan.members[index + 1];
  if (!previous && !next) return checked(`${text.slice(0, scan.open + 1)}${text.slice(scan.close)}`, expected);
  if (!next && previous) return checked(text.slice(0, previous.end) + text.slice(member.end), expected);
  return checked(text.slice(0, member.start) + text.slice((next as JsonMember).start), expected);
}
