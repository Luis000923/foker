import { type Facet, isOrder, reports } from './facets.js';
import { ACTIVITIES, CLASSES, type ClassName, COVERS, GOES_WITH, RULES, SPECIALISES } from './lexicon.js';
import type { TaskProfile } from './skills.js';
import { fold, wordSet, words } from './text.js';

/**
 * Skill selection by evidence. Every included skill gets points from the words of the request (LEXICON), from
 * the facets of the task and from its kind; the relations then remove what is redundant and add what goes
 * together. Each choice says which evidence it came from.
 */

/** The least a skill needs, and the points from which its own evidence is enough to decide. */
export const THRESHOLD = 3;
const SURE = 5;
/** Below this the choice rests on the shape of the request, not on its subject. */
const CONFIDENT = 4;
/** A skill with less than this share of the leader's points is noise. */
const SHARE = 0.35;

export interface Evidence {
  name: string;
  score: number;
  /** Most points given by one piece of evidence. */
  best: number;
  reason: string;
}

/** "upgrade .. (library|package)" is one term per alternative. */
function expand(term: string): string[] {
  const group = /\(([^()]*)\)/.exec(term);
  if (!group) return [term];
  return (group[1] ?? '')
    .split('|')
    .flatMap((choice) => expand(term.slice(0, group.index) + choice + term.slice(group.index + group[0].length)));
}

/** One term over the normalized request: `*` ends a stem, `#` is a number, `..` allows up to three words. */
function source(term: string): string {
  let out = '';
  for (const word of term.split(' ')) {
    if (word === '..') out += '(?:\\S+ ){0,3}?';
    else if (word === '#') out += '\\d+ ';
    else if (word.endsWith('*')) out += `${word.slice(0, -1).replace('+', '\\+')}\\S* `;
    else out += `${word.replace('+', '\\+')}(?:s|es)? `;
  }
  return `(?<= )${out}`;
}

/** Terms are separated by `|` outside parentheses. */
const split = (list: string) => list.split(/\|(?![^()]*\))/).filter(Boolean);

const COMPILED = (Object.entries(CLASSES) as [ClassName, string][]).map(([name, list]) => ({
  name,
  pattern: new RegExp(split(list).flatMap(expand).map(source).join('|')),
}));

/** The classes a normalized request names, each with the words that named it. */
export function classesOf(text: string): Map<ClassName, string> {
  const out = new Map<ClassName, string>();
  for (const { name, pattern } of COMPILED) {
    const match = pattern.exec(text);
    if (match) out.set(name, match[0].trim().split(' ').slice(0, 3).join(' '));
  }
  return out;
}

/** Long words of the vocabulary: a request word one typo away from one of them is read as that word. */
const VOCABULARY = new Set(
  Object.values(CLASSES)
    .flatMap((list) => list.split(/[\s|()]+/))
    .filter((w) => /^[a-z]{7,}$/.test(w)),
);
/** Ordinary words that sit one letter away from the vocabulary. */
const ORDINARY = wordSet('contact contacts content contents contrast contract complete compare require request');

const deletions = (word: string) => [...word].map((_, i) => word.slice(0, i) + word.slice(i + 1));

const NEAR = new Map<string, string>();
for (const word of VOCABULARY) for (const key of [word, ...deletions(word)]) NEAR.set(key, word);

/** One insertion, deletion, substitution or swap of neighbours. */
function oneTypo(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
  return (
    a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
  );
}

function repaired(word: string): string {
  if (word.length < 7 || word.length > 24 || ORDINARY.has(word) || VOCABULARY.has(word)) return word;
  if (VOCABULARY.has(word.replace(/e?s$/, ''))) return word;
  for (const key of [word, ...deletions(word)]) {
    const found = NEAR.get(key);
    // The first two letters are rarely the mistyped ones, and requiring them keeps other words apart.
    if (found && found.slice(0, 2) === word.slice(0, 2) && oneTypo(word, found)) return found;
  }
  return word;
}

/** The request as the lexicon reads it: folded, one space between words, typos of long words repaired. */
export function normalized(text: string): string {
  // "+", "/" and dots inside a word carry meaning ("n+1", "/foker"): kept as words of their own.
  const extra = fold(text).match(/(?<![\p{L}\p{N}])(n\+1|\/(?:auto)?foker)(?![\p{L}\p{N}])/gu) ?? [];
  return ` ${[...words(text).map(repaired), ...extra].join(' ')} `;
}

/** What kind of speech the request is. It decides which skills are possible at all. */
export type Act = 'courtesy' | 'question' | 'content' | 'symptom' | 'work';

const ASKING =
  /^ (what|how|why|which|where|who|is|are|does|do|did|has|have we|can|could|tell me|explain|show me|list|count|open|start|run|que|como|por que|cual|cuanto|cuanta|cuantos|cuantas|donde|quien|esto|se puede|en que|explica|dime|muestra|muestrame|abre|arranca|ejecuta|cuenta) /;
/** A question, or a request for work worded as one: "can you add …". */
const POLITE =
  /^ (can|could|would|puedes|podrias) (you )?(add|create|build|make|fix|write|implement|anadir|crear|hacer|arreglar) /;
/** A quoted replacement is new wording for something on screen. */
const RELABEL = /["«“'][^"»”'\n]{1,60}["»”'][^"«“]{0,30}["«“'][^"»”'\n]{1,60}["»”']/;
/** A description of what happens, with no order in it: it opens with its subject or says what does not happen. */
const STATEMENT =
  /(?:^ (?:the|my|our|some|people|users|customers|clients|everyone|nobody|when|if|sometimes|whenever|el|la|los|las|mi|mis|algunos|algunas|a veces|cuando|al|nadie|la gente) )|(?: (?:not|never|cant|cannot|doesnt|dont|wont|nunca|nothing|nada) )/;

/** Classes that show that something is asked to be done, beyond words. */
const METHOD: readonly ClassName[] = ['secret', 'attack', 'finding'];
/** Questions that are work: a decision, an analysis, who it is for, what comes first. */
const ADVICE: readonly ClassName[] = [
  'decide',
  'analyse',
  'audience',
  'define',
  'order',
  'threats',
  'secret',
  'audit',
  'backlog',
];

export function actOf(classes: ReadonlyMap<ClassName, string>, folded: string, raw: string, profile: TaskProfile): Act {
  const has = (name: ClassName) => classes.has(name);
  // In an order ("retry failed deliveries") the failure is the subject; in a description it is what happens.
  const told =
    (has('failure') || has('misbehaviour')) && (profile.statement || profile.action === 'fix') && !isOrder(folded);
  const asked = has('split') || has('document') || (has('review') && has('changeSet'));
  const symptom =
    !asked && !['docs', 'test'].includes(profile.kind) && (told || reports(raw) || profile.kind === 'fix');
  const short = folded.trim().split(' ').length <= 14;
  if (has('courtesy') && short && !symptom && !has('build') && !has('review') && !has('write')) return 'courtesy';
  const method = METHOD.some(has);
  if (!method && !has('access') && !has('slow')) {
    const edits = has('content') && (has('edit') || has('outdated'));
    const technical = (['storeEngine', 'form', 'library', 'types', 'tidy'] as const).some(has);
    if (RELABEL.test(raw) || (edits && !technical)) return 'content';
  }
  const asks = ASKING.test(folded) || /\?\s*$/.test(raw);
  if (asks && !symptom && !POLITE.test(folded) && !ADVICE.some(has) && !has('document')) return 'question';
  // An order about a failure ("add a test so it stays fixed") is work; a bare description of one is a symptom.
  if (symptom && !has('guard') && profile.action !== 'test' && profile.action !== 'docs') return 'symptom';
  return 'work';
}

/** Skills that describe what is wrong or how to check it; the rest build things, which a report does not ask. */
const REPAIRS = new Set([
  'performance-optimization',
  'accessibility',
  'responsive-design',
  'secrets-management',
  'secure-coding',
  'vulnerability-remediation',
  'dependency-audit',
  'ts-strict-change',
  'regression-testing',
  'write-tests',
  'ui-design',
]);
/** The general skill of an area, for a change whose object is recognised but whose method is not. */
const AREAS: readonly [ClassName, string][] = [
  ['form', 'secure-form'],
  ['consumer', 'api-design'],
  ['service', 'backend-development'],
  ['record', 'database-design'],
  ['screen', 'frontend-development'],
];
/** Signing in: the whole set when it is built, unless a security measure is what is asked. */
const SIGN_IN = ['secure-form', 'secure-coding', 'frontend-development', 'accessibility'];
const SECURITY_WORK = ['vulnerability-remediation', 'secrets-management', 'asvs-l2-review', 'threat-modeling'];

/** Facets the task parser already found: they count like the matching class. */
const FACET_SIGNALS: Partial<Record<Facet, [string, number]>> = {
  a11y: ['accessibility', 8],
  vulnerability: ['vulnerability-remediation', 8],
  slow: ['performance-optimization', 8],
  exposure: ['secure-coding', 8],
  restructure: ['code-refactoring', 8],
  upgrade: ['dependency-audit', 8],
};
const KIND_SIGNALS: Record<string, [string, number]> = {
  docs: ['technical-writing', 9],
  test: ['write-tests', 7],
  refactor: ['code-refactoring', 7],
};

/** Evidence for every included skill that has some, before the relations are applied. */
function collect(classes: ReadonlyMap<ClassName, string>, profile: TaskProfile, act: Act): Map<string, Evidence> {
  const out = new Map<string, Evidence>();
  // Several rules of one skill do not add up: the strongest one says why.
  const give = (name: string, points: number, reason: string) => {
    const found = out.get(name);
    if (!found) out.set(name, { name, score: points, best: points, reason });
    else if (points > found.best) Object.assign(found, { score: points, best: points, reason });
    else found.score = Math.max(found.score, found.best) + 1;
  };
  const has = (name: ClassName) => classes.has(name);
  const said = (names: readonly ClassName[]) =>
    names
      .flatMap((n) => classes.get(n) ?? [])
      .slice(0, 2)
      .join(' + ');
  for (const rule of RULES) {
    if (!rule.all.every(has) || rule.not?.some(has)) continue;
    const also = rule.any?.find(has);
    if (rule.any && !also) continue;
    give(rule.skill, rule.points, `"${said(also ? [...rule.all, also] : rule.all)}"`);
  }
  const { facets, kind, action } = profile;
  for (const [facet, signal] of Object.entries(FACET_SIGNALS))
    if (facets.has(facet as Facet) && signal) give(signal[0], signal[1], facet);
  const byKind = KIND_SIGNALS[kind];
  // "Split the feature into tasks" is planning work, not a restructuring of code.
  if (byKind && !(kind === 'refactor' && out.has('task-decomposition'))) give(byKind[0], byKind[1], `${kind} task`);
  if (kind === 'test' && facets.has('flow')) give('e2e-testing', 8, 'user flow');
  if (act === 'work' && (action === 'fix' || (action === 'review' && kind === 'fix')))
    give('debugging', 4, 'something fails');
  if (action === 'review' && !out.has('threat-modeling')) give('code-review', 6, 'review');
  // Shape only: what a screen usually needs. Dropped when the request names a subject of its own.
  if (
    act === 'work' &&
    facets.has('ui') &&
    !facets.has('visual') &&
    ['create', 'change'].includes(action) &&
    !has('storeEngine')
  )
    for (const name of ['frontend-development', 'accessibility']) give(name, 3, 'ui');
  if (act === 'work' && facets.has('dashboard') && action === 'create')
    for (const name of ['frontend-development', 'ui-design']) give(name, 3, 'dashboard');
  // Money is at stake whether it is moved or reported as moving wrongly.
  if (facets.has('payment') && (act === 'work' || act === 'symptom')) give('secure-coding', 5, 'payments');
  // A named provider means API keys to keep out of the code.
  if (facets.has('payment') && act === 'work')
    give(facets.has('provider') ? 'secrets-management' : 'backend-development', 4, 'payments');
  if (has('signin') || facets.has('auth')) {
    if (facets.has('external') && act === 'work') {
      give('secure-coding', 6, 'external sign-in');
      give('secrets-management', 5, 'external sign-in');
    } else if (
      act === 'work' &&
      !(['attack', 'access', 'smallScreen', 'browser'] as const).some(has) &&
      !SECURITY_WORK.some((name) => out.has(name))
    )
      for (const name of SIGN_IN) give(name, 5, 'sign-in');
  }
  return out;
}

/** Project skills are scored elsewhere; this returns the included skills of one task, best first. */
export function includedEvidence(text: string, profile: TaskProfile): (Evidence & { weak?: boolean })[] {
  const { kind, action, facets, trivial } = profile;
  const fixed = (names: string[], reason: string) => names.map((name) => ({ name, score: SURE, best: SURE, reason }));
  if (kind === 'product') return fixed(['requirements-analysis', 'project-planning', 'ux-research'], 'new product');
  if (facets.has('translation')) return [];
  const folded = normalized(text);
  const raw = fold(text);
  const classes = classesOf(folded);
  const act = actOf(classes, folded, raw, profile);
  if (act === 'courtesy' || act === 'question' || act === 'content') return [];
  if (trivial && kind !== 'refactor' && !facets.has('visual') && !classes.has('secret')) return [];
  const found = collect(classes, profile, act);
  // Removing something needs help only when what goes is stored data, code, types or a secret.
  if (action === 'remove' && kind !== 'refactor' && !facets.has('cleanup') && !facets.has('duplicate')) {
    const kept = ['code-refactoring', 'ts-strict-change', 'secrets-management'].flatMap((n) => found.get(n) ?? []);
    return facets.has('storage') || classes.has('storeEngine')
      ? [...fixed(['database-design'], 'stored data'), ...kept]
      : kept;
  }
  if (act === 'symptom') {
    for (const name of [...found.keys()]) if (!REPAIRS.has(name)) found.delete(name);
    // Something behaves wrongly: debugging, beside whatever quality describes it. A security weakness told
    // without a failure is not something to debug.
    const fails = classes.has('failure') || classes.has('misbehaviour');
    const security = found.get('secure-coding');
    if (!found.has('secrets-management') && (fails || !security || security.reason === 'payments'))
      found.set('debugging', { name: 'debugging', score: 4, best: SURE, reason: 'something fails' });
  }
  const enough = () => [...found.values()].filter((e) => e.score >= THRESHOLD);
  const top = Math.max(0, ...enough().map((e) => e.score));
  let chosen = enough().filter((e) => e.score >= top * SHARE);
  // A task that is about documenting, testing or restructuring stays one, however often it names its subject.
  const decided = ['docs', 'test', 'refactor'].includes(kind);
  const lead = chosen.filter((e) => ACTIVITIES.has(e.name) && (decided || e.score >= top - 1));
  if (lead.length && act === 'work') {
    const bar = lead[0]?.score ?? 0;
    chosen = chosen.filter((e) => ACTIVITIES.has(e.name) || (!decided && e.score > bar));
  }
  if (chosen.some((e) => e.best >= 7)) chosen = chosen.filter((e) => e.best >= CONFIDENT);
  chosen.sort((a, b) => b.score - a.score);
  const gone = new Set<string>();
  for (const winner of chosen) {
    // Only a winner that decided on its own removes others.
    if (gone.has(winner.name) || winner.best <= SURE) continue;
    for (const loser of COVERS[winner.name] ?? []) {
      const other = found.get(loser);
      if (other && other.score <= winner.score) gone.add(loser);
    }
  }
  for (const { name, best } of chosen) if (best >= 9) for (const general of SPECIALISES[name] ?? []) gone.add(general);
  chosen = chosen.filter((e) => !gone.has(e.name));
  if (act === 'work') {
    for (const winner of [...chosen]) {
      if (winner.best < SURE) continue;
      for (const name of GOES_WITH[winner.name] ?? []) {
        if (gone.has(name) || chosen.some((e) => e.name === name)) continue;
        chosen.push({ name, score: winner.score - 2, best: SURE, reason: `with ${winner.name}` });
      }
    }
  }
  if (!chosen.length) {
    const builds = act === 'work' && !profile.statement && ['create', 'change'].includes(action);
    const area = builds ? AREAS.find(([name]) => classes.has(name)) : undefined;
    if (area) return [{ name: area[1], score: THRESHOLD, best: THRESHOLD, reason: area[0], weak: true }];
    // Nothing recognised in a description: most likely something is failing. Marked weak for the host to check.
    if (
      profile.statement &&
      !isOrder(folded) &&
      !classes.has('guard') &&
      folded.split(' ').length > 6 &&
      STATEMENT.test(folded)
    )
      return [{ name: 'debugging', score: THRESHOLD, best: THRESHOLD, reason: 'described behaviour', weak: true }];
  }
  return chosen.sort((a, b) => b.score - a.score).map((e) => (e.best < CONFIDENT ? { ...e, weak: true } : e));
}
