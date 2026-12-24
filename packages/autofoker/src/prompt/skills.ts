import { conceptsOf, conceptsOfWord } from './concepts.js';
import { includedEvidence } from './evidence.js';
import type { Facets } from './facets.js';
import type { PromptAction } from './intent.js';
import { wordSet, words } from './text.js';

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

/** Project skills that match, then the included skills with most evidence; at most four. */
export function selectSkills(text: string, profile: TaskProfile, index: SkillIndex): SkillChoice[] {
  const profiled = includedEvidence(text, profile)
    .filter(({ name }) => index.included.has(name))
    .map(({ name, reason, score, weak }) => ({ name, reason, score, ...(weak ? { weak } : {}) }));
  return [...ownMatches(text, index), ...profiled].slice(0, MAX_SKILLS_PER_TASK);
}
