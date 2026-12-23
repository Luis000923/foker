import { conceptsOf, conceptsOfWord } from './concepts.js';
import { wordSet, words } from './text.js';

/** What the engine knows about a skill: taken from its SKILL.md frontmatter and contract. */
export interface SkillInfo {
  name: string;
  description: string;
  category?: string;
  keywords?: string[];
}

export interface SkillChoice {
  name: string;
  reason: string;
  score: number;
}

export const MAX_SKILLS_PER_TASK = 4;
export const SKILL_THRESHOLD = 3;

/** Process skills: they say how to work, not what a task is about, so a request never selects them. */
const PROCESS_SKILLS = wordSet('autofoker dev-commands foker-workflow git-workflow project-planning');

/** Words of skill descriptions that carry no subject. */
const GENERIC = wordSet(
  'design designs use used when the and for from with that this into over change changes changing add adding new code work works user users app applications make makes before after not never only one each real several files file first more than does doing screens task tasks someone else wrote whether could them their its are is be by of to or in on a an',
);

interface Indexed {
  skill: SkillInfo;
  strong: ReadonlySet<string>;
  weak: ReadonlySet<string>;
}

/** Terms of a text: its concepts plus its remaining meaningful words, singular. */
function terms(text: string): string[] {
  const plain = words(text)
    .filter((w) => w.length > 3 && !GENERIC.has(w) && conceptsOfWord(w).length === 0)
    .map((w) => w.replace(/s$/, ''));
  return [...conceptsOf(text), ...plain.filter((w) => !GENERIC.has(w))];
}

export function indexSkills(skills: readonly SkillInfo[]): Indexed[] {
  return skills
    .filter((s) => !PROCESS_SKILLS.has(s.name))
    .map((skill) => ({
      skill,
      strong: new Set(terms(`${skill.name.replaceAll('-', ' ')} ${(skill.keywords ?? []).join(' ')}`)),
      weak: new Set(terms(`${skill.description} ${skill.category ?? ''}`)),
    }));
}

/**
 * Scores every skill against the text of a task. A term in the name or keywords is worth 3; a term in the
 * description is worth 2 when at most three skills mention it and 1 otherwise. Ties break by name.
 */
export function selectSkills(text: string, extra: readonly string[], index: readonly Indexed[]): SkillChoice[] {
  const wanted = [...new Set([...terms(text), ...extra])];
  const spread = new Map(wanted.map((t) => [t, index.filter((s) => s.weak.has(t) || s.strong.has(t)).length]));
  return (
    index
      .map(({ skill, strong, weak }) => {
        let score = 0;
        let named = false;
        const matched: string[] = [];
        for (const term of wanted) {
          const value = strong.has(term) ? 3 : weak.has(term) ? ((spread.get(term) ?? 0) <= 3 ? 2 : 1) : 0;
          if (!value) continue;
          score += value;
          named ||= strong.has(term);
          matched.push(term);
        }
        return { name: skill.name, score, named, reason: matched.join(', ') };
      })
      // Description words alone are weak evidence: without a name or keyword match they need one point more.
      .filter((c) => c.score >= (c.named ? SKILL_THRESHOLD : SKILL_THRESHOLD + 1))
      .sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : 1))
      .slice(0, MAX_SKILLS_PER_TASK)
      .map(({ name, score, reason }) => ({ name, score, reason }))
  );
}
