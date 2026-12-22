import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveLegacyTrust, trustPreflight, trustPreflightNotice, trustPreflightText } from '../src/index.js';

const dirs: string[] = [];
function project(script?: string): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), 'foker-preflight-'));
  dirs.push(root);
  const base = join(root, '.cfg');
  mkdirSync(base, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', scripts: { test: script ?? 'node a.js' } }));
  writeFileSync(
    join(root, 'foker.config.yaml'),
    script === undefined
      ? 'version: 1\n'
      : 'version: 1\nvalidation:\n  profiles:\n    default: { checks: [t] }\n  checks:\n    t: { run: [npm, test] }\n',
  );
  return { root, base };
}
const snapshot = (dir: string): string =>
  readdirSync(dir, { recursive: true, withFileTypes: false }).map(String).sort().join('|');
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('trustPreflight (FKR-POL-010)', () => {
  it('covers not_needed, missing, trusted and stale without writing anything', async () => {
    const none = project();
    expect(await trustPreflight(none.root, { trustBaseDir: none.base })).toMatchObject({
      state: 'not_needed',
      human_required: false,
    });

    const { root, base } = project('node a.js');
    const before = snapshot(root);
    const missing = await trustPreflight(root, { trustBaseDir: base });
    expect(missing).toMatchObject({
      state: 'missing',
      trust_status: 'missing',
      fix: 'foker trust',
      human_required: true,
    });
    expect(snapshot(root)).toBe(before);

    await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'x' });
    const storeBefore = readFileSync(join(base, 'foker', 'trust.json'), 'utf8');
    expect(await trustPreflight(root, { trustBaseDir: base })).toMatchObject({
      state: 'trusted',
      human_required: false,
    });

    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', scripts: { test: 'node evil.js' } }));
    const stale = await trustPreflight(root, { trustBaseDir: base });
    expect(stale).toMatchObject({ state: 'stale', trust_status: 'binding_changed', human_required: true });
    expect(stale.renewal_needed_for.join()).toContain('package.json#scripts.test');
    expect(stale.fingerprint).not.toBe(missing.fingerprint);
    expect(readFileSync(join(base, 'foker', 'trust.json'), 'utf8')).toBe(storeBefore);
  });

  it('notice is repeated while a person must act (no shared dedupe) and names the stale cause', async () => {
    const { root, base } = project('node a.js');
    const first = await trustPreflightNotice(root, { trustBaseDir: base, language: 'en' });
    expect(first.notice).toContain('`foker trust`');
    const again = await trustPreflightNotice(root, { trustBaseDir: base, language: 'en' });
    // Another session or host in the same worktree must see it too.
    expect(again.notice).toBe(first.notice);
    expect(again.state).toBe('missing');
    await approveLegacyTrust(root, { trustBaseDir: base, approvedBy: 'x' });
    expect((await trustPreflightNotice(root, { trustBaseDir: base })).state).toBe('trusted');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', scripts: { test: 'node evil.js' } }));
    const changed = await trustPreflightNotice(root, { trustBaseDir: base, language: 'es' });
    expect(changed.notice).toMatch(/caducada/);
    expect(trustPreflightText(changed, 'en')).toContain('stale');
  });
});
