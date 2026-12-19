/**
 * Git Commit Sanitizer (ADR-045): elimina menciones internas de agentes (`@claude`, `@codex`…) de un
 * mensaje de commit sin tocar el resto. Función pura: no lee ni escribe disco; los hooks y la CLI
 * deciden dónde aplicarla.
 *
 * Garantías:
 * - Solo se eliminan tokens `@nombre` de la lista configurada, con límites estrictos: no se tocan
 *   correos (`dev@claude.ai`), URLs, `<…>`, código entre comillas invertidas, paquetes con ámbito
 *   (`@foker/core`), dominios (`@codex.dev`) ni identificadores más largos (`@claude-code`).
 * - El prefijo Conventional Commits del título (`tipo(ámbito)!: `) nunca se modifica.
 * - Las líneas sin menciones no cambian (ni espacios ni líneas en blanco).
 * - Lo que hay debajo de la línea de tijeras de Git (`# --- >8 ---`, `git commit -v`) no se toca.
 * - Idempotente: aplicar la limpieza al resultado no produce cambios.
 */

/** Identidades internas por defecto. Se sustituyen con `commit_sanitizer.agents`. */
export const DEFAULT_SANITIZER_AGENTS: readonly string[] = [
  'claude',
  'codex',
  'devin',
  'opencode',
  'antigravity',
  'foker',
];

export interface SanitizerSettings {
  enabled: boolean;
  agents: string[];
  cleanup: {
    remove_agent_mentions: boolean;
    remove_empty_lines: boolean;
    normalize_whitespace: boolean;
    preserve_commit_body: true;
    preserve_conventional_commits: true;
  };
}

/** Configuración efectiva a partir de `commit_sanitizer` (todo opcional). */
export function resolveSanitizerSettings(
  config:
    | {
        enabled?: boolean;
        agents?: string[];
        cleanup?: { remove_agent_mentions?: boolean; remove_empty_lines?: boolean; normalize_whitespace?: boolean };
      }
    | undefined,
): SanitizerSettings {
  return {
    enabled: config?.enabled ?? true,
    agents: [...new Set((config?.agents ?? DEFAULT_SANITIZER_AGENTS).map((a) => a.toLowerCase()))],
    cleanup: {
      remove_agent_mentions: config?.cleanup?.remove_agent_mentions ?? true,
      remove_empty_lines: config?.cleanup?.remove_empty_lines ?? true,
      normalize_whitespace: config?.cleanup?.normalize_whitespace ?? true,
      preserve_commit_body: true,
      preserve_conventional_commits: true,
    },
  };
}

export interface AgentMention {
  /** Línea (1-based). */
  line: number;
  /** Columna (1-based). */
  column: number;
  text: string;
}
export interface SanitizeResult {
  message: string;
  changed: boolean;
  removed: AgentMention[];
}

const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const SCISSORS = /^\S ?-{3,} >8 -{3,}\s*$/;
const CONVENTIONAL = /^[A-Za-z]+(?:\([^)\n]*\))?!?: /;
/** Zonas que nunca se tocan: código, URLs, `<correo|url>` y `www.`. */
const PROTECTED = /`[^`\n]*`|\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>]*|<[^<>\s]+>|\bwww\.[^\s<>]+/g;
/** Separadores admitidos entre menciones consecutivas de un mismo grupo. */
const BETWEEN = /^(?:[\s,;&/+]|\b(?:and|y)\b)*$/i;
/** Restos que no aportan nada cuando una línea solo contenía menciones. */
const RESIDUE = /^[\s,;:&|/+*>•·\-–—()[\]]*(?:\/?cc\b[\s:,]*)?$/i;
const EMPTY_TRAILER = /^\s*[A-Za-z][\w-]*:\s*$/;

function mentionPattern(agents: readonly string[]): RegExp | null {
  const names = [...new Set(agents.map((a) => a.toLowerCase()))].filter((a) => AGENT_NAME.test(a));
  if (!names.length) return null;
  names.sort((a, b) => b.length - a.length);
  // Antes: nada que forme parte de una palabra, correo, ruta, URL o cita.
  // Después: fin de token; `.`/`:` solo si cierran la frase; nunca `/`, `-`, `@` ni `'x` (posesivo).
  return new RegExp(`(?<![\\w.%+\\-/\\\\:@=&?#~$'"])@(?:${names.join('|')})(?![\\w\\-@/])(?![.:'’]\\S)`, 'gi');
}

function protectedRanges(line: string, title: boolean): [number, number][] {
  const ranges: [number, number][] = [];
  if (title) {
    const prefix = CONVENTIONAL.exec(line);
    if (prefix) ranges.push([0, prefix[0].length]);
  }
  for (const m of line.matchAll(PROTECTED)) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

function lineMentions(line: string, title: boolean, pattern: RegExp): { start: number; end: number }[] {
  const ranges = protectedRanges(line, title);
  const out: { start: number; end: number }[] = [];
  for (const m of line.matchAll(pattern)) {
    const start = m.index;
    const end = start + m[0].length;
    if (!ranges.some(([a, b]) => start < b && end > a)) out.push({ start, end });
  }
  return out;
}

/** Divide el mensaje en líneas procesables y la cola intacta (tijeras de `git commit -v`). */
function split(message: string) {
  const eol = message.includes('\r\n') ? '\r\n' : '\n';
  const lines = message.split(/\r?\n/);
  const scissors = lines.findIndex((l) => SCISSORS.test(l));
  const head = scissors === -1 ? lines : lines.slice(0, scissors);
  const tail = scissors === -1 ? [] : lines.slice(scissors);
  return { eol, head, tail };
}

/** Menciones configuradas que contiene el mensaje (sin modificarlo). */
export function findAgentMentions(message: string, agents: readonly string[]): AgentMention[] {
  const pattern = mentionPattern(agents);
  if (!pattern) return [];
  const { head } = split(message);
  const out: AgentMention[] = [];
  head.forEach((line, i) => {
    for (const m of lineMentions(line, i === 0, pattern))
      out.push({ line: i + 1, column: m.start + 1, text: line.slice(m.start, m.end) });
  });
  return out;
}

/** Normaliza espacios fuera de los tramos de código de una línea modificada. */
function tidy(line: string): string {
  const indent = /^\s*/.exec(line)?.[0] ?? '';
  const body = line
    .slice(indent.length)
    .split(/(`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            // Runs collapse first, so the single-space patterns below are equivalent to ` +` without backtracking.
            .replace(/[ \t]{2,}/g, ' ')
            .replace(/ ([,.;:!?)\]])/g, '$1')
            .replace(/([([]) /g, '$1'),
    )
    .join('');
  return `${indent}${body}`.trimEnd();
}

/** Elimina un grupo de menciones (con envoltorio `( … )`/`[ … ]` y separadores) de una línea. */
function removeMentions(line: string, mentions: { start: number; end: number }[]): string {
  // Agrupa menciones consecutivas separadas solo por comas, `&`, `/`, `and`/`y` o espacios.
  const groups: { start: number; end: number }[] = [];
  for (const m of mentions) {
    const last = groups.at(-1);
    if (last && BETWEEN.test(line.slice(last.end, m.start))) last.end = m.end;
    else groups.push({ ...m });
  }
  let out = '';
  let cursor = 0;
  for (const g of groups) {
    let { start, end } = g;
    // Envoltorio completo: "(@claude)" o "[@claude, @codex]".
    const before = /[([]\s*$/.exec(line.slice(cursor, start));
    const after = /^\s*[)\]]/.exec(line.slice(end));
    if (before && after) {
      start -= before[0].length;
      end += after[0].length;
    } else if (/^\s*$/.test(line.slice(0, start))) {
      // Al principio de la línea: "@claude: revisa" o "@claude, @codex —" no deja puntuación huérfana.
      const lead = /^[:,]?(?:\s+|$)/.exec(line.slice(end));
      if (lead) end += lead[0].length;
    }
    out += line.slice(cursor, start);
    cursor = end;
  }
  return out + line.slice(cursor);
}

/**
 * Limpia un mensaje de commit. `agents` sustituye a la lista por defecto; `cleanup` sigue el esquema
 * `commit_sanitizer.cleanup` de `foker.config.yaml`.
 */
export function sanitizeCommitMessage(
  message: string,
  settings: Pick<SanitizerSettings, 'agents' | 'cleanup'> = resolveSanitizerSettings(undefined),
): SanitizeResult {
  const pattern = settings.cleanup.remove_agent_mentions ? mentionPattern(settings.agents) : null;
  if (!pattern) return { message, changed: false, removed: [] };
  const { eol, head, tail } = split(message);
  const removed: AgentMention[] = [];
  // null = línea eliminada por la limpieza.
  const result: (string | null)[] = head.map((line, i) => {
    const mentions = lineMentions(line, i === 0, pattern);
    if (!mentions.length) return line;
    for (const m of mentions) removed.push({ line: i + 1, column: m.start + 1, text: line.slice(m.start, m.end) });
    let next = removeMentions(line, mentions);
    if (settings.cleanup.normalize_whitespace) next = tidy(next);
    if (RESIDUE.test(next) || EMPTY_TRAILER.test(next)) return settings.cleanup.remove_empty_lines ? null : '';
    return next;
  });
  if (!removed.length) return { message, changed: false, removed };

  // El último elemento vacío es el salto de línea final, no una línea en blanco.
  const terminator = tail.length === 0 && result.length > 1 && result.at(-1) === '';
  const body = terminator ? result.slice(0, -1) : result;
  const lines: string[] = [];
  if (settings.cleanup.remove_empty_lines) {
    // Un hueco creado por la limpieza no deja dos líneas en blanco seguidas ni en blanco en los bordes.
    let gap = false;
    for (const line of body) {
      if (line === null) {
        gap = true;
        continue;
      }
      const previous = lines.at(-1);
      if (gap && line.trim() === '' && (previous === undefined || previous.trim() === '')) {
        gap = false;
        continue;
      }
      gap = false;
      lines.push(line);
    }
    if (gap && lines.length && lines.at(-1)?.trim() === '') lines.pop();
  } else {
    for (const line of body) lines.push(line ?? '');
  }
  if (terminator) lines.push('');
  const cleaned = [...lines, ...tail].join(eol);
  return { message: cleaned, changed: cleaned !== message, removed };
}
