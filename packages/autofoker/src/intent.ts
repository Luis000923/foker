import { type Layer, parseMigrationText } from './migration/request.js';

/**
 * What a person who does not know Foker asks for, in their own words. Only the kind of work is decided here, with
 * rules that can be read and tested; the words themselves travel unchanged to whoever does the work.
 */

export type Intent =
  /** Another technology, named by the person. */
  | { kind: 'migrate' }
  /** Wants to change technology and does not say to which one: only the person can choose it. */
  | { kind: 'migrate_unnamed' }
  | { kind: 'continue' }
  | { kind: 'verify' }
  /** The same technology: improve, correct or update it, all of it or one layer. */
  | { kind: 'maintain'; layer: Extract<Layer, 'frontend' | 'backend' | 'database'> | null }
  | { kind: 'other' };

const w = (words: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, 'iu');
const MIGRATION = w(
  'migra\\p{L}*|migrat\\p{L}*|port(?:ar|ing)?|reescrib\\p{L}*|rewrit\\p{L}*|convert\\p{L}*|convier\\p{L}*|pasar|pasa|cambiar de (?:tecnolog[ií]a|lenguaje|framework)|move to|switch to',
);
const CONTINUE = w('contin[uú]\\p{L}*|reanud\\p{L}*|retom\\p{L}*|seguir|sigue|resume|pick up|terminar|termina|finish');
const STOPPED = w(
  'interrump\\p{L}*|interrupted|a medias|pendiente|pending|dej[eé]|parad\\p{L}*|cort\\p{L}*|half[- ]done|unfinished|sin terminar|donde (?:lo|la) dej\\p{L}*',
);
const VERIFY = w(
  'comprob\\p{L}*|comprueb\\p{L}*|verific\\p{L}*|verif(?:y|ies)|revis\\p{L}*|check|asegur\\p{L}*|confirm\\p{L}*|make sure|validar|valida',
);
const LOST = w(
  'perdi\\p{L}*|pierd\\p{L}*|perder|perdid\\p{L}*|lost|missing|falta\\p{L}*|igual|same|equivalen\\p{L}*|funcionalidad(?:es)?|features?|nothing (?:is|was) lost|broken|roto|rot[oa]s?',
);
const SAME = w(
  'sin (?:cambiar|migrar)(?: de| la| el)? ?(?:tecnolog[ií]a|lenguaje|framework)?|misma tecnolog[ií]a|same technology|without (?:changing|migrating)|mantener la tecnolog[ií]a|keep(?:ing)? the (?:technology|stack)',
);
const IMPROVE = w(
  'mejor\\p{L}*|improv\\p{L}*|actualiz\\p{L}*|updat\\p{L}*|upgrad\\p{L}*|moderniz\\p{L}*|modernis\\p{L}*|arregl\\p{L}*|corrig\\p{L}*|corregir|fix\\p{L}*|limpi\\p{L}*|clean\\p{L}*|optimi\\p{L}*|renov\\p{L}*|refresh',
);
const LAYERS = [
  ['frontend', w('front(?:-| )?end|interfaz|interface|ui|dise[ñn]o|pantallas?|estilos?|la parte visual')],
  ['backend', w('back(?:-| )?end|servidor|server|api')],
  ['database', w('base de datos|bases de datos|database|bd|db')],
] as const;
const ONLY = w('solo|sólo|solamente|[uú]nicamente|nada m[aá]s que|only|just');

/** True when the text names a technology of Foker as the destination. */
function hasDestination(text: string): boolean {
  try {
    return Object.keys(parseMigrationText(text).to).length > 0;
  } catch {
    // Two destinations, or one that Foker does not know: it is a migration, and its own error says what is wrong.
    return true;
  }
}

export function readIntent(text: string): Intent {
  const migration = MIGRATION.test(text);
  if (CONTINUE.test(text) && (STOPPED.test(text) || migration)) return { kind: 'continue' };
  // A question about what was done, not an order to do it: "migra a Laravel y comprueba que nada se pierde" migrates.
  if (VERIFY.test(text) && LOST.test(text) && !(migration && hasDestination(text))) return { kind: 'verify' };
  const same = SAME.test(text);
  if (migration && !same) return { kind: hasDestination(text) ? 'migrate' : 'migrate_unnamed' };
  const named = LAYERS.filter(([, words]) => words.test(text)).map(([layer]) => layer);
  const layer = named.length === 1 && (ONLY.test(text) || !same) ? (named[0] ?? null) : null;
  if (IMPROVE.test(text) || same) return { kind: 'maintain', layer };
  return { kind: 'other' };
}

/** A sentence, and not a mistyped action or a stray argument. */
export const isSentence = (words: string): boolean => words.trim().split(/\s+/).length >= 3;
