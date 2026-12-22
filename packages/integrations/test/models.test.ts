import { describe, expect, it } from 'vitest';
import { claudeCode, codex, loadRoles, opencode, type Role, type SyncInput } from '../src/index.js';

const role: Role = {
  name: 'foker-qa',
  description: 'QA',
  fokerTools: [],
  native: 'edit',
  body: 'Cuerpo',
  tier: 'economy',
};
const input = (models?: SyncInput['models']): SyncInput => ({
  targets: ['claude-code', 'codex', 'opencode'],
  skills: [],
  roles: [role],
  protectedPaths: [],
  secretGlobs: [],
  ...(models ? { models } : {}),
});
const file = (adapter: typeof claudeCode, i: SyncInput, path: string) => {
  const d = adapter.plan(i).find((x) => x.kind === 'file' && x.path === path);
  return d && d.kind === 'file' ? String(d.content) : '';
};

describe('Modelo por subagente (Model Router → foker sync)', () => {
  it('sin modelo resuelto no escribe `model`: el subagente hereda el de la sesión', () => {
    expect(file(claudeCode, input(), '.claude/agents/foker-qa.md')).not.toMatch(/^model:/m);
    expect(file(opencode, input(), '.opencode/agents/foker-qa.md')).not.toMatch(/^model:/m);
    expect(file(codex, input(), '.codex/agents/foker-qa.toml')).not.toMatch(/^model =/m);
  });

  it('con modelo resuelto lo escribe en el formato nativo de cada anfitrión', () => {
    const i = input({
      'claude-code': { 'foker-qa': 'alias-eco' },
      codex: { 'foker-qa': 'codex-eco' },
      opencode: { 'foker-qa': 'prov/eco' },
    });
    expect(file(claudeCode, i, '.claude/agents/foker-qa.md')).toMatch(/^model: "?alias-eco"?$/m);
    expect(file(codex, i, '.codex/agents/foker-qa.toml')).toContain('model = "codex-eco"');
    expect(file(opencode, i, '.opencode/agents/foker-qa.md')).toMatch(/^model: "?prov\/eco"?$/m);
  });

  it('los roles incluidos de Autofoker declaran nivel y skills', async () => {
    const roles = await loadRoles();
    const architect = roles.find((r) => r.name === 'foker-architect');
    expect(architect?.tier).toBe('advanced');
    expect(architect?.skills?.length).toBeGreaterThan(0);
    // ADR-057: every role has a tier, and a role that writes files is never economy work.
    expect(roles.filter((r) => !r.tier).map((r) => r.name)).toEqual([]);
    expect(roles.filter((r) => r.native === 'edit' && r.tier === 'economy').map((r) => r.name)).toEqual([]);
  });
});

describe('Developer Commands en anfitriones', () => {
  it('exporta /foker solo donde hay comandos de proyecto con $ARGUMENTS', () => {
    const claude = file(claudeCode, input(), '.claude/commands/foker.md');
    expect(claude).toContain('foker dev $ARGUMENTS --json');
    expect(file(opencode, input(), '.opencode/commands/foker.md')).toBe(claude);
    expect(codex.plan(input()).some((d) => d.path.includes('commands/foker'))).toBe(false);
  });
});
