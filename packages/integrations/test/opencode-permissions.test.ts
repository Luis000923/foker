import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { opencode, type Role, type SyncInput } from '../src/index.js';

type Rules = Record<string, string>;
const PROTECTED = ['.foker/**', '.opencode/**', 'foker.config.yaml'];
/** Denials a person added to opencode.json. */
const PERSON = [['edit', 'prod/**']] as const;
const role = (name: string, native: Role['native']): Role => ({
  name,
  description: 'x',
  fokerTools: [],
  native,
  body: 'Body',
  tier: 'standard',
});
const input: SyncInput = {
  targets: ['opencode'],
  skills: [],
  roles: [role('foker-writer', 'edit'), role('foker-looker', 'read')],
  protectedPaths: PROTECTED,
  secretGlobs: [],
};

/** Effective action as OpenCode computes it: project rules, then the rules of the agent; the last match wins. */
function effective(name: string, kind: 'edit' | 'bash', value: string): string {
  const plan = opencode.plan(input);
  const project = plan.flatMap((d) =>
    d.kind === 'json'
      ? d.set.filter((s) => s.pointer[1] === kind).map((s) => [String(s.pointer[2]), String(s.value)] as const)
      : [],
  );
  const file = plan.find((d) => d.kind === 'file' && d.path === `.opencode/agents/${name}.md`);
  const text = file?.kind === 'file' ? String(file.content) : '';
  const own = (parse(text.split('---\n')[1] ?? '') as { permission: Record<string, string | Rules> }).permission[kind];
  // Built-in base policy of OpenCode: everything is allowed.
  const base = [['*', 'allow'] as const, ...PERSON.filter((r) => r[0] === kind).map((r) => [r[1], 'deny'] as const)];
  const agent = typeof own === 'string' ? [['*', own] as const] : Object.entries(own ?? {});
  const matches = (pattern: string) =>
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')}$`).test(value);
  return [...base, ...project, ...agent].filter(([pattern]) => matches(pattern)).at(-1)?.[1] ?? 'none';
}

describe('OpenCode agent permissions', () => {
  it('a role that edits keeps the protected paths and the destructive commands denied', () => {
    expect(effective('foker-writer', 'edit', 'src/a.ts')).toBe('allow');
    for (const path of ['.foker/tasks/t.json', '.opencode/agents/foker-writer.md', 'foker.config.yaml'])
      expect(effective('foker-writer', 'edit', path)).toBe('deny');
    expect(effective('foker-writer', 'bash', 'npm test')).toBe('ask');
    for (const command of ['git push origin main', 'git reset --hard HEAD~1', 'git clean -fd', 'git checkout -- .'])
      expect(effective('foker-writer', 'bash', command)).toBe('deny');
  });

  it('a role that edits keeps the edit denials of the person and accepts a protected path `*`', () => {
    expect(effective('foker-writer', 'edit', 'prod/x.ts')).toBe('deny');
    const plan = opencode.plan({ ...input, protectedPaths: ['*'] });
    const file = plan.find((d) => d.kind === 'file' && d.path === '.opencode/agents/foker-writer.md');
    expect(() => parse(String(file?.kind === 'file' && file.content).split('---\n')[1] ?? '')).not.toThrow();
  });

  it('a read-only role neither edits nor runs commands', () => {
    expect(effective('foker-looker', 'edit', 'src/a.ts')).toBe('deny');
    expect(effective('foker-looker', 'bash', 'npm test')).toBe('deny');
  });
});
