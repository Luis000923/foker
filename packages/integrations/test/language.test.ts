import { describe, expect, it } from 'vitest';
import {
  ADAPTERS,
  agentsBlock,
  antigravity,
  claudeCode,
  LANGUAGE_INSTRUCTION,
  type Language,
  RULE_MAX_BYTES,
  type SyncInput,
} from '../src/index.js';

const input = (language?: Language): SyncInput => ({
  targets: ['antigravity', 'claude-code', 'codex', 'opencode'],
  skills: [],
  roles: [],
  protectedPaths: [],
  secretGlobs: [],
  ...(language ? { language } : {}),
});
const settings = (i: SyncInput) => {
  const d = claudeCode.plan(i).find((x) => x.path === '.claude/settings.json');
  return d && d.kind === 'json' ? d.set : [];
};

describe('Idioma de comunicación en los anfitriones', () => {
  it('sin idioma: bloques y settings idénticos a la salida anterior', () => {
    expect(agentsBlock(undefined)).toBe(agentsBlock());
    expect(agentsBlock()).not.toMatch(/Comunícate|Communicate/);
    expect(settings(input())).toEqual([]);
  });

  it.each(['es', 'en'] as const)(
    '%s: AGENTS.md en los 4 anfitriones, regla de Antigravity y language de Claude Code',
    (lang) => {
      for (const adapter of Object.values(ADAPTERS)) {
        const block = adapter.plan(input(lang)).find((x) => x.path === 'AGENTS.md');
        expect(block?.kind === 'block' && block.body).toContain(LANGUAGE_INSTRUCTION[lang]);
      }
      const rule = antigravity.plan(input(lang)).find((x) => x.path === '.agents/rules/foker.md');
      expect(rule?.kind === 'file' && String(rule.content)).toContain(LANGUAGE_INSTRUCTION[lang]);
      expect(settings(input(lang))).toEqual([{ pointer: ['language'], value: lang === 'es' ? 'spanish' : 'english' }]);
    },
  );

  it('la regla always_on de Antigravity sigue bajo RULE_MAX_BYTES con idioma', () => {
    for (const lang of ['es', 'en'] as const) {
      const rule = antigravity.plan(input(lang)).find((x) => x.path === '.agents/rules/foker.md');
      expect(Buffer.byteLength(rule?.kind === 'file' ? String(rule.content) : '')).toBeLessThan(RULE_MAX_BYTES);
    }
  });

  it('la instrucción preserva lo literal (comandos, rutas, código, errores)', () => {
    expect(LANGUAGE_INSTRUCTION.es).toMatch(/literalmente comandos, rutas, identificadores, código y errores/);
    expect(LANGUAGE_INSTRUCTION.en).toMatch(/commands, paths, identifiers, code and original error messages verbatim/);
  });
});
