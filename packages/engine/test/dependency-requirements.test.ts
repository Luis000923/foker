/**
 * Issue #24: what a dependency change will need is known before editing (read-only), not only after submit.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dependencyRequirements } from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'foker-depreq-'));
  dirs.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: {} }));
  writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
  writeFileSync(join(root, 'a.js'), 'export const a = 1;\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  git('add', '-A');
  git('commit', '-qm', 'base');
  return root;
}

describe('dependencyRequirements (read-only, before editing)', () => {
  it('names approval, lockfiles outside the scope and blocking findings already present; null when out of reach', async () => {
    const root = repo();
    const before = readdirSync(root).sort();
    const policy = { approval_required: { dependency_changes: true } };
    const req = await dependencyRequirements(root, ['package.json'], policy);
    expect(req).toMatchObject({
      files: ['package.json'],
      approval_required: true,
      lockfiles_outside_scope: ['pnpm-lock.yaml'],
    });
    // Install scripts are not blocked (.npmrc missing): already blocking today, outside this scope.
    expect(req?.existing_blocking.some((f) => f.rule === 'FKR-DEP-004' && !f.in_scope)).toBe(true);
    const both = await dependencyRequirements(root, ['package.json', 'pnpm-lock.yaml', '.npmrc'], policy);
    expect(both?.lockfiles_outside_scope).toEqual([]);
    expect(both?.existing_blocking.filter((f) => f.rule === 'FKR-DEP-004').every((f) => f.in_scope)).toBe(true);
    expect(await dependencyRequirements(root, ['src/**', 'a.js'], policy)).toBeNull();
    // A lockfile-only scope still changes dependencies.
    expect(await dependencyRequirements(root, ['pnpm-lock.yaml'], policy)).toMatchObject({
      files: ['pnpm-lock.yaml'],
      approval_required: true,
      lockfiles_outside_scope: [],
    });
    expect(
      (await dependencyRequirements(root, ['package.json'], { approval_required: { dependency_changes: false } }))
        ?.approval_required,
    ).toBe(false);
    // Nothing written.
    expect(readdirSync(root).sort()).toEqual(before);
  });
});
