import type { Facet } from './facets.js';
import { ACTIVITIES, COVERS, GOES_WITH, LEXICON, SPECIALISES } from './lexicon.js';
import type { TaskProfile } from './skills.js';
import { fold, wordSet, words } from './text.js';

/**
 * Skill selection by evidence. Every included skill gets points from the words of the request (LEXICON), from
 * the facets of the task and from its kind; the relations then remove what is redundant and add what goes
 * together. Each choice says which evidence it came from.
 */

/** Points of a `sure` term, a `some` term, and the least a skill needs. */
const SURE = 5;
const SOME = 2;
export const THRESHOLD = 3;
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

const COMPILED = Object.entries(LEXICON).map(([name, entry]) => ({
  name,
  terms: [
    ...split(entry.sure ?? '').map((term) => ({ term, points: SURE })),
    ...split(entry.some ?? '').map((term) => ({ term, points: SOME })),
  ].map(({ term, points }) => ({ points, pattern: new RegExp(expand(term).map(source).join('|')) })),
}));

/** Long words of the vocabulary: a request word one typo away from one of them is read as that word. */
const VOCABULARY = new Set(
  Object.values(LEXICON)
    .flatMap((e) => `${e.sure ?? ''} ${e.some ?? ''}`.split(/[\s|()]+/))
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

interface Signal {
  skill: string;
  points: number;
  /** Only when something is built or changed: a report about it gets the skill that repairs it. */
  building?: boolean;
}

const s = (skill: string, points: number, building = false): Signal => ({
  skill,
  points,
  ...(building ? { building } : {}),
});

/** Facets of the task as evidence. */
const FACET_SIGNALS: Partial<Record<Facet, readonly Signal[]>> = {
  slow: [s('performance-optimization', 8)],
  a11y: [s('accessibility', 8)],
  phone: [s('responsive-design', 8), s('frontend-development', 3, true)],
  exposure: [s('secure-coding', 8)],
  vulnerability: [s('vulnerability-remediation', 8)],
  secret: [s('secrets-management', 8)],
  upgrade: [s('dependency-audit', 8)],
  dependency: [s('dependency-audit', 7)],
  restructure: [s('code-refactoring', 8)],
  duplicate: [s('code-refactoring', 5)],
  cleanup: [s('code-refactoring', 6)],
  rename: [s('code-refactoring', 5)],
  visual: [s('ui-design', 5)],
  storage: [s('database-design', 6, true)],
  payment: [s('secure-coding', 6, true)],
  form: [s('secure-form', 5, true)],
  endpoint: [s('api-design', 6, true), s('backend-development', 4, true)],
  message: [s('backend-development', 3, true)],
  bulk: [s('backend-development', 3, true)],
  upload: [s('secure-coding', 3, true)],
  react: [s('react-component', 5, true)],
  dashboard: [s('frontend-development', 3, true), s('ui-design', 3, true)],
  ui: [s('frontend-development', 3, true), s('accessibility', 3, true)],
  docs: [s('technical-writing', 6)],
};

/** Signing in: the whole set when it is built, unless what is described is an attack on it. */
const SIGN_IN = ['secure-form', 'secure-coding', 'frontend-development', 'accessibility'];

const KIND_SIGNALS: Record<string, readonly Signal[]> = {
  docs: [s('technical-writing', 9)],
  test: [s('write-tests', 7)],
  refactor: [s('code-refactoring', 7)],
  security: [s('secure-coding', 3)],
  data: [s('database-design', 2)],
};

/** A change of words on screen: no skill pays for itself. */
const WORDING =
  /\b(change|update|replace|edit|fix|remove|delete|bump|cambia\w*|actualiza\w*|reemplaza\w*|edita\w*|corrige|quita\w*|pon)\b.{0,40}\b(word|words|text|wording|title|label|caption|phrase|sentence|slogan|palabra|texto|titulo|etiqueta|frase|eslogan|year|ano|phone number|numero de telefono)\b/;
/** A question about how things are, not a request to change them. */
const ASKING =
  /^(what|how|why|which|where|when|can you (explain|tell)|could you (explain|tell)|explain|tell me|que|como|por que|cual|donde|cuando|explica\w*|dime|para que)\b/;
const CHOOSING = /\b(should (we|i)|deberia\w*|conviene|recomienda\w*|recommend\w*)\b/;

/** A security measure, attack or review named by its own words: then signing in is context, not a screen to build. */
const SECURITY_WORK = ['secure-coding', 'vulnerability-remediation', 'secrets-management', 'asvs-l2-review'];
/** New wording for something on screen, quoted. */
const RELABEL = /\b(change|replace|rename|cambia\w*|reemplaza\w*)\b[^"«“]*["«“][^"»”]+["»”] (to|por|with|a)\b/;

/**
 * A description of what happens, with no order in it: it opens with its subject or says what does not work.
 * People who describe instead of asking are nearly always reporting a problem.
 */
const STATEMENT =
  /^ (the|my|our|some|people|users|customers|clients|everyone|nobody|when|if|sometimes|i click|el|la|los|las|mi|mis|algunos|algunas|a veces|cuando|al|nadie|la gente) | (not|never|cant|cannot|doesnt|dont|wont|nunca|nothing|nada) /;

/** Skills that answer a question: asking which database to use, or what could go wrong, is work. */
const ADVISES = ['architecture-design', 'threat-modeling'];
/** What can be removed with some skill's help. */
const REMOVAL = ['database-design', 'code-refactoring', 'ts-strict-change', 'secrets-management'];

/** A trivial or purely informative task: it gets no skill. */
function needsNone({ kind, facets, trivial }: TaskProfile, folded: string, raw: string, report: boolean): boolean {
  if (kind === 'product') return false;
  if (facets.has('translation')) return true;
  if (trivial && kind !== 'refactor' && !facets.has('visual')) return true;
  if (report) return false;
  if ((WORDING.test(folded) || RELABEL.test(raw)) && !facets.has('secret') && !facets.has('vulnerability')) return true;
  if (!ASKING.test(folded.trim()) || CHOOSING.test(folded) || facets.has('docs') || facets.has('slow')) return false;
  return !COMPILED.some(({ name, terms }) => ADVISES.includes(name) && terms.some((t) => t.pattern.test(folded)));
}

/** Evidence for every included skill that has some, before the relations are applied. */
function collect(text: string, profile: TaskProfile, report: boolean): Map<string, Evidence> {
  const out = new Map<string, Evidence>();
  const give = (name: string, points: number, reason: string) => {
    const found = out.get(name) ?? { name, score: 0, best: 0, reason };
    found.score += points;
    if (points > found.best) {
      found.best = points;
      found.reason = reason;
    }
    out.set(name, found);
  };
  const { kind, action, facets } = profile;
  for (const { name, terms } of COMPILED) {
    const hits: { points: number; word: string }[] = [];
    for (const { pattern, points } of terms) {
      const match = pattern.exec(text);
      if (match) hits.push({ points, word: match[0].trim() });
    }
    if (!hits.length) continue;
    hits.sort((a, b) => b.points - a.points);
    // Several terms add up, with a ceiling: a long request must not win by repetition.
    const total = Math.min(
      SURE + 3 * SOME,
      hits.reduce((sum, h) => sum + h.points, 0),
    );
    const [first] = hits;
    if (first) give(name, total, `"${first.word.split(' ').slice(0, 3).join(' ')}"`);
  }
  for (const [facet, signals] of Object.entries(FACET_SIGNALS)) {
    if (!facets.has(facet as Facet)) continue;
    // A "field" of stored data is not a form unless a form is named.
    if (facet === 'form' && facets.has('storage') && !/ (form|formulario)/.test(text)) continue;
    for (const signal of signals ?? []) if (!(signal.building && report)) give(signal.skill, signal.points, facet);
  }
  for (const signal of KIND_SIGNALS[kind] ?? []) give(signal.skill, signal.points, `${kind} task`);
  if (action === 'review') give('code-review', 7, 'review');
  // A recognised fix is always debugged, whatever else repairs it.
  if (kind === 'fix') give('debugging', 3, 'something fails');
  if (facets.has('payment') && !report) {
    // A named provider means API keys to keep out of the code.
    give(facets.has('provider') ? 'secrets-management' : 'backend-development', 4, 'payments');
  }
  if (facets.has('keep') && kind === 'data') give('database-design', 5, 'stored data');
  if (facets.has('flow') && (kind === 'test' || facets.has('testing'))) give('e2e-testing', 8, 'user flow');
  if (facets.has('auth')) {
    if (facets.has('external')) {
      give('secure-coding', 6, 'external sign-in');
      give('secrets-management', 5, 'external sign-in');
    } else if (SECURITY_WORK.some((name) => (out.get(name)?.best ?? 0) >= SURE)) give('secure-coding', 3, 'sign-in');
    else if (!report) for (const name of SIGN_IN) give(name, 5, 'sign-in');
  }
  return out;
}

/** Project skills are scored elsewhere; this returns the included skills of one task, best first. */
export function includedEvidence(text: string, profile: TaskProfile): (Evidence & { weak?: boolean })[] {
  const { kind, action, facets } = profile;
  if (kind === 'product')
    return ['requirements-analysis', 'project-planning', 'ux-research'].map((name) => ({
      name,
      score: SURE,
      best: SURE,
      reason: 'new product',
    }));
  const folded = normalized(text);
  const report = kind === 'fix' || action === 'fix' || facets.complaint;
  if (needsNone(profile, folded, fold(text), report)) return [];
  // Removing something needs help only when what goes is stored data, code, types or a secret.
  if (action === 'remove' && kind !== 'refactor' && !facets.has('cleanup') && !facets.has('duplicate')) {
    const evidence = collect(folded, profile, report);
    return REMOVAL.flatMap((name) => {
      const found = evidence.get(name);
      if (name === 'database-design' && facets.has('storage'))
        return [{ name, score: SURE, best: SURE, reason: 'stored data' }];
      return found && found.best >= SURE ? [found] : [];
    });
  }
  const found = collect(folded, profile, report);
  const enough = () => [...found.values()].filter((e) => e.score >= THRESHOLD);
  const top = Math.max(0, ...enough().map((e) => e.score));
  let chosen = enough().filter((e) => e.score >= top * SHARE || (e.name === 'debugging' && kind === 'fix'));
  // A subject named by its own words outweighs what only the shape of the request suggests.
  if (chosen.some((e) => e.best >= SURE))
    chosen = chosen.filter((e) => e.best >= CONFIDENT || (e.name === 'debugging' && kind === 'fix'));
  // What is done outweighs what it is done to.
  // A task that is about documenting, testing or restructuring stays one, however often it names its subject.
  const decided = ['docs', 'test', 'refactor'].includes(kind);
  const lead = chosen.filter((e) => ACTIVITIES.has(e.name) && (decided || e.score >= top - 1));
  if (lead.length)
    chosen = chosen.filter(
      (e) =>
        ACTIVITIES.has(e.name) ||
        (!decided && e.score > (lead[0]?.score ?? 0)) ||
        (e.name === 'debugging' && kind === 'fix'),
    );
  chosen.sort((a, b) => b.score - a.score);
  const gone = new Set<string>();
  for (const winner of chosen) {
    // Only a winner that decided on its own removes others.
    if (gone.has(winner.name) || winner.best < SURE) continue;
    for (const loser of COVERS[winner.name] ?? []) {
      const other = found.get(loser);
      // The repair of a recognised fix is never dropped.
      if (other && other.score <= winner.score && !(loser === 'debugging' && kind === 'fix')) gone.add(loser);
    }
  }
  for (const { name } of chosen) for (const general of SPECIALISES[name] ?? []) gone.add(general);
  chosen = chosen.filter((e) => !gone.has(e.name));
  if (!report) {
    for (const winner of [...chosen]) {
      if (winner.best < SURE) continue;
      for (const name of GOES_WITH[winner.name] ?? []) {
        if (gone.has(name) || chosen.some((e) => e.name === name)) continue;
        chosen.push({ name, score: winner.score - 2, best: SURE, reason: `with ${winner.name}` });
      }
    }
  }
  // Nothing recognised in a description: most likely something is failing. Marked weak for the host to check.
  if (!chosen.length && profile.statement && folded.split(' ').length > 6 && STATEMENT.test(folded))
    return [{ name: 'debugging', score: THRESHOLD, best: THRESHOLD, reason: 'described behaviour', weak: true }];
  return chosen.sort((a, b) => b.score - a.score).map((e) => (e.best < CONFIDENT ? { ...e, weak: true } : e));
}
