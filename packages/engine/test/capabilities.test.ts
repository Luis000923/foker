import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CheckResult } from '@foker/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverCapabilities, requiredChecks, withResults } from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'foker-cap-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const SYNTAX = { syntax: { builtin: 'syntax' }, secrets: { builtin: 'secret-scan' } };
const states = async (root: string, definitions = {}) =>
  Object.fromEntries((await discoverCapabilities(root, definitions)).map((c) => [c.check, c.state]));

describe('what a project can prove', () => {
  it('without manifests nothing is made up', async () => {
    expect(await states(project({ 'index.php': '<?php echo 1;' }), SYNTAX)).toEqual({
      syntax: 'NOT_EXECUTED',
      typecheck: 'NOT_APPLICABLE',
      lint: 'NOT_CONFIGURED',
      test: 'NOT_CONFIGURED',
      build: 'NOT_CONFIGURED',
      integration: 'NOT_CONFIGURED',
      equivalence: 'NOT_APPLICABLE',
    });
  });
  it('a command of a manifest is a proposal that a person approves, never a check', async () => {
    const root = project({
      'package.json': JSON.stringify({ scripts: { test: 'vitest', 'type-check': 'tsc' } }),
      'pnpm-lock.yaml': '',
      'a.ts': 'export {};',
    });
    const list = await discoverCapabilities(root, {});
    expect(list.find((c) => c.check === 'test')).toMatchObject({
      state: 'REQUIRES_APPROVAL',
      by: [],
      proposal: { run: ['pnpm', 'run', 'test'], evidence: 'package.json:scripts.test' },
    });
    expect(list.find((c) => c.check === 'typecheck')?.proposal?.run).toEqual(['pnpm', 'run', 'type-check']);
    const { run, absent } = await requiredChecks(root, { checks: {} }, ['test']);
    expect(run).toEqual([]);
    expect(absent.map((c) => c.state)).toEqual(['REQUIRES_APPROVAL']);
  });
  it('the text that npm init writes is not a test, and a typed language needs its types', async () => {
    const root = project({
      'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
      'a.ts': 'export {};',
    });
    expect(await states(root)).toMatchObject({ test: 'NOT_CONFIGURED', typecheck: 'NOT_CONFIGURED' });
  });
  it.each([
    ['Cargo.toml', '[package]', 'src/main.rs', ['cargo', 'test']],
    ['go.mod', 'module x', 'main.go', ['go', 'test', './...']],
    ['pom.xml', '<project/>', 'src/A.java', ['mvn', 'test']],
    ['api/pytest.ini', '[pytest]', 'api/a.py', ['python', '-m', 'pytest']],
  ])('reads %s', async (manifest, text, code, run) => {
    const test = (await discoverCapabilities(project({ [manifest]: text, [code]: '' }), {})).find(
      (c) => c.check === 'test',
    );
    expect(test?.proposal?.run).toEqual(run);
    expect(test?.proposal?.cwd).toBe(manifest.startsWith('api/') ? 'api' : undefined);
  });
  it('alternatives come from the policy, and one that does not exist accepts nothing', async () => {
    const root = project({ 'a.php': '<?php' });
    const good = await requiredChecks(root, { checks: SYNTAX, alternatives: { lint: ['syntax'] } }, ['lint']);
    expect(good.run).toEqual(['syntax']);
    expect(good.absent[0]).toMatchObject({ state: 'NOT_CONFIGURED', alternatives: ['syntax'] });
    const bad = await requiredChecks(root, { checks: SYNTAX, alternatives: { lint: ['syntax', 'ghost'] } }, ['lint']);
    expect(bad.absent[0]?.alternatives).toEqual([]);
  });
  it('tells passed, failed and a missing tool apart', async () => {
    const result = (status: CheckResult['status'], exit_code: number | null, output_tail = ''): CheckResult => ({
      check: 'test',
      status,
      exit_code,
      duration_ms: 1,
      findings: [],
      output_tail,
    });
    const definitions = { test: { run: ['tool', 'test'] } };
    const list = await discoverCapabilities(project({ 'a.js': '' }), definitions, ['test']);
    const state = (r: CheckResult[]) => withResults(list, definitions, r)[0]?.state;
    expect(state([])).toBe('NOT_EXECUTED');
    expect(state([result('pass', 0)])).toBe('PASSED');
    expect(state([result('fail', 1)])).toBe('FAILED');
    expect(state([result('fail', 127)])).toBe('TOOLCHAIN_MISSING');
  });
});
