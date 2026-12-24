import { choose, type Prediction, predict, skillModel } from './classifier.js';
import { conceptsOf, conceptsOfWord } from './concepts.js';
import type { Facets } from './facets.js';
import type { PromptAction } from './intent.js';
import { fold, wordSet, words } from './text.js';

/** What the engine knows about a skill: taken from its SKILL.md frontmatter. */
export interface SkillInfo {
  name: string;
  description: string;
  category?: string;
  keywords?: string[];
  /** Included skills are chosen by the task profile; any other skill by its own words. */
  source?: 'included' | 'project';
}

export interface SkillChoice {
  name: string;
  reason: string;
  score: number;
  /** Weak evidence: the host model should check the choice. */
  weak?: boolean;
}

export const MAX_SKILLS_PER_TASK = 4;
export const SKILL_THRESHOLD = 3;

export interface TaskProfile {
  kind: string;
  action: PromptAction;
  facets: Facets;
  trivial: boolean;
  /** No action verb was written. */
  statement?: boolean;
}

/** Words of skill descriptions that carry no subject. */
const GENERIC = wordSet(
  'design designs use used when the and for from with that this into over change changes changing add adding new code work works user users app applications make makes before after not never only one each real several files file first more than does doing screens task tasks someone else wrote whether could them their its are is be by of to or in on a an',
);

/** Terms of a text: its concepts plus its remaining meaningful words, singular. */
function terms(text: string): string[] {
  const plain = words(text)
    .filter((w) => w.length > 3 && !GENERIC.has(w) && conceptsOfWord(w).length === 0)
    .map((w) => w.replace(/s$/, ''));
  return [...conceptsOf(text), ...plain.filter((w) => !GENERIC.has(w))];
}

export interface SkillIndex {
  included: ReadonlySet<string>;
  own: { name: string; strong: ReadonlySet<string>; weak: ReadonlySet<string> }[];
}

export function indexSkills(skills: readonly SkillInfo[]): SkillIndex {
  return {
    included: new Set(skills.filter((s) => s.source === 'included').map((s) => s.name)),
    own: skills
      .filter((s) => s.source !== 'included')
      .map((skill) => ({
        name: skill.name,
        strong: new Set(terms(`${skill.name.replaceAll('-', ' ')} ${(skill.keywords ?? []).join(' ')}`)),
        weak: new Set(terms(`${skill.description} ${skill.category ?? ''}`)),
      })),
  };
}

/**
 * A project skill is scored by its own words: 3 for a term in its name or keywords, 2 for a description term
 * that at most three skills share, 1 otherwise. Description words alone need one point more. Ties by name.
 */
function ownMatches(text: string, index: SkillIndex): SkillChoice[] {
  const wanted = terms(text);
  const spread = new Map(wanted.map((t) => [t, index.own.filter((s) => s.weak.has(t) || s.strong.has(t)).length]));
  return index.own
    .map(({ name, strong, weak }) => {
      let score = 0;
      let named = false;
      const matched: string[] = [];
      for (const term of new Set(wanted)) {
        const value = strong.has(term) ? 3 : weak.has(term) ? ((spread.get(term) ?? 0) <= 3 ? 2 : 1) : 0;
        if (!value) continue;
        score += value;
        named ||= strong.has(term);
        matched.push(term);
      }
      return { name, score, named, reason: matched.join(', ') };
    })
    .filter((c) => c.score >= (c.named ? SKILL_THRESHOLD : SKILL_THRESHOLD + 1))
    .sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : 1))
    .map(({ name, score, named, reason }) => ({ name, score, reason, ...(named ? {} : { weak: true }) }));
}

/** Skills of a request for a whole product: they decide what to build before anything is built. */
const PRODUCT_SKILLS = ['requirements-analysis', 'project-planning', 'ux-research'];

const SAFE = 'secure-coding';
/** Score of a choice that a rule makes. */
const SURE = 100;

/** Skills whose work leaves no code behind. */
const WITHOUT_CODE: ReadonlySet<string> = new Set([
  ...PRODUCT_SKILLS,
  'asvs-l2-review',
  'autofoker',
  'code-review',
  'dev-commands',
  'git-workflow',
  'release-management',
  'task-decomposition',
  'technical-writing',
  'threat-modeling',
  'ui-design',
]);

/** Share of the whole request in the probability of each of its tasks: a fragment alone says too little. */
const WHOLE = 0.6;
function blend(own: Prediction[], whole?: Prediction[]): Prediction[] {
  if (!whole) return own;
  const other = new Map(whole.map((p) => [p.name, p.probability]));
  return own
    .map((p) => ({ ...p, probability: p.probability * (1 - WHOLE) + (other.get(p.name) ?? 0) * WHOLE }))
    .sort((a, b) => b.probability - a.probability || (a.name < b.name ? -1 : 1));
}

/** The included skills of one task, likeliest first. */
function includedMatches(text: string, whole: string, profile: TaskProfile, index: SkillIndex): SkillChoice[] {
  if (profile.kind === 'product')
    return PRODUCT_SKILLS.filter((n) => index.included.has(n)).map((name) => ({
      name,
      reason: 'new product',
      score: SURE,
    }));
  const model = skillModel();
  const ranked = blend(predict(text, model), whole === text ? undefined : predict(whole, model)).filter((p) =>
    index.included.has(p.name),
  );
  const found: SkillChoice[] = choose(ranked, model, MAX_SKILLS_PER_TASK).map(({ name, probability, because }) => ({
    name,
    reason: because.map((w) => `"${w}"`).join(' + ') || profile.kind,
    score: Math.round(probability * 100),
    ...(probability < model.confident ? { weak: true } : {}),
  }));
  return found;
}

/** Money that is moved, charged or billed, in the words of any task. */
const MONEY =
  /\b(payments?|pay(ing|outs?)?|paid|checkouts?|deposits?|credits?|refund\w*|invoic\w*|bill(s|ed|ing)?|subscriptions?|charg(e|es|ed|ing)|pagos?|pag(a|ar|an|ue|uen|as|ues)|cobr\w+|cobros?|fianzas?|reembols\w+|factur\w+|suscripci\w+|saldos?)\b/;

/** An order without an action verb. */
const WANTED = /\b(quier[oe]n?|queremos|necesit(o|a|an|amos)|(i|we|they) (need|want))\b/;

/**
 * Project skills that match, then the included skills; at most four. `whole` is the request the task was split from
 * and `charges` says that the task creates or changes a charge.
 */
export function selectSkills(
  text: string,
  whole: string,
  profile: TaskProfile,
  index: SkillIndex,
  charges: boolean,
): SkillChoice[] {
  const found = [...ownMatches(text, index), ...includedMatches(text, whole, profile, index)].slice(
    0,
    MAX_SKILLS_PER_TASK,
  );
  // The one rule that does not depend on the weights: code about money always gets the security rules, and no other
  // skill takes their place.
  const folded = fold(text);
  const billing = MONEY.test(folded) && !['refactor', 'data', 'docs', 'test'].includes(profile.kind);
  const money = profile.facets.has('payment') || billing;
  const work = found.length ? found.some((s) => !WITHOUT_CODE.has(s.name)) : !profile.statement || WANTED.test(folded);
  const code = money && (profile.kind === 'product' || work);
  if (!(charges || code) || !index.included.has(SAFE) || found.some((s) => s.name === SAFE)) return found;
  return [...found.slice(0, MAX_SKILLS_PER_TASK - 1), { name: SAFE, reason: 'payments', score: SURE }];
}
