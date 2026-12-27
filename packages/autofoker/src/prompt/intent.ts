import { looksLikeInstruction } from '@foker/engine';
import { analyzeTaskText } from '../tasks.js';
import { destruction, inVerbPlace } from './destructive.js';
import { isComplaint } from './facets.js';
import { fold, wordSet, words } from './text.js';

export type PromptAction = 'create' | 'change' | 'fix' | 'remove' | 'refactor' | 'test' | 'docs' | 'design' | 'review';

/** Accent-free verb forms (imperative and infinitive) of each action, es and en. */
const ACTIONS: Record<PromptAction, ReadonlySet<string>> = {
  create: wordSet(
    'charge charging cobrar cobra save guardar notify notifica manda mandar explain explica explicar translate traduce traducir track book add create build implement make write generate support enable integrate connect import export send store set show display anade anadir agrega agregar crea crear construye construir implementa implementar haz hacer genera generar integra integrar conecta conectar importa importar envia enviar guarda guardar muestra mostrar pon poner escribe escribir quiero necesito sube subir',
  ),
  change: wordSet(
    'update change modify improve optimize optimise upgrade configure move migrate secure speed clean deploy actualiza actualizar cambia cambiar modifica modificar mejora mejorar optimiza optimizar configura configurar mueve mover migra migrar despliega desplegar',
  ),
  fix: wordSet('fix repair solve arregla arreglar corrige corregir repara reparar soluciona solucionar'),
  remove: wordSet(
    'delete remove clear drop erase wipe reset purge truncate empty destroy nuke overwrite purga purgar depura depurar borra borrar elimina eliminar quita quitar vacia vaciar destruye destruir sobrescribe sobrescribir',
  ),
  refactor: wordSet(
    'refactor rename split extract separate refactoriza refactorizar renombra renombrar separa separar divide dividir extrae extraer',
  ),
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

/** Verbs of wishing: they ask for something without saying what to do. */
const WISH = wordSet('want need quiero necesito queremos necesitamos quisiera queria');

/** "let people delete …" describes a feature, not a deletion. */
const FEATURE =
  /\b(let|allow\w*|enable\w*|permit\w*|deja\w*|para que|so that)\b.{0,40}\b(delet\w+|remov\w+|borr\w+|elimin\w+)|\b(delete|remove) (button|link|option)\b|\b(button|option|boton|opcion) (to|para|de) (delete|remove|borrar|eliminar)\b/;
/** Stack traces and error dumps: context, never a task. A plain `Error: …` is how a person reports a failure. */
const TRACE =
  /^\s*(at\s+\S.*(:\d+|\))\s*$|Traceback \(|File ".*", line \d+|[\w.]+(Error|Exception):|Caused by:|\^+\s*$)/;
const ABBREVIATION =
  /(?:\b(?:e\.g|i\.e|p\.\s?ej|vs|approx|aprox|sr|sra|dr|mr|mrs|etc|no|fig)\.|\b(?:\p{L}\.){2,}|\b\p{Lu}\.)$/iu;

/** The lines of a request that can ask for something: code blocks, indented code and traces are left out. */
function orders(text: string): string[] {
  const out: string[] = [];
  let fence = '';
  let plain = false;
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence)) fence = '';
      continue;
    }
    if (mark) {
      fence = mark;
      continue;
    }
    const indented = /^(?: {4}|\t)/.test(line) && !/^\s*(?:[-*•]|\d+[.)])\s/.test(line);
    if ((indented && plain) || TRACE.test(line)) continue;
    plain ||= !indented && line.trim() !== '';
    out.push(line);
  }
  // A request that is only an error dump still reports a failure: its first line says which one.
  return plain
    ? out
    : text
        .split('\n')
        .filter((line) => TRACE.test(line))
        .slice(0, 1)
        .concat(out);
}

/** Sentences of a line. The dot of an abbreviation does not end one. */
function sentences(line: string): string[] {
  const out: string[] = [];
  for (const piece of line.split(/(?<=[.!?。！？])\s+/)) {
    const previous = out.at(-1);
    const joins =
      previous !== undefined && ABBREVIATION.test(previous) && !(/etc\.$/i.test(previous) && /^\p{Lu}/u.test(piece));
    if (joins) out[out.length - 1] = `${previous} ${piece}`;
    else out.push(piece);
  }
  return out;
}

const DETAIL = /(:|\b(with|that|including|showing|where|for|which|con|que|incluyendo|mostrando|donde|para)\b)/;
const SEQUENCE = /[,;]?\s+(?:and then|then|y luego|y despues|luego|despues)\s+/i;

export function actionOf(word: string): PromptAction | null {
  if (ENCLITIC.test(word)) return actionOf(word.replace(/(lo|la|los|las)$/, ''));
  for (const [action, forms] of Object.entries(ACTIONS)) if (forms.has(word)) return action as PromptAction;
  return null;
}

const SPANISH = wordSet(
  'el la los las un una unos unas de del al que para con por y en es son mi mis su sus se lo le no hay como cuando donde quiero necesito necesitamos queremos hazme haz pero muy mas sin esta este estos estas cada nueva nuevo si porque tiene mal',
);
const ENGLISH = wordSet(
  'the a an of for with and to is are it my our your i we you on in at from when does not do dont can cannot need want build make add create fix this that these those there their be has have so but too all some new please',
);

export function detectLanguage(text: string): 'es' | 'en' | null {
  let es = /[ñ¿¡áéíóú]/i.test(text) ? 2 : 0;
  let en = 0;
  for (const word of words(text)) {
    if (SPANISH.has(word)) es++;
    else if (ENGLISH.has(word)) en++;
    else {
      // Verbs decide short orders: "arreglalo", "rename".
      const verb = actionOf(word);
      if (verb && /(a|e|ar|er|ir|lo)$/.test(word) && !/e$/.test(word)) es++;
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
  /** Destructive action on stored data, or on nothing named. */
  dataRemoval: boolean;
  /** Destructive action on something that may or may not be stored data. */
  maybeRemoval: boolean;
  /** Written after "then"/"luego": depends on the previous task. */
  sequential: boolean;
}

export interface Intent {
  segments: Segment[];
  /** Sentences that read like instructions to the assistant: reported, never turned into tasks. */
  flagged: string[];
}

export function objectWords(text: string): string[] {
  return words(text).filter((w) => !STOPWORDS.has(w) && !VAGUE.has(w) && !actionOf(w));
}

function describe(title: string, sequential: boolean): Segment {
  // Phrasal forms of "delete".
  const spoken = title.replace(/\b(get rid of|clear out|deshazte de)\b/gi, 'delete');
  const list = words(spoken);
  const found = list.map((w, i) => (inVerbPlace(list, i) ? actionOf(w) : null)).find((a) => a !== null) ?? null;
  // An order that mentions a failure ("add a page for when the upload fails") is not a report.
  const order = actionOf(list[0] ?? '');
  const bug = (order === null || order === 'fix') && isComplaint(title);
  // "the save button does not work" is a report, even though "save" is also a verb.
  let action: PromptAction = bug && found !== 'test' && found !== 'docs' ? 'fix' : (found ?? 'create');
  if (action === 'remove' && FEATURE.test(fold(spoken))) action = 'create';
  const destroys = ['fix', 'test', 'docs', 'design'].includes(action) ? null : destruction(title);
  const dataRemoval = destroys === 'data';
  const objects = objectWords(title);
  return {
    title,
    details: [],
    action,
    // A wish ("I want …") names no action either.
    assumedAction: !bug && list.every((w) => !actionOf(w) || WISH.has(w)),
    vague: action !== 'remove' && !dataRemoval && !bug && objects.length === 0,
    dataRemoval,
    maybeRemoval: destroys === 'unsure',
    sequential,
  };
}

const LEAD = /^(?:please|also|and|y|e|por favor|tambien|luego)\s+/i;

/** An order of its own: it starts with a verb and names something concrete. */
function isOrder(part: string): boolean {
  const text = part.replace(LEAD, '');
  return actionOf(words(text)[0] ?? '') !== null && objectWords(text).length > 0;
}

/** Splits "add X and write Y" and "fix X, add Y": only a following order starts another task. */
function splitOrders(sentence: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const match of sentence.matchAll(/(?:\s*[,;]\s*(?:(?:and|y|e)\s+)?|\s+(?:and|y|e)\s+)/g)) {
    const quoted = (sentence.slice(0, match.index).match(/["“”«»]/g)?.length ?? 0) % 2 === 1;
    const rest = sentence.slice(match.index + match[0].length).split(/[,;]|\s(?:and|y|e)\s/)[0] ?? '';
    if (quoted || !isOrder(rest)) continue;
    parts.push(sentence.slice(start, match.index));
    start = match.index + match[0].length;
  }
  parts.push(sentence.slice(start));
  return parts;
}

/** "auth, dashboard and tests": short noun phrases, with no explanation among them. */
function isList(part: string): boolean {
  if (isComplaint(part)) return false;
  const pieces = part.split(/[,;]|\s(?:and|y|e)\s/);
  return pieces.every((piece, i) => {
    const list = words(piece);
    if (/\b(it|its|them|porque|because|que|lo|se|hay)\b/.test(fold(piece))) return false;
    return i === 0 ? list.length <= 4 : list.length > 0 && list.length <= 3;
  });
}

const TEST_TAIL =
  /[,;]?\s+(?:and|with|plus|y|e|con|m[aá]s|including|incluyendo)\s+((?:(?:its|their|the|some|unit|automated|su|sus|las|unas)\s+){0,3}(?:tests?|pruebas?)(?:\s+(?:unitarias?|autom[aá]ticas?))?)$/i;
const TEST_WORD = wordSet(
  'test tests prueba pruebas unit integration e2e regression unitaria unitarias integracion regresion',
);

/** "a contact page with a form and tests" is a page plus its tests, not only tests. "Unit and integration tests" is one. */
function splitTests(part: string): string[] {
  const tail = TEST_TAIL.exec(part);
  if (!tail?.[1]) return [part];
  const head = part.slice(0, tail.index);
  const named = objectWords(head);
  const builds = ['create', 'change', 'fix'].includes(actionOf(words(head)[0] ?? '') ?? '');
  return builds && named.length > 0 && !words(head).some((w) => TEST_WORD.has(w)) ? [head, tail[1]] : [part];
}

/**
 * One sentence to task titles. A list is split by the task parser; an explanation, a cause or "and fix it"
 * stays with what it describes, and so does one thing with details ("a table with search and filters").
 */
function titles(sentence: string): string[] {
  const clean = sentence.replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/[.!?]+$/, '');
  return splitOrders(clean).flatMap((part) => {
    const firstBreak = part.search(/[,;]|\s(?:and|y|e)\s/);
    if (firstBreak < 0 || DETAIL.test(fold(part.slice(0, firstBreak))) || !isList(part)) return splitTests(part.trim());
    return analyzeTaskText(part).map((t) => t.title);
  });
}

export function analyzeIntent(text: string): Intent {
  const segments: Segment[] = [];
  const flagged: string[] = [];
  // The task parser enforces the input bound and rejects anything larger.
  analyzeTaskText(text);
  for (const line of orders(text)) {
    const content = line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
    if (!content) continue;
    let firstOfLine = true;
    for (const sentence of sentences(content)) {
      if (looksLikeInstruction(sentence)) {
        flagged.push(sentence);
        continue;
      }
      let sequential: boolean;
      // "Then add …", "Also add …": the connector is not part of the task.
      const opening =
        /^(then|after that|also|and|next|luego|despu[eé]s|tambi[eé]n|adem[aá]s|y)\b[,\s]+/i.exec(sentence)?.[0] ?? '';
      sequential = segments.length > 0 && /^(then|after|next|luego|despu[eé]s)/i.test(opening);
      for (const chunk of sentence.slice(opening.length).split(SEQUENCE)) {
        for (const title of titles(chunk)) {
          if (!words(title).length) continue;
          const segment = describe(title, sequential);
          const previous = segments.at(-1);
          const startsWithVerb = actionOf(words(title)[0] ?? '') !== null;
          // "The footer is broken too": one more thing, not a description of the previous one.
          const another =
            /\b(too|also|as well|tambien|ademas)\b/.test(fold(title)) &&
            !/^(it|this|that|they|these|those|esto|eso|debe|deberia)\b/.test(fold(title)) &&
            !segment.vague;
          // A later sentence that is no order of its own, or that only says "make it faster", describes the previous task.
          if (previous && !sequential && !another && (segment.vague || (!firstOfLine && !startsWithVerb)))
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
