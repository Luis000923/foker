import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  ANTHROPIC_MODELS,
  anthropicPreset,
  claudeCode,
  claudeDelegation,
  claudeModelAlias,
  codex,
  EFFORT_LEVELS,
  loadRoles,
  opencode,
  type SyncInput,
} from '../src/index.js';

const input = async (over: Partial<SyncInput> = {}): Promise<SyncInput> => ({
  targets: ['claude-code'],
  skills: [],
  roles: await loadRoles(),
  protectedPaths: [],
  secretGlobs: [],
  ...over,
});
const agents = (i: SyncInput, adapter = claudeCode) =>
  adapter
    .plan(i)
    .flatMap((d) =>
      d.kind === 'file' && d.path.includes('/agents/') ? [{ path: d.path, text: String(d.content) }] : [],
    );
const frontmatter = (text: string) => parse(/^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '') as Record<string, string>;

/** Fields documented for .claude/agents/*.md (code.claude.com/docs/en/sub-agents, read 2026-12-22). */
const DOCUMENTED = new Set([
  ...['name', 'description', 'tools', 'disallowedTools', 'model', 'permissionMode', 'maxTurns', 'autoCompactWindow'],
  ...['skills', 'mcpServers', 'hooks', 'memory', 'background', 'omitClaudeMd', 'effort', 'isolation', 'color'],
  ...['initialPrompt', 'experimental'],
]);

describe('Claude Code agents (ADR-057)', () => {
  it('uses only documented frontmatter fields; Foker policy stays out of the native file', async () => {
    const roles = await loadRoles();
    const i = await input({
      models: { 'claude-code': Object.fromEntries(roles.map((r) => [r.name, 'claude-sonnet-5-6'])) },
      claudeEffort: Object.fromEntries(roles.map((r) => [r.name, 'medium'])),
    });
    const generated = agents(i);
    expect(generated).toHaveLength(roles.length);
    for (const { text } of generated) {
      const data = frontmatter(text);
      expect(Object.keys(data).filter((k) => !DOCUMENTED.has(k))).toEqual([]);
      expect(data['model']).toBe('claude-sonnet-5-6');
      expect(EFFORT_LEVELS).toContain(data['effort']);
    }
  });

  it('read-only is enforced by the tool list, and no agent can launch another', async () => {
    const roles = await loadRoles();
    for (const { path, text } of agents(await input())) {
      const tools = (frontmatter(text)['tools'] ?? '').split(', ');
      const role = roles.find((r) => path.endsWith(`/${r.name}.md`));
      expect(tools).not.toContain('Agent');
      expect(tools).not.toContain('MultiEdit');
      if (role?.native === 'read')
        expect(tools.filter((t) => ['Bash', 'Edit', 'Write', 'NotebookEdit'].includes(t))).toEqual([]);
    }
  });

  it('a role without a shell is never told to run a command itself', async () => {
    for (const role of await loadRoles())
      if (role.native === 'read') expect(role.body).not.toMatch(/\b[Rr]un `foker|with `foker dev finish/);
  });

  it('effort stays in the Claude Code adapter', async () => {
    const i = await input({ targets: ['codex', 'opencode'], claudeEffort: { 'foker-qa': 'medium' } });
    for (const adapter of [codex, opencode])
      for (const { text } of agents(i, adapter)) expect(text).not.toMatch(/effort/);
  });
});

describe('Anthropic preset', () => {
  it('declares the three models with full ids and no authorization by default', () => {
    const preset = anthropicPreset(false);
    expect(preset.models.map((m) => [m.tier, m.host_ids['claude-code']])).toEqual([
      ['economy', 'claude-haiku-5-5'],
      ['standard', 'claude-sonnet-5-6'],
      ['frontier', 'claude-opus-5-6'],
    ]);
    expect(preset.models.every((m) => m.authorized === false)).toBe(true);
  });

  it('is the only source file with Claude model ids', () => {
    const packages = fileURLToPath(new URL('../../', import.meta.url));
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, e.name);
        if (e.isDirectory()) walk(path);
        else if (/\.ts$/.test(e.name) && /claude-(opus|sonnet|haiku|fable)-\d/.test(readFileSync(path, 'utf8')))
          found.push(path.slice(packages.length).replaceAll('\\', '/'));
      }
    };
    for (const p of readdirSync(packages, { withFileTypes: true }))
      if (p.isDirectory() && readdirSync(join(packages, p.name)).includes('src')) walk(join(packages, p.name, 'src'));
    expect(found).toEqual(['integrations/src/adapters/claude-models.ts']);
  });
});

describe('claudeDelegation', () => {
  const opus = ANTHROPIC_MODELS[2].id;
  it('omits the parameter when the agent file already pins the routed model', () => {
    expect(claudeDelegation('foker-qa', opus, opus)).toEqual({ agent: 'foker-qa', model: null, via: 'frontmatter' });
    expect(claudeDelegation('foker-qa', null, null).via).toBe('inherit');
    expect(claudeDelegation('foker-qa', null, 'claude-haiku-5-5').via).toBe('declared');
  });

  it('passes an alias, never a full id, when the routed model differs (escalation or stale sync)', () => {
    expect(claudeDelegation('foker-qa', opus, 'claude-sonnet-5-6')).toMatchObject({ model: 'opus', via: 'parameter' });
    expect(claudeDelegation('foker-qa', 'haiku', null)).toMatchObject({ model: 'haiku', via: 'parameter' });
    expect(claudeDelegation('foker-qa', opus, null).exact).toBe(true);
    expect(claudeDelegation('foker-qa', 'claude-sonnet-4-5', null)).toMatchObject({ model: 'sonnet', exact: false });
    expect(claudeModelAlias('us.anthropic.claude-sonnet-5-6')).toBe('sonnet');
  });

  it('reports a model that cannot be selected instead of running another one', () => {
    expect(claudeDelegation('foker-qa', 'my-gateway-model', null)).toMatchObject({ model: null, via: 'unbound' });
    expect(claudeModelAlias('not-claude-opus')).toBeNull();
  });
});
