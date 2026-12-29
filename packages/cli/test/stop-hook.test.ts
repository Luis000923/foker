import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { submitTask, TaskStore } from '@foker/engine';
import { afterEach, expect, it } from 'vitest';
import { policyCheckCommand } from '../src/commands/policy.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

it('the end of a session does not ask to submit again what would be refused again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stop-hook-'));
  dirs.push(root);
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);
  mkdirSync(join(root, 'src'));
  write(
    'foker.config.yaml',
    'version: 1\nvalidation: { profiles: { default: { checks: [s] } }, checks: { s: { builtin: secret-scan } } }\n',
  );
  write('src/a.ts', 'export const a = 1;\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const { task_id: id } = await new TaskStore(root).begin({ description: 'x', scope: { paths: ['src/**'] } });
  const hook = async () =>
    (
      await policyCheckCommand.run({
        cwd: root,
        flags: { hook: 'claude-code', event: 'stop' },
        args: [],
        env: {},
        stdin: async () => JSON.stringify({ hook_event_name: 'Stop', cwd: root }),
      } as never)
    ).human;
  expect(await hook()).toContain(id);
  write('outside.txt', 'x\n');
  expect((await submitTask(root, id, { trustBaseDir: join(root, '.git') })).state).toBe('REJECTED');
  expect(await hook()).toBe('');
  // Something changed: the answer can be another one.
  rmSync(join(root, 'outside.txt'));
  expect(await hook()).toContain(id);
});
