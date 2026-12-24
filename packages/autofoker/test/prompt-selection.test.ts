import { readdirSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { independent, scoreIndependent } from '../../../scripts/bench-prompt.js';
import { optimizePrompt, parseSkillInfo, type SkillInfo } from '../src/index.js';
import { includedEvidence, normalized } from '../src/prompt/evidence.js';
import { ACTIVITIES, COVERS, GOES_WITH, RULES, SPECIALISES } from '../src/prompt/lexicon.js';

const root = fileURLToPath(new URL('../../../skills/', import.meta.url));
let skills: SkillInfo[];

beforeAll(() => {
  skills = readdirSync(root).flatMap((name) => {
    const info = parseSkillInfo(name, readFileSync(`${root}${name}/SKILL.md`, 'utf8'));
    return info ? [{ ...info, source: 'included' as const }] : [];
  });
});

const run = (text: string) => optimizePrompt({ text, language: 'en', recognition: null, skills });
const chosen = (text: string) => run(text).tasks.flatMap((t) => t.skills);
const names = (text: string) => chosen(text).map((s) => s.name);

describe('prompt engine: selection data', () => {
  it('only names skills that exist', () => {
    const known = new Set(skills.map((s) => s.name));
    const relations = [COVERS, GOES_WITH, SPECIALISES].flatMap((r) => Object.entries(r).flatMap(([a, b]) => [a, ...b]));
    for (const name of [...RULES.map((rule) => rule.skill), ...ACTIVITIES, ...relations]) expect(known).toContain(name);
  });
});

describe('prompt engine: selection by evidence', () => {
  it('reads a long word with one typo as the vocabulary word, and leaves ordinary words alone', () => {
    for (const typo of ['databse', 'databaes', 'dattabase', 'datavase']) expect(normalized(typo)).toBe(' database ');
    expect(normalized('contact us about the banana')).toBe(' contact us about the banana ');
  });

  it('adds up evidence in any order instead of taking the first rule that matches', () => {
    expect(names('The report is slow and blind users cannot read it')).toEqual(
      expect.arrayContaining(['performance-optimization', 'accessibility']),
    );
  });

  it('replaces the general skill with the narrower one', () => {
    const found = names('Write end to end tests with playwright');
    expect(found).toContain('e2e-testing');
    expect(found).not.toContain('write-tests');
  });

  it('gives the activity, not the skills of what it is done to', () => {
    expect(names('Document the database schema and the API endpoints')).toEqual(['technical-writing']);
  });

  it('says why each skill was chosen and orders them by points', () => {
    const found = chosen('Upgrade react to the latest version');
    expect(found[0]?.name).toBe('dependency-audit');
    expect(found.every((s) => s.reason.length > 0)).toBe(true);
    expect(found.map((s) => s.score)).toEqual([...found.map((s) => s.score)].sort((a, b) => b - a));
  });

  it('gives no skill to thanks, factual questions and new wording', () => {
    for (const text of [
      'Great job, thanks a lot',
      'Which port does the server use?',
      'Change the opening hours shown on the home page',
      'Put "Members" where it says "Clients" in the bar',
    ])
      expect(names(text)).toEqual([]);
  });

  it('chooses by action and object, so that an object alone selects nothing', () => {
    expect(names('Give me the commit message')).toEqual(['git-workflow']);
    expect(names('Split the huge payroll feature into tasks')).toEqual(['task-decomposition']);
    expect(names('The branch')).toEqual([]);
  });

  it('invents nothing from unknown words', () => {
    expect(names('Frobnicate the quuxes')).toEqual([]);
    const profile = { kind: 'feature', action: 'create', facets: { has: () => false, complaint: false } } as const;
    expect(includedEvidence('zorble the flumph', { ...profile, trivial: false })).toEqual([]);
  });

  it('takes an unrecognised description as a weak report, and an unrecognised order as nothing', () => {
    expect(chosen('The quuxes of my flumph never zorble')).toMatchObject([{ name: 'debugging', weak: true }]);
    expect(names('Zorble the quuxes of my flumph')).toEqual([]);
  });

  it('answers a question without a skill, unless it asks for advice', () => {
    expect(names('How does the billing cron work?')).toEqual([]);
    expect(names('Which database should we use?')).toContain('architecture-design');
  });

  it('stays under a few milliseconds per request once loaded', () => {
    const text = 'Add a form to save customer orders, then send an email and write tests for the slow endpoint';
    run(text);
    const start = performance.now();
    for (let i = 0; i < 100; i++) run(text);
    // The goal is 5 ms; the ceiling leaves room for slow shared runners.
    expect((performance.now() - start) / 100).toBeLessThan(25);
  });
});

describe('benchmark of independent sets', () => {
  it('reports F1, brief tokens and requests that need no skill', () => {
    const report = scoreIndependent(independent(3), run);
    expect(report).toMatchObject({ cases: 20, no_skill: '4/4' });
    expect(report.skill_f1).toBeGreaterThan(0);
    expect(report.tokens_brief_avg).toBeGreaterThan(0);
  });
});
