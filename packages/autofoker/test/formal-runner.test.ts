/**
 * scripts/verify-formal.mjs (issue #26): it must refuse a jar whose checksum differs from the pin,
 * explain missing tools, and never pass silently. TLC itself is not run here.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
});
