import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyAnthropicPreset, modelsTemplate, StateStore } from '@foker/autofoker';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { type IO, main } from '../src/main.js';

const MODELS = 'foker/config/models.yaml';
type Out = { exit_code: number; data: Record<string, never>; warnings: { message: string }[] };

describe('foker models (ADR-057)', () => {
  let root: string;
  let asked: number;
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'pipe' });
  async function run(
    args: string[],
    options: { person?: boolean; answer?: boolean; env?: Record<string, string> } = {},
  ) {
    const out: string[] = [];
    const io: IO = {
      stdout: (t) => out.push(t),
      stderr: () => {},
      isTTY: options.person ?? false,
      prompt: async () => '',
      confirm: async () => {
        asked += 1;
        return options.answer ?? true;
      },
    };
    const code = await main([...args, '--json', '--cwd', root], options.env ?? {}, io);
    return { code, ...(JSON.parse(out.join('').slice(out.join('').indexOf('{"schema"'))) as Out) };
  }
  const person = { person: true };

  beforeEach(async () => {
    asked = 0;
    root = await mkdtemp(join(tmpdir(), 'foker-models-'));
    await writeFile(join(root, 'package.json'), '{"name":"demo","private":true}\n');
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/a.ts'), 'export const a = 1;\n');
    git('init', '-q');
    const init = ['init', '--targets', 'claude-code', '--skip-spec', '--skip-attribution', '--skip-git-hooks'];
    expect((await run([...init, '--language', 'es'])).code).toBe(0);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('without a person nothing is authorized: agents inherit the session model', async () => {
    expect(existsSync(join(root, MODELS))).toBe(false);
    expect(read('.claude/agents/foker-qa.md')).not.toMatch(/^(model|effort):/m);
    for (const options of [{}, { person: true, env: { CLAUDECODE: '1' } }, { person: true, env: { CI: 'true' } }]) {
      const r = await run(['models', 'use', 'anthropic'], options);
      expect(r.code).toBe(6);
      expect(r.data).toMatchObject({ applied: false, needs: 'person' });
    }
    expect((await run(['models', 'use', 'anthropic'], { person: true, answer: false })).code).toBe(6);
    expect(existsSync(join(root, MODELS))).toBe(false);
  });

  it('a person activates the three models and sync pins full ids and effort', async () => {
    expect((await run(['models', 'use', 'anthropic'], person)).code).toBe(0);
    const pinned = (agent: string) => /^model: "(.*)"$/m.exec(read(`.claude/agents/${agent}.md`))?.[1];
    expect(pinned('foker-reader')).toBe('claude-haiku-5-5');
    expect(pinned('foker-qa')).toBe('claude-sonnet-5-6');
    expect(pinned('foker-orchestrator')).toBe('claude-opus-5-6');
    expect(read('.claude/agents/foker-qa.md')).toMatch(/^effort: medium$/m);
    asked = 0;
    expect((await run(['models', 'use', 'anthropic'], person)).data).toMatchObject({ changed: false, applied: false });
    expect(asked).toBe(0);
    const status = await run(['models'], { env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' } });
    expect(status.warnings.map((w) => w.message).join()).toMatch(/SUBAGENT_MODEL_FORCE/);
  });

  it('init asks a person once and an existing catalogue is never overwritten', async () => {
    const init = ['init', '--force', '--targets', 'claude-code', '--skip-spec', '--skip-attribution'];
    const first = await run([...init, '--skip-git-hooks'], person);
    expect(first.code).toBe(0);
    expect(asked).toBe(1);
    expect(read('.claude/agents/foker-qa.md')).toContain('claude-sonnet-5-6');
    await writeFile(join(root, MODELS), `# mine\n${read(MODELS)}`);
    await run([...init, '--skip-git-hooks'], person);
    expect(asked).toBe(1);
    expect(read(MODELS)).toMatch(/^# mine/);
  });

  it('updating an existing project keeps its catalogue; --force replaces it with a backup', async () => {
    await mkdir(join(root, 'foker/config'), { recursive: true });
    const old = `# house rules
schema_version: 1
models:
  - { id: old-sonnet, provider: anthropic, tier: standard, authorized: true, host_ids: { claude-code: claude-sonnet-5-5 } }
  - { id: other, provider: openai, tier: standard, authorized: true, host_ids: { codex: other } }
agents: { foker-qa: old-sonnet, foker-backend: other }
budget: { max_tokens: 123 }
`;
    await writeFile(join(root, MODELS), old);
    expect((await run(['models', 'use', 'anthropic'], person)).code).not.toBe(0);
    expect(read(MODELS)).toBe(old);
    const r = await run(['models', 'use', 'anthropic', '--force'], person);
    expect(r.code).toBe(0);
    expect(r.data).toMatchObject({ replaced: ['old-sonnet'], dropped: ['agents.foker-qa: old-sonnet'] });
    const next = parse(read(MODELS));
    expect(read(MODELS)).toContain('# house rules');
    expect(next.budget).toEqual({ max_tokens: 123 });
    expect(next.agents).toEqual({ 'foker-backend': 'other' });
    // `providers` was empty (all enabled): naming one would have disabled openai.
    expect(next.providers ?? {}).toEqual({});
    const backup = join(root, '.foker/backups');
    expect(readFileSync(join(backup, readdirSync(backup)[0] as string, MODELS), 'utf8')).toBe(old);
  });

  it('a hand-edited agent stops the change before anything is written', async () => {
    const path = '.claude/agents/foker-qa.md';
    await writeFile(join(root, path), read(path).replace('---\n\n', 'color: red\n---\n\n'));
    const r = await run(['models', 'use', 'anthropic'], person);
    expect(r.code).toBe(1);
    expect(existsSync(join(root, MODELS))).toBe(false);
    expect(read(path)).toContain('color: red');
  });

  it('init with a hand-edited agent does not leave an authorized catalogue behind', async () => {
    const path = '.claude/agents/foker-qa.md';
    await writeFile(join(root, path), read(path).replace('---\n\n', 'color: red\n---\n\n'));
    const init = ['init', '--force', '--targets', 'claude-code', '--skip-spec', '--skip-attribution'];
    await run([...init, '--skip-git-hooks'], person);
    expect(existsSync(join(root, MODELS))).toBe(false);
  });

  it('foker dev binds the agent and each collaborator', async () => {
    expect((await run(['models', 'use', 'anthropic'], person)).code).toBe(0);
    const r = await run(['dev', 'debug', 'falla a', 'src/a.ts', '--mode', 'analyze', '--host', 'claude-code']);
    expect(r.data).toMatchObject({ delegation: { via: 'frontmatter' }, model: { model: 'claude-sonnet-5-6' } });
    // The word "login" is a risk: `implement` then asks for an independent reviewer.
    const risky = await run(['dev', 'implement', 'login', 'src/a.ts', '--mode', 'assist', '--host', 'claude-code']);
    expect(risky.data['collaborators']).toEqual([
      expect.objectContaining({ agent: 'foker-reviewer', delegation: expect.objectContaining({ via: 'frontmatter' }) }),
    ]);
  });

  it('skill show prints one file of a skill and nothing outside it', async () => {
    const shown = await run(['skill', 'show', 'autofoker', 'references/new-project.md']);
    expect(shown.data['content']).toContain('Discovery');
    for (const path of ['../debugging/SKILL.md', '/etc/passwd', 'references', 'references/none.md'])
      expect((await run(['skill', 'show', 'autofoker', path])).code, path).not.toBe(0);
  });

  describe('delegation of a claimed item', () => {
    beforeEach(async () => {
      expect((await run(['models', 'use', 'anthropic'], person)).code).toBe(0);
      git('add', '-A');
      git('commit', '-qm', 'foker');
      expect((await run(['autofoker', '--tasks', 'crear componente Boton', '--host', 'claude-code'])).code).toBe(0);
    });
    const claim = (...flags: string[]) => run(['autofoker', 'claim', 'U01', '--host', 'claude-code', ...flags]);

    it('omits the model when the agent pins it; --ref hands over a command without the context', async () => {
      const r = await claim('--ref');
      expect(r.data).toMatchObject({ delegation: { agent: 'foker-frontend', model: null, via: 'frontmatter' } });
      expect(r.data).not.toHaveProperty('context');
      expect(r.data['handoff']).toBe('npx --no-install foker autofoker brief U01 --host claude-code --json');
      const brief = await run(['autofoker', 'brief', 'U01', '--host', 'claude-code']);
      expect(brief.data).toMatchObject({ id: 'U01', task_id: r.data['task_id'], agent: 'foker-frontend' });
      expect(brief.data).toHaveProperty('context');
    });

    it('an escalated item passes the alias of the stronger model', async () => {
      await new StateStore(root).update((s) => {
        for (const i of s.items) i.escalations = 1;
      });
      const r = await claim();
      expect(r.data).toMatchObject({
        decision: { model: 'claude-opus-5-6' },
        delegation: { model: 'opus', via: 'parameter' },
      });
      expect(JSON.stringify(r.data['steps'])).toContain('model: \\"opus\\"');
    });

    it('the brief of a claimed item keeps the claimed model and its notices', async () => {
      const claimed = await claim('--ref');
      await new StateStore(root).update((s) => {
        for (const i of s.items) i.escalations = 1;
      });
      const brief = await run(['autofoker', 'brief', 'U01', '--host', 'claude-code']);
      expect(brief.data).toMatchObject({ decision: { model: 'claude-sonnet-5-6' } });
      for (const key of ['trust_preflight', 'dependency_requirements'])
        expect(brief.data[key] === undefined).toBe(claimed.data[key] === undefined);
    });

    it('a model that the call cannot select blocks before a task or a reservation exists', async () => {
      await writeFile(
        join(root, MODELS),
        read(MODELS).replace('claude-code: claude-sonnet-5-6', 'claude-code: gateway-x'),
      );
      git('commit', '-qam', 'custom id');
      const r = await claim();
      expect(r.code).toBe(6);
      expect(r.data).toMatchObject({ task_id: null, decision: { blocked: 'no-eligible' } });
    });

    it('an unavailable model moves up, visibly, and never down; without a stronger one it blocks', async () => {
      await run(['autofoker', 'model-error', 'claude-sonnet-5-6', '--reason', 'limit']);
      const up = await run(['autofoker', 'brief', 'U01', '--host', 'claude-code']);
      expect(up.data).toMatchObject({ decision: { model: 'claude-opus-5-6', fallback_used: true } });
      expect(up.data).toMatchObject({ delegation: { model: 'opus', via: 'parameter' } });
      await run(['autofoker', 'model-error', 'claude-opus-5-6', '--reason', 'limit']);
      const r = await claim('--ref');
      expect(r.code).toBe(6);
      expect(r.data).toMatchObject({ task_id: null, decision: { model: null, blocked: 'no-eligible' } });
    });
  });
});

describe('applyAnthropicPreset', () => {
  it('keeps the template inert unless authorized, and is idempotent', () => {
    expect(parse(modelsTemplate()).models).toEqual([]);
    const first = applyAnthropicPreset(modelsTemplate(), { authorized: true });
    expect(first.config.models).toHaveLength(3);
    expect(applyAnthropicPreset(first.content, { authorized: true }).changed).toBe(false);
    const inert = applyAnthropicPreset(modelsTemplate());
    expect(inert.config.models?.every((m) => m.authorized === false)).toBe(true);
  });
});
