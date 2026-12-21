/**
 * scripts/verify-formal.mjs (issue #26): it must refuse a jar whose checksum differs from the pin,
 * explain missing tools, and never pass silently. TLC itself is not run here.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = resolve(__dirname, '../../../scripts/verify-formal.mjs');
const hasJava = !spawnSync('java', ['-version']).error;
const run = (env: Record<string, string>, args: string[] = []) =>
  spawnSync(process.execPath, [script, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' });

describe('verify-formal runner', () => {
  it('refuses a jar that does not match the pinned sha256', () => {
    const dir = mkdtempSync(join(tmpdir(), 'foker-formal-'));
    const fake = join(dir, 'tla2tools.jar');
    writeFileSync(fake, 'not the real jar');
    const r = run({ TLA2TOOLS_JAR: fake });
    if (!hasJava) return expect(r.status).toBe(3);
    expect(r.status).toBe(4);
    expect(r.stderr).toContain('TLC_INTEGRITY_FAILED');
  });

  it('explains a missing jar and fails unless --optional', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'foker-formal-')), 'absent.jar');
    const strict = run({ TLA2TOOLS_JAR: missing });
    expect(strict.status).toBe(3);
    expect(strict.stderr).toContain('NOT_VERIFIED');
    const optional = run({ TLA2TOOLS_JAR: missing }, ['--optional']);
    expect(optional.status).toBe(0);
    expect(optional.stderr).toContain('NOT_VERIFIED');
  });

  it('rejects an unknown check name', () => {
    const r = run({ TLA2TOOLS_JAR: join(tmpdir(), 'absent.jar') }, ['--only', 'Nope.cfg', '--optional']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('NOT_VERIFIED');
  });

  it('rejects an unknown profile', () => {
    const r = run({ TLA2TOOLS_JAR: join(tmpdir(), 'absent.jar') }, ['--profile', 'nope', '--optional']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('NOT_VERIFIED');
  });
});

describe('formal profiles (formal/budget/checks.json)', () => {
  const dir = resolve(__dirname, '../../../formal/budget');
  const suite = JSON.parse(readFileSync(join(dir, 'checks.json'), 'utf8')) as {
    profiles: Record<string, string>;
    checks: { cfg: string; expect: 'pass' | 'violation'; profiles: string[] }[];
  };
  /** Names listed under INVARIANTS and PROPERTIES in a TLC configuration. */
  const properties = (cfg: string) => {
    const names: string[] = [];
    let inList = false;
    for (const line of readFileSync(join(dir, cfg), 'utf8').split('\n')) {
      if (/^(INVARIANTS|PROPERTIES)\b/.test(line)) inList = true;
      else if (/^[A-Z]/.test(line)) inList = false;
      else if (inList && line.trim()) names.push(line.trim());
    }
    return names.sort();
  };

  it('declares the three gate profiles and uses only declared ones', () => {
    expect(Object.keys(suite.profiles)).toEqual(expect.arrayContaining(['fast', 'standard', 'exhaustive']));
    for (const c of suite.checks) for (const p of c.profiles) expect(Object.keys(suite.profiles)).toContain(p);
  });

  it('keeps every negative control in every gate profile', () => {
    const controls = suite.checks
      .filter((c) => c.expect === 'violation')
      .map((c) => c.cfg)
      .sort();
    expect(controls).toEqual([
      'BudgetImportNoCheck.cfg',
      'BudgetMultiNoLock.cfg',
      'BudgetNoLock.cfg',
      'BudgetPreFix.cfg',
    ]);
    for (const profile of ['fast', 'standard', 'exhaustive'])
      expect(
        suite.checks
          .filter((c) => c.expect === 'violation' && c.profiles.includes(profile))
          .map((c) => c.cfg)
          .sort(),
      ).toEqual(controls);
  });

  it('smaller domains check exactly the same properties as the exhaustive core', () => {
    const core = properties('BudgetCore.cfg');
    expect(core.length).toBeGreaterThan(15);
    expect(properties('BudgetFast.cfg')).toEqual(core);
    expect(properties('BudgetStandard.cfg')).toEqual(core);
    expect(properties('BudgetUpgradeFast.cfg')).toEqual(properties('BudgetUpgrade.cfg'));
    expect(properties('BudgetImportFast.cfg')).toEqual(properties('BudgetImport.cfg'));
    expect(properties('BudgetMultiAdaptive.cfg')).toEqual(properties('BudgetMulti.cfg'));
  });
});
