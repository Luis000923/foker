/**
 * Nested configurations may only add denials. `DENIED_BEFORE` holds the calls of this table that `foker policy
 * check` denied when it read only the configuration of the project of the call; none of them may pass now.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { policyCheckCommand } from '../src/commands/policy.js';

const HOSTS = ['claude-code', 'codex', 'opencode'] as const;
const SESSIONS = ['.', 'app', 'lib'] as const;
const OPS = ['write', 'read'] as const;
const PATHS = [
  'notes.txt',
  'lib/a.ts',
  'lib/gen/a.ts',
  'lib/private.txt',
  'app/src/a.ts',
  'app/config/private.txt',
  'app/out/a.ts',
  '../elsewhere.txt',
] as const;

// Recorded by running this table against `policy.ts` of origin/main at fdc16b5.
const DENIED_BEFORE: string[] = [
  'claude-code . write lib/gen/a.ts',
  'claude-code . write ../elsewhere.txt',
  'claude-code . read app/config/private.txt',
  'claude-code app write notes.txt',
  'claude-code app write lib/a.ts',
  'claude-code app write lib/gen/a.ts',
  'claude-code app write lib/private.txt',
  'claude-code app write app/out/a.ts',
  'claude-code app write ../elsewhere.txt',
  'claude-code app read lib/private.txt',
  'claude-code lib write lib/gen/a.ts',
  'claude-code lib write ../elsewhere.txt',
  'claude-code lib read app/config/private.txt',
  'codex . write lib/gen/a.ts',
  'codex . write ../elsewhere.txt',
  'codex . read app/config/private.txt',
  'codex app write notes.txt',
  'codex app write lib/a.ts',
  'codex app write lib/gen/a.ts',
  'codex app write lib/private.txt',
  'codex app write app/out/a.ts',
  'codex app write ../elsewhere.txt',
  'codex app read lib/private.txt',
  'codex lib write lib/gen/a.ts',
  'codex lib write ../elsewhere.txt',
  'codex lib read app/config/private.txt',
  'opencode . write lib/gen/a.ts',
  'opencode . write ../elsewhere.txt',
  'opencode . read app/config/private.txt',
  'opencode app write lib/gen/a.ts',
  'opencode app write ../elsewhere.txt',
  'opencode app read app/config/private.txt',
  'opencode lib write lib/gen/a.ts',
  'opencode lib write ../elsewhere.txt',
  'opencode lib read app/config/private.txt',
];

let base: string;
let repo: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'foker-weaker-')));
  repo = join(base, 'repo');
  for (const dir of ['.git', 'app', 'lib']) await mkdir(join(repo, dir), { recursive: true });
  await writeFile(
    join(repo, 'foker.config.yaml'),
    "version: 1\npolicy:\n  secret_globs: ['app/config/private.txt']\n  protected_paths: ['lib/gen/**']\n",
  );
  await writeFile(
    join(repo, 'app/foker.config.yaml'),
    "version: 1\npolicy:\n  secret_globs: ['lib/private.txt']\n  protected_paths: ['out/**']\n",
  );
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

type Host = (typeof HOSTS)[number];

/** The hook input of each host for one file. Claude Code and Codex read files through the shell. */
function input(host: Host, op: (typeof OPS)[number], path: string) {
  if (host === 'opencode') return { tool_name: op, tool_input: { path } };
  if (op === 'read') return { tool_name: 'Bash', tool_input: { command: `cat ${path}` } };
  if (host === 'claude-code') return { tool_name: 'Write', tool_input: { file_path: path } };
  return { tool_name: 'apply_patch', tool_input: { command: `*** Add File: ${path}\n` } };
}

async function allowed(host: Host, session: string, op: (typeof OPS)[number], path: string): Promise<boolean> {
  const cwd = join(repo, session);
  const call = { ...input(host, op, relative(cwd, join(repo, path)).replaceAll('\\', '/')), cwd };
  // The OpenCode plugin passes the root of the project; the other hosts resolve it from the session.
  const flags = { hook: host, ...(host === 'opencode' ? { cwd: repo } : {}) };
  const ctx = { cwd: repo, flags, args: [], env: {}, stdin: async () => JSON.stringify(call) };
  const result = await policyCheckCommand.run(ctx as unknown as Parameters<typeof policyCheckCommand.run>[0]);
  return (result.data as { allowed: boolean }).allowed;
}

async function denials(): Promise<string[]> {
  const denied: string[] = [];
  for (const host of HOSTS)
    for (const session of SESSIONS)
      for (const op of OPS)
        for (const path of PATHS)
          if (!(await allowed(host, session, op, path))) denied.push(`${host} ${session} ${op} ${path}`);
  return denied;
}

describe('nested configurations never weaken the check', () => {
  it('denies every call that was denied before', async () => {
    const now = new Set(await denials());
    expect(DENIED_BEFORE.length).toBeGreaterThan(0);
    expect(DENIED_BEFORE.filter((call) => !now.has(call))).toEqual([]);
  });
});
