/**
 * `--compact`: what an agent needs to decide its next step, in one line of JSON (ADR-073). It drops what is empty and
 * shortens what is long, never an error, a warning, a block or the reason of one. When something was left out, the whole
 * answer is in the file that `ref` names, so it can be read in parts instead of being printed again.
 */

/** Keys whose content is never shortened: without them a decision could be wrong or unsafe. */
const WHOLE =
  /error|warning|problem|finding|block|reason|notice|issue|refus|denied|needs|decision|approv|conflict|secret|missing|hint|next|command|summary|text|message|group|fail|violation|differ|stdout|stderr|output|scope|accept|step|not_|^(how|documents|read|checks|delivery|completion)$/i;
const LIST = 12;
const TEXT = 240;
const DEPTH = 5;

export interface Compacted {
  data: unknown;
  /** Something with content was shortened. */
  lossy: boolean;
}

export function compact(value: unknown): Compacted {
  let lossy = false;
  const walk = (v: unknown, whole: boolean, depth: number): unknown => {
    if (v === null || v === undefined || v === '') return undefined;
    if (typeof v === 'string') {
      // Output of a program is data between two marks: without the last one it could pass for an instruction.
      if (whole || v.length <= TEXT || v.includes('<foker:')) return v;
      lossy = true;
      return `${v.slice(0, TEXT)}…`;
    }
    if (typeof v !== 'object') return v;
    if (depth > DEPTH && !whole) {
      lossy = true;
      return Array.isArray(v) ? `[${v.length}]` : '{…}';
    }
    if (Array.isArray(v)) {
      const all = v.map((x) => walk(x, whole, depth + 1)).filter((x) => x !== undefined);
      if (!all.length) return undefined;
      if (whole || all.length <= LIST) return all;
      lossy = true;
      return [...all.slice(0, LIST), `+${all.length - LIST}`];
    }
    const out = Object.entries(v).flatMap(([key, x]) => {
      const kept = walk(x, whole || WHOLE.test(key), depth + 1);
      return kept === undefined ? [] : [[key, kept] as const];
    });
    return out.length ? Object.fromEntries(out) : undefined;
  };
  return { data: walk(value, false, 0), lossy };
}
