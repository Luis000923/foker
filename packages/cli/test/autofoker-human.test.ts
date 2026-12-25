/**
 * CORE-019-020.3 · `--host human`: a session-kind label for a terminal used directly by a person.
 * It is never evidence of identity and grants nothing: these tests pin both the continuity flow and the
 * absence of any privilege. Real CLI processes, real git repos in temp dirs, no network, no model calls.
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { applyRegistryChange, challengeBytes, genesisChallenge, signFile } from '@foker/engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BIN = resolve(__dirname, '../dist/bin.js');

interface Run {
  code: number;
  // biome-ignore lint/suspicious/noExplicitAny: CLI JSON payloads are asserted structurally per test.
  json: Record<string, any> | null;
}

let root: string;
let config: string;

const foker = (...argv: string[]) => fokerIn({}, ...argv);

function fokerIn(extra: NodeJS.ProcessEnv, ...argv: string[]): Promise<Run> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [BIN, ...argv, '--json', '--cwd', root],
      {
        env: {
          ...process.env,
          XDG_CONFIG_HOME: config,
          FOKER_SESSION: '',
          CLAUDE_CODE_SESSION_ID: '',
          CLAUDECODE: '',
          CODEX_THREAD_ID: '',
          FOKER_HOST_SESSION: '',
          CI: '',
          ...extra,
        },
        timeout: 60_000,
      },
      (error, stdout) => {
        let json: Run['json'] = null;
        try {
          json = JSON.parse(stdout) as Run['json'];
        } catch {}
        done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, json });
      },
    );
  });
}

const sessionOf = (r: Run) => r.json?.['data']?.['session_id'] as string;
const sessionFile = () => JSON.parse(readFileSync(join(root, '.foker/autofoker/session.json'), 'utf8'));
const text = (r: Run) => JSON.stringify(r.json);
const taskFiles = () => readdirSync(join(root, '.foker/tasks')).filter((f) => /^tsk_[0-9A-Z]+\.json$/.test(f));

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'foker-human-'));
  config = mkdtempSync(join(tmpdir(), 'foker-human-cfg-'));
  const write = (path: string, body: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  write('package.json', JSON.stringify({ name: 'human', private: true }));
  write('.gitignore', '.foker/\n');
  write('src/index.ts', 'export const a = 1;\n');
  write('foker.config.yaml', 'version: 1\nintegrations:\n  language: en\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  expect((await foker('autofoker', '--tasks', 'Build api, build web', '--scope', 'src/**')).code).toBe(0);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
});

describe.skipIf(!existsSync(BIN))('human terminal session', () => {
  it('is fenced by a live Claude lease without --takeover; with --takeover it becomes the writer (epoch+1)', async () => {
    const claude = await foker('autofoker', '--resume', '--host', 'claude-code');
    expect(claude.code).toBe(0);
    const before = sessionFile();
    const fenced = await foker('autofoker', '--resume', '--host', 'human');
    expect(fenced.code).not.toBe(0);
    expect(text(fenced)).toMatch(/Another session|--takeover/);
    expect(sessionFile().session_id).toBe(before.session_id);
    const human = await foker('autofoker', '--resume', '--host', 'human', '--takeover');
    expect(human.code).toBe(0);
    const after = sessionFile();
    expect(after.host).toBe('human');
    expect(after.epoch).toBe(before.epoch + 1);
    // The previous owner is fenced out; the human output explains the manual flow.
    expect((await foker('autofoker', 'decide', 'x', '--session', sessionOf(claude))).code).not.toBe(0);
    expect(text(human)).toMatch(/--host <claude-code\|codex> --takeover/);
    expect(text(human)).toMatch(/foker autofoker decide/);
  });

  it('an agent needs --takeover to replace a human lease', async () => {
    expect((await foker('autofoker', '--resume', '--host', 'human')).code).toBe(0);
    const blocked = await foker('autofoker', '--resume', '--host', 'codex');
    expect(blocked.code).not.toBe(0);
    expect((await foker('autofoker', '--resume', '--host', 'codex', '--takeover')).code).toBe(0);
  });

  it('records decisions, claims and checkpoints; hands off to Codex without duplicating tasks', async () => {
    const claude = await foker('autofoker', '--resume', '--host', 'claude-code');
    expect(claude.code).toBe(0);
    const human = await foker('autofoker', '--resume', '--host', 'human', '--takeover');
    const session = sessionOf(human);
    expect(
      (await foker('autofoker', 'decide', 'Use node --test for units', '--host', 'human', '--session', session)).code,
    ).toBe(0);
    const claim = await foker('autofoker', 'claim', 'U01', '--host', 'human', '--session', session);
    expect(claim.code).toBe(0);
    expect(
      (await foker('autofoker', 'checkpoint', '--host', 'human', '--note', 'manual', '--session', session)).code,
    ).toBe(0);
    expect((await foker('autofoker', 'next', '--host', 'human')).code).toBe(0);
    expect((await foker('autofoker', 'brief', 'U02', '--host', 'human')).code).toBe(0);
    expect((await foker('autofoker', 'continuity', '--host', 'human', '--session', session)).code).toBe(0);
    expect((await foker('autofoker', '--status', '--host', 'human', '--session', session)).code).toBe(0);
    const before = taskFiles();
    const codex = await foker('autofoker', '--resume', '--host', 'codex', '--takeover');
    expect(codex.code).toBe(0);
    expect(sessionFile().host).toBe('codex');
    expect(taskFiles()).toEqual(before);
    const handoff = readFileSync(join(root, '.foker/autofoker/handoff.md'), 'utf8');
    expect(handoff).toContain('Use node --test for units');
    const ids = (codex.json?.['data']?.['next']?.['ready'] ?? []).map((i: { task_id?: string }) => i.task_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('rejects --host human where an integration target is required', async () => {
    const route = await foker('autofoker', 'route', '--host', 'human');
    expect(route.code).not.toBe(0);
    expect(text(route)).toMatch(/FKR-INP-001/);
    expect(text(route)).toMatch(/not an integration target/);
    const usage = await foker(
      'autofoker',
      'usage',
      '--agent',
      'a',
      '--input-tokens',
      '1',
      '--output-tokens',
      '1',
      '--host',
      'human',
    );
    expect(usage.code).not.toBe(0);
    expect(text(usage)).toMatch(/not an integration target/);
  });

  it('does not bind or rejoin through CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID', async () => {
    const env = { CLAUDE_CODE_SESSION_ID: 'conversation-claude-1' };
    const first = await fokerIn(env, 'autofoker', '--resume', '--host', 'human');
    expect(first.code).toBe(0);
    expect(sessionFile().host_session).toBeUndefined();
    // Same conversation env, no --session: the human lease is not rejoined, so it is another live session.
    const again = await fokerIn(env, 'autofoker', '--resume', '--host', 'human');
    expect(again.code).not.toBe(0);
    const write = await fokerIn(env, 'autofoker', 'decide', 'x', '--host', 'human');
    expect(write.code).not.toBe(0);
    // An agent with that env does not own the human lease either.
    const agent = await fokerIn(env, 'autofoker', 'unpause', 'U02', '--host', 'claude-code');
    expect(agent.code).not.toBe(0);
    // FOKER_HOST_SESSION is explicit and does count.
    const explicit = { FOKER_HOST_SESSION: 'explicit-session-1' };
    expect((await fokerIn(explicit, 'autofoker', '--resume', '--host', 'human', '--takeover')).code).toBe(0);
    expect(sessionFile().host_session).toBeDefined();
    expect((await fokerIn(explicit, 'autofoker', '--resume', '--host', 'human')).code).toBe(0);
  });
});

describe.skipIf(!existsSync(BIN))('human label grants no privilege', () => {
  it('warns about the agent environment and trust stays refused (FKR-POL-010)', async () => {
    const env = { CLAUDE_CODE_SESSION_ID: 'conversation-claude-2' };
    const resume = await fokerIn(env, 'autofoker', '--resume', '--host', 'human');
    expect(resume.code).toBe(0);
    expect(JSON.stringify(resume.json?.['warnings'])).toMatch(/agent environment was detected.*declared, not verified/);
    // No warning without an agent environment.
    const clean = await foker('autofoker', '--status', '--host', 'human');
    expect(JSON.stringify(clean.json?.['warnings'] ?? [])).not.toMatch(/agent environment/);
    const trust = await fokerIn(env, 'trust');
    expect(trust.code).not.toBe(0);
    expect(text(trust)).toContain('FKR-POL-010');
  });

  it('leaving a pause is refused in a known agent session, even holding the lease', async () => {
    expect((await foker('autofoker', 'pause', 'U02')).code).toBe(0);
    for (const marker of [{ CLAUDECODE: '1' }, { CODEX_THREAD_ID: 'thread-x' }]) {
      const refused = await fokerIn(marker, 'autofoker', 'unpause', 'U02');
      expect(refused.code).toBe(6);
      expect(refused.json?.['data']).toMatchObject({ id: 'U02', unpaused: false, needs: 'person' });
    }
    // Without a marker there is still no terminal here: a script does not answer for a person either.
    const script = await foker('autofoker', 'unpause', 'U02');
    expect(script.code).toBe(6);
    expect(script.json?.['data']).toMatchObject({ id: 'U02', unpaused: false, needs: 'person' });
    const state = JSON.parse(readFileSync(join(root, '.foker/autofoker/state.json'), 'utf8'));
    expect(state.items.find((i: { id: string }) => i.id === 'U02').status).toBe('paused');
  });

  it('approve-design without its normal requirements still fails', async () => {
    const session = sessionOf(await foker('autofoker', '--resume', '--host', 'human'));
    const approve = await foker('autofoker', 'approve-design', '--host', 'human', '--gate', '--session', session);
    expect(approve.code).toBe(6);
    expect(approve.json?.['ok']).toBe(false);
  });

  it('an enforced-mode repo still refuses grant-like actions', async () => {
    const key = join(config, 'k');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'admin', '-f', key]);
    const identity = {
      id: 'admin',
      type: 'policy_admin',
      public_key: readFileSync(`${key}.pub`, 'utf8').trim(),
      operations: [
        'registry.genesis',
        'registry.add',
        'registry.update',
        'registry.revoke',
        'security.level',
        'trust.grant',
      ],
      scope: { repos: ['*'] },
      assurance: 'L2',
      key_options: { verify_required: false },
      status: 'active',
      valid_from: '2026-01-01T00:00:00Z',
      valid_until: null,
      revocation: null,
    };
    const { challenge } = await genesisChallenge(
      root,
      { identities: [identity], profile: 'standard', authorizer: 'admin', requester: 'cli:test' },
      { baseDir: config },
    );
    const file = join(config, 'c.json');
    writeFileSync(file, challengeBytes(challenge));
    const signature = await signFile({ keyPath: key, file });
    await applyRegistryChange(root, { challenge, signature }, { baseDir: config });
    const env = { CLAUDE_CODE_SESSION_ID: 'conversation-claude-3', CI: 'true' };
    const resume = await fokerIn(env, 'autofoker', '--resume', '--host', 'human', '--takeover');
    expect(resume.code).toBe(0);
    const trust = await fokerIn(env, 'trust', '--yes', '--ci');
    expect(trust.code).not.toBe(0);
    expect(text(trust)).toContain('FKR-POL-010');
    const auth = await fokerIn(env, 'auth', 'status');
    expect(auth.json?.['data']?.['mode']).toBe('enforced');
  });
});
