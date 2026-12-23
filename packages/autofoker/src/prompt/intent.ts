import { looksLikeInstruction } from '@foker/engine';
import { analyzeTaskText } from '../tasks.js';
import { fold, wordSet, words } from './text.js';

export type PromptAction = 'create' | 'change' | 'fix' | 'remove' | 'refactor' | 'test' | 'docs' | 'design' | 'review';

/** Accent-free verb forms (imperative and infinitive) of each action, es and en. */
const ACTIONS: Record<PromptAction, ReadonlySet<string>> = {
  create: wordSet(
    'add create build implement make write generate support enable integrate connect import export send store set show display anade anadir agrega agregar crea crear construye construir implementa implementar haz hacer genera generar integra integrar conecta conectar importa importar envia enviar guarda guardar muestra mostrar pon poner escribe escribir quiero necesito sube subir',
  ),
  change: wordSet(
    'update change modify improve optimize optimise upgrade configure move migrate secure speed clean deploy actualiza actualizar cambia cambiar modifica modificar mejora mejorar optimiza optimizar configura configurar mueve mover migra migrar despliega desplegar',
  ),
  fix: wordSet('fix repair solve arregla arreglar corrige corregir repara reparar soluciona solucionar'),
  remove: wordSet(
    'delete remove drop erase wipe reset purge truncate borra borrar elimina eliminar quita quitar vacia vaciar',
  ),
  refactor: wordSet('refactor rename refactoriza refactorizar renombra renombrar'),
  test: wordSet('test prueba probar'),
  docs: wordSet('document documenta documentar'),
  design: wordSet('design redesign disena disenar redisena'),
  review: wordSet('review audit revisa revisar audita auditar'),
};

const ENCLITIC = /^(arregla|corrige|mejora|cambia|borra|elimina|haz|quita|actualiza|optimiza)(lo|la|los|las)$/;

const STOPWORDS = wordSet(
  'a an the of for and or to in on with from by at as is are be it its my our your i we you me us please can could should would must so that this these those them then also just el la los las un una unos unas de del al en con por para y e o u que se su sus mi mis tu lo le les por favor me nos es son este esta estos estas ese esa eso esto luego despues tambien solo',
);

/** Words that name nothing concrete: a request made only of them needs a question. */
const VAGUE = wordSet(
  'it this that them something everything anything all stuff thing things app application project code better good nice great more faster slower quickly now again todo toda todos todas algo cosa cosas aplicacion proyecto codigo mejor bien bonito bonita mas rapido rapida ahora otra vez eso esto lo',
);

/** Targets too broad to delete without asking which ones. */
const BROAD_TARGET = wordSet(
  'data database databases db base datos files archivos records registros users usuarios table tables tabla tablas entries history historial content contenido information informacion folder carpeta',
);

const BUG =
  /\b(does ?n[o']?t work|do not work|not working|broken|fails?|failing|crash\w*|no funciona\w*|falla\w*|rot[oa])\b/;
const DETAIL = /(:|\b(with|that|including|showing|where|for|which|con|que|incluyendo|mostrando|donde|para)\b)/;
const SEQUENCE = /[,;]?\s+(?:and then|then|y luego|y despues|luego|despues)\s+/i;

export function actionOf(word: string): PromptAction | null {
  if (ENCLITIC.test(word)) return actionOf(word.replace(/(lo|la|los|las)$/, ''));
  for (const [action, forms] of Object.entries(ACTIONS)) if (forms.has(word)) return action as PromptAction;
  return null;
}

export function detectLanguage(text: string): 'es' | 'en' | null {
  let es = /[ñ¿¡áéíóú]/i.test(text) ? 2 : 0;
  let en = 0;
  for (const word of words(text)) {
    if (/^(el|la|los|las|un|una|de|del|que|para|con|por|y|no|quiero|necesito|pagina)$/.test(word)) es++;
    else if (/^(the|an|of|for|with|and|to|is|add|create|fix|my|it)$/.test(word)) en++;
    else {
      const verb = actionOf(word);
      if (verb && /(a|e|ar|er|ir|lo)$/.test(word) && !/^(create|update|delete|remove|make|write|store)$/.test(word))
        es++;
    }
  }
  return es === en ? null : es > en ? 'es' : 'en';
}

export interface Segment {
  /** Words of the request for one task, as written. */
  title: string;
  /** Later sentences that describe the same task, as written. */
  details: string[];
  action: PromptAction;
  /** No verb was written: the action is a default. */
  assumedAction: boolean;
  /** No verb and no concrete object, or a verb without a concrete object. */
  vague: boolean;
  /** Destructive action whose target is missing or too broad. */
  broadRemoval: boolean;
  /** Written after "then"/"luego": depends on the previous task. */
  sequential: boolean;
}

export interface Intent {
  segments: Segment[];
  /** Sentences that read like instructions to the assistant: reported, never turned into tasks. */
  flagged: string[];
}

function objectWords(text: string): string[] {
  return words(text).filter((w) => !STOPWORDS.has(w) && !VAGUE.has(w) && !actionOf(w));
}

function describe(title: string, sequential: boolean): Segment {
  const list = words(title);
  const found = list.map(actionOf).find((a) => a !== null) ?? null;
  const bug = BUG.test(fold(title));
  // "the save button does not work" is a report, even though "save" is also a verb.
  const action: PromptAction = bug && found !== 'test' && found !== 'docs' ? 'fix' : (found ?? 'create');
  const objects = objectWords(title);
  const removal = action === 'remove';
  return {
    title,
    details: [],
    action,
    assumedAction: !found && !bug,
    vague: !removal && objects.length === 0,
    broadRemoval: removal && objects.every((w) => BROAD_TARGET.has(w)),
    sequential,
  };
}

/** Splits "add X and write Y": a conjunction followed by a verb starts another action. */
function splitActions(sentence: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const match of sentence.matchAll(/\s+(?:and|y|e)\s+(\S+)/g)) {
    const next = words(match[1] ?? '')[0] ?? '';
    const quoted = (sentence.slice(0, match.index).match(/["“”«»]/g)?.length ?? 0) % 2 === 1;
    if (quoted || !actionOf(next)) continue;
    parts.push(sentence.slice(start, match.index));
    start = match.index + match[0].length - (match[1] ?? '').length;
  }
  parts.push(sentence.slice(start));
  return parts;
}

/**
 * One sentence to task titles. A list ("auth, dashboard and tests") is split by the task parser; a sentence
 * that describes one thing ("a table with search and filters") stays whole.
 */
function titles(sentence: string): string[] {
  const clean = sentence.replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/[.!?]+$/, '');
  return splitActions(clean).flatMap((part) => {
    const firstBreak = part.search(/[,;]|\s(?:and|y|e)\s/);
    if (firstBreak < 0 || DETAIL.test(fold(part.slice(0, firstBreak)))) return [part.trim()];
    return analyzeTaskText(part).map((t) => t.title);
  });
}

export function analyzeIntent(text: string): Intent {
  const segments: Segment[] = [];
  const flagged: string[] = [];
  // The task parser enforces the input bound and rejects anything larger.
  analyzeTaskText(text);
  for (const line of text.split('\n')) {
    const content = line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
    if (!content) continue;
    let firstOfLine = true;
    for (const sentence of content.split(/(?<=[.!?])\s+/)) {
      if (looksLikeInstruction(sentence)) {
        flagged.push(sentence);
        continue;
      }
      let sequential = false;
      for (const chunk of sentence.split(SEQUENCE)) {
        for (const title of titles(chunk)) {
          if (!words(title).length) continue;
          const segment = describe(title, sequential);
          const previous = segments.at(-1);
          const startsWithVerb = actionOf(words(title)[0] ?? '') !== null;
          // A later sentence that is no order of its own, or that only says "make it faster", describes the previous task.
          if (previous && !sequential && (segment.vague || (!firstOfLine && !startsWithVerb)))
            previous.details.push(title);
          else segments.push(segment);
          sequential = false;
        }
        firstOfLine = false;
        sequential = segments.length > 0;
      }
    }
  }
  return { segments, flagged };
}
