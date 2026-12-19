import type { DevCommand } from '@foker/schemas';
import { describe, expect, it } from 'vitest';
import { agentFor } from '../src/index.js';

const command = {
  agent: 'default',
  agent_by_target: { frontend: 'fe', backend: 'be', database: 'db' },
} as unknown as DevCommand;

const timed = <T>(fn: () => T): { value: T; ms: number } => {
  const t = performance.now();
  const value = fn();
  return { value, ms: performance.now() - t };
};

describe('agentFor target classification (regex hardening)', () => {
  it.each([
    ['src/components/Button.tsx', 'fe'],
    ['app/dashboard/page/index.ts', 'fe'],
    ['src/app/x/page/y.ts', 'fe'],
    ['pages/index.ts', 'fe'],
    ['styles/main.css', 'fe'],
    ['lib/theme.scss', 'fe'],
    ['prisma/schema.prisma', 'db'],
    ['db/seed.ts', 'db'],
    ['queries/users.sql', 'db'],
    ['src/api/users.ts', 'be'],
    ['src/server/index.ts', 'be'],
    ['notes/readme.md', 'default'],
    ['pages/api/foo.md', 'be'],
    ['webapp/page/x.md', 'default'],
  ])('%s -> %s', (path, expected) => {
    expect(agentFor(command, [path])).toBe(expected);
  });

  it('classifies adversarial inputs in linear time', () => {
    const inputs = [`${'app/'.repeat(20_000)}x`, `app/${'a'.repeat(50_000)}`, '/'.repeat(50_000), '.'.repeat(50_000)];
    for (const input of inputs) {
      const { ms } = timed(() => agentFor(command, [input]));
      expect(ms).toBeLessThan(500);
    }
  });
});
