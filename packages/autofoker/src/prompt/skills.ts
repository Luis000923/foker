import { conceptsOf, conceptsOfWord } from './concepts.js';
import type { Facet, Facets } from './facets.js';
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
}

/**
 * Included skills of one task, most important first. The first rule group that describes the task decides:
 * a report about a slow or broken screen gets the skill that repairs it, not the skills that would build it.
 */
function included({ kind, action, facets, trivial }: TaskProfile): [string, string][] {
  const out: [string, string][] = [];
  const add = (reason: string, ...names: string[]) => {
    for (const name of names) if (!out.some(([n]) => n === name)) out.push([name, reason]);
  };
  const is = (facet: Facet) => facets.has(facet);
  const repair = () => {
    // A recognised fix is always debugged, whatever else repairs it.
    if (kind === 'fix' && !trivial) add('something fails', 'debugging');
    return out;
  };

  if (kind === 'product') add('new product', 'requirements-analysis', 'project-planning', 'ux-research');
  else if (is('translation') || (trivial && kind !== 'refactor' && !is('visual'))) return out;
  else if (is('exposure') && kind === 'security') add("other people's data", 'secure-coding');
  else if (kind === 'docs') add('documentation', 'technical-writing');
  else if (is('dependency') || is('upgrade')) add('dependencies', 'dependency-audit');
  else if (action === 'review') add('review', 'code-review');
  else if (kind === 'test') {
    add('tests', 'write-tests');
    if (is('flow')) add('user flow', 'e2e-testing');
  } else if (kind === 'refactor') add('same behaviour, cleaner code', 'code-refactoring');
  else if (is('vulnerability')) add('vulnerability', 'vulnerability-remediation', 'secure-coding');
  else if (is('secret')) add('secret', 'secrets-management');
  else if (action === 'remove') {
    if (is('storage')) add('stored data', 'database-design');
  } else if (is('slow')) add('slowness', 'performance-optimization');
  else if (is('a11y')) add('access problem', 'accessibility');
  else if (is('phone')) {
    add('small screens', 'responsive-design');
    if (kind !== 'fix') add('interface', 'frontend-development');
  } else if (action === 'fix') {
    if (is('visual')) add('looks', 'ui-design');
    add('something fails', 'debugging');
  } else if (is('visual') || action === 'design') {
    if (is('storage')) add('data model', 'database-design');
    else add('looks', 'ui-design');
  } else if (is('storage') || (kind === 'data' && is('keep'))) add('data model', 'database-design');
  else if (is('payment')) {
    // A named provider means API keys to keep out of the code.
    add('payments', 'secure-coding', is('provider') ? 'secrets-management' : 'backend-development');
  } else if (is('auth') && is('external')) add('external sign-in', 'secure-coding', 'secrets-management');
  else if (is('auth')) add('sign-in', 'secure-form', 'secure-coding', 'frontend-development', 'accessibility');
  else if (is('form')) add('form', 'secure-form', 'accessibility', 'frontend-development');
  else if (is('endpoint')) add('endpoint', 'api-design', 'backend-development');
  else if (is('message') || is('bulk')) add('server work', 'backend-development');
  else if (is('upload')) add('uploads', 'secure-coding');
  else if (is('react')) add('React', 'react-component', 'accessibility');
  else if (is('dashboard')) add('dashboard', 'frontend-development', 'ui-design');
  else if (is('ui')) add('screen', 'frontend-development', 'accessibility');
  return repair();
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

/** Project skills that match, then the included skills of the task profile; at most four. */
export function selectSkills(text: string, profile: TaskProfile, index: SkillIndex): SkillChoice[] {
  const profiled = included(profile)
    .filter(([name]) => index.included.has(name))
    .map(([name, reason], i) => ({
      name,
      reason,
      score: MAX_SKILLS_PER_TASK + 1 - i,
      // Rules that only know the shape of the request, not its subject.
      ...(['screen', 'server work', 'uploads'].includes(reason) ? { weak: true } : {}),
    }));
  return [...ownMatches(text, index), ...profiled].slice(0, MAX_SKILLS_PER_TASK);
}
