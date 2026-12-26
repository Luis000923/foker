import { describe, expect, it } from 'vitest';
import { matchGlobs, pathInScope, resolveConfig, scopeAccess, splitScope } from '../src/index.js';

const policy = resolveConfig({ version: 1 }).policy;
const guarded = policy.protected_paths;
const FILES = [
  'src/a.ts',
  '.git/config',
  '.foker/x.json',
  'foker.config.yaml',
  'foker/rules.md',
  'foker/skills/x/SKILL.md',
  '.claude/settings.json',
  'docs/a.md',
  'foker/migrations/MIG-0001/trace.yaml',
];

describe('scopes that agents can work with', () => {
  it('a scope of everything keeps every ordinary file and loses every protected one', () => {
    const { writable, person } = splitScope(['**'], guarded);
    expect(person).toEqual([]);
    for (const file of FILES) expect(pathInScope(file, writable), file).toBe(!matchGlobs(file, guarded));
  });
  it('separates what only a person may change, and never gives it to the agent', () => {
    const { writable, person } = splitScope(['src/**', 'foker.config.yaml', '.claude/**'], guarded);
    expect(writable).toEqual(['src/**']);
    expect(person).toEqual(['foker.config.yaml', '.claude/**']);
    expect(splitScope(['foker/rules.md'], guarded)).toEqual({ writable: [], person: ['foker/rules.md'] });
  });
  it('dividing again gives the same, and never adds a path', () => {
    for (const scope of [['**'], ['src/**'], ['foker/**'], ['*'], ['**/*.json'], ['docs/a.md', '**/*.md']]) {
      const once = splitScope(scope, guarded).writable;
      expect(splitScope(once, guarded).writable).toEqual(once);
      for (const file of FILES)
        if (pathInScope(file, once)) {
          expect(pathInScope(file, scope), `${scope} ${file}`).toBe(true);
          expect(matchGlobs(file, guarded), `${scope} ${file}`).toBe(false);
        }
    }
  });
  it('an exclusion alone gives nothing, and the order does not matter', () => {
    expect(pathInScope('src/a.ts', ['!docs/**'])).toBe(false);
    expect(pathInScope('src/a.ts', ['!src/**', '**'])).toBe(false);
    expect(pathInScope('docs/a.md', ['!src/**', '**'])).toBe(true);
  });
  it('says what each part of a project is for the agent', () => {
    const access = scopeAccess(splitScope(['**'], guarded).writable, policy);
    expect(JSON.stringify(access)).toContain('foker.config.yaml');
  });
});
