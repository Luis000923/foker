import { describe, expect, it } from 'vitest';
import { readRules } from '../src/opencode-paths.js';

const SECRET_GLOBS = ['.env', '.env.*', '**/*.pem', '**/*.key', '**/id_rsa*', '**/*.p12', '**/.npmrc', '**/secrets/**'];

/** The matching of OpenCode (checked with 2.5.1): `*` crosses `/`, and the last matching rule wins. */
function decide(rules: [string, string][], path: string): string {
  const matches = (pattern: string) =>
    new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(path);
  return rules.filter(([pattern]) => matches(pattern)).at(-1)?.[1] ?? 'default';
}

describe('OpenCode read rules (#24)', () => {
  it('denies the secrets at the root and below, and allows the templates at any depth', () => {
    const rules = readRules(SECRET_GLOBS);
    for (const path of ['.env', 'a/.env', 'a/b/.env.local', 'secrets/x', 'a/secrets/x', 'x.pem', 'a/x.pem', '.npmrc'])
      expect(decide(rules, path), path).toBe('deny');
    for (const suffix of ['example', 'sample', 'template'])
      for (const dir of ['', 'a/', 'a/b/']) expect(decide(rules, `${dir}.env.${suffix}`)).toBe('allow');
    expect(decide(rules, 'src/environment.ts')).toBe('default');
  });
  it('keeps a template inside a secret directory denied, and allows named environment templates', () => {
    const rules = readRules(SECRET_GLOBS);
    for (const path of ['secrets/.env.example', 'a/secrets/x.sample', 'secrets/.env.prod.template'])
      expect(decide(rules, path), path).toBe('deny');
    for (const path of ['.env.prod.example', 'a/.env.prod.sample']) expect(decide(rules, path), path).toBe('allow');
  });
  it('allows no template when .env.* is not a secret glob', () => {
    expect(readRules(['.env']).every(([, value]) => value === 'deny')).toBe(true);
  });
});
